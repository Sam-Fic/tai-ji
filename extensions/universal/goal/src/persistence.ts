/**
 * 持久化层 — serialize/deserialize + history entry 构造
 *
 * FR-5：必填字段缺失直接 throw；旧格式容忍面（time_limited → budget_limited 迁移、
 * successCriteria 旧格式归一、defer 去重锚缺省归空、slug 可选解析、
 * tasks 及未知字段白名单忽略）见 deserializeState 各迁移点注释。零 Pi 依赖。
 */

import { NO_PROGRESS_HARD_LIMIT } from "@zhushanwen/extension-protocol";
import type { GoalRuntimeState, GoalStatus } from "./engine/types";
import type { GoalHistoryEntry } from "./ports";

// ── 常量 ──────────────────────────────────────────────

export const ENTRY_TYPE = "goal-state";
export const HISTORY_ENTRY_TYPE = "goal-history";

// ── serialize（深拷贝，纯函数）────────────────────────

export function serializeState(state: GoalRuntimeState): GoalRuntimeState {
	return {
		...state,
		budget: { ...state.budget },
	};
}

// ── deserialize（FR-5 严格解析，缺必填字段 throw）──────────

/**
 * 旧持久化状态归一化（唯一迁移点）。
 *
 * npm pi-goal 0.7.x（base 968b9d76）经 finalizeAndPersist 真实写入过 `time_limited`（时间预算
 * 维度，新状态机已删除该状态）。若不归一化，升级用户持有该状态的 goal 会功能死锁：
 * /goal clear 的 transitionStatus 查表 throw、goal_control create 误报 already active、
 * resume/update 被 isActiveStatus 检查拒绝——唯一出口是手动删 session 文件。
 * 归一化为语义最接近的 `budget_limited`（预算耗尽终态），clear 走 isTerminalStatus 快速路径。
 * 其余值原样透传（不做值域校验，保持现状）。
 */
function normalizeStatus(status: string): GoalStatus {
	return status === "time_limited" ? "budget_limited" : (status as GoalStatus);
}

/**
 * successCriteria 旧数据迁移（W1：string → string[]）。
 *
 * 输入形态与归一规则（plan 决策①②③⑤）：
 * - undefined/null → undefined
 * - string（旧格式自由文本）→ 按行拆分（/\r\n|\r|\n/ 覆盖 LF/CR/CRLF 三形态）+ 逐条 trim + 去空行；
 *   拆分结果为空（全空白、纯分隔符）→ undefined（空态归一）；超 8 条不截断（迁移容忍旧数据）
 * - string[]（新格式）→ every-string 则原样保留（不二次拆分、不 trim，round-trip 一致）；
 *   非 every-string（嵌套数组/null/数值元素）→ undefined（防御性丢弃——criteria 是 optional 字段，
 *   降级优于下游 escapeXmlText/.trim 的 TypeError throw）
 * - 其他类型（number/boolean）→ undefined
 */
function normalizeSuccessCriteria(raw: unknown): string[] | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (Array.isArray(raw)) {
		return raw.every((item) => typeof item === "string") ? (raw as string[]) : undefined;
	}
	if (typeof raw === "string") {
		const items = raw
			.split(/\r\n|\r|\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		return items.length > 0 ? items : undefined;
	}
	return undefined;
}

/**
 * 反序列化持久化 state。
 *
 * 向后兼容：旧 entry 可能含 `tasks` 字段（task CRUD 删除前的格式），此处忽略不 throw。
 * 其余必填字段缺失仍 throw（FR-5）。
 */
export function deserializeState(data: Record<string, unknown>): GoalRuntimeState {
	const req = <T>(key: string): T => {
		if (!(key in data) || data[key] === undefined) {
			throw new Error(`Missing required field: ${key}`);
		}
		return data[key] as T;
	};

	return {
		goalId: req("goalId"),
		objective: req("objective"),
		// successCriteria：结构化为 string[]（W1）。向后兼容三种旧格式：
		// 1. undefined（旧数据无此字段）→ undefined
		// 2. string（单条自由文本）→ 按行拆分为 string[]（空态归一 undefined，见 normalizeSuccessCriteria）
		// 3. string[]（新格式）→ every-string 原样保留；脏元素防御性丢弃为 undefined
		successCriteria: normalizeSuccessCriteria(data.successCriteria),
		// slug 用可选解析：旧持久化数据无此字段，不能误用 req()（否则旧数据 throw → state 全丢，GAP-4）
		slug: data.slug as string | undefined,
		// 旧数据迁移：0.7.x 的 time_limited → budget_limited（见 normalizeStatus）
		status: normalizeStatus(req<string>("status")),
		tokensUsed: req("tokensUsed"),
		timeStartedAt: req("timeStartedAt"),
		timeUsedSeconds: req("timeUsedSeconds"),
		budget: req("budget"),
		budgetLimitSteeringSent: req("budgetLimitSteeringSent"),
		lastBlockerReason: req("lastBlockerReason"),
		tokenWarning70Sent: req("tokenWarning70Sent"),
		tokenWarning90Sent: req("tokenWarning90Sent"),
		lastTurnTokensUsed: req("lastTurnTokensUsed"),
		currentTurnIndex: req("currentTurnIndex"),
		// defer 通知去重锚：旧持久化数据无此字段 → 空集。slug 同款可选解析惯例
		//（不 throw 丢整个 state，GAP-4）。
		lastDeferredPendingIds: normalizeStringArray(data.lastDeferredPendingIds),
		// noAsk 可选解析：旧持久化数据无此字段 → undefined（按未托管处理）；
		// 非 boolean 脏值防御性丢弃（谓词 === true 判定，脏值即未托管）。
		noAsk: typeof data.noAsk === "boolean" ? data.noAsk : undefined,
		// noProgressTurns 可选解析：旧持久化数据无此字段 → undefined（按 0 处理，
		// 保守方向不误停）；非有限数字脏值防御性丢弃（与 noAsk 同款可选解析惯例，
		// 不 throw 丢整个 state，GAP-4）。有限数字夹紧 [0, NO_PROGRESS_HARD_LIMIT]：
		// 负值/超上限归界，非整数归 0——计数器不可能为负或超硬阈值，脏值只能来自
		// 手改 session 文件；不夹紧则一次脏读即可跳过升级文案直触自动停（无进展
		// 双阈值 C4 的判定基准被外部污染）。
		noProgressTurns:
			typeof data.noProgressTurns === "number" && Number.isFinite(data.noProgressTurns)
				? Number.isInteger(data.noProgressTurns)
					? Math.min(Math.max(data.noProgressTurns, 0), NO_PROGRESS_HARD_LIMIT)
					: 0
				: undefined,
	};
}

/** string[] 字段归一化：every-string 原样保留，其余（含 undefined）→ []。 */
function normalizeStringArray(raw: unknown): string[] {
	return Array.isArray(raw) && raw.every((item) => typeof item === "string") ? raw : [];
}

// ── makeHistoryEntry ─────────────────────────────────

/**
 * 从 state 构造 GoalHistoryEntry（纯函数）。
 */
export function makeHistoryEntry(state: GoalRuntimeState): GoalHistoryEntry {
	return {
		goalId: state.goalId,
		objective: state.objective,
		successCriteria: state.successCriteria,
		slug: state.slug,
		status: state.status,
		elapsedSeconds: Math.floor(state.timeUsedSeconds),
		timestamp: Date.now(),
	};
}
