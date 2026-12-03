/**
 * 实例注册桥（provider-instances 设计挂点，docs/provider-instances/api.md「挂点」节）
 * ——把 taiji 的 provider 实例定义（`<dataDir>/provider-instances.json`，runtime
 * ProviderInstancesStore 唯一写方，本桥零写路径）经 pi 官方注册点注入 pi 注册表，
 * 让「同一内置 provider 多账号共存」在 pi 执行侧真实可用。
 *
 * 注册点并入 catalog-bridge 的同一工厂期流程（C-ext-32 单点：模型可见性投喂只允许
 * 发生在 provider-live-sync 包内，本模块是该包内的第二个注册职责，不新建注册点文件
 * 层级之外的注入通道——包粒度白名单见 .githooks/check_register_allowlist.py）。
 * index.ts 工厂体内先 injectCatalogOverlay 再 injectProviderInstances，两者共用 R1
 * 门（TAIJI_AGENT_DATA_DIR）；session_start 对账先实例后目录（顺序理由见 index.ts）。
 *
 * 路径公式 = @zhushanwen/extension-protocol/provider-store-paths.getProviderInstancesPath
 * （跨进程 SSOT，runtime 写侧同源消费）；基址 = TAIJI_AGENT_DATA_DIR（catalog-bridge
 * 同款 R1 门：缺失 = 原生 pi 用户 → 零文件访问、零注册，不回退到家目录猜测）。
 *
 * 注册形态分型（api.md 挂点表 + K2/C1-1，含**实装探针修正**）：
 * - **同 id 实例**（id === instanceOf，首实例常态）：注册 {name?, baseUrl?, apiKey?,
 *   headers?, authHeader?}，省略 models——pi 对「models 省略」的同 id 覆写原样继承
 *   既有定义（内置目录 ⊕ models.json ⊕ 目录投喂注入，provider-composer.js
 *   applyExtension），实例只覆写凭据/端点/展示名。C1-1 官方 baseUrl-override 先例。
 * - **后缀实例**（id !== instanceOf，多账号常态）：applyExtension 对「无同 id 既有
 *   定义」的注册，models 省略 = **空模型集**（实装探针 2026-12-02：anthropic-2 注册
 *   {apiKey} 后 getModels = 0；C1-1 的「继承」只在同 id 覆写形态成立——设计文案把
 *   该形态外推到了后缀 id，实装不支持）。故本桥显式注册 base 的当前可见模型集
 *   （目录投喂 fresh 并集，退化 = 内置快照），并挂 refreshModels 钩子在 pi 每次
 *   注册表刷新时重取（零 IO 零网络：内置目录是进程内常量；目录投喂侧带 mtime
 *   短路）——G8「实例模型集跟随 base 动态」在后缀形态的力学可达等价实现。
 * - **显式 models override**（实例条目自带非空 models 数组，schema 预留位，宽容读
 *   「存在即整表覆盖」；空数组 / 非数组视同缺省走继承——零条目覆盖是无输入的退化形
 *   态）：逐条过最小形态守卫（非空 string id，拦住「组不出可用模型」的残缺条目）
 *   后透传注册（pi 官方语义「models provided: replaces all existing models」），
 *   不挂钩子——静态清单由 provider-instances.json 承载，变更走 session_start 对账。
 * - **附加段实例**（instanceOf 是 taijiExtra 快照成员，如 opendesign；同 id 与后缀同形）：
 *   pi 侧没有 base 定义可继承——不在 pi 内置目录，实例又零 models.json 写入，省略 models
 *   = 空集——注册一律显式携带清单 = taiji 模板快照 ⊕ 远程元数据（provider-model-metadata
 *   域补丁；非 getBuiltinModels 路。计算在 taiji-extra-models.ts，读侧在
 *   taiji-extra-model-source.ts）+ provider 级 api/baseUrl 回落模板值 + refreshModels 钩子
 *   在 pi 刷新时重算合并集。实例网关 baseUrl 逐条改写模型级 baseUrl：pi 扩展注册路是
 *   模型级优先（extensionModelFromDefinition），模板模型条条自带 baseUrl，只挂 provider 级
 *   网关对请求不生效。
 *
 * 其余注册字段：api 只对附加段实例透传（回落模板协议；pi 内置实例的模型级 api 由 base
 * 模型自带）；oauth/streamSimple/images/classifiers 一期不进注册调用（api.md
 * 「ProviderConfigInput 字段域」行）。apiKey 原样透传（明文 / `$ENV` 模板由
 * pi 原生解析，C1-7）；凭据缺失的实例照常注册（C1-3：compose 期呈现错误，不炸注册）；
 * stored credential（auth.json）优先于注册 apiKey 是 pi 侧解析序（R-a），残留清理归
 * runtime 删除链，本桥不重复防御。
 *
 * 对账（session_start 一次读盘差集，无轮询无 watcher——ADR-0190/ADR-0122）：本桥持有
 * 「已注册实例 id → 注册面指纹」，对账时重读文件与上次加载比对：新增 → 注册；删除 /
 * 停用（enabled:false = 注册层过滤，开关表 R1）→ unregisterProvider；注册面字段变化
 * → unregister + register 重灌——registerProvider 的 merge 是 defined-over-undefined，
 * 撤不掉旧字段，重建是唯一能表达「字段删除」的注册动作。文件在工厂期损坏/不可读时，
 * 对账承担恢复路径（修复后无需重装扩展，api.md 挂点表 session_start 行）。
 *
 * fail-safe（对照 catalog-bridge 头注释 R1-R7 形态，全部降级不抛错）：
 * - R1 无 TAIJI_AGENT_DATA_DIR → 入口返回 null，调用方整条跳过；
 * - R2 文件不存在 = 零实例（常态，安静）；损坏/不可读 = 跳过全部实例注册 + 日志可见
 *   （R2 变体：不静默清空、不抛错阻断扩展加载；损坏判定**镜像 runtime
 *   provider-instances-store 的 parseInstances**——非法 JSON / 顶层形态不符 / 任一条目
 *   缺 id 或 instanceOf / id 含控制字符 / id 撞保留字 aggregation / 可选字段类型错 /
 *   实例 id 重复（R2 唯一性）即整文件损坏，与本文件权威损坏信号 runtime
 *   instancesCorrupted 的判定保持一致；文件内容快照不进日志——明文凭据文件，
 *   打印内容即凭据泄漏）；
 * - R4 单条实例的字段级问题（oauth 字段 / instanceOf 既不在 pi 内置目录也不是附加段模板 /
 *   registerProvider 抛错）= 跳过该条不影响其余；失败的实例不入已注册集，对账在其条目仍
 *   有效时自动重试；
 * - 重复 id 幂等：runtime add 拒重使撞名结构性不可达；手工构造的同 id 条目按顺序
 *   注册，registerProvider merge 语义天然幂等，不做特判。
 *
 * 文件读取用同步 API（readFileSync）：工厂期注册必须发生在同步的工厂函数体内（pi
 * pending 队列 flush 时机约束，catalog-bridge 同款）；文件 KB 级小文本。
 *
 * 日志通道 = @zhushanwen/pi-extension-logger 的 provider-live-sync 具名 singleton
 * （与 src/index.ts、catalog-bridge.ts 同一实例）；只记 id / 计数 / 失败原因，不记
 * apiKey 与文件内容。文件来源的字符串（id / baseId）与 pi 报错原文内插日志前经
 * flattenForLog 压平：文件日志是行式拼接，内容里的换行会伪造出独立行。
 */

