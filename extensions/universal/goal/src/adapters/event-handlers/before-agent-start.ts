/**
 * 事件 5: before_agent_start（context injection）。
 *
 * FR-8.6。返回 message（注入到 LLM context）或 undefined（无注入）。
 *
 * 分支顺序：
 * 1. 终态：折叠 status bar（显示终态单行），清 widget——终态 goal 保留到用户
 *    /goal clear（不按轮数自动清理）
 * 2. 正常：注入 contextInjectionPrompt
 *
 * 窗口占用治理（0.85 wrap-up）已删：上下文窗口占用归 pi-smart-context（阈值提醒 +
 * 后台自动压缩），goal 只管成本预算（tokenBudget）；原分支在高压轮提前 return 挤掉了
 * 当轮 goal-context 注入，且与 smart-context 的提醒/压缩策略冲突。历史 JSONL 里的
 * goal-context-exceeded 消息仍由 index.ts 的 renderer 渲染。
 *
 * 无 ESC 检查（before_agent_start 是 agent 开始前的信号，此时无 aborted 可能）。
 *
 * 全解耦：不再做 staleness 检测（原依赖 pi.__todoGetList，跨 ext 失效），
 * 不再探测 plan extension（原 typeof pi.__planStart，跨 ext 失效）。
 * contextInjectionPrompt 精简版（详尽审计收敛到 continuationPrompt，agent_end 发）。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { isActiveStatus, isTerminalStatus } from "../../engine/goal";
import { contextInjectionPrompt } from "../../projection/prompts";
import { renderTerminalStatusLine } from "../../projection/widget";
import type { GoalSession } from "../../session";
import { buildPorts } from "../ports";

interface BeforeAgentStartResult {
	message: {
		customType: string;
		content: string;
		display: boolean;
	};
}

export async function handleBeforeAgentStart(
	pi: ExtensionAPI,
	session: GoalSession,
	ctx: ExtensionContext,
): Promise<BeforeAgentStartResult | undefined> {
	if (!session.state) return;

	pi.appendEntry("goal:log", {
		timestamp: Date.now(),
		level: "debug",
		component: "goal:before-agent-start",
		message: "handleBeforeAgentStart invoked",
		data: { status: session.state.status },
	});

	// 终态处理
	if (isTerminalStatus(session.state.status)) {
		handleTerminalStateBeforeAgent(pi, session, ctx);
		return;
	}
	if (!isActiveStatus(session.state.status)) return;

	// 正常 context injection（精简版，≤600 chars）。
	// plan 引导 / 详尽审计（intent≠evidence、预算耗尽≠完成、Fidelity）收敛到 continuationPrompt。
	// pending 感知由 LLM 自行调 pending_notifications tool（mandatory）查询当前活跃异步操作，
	// goal 不在此注入——避免与 tool 查询结果形成双信息源不一致（tool 是 EventBus+entries 维护的权威源）。
	return {
		message: {
			customType: "goal-context",
			content: contextInjectionPrompt(session.state),
			display: false,
		},
	};
}

/**
 * 终态 before_agent_start：折叠 status bar（显示终态单行），清 widget。
 * goal 保留到用户显式 /goal clear——无自动清理。
 */
function handleTerminalStateBeforeAgent(
	pi: ExtensionAPI,
	session: GoalSession,
	ctx: ExtensionContext,
): void {
	const state = session.state!;
	// 折叠 status bar（终态显示）
	const statusText = renderTerminalStatusLine(state, buildPorts(pi, ctx).ui.theme);
	if (statusText && ctx.hasUI) ctx.ui.setStatus("goal", statusText);
	if (ctx.hasUI) ctx.ui.setWidget("goal", undefined);
}
