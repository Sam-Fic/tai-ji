import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi, beforeEach } from "vitest";

// handlers.ts 模块级 getLogger —— 测试里 spy warn（脏条目汇总留痕断言范围）
const loggerWarnSpy = vi.hoisted(() => vi.fn());
vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => ({ warn: loggerWarnSpy, debug: vi.fn(), error: vi.fn() }),
}));

import {
	addTodos,
	formatTodoLine,
	formatTodoList,
	isBlankUpdateText,
	isValidTodoStatus,
	migrateTodo,
	type Todo,
	updateTodos,
	VALID_STATUSES,
} from "../model";
import { reconstructState } from "../handlers";
import { renderWidgetLines } from "../render";
import { createTodoSessionState } from "../state";
import { handleAdd, handleSingleUpdate } from "../tool";

// ── 数据模型 + 向后兼容 ──────────────────────────────

describe("Todo data model", () => {
	it("should load old data without verifyText/verifyAttempts", () => {
		const oldTodo = { id: 1, text: "test", status: "completed" } as unknown as Todo;
		const migrated = migrateTodo(oldTodo);

		expect(migrated.status).toBe("completed");
		expect(migrated.text).toBe("test");
		expect(migrated.id).toBe(1);
	});

	it("VALID_STATUSES 仅三态（pending/in_progress/completed）", () => {
		expect(VALID_STATUSES).toEqual(["pending", "in_progress", "completed"]);
	});

	// 共享校验原语：migrateTodo 迁移映射 / tool 单条 update / model 批量 update
	// 三处共用的同一判据（校验收敛单点，文案由调用方编排）
	it("isValidTodoStatus — 三态字面量为真、其余（含历史 verifying）为假", () => {
		expect(isValidTodoStatus("pending")).toBe(true);
		expect(isValidTodoStatus("in_progress")).toBe(true);
		expect(isValidTodoStatus("completed")).toBe(true);
		expect(isValidTodoStatus("verifying")).toBe(false);
		expect(isValidTodoStatus("done")).toBe(false);
		expect(isValidTodoStatus("")).toBe(false);
	});

	it("isBlankUpdateText — trim 后空串为真（CT5 不只判 ===）、非空为假", () => {
		expect(isBlankUpdateText("")).toBe(true);
		expect(isBlankUpdateText("   ")).toBe(true);
		expect(isBlankUpdateText("\t\n")).toBe(true);
		expect(isBlankUpdateText("hello")).toBe(false);
		expect(isBlankUpdateText(" a ")).toBe(false);
	});

	it("should migrate verifying → in_progress", () => {
		const oldTodo = { id: 1, text: "test", status: "verifying" } as unknown as Todo;
		const migrated = migrateTodo(oldTodo);
		expect(migrated.status).toBe("in_progress");
	});

	it("should migrate failed → pending", () => {
		const oldTodo = { id: 1, text: "test", status: "failed" } as unknown as Todo;
		const migrated = migrateTodo(oldTodo);
		expect(migrated.status).toBe("pending");
	});

	it("should migrate done:true to completed", () => {
		const veryOldTodo = { id: 3, text: "ancient", done: true } as unknown as Todo;
		const migrated = migrateTodo(veryOldTodo);
		expect(migrated.status).toBe("completed");
	});

	it("should migrate done:false to pending", () => {
		const veryOldTodo = { id: 4, text: "ancient2", done: false } as unknown as Todo;
		const migrated = migrateTodo(veryOldTodo);
		expect(migrated.status).toBe("pending");
	});

	it("TC1: 历史 cancelled → completed（三态化降级，不丢数据）", () => {
		const todo = { id: 1, text: "dropped", status: "cancelled" } as unknown as Todo;
		const migrated = migrateTodo(todo);
		expect(migrated.status).toBe("completed");
		expect(migrated.text).toBe("dropped");
		expect(migrated.id).toBe(1);
	});

	it("should throw on null/primitive input (dirty data guard)", () => {
		expect(() => migrateTodo(null)).toThrow(TypeError);
		expect(() => migrateTodo(undefined)).toThrow(TypeError);
		expect(() => migrateTodo("garbage")).toThrow(TypeError);
	});

	it("dirty id (string / NaN) → TypeError（不产 NaN 毒化 nextId）", () => {
		expect(() => migrateTodo({ id: "1", text: "x", status: "pending" })).toThrow(/invalid id/);
		expect(() => migrateTodo({ id: Number.NaN, text: "x", status: "pending" })).toThrow(/invalid id/);
		expect(() => migrateTodo({ text: "missing id", status: "pending" })).toThrow(/invalid id/);
	});

	it("dirty text (number / missing) → TypeError", () => {
		expect(() => migrateTodo({ id: 1, text: 42, status: "pending" })).toThrow(/invalid text/);
		expect(() => migrateTodo({ id: 1, status: "pending" })).toThrow(/invalid text/);
	});
});