import { readFileSync } from "node:fs";

import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from "@earendil-works/pi-ai/providers/all";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { AGGREGATION_PROVIDER_ID } from "@zhushanwen/extension-protocol/aggregation";
import { getProviderInstancesPath } from "@zhushanwen/extension-protocol/provider-store-paths";

import type { CatalogOverlayBridge, RefreshModelsFn } from "./catalog-bridge.ts";
import { resolveTaijiExtraModels } from "./taiji-extra-models.ts";
import { createTaijiExtraModelSource, type TaijiExtraModelSource } from "./taiji-extra-model-source.ts";
import { TAIJI_EXTRA_TEMPLATES, type TaijiExtraTemplate } from "./taiji-extra-templates.ts";

const logger = getLogger("provider-live-sync");

// ─────────────────── 实例文件 schema（字面量镜像）───────────────────

/**
 * 实例文件 schema 的**字面量镜像**（SSOT = packages/shared/src/provider.ts 的
 * ProviderInstance / ProviderInstancesFile，字段语义注释见该处与
 * docs/provider-instances/api.md 存储节）。为什么镜像而不 import：pi 子树禁
 * import @taiji/shared（包边界 + check-pi-subtree-shared-imports 源码级拦截——根出口
 * 的 paths 运行时副作用在打包态 pi 进程内必抛；extension 独立发布体系不依赖 private
 * 的 @taiji/shared，system-prompt-trace / host-internals 同款先例），而
 * extension-protocol 不承载该 schema（runtime 写侧经 @taiji/shared 消费）。单侧改名
 * 即断链：本镜像只覆盖读侧消费面（id/instanceOf 形态判定 + 可选字段宽容读，未知
 * 字段忽略），schema 演进纪律（只增不改名）+ 读侧宽容兑底字段漂移。
 */
