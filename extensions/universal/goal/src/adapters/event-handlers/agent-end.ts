/**
 * 事件 6: agent_end（FR-8.7 + ESC 检查 + 并发保护）。
 *
 * 关键约定：
 * - FR-8.2 G-021 防重入：session.isProcessing 入口加锁，finally 释放
 * - FR-8.2 G-020 stale 快照：入口 makeStaleChecker snapshot goalId，每个副作用前 checkStale
 * - FR-6.7 ESC 检查（最关键）：ctx.signal?.aborted → 不发 continuation、不做任何状态变更，
 *   goal 保持 active，等用户下次输入恢复
 *
 * 后流程：continuation（空 turn 去抖 + pending defer + defer 通知去重）。
 * D50：预算预警/steering/终态检查已随预算族退役——agent_end 只做 continuation 判定。
 *
 * continuation 发送形态（有意决策）：仅在 agent_end 时刻立即发送——无退避定时器、
 * 无连发封顶（时间/计数判死机制已删）。空 turn（tokenDelta≤0）与 pending defer
 * 轮不发，循环由此自然停止。
 *
 * 无进展双阈值（thresholds 枝，F29/E27/E28，C4 用户裁决）：no-ask 生效时按事实
 * 计数（本轮 assistant 消息零 toolCall 内容块，非墙钟）维护连续无进展轮数——
 * 超 NO_PROGRESS_SOFT_LIMIT 后 continuation 换升级文案（prompts 层），达
 * NO_PROGRESS_HARD_LIMIT 复用 report_blocked 同款序列转 blocked 停发 continuation
 * （stopOnNoProgressHardLimit；可 resume，收终归人）。这是计数触达后的显式停止，
 * 与已删的时间判死机制不同族：判据是本轮工具调用事实，不是等待时长。
 *
 * 全解耦：不再做 allTasksDone followUp（原依赖 pi.__todoGetList，跨 ext 失效）。
 * todo 是否全完成由 AI 自行判断（prompt 软建议）。
 *
 * ESC 路径：aborted 时直接 return（goal 保持 active）。注意 ESC 检查在终态/非 active
 * 检查之后——终态 goal 仍走终态 notify（不被 ESC 影响），非 active 状态直接返回。
 */

import type {
	AgentEndEvent,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	NO_PROGRESS_HARD_LIMIT,
	deriveNoAskEffective,
} from "@zhushanwen/extension-protocol";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { countActiveFromEntries } from "@zhushanwen/pi-notify";

import { isActiveStatus, transitionStatus } from "../../engine/goal";
import { pendingSetChanged } from "../../engine/liveness";
import { continuationPrompt } from "../../projection/prompts";
import { persistState, persistAndUpdate } from "../../service";
import type { ServicePorts } from "../../service";
import { updateWidget } from "../../projection/widget";
import { buildPorts } from "../ports";
import type { GoalSession } from "../../session";

/** 硬阈值自动停止写入 lastBlockerReason 的稳定英文串（notify 同源，回执走既有 notify 通道）。 */
const NO_PROGRESS_STOP_REASON = `auto-stopped: no tool calls in ${NO_PROGRESS_HARD_LIMIT} consecutive turns (no-progress hard limit)`;

const logger = getLogger("goal");

export async function handleAgentEnd(
	pi: ExtensionAPI,
	session: GoalSession,
	ctx: ExtensionContext,
	event?: AgentEndEvent,
): Promise<void> {
	if (!session.state || session.isProcessing) return;
	session.isProcessing = true;
	try {
		const checkStale = makeStaleChecker(session);
		if (checkStale()) return;
		const ports = buildPorts(pi, ctx);

		// 终态处理（complete / blocked）
		if (session.state.status === "complete" || session.state.status === "blocked") {
			await handleTerminalStateAgentEnd(session, ports, ctx, checkStale);
			return;
		}
		if (!isActiveStatus(session.state.status)) return;

		// FR-6.7 ESC 检查（最关键）：aborted 时 goal 保持 active，不做任何副作用
		if (ctx.signal?.aborted) {
			return;
		}

		await handleContinuation(pi, ports, session, ctx, checkStale, event?.messages);
	} finally {
		session.isProcessing = false;
	}
}