// ── reconstructState 脏条目降级（汇总 warn + 不产 NaN）──

describe("reconstructState dirty entry degradation", () => {
	/** 构造最小 ctx：sessionManager.getEntries 返回给定 toolResult 快照。 */
	function makeCtx(details: unknown): Parameters<typeof reconstructState>[1] {
		return {
			sessionManager: {
				getLeafId: () => null,
				getEntries: () => [
					{ type: "message", message: { role: "toolResult", toolName: "todo", details } },
				],
			},
		} as unknown as Parameters<typeof reconstructState>[1];
	}

	beforeEach(() => {
		loggerWarnSpy.mockClear();
	});

	it("脏条目跳过 + 汇总一次 warn，好条目保留、nextId 不产 NaN", () => {
		const state = createTodoSessionState();
		reconstructState(
			state,
			makeCtx({
				todos: [
					{ id: 1, text: "ok", status: "completed" },
					{ id: "bad", text: "dirty id" },
					{ id: 2, text: 42 },
				],
				nextId: 9,
			}),
		);
		expect(state.todos).toHaveLength(1);
		expect(state.todos[0]).toMatchObject({ id: 1, text: "ok", status: "completed" });
		// details.nextId 存在 → 直接采用，Math.max 不见脏 id
		expect(state.nextId).toBe(9);
		// 计数可见：一次 warn 带跳过数与总量（不逐条刷屏）
		expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
		expect(loggerWarnSpy).toHaveBeenCalledWith(
			expect.stringContaining("skipped dirty todo entries"),
			expect.objectContaining({ skipped: 2, total: 3, errors: expect.any(Array) }),
		);
	});

	it("nextId 缺失 + 脏条目跳过 → nextId 从存活条目推导（不产 NaN）", () => {
		const state = createTodoSessionState();
		reconstructState(
			state,
			makeCtx({
				todos: [{ id: "bad", text: "dirty" }, { id: 5, text: "ok", status: "pending" }],
			}),
		);
		expect(state.todos).toHaveLength(1);
		expect(state.nextId).toBe(6);
		expect(Number.isNaN(state.nextId)).toBe(false);
	});
});

// ── todo add ────────────────────────────────────────

describe("todo add", () => {
	it("should add todos with sequential IDs", () => {
		const result = addTodos([], 1, ["A", "B"]);
		expect(result.newTodos).toHaveLength(2);
		expect(result.newTodos[0].id).toBe(1);
		expect(result.newTodos[1].id).toBe(2);
		expect(result.newTodos[0].status).toBe("pending");
	});

	it("should append to existing todos", () => {
		const existing: Todo[] = [{ id: 1, text: "existing", status: "pending" }];
		const result = addTodos(existing, 2, ["new task"]);
		expect(result.newTodos).toHaveLength(2);
		expect(result.newTodos[1].id).toBe(2);
		expect(result.newTodos[1].text).toBe("new task");
		expect(result.newNextId).toBe(3);
	});

	it("TC6: should throw when texts is empty array", () => {
		expect(() => addTodos([], 1, [])).toThrow(/requires texts/);
	});

	it("TC6: should throw when any text is empty after trim (不再静默 filter)", () => {
		// C1 决策：任一项 trim 后空串 → throw，不再 filter 静默丢弃
		expect(() => addTodos([], 1, ["  ", "valid"])).toThrow(/empty or whitespace-only/);
		expect(() => addTodos([], 1, ["  ", " "])).toThrow(/empty or whitespace-only/);
	});

	it("should trim texts", () => {
		const result = addTodos([], 1, ["  new task  "]);
		expect(result.newTodos[0].text).toBe("new task");
	});
});

// ── todo add — auto-GC（全部 completed 后 add 自动清理旧列表）──