export type ProviderInstance = {
	/** 全链身份键（首实例可 = base id；后缀形态 = 强制递增序号 baseId-<n>）。 */
	id: string;
	/** 必填，= 编译期快照内置 id（pi catalog ∪ taijiExtra），不允许指向另一实例 id。 */
	instanceOf: string;
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	headers?: Record<string, string>;
	authHeader?: boolean;
	/** 可选 override 预留位（一期添加流不产生）；读侧宽容支持（存在即整表覆盖）。 */
	models?: Record<string, unknown>[];
	/** 缺省 true；false = 注册层过滤不注册进 pi。 */
	enabled?: boolean;
};

/** 文件结构（version 恒写 1、读侧不解读——镜像注释同上）。 */
export type ProviderInstancesFile = {
	version: 1;
	instances: ProviderInstance[];
};

/** taiji 数据目录 env（runtime spawn pi 时注入；缺失 = 非 taiji 托管环境）。 */
const TAIJI_DATA_DIR_ENV = "TAIJI_AGENT_DATA_DIR";

/** 取非空字符串 env；空串与缺失一视同仁（catalog-overlay 同款口径）。 */
function nonEmptyDataDir(): string | null {
	const value = process.env[TAIJI_DATA_DIR_ENV];
	return value !== undefined && value !== "" ? value : null;
}

// ──────────────────────── 实例文件读取 ────────────────────────

/** 单次读取态。absent 是合法态（未创建过实例的常态），不是失败。 */
type InstancesRead =
	| { status: "ok"; instances: ProviderInstance[] }
	| { status: "absent" }
	| { status: "corrupt"; reason: string }
	| { status: "unreadable" };

/** 纯对象守卫（数组不算——llm-shared isRecord 同型，避免为单一调用点引依赖）。 */
function isRecordObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 控制字符（C0 与 DEL）：身份键含控制字符按 schema 不符拒绝（镜像 runtime store 同名判据）。 */
const CONTROL_CHARACTERS_RE = /[\u0000-\u001F\u007F]/;

/** 可选字段的声明类型：缺字段 = 默认值；字段出现则必须是声明类型（null 不算缺省）。 */
const OPTIONAL_FIELD_TYPES: ReadonlyArray<readonly [field: string, expected: string]> = [
	["name", "string"],
	["baseUrl", "string"],
	["apiKey", "string"],
	["authHeader", "boolean"],
	["enabled", "boolean"],
];

/**
 * 单条实例的 schema 形态判定——**字面量镜像 runtime provider-instances-store 的
 * describeInstanceShapeProblem**（任一条目不符 = 整文件损坏，与 runtime parseInstances 的
 * 判定一致，保证本桥的「跳过全部」与 runtime 的 instancesCorrupted 权威信号永不分叉；
 * 改一侧必须同步另一侧）。可选字段缺失走宽容读默认值，未知字段忽略——不构成损坏；
 * models 的非数组形态沿用既有宽容（视同缺省），不在类型判定表内。
 * 返回 null = 合法；返回 string = 定位原因，只含字段名与判定，不含条目值——原因进日志。
 */
