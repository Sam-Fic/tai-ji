/**
 * /workflows 二级补全排序（card-07-A12；api.md 命令节声明）。
 *
 * api.md：二级补全按 `running` → `interrupted` → `terminal` 分组、组内 createdAt 倒序。
 * 引擎 listSummaries 只承诺 runId 倒序（runId 内嵌毫秒时间戳 = createdAt），生命周期分组
 * 必须由命令层补——本用例锁该声明，引擎边界用 mock 提供任意返回序。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Workflow2Error } from "@zhushanwen/subagent-core/workflow2";

const { listSummaries, abortRun, resumeRun, openPanel } = vi.hoisted(() => ({
	listSummaries: vi.fn<() => Array<Record<string, unknown>>>(() => []),
	abortRun: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
	resumeRun: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
	openPanel: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));

vi.mock("../engine-assembly.ts", () => ({
	getWorkflow2Assembly: () => ({ engine: { listSummaries, abortRun, resumeRun }, rootSessionId: ROOT_SESSION_ID }),
	requireRootSessionId: () => ROOT_SESSION_ID,
	subscribeWorkflow2JournalEvents: () => () => {
		/* no-op unsubscribe */
	},
}));
// TUI 面板通道的渲染体（WorkflowsView）另有挂载级用例；命令面只断言「是否以何 runId 打开」
vi.mock("../../interface/tui/views/WorkflowsView.ts", () => ({
	openWorkflowsRunPanel: openPanel,
}));

import { registerWorkflow2Commands } from "../commands.ts";

const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";

type Completion = { value: string; label: string; description: string };

/** 捕获 /workflows 的 getArgumentCompletions（假 pi 只留本用例消费面）。 */
function workflowsCompletions(): (prefix: string) => Completion[] | null {
	let handler: ((prefix: string) => Completion[] | null) | undefined;
	const pi = {
		registerCommand: (name: string, opts: { getArgumentCompletions?: (prefix: string) => Completion[] | null }) => {
			if (name === "workflows") handler = opts.getArgumentCompletions;
		},
	} as unknown as ExtensionAPI;
	registerWorkflow2Commands(pi);
	if (handler === undefined) throw new Error("/workflows getArgumentCompletions not registered");
	return handler;
}

describe("/workflows 二级补全排序", () => {
	it("running → interrupted → terminal 分组，组内 createdAt（runId 内嵌时间戳）倒序", () => {
		listSummaries.mockReturnValue([
			{ runId: "wf2-1797174960000-oldterminal", lifecycle: "terminal", name: "old-terminal" },
			{ runId: "wf2-1797174962000-interrupted", lifecycle: "interrupted", name: "mid" },
			{ runId: "wf2-1797174961000-running", lifecycle: "running", name: "live" },
			{ runId: "wf2-1797174963000-newterminal", lifecycle: "terminal", name: "new-terminal" },
		]);

		const completions = workflowsCompletions()("abort ");
		expect(completions).not.toBeNull();
		expect(completions!.map((c) => c.value)).toEqual([
			"abort wf2-1797174961000-running",
			"abort wf2-1797174962000-interrupted",
			"abort wf2-1797174963000-newterminal",
			"abort wf2-1797174960000-oldterminal",
		]);
	});

	it("一级补全仍是 abort / resume（无前缀时才提供）", () => {
		const completions = workflowsCompletions()("");
		expect(completions?.map((c) => c.value)).toEqual(["abort ", "resume "]);
	});
});

// ── /workflows 命令面：RPC 共享命令面 + TUI 面板通道（api.md 命令契约）──────────

type WorkflowsHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

function workflowsHandler(): WorkflowsHandler {
	let handler: WorkflowsHandler | undefined;
	const pi = {
		registerCommand: (name: string, opts: { handler: WorkflowsHandler }) => {
			if (name === "workflows") handler = opts.handler;
		},
	} as unknown as ExtensionAPI;
	registerWorkflow2Commands(pi);
	if (handler === undefined) throw new Error("/workflows handler not registered");
	return handler;
}

type Notify = { text: string; type: string };

function rpcCtx(): { ctx: ExtensionCommandContext; notifies: Notify[] } {
	const notifies: Notify[] = [];
	const ctx = {
		mode: "rpc",
		ui: { notify: (text: string, type: string) => notifies.push({ text, type }) },
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
	} as unknown as ExtensionCommandContext;
	return { ctx, notifies };
}

function tuiCtx(select?: (title: string, entries: string[]) => Promise<string | undefined>): { ctx: ExtensionCommandContext; notifies: Notify[] } {
	const notifies: Notify[] = [];
	const ctx = {
		mode: "tui",
		ui: { notify: (text: string, type: string) => notifies.push({ text, type }), ...(select ? { select } : {}) },
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
	} as unknown as ExtensionCommandContext;
	return { ctx, notifies };
}

