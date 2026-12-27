/**
 * 项目级 force-background 白名单加载（G3-1，安全信任边界由本文件头承载）。
 *
 * 从命令 cwd 向上定位项目根（首个含 pnpm-workspace.yaml 或 .git 的祖先目录；.git
 * 文件（bare worktree 形态）与目录（普通 repo）均算），读取
 * <项目根>/configs/base-tool-enhance.json。项目级配置的信任边界 = 只允许**安全追加**
 * forceBackgroundPatterns：本加载器结构上只产出 string[]，不读也不提供
 * disableBuiltinForcePatterns / timeout / 并发上限等任何开关——项目文件永远无法关闭
 * 内置组或放宽限制，用户全局配置（config.ts）对全部开关保持唯一权威。
 *
 * 逐条正则经三道闸（正则源自仓库文件，仍不做无界信任——长度上限 + 嵌套量词静态
 * 拒绝 + 防御性编译），单条坏项丢弃不拖垮其余（与 config.ts normalize 同风格）。
 *
 * 缓存范式与包内全局配置（config.ts → llm-shared loadConfig）同款：mtime+size 双 key
 * 读时刷新缓存——文件未变（stat 的 mtimeMs+size 都没变）直接返回上次校验结果，跳过
 * 重读 / 重解析 / 三道闸；变了自动失效重读，热重载契约不变（同进程改文件不重启即
 * 生效，改文件必然改变 mtime 或 size）。文件级问题（坏 JSON / 键非数组）同样按当前
 * mtime+size 缓存空结果，坏文件不再每次 execute 重复读重复告警（mtime 变化即失效，
 * 修好文件下一次调用生效）。已知 limitation 与 loadConfig 相同：同毫秒同字节大小的
 * 两次写入会误命中缓存（概率极低，权衡采用）。项目根定位（resolveProjectRoot）
 * 不走缓存：O(目录深度) 次 existsSync 量级很小，保持实时可让运行中新建的项目根 /
 * 配置文件在下一次调用即被发现。
 */

import { existsSync, readFileSync, statSync, type Stats } from "node:fs";
import path from "node:path";