describe("todo add auto-GC", () => {
	it("旧列表全部 completed → 清空旧列表，新 id 从 1 开始，nextId 重置", () => {
		const existing: Todo[] = [
			{ id: 1, text: "old A", status: "completed" },
			{ id: 2, text: "old B", status: "completed" },
		];
		const result = addTodos(existing, 3, ["new task"]);

		expect(result.autoCleared).toBe(true);
		expect(result.newTodos).toHaveLength(1);
		expect(result.newTodos[0]).toEqual({ id: 1, text: "new task", status: "pending" });
		expect(result.newNextId).toBe(2);
	});

	it("存在未完成项（pending/in_progress）→ 不清理，正常追加", () => {
		const existing: Todo[] = [
			{ id: 1, text: "done", status: "completed" },
			{ id: 2, text: "wip", status: "in_progress" },
			{ id: 3, text: "waiting", status: "pending" },
		];
		const result = addTodos(existing, 4, ["more"]);

		expect(result.autoCleared).toBe(false);
		expect(result.newTodos).toHaveLength(4);
		expect(result.newTodos[3].id).toBe(4);
	});

	it("空列表 → 不触发 auto-GC（autoCleared=false）", () => {
		const result = addTodos([], 1, ["first"]);
		expect(result.autoCleared).toBe(false);
		expect(result.newTodos[0].id).toBe(1);
	});

	it("resultText 说明自动清理了旧列表", () => {
		const existing: Todo[] = [{ id: 1, text: "old", status: "completed" }];
		const result = addTodos(existing, 2, ["new task"]);
		expect(result.resultText).toContain("Auto-cleared 1 completed todo(s)");
	});
});

// ── todo add — 超限软提醒（> RECOMMENDED_MAX_TODOS）──

describe("todo add over-limit reminder", () => {
	function makeTodos(n: number): Todo[] {
		return Array.from({ length: n }, (_, i) => ({
			id: i + 1,
			text: `task ${i + 1}`,
			status: "pending" as const,
		}));
	}

	it("总数超过 10 → resultText 附加提醒（含建议上限值）", () => {
		const result = addTodos(makeTodos(9), 10, ["x", "y"]);
		expect(result.newTodos).toHaveLength(11);
		expect(result.resultText).toContain("recommended max of 10");
	});

	it("总数恰为 10 → 不提醒", () => {
		const result = addTodos(makeTodos(9), 10, ["x"]);
		expect(result.newTodos).toHaveLength(10);
		expect(result.resultText).not.toContain("recommended max");
	});

	it("旧列表全部 completed 的 auto-GC 场景，新列表 ≤10 → 不误报提醒", () => {
		const completed = Array.from({ length: 12 }, (_, i) => ({
			id: i + 1,
			text: `old ${i + 1}`,
			status: "completed" as const,
		}));
		const result = addTodos(completed, 13, ["fresh task"]);
		expect(result.autoCleared).toBe(true);
		expect(result.newTodos).toHaveLength(1);
		expect(result.resultText).not.toContain("recommended max");
	});
});

// ── todo update batch ───────────────────────────────

describe("todo update batch", () => {
	it("should update multiple todos with updates[]", () => {
		const todos: Todo[] = [
			{ id: 1, text: "A", status: "pending" },
			{ id: 2, text: "B", status: "in_progress" },
			{ id: 3, text: "C", status: "pending" },
		];
		const result = updateTodos(todos, [
			{ id: 1, status: "completed" },
			{ id: 2, text: "B updated" },
			{ id: 3, status: "completed", text: "C done" },
		]);

		expect(result.updatedTodos).toHaveLength(3);
		expect(result.updatedTodos[0].status).toBe("completed");
		expect(result.updatedTodos[0].text).toBe("A");
		expect(result.updatedTodos[1].text).toBe("B updated");
		expect(result.updatedTodos[1].status).toBe("in_progress");
		expect(result.updatedTodos[2].status).toBe("completed");
		expect(result.updatedTodos[2].text).toBe("C done");
	});

	it("TC6: trims text on apply（批量路径）", () => {
		const todos: Todo[] = [{ id: 1, text: "A", status: "pending" }];
		const result = updateTodos(todos, [{ id: 1, text: "  B updated  " }]);
		expect(result.updatedTodos[0].text).toBe("B updated");
	});

	it("TC6: should throw when any batch text is empty after trim (不再静默跳过)", () => {
		const todos: Todo[] = [{ id: 1, text: "A", status: "pending" }];
		expect(() => updateTodos(todos, [{ id: 1, text: "   " }])).toThrow(/empty or whitespace-only/);
	});

	it("should reject duplicate ids in updates[]", () => {
		const todos: Todo[] = [{ id: 1, text: "A", status: "pending" }];
		expect(() =>
			updateTodos(todos, [
				{ id: 1, status: "completed" },
				{ id: 1, status: "pending" },
			]),
		).toThrow("duplicate ids in updates");
	});

	it("should reject non-existent ids", () => {
		const todos: Todo[] = [{ id: 1, text: "A", status: "pending" }];
		expect(() => updateTodos(todos, [{ id: 999, status: "pending" }])).toThrow(
			"Todo #999 not found",
		);
	});

	it("should reject updates[] item missing both status and text", () => {
		const todos: Todo[] = [{ id: 1, text: "A", status: "pending" }];
		expect(() => updateTodos(todos, [{ id: 1 }])).toThrow(
			"update item for id 1 has neither status nor text",
		);
	});

	it("should reject invalid status values", () => {
		const todos: Todo[] = [{ id: 1, text: "A", status: "pending" }];
		expect(() => updateTodos(todos, [{ id: 1, status: "banana" }])).toThrow(
			"invalid status 'banana' for update item id 1",
		);
	});
});

