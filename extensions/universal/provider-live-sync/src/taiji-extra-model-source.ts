/**
 * 附加段实例模型源的读侧（模板快照 ⊕ 远程元数据的 IO 半边；纯计算在 taiji-extra-models.ts）。
 *
 * 远程元数据 = taiji 远程配置域 provider-model-metadata 的落盘缓存
 * （`<dataDir>/remote-config/provider-model-metadata.json`，runtime remote-config-fetch 唯一写方，
 * 路径公式 = @zhushanwen/extension-protocol/provider-store-paths.getRemoteConfigCachePath——
 * 写读两侧同源）。本模块只读不写，与实例桥共享 R1 门：调用方拿到 dataDir 才构造本源。
 *
 * 刷新语义（G8 动态跟随，api.md 挂点表 refreshModels 行）：pi 每次注册表刷新都调实例的
 * refreshModels 钩子，钩子经本源重算合并集。mtime 短路：域缓存文件 mtime 未变直接复用
 * 上次结果，不重读不重算——钩子被调的绝大多数刷新与远程元数据无关。这里没有定时器、
 * 没有 watcher：新数据只在 pi 自己的刷新事件上被看到。
 *
 * fail-safe：
 * - 文件缺失 = 无补丁（常态，安静）：合并结果 = 纯模板；
 * - envelope 合法但域数据被 guard 拒 → 按无补丁处理 + warn（runtime 读侧同语义：坏配置
 *   停留在纯模板，绝不产出半份元数据）；
 * - 不可读 / 非法 JSON / envelope 形状不符 → `degraded`：注册期按纯模板注册（快照好于
 *   不注册），钩子期由实例桥返回 undefined——本次不发布新列表。pi 实装语义：注册表保持
 *   重建前的清单，即**注册期**清单（ModelRuntime.refresh 每次先 rebuild 组合闭包，上一轮
 *   钩子发布的清单不跨 rebuild 存活）；undefined 的含义是「不发布」，不是「冻结上一轮」。
 *   失败不进缓存——文件修复后的下一次读取即恢复。
 *
 * 文件读取用同步 API：钩子与注册期共用同一读取体，注册期发生在同步的工厂函数体内，
 * 文件 KB 级小文本。
 */

import { readFileSync, statSync } from "node:fs";

import { getLogger } from "@zhushanwen/pi-extension-logger";
import { getRemoteConfigCachePath } from "@zhushanwen/extension-protocol/provider-store-paths";

import {
	PROVIDER_MODEL_METADATA_DOMAIN,
	getProviderMetadataEntry,
	parseProviderModelMetadataEnvelope,
	resolveTaijiExtraModels,
	type ProviderModelMetadataConfig,
} from "./taiji-extra-models.ts";
import type { ProviderChatModelConfig, TaijiExtraTemplate } from "./taiji-extra-templates.ts";

const logger = getLogger("provider-live-sync");

/** 单文件 mtime 观测态三分态（比较对象是 mtime 而非内容字节）。 */
type MtimeObservation =
	| { state: "present"; mtimeMs: number }
	| { state: "absent" }
	| { state: "unreadable" };

/** stat 单个监视目标：ENOENT → absent；其它错误 → unreadable（含权限、I/O 故障）。 */
function observeMtime(path: string): MtimeObservation {
	try {
		return { state: "present", mtimeMs: statSync(path).mtimeMs };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT") return { state: "absent" };
		return { state: "unreadable" };
	}
}

/** 观测态 → mtime 戳（非 present 一律 -1，与 runtime `mtimeOf` 同哨兵）。 */
function stampOf(observation: MtimeObservation): number {
	return observation.state === "present" ? observation.mtimeMs : -1;
}

/**
 * 一次合并集读取的结果。`degraded` = 远程元数据不可用（不可读 / 损坏），models 是纯模板
 * 退化集——注册期照常可用，钩子期调用方返回 undefined 而不是发布它。
 */
export type TaijiExtraModelRead =
	| { status: "ok"; models: ProviderChatModelConfig[] }
	| { status: "degraded"; models: ProviderChatModelConfig[] };

/**
 * 附加段模板的当前模型集查询面（instances-bridge 的注册期与 refreshModels 钩子共用）。
 * 结构类型：测试注入内存源，生产组合 = createTaijiExtraModelSource。
 * 实例网关参数随 2026-12-04 设计修订撤除——模型级端点缺省回落模板 provider 级值
 * （端点随 provider 定义，实例侧无覆盖）。
 */
export type TaijiExtraModelSource = {
	currentModels(template: TaijiExtraTemplate): TaijiExtraModelRead;
};

/**
 * 构造读侧源（每个 pi 进程一个；taiji 每会话一个独立 pi 进程，无跨会话残留）。
 */
export function createTaijiExtraModelSource(dataDir: string): TaijiExtraModelSource {
	const filePath = getRemoteConfigCachePath(dataDir, PROVIDER_MODEL_METADATA_DOMAIN);
	/** 上次成功读取的 mtime 戳与域数据（undefined = 无补丁）；null = 尚未读到过可用状态。 */
	let cache: { stamp: number; config: ProviderModelMetadataConfig | undefined } | null = null;

	/** 读域数据：unavailable = 不可读或损坏（不进缓存）。 */
	function load(): { config: ProviderModelMetadataConfig | undefined; unavailable: boolean } {
		const stamp = stampOf(observeMtime(filePath));
		if (cache !== null && cache.stamp === stamp) return { config: cache.config, unavailable: false };
		let raw: string;
		try {
			raw = readFileSync(filePath, "utf8");
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code === "ENOENT") {
				cache = { stamp, config: undefined };
				return { config: undefined, unavailable: false };
			}
			logger.warn(`provider-model-metadata cache unreadable, taijiExtra instances keep the template snapshot: ${filePath} — check file permissions`);
			return { config: undefined, unavailable: true };
		}
		const parsed = parseProviderModelMetadataEnvelope(raw);
		if (parsed.status === "corrupt") {
			logger.warn(
				`provider-model-metadata cache corrupt (${parsed.reason}), taijiExtra instances use the template snapshot only: ${filePath} `
				+ "— the next catalog refresh rewrites it; until then the registered instance keeps its current model set",
			);
			return { config: undefined, unavailable: true };
		}
		if (parsed.rejected) {
			// 与 runtime 读侧同判定（域 guard 整域拒 = 无数据）；只在 mtime 变化后重记一次
			logger.warn(
				`provider-model-metadata domain data rejected by its guard, taijiExtra instances use the template snapshot only: ${filePath} `
				+ "— the next catalog refresh rewrites it",
			);
		}
		cache = { stamp, config: parsed.config };
		return { config: parsed.config, unavailable: false };
	}

	return {
		currentModels: (template) => {
			const loaded = load();
			if (loaded.unavailable) {
				return { status: "degraded", models: resolveTaijiExtraModels(template, undefined) };
			}
			const entry = getProviderMetadataEntry(loaded.config, template.id);
			return { status: "ok", models: resolveTaijiExtraModels(template, entry) };
		},
	};
}
