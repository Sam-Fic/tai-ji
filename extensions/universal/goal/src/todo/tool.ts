/**
 * Todo tool 注册 + execute dispatcher + 4 个 action handler。
 *
 * Schema 设计（OpenAI 兼容）：TodoParams 为扁平 Type.Object（顶层 type:"object"，
 * 满足 OpenAI function calling 规范——顶层 union 会被严格网关 400 拒绝整个会话启动）。
 * action 字段是字面量 union（list/add/update/delete），其余字段全 Optional；必填校验
 * （add 缺 texts、delete 缺 ids、双形陷阱 text/texts、id/ids）由 handler 运行时承担
 * （见 tool-detectors.test.ts）。范式参考 scheduler 的 ScheduleControlParams；设计
 * 文档见 docs/extensions/tool-schema-openai-compat.md。
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "@earendil-works/pi-schema";

import {
	addTodos,
	buildTodoSummary,
	formatTodoList,
	isBlankUpdateText,
	isValidTodoStatus,
	type TodoDetails,
	type ValidStatus,
	updateTodos,
	VALID_STATUSES,
} from "./model";
import { renderTodoResult } from "./render";
import type { RefreshDisplayFn } from "./handlers";
import type { TodoSessionState } from "./state";

// ── TodoParams schema（扁平 Type.Object，OpenAI 兼容）──────────
// 顶层必须是 type:"object"（OpenAI function calling 规范——顶层 union 会被严格
// 网关 400 拒绝）。action 字段是字面量 union；其余字段全 Optional，必填校验交给
// handler（见 tool-detectors.test.ts）。TodoParamsT 由 schema 派生，handler 签名
// 统一用它——双形陷阱检测在全 optional 类型上语义不变，且能消除 execute 里的 cast。

const StatusSchema = StringEnum(VALID_STATUSES);

export const TodoParams = Type.Object(
	{
		action: Type.Union(
			[Type.Literal("list"), Type.Literal("add"), Type.Literal("update"), Type.Literal("delete")],
			{ description: "list | add | update | delete" },
		),
		text: Type.Optional(Type.String({ description: "新文本（trim 后不可为空）" })),
		texts: Type.Optional(Type.Array(Type.String(), { description: "待添加的 todo 文本数组" })),
		id: Type.Optional(Type.Number({ description: "要更新的 todo id" })),
		ids: Type.Optional(Type.Array(Type.Number(), { description: "要删除的 todo id 数组" })),
		status: Type.Optional(StatusSchema),
		updates: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.Number({ description: "要更新的 todo id" }),
						status: Type.Optional(StatusSchema),
						text: Type.Optional(Type.String({ description: "新文本（trim 后不可为空）" })),
					},
					{ additionalProperties: false },
				),
				{ description: "批量更新数组（优先于单条 id/status/text）" },
			),
		),
	},
	{ additionalProperties: false },
);

export type TodoParamsT = Static<typeof TodoParams>;

// ── 4 个 action handler ──────────────────────────────
// 错误处理约定（见 docs/extensions/extension-conventions.md「Tool 设计」）：
// 包内单一 throw 协议——handler 与 model 层纯函数（addTodos / updateTodos）
// 校验失败均直接 throw，把文案交给 Pi 框架以工具错误展示，不返回「错误成功模式」，
// handler 也不做 error→throw 翻译。

/** list action — 返回完整格式化列表 */
function handleList(state: TodoSessionState): string {
	return state.todos.length ? formatTodoList(state.todos) : "No todos";
}

/** add action — 失败抛错。export 供 behavioral 测试（text/texts 双形陷阱检测）。 */
export function handleAdd(state: TodoSessionState, params: TodoParamsT): string {
	// 双形陷阱：同时传 text 和 texts → throw（TC7）
	if (params.text !== undefined && params.texts !== undefined) {
		throw new Error('add only accepts texts array; do not also pass singular "text"');
	}
	if (!params.texts || params.texts.length === 0) {
		// 双形陷阱：弱模型 add 时误用单数 text（那是 update 的字段）
		if (params.text !== undefined) {
			throw new Error(
				'add needs texts (array). You passed singular "text" — that field is for update. Correct: {"action":"add","texts":["<your text>"]}',
			);
		}
		throw new Error(
			'add requires texts parameter (non-empty array). Correct: {"action":"add","texts":["..."]}',
		);
	}
	// addTodos 内部对空项 trim+throw（C1）；旧列表全部 completed 时不清列表（auto-GC 已退役，
	// autoCleared 仅标记新周期）
	const r = addTodos(state.todos, state.nextId, params.texts);
	state.todos = r.newTodos;
	state.nextId = r.newNextId;
	if (r.autoCleared) {
		// 新任务周期：重置完成跟踪，否则上一任务的 completionSteered=true
		// 会屏蔽本轮全部完成时的质量检查 steer（列表与编号不再清理——编号单调）
		state.completionSteered = false;
	}
	return r.resultText;
}

