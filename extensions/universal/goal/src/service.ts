/**
 * Service 协调层 — 命令/事件入口（applyEvent）
 *
 * D-21: 不合并为单一 applyCommand。命令/事件路径在触发方/返回值/并发模型上全不同。
 * engine 层纯函数是真正共享层。
 *
 * D-16: service 不持有 ctx，通过 ports 参数接收能力。
 *
 * FR-3.1: createGoal 唯一创建入口（/goal set 与 goalInit slot 都走它）
 * FR-3.3: finalizeAndPersist 唯一终态序列入口（finalizeGoal → persist）
 *         finalizeGoal 只做 transitionStatus + writeHistory（纯）
 *
 * D50：预算族退役——token 记账不再持久化（session.usage 会话内存，engine/usage-memory），
 * 持久化语义只承载方向与进度状态。
 */

import { createGoalState, isActiveStatus, transitionStatus } from "./engine/goal";
import type { GoalRuntimeState, GoalStatus } from "./engine/types";
import { accumulateTokens } from "./engine/usage-memory";
import { makeHistoryEntry, serializeState } from "./persistence";
import type {
	GoalHistoryEntry,
	MessagingPort,
	PersistencePort,
	SessionPort,
	UiPort,
} from "./ports";
import { updateWidget } from "./projection/widget";
import type { GoalSession } from "./session";

// ── Ports 组合 ────────────────────────────────────────

export interface ServicePorts {
	persistence: PersistencePort;
	ui: UiPort;
	messaging: MessagingPort;
	session: SessionPort;
}

// ── 持久化辅助 ────────────────────────────────────────

/**
 * serialize + appendState。
 *
 * 导出供 command-adapter / goal-control-adapter 复用（DRY：所有路径共用同一持久化语义）。
 */
export function persistState(session: GoalSession, ports: ServicePorts): void {
	if (!session.state) return;
	ports.persistence.appendState(serializeState(session.state));
}

/**
 * 事件路径 persist + updateWidget。
 *
 * 与 {@link persistState}（command/tool 路径）的差异：事件路径多 updateWidget + 可选 checkStale。
 *
 * @returns true 表示 state 已被新 goal 覆盖（checkStale 触发），调用方应中止后续副作用
 */
export function persistAndUpdate(
	session: GoalSession,
	ports: ServicePorts,
	checkStale?: (() => boolean) | undefined,
): boolean {
	if (!session.state) return false;
	ports.persistence.appendState(serializeState(session.state));
	if (checkStale?.()) return true;
	updateWidget(session, ports.ui);
	return false;
}

// ── FR-3.1 唯一创建入口 ──────────────────────────────

/**
 * 唯一创建入口。两个调用源都走它：
 * - goal_control create（toolcall，AI 提供 slug + objective + successCriteria）
 * - goal 桥（bridge.ts，跨模块编程式入口）
 *
 * 注：/goal <objective> 命令路径已改为提示词触发器——不直接调本函数，
 * 而是发 custom message 让 AI 调 goal_control create（slug + successCriteria 由 AI 生成）。
 *
 * @param slug AI 生成的短标识（optional，仅 widget 标题 + history 用）
 * @param successCriteria 成功标准（optional，由 AI 推导或外部传入；注入 prompt 指导完成验证）
 * @param initialNoAsk 托管创建（optional）：首个落盘快照直接含 noAsk=true（P5 单写——
 *   半写回退不再落回无 noAsk 的中间快照；noProgressTurns 归零同 /no-ask on 托管口径）
 * @returns true 如果创建成功，false 如果已有 active goal（拒绝创建）
 */
export function createGoal(
	session: GoalSession,
	objective: string,
	ports: ServicePorts,
	slug?: string,
	successCriteria?: string[],
	initialNoAsk?: boolean,
): boolean {
	// 已有 active goal → 拒绝
	if (session.state && isActiveStatus(session.state.status)) {
		return false;
	}

	session.state = createGoalState(objective, slug, successCriteria);
	if (initialNoAsk === true) {
		session.state.noAsk = true;
		session.state.noProgressTurns = 0;
	}

	persistState(session, ports);
	return true;
}

// ── FR-3.3 唯一终态序列入口 ──────────────────────────