function describeInstanceShapeProblem(entry: unknown): string | null {
	if (!isRecordObject(entry)) return "shape (expect { id, instanceOf })";
	const { id, instanceOf } = entry;
	if (typeof id !== "string" || id === "") return "shape (expect { id, instanceOf }): id must be a non-empty string";
	if (CONTROL_CHARACTERS_RE.test(id)) return "id contains control characters";
	if (id === AGGREGATION_PROVIDER_ID) return `id "${AGGREGATION_PROVIDER_ID}" is reserved for model routing`;
	if (typeof instanceOf !== "string" || instanceOf === "") return "shape (expect { id, instanceOf }): instanceOf must be a non-empty string";
	if (CONTROL_CHARACTERS_RE.test(instanceOf)) return "instanceOf contains control characters";
	for (const [field, expected] of OPTIONAL_FIELD_TYPES) {
		const value = entry[field];
		if (value !== undefined && typeof value !== expected) return `${field} must be a ${expected}`;
	}
	const headers = entry.headers;
	if (headers !== undefined && !isRecordObject(headers)) return "headers must be an object of strings";
	if (headers !== undefined && Object.values(headers).some(value => typeof value !== "string")) {
		return "headers must be an object of strings";
	}
	return null;
}

/**
 * 日志压平：控制字符替换为转义形态（换行 → 字面 `\n`）。文件来源的字符串（id / baseId）
 * 与 pi 报错原文内插日志前先过这里——extension-logger 的文件日志是行式拼接，内容里的
 * 换行会把一条日志拆成两条，第二条以内容指定的前缀开头。
 */
function flattenForLog(text: string): string {
	// 全局匹配的正则带 lastIndex 状态，不能与上面无 g 标志的判定正则共用实例
	return text.replace(/[\u0000-\u001F\u007F]/g, char => JSON.stringify(char).slice(1, -1));
}

/** 读 provider-instances.json 并按 R2 分级交由调用方记日志（absent 不记——常态安静）。 */
function readInstancesFile(filePath: string): InstancesRead {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT") return { status: "absent" };
		return { status: "unreadable" };
	}
	let parsed: unknown;
	try {
		// 空文件按空结构宽容（runtime parseInstances 同款）
		parsed = raw.trim() === "" ? { version: 1, instances: [] } : JSON.parse(raw);
	} catch {
		return { status: "corrupt", reason: "invalid JSON" };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { status: "corrupt", reason: "top-level shape (expect { version, instances: [] })" };
	}
	const instances = (parsed as ProviderInstancesFile).instances ?? [];
	if (!Array.isArray(instances)) {
		return { status: "corrupt", reason: "instances must be an array" };
	}
	for (let index = 0; index < instances.length; index++) {
		const problem = describeInstanceShapeProblem(instances[index]);
		if (problem !== null) {
			return { status: "corrupt", reason: `instances[${index}] ${problem}` };
		}
	}
	// 实例 id 全局互异（R2 唯一性，镜像 runtime parseInstances）：重复 id = 整文件损坏，
	// 不静默后写覆盖——与 runtime instancesCorrupted 权威信号保持同一判定。
	// 走到这里 id 已逐条通过字符集判定，原因里内插 id 不会把控制字符带进日志。
	const seenIds = new Set<string>();
	const typed = instances as ProviderInstance[];
	for (let index = 0; index < typed.length; index++) {
		const id = typed[index].id;
		if (seenIds.has(id)) {
			return { status: "corrupt", reason: `instances[${index}].id duplicates "${id}" (ids must be globally unique)` };
		}
		seenIds.add(id);
	}
	return { status: "ok", instances: typed };
}

/** 损坏 / 不可读的统一日志收口（工厂期与对账共用；内容快照不进日志，见头注释 R2）。 */
function logReadFailure(read: { status: "corrupt"; reason: string } | { status: "unreadable" }, filePath: string): void {
	if (read.status === "corrupt") {
		logger.error(
			`provider-instances file corrupt, ALL instance registrations skipped: ${filePath} (${read.reason}) `
			+ "— fix the file in place (it holds credentials in plain text and is never rewritten or "
			+ "quarantined); the session-start reconcile retries automatically. The user-facing "
			+ "corrupted signal is runtime's instancesCorrupted flag",
		);
	} else {
		logger.warn(`provider-instances file unreadable, instance registrations skipped: ${filePath} — check file permissions`);
	}
}

// ──────────────────────── base 模型集（后缀实例的模型源）────────────────────────

