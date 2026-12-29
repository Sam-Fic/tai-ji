import { describe, expect, it, vi } from "vitest";

import {
	buildBeforeAgentStartMessage,
	handleCompletionSteer,
	reconstructState,
	registerTodoEventHandlers,
	type RefreshDisplayFn,
} from "../handlers";
import type { Todo } from "../model";
import { createTodoSessionState, type TodoSessionState } from "../state";

// ── helpers ─────────────────────────────────────────

function makeState(todos: Todo[], overrides: Partial<TodoSessionState> = {}): TodoSessionState {
	const s = createTodoSessionState();
	s.todos = todos;
	Object.assign(s, overrides);
	return s;
}

function todoEntry(todos: Todo[], nextId: number) {
	return {
		type: "message",
		message: { role: "toolResult", toolName: "todo", details: { todos, nextId } },
	};
}

function makeCtx(entries: unknown[]) {
	return {
		sessionManager: { getLeafId: () => null, getEntries: () => entries },
	} as unknown as Parameters<typeof reconstructState>[1];
}

// ── completion steer ────────────────────────────────

describe("handleCompletionSteer", () => {
	it("sets one-shot steer when all completed", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }]);
		expect(handleCompletionSteer(s)).toBe(true);
		expect(s.completionSteered).toBe(true);
		expect(s.pendingSteerMessage).toContain("交付质量");
		expect(s.pendingSteerMessage).toContain("检查实际产出");
		expect(s.pendingSteerMessage).toContain("不要凭印象");
	});

	it("does not steer twice (single-shot lock)", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], { completionSteered: true });
		expect(handleCompletionSteer(s)).toBe(false);
		expect(s.pendingSteerMessage).toBeNull();
	});

	it("does not steer when not all completed", () => {
		const s = makeState([
			{ id: 1, text: "a", status: "completed" },
			{ id: 2, text: "b", status: "pending" },
		]);
		expect(handleCompletionSteer(s)).toBe(false);
		expect(s.completionSteered).toBe(false);
	});

	it("does not steer on empty list", () => {
		expect(handleCompletionSteer(makeState([]))).toBe(false);
	});
});

// ── auto-clear 已退役（编号永不回退：清列表/重置编号机制整体移除）──────

// ── before_agent_start context injection ────────────

describe("buildBeforeAgentStartMessage", () => {
	it("injects hidden context for pending tasks only", () => {
		const s = makeState([
			{ id: 1, text: "a", status: "pending" },
			{ id: 2, text: "b", status: "completed" },
		]);
		const m = buildBeforeAgentStartMessage(s);
		expect(m).toBeDefined();
		expect(m!.message.display).toBe(false);
		expect(m!.message.customType).toBe("todo-context");
		expect(m!.message.content).toContain("#1: a");
		expect(m!.message.content).not.toContain("#2");
	});

	it("injects action directives (process first / mark completed / stalled != done)", () => {
		const s = makeState([{ id: 1, text: "a", status: "in_progress" }]);
		const m = buildBeforeAgentStartMessage(s);
		expect(m!.message.content).toContain("开始工作前先推进 pending 任务");
		expect(m!.message.content).toContain("todo update 标记 completed");
		expect(m!.message.content).toContain("搁置不等于完成");
	});

	it("includes in_progress todos as pending", () => {
		const s = makeState([
			{ id: 1, text: "working", status: "in_progress" },
			{ id: 2, text: "next", status: "pending" },
		]);
		expect(buildBeforeAgentStartMessage(s)!.message.content).toContain("#1: working");
	});

	it("returns undefined when list empty", () => {
		expect(buildBeforeAgentStartMessage(makeState([]))).toBeUndefined();
	});

	it("returns undefined when all completed", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }]);
		expect(buildBeforeAgentStartMessage(s)).toBeUndefined();
	});
});

// ── reconstructState ────────────────────────────────

describe("reconstructState", () => {
	it("leaves state empty when no todo entry", () => {
		const entries = [{ type: "message", message: { role: "user", content: "hi" } }];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos).toEqual([]);
		expect(s.nextId).toBe(1);
	});

	it("replays the latest todo entry snapshot", () => {
		const entries = [todoEntry([{ id: 1, text: "a", status: "pending" }], 2)];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos).toHaveLength(1);
		expect(s.todos[0].text).toBe("a");
		expect(s.nextId).toBe(2);
	});

	it("uses the last todo entry (不再 splice GC 旧条目)", () => {
		const entries = [
			todoEntry([{ id: 1, text: "old", status: "pending" }], 2),
			todoEntry([{ id: 5, text: "new", status: "completed" }], 6),
		];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos[0].id).toBe(5);
		expect(s.nextId).toBe(6);
	});

	it("TC10: 不修改传入的 entries（纯读，不再 splice）", () => {
		const entries = [
			todoEntry([{ id: 1, text: "old", status: "pending" }], 2),
			todoEntry([{ id: 5, text: "new", status: "completed" }], 6),
		];
		const ctx = makeCtx(entries);
		const seen = ctx.sessionManager.getEntries();
		const lenBefore = seen.length;
		const s = createTodoSessionState();
		reconstructState(s, ctx);
		expect(seen).toHaveLength(lenBefore); // reconstructState 未 splice 任何条目
	});

	it("migrates legacy status on replay", () => {
		const legacy = [{ id: 1, text: "a", status: "failed" }] as unknown as Todo[];
		const entries = [todoEntry(legacy, 2)];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos[0].status).toBe("pending");
	});

	it("migrates legacy cancelled → completed on replay (TC1)", () => {
		const legacy = [{ id: 1, text: "a", status: "cancelled" }] as unknown as Todo[];
		const entries = [todoEntry(legacy, 2)];
		const s = createTodoSessionState();
		reconstructState(s, makeCtx(entries));
		expect(s.todos[0].status).toBe("completed");
	});

	it("skips dirty (null/primitive) elements without throwing", () => {
		const entries = [
			todoEntry([null, { id: 1, text: "ok", status: "pending" }] as unknown as Todo[], 3),
		];
		const s = createTodoSessionState();
		expect(() => reconstructState(s, makeCtx(entries))).not.toThrow();
		expect(s.todos).toHaveLength(1);
		expect(s.todos[0].id).toBe(1);
		expect(s.nextId).toBe(3);
	});

	it("ignores snapshot when all elements are dirty (replay continues)", () => {
		const entries = [
			todoEntry([null, "garbage"] as unknown as Todo[], 5),
			todoEntry([{ id: 9, text: "valid", status: "pending" }], 10),
		];
		const s = createTodoSessionState();
		expect(() => reconstructState(s, makeCtx(entries))).not.toThrow();
		expect(s.todos).toHaveLength(1);
		expect(s.todos[0].id).toBe(9);
		expect(s.nextId).toBe(10);
	});
});