// ── handleSingleUpdate 检查（tool 单条路径）────

describe("handleSingleUpdate guards (tool single path)", () => {
	it("TC6: text='  ' (纯空格) → throw (trim 后空串拒绝，不只判 ===)", () => {
		const state = createTodoSessionState();
		state.todos = [{ id: 1, text: "x", status: "pending" }];
		expect(() => handleSingleUpdate(state, { action: "update", id: 1, text: "   " }))
			.toThrow(/empty or whitespace-only/);
	});

	it("trims text on apply", () => {
		const state = createTodoSessionState();
		state.todos = [{ id: 1, text: "x", status: "pending" }];
		handleSingleUpdate(state, { action: "update", id: 1, text: "  hello  " });
		expect(state.todos[0].text).toBe("hello");
	});

	it("TC11: 最后一个 completed 时无 'All todos completed' 收尾文案", () => {
		const state = createTodoSessionState();
		state.todos = [{ id: 1, text: "only", status: "in_progress" }];
		const out = handleSingleUpdate(state, { action: "update", id: 1, status: "completed" });
		expect(out).not.toContain("All todos completed");
		expect(out).toContain("Updated todo #1");
	});
});

// ── handleAdd — auto-GC 重置完成周期跟踪 ────────────

describe("handleAdd auto-GC resets completion-cycle tracking", () => {
	it("全部 completed 后 add → completionSteered / allCompletedAtCount 重置，新一轮完成可再次 steer", () => {
		const state = createTodoSessionState();
		state.todos = [{ id: 1, text: "old", status: "completed" }];
		state.completionSteered = true;
		state.allCompletedAtCount = 3;

		handleAdd(state, { action: "add", texts: ["new task"] });

		expect(state.completionSteered).toBe(false);
		expect(state.allCompletedAtCount).toBeNull();
		expect(state.todos).toHaveLength(1);
		expect(state.todos[0].id).toBe(1);
		expect(state.nextId).toBe(2);
	});

	it("存在未完成项时 add → 完成周期跟踪不受影响", () => {
		const state = createTodoSessionState();
		state.todos = [{ id: 1, text: "wip", status: "in_progress" }];
		state.nextId = 2;
		state.completionSteered = false;

		handleAdd(state, { action: "add", texts: ["more"] });

		expect(state.todos).toHaveLength(2);
		expect(state.nextId).toBe(3);
	});
});

// ── completed 无拦截 ────────────────────────────────

describe("completed without interception", () => {
	it("should allow in_progress → completed directly", () => {
		const todos: Todo[] = [{ id: 1, text: "simple", status: "in_progress" }];
		const result = updateTodos(todos, [{ id: 1, status: "completed" }]);
		expect(result.updatedTodos[0].status).toBe("completed");
	});

	it("should allow pending → completed directly", () => {
		const todos: Todo[] = [{ id: 1, text: "skip", status: "pending" }];
		const result = updateTodos(todos, [{ id: 1, status: "completed" }]);
		expect(result.updatedTodos[0].status).toBe("completed");
	});

	it("should allow batch all completed without evidence", () => {
		const todos: Todo[] = [
			{ id: 1, text: "A", status: "in_progress" },
			{ id: 2, text: "B", status: "in_progress" },
		];
		const result = updateTodos(todos, [
			{ id: 1, status: "completed" },
			{ id: 2, status: "completed" },
		]);
		expect(result.updatedTodos[0].status).toBe("completed");
		expect(result.updatedTodos[1].status).toBe("completed");
	});
});