/**
 * base 的当前可见模型集：目录投喂 fresh 并集（= 同 id 实例经继承看到的集合）；目录
 * 投喂读失败 / 无 overlay 可言时退化为 pi 内置快照（注册期的 R7 保守语义——快照好于
 * 空集；钩子期的保留语义在 makeBaseModelsHook）。
 */
function currentBaseModels(baseId: string, overlayBridge: CatalogOverlayBridge | null): ProviderModelConfig[] {
	const live = overlayBridge?.baseModels(baseId);
	if (live !== null && live !== undefined) return live;
	// 未知 provider id → 空数组（getBuiltinModels 实装语义）；本函数只在 base 通过
	// 内置目录成员判定后调用，正常恒非空。
	return getBuiltinModels(baseId as BuiltinProvider) as ProviderModelConfig[];
}

/**
 * 后缀实例的 refreshModels 钩子：pi 每次注册表刷新时重取 base 当前模型集（G8 动态
 * 跟随；零 IO 零网络——内置目录是进程内常量，目录投喂侧带 mtime 短路）。目录投喂
 * 读失败 → undefined = pi 保留当前注入（R7 同款：宁可保留最后一份好快照，不因瞬时
 * 读失败清空可见集合）。
 */
function makeBaseModelsHook(baseId: string, overlayBridge: CatalogOverlayBridge | null): RefreshModelsFn {
	return async () => {
		if (overlayBridge === null) {
			return getBuiltinModels(baseId as BuiltinProvider) as ProviderModelConfig[];
		}
		const live = overlayBridge.baseModels(baseId);
		return live ?? undefined;
	};
}

// ──────────────────────── 注册面映射 ────────────────────────

/** 单条实例的注册计划：pi 注册入参 + 注册面指纹（对账差集的比较基准）。 */
type RegistrationPlan = {
	id: string;
	/** base id（= instanceOf，日志与钩子闭包用）。 */
	baseId: string;
	config: ProviderConfig;
	/** 注册面的稳定序列化（config 字面量按固定键序构造 → JSON.stringify 确定性）。 */
	fingerprint: string;
};

type PlanResult = { status: "ok"; plan: RegistrationPlan } | { status: "skipped"; reason: string };

/**
 * 显式 override 条目的最小形态守卫（models 数组元素 → pi 模型定义）：非空字符串 id。
 * 只挡「组不出可用模型」的残缺条目，字段完整性归 pi 注册期校验（R4）。
 */
function isModelOverrideEntry(entry: unknown): entry is ProviderModelConfig {
	return isRecordObject(entry) && typeof entry.id === "string" && entry.id !== "";
}

/** 附加段模板查找（instanceOf 命中 taijiExtra 快照成员 = pi 内置目录之外的唯一合法 base）。 */
function findTaijiExtraTemplate(baseId: string): TaijiExtraTemplate | undefined {
	return TAIJI_EXTRA_TEMPLATES.find((template) => template.id === baseId);
}

/**
 * 附加段实例的 refreshModels 钩子：pi 每次注册表刷新时重算「模板 ⊕ 远程元数据」合并集
 * （G8 动态跟随；源侧带 mtime 短路，零网络）。远程元数据不可读 → undefined = 本次不发布
 * 新列表（R7 同款：不因瞬时读失败把可见集合改掉；pi 实装语义下保留的是注册期清单，
 * 见 taiji-extra-model-source 头注释）。
 */
function makeTaijiExtraModelsHook(
	template: TaijiExtraTemplate,
	gatewayBaseUrl: string | undefined,
	taijiExtra: TaijiExtraModelSource,
): RefreshModelsFn {
	return async () => {
		const read = taijiExtra.currentModels(template, gatewayBaseUrl);
		return read.status === "degraded" ? undefined : read.models;
	};
}

/**
 * 实例条目 → 注册计划。字段级问题走 skipped（R4：跳过该条不影响其余），不抛错。
 * 导出供真机组合测试（instances-bridge-pi-runtime.test.ts）复用同一映射单源。
 *
 * taijiExtra = 附加段模型源（模板快照 ⊕ 远程元数据的读侧）。null = 按无补丁的纯模板注册
 * 且不挂钩子——生产入口（injectProviderInstances）恒注入，null 只服务直接调用本函数的
 * 测试与工具路径。
 */