/**
 * 唯一终态序列入口（FR-3.3 / AC-3）。
 *
 * 收尾所有 active→terminal 转换的完整副作用序列——command-adapter（clear）、
 * goal-control-adapter（complete）共用同一 `transitionStatus + writeHistory + appendState` 序列。
 *
 * 序列（严格顺序）：
 * 1. finalizeGoal(state, terminalStatus, ports)
 *    — transitionStatus(终态检查) + appendHistory（FR-8.7 矩阵）
 * 2. ports.persistence.appendState(serializeState(state))（持久化终态 state）
 *
 * @param state runtime state（mutate）
 * @param terminalStatus 目标终态（complete / cancelled）
 * @param ports ServicePorts（persistence.appendHistory + appendState）
 */
export function finalizeAndPersist(
	state: GoalRuntimeState,
	terminalStatus: GoalStatus,
	ports: ServicePorts,
): void {
	finalizeGoal(state, terminalStatus, ports);
	ports.persistence.appendState(serializeState(state));
}

/**
 * 终态变更 + 写 history（纯状态变更，不含 persist / clearSession）。
 *
 * 被 {@link finalizeAndPersist} 内部调用，也可单独调用（如仅需状态变更 + history）。
 * 按 FR-8.7 矩阵：所有终态都写 history（blocked 是中间态，不走此入口）。
 */
export function finalizeGoal(
	state: GoalRuntimeState,
	terminalStatus: GoalStatus,
	ports: ServicePorts,
): void {
	state.status = transitionStatus(state.status, terminalStatus);

	// FR-8.7: 所有终态都写 history（blocked 是中间态，不走此入口）
	const entry: GoalHistoryEntry = makeHistoryEntry(state);
	ports.persistence.appendHistory(entry);
}

// ── 路径 B：applyEvent ────────────────────────────────

/** message_end 事件数据形状（运行时解析后的可信形状） */
interface MessageEndEventData {
	message?: {
		role?: string;
		usage?: { input?: number; output?: number; cacheRead?: number; totalTokens?: number };
	};
}

/**
 * message_end 事件数据运行时解析（unknown → 可信形状）。
 * 替代全可选结构断言（taste/no-unsafe-cast）：逐字段校验类型后构造，非法输入返回 null。
 */
function toMessageEndData(eventData: unknown): MessageEndEventData | null {
	if (typeof eventData !== "object" || eventData === null) return null;
	const message = (eventData as Record<string, unknown>).message;
	if (typeof message !== "object" || message === null) return null;
	const raw = message as Record<string, unknown>;
	const rawUsage = raw.usage;
	let usage: NonNullable<MessageEndEventData["message"]>["usage"];
	if (typeof rawUsage === "object" && rawUsage !== null) {
		const u = rawUsage as Record<string, unknown>;
		usage = {
			input: typeof u.input === "number" ? u.input : undefined,
			output: typeof u.output === "number" ? u.output : undefined,
			cacheRead: typeof u.cacheRead === "number" ? u.cacheRead : undefined,
			totalTokens: typeof u.totalTokens === "number" ? u.totalTokens : undefined,
		};
	}
	return {
		message: {
			role: typeof raw.role === "string" ? raw.role : undefined,
			usage,
		},
	};
}

/**
 * 路径 B 入口。异步事件，无返回值（副作用直接 mutate session 内存态）。
 * 并发保护（isProcessing / stale-check）在 event-handlers（agent-end.ts），不在此层。
 *
 * 本函数作为简单事件的统一入口（message_end / turn_end）。
 * 复杂事件（before_agent_start / agent_end / session_start）由 event-handlers
 * 直接实现，调 engine 纯函数 + service 辅助函数。
 *
 * H3：不再返回 effect 数组。turn_end 的 updateWidget 副作用由调用方
 *（turn-end.ts）直接调用，消除 effect 中转层。
 *
 * D50：message_end 的 token 累加写会话内存 session.usage（不持久化）。
 */
export function applyEvent(
	session: GoalSession,
	eventType: string,
	eventData: unknown,
): void {
	if (!session.state) return;

	switch (eventType) {
		case "message_end": {
			// token 累加（FR-8.6 G-R2-001）—— 仅 active 时累加（回归修复：原缺 isActiveStatus 检查，
			// blocked 等 non-active 状态会错误累加 token）。
			if (!isActiveStatus(session.state.status)) break;
			// 运行时检查解析事件数据（未知形状 → 可选字段），替代全可选结构断言
			const data = toMessageEndData(eventData);
			if (data?.message?.role !== "assistant") break;
			const usage = data.message.usage;
			if (!usage) break;
			session.usage.cumulative = accumulateTokens(session.usage.cumulative, usage);
			break;
		}
		case "turn_end":
			session.state.currentTurnIndex++;
			break;
	}
}