const row = (over: Record<string, unknown> = {}) => ({
	runId: "wf2-1797174961944-bb57f5fb0c5c",
	lifecycle: "running",
	name: "review-fix-loop",
	usage: { totalTokens: 321 },
	...over,
});

afterEach(() => {
	vi.clearAllMocks();
});

describe("/workflows RPC 共享命令面", () => {
	it("pause 已废弃：指路 abort/resume，不触碰引擎", async () => {
		const { ctx, notifies } = rpcCtx();
		await workflowsHandler()("pause wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies).toHaveLength(1);
		expect(notifies[0]!.text).toContain("/workflows pause is removed");
		expect(abortRun).not.toHaveBeenCalled();
	});

	it("空参：零 run 提示 / 多 run 列表行（lifecycle/outcome、tokens、script 标签）+ 用法尾注", async () => {
		const handler = workflowsHandler();
		let { ctx, notifies } = rpcCtx();
		listSummaries.mockReturnValueOnce([]);
		await handler("", ctx);
		expect(notifies[0]!.text).toBe("No workflow runs in this session yet. Start one with workflow_run.");

		({ ctx, notifies } = rpcCtx());
		listSummaries.mockReturnValueOnce([
			row(),
			row({ runId: "wf2-1797174962000-aaaaaaaaaaaa", lifecycle: "terminal", outcome: "failed", scriptOutcomeTag: "status=error" }),
		]);
		await handler("   ", ctx);
		expect(notifies[0]!.text).toContain("Workflow runs (2):");
		expect(notifies[0]!.text).toContain("wf2-1797174961944-bb57f5fb0c5c [running] review-fix-loop tokens=321");
		expect(notifies[0]!.text).toContain("wf2-1797174962000-aaaaaaaaaaaa [terminal/failed] review-fix-loop tokens=321 script:status=error");
		expect(notifies[0]!.text).toContain("Use /workflows abort <runId> or /workflows resume <runId> [model].");
	});

	it("abort：缺 runId / 非 wf2 id → usage；成功 → cancelled 文案 + 引擎入参；引擎拒绝 → 错误原文", async () => {
		const handler = workflowsHandler();
		let { ctx, notifies } = rpcCtx();
		await handler("abort", ctx);
		expect(notifies[0]!.text).toContain("Usage: /workflows abort <runId>");
		({ ctx, notifies } = rpcCtx());
		await handler("abort not-a-wf2", ctx);
		expect(notifies[0]!.text).toContain("run ids look like wf2-<ts>-<rand>");

		({ ctx, notifies } = rpcCtx());
		await handler("abort wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("Run wf2-1797174961944-bb57f5fb0c5c settled as cancelled (in-flight steps converged).");
		expect(abortRun).toHaveBeenCalledWith(ROOT_SESSION_ID, "wf2-1797174961944-bb57f5fb0c5c", "aborted via /workflows abort");

		abortRun.mockImplementationOnce(async () => {
			throw new Workflow2Error("run_not_active", "already terminal");
		});
		({ ctx, notifies } = rpcCtx());
		await handler("abort wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("[run_not_active] already terminal");
	});

	it("resume：缺 runId → usage；成功（可选 model 透传）→ 文案 + 引擎入参；引擎拒绝 → 错误原文", async () => {
		const handler = workflowsHandler();
		let { ctx, notifies } = rpcCtx();
		await handler("resume", ctx);
		expect(notifies[0]!.text).toContain("Usage: /workflows resume <runId> [model]");

		({ ctx, notifies } = rpcCtx());
		await handler("resume wf2-1797174961944-bb57f5fb0c5c p/m2", ctx);
		expect(notifies[0]!.text).toContain("resumed (settled steps replay from cache, the frontier re-dispatches)");
		expect(resumeRun).toHaveBeenCalledWith({ rootSessionId: ROOT_SESSION_ID, runId: "wf2-1797174961944-bb57f5fb0c5c", model: "p/m2" });

		resumeRun.mockImplementationOnce(async () => {
			throw new Error("journal corrupted");
		});
		({ ctx, notifies } = rpcCtx());
		await handler("resume wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("journal corrupted");
	});

	it("未知子命令 → usage", async () => {
		const { ctx, notifies } = rpcCtx();
		await workflowsHandler()("frobnicate", ctx);
		expect(notifies[0]!.text).toContain('Unknown subcommand "frobnicate"');
	});
});

describe("/workflows 补全边界", () => {
	it("resume <prefix> 二级补全同样按 lifecycle 分组；引擎异常 → null；非动词前缀 → null", () => {
		const completions = workflowsCompletions();
		listSummaries.mockReturnValueOnce([row({ runId: "wf2-1797174962000-b", lifecycle: "interrupted" }), row({ runId: "wf2-1797174961000-a" })]);
		expect(completions("resume ")!.map((c) => c.value)).toEqual(["resume wf2-1797174961000-a", "resume wf2-1797174962000-b"]);

		listSummaries.mockImplementationOnce(() => {
			throw new Error("engine not assembled");
		});
		expect(completions("abort ")).toBeNull();
		listSummaries.mockReturnValue([]);

		expect(completions("res")).toEqual([expect.objectContaining({ value: "resume " })]);
		expect(completions("ab")).toEqual([expect.objectContaining({ value: "abort " })]);
		expect(completions("wf2-1797")).toBeNull();
	});
});

describe("/workflows TUI 面板通道", () => {
	it("空参：零 run 提示不打开；恰 1 run 直开；多 run 经 select 选择后打开（取消/无效选择不打开）", async () => {
		const handler = workflowsHandler();
		let { ctx, notifies } = tuiCtx();
		listSummaries.mockReturnValueOnce([]);
		await handler("", ctx);
		expect(notifies[0]!.text).toContain("No workflow runs in this session yet");
		expect(openPanel).not.toHaveBeenCalled();

		({ ctx, notifies } = tuiCtx());
		listSummaries.mockReturnValueOnce([row()]);
		await handler("", ctx);
		expect(openPanel).toHaveBeenCalledTimes(1);
		expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961944-bb57f5fb0c5c", rootSessionId: ROOT_SESSION_ID, engine: expect.objectContaining({ listSummaries }), subscribeJournal: expect.any(Function), ctx }));

		openPanel.mockClear();
		const older = row({ runId: "wf2-1797174961000-aaaaaaaaaaaa", lifecycle: "terminal", outcome: "done", usage: { totalTokens: 10 } });
		listSummaries.mockReturnValue([row(), older]);
		({ ctx, notifies } = tuiCtx(async (title, entries) => {
			expect(title).toBe("Select workflow:");
			expect(entries[1]).toBe("review-fix-loop [terminal/done] · 10 tok · (wf2-17971749)");
			return entries[1]!;
		}));
		await handler("", ctx);
		expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-aaaaaaaaaaaa" }));

		openPanel.mockClear();
		({ ctx } = tuiCtx(async () => undefined));
		await handler("", ctx);
		expect(openPanel).not.toHaveBeenCalled();
		({ ctx } = tuiCtx(async () => "not-an-entry"));
		await handler("", ctx);
		expect(openPanel).not.toHaveBeenCalled();
	});

	it("单 token：精确 / 唯一前缀直开；歧义只报候选；零匹配只提示", async () => {
		const handler = workflowsHandler();
		const a = row({ runId: "wf2-1797174961000-aaaaaaaaaaaa" });
		const b = row({ runId: "wf2-1797174962000-bbbbbbbbbbbb", name: "second" });
		listSummaries.mockReturnValue([b, a]);

		let { ctx, notifies } = tuiCtx();
		await handler("wf2-1797174962000-bbbbbbbbbbbb", ctx);
		expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: b.runId }));

		({ ctx } = tuiCtx());
		await handler("wf2-1797174961000", ctx);
		expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: a.runId }));

		({ ctx, notifies } = tuiCtx());
		await handler("wf2-179717496", ctx);
		expect(openPanel).toHaveBeenCalledTimes(2);
		expect(notifies[0]!.text).toContain("is ambiguous — 2 runs share this prefix");
		expect(notifies[0]!.text).toContain("(candidates: wf2-17971749, wf2-17971749). Use the full runId.");
		expect(notifies[0]!.type).toBe("warning");

		({ ctx, notifies } = tuiCtx());
		await handler("wf2-9999999999999-zzzzzzzzzzzz", ctx);
		expect(notifies[0]!.text).toBe("No workflow run matches 'wf2-9999999999999-zzzzzzzzzzzz'.");
	});

	it("面板打开失败（journal 不可读）→ 可操作 error notify，不冒泡炸命令通道", async () => {
		listSummaries.mockReturnValue([row()]);
		openPanel.mockImplementationOnce(async () => {
			throw new Workflow2Error("journal_corrupted", "stream_corrupted: seq gap");
		});
		const { ctx, notifies } = tuiCtx();
		await workflowsHandler()("wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(notifies[0]!.text).toBe("Cannot open workflow panel for wf2-1797174961944-bb57f5fb0c5c: [journal_corrupted] stream_corrupted: seq gap");
		expect(notifies[0]!.type).toBe("error");
	});

	it("TUI 下 abort/resume 动词不走面板，落共享命令面", async () => {
		listSummaries.mockReturnValue([row()]);
		const { ctx, notifies } = tuiCtx();
		await workflowsHandler()("abort wf2-1797174961944-bb57f5fb0c5c", ctx);
		expect(openPanel).not.toHaveBeenCalled();
		expect(abortRun).toHaveBeenCalledWith(ROOT_SESSION_ID, "wf2-1797174961944-bb57f5fb0c5c", "aborted via /workflows abort");
		expect(notifies[0]!.text).toContain("settled as cancelled");
	});
});
