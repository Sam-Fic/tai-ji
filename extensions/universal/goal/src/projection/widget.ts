/**
 * Widget 渲染逻辑（projection 层）— 状态栏和侧边栏面板
 *
 * 设计要点：
 * - 不 import Pi 类型（theme 能力经 ports.ts 的 ThemeLike 抽象，fg 接收 string）
 * - 类型 import 自 engine/types.ts 与 ports.ts（ThemeLike 上移至接口层）
 * - updateWidget(session, uiPort) 含 FR-6.6 hasUI 检查
 *
 * D50：预算族退役后 widget 同口径收敛——只呈现方向与进度语义（标题 / turn 计数 /
 * status 后缀 / successCriteria 摘要）；token/耗时记账不再展示。
 *
 * slug 精简（widget 显示优化）：
 * - 状态栏/侧边栏标题用 slug（AI 生成），无 slug fallback objective 截断。
 * - 完整 objective 仍注入 prompt（不在此显示），用户要看全文用 /goal status。
 */

import {
	OBJECTIVE_DISPLAY_LIMIT,
	OBJECTIVE_TRUNCATE_KEEP,
} from "../constants";
import { isTerminalStatus } from "../engine/goal";
import type { GoalRuntimeState } from "../engine/types";
import type { ThemeLike, UiPort } from "../ports";
import type { GoalSession } from "../session";
import { buildGoalGui } from "./gui";

/**
 * 将多行文本压缩为单行，用于 widget 渲染。
 * 多行 content 泄漏到 widget 会导致 markdown 表格/标题等破坏布局。
 */
export function toSingleLine(text: string): string {
	return text.replace(/\r?\n/g, " ").trim();
}

// ── slug 标题（fallback objective 截断，GAP-8）─────────

/**
 * 返回 widget 标题：优先 slug，无 slug fallback objective 截断（单行）。
 */
function getTitle(state: GoalRuntimeState): string {
	if (state.slug) return state.slug;
	const objSingleLine = toSingleLine(state.objective);
	return objSingleLine.length > OBJECTIVE_DISPLAY_LIMIT
		? `${objSingleLine.slice(0, OBJECTIVE_TRUNCATE_KEEP)}...`
		: objSingleLine;
}

export function renderStatusLine(state: GoalRuntimeState, th: ThemeLike): string {
	if (state.status === "cancelled") return "";

	let text = th.fg("accent", `◆ ${getTitle(state)}`) + th.fg("muted", ` Turn ${state.currentTurnIndex}`);

	// Status suffix：非终态（paused = 用户暂停等待 resume / blocked = agent 报告卡住）
	// + 终态（complete）。paused 非终态，走 renderStatusLine。
	switch (state.status) {
		case "paused":
			text += th.fg("warning", " | ⏸ Paused");
			break;
		case "blocked":
			text += th.fg("error", " | ⊘ Blocked");
			break;
		case "complete":
			text += th.fg("success", " | ✓ Completed");
			break;
	}

	return text;
}

export function renderTerminalStatusLine(state: GoalRuntimeState, th: ThemeLike): string {
	if (state.status === "cancelled") return "";

	let text = th.fg("accent", "◆ Goal");

	switch (state.status) {
		case "complete":
			text += th.fg("success", " ✓ Completed");
			break;
		default:
			break;
	}

	return text;
}

export function renderWidgetLines(state: GoalRuntimeState, th: ThemeLike): string[] {
	if (state.status === "cancelled") return [];

	const header = renderStatusLine(state, th);
	const lines: string[] = [header];

	// successCriteria 摘要行（与 objective 成对展示；截断避免挤占 widget）
	if (state.successCriteria && state.successCriteria.length > 0) {
		const criteria = toSingleLine(state.successCriteria.join("; "));
		const trimmed =
			criteria.length > OBJECTIVE_DISPLAY_LIMIT
				? `${criteria.slice(0, OBJECTIVE_TRUNCATE_KEEP)}...`
				: criteria;
		lines.push(th.fg("dim", `  ✓ ${trimmed}`));
	}

	// GAP-8: 精简——移除 Objective 全文行（slug 已作标题；完整 objective 注入 prompt，用户看全文用 /goal status）

	return lines;
}

// ── updateWidget（FR-6.6 hasUI 检查）──

/**
 * 刷新 widget + status bar。
 *
 * FR-6.6：`uiPort.hasUI === false`（headless）时直接 return。
 *
 * widget 推送为双模单调用：setWidget 收 dual payload（{ gui, text }），
 * GUI/TUI 模式分派由 adapter 层委托的 protocol setWidgetDual 单点承担。
 *
 * 终态折叠为单行 status bar（widget 清除）；cancelled/无 state 清除 widget + status。
 */
export function updateWidget(session: GoalSession, uiPort: UiPort): void {
	if (!uiPort.hasUI) return;

	if (!session.state || session.state.status === "cancelled") {
		uiPort.setWidget("goal", undefined);
		uiPort.setStatus("goal", undefined);
		return;
	}

	// 终态折叠为单行 status bar
	if (isTerminalStatus(session.state.status)) {
		const statusText = renderTerminalStatusLine(session.state, uiPort.theme);
		if (statusText) {
			uiPort.setStatus("goal", statusText);
		}
		uiPort.setWidget("goal", undefined);
		return;
	}

	uiPort.setStatus("goal", renderStatusLine(session.state, uiPort.theme));
	// 双模 payload 按值立即构造（buildGoalGui/renderWidgetLines 均为廉价纯函数）：
	// gui 臂复用 projection/gui.ts 的 buildGoalGui（GuiRenderResult：component + meta 宿主元数据）
	uiPort.setWidget("goal", {
		gui: buildGoalGui(session.state),
		text: renderWidgetLines(session.state, uiPort.theme),
	});
}