/** 终态 agent_end：persist + notify（complete/blocked 各一条消息）。 */
async function handleTerminalStateAgentEnd(
	session: GoalSession,
	ports: ServicePorts,
	ctx: ExtensionContext,
	checkStale: () => boolean,
): Promise<void> {
	const state = session.state!;
	if (persistAndUpdate(session, ports, checkStale)) return;
	if (state.status === "complete") {
		ctx.ui.notify(`Objective completed ✓ (${state.currentTurnIndex} turns)`, "info");
	} else {
		ctx.ui.notify(
			"Goal blocked. Use /goal resume to continue or /goal clear to reset.",
			"warning",
		);
	}
}

/**
 * continuation 逻辑。
 *
 * - 空 turn 去抖：tokenDelta≤0（空 turn）不发，只 persist。tokenDelta 读会话内存
 *   usage（D50：不持久化——cumulative 为本会话加权累计，lastTurn 为上轮 agent_end
 *   时点快照；重启后归零重开计数，无恢复语义）
 * - pending 检查：有活跃 background subagent/workflow 时不发 continuation。
 *   靠 subagent/workflow 完成时 sendMessage({triggerTurn:true}，缺省 deliverAs 即 steer) 自然唤醒主 agent；
 *   goal 抢先催会与异步任务完成通知叠加，形成“停不下来”的死循环——continuation 排入
 *   _followUpMessages 队列 → _handlePostAgentRun 的 hasQueuedMessages() 返回 true → agent.continue()
 *   新 turn → 又 agent_end → 又 continuation。
 *   刻意不校验 expiresAt：长任务 subagent（>1h TTL）完成时仍 triggerTurn 唤醒主 agent，
 *   按 TTL 判非活跃会让死循环在长任务场景复现。
 * - defer 通知去重：pending 集合不变的连续 defer 轮不重复 notify。
 */
async function handleContinuation(
	pi: ExtensionAPI,
	ports: ServicePorts,
	session: GoalSession,
	ctx: ExtensionContext,
	checkStale: () => boolean,
	turnMessages: AgentEndEvent["messages"] | undefined,
): Promise<void> {
	const state = session.state!;
	if (checkStale()) return;

	const entries = ctx.sessionManager.getEntries();

	// FR-8.6: 空 turn 去抖（tokenDelta≤0 不发）。读会话内存 usage 并推进 lastTurn 快照
	//（会话内存读数——D50 预算族退役后 token 记账不进持久化状态）
	const tokenDelta = session.usage.cumulative - session.usage.lastTurn;
	session.usage.lastTurn = session.usage.cumulative;

	// pending 检查：有活跃 background subagent/workflow 时不发 continuation。
	// [W4 读侧过滤①消费口] 传当前 session 基准：fork 继承的父级注册残留不进差集
	// （检查不幻 defer）；设计 D4「读侧过滤一刀」在本消费口的落地（W6 探针实测
	// logger-quiet-suite.test.ts 的 registry-fork-filter 来源节证不传则虚增，A9② 验收标准）。
	const pendingOps = countActiveFromEntries(entries, {
		currentSessionId: ctx.sessionManager.getSessionId(),
	});
	let deferred = false;
	if (pendingOps.count > 0) {
		deferred = true;
		pi.appendEntry("goal:log", {
			timestamp: Date.now(),
			level: "debug",
			component: "goal:agent-end",
			message: `continuation deferred: ${pendingOps.count} active pending operation(s)`,
			data: { activePending: pendingOps.count, ids: pendingOps.ids },
		});
		// defer 通知去重：状态变化（pending 集合变化或首次进入 defer）才 notify——
		// 事故中每轮 agent_end 都发「Goal waiting for N…」，集合不变时是纯噪音。
		// 用户可见反馈保留：deferred 无反馈时用户只看到 goal active 但无产出，
		// 无法区分等待 vs 死循环。
		if (pendingSetChanged(pendingOps.ids, state.lastDeferredPendingIds)) {
			ctx.ui.notify(
				`Goal waiting for ${pendingOps.count} background task(s) to complete.`,
				"info",
			);
			state.lastDeferredPendingIds = [...pendingOps.ids].sort();
		}
	} else {
		// 非 defer 轮清空去重锚：每个等待 episode 的首次 defer 都会通知一次
		state.lastDeferredPendingIds = [];
	}

	// 无进展计数（thresholds 枝，F29/E27/C4）：判据 = 本轮 assistant 消息零 toolCall
	// 内容块（事实计数，非墙钟——ADR-0190 红线；这是计数触达后的显式停止，收终归人）。
	// 仅 no-ask 生效时参与计数（普通会话零影响）；defer 轮与空 turn 不计（后者已被
	// 既有去抖停发——两套停发判据独立，不互相代偿）。
	if (deriveNoAskEffective(state.status, state.noAsk) && !deferred && tokenDelta > 0) {
		state.noProgressTurns = turnHadToolCall(turnMessages) ? 0 : (state.noProgressTurns ?? 0) + 1;
		if (state.noProgressTurns >= NO_PROGRESS_HARD_LIMIT) {
			// 硬阈值（C4）：达 NO_PROGRESS_HARD_LIMIT → 复用 report_blocked 同款序列转
			// blocked，停发 continuation（停所有轮）；/goal resume 或 /no-ask on 可复活
			//（resume 重置计数，新一轮计数 episode）。
			if (checkStale()) return;
			stopOnNoProgressHardLimit(session, ports);
			return;
		}
	}

	// 单次 persist（H2 合并）：defer 去重锚（lastDeferredPendingIds）与无进展计数
	//（noProgressTurns）随同一快照落盘。
	persistAndUpdate(session, ports);
	if (deferred) {
		// defer 轮：已 persist + 已去重通知，不发 continuation
		return;
	}
	if (tokenDelta <= 0) {
		// 空 turn：已 persist，不发 continuation
		return;
	}

	// 立即发出 continuation（无退避、无封顶——发送决策只看本轮事实：
	// 非 defer、非空 turn）
	ports.messaging.sendContextMessage(continuationPrompt(state), "followUp");
}