// ── agent_end integration (短路顺序) ────────────────

describe("agent_end completion steer（一次性位，不自动清理列表）", () => {
	it("completion steer fires once and keeps the list (no auto-clear)", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }]);
		expect(handleCompletionSteer(s)).toBe(true);
		expect(s.pendingSteerMessage).toContain("交付质量");
		expect(s.todos).toHaveLength(1); // 不清列表（auto-clear 退役）
	});

	it("one-shot steer stays queued after being set", () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], {
			completionSteered: true, pendingSteerMessage: "<queued>",
		});
		expect(handleCompletionSteer(s)).toBe(false); // 已 steered，不重复
		expect(s.pendingSteerMessage).toBe("<queued>");
	});
});

// ── 事件注册体（pi.on 回调：before_agent_start / agent_end）────────────
// handler 不再自带 try/catch（错误统一由 pi ExtensionRunner.emit 逐 handler
// 兜底进诊断链），注册体本身的行为需要直接驱动：状态栏渲染 / 延迟 steer 优先 /
// completion steer / auto-clear 刷新。

type RegisteredHandler = (event: unknown, ctx: unknown) => Promise<unknown>;

function registerHandlers(state: TodoSessionState): {
	handlers: Map<string, RegisteredHandler>;
	refreshDisplay: ReturnType<typeof vi.fn>;
} {
	const handlers = new Map<string, RegisteredHandler>();
	const pi = {
		on: (event: string, handler: RegisteredHandler) => handlers.set(event, handler),
	} as unknown as Parameters<typeof registerTodoEventHandlers>[0];
	const refreshDisplay = vi.fn();
	registerTodoEventHandlers(pi, state, refreshDisplay as unknown as RefreshDisplayFn);
	return { handlers, refreshDisplay };
}

/** before_agent_start / agent_end 的 ctx 只消费 ui.setStatus / ui.theme。 */
function uiCtx(): { setStatus: ReturnType<typeof vi.fn>; ctx: unknown } {
	const setStatus = vi.fn();
	const theme = { fg: (_color: string, text: string) => text };
	return { setStatus, ctx: { ui: { setStatus, theme }, sessionManager: {} } };
}

describe("注册体 before_agent_start", () => {
	it("pending 任务：状态栏渲染 N/M + 返回隐藏上下文消息", async () => {
		const s = makeState([{ id: 1, text: "a", status: "pending" }]);
		const { handlers } = registerHandlers(s);
		const { setStatus, ctx } = uiCtx();
		const out = await handlers.get("before_agent_start")!({}, ctx);
		expect(setStatus).toHaveBeenCalledWith("todo", expect.stringContaining("0/1"));
		expect(out).toMatchObject({ message: { customType: "todo-context", display: false } });
	});

	it("延迟 steer 优先：消费后清空，不再走重建上下文", async () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }], { pendingSteerMessage: "<queued>" });
		const { handlers } = registerHandlers(s);
		const { setStatus, ctx } = uiCtx();
		const out = await handlers.get("before_agent_start")!({}, ctx);
		expect(out).toMatchObject({ message: { content: "<queued>" } });
		expect(s.pendingSteerMessage).toBeNull();
		expect(setStatus).not.toHaveBeenCalled();
	});

	it("无 pending 任务：不做状态渲染，返回 undefined", async () => {
		const s = makeState([]);
		const { handlers } = registerHandlers(s);
		const { setStatus, ctx } = uiCtx();
		expect(await handlers.get("before_agent_start")!({}, ctx)).toBeUndefined();
		expect(setStatus).not.toHaveBeenCalled();
	});
});

describe("注册体 agent_end", () => {
	it("空任务列表：直接返回，不 steer 不刷新", async () => {
		const s = makeState([]);
		const { handlers, refreshDisplay } = registerHandlers(s);
		await handlers.get("agent_end")!({}, uiCtx().ctx);
		expect(s.completionSteered).toBe(false);
		expect(refreshDisplay).not.toHaveBeenCalled();
	});

	it("全完成：置 completion steer，不自动清空、不刷新", async () => {
		const s = makeState([{ id: 1, text: "a", status: "completed" }]);
		const { handlers, refreshDisplay } = registerHandlers(s);
		await handlers.get("agent_end")!({}, uiCtx().ctx);
		expect(s.completionSteered).toBe(true);
		expect(s.pendingSteerMessage).toContain("交付质量");
		expect(s.todos).toHaveLength(1); // auto-clear 退役：列表保留
		expect(refreshDisplay).not.toHaveBeenCalled();
	});
});
