/**
 * /goal 命令适配器 — 子命令 handler（adapters 层）
 *
 * 子命令：set / status / pause / resume / clear / update / history
 * （/goal abort 随 task CRUD 一并废弃）。
 *
 * FR-3: pause（active→paused）与 resume（paused/blocked→active）对称设计——
 *   两者都是非终态「停止」状态，用户控制续跑节奏。
 *
 * 状态变更调 service（createGoal / finalizeAndPersist）；
 * ports 桥接复用 adapters/ports.buildPorts（DRY：单一 ports 构造点）；
 * FR-8.12: set/resume 后经 messaging.sendContextMessage（followUp）触发 AI。
 *
 * adapters 层可 import Pi 类型（桥接 Pi 和 service）。
 */

import type { CustomEntry, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { deriveNoAskEffective } from "@zhushanwen/extension-protocol";

import { parseGoalArgs } from "../commands";
import {
	MAX_HISTORY_ENTRIES,
	OBJECTIVE_DISPLAY_LIMIT,
	OBJECTIVE_TRUNCATE_KEEP,
	SECONDS_PER_MINUTE,
} from "../constants";
import { isActiveStatus, isTerminalStatus, transitionStatus } from "../engine/goal";
import { objectiveUpdatedPrompt } from "../projection/prompts";
import { updateWidget } from "../projection/widget";
import { finalizeAndPersist, persistState } from "../service";
import type { GoalHistoryEntry } from "../ports";
import type { GoalSession } from "../session";
import { clearGoalSession } from "../session";
import { buildPorts } from "./ports";
import { CRITERIA_HINTS_SLASH, validateSuccessCriteriaItems } from "./success-criteria";

// ── Orchestrator ──────────────────────────────────────

/**
 * /goal 命令分发器。按 parseGoalArgs 结果路由到子命令 handler。
 *
 * 调用方（index.ts 的 command handler）把原始 args 透传到这里。
 */
export async function handleGoalCommand(
	pi: ExtensionAPI,
	session: GoalSession,
	args: string | undefined,
	ctx: ExtensionContext,
): Promise<void> {
	const parsed = parseGoalArgs(args ?? "");
	switch (parsed.action) {
		case "status":
			return handleStatus(session, ctx);
		case "pause":
			return handlePause(pi, session, ctx);
		case "resume":
			return handleResume(pi, session, ctx);
		case "history":
			return handleHistory(ctx);
		case "clear":
			return handleClear(pi, session, ctx);
		case "update":
			return handleUpdate(pi, session, parsed.objective, parsed.criteria, ctx);
		case "set":
			return handleSet(pi, session, parsed.objective ?? "", ctx);
	}
}

// ── /goal status ──────────────────────────────────────

function handleStatus(session: GoalSession, ctx: ExtensionContext): void {
	if (!session.state) {
		ctx.ui.notify("Goal mode not active. Use /goal <objective> to start.", "info");
		return;
	}
	const state = session.state;
	const lines: Array<string | null> = [
		state.slug ? `Slug: ${state.slug}` : null,
		`Objective: ${state.objective}`,
		// U23: 逐条编号多行显示（每条独立一行，可单独核对），不再 join("; ") 内联
		...(state.successCriteria && state.successCriteria.length > 0
			? ["Success criteria:", ...state.successCriteria.map((c, i) => `${i + 1}. ${c}`)]
			: [null]),
		`Status: ${state.status}`,
		// no-ask 托管态行（F3）：on = 托管生效（active + noAsk）；paused/blocked/终态即 off
		//（生效谓词 deriveNoAskEffective，与拦截点同口径）
		`No-ask: ${deriveNoAskEffective(state.status, state.noAsk) ? "on" : "off"}`,
		`Turn: ${state.currentTurnIndex}`,
		`Goal ID: ${state.goalId}`,
	];
	ctx.ui.notify(lines.filter(Boolean).join("\n"), "info");
}

// ── /goal pause（FR-3 用户暂停）──────────────────────

/**
 * FR-3: active → paused（用户叫停续跑）。
 *
 * 对称设计（与 blocked 行为对称）：两者都是非终态「停止」状态，区别只在触发主体
 * （paused = 用户，blocked = agent）。都不续跑、不注入 context。
 */
function handlePause(pi: ExtensionAPI, session: GoalSession, ctx: ExtensionContext): void {
	if (!session.state) {
		ctx.ui.notify("Goal mode not active.", "warning");
		return;
	}
	const state = session.state;
	if (!isActiveStatus(state.status)) {
		ctx.ui.notify(
			`Goal is not active (status: ${state.status}). Only an active goal can be paused.`,
			"warning",
		);
		return;
	}
	state.status = transitionStatus(state.status, "paused");

	const ports = buildPorts(pi, ctx);
	persistState(session, ports);
	updateWidget(session, ports.ui);
	ctx.ui.notify("Goal paused. Use /goal resume to continue.", "info");
}

// ── resume 核心序列（/goal resume 与 /no-ask on 托管分支共用）

/**
 * resume 核心序列（单一实现）：paused/blocked → active 转移 + 新激活周期重置
 * （defer 去重锚清零）。纯状态变更不 persist——由调用方决定持久化时机
 *（handleResume / no-ask 分支 2 经 enterManaged 合并快照，避免中间态快照）。
 *
 * 前置契约：session.state 存在且 status 为 paused/blocked（调用方检查）。
 */
export function resumeToActiveState(session: GoalSession): void {
	const state = session.state!;
	state.status = transitionStatus(state.status, "active");
	// resume = 新激活周期：defer 去重锚清零（每个等待 episode 的首次 defer 都通知一次）
	state.lastDeferredPendingIds = [];
	// 无进展计数归零（thresholds 枝）：resume 是用户显式的恢复意图，必须至少再给
	// 一轮完整 continuation——硬阈值 blocked（计数=3）残留会让 resume 后首个零
	// toolCall 轮立即重新 blocked（无升级文案直接停发），resume 失去「恢复」语义。
	state.noProgressTurns = 0;
}

function handleResume(pi: ExtensionAPI, session: GoalSession, ctx: ExtensionContext): void {
	if (!session.state) {
		ctx.ui.notify("Goal mode not active.", "warning");
		return;
	}
	const state = session.state;
	if (isTerminalStatus(state.status)) {
		ctx.ui.notify(`Goal is in terminal state (${state.status}), cannot resume.`, "warning");
		return;
	}
	// FR-3: resume 支持 paused→active 和 blocked→active（两者对称，都触发 AI）
	if (state.status !== "paused" && state.status !== "blocked") {
		ctx.ui.notify("Goal is not paused or blocked, no need to resume.", "info");
		return;
	}
	const ports = buildPorts(pi, ctx);
	resumeToActiveState(session);
	persistState(session, ports);
	updateWidget(session, ports.ui);

	// FR-8.12 并行模式：resume 后触发 AI 继续（custom message + followUp，
	// 非 streaming 时经端口 triggerTurn 开轮）
	const blockerNote = state.lastBlockerReason
		? `\n\nPrevious blocker: ${state.lastBlockerReason}. Try a different approach.`
		: "";
	ports.messaging.sendContextMessage(
		`Goal resumed. Continuing toward the objective.${blockerNote}\n\nObjective: ${state.objective}`,
		"followUp",
	);
}

// ── /goal history ─────────────────────────────────────

/**
 * 把秒数格式化为 `${mins}m${secs}s`（始终带秒）。history 旧 entry 耗时显示用
 *（D50：新 entry 不再携带 elapsedSeconds）。
 */
export function formatDuration(seconds: number): string {
	const mins = Math.floor(seconds / SECONDS_PER_MINUTE);
	const secs = Math.floor(seconds % SECONDS_PER_MINUTE);
	return `${mins}m${secs}s`;
}

/**
 * 渲染单条 goal-history entry 为 2 行（标题行 + 详情行）。纯函数：
 * icon 映射（complete→✓/cancelled→✗/else→?）+
 * title（slug 优先，fallback objective 截断到 OBJECTIVE_DISPLAY_LIMIT）+ 耗时。
 *
 * D50：预算族退役后新 entry 不再携带 elapsedSeconds（仅旧 entry 显示耗时）；
 * 旧 legacy 状态（budget_limited/time_limited）icon 落 ? 分支，状态文本原样展示。
 */
export function formatHistoryEntry(entry: GoalHistoryEntry, index: number): string[] {
	const icon =
		entry.status === "complete"
			? "✓"
			: entry.status === "cancelled"
				? "✗"
				: "?";
	const title = entry.slug ?? (entry.objective.length > OBJECTIVE_DISPLAY_LIMIT
		? `${entry.objective.slice(0, OBJECTIVE_TRUNCATE_KEEP)}...`
		: entry.objective);
	return [
		`${index + 1}. ${icon} ${title}`,
		`   ${entry.elapsedSeconds !== undefined ? `${formatDuration(entry.elapsedSeconds)} | ` : ""}${entry.status}`,
	];
}

function handleHistory(ctx: ExtensionContext): void {
	const entries = ctx.sessionManager.getEntries();
	const historyEntries = entries.filter(
		(e): e is CustomEntry<GoalHistoryEntry> =>
			e.type === "custom" && (e as CustomEntry).customType === "goal-history",
	);

	if (historyEntries.length === 0) {
		ctx.ui.notify("No goal history", "info");
		return;
	}
	// FR-8.1 G-006: session append-only（Pi getEntries 返回 filter-copy，无法 splice 旧 entry）。
	// 显示侧截断为最近 MAX_HISTORY_ENTRIES 条，避免历史无界增长刷屏。
	const recent = historyEntries.slice(-MAX_HISTORY_ENTRIES);
	const sorted = [...recent].reverse();
	const lines: string[] = ["Goal history:\n"];
	sorted.forEach((entry, i) => {
		const h = entry.data;
		if (!h) return;
		lines.push(...formatHistoryEntry(h, i));
	});
	ctx.ui.notify(lines.join("\n"), "info");
}

// ── /goal clear（强制清）──────────────────────────────

/**
 * FR-6.3：强制清。直接 cancelled + clearSession。
 */
function handleClear(pi: ExtensionAPI, session: GoalSession, ctx: ExtensionContext): void {
	if (!session.state) {
		ctx.ui.notify("Goal mode not active.", "info");
		return;
	}
	const ports = buildPorts(pi, ctx);
	// transitionStatus 查表终态不可转（engine/goal.ts）：已终态 goal 直接 clearSession
	if (!isTerminalStatus(session.state.status)) {
		// FR-3.3: 唯一终态序列入口（tick + finalizeGoal + persist）
		finalizeAndPersist(session.state, "cancelled", ports);
	}
	// FR-8.7: cancelled → 立即 clearSession
	clearGoalSession(session, ports.ui);
	ctx.ui.notify("Goal cleared.", "info");
}

// ── /goal update（重塑）──────────────────────────────

/**
 * FR-8.4 G-002：重塑（reset）。重置 objective/currentTurnIndex，保留 goalId。
 * active 状态下向 AI 注入 objective-updated steering。
 */
function handleUpdate(
	pi: ExtensionAPI,
	session: GoalSession,
	newObjective: string | undefined,
	criteria: string[] | undefined,
	ctx: ExtensionContext,
): void {
	if (!session.state) {
		ctx.ui.notify("Goal mode not active.", "warning");
		return;
	}
	if (!newObjective) {
		ctx.ui.notify("Usage: /goal update <new-objective> [--criteria <text>]", "warning");
		return;
	}
	// 校验前置（mutate state 之前）：任一条目非法 → throw，objective 等重塑字段全部不动。
	// 逐条规则（typeof string / trim 非空 / 单行）与 goal_control create 共享
	// validateSuccessCriteriaItems，slash 通道正例见 CRITERIA_HINTS_SLASH。
	let validatedCriteria: string[] | undefined;
	if (criteria !== undefined && criteria.length > 0) {
		validatedCriteria = validateSuccessCriteriaItems(criteria, CRITERIA_HINTS_SLASH);
	}
	const state = session.state;
	const oldObjective = state.objective;
	// FR-8.4 G-002: 重塑（重置，保留 goalId）
	state.objective = newObjective;
	state.currentTurnIndex = 0;
	// 重塑 = 新激活周期，defer 去重锚一并重置（cycle-scoped 记账）
	state.lastDeferredPendingIds = [];
	// GAP-6: update 是重塑，旧 slug 已不匹配新 objective → 置空（widget fallback objective 截断）
	state.slug = undefined;
	// update 重塑后旧 successCriteria 可能不再完全匹配新 objective，但语义内容仍可部分适用。
	// 显式传 --criteria 则数组直赋值替换（分号拆分在 parse 层完成）；未传或拆分后为空
	// （决策④：`--criteria "  "`）则保留旧值（修复：此前静默清空导致验证标准永久丢失，
	// 无恢复机制）。objectiveUpdatedPrompt 注入保留的 criteria 并声明按新 objective 判断完成。
	if (validatedCriteria) {
		state.successCriteria = validatedCriteria;
	}
	// FR-6.5: 持久化重塑后的状态（persistState 按当前 status tick 累加）+ FR-6.1 widget 刷新
	const updatePorts = buildPorts(pi, ctx);
	persistState(session, updatePorts);
	updateWidget(session, updatePorts.ui);
	ctx.ui.notify(`Objective updated:\nPrevious: ${oldObjective}\nNew: ${newObjective}`, "info");

	if (isActiveStatus(state.status)) {
		const ports = buildPorts(pi, ctx);
		ports.messaging.sendContextMessage(objectiveUpdatedPrompt(state, oldObjective), "steer");
	}
}

// ── /goal set（提示词触发器）─────────────────────────

/**
 * /goal <objective> 改为「提示词触发器」：不直接 createGoal，
 * 而是发 custom message（followUp）引导 AI 调 goal_control create（slug 由 AI 生成）。
 *
 * 这样 goal 创建的唯一路径是 goal_control toolcall（统一入口），
 * slug/objective 都由 AI 在 toolcall 时决定。
 *
 * D25 检查仍在此处预检：非终态旧 goal（active/paused/blocked）→ 拒绝，
 * 提示 /goal resume 或 /goal clear（避免 AI 在已有未完成 goal 时重复创建）。
 */
function handleSet(
	pi: ExtensionAPI,
	session: GoalSession,
	objective: string,
	ctx: ExtensionContext,
): void {
	if (!objective || !objective.trim()) {
		ctx.ui.notify("Usage: /goal <objective>", "warning");
		return;
	}

	// #11 / D25: 非终态旧 goal（active/paused/blocked）→ 拒绝（不覆盖、不写 history）
	if (session.state && !isTerminalStatus(session.state.status)) {
		// A5 决策（C2）：notify 是给用户的 UI 提示（用户可执行 /goal resume|clear），
		// 与 goal_control description（给模型看，模型不可执行 slash）语义不同——不改。
		ctx.ui.notify(
			"Goal already active. Use /goal resume to continue or /goal clear to reset.",
			"warning",
		);
		return;
	}

	// 构造引导 AI 创建 goal 的消息
	const message =
		`Start a new goal. Call goal_control(action="create") with:\n` +
		`- slug: a short kebab-case identifier you generate for this goal\n` +
		`- objective: restate the REAL objective in your own words — what actually needs to be achieved (think about the true intent, don't just echo the text below)\n` +
		`- successCriteria: concrete, checkable conditions that prove the objective is achieved (e.g. 'tests pass', 'file X exists', 'command Y outputs Z')\n` +
		`\nRaw objective from user: ${objective.trim()}`;

	ctx.ui.notify(`Requesting goal start: ${objective.trim()}`, "info");
	// FR-8.12: 触发 AI（custom message + followUp，非 streaming 时开轮）—— AI 消化后调 goal_control create
	const ports = buildPorts(pi, ctx);
	ports.messaging.sendContextMessage(message, "followUp");
}