export function toRegistrationPlan(
	instance: ProviderInstance,
	overlayBridge: CatalogOverlayBridge | null,
	taijiExtra: TaijiExtraModelSource | null = null,
): PlanResult {
	// 防御性 oauth 跳过：一期实例凭据只有 apiKey 形态（runtime create 已拒绝 oauth——
	// api.md 明确不做表），手工编辑残留的 oauth 字段条目不注册不炸。in 判定 = 键存在
	// 即跳过（文件里出现的 oauth 键只有残贸编辑一种来历）。
	if ("oauth" in instance) {
		return {
			status: "skipped",
			reason: "has an oauth field — oauth instances do not exist in phase 1 (runtime create rejects them); fix or remove the entry",
		};
	}
	const baseId = instance.instanceOf;
	const inPiCatalog = (getBuiltinProviders() as string[]).includes(baseId);
	// 附加段模板：instanceOf 不在 pi 内置目录时，只有命中 taijiExtra 快照成员才有模型源可注册
	const extraTemplate = inPiCatalog ? undefined : findTaijiExtraTemplate(baseId);
	if (!inPiCatalog && extraTemplate === undefined) {
		return {
			status: "skipped",
			reason: `instanceOf "${baseId}" is neither a pi builtin catalog member nor a taijiExtra template — `
				+ "there is no base model set to register",
		};
	}
	// 附加段实例的网关端点：空白视同未配置（与 runtime 读侧「空白 = 未配置」同判）
	const gatewayBaseUrl = extraTemplate !== undefined && instance.baseUrl !== undefined && instance.baseUrl.trim() !== ""
		? instance.baseUrl
		: undefined;

	const config: ProviderConfig = {};
	// 展示名仅展示不参与身份判定；缺省不传 = pi merge 继承 base 名（后缀新 id 落回
	// providerId 兜底）——不发明「base 名 + 后缀」派生（那是 runtime 读侧的展示派生域）。
	// 附加段同 id 实例例外：pi 侧没有 base 名可继承，显式继承模板名（与「同 id 继承 base」同构）。
	if (instance.name !== undefined) config.name = instance.name;
	else if (extraTemplate !== undefined && instance.id === baseId) config.name = extraTemplate.name;
	if (extraTemplate === undefined) {
		// baseUrl 仅显式配置时传（省略 = 纯凭据多账号形态，同 id 继承 base 端点）
		if (instance.baseUrl !== undefined) config.baseUrl = instance.baseUrl;
	} else {
		// 附加段：实例网关（空白视同未配置），缺省回落模板 provider 级端点——pi 侧没有
		// base 端点可继承，远程追加的模型省略 baseUrl 时 pi 取 provider 级值
		config.baseUrl = gatewayBaseUrl ?? extraTemplate.baseUrl;
	}
	// 附加段：provider 级协议回落模板值（远程追加的模型省略 api 时 pi 取 provider 级值）
	if (extraTemplate !== undefined) config.api = extraTemplate.api;
	// apiKey 原样透传（明文 / $ENV 由 pi 原生解析；缺失照常注册 = C1-3 base 形态在册）
	if (instance.apiKey !== undefined) config.apiKey = instance.apiKey;
	if (instance.headers !== undefined) config.headers = instance.headers;
	if (instance.authHeader !== undefined) config.authHeader = instance.authHeader;

	if (Array.isArray(instance.models) && instance.models.length > 0) {
		// 显式 override（schema 预留位，宽容读）：整表覆盖语义透传，不挂钩子。逐条最小
		// 形态守卫（非空 string id）既是 pi 注册期校验的前置过滤，也拦住「id 缺失也能
		// 组出残缺模型」的 pi 侧盲区；字段完整性仍由 pi validateExtensionProvider 兑底
		// （R4 抛错跳过）。非数组形态宽容读为缺省（手工编辑残贸 → 继承 base 集合）。
		const overrideModels: ProviderModelConfig[] = [];
		for (const entry of instance.models) {
			if (!isModelOverrideEntry(entry)) {
				return {
					status: "skipped",
					reason: "models override contains an entry without a non-empty string id — fix or remove the entry",
				};
			}
			overrideModels.push(entry);
		}
		config.models = overrideModels;
	} else if (extraTemplate !== undefined) {
		// 附加段：同 id 与后缀一律显式清单——pi 侧没有 base 定义可继承（不在内置目录、实例
		// 零 models.json 写入），省略 models = 空集。清单 = 模板 ⊕ 远程元数据（已按实例网关
		// 逐条改写 baseUrl）；读侧不可用时降级为纯模板（快照好于不注册）。挂 refreshModels
		// 钩子在 pi 刷新时重算合并集——远程元数据变化在下次刷新即生效，无需重开会话。
		config.models = taijiExtra === null
			? resolveTaijiExtraModels(extraTemplate, undefined, gatewayBaseUrl)
			: taijiExtra.currentModels(extraTemplate, gatewayBaseUrl).models;
		if (taijiExtra !== null) {
			config.refreshModels = makeTaijiExtraModelsHook(extraTemplate, gatewayBaseUrl, taijiExtra) as ProviderConfig["refreshModels"];
		}
	} else if (instance.id !== baseId) {
		// 后缀形态：models 省略 = 空集（实装探针修正，见头注释）——显式携带 base 当前
		// 模型集 + refreshModels 钩子动态跟随。同 id 形态省略 models = 真继承，不进此支。
		config.models = currentBaseModels(baseId, overlayBridge);
		config.refreshModels = makeBaseModelsHook(baseId, overlayBridge) as ProviderConfig["refreshModels"];
	}

	return {
		status: "ok",
		plan: { id: instance.id, baseId, config, fingerprint: JSON.stringify(config) },
	};
}