// ── formatTodoLine / formatTodoList ──────────────────

describe("formatTodoLine", () => {
	it("should format pending todo", () => {
		const todo: Todo = { id: 1, text: "task A", status: "pending" };
		expect(formatTodoLine(todo)).toBe("[ ] #1: task A");
	});

	it("should format in_progress todo", () => {
		const todo: Todo = { id: 2, text: "task B", status: "in_progress" };
		expect(formatTodoLine(todo)).toBe("[~] #2: task B");
	});

	it("should format completed todo", () => {
		const todo: Todo = { id: 3, text: "task C", status: "completed" };
		expect(formatTodoLine(todo)).toBe("[x] #3: task C");
	});
});

describe("formatTodoList (TC3/TC5)", () => {
	it("TC5: formats the full list by reusing formatTodoLine, joined by newline", () => {
		const todos: Todo[] = [
			{ id: 1, text: "A", status: "pending" },
			{ id: 2, text: "B", status: "in_progress" },
			{ id: 3, text: "C", status: "completed" },
		];
		expect(formatTodoList(todos)).toBe("[ ] #1: A\n[~] #2: B\n[x] #3: C");
	});

	it("empty list → empty string", () => {
		expect(formatTodoList([])).toBe("");
	});
});

// ── widget 渲染布局 ────────────────────────────────

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	underline: (text: string) => text,
	inverse: (text: string) => text,
	strikethrough: (text: string) => text,
	getFgAnsi: (_color: string) => "",
	getBgAnsi: (_color: string) => "",
	getColorMode: () => "truecolor" as const,
	getThinkingBorderColor: () => (text: string) => text,
	getBashModeBorderColor: () => (text: string) => text,
} as unknown as Theme;

describe("widget rendering", () => {
	it("should render empty list as empty widget", () => {
		expect(renderWidgetLines([], mockTheme, 80)).toEqual([]);
	});

	it("should use single column for 3 tasks", () => {
		const todos: Todo[] = [
			{ id: 1, text: "A", status: "pending" },
			{ id: 2, text: "B", status: "in_progress" },
			{ id: 3, text: "C", status: "completed" },
		];
		const lines = renderWidgetLines(todos, mockTheme, 80);
		expect(lines.length).toBe(4); // 1 header + 3 items
		expect(lines[0]).toContain("1/3");
		expect(lines[1]).toContain("#1");
		expect(lines[2]).toContain("#2");
		expect(lines[3]).toContain("#3");
	});

	it("should use single column up to 8 tasks", () => {
		const todos: Todo[] = Array.from({ length: 8 }, (_, i) => ({
			id: i + 1,
			text: `Task ${i + 1}`,
			status: "pending" as const,
		}));
		const lines = renderWidgetLines(todos, mockTheme, 80);
		expect(lines.length).toBe(9); // 1 header + 8 items
		for (let i = 1; i < lines.length; i++) {
			expect(lines[i]).toContain(`#${i}`);
		}
	});

	it("should switch to dual column for 9 tasks", () => {
		const todos: Todo[] = Array.from({ length: 9 }, (_, i) => ({
			id: i + 1,
			text: `Task ${i + 1}`,
			status: "pending" as const,
		}));
		const lines = renderWidgetLines(todos, mockTheme, 80);
		expect(lines.length).toBe(6); // 1 header + ceil(9/2)=5 rows
		expect(lines[0]).toContain("0/9");
	});

	it("should keep dual column within Pi widget max lines for 18 tasks", () => {
		const todos: Todo[] = Array.from({ length: 18 }, (_, i) => ({
			id: i + 1,
			text: `Task ${i + 1}`,
			status: "pending" as const,
		}));
		const lines = renderWidgetLines(todos, mockTheme, 80);
		expect(lines.length).toBe(10); // 1 header + 9 rows
	});

	it("should keep widget lines within Pi max for 19 tasks", () => {
		const todos: Todo[] = Array.from({ length: 19 }, (_, i) => ({
			id: i + 1,
			text: `Task ${i + 1}`,
			status: "pending" as const,
		}));
		const lines = renderWidgetLines(todos, mockTheme, 80);
		expect(lines.length).toBe(11); // 1 header + ceil(19/2)=10 rows; Pi truncates at 10
	});
});
