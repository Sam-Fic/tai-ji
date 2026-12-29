/**
 * GUI 渲染描述符构造（projection 层）— buildGoalGui + goalStatusSeverity
 *
 * H4 拆层：从 adapters/goal-control-adapter.ts 抽出。GUI 渲染描述符归 projection 层，
 * goal-control-adapter 回归纯 tool 注册（M17 后不再调用本模块）。
 *
 * 与 projection/widget.ts 的分工：
 * - widget.ts：TUI 模式渲染（ANSI 字符串，经 ctx.ui.setWidget）
 * - gui.ts：RPC 模式渲染（结构化 GuiComponent 描述符，经 setWidgetDual 推送——GUI 臂 =
 *   guiSetWidget/marker 通道，低层原语不单独调用；渲染终点 = composer 任务托盘的协议 widget 区）
 */

import {
	type GuiComponent,
	guiComponent,
	type GuiRenderResult,
	guiResult,
	deriveNoAskEffective,
	type TreeItem,
	type WidgetMeta,
} from "@zhushanwen/extension-protocol";

import { SHORT_ID_LENGTH } from "../constants";
import type { GoalRuntimeState, GoalStatus } from "../engine/types";

/**
 * 按 GoalStatus 映射 stats-line severity（S#2）。
 *
 *   active/complete → ok（正常运行/成功完成）
 *   paused          → warn（暂停可恢复）
 *   blocked/cancelled → danger（阻塞需干预/取消）
 *
 * 维度说明：status→severity（本函数）输入输出只管「状态语义」的严重度。
 */
function goalStatusSeverity(status: GoalStatus): "ok" | "warn" | "danger" {
	switch (status) {
		case "active":
		case "complete":
			return "ok";
		case "paused":
			return "warn";
		case "blocked":
		case "cancelled":
			return "danger";
	}
}

/** GoalStatus → head 状态点语义（WidgetMeta.status）。 */
function metaStatus(status: GoalStatus): WidgetMeta["status"] {
	switch (status) {
		case "complete":
			return "done";
		case "blocked":
		case "cancelled":
			return "failed";
		case "paused":
			return "idle";
		case "active":
			return "running";
	}
}

/**
 * 构造 goal 的 GUI 渲染描述符（v1.1 meta head 架构）。
 *
 * - meta（托盘 icon / 标题=slug / 状态点）由宿主壳层渲染成唯一 head；
 * - 内容根 = group（透明组合容器）：stats-line（status/turn，no-ask 生效时补项）
 *   + list-tree（criteria 逐行，无 icon——所有行同 icon 是无信息量装饰，
 *   不编号——criteria 文本常自带 "1. 2." 编号）。
 */
export function buildGoalGui(state: GoalRuntimeState): GuiRenderResult {
	const slug = state.slug ?? state.goalId.slice(0, SHORT_ID_LENGTH);
	// statusSeverity 按 GoalStatus 完整覆盖（S#2），stats-line status item 消费
	const statusSeverity = goalStatusSeverity(state.status);

	// no-ask 托管生效态（F3 呈现）：active + noAsk 才展示徽标/统计项；谓词与拦截点同源
	const noAskActive = deriveNoAskEffective(state.status, state.noAsk);

	const children: GuiComponent[] = [];

	// 状态 + turn 统计行；no-ask 生效时补 no-ask 项
	children.push(
		guiComponent("stats-line", {
			items: [
				{ label: "status", value: state.status, severity: statusSeverity },
				...(noAskActive ? [{ label: "no-ask", value: "on" }] : []),
				{ label: "turn", value: String(state.currentTurnIndex) },
			],
		}),
	);

	// successCriteria 逐行呈现（用户看「怎么算完成」）。
	// 直读数组：旧 string 的行拆分迁移已归 persistence.normalizeSuccessCriteria（唯一迁移点），
	// 此处收到的必为 string[] | undefined；仅做 trim + 空行过滤的展示归一。
	const criteriaLines = (state.successCriteria ?? [])
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (criteriaLines.length > 0) {
		children.push(
			guiComponent("list-tree", {
				items: criteriaLines.map((line): TreeItem => ({ label: line, depth: 0 })),
			}),
		);
	}

	const meta: WidgetMeta = {
		// 点名 lucide key "target"（与宿主内置 widgetKey 映射 "goal"→Target 同图标）：
		// 宿主映射只是兜底，extension 显式声明后，宿主调整自己的映射表也不会换掉 goal 的图标。
		// badge：缺省不推；no-ask 生效时推 "no-ask" 短徽标（模式态可见，F3——badge 为本次新增推送）。
		...(noAskActive ? { badge: "no-ask" } : {}),
		icon: "target",
		title: slug,
		status: metaStatus(state.status),
	};

	return guiResult(guiComponent("group", { children }), meta);
}