/** 一批实例 → 期望注册集（id → plan）。跳过 / 停用在此记日志并排除。 */
function computeDesired(
	instances: ProviderInstance[],
	overlayBridge: CatalogOverlayBridge | null,
	taijiExtra: TaijiExtraModelSource,
): { desired: Map<string, RegistrationPlan>; skipped: number; disabled: number } {
	const desired = new Map<string, RegistrationPlan>();
	let skipped = 0;
	let disabled = 0;
	for (const instance of instances) {
		if (instance.enabled === false) {
			// 开关表 R1：enabled:false = 注册层过滤，定义与凭据保留
			logger.debug(`instance not registered: ${flattenForLog(instance.id)} (enabled=false)`);
			disabled += 1;
			continue;
		}
		const result = toRegistrationPlan(instance, overlayBridge, taijiExtra);
		if (result.status === "skipped") {
			logger.warn(`instance skipped: ${flattenForLog(instance.id)} — ${flattenForLog(result.reason)}`);
			skipped += 1;
			continue;
		}
		// 重复 id 不特判（merge 天然幂等，见头注释）；Map 同键后写覆盖前写 = 注册面以
		// 文件中后一条目为准
		desired.set(result.plan.id, result.plan);
	}
	return { desired, skipped, disabled };
}

// ──────────────────────── 注册执行 ────────────────────────

/** 注册单个实例（工厂期与对账共用注册体）：R4 抛错捕获在此，成功才入已注册集。 */
function registerInstance(pi: ExtensionAPI, registered: Map<string, string>, plan: RegistrationPlan): boolean {
	try {
		pi.registerProvider(plan.id, plan.config);
		registered.set(plan.id, plan.fingerprint);
		logger.debug(
			`instance registered: ${flattenForLog(plan.id)} (base ${flattenForLog(plan.baseId)}, `
			+ `${plan.config.models === undefined ? "inherited model set" : `${plan.config.models.length} models`})`,
		);
		return true;
	} catch (err) {
		// R4：结构校验失败等——不阻断其他实例的注册；失败者不入已注册集，对账自动重试
		const message = err instanceof Error ? err.message : String(err);
		logger.error(
			`registerProvider failed for instance ${flattenForLog(plan.id)}: ${flattenForLog(message)} — skipped, the entry stays in `
			+ "provider-instances.json and the session-start reconcile retries it",
		);
		registered.delete(plan.id);
		return false;
	}
}

/** 撤销单个实例的注册（删除 / 停用 / 重建前半程共用）。 */
function unregisterInstance(pi: ExtensionAPI, registered: Map<string, string>, id: string): void {
	try {
		pi.unregisterProvider(id);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.error(`unregisterProvider failed for instance ${flattenForLog(id)}: ${flattenForLog(message)} — the pi-side entry may linger until the next reconcile`);
	}
	registered.delete(id);
}

