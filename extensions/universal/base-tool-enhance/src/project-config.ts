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
 * 不缓存：每次调用直接读文件，与包内「热重载契约」一致（改文件不重启即生效）。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { isEnoentError, isRecord, toErrorMessage } from "@zhushanwen/pi-ext-guards";
import { getLogger } from "@zhushanwen/pi-extension-logger";

const logger = getLogger("base-tool-enhance");

/** 项目根标记：pnpm-workspace.yaml（workspace 根）或 .git（repo 目录 / worktree 文件均算）。 */
const PROJECT_ROOT_MARKERS = ["pnpm-workspace.yaml", ".git"] as const;

/** 项目级配置文件相对项目根的路径（configs/ 是通用落点，不绑定任何项目专属目录）。 */
const PROJECT_CONFIG_RELATIVE_PATH = path.join("configs", "base-tool-enhance.json");

/** 单条正则源长度上限：白名单正则都是短模式，超长基本是误配置或攻击载荷。 */
const MAX_PATTERN_SOURCE_LENGTH = 200;

/**
 * 嵌套量词静态拒绝（保守启发式）：量词化分组内再含无界量词（如 `(?:\S+\s+)*`）是
 * ReDoS 灾难形态。启发式只认「分组内容无嵌套括号」的扁平形态，嵌套分组漏判属保守
 * 方向（漏判不拦截、不放过灾难形态），与内置锚定的手工审核互补。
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

/**
 * 加载项目级 forceBackgroundPatterns（每条已经过字符串/长度/嵌套量词/可编译校验）。
 * 无项目根、无配置文件、坏 JSON、根非 JSON 对象、键非数组 → 空数组（文件级问题
 * 逐级 warn 指向具体路径与修复动作）；单条坏项丢弃，其余保留。
 */
export function loadProjectForcePatterns(cwd: string): string[] {
	const root = resolveProjectRoot(cwd);
	if (root === undefined) return [];
	const filePath = path.join(root, PROJECT_CONFIG_RELATIVE_PATH);
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(filePath, "utf8"));
	} catch (err) {
		// 文件不存在是绝大多数项目的常态（可选的项目级配置），静默返回——本函数每次
		// bash 调用都执行，缺文件也 warn 会把日志刷成噪音，掩盖真正的坏配置告警
		if (isEnoentError(err)) return [];
		logger.warn(
			`Project force-background config unreadable (${toErrorMessage(err)}), ` +
				`no project patterns loaded. Fix or remove ${filePath}.`,
		);
		return [];
	}
	if (!isRecord(raw)) {
		logger.warn(`Project force-background config root is not a JSON object, ignored: ${filePath}.`);
		return [];
	}
	const rawPatterns = raw.forceBackgroundPatterns;
	if (rawPatterns === undefined) return [];
	if (!Array.isArray(rawPatterns)) {
		logger.warn(
			`Project config key 'forceBackgroundPatterns' must be an array (got ${typeof rawPatterns}), ` +
				`no project patterns loaded. Fix or remove it in ${filePath}.`,
		);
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
	return valid;
}