/** update action: batch — 失败抛错 */
function handleBatchUpdate(state: TodoSessionState, params: TodoParamsT): string {
	const r = updateTodos(state.todos, params.updates ?? []);
	state.todos = r.updatedTodos;
	return r.resultText;
}

/** update action: single — 失败抛错 */
export function handleSingleUpdate(state: TodoSessionState, params: TodoParamsT): string {
	if (params.id === undefined)
		throw new Error(
			'update requires id parameter. Correct: {"action":"update","id":<n>,"status":"in_progress"}',
		);
	if (params.status === undefined && params.text === undefined)
		throw new Error(
			'update requires at least status or text parameter. Correct: {"action":"update","id":<n>,"status":"in_progress"}',
		);
	// text/status 校验判据与 model.updateTodos 批量路径共享同一原语（CT5）；文案
	// 保持单条引导形态（LLM 单条修正提示），展示层差异不属规则差异。校验遍同时产出
	// 收窄结果 nextStatus——非法输入仍在任何突变前 throw，突变遍不再重复判定同一条件
	if (params.text !== undefined && isBlankUpdateText(params.text))
		throw new Error("text cannot be empty or whitespace-only");
	let nextStatus: ValidStatus | undefined;
	if (params.status !== undefined) {
		if (!isValidTodoStatus(params.status)) {
			throw new Error(`status only accepts ${VALID_STATUSES.join(" / ")}`);
		}
		nextStatus = params.status;
	}

	const todo = state.todos.find((t) => t.id === params.id);
	if (!todo) throw new Error(`Todo #${params.id} not found`);

	if (nextStatus !== undefined) todo.status = nextStatus;
	if (params.text !== undefined) todo.text = params.text.trim();

	const parts: string[] = [`Updated todo #${todo.id}`];
	if (params.status !== undefined) parts.push(`status → ${params.status}`);
	if (params.text !== undefined) parts.push(`text → "${todo.text}"`);
	return parts.join(", ");
}

/** update action: dispatcher — batch 优先于 single */
function handleUpdate(state: TodoSessionState, params: TodoParamsT): string {
	if (params.updates && params.updates.length > 0) return handleBatchUpdate(state, params);
	return handleSingleUpdate(state, params);
}

/** delete action — 失败抛错；部分 id 缺失则整体拒绝（原子性）。
 * export 供 behavioral 测试（id/ids 双形陷阱检测）。 */
export function handleDelete(state: TodoSessionState, params: TodoParamsT): string {
	if (!params.ids || params.ids.length === 0) {
		// 双形陷阱：弱模型 delete 时误用单数 id（那是 update 的字段）
		if (params.id !== undefined) {
			throw new Error(
				'delete needs ids (array). You passed singular "id" — that field is for update. Correct: {"action":"delete","ids":[<your id>]}',
			);
		}
		throw new Error(
			'delete requires ids parameter (non-empty array). Correct: {"action":"delete","ids":[<n>]}',
		);
	}
	const uniqueIds = [...new Set(params.ids)];
	const missing = uniqueIds.filter((id) => !state.todos.some((t) => t.id === id));
	if (missing.length > 0) {
		throw new Error(`Todo #${missing.join(", #")} not found`);
	}
	const removedIds: number[] = [];
	for (const id of uniqueIds) {
		const idx = state.todos.findIndex((t) => t.id === id);
		if (idx !== -1) {
			state.todos.splice(idx, 1);
			removedIds.push(id);
		}
	}
	return `Deleted ${removedIds.length} items (#${removedIds.join(", #")}), ${state.todos.length} remaining`;
}

// ── Dispatcher ───────────────────────────────────────