/**
 * 把已注册集对齐到期望集（对账核心）：消失 / 停用 → unregister；新增 → register；
 * 指纹变化 → unregister + register 重灌（merge 撤不掉旧字段，见头注释）。返回是否有
 * 注册面变化。
 */
function reconcileTo(
	pi: ExtensionAPI,
	registered: Map<string, string>,
	desired: Map<string, RegistrationPlan>,
): boolean {
	let removed = 0;
	let rebuilt = 0;
	let added = 0;
	for (const id of [...registered.keys()]) {
		if (desired.has(id)) continue;
		unregisterInstance(pi, registered, id);
		removed += 1;
	}
	for (const [id, plan] of desired) {
		const previous = registered.get(id);
		if (previous === plan.fingerprint) continue;
		if (previous !== undefined) {
			unregisterInstance(pi, registered, id);
			rebuilt += 1;
		} else {
			added += 1;
		}
		registerInstance(pi, registered, plan);
	}
	if (removed + rebuilt + added > 0) {
		logger.debug(
			`instances reconcile: ${added} registered, ${rebuilt} rebuilt, ${removed} unregistered `
			+ `(${registered.size} active)`,
		);
	}
	return removed + rebuilt + added > 0;
}

// ──────────────────────── 入口 ────────────────────────

/** 工厂期入口的返回值：session_start 注册对账入口（index.ts 接线用）。 */
export type ProviderInstancesBridge = {
	/**
	 * 注册对账（session_start 同步调用一次；index.ts 中先于目录投喂对账，顺序理由在
	 * index.ts）：重读 provider-instances.json 与上次加载差集 → 增量 register /
	 * unregister / 重灌。损坏 / 不可读 → 不动作并保持已注册集（已注册实例继续可用，
	 * R7 同款保守语义；恢复路径 = 文件修复后的下一次 session_start）。返回是否有
	 * 注册面变化。
	 */
	reconcile(): boolean;
};

/**
 * 工厂期实例注册入口（与 injectCatalogOverlay 同一工厂期、同一 R1 门）。
 *
 * 返回值 = session_start 注册对账入口；R1（TAIJI_AGENT_DATA_DIR 缺失 = 非 taiji 托管
 * 环境）返回 null——调用方整条跳过，零文件访问、零注册。工厂期文件损坏 / 不可读不
 * 阻断扩展加载（R2 变体）：零注册 + error/warn 日志，对账入口照常返回，文件修复后
 * 下一次 session_start 重建注入。
 */
export function injectProviderInstances(
	pi: ExtensionAPI,
	overlayBridge: CatalogOverlayBridge | null,
): ProviderInstancesBridge | null {
	const dataDir = nonEmptyDataDir();
	if (dataDir === null) return null; // R1：原生 pi 用户的 pass-through 设计态
	const filePath = getProviderInstancesPath(dataDir);
	/** 附加段模型源（模板 ⊕ 远程元数据读侧）：构造零 IO，只在有附加段实例时才读域缓存。 */
	const taijiExtra = createTaijiExtraModelSource(dataDir);
	/** 已注册实例 id → 注册面指纹（对账差集的比较基准）。 */
	const registered = new Map<string, string>();

	const read = readInstancesFile(filePath);
	if (read.status === "corrupt" || read.status === "unreadable") {
		logReadFailure(read, filePath);
	} else if (read.status === "ok") {
		const { desired, skipped, disabled } = computeDesired(read.instances, overlayBridge, taijiExtra);
		for (const plan of desired.values()) registerInstance(pi, registered, plan);
		logger.debug(
			`instances bridge loaded from ${filePath}: ${registered.size} registered, `
			+ `${skipped} skipped, ${disabled} disabled, ${read.instances.length} entries`,
		);
	}
	// absent：零实例常态，安静（R2）

	return {
		reconcile: (): boolean => {
			const pass = readInstancesFile(filePath);
			if (pass.status === "corrupt" || pass.status === "unreadable") {
				logReadFailure(pass, filePath);
				return false;
			}
			// absent：文件被删除 = 全部实例被移除，差集语义照常撤销（把 registered 清空）
			const { desired } = pass.status === "ok"
				? computeDesired(pass.instances, overlayBridge, taijiExtra)
				: { desired: new Map<string, RegistrationPlan>() };
			return reconcileTo(pi, registered, desired);
		},
	};
}