/**
 * 硬阈值自动停止（thresholds 枝，E28/C4）：复用 report_blocked 同款状态转移序列
 *（goal-control-adapter.handleReportBlocked：lastBlockerReason →
 * transitionStatus("blocked") → persistState → widget + notify），差异仅在来源——
 * reason 写自动停止稳定串，notify 明示自动停止与恢复入口（非功能设计「硬阈值停止
 * 原因写入 lastBlockerReason 并 notify」行）。widget/notify/stats 呈现与手动
 * blocked 一致。
 */
function stopOnNoProgressHardLimit(session: GoalSession, ports: ServicePorts): void {
	const state = session.state!;
	state.lastBlockerReason = NO_PROGRESS_STOP_REASON;
	state.status = transitionStatus(state.status, "blocked");

	persistState(session, ports);
	// UI 通道故障不翻转已落盘状态（goal-control-adapter runUiChannelSafe 同款降级，
	// 不为一个调用点引入跨 adapter 依赖）
	try {
		updateWidget(session, ports.ui);
		ports.ui.notify(
			`Goal auto-stopped: no tool calls in ${NO_PROGRESS_HARD_LIMIT} consecutive turns (no-progress hard limit). Use /goal resume to continue.`,
			"warning",
		);
	} catch (err) {
		logger.warn("agent_end no-progress hard limit: ui channel failed; persisted state unaffected", {
			detail: { goalId: state.goalId, err: err instanceof Error ? err.message : String(err) },
		});
	}
}

/**
 * 本轮是否有工具调用（防御式读取 agent_end event.messages——畸形形态按零 toolCall
 * 处理，计入无进展；真实 pi 恒给数组，此分支仅为不崩 handler）。
 */
function turnHadToolCall(messages: AgentEndEvent["messages"] | undefined): boolean {
	if (!Array.isArray(messages)) return false;
	for (const message of messages) {
		if (typeof message !== "object" || message === null) continue;
		if (!("role" in message) || message.role !== "assistant") continue;
		if (!("content" in message) || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (typeof block === "object" && block !== null && "type" in block && block.type === "toolCall") {
				return true;
			}
		}
	}
	return false;
}

/**
 * 构造 stale-check 闭包（FR-8.2 G-020）：入口快照 goalId，后续判断是否被新 goal 覆盖。
 *
 * 用法（agent_end）：
 * ```ts
 * const checkStale = makeStaleChecker(session);
 * // ... 长流程 ...
 * if (checkStale()) return; // goal 被覆盖，本次 agent_end 作废
 * ```
 *
 * 语义：snapshot 时 session.state 可能为 null（首次启动），此时 snapshotGoalId
 * 为 undefined；后续若有新 goal（goalId !== undefined）即视为 stale。
 */
export function makeStaleChecker(session: GoalSession): () => boolean {
	const snapshotGoalId = session.state?.goalId;
	return () => !session.state || session.state.goalId !== snapshotGoalId;
}