function executeTodoAction(
	params: TodoParamsT,
	state: TodoSessionState,
	ctx: ExtensionContext,
	refreshDisplay: RefreshDisplayFn,
): {
	content: Array<{ type: "text"; text: string }>;
	details: TodoDetails;
} {
	const isMutation = params.action !== "list";

	let resultText: string;
	switch (params.action) {
		case "list":
			resultText = handleList(state);
			break;
		case "add":
			resultText = handleAdd(state, params);
			break;
		case "update":
			resultText = handleUpdate(state, params);
			break;
		case "delete":
			resultText = handleDelete(state, params);
			break;
		default:
			throw new Error(`Unknown action: ${params.action}`);
	}

	refreshDisplay(ctx);

	// content 组装（T3）：突变附带完整列表（复用 handleList 的空列表兜底）；list 已含列表
	let contentText: string;
	if (isMutation) {
		contentText = `${resultText}\n${handleList(state)}`;
	} else {
		contentText = resultText;
	}

	const details: TodoDetails = {
		action: params.action as TodoDetails["action"],
		todos: [...state.todos],
		nextId: state.nextId,
		// 收起态一行摘要（TUI 折叠渲染 + taiji GUI ToolRow 读链同源；buildTodoSummary 纯函数单源）
		summary: buildTodoSummary(params, state.todos),
	};
	// 状态展示不再进 tool result（GUI 渲染字段已移除）：GUI 走 refreshDisplay 的
	// setWidgetDual 推送（GUI 臂 = guiSetWidget/marker 通道，低层原语不单独调用；渲染终点 =
	// composer 任务托盘的协议 widget 区），TUI 走原生文本渲染（contentText 已在 content 中）。
	return {
		content: [{ type: "text" as const, text: contentText }],
		details,
	};
}

// ── Tool 注册入口 ─────────────────────────────────────

export function registerTodoTool(
	pi: ExtensionAPI,
	state: TodoSessionState,
	refreshDisplay: RefreshDisplayFn,
): void {
	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"管理当前会话的 todo 列表。" +
			"\n\n动作：" +
			"\n- list: 查看全部 todo" +
			"\n- add: 批量添加 todo（texts 数组）" +
			"\n- update: 按 id 更新 todo——status 和/或 text；批量用 updates[]" +
			"\n- delete: 按 id 删除 todo（ids 数组）",
		promptSnippet: "用 todo 跟踪多步骤工作；记得为验证步骤（测试、类型检查）单独建 todo。",
		promptGuidelines: [
			// D1 单源化：guidelines 是 todo 使用纪律的唯一承载位（原 description「规则：」段
			// 的五条纪律已迁入，description 只留功能定位与动作清单）。
			"[Usage] 多步骤工作（3+步）时使用，AI 自发创建，无需用户触发；同一时间只有一个 todo 处于 in_progress",
			"[验证任务] 为测试 / 类型检查等验证步骤单独建 todo，完成前确保验证通过",
			"[完成纪律] 完成一个 todo 立即标记 completed，不要攒到最后批量标记；未真正完成（被阻塞或测试失败）不得标记 completed，保持 in_progress",
			"[批量优先] 完成多项任务时使用 updates[] 批量更新，减少工具调用次数",
			"[旧列表不自动清] 旧任务全部 completed 后再 add 不清理旧列表（编号持续单调递增，同一编号恒指同一条目）；不再需要的条目请手动 delete 维护列表规模",
			"[规模控制] todo 总数建议不超过 10 个；超过时合并细粒度步骤或 delete 掉不再需要的项",
			"[Not for] 单步操作、简单对话",
		],
		executionMode: "sequential",
		parameters: TodoParams,

		async execute(_toolCallId: string, params: TodoParamsT, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionContext) {
			if (signal?.aborted) throw new Error("Todo call aborted by signal.");
			return executeTodoAction(params, state, ctx, refreshDisplay);
		},

		renderCall(args: Record<string, unknown>, theme: Theme, _context?: unknown) {
			// TUI 渲染先于 schema 校验（args 是未经 schema 收窄的原始形态）：非对象整体
			// 走安全占位，字段逐个 typeof/Array.isArray 检查替代裸断言——非法形态不抛错
			if (typeof args !== "object" || args === null) {
				return new Text(
					theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", "(invalid args)"),
					0,
					0,
				);
			}
			const action = typeof args.action === "string" ? args.action : "";
			const texts = Array.isArray(args.texts) ? args.texts : undefined;
			const ids = Array.isArray(args.ids) ? args.ids : undefined;
			let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", action);
			if (texts && texts.length > 0) text += ` ${theme.fg("dim", `(${texts.length} items)`)}`;
			if (ids && ids.length > 0) text += ` ${theme.fg("accent", `#${ids.join(", #")}`)}`;
			if (args.id !== undefined) text += ` ${theme.fg("accent", `#${args.id}`)}`;
			if (args.text) text += ` ${theme.fg("dim", `"${args.text}"`)}`;
			if (typeof args.status === "string" && args.status) text += ` ${theme.fg("warning", args.status)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result: unknown, options: { expanded: boolean }, theme: Theme, _context?: unknown) {
			return renderTodoResult(result, options, theme);
		},
	});
}