import { isEnoentError, isRecord, toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

const logger = getLogger("base-tool-enhance");

/** 项目根标记：pnpm-workspace.yaml（workspace 根）或 .git（repo 目录 / worktree 文件均算）。 */
const PROJECT_ROOT_MARKERS = ["pnpm-workspace.yaml", ".git"] as const;

/** 项目级配置文件相对项目根的路径（configs/ 是通用落点，不绑定任何项目专属目录）。 */
const PROJECT_CONFIG_RELATIVE_PATH = path.join("configs", "base-tool-enhance.json");

/** 单条正则源长度上限：白名单正则都是短模式，超长基本是误配置或攻击载荷。 */
const MAX_PATTERN_SOURCE_LENGTH = 200;

/**
 * 嵌套量词静态拒绝（保守启发式）：量词化分组内再含无界量词（如 `(?:\S+\s+)*`）是
 * ReDoS 灾难形态。启发式只拦「分组内容无嵌套括号」的扁平形态；嵌套量词分组（如
 * `(?:(?:a+)b+)*`）不命中本闸，会经下方 new RegExp 编译进匹配引擎——这是已知留白
 * 而非保守方向。实际兜底 = 项目配置文件作者信任：配置随仓库分发（作者即代码作者），
 * 白名单条目是命令锚定的字面模式，量词化分组极少必要。与内置锚定的手工审核互补。
 */
const NESTED_QUANTIFIER_RE = /\((?:\?:)?[^()*]*[*+]\)[*+{]/;

/**
 * 从 cwd 向上定位项目根：首个含任一 PROJECT_ROOT_MARKERS 的祖先目录。
 * existsSync 对文件与目录都返回 true，天然覆盖 .git 的两种布局。
 * 到文件系统根仍无标记 → undefined（不在任何项目内，项目级配置不生效）。
 */
export function resolveProjectRoot(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	for (;;) {
		for (const marker of PROJECT_ROOT_MARKERS) {
			if (existsSync(path.join(dir, marker))) return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** 缓存条目：mtime+size 双 key（llm-shared loadConfig 同款）+ 三道闸校验通过的源串列表。 */
interface ProjectPatternsCacheEntry {
	mtimeMs: number;
	size: number;
	patterns: string[];
}

/** 模块级缓存：key = <项目根>/configs/base-tool-enhance.json 绝对路径。配置只读，单进程多 session 共享安全。 */
const projectPatternsCache = new Map<string, ProjectPatternsCacheEntry>();

/** 文件级问题（读失败 / 坏 JSON / 根非对象 / 键非数组）的空结果随当前 mtime+size 入缓存。 */
function cacheEmptyPatterns(filePath: string, stat: Stats): void {
	projectPatternsCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, patterns: [] });
}

/**
 * 加载项目级 forceBackgroundPatterns（每条已经过字符串/长度/嵌套量词/可编译校验）。
 * 无项目根、无配置文件、坏 JSON、根非 JSON 对象、键非数组 → 空数组（文件级问题
 * 逐级 warn 指向具体路径与修复动作，随 mtime+size 缓存只在文件变化时重告警）；
 * 单条坏项丢弃，其余保留。文件未变时走缓存返回，零重读零重校验。
 */
export function loadProjectForcePatterns(cwd: string): string[] {
	const root = resolveProjectRoot(cwd);
	if (root === undefined) return [];
	const filePath = path.join(root, PROJECT_CONFIG_RELATIVE_PATH);
	let stat: Stats;
	try {
		stat = statSync(filePath);
	} catch (err) {
		// 文件不存在是绝大多数项目的常态（可选的项目级配置），静默返回——本函数每次
		// bash 调用都执行，缺文件也 warn 会把日志刷成噪音，掩盖真正的坏配置告警；
		// 不缓存（同 loadConfig 对缺文件的语义），文件创建后下一次调用自动生效
		if (!isEnoentError(err)) {
			logger.warn(
				`Project force-background config unreadable (${toErrorMessage(err)}), ` +
					`no project patterns loaded. Fix or remove ${filePath}.`,
			);
		}
		return [];
	}
	const cached = projectPatternsCache.get(filePath);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		// 返回副本：防调用方原地改写污染缓存
		return [...cached.patterns];
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(filePath, "utf8"));
	} catch (err) {
		if (isEnoentError(err)) return []; // stat 与 read 之间被删除的竞态：静默，不缓存
		logger.warn(
			`Project force-background config unreadable (${toErrorMessage(err)}), ` +
				`no project patterns loaded. Fix or remove ${filePath}.`,
		);
		cacheEmptyPatterns(filePath, stat);
		return [];
	}
	if (!isRecord(raw)) {
		logger.warn(`Project force-background config root is not a JSON object, ignored: ${filePath}.`);
		cacheEmptyPatterns(filePath, stat);
		return [];
	}
	const rawPatterns = raw.forceBackgroundPatterns;
	if (rawPatterns === undefined) {
		cacheEmptyPatterns(filePath, stat);
		return [];
	}
	if (!Array.isArray(rawPatterns)) {
		logger.warn(
			`Project config key 'forceBackgroundPatterns' must be an array (got ${typeof rawPatterns}), ` +
				`no project patterns loaded. Fix or remove it in ${filePath}.`,
		);
		cacheEmptyPatterns(filePath, stat);
		return [];
	}
	const valid: string[] = [];
	rawPatterns.forEach((item, index) => {
		if (typeof item !== "string") {
			logger.warn(`Project config 'forceBackgroundPatterns[${index}]' is not a string, dropped (${filePath}).`);
			return;
		}
		if (item.length > MAX_PATTERN_SOURCE_LENGTH) {
			logger.warn(
				`Project config 'forceBackgroundPatterns[${index}]' exceeds ${MAX_PATTERN_SOURCE_LENGTH} chars, ` +
					`dropped (${filePath}).`,
			);
			return;
		}
		if (NESTED_QUANTIFIER_RE.test(item)) {
			logger.warn(
				`Project config 'forceBackgroundPatterns[${index}]' has nested unbounded quantifiers ` +
					`(ReDoS risk), dropped (${filePath}).`,
			);
			return;
		}
		try {
			new RegExp(item);
		} catch (err) {
			logger.warn(
				`Project config 'forceBackgroundPatterns[${index}]' is not a valid regex (${item}), dropped: ` +
					`${toErrorMessage(err)} (${filePath}).`,
			);
			return;
		}
		valid.push(item);
	});
	projectPatternsCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, patterns: valid });
	// 返回副本：防调用方原地改写污染缓存
	return [...valid];
}
