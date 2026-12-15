// commands-workflows-handler.test.ts — /workflows 命令 handler 全分支（mock 型单测）。
//
// 被测单元 = workflow2/commands.ts 注册的 "workflows" 命令：handler（RPC 共享命令面
// + TUI 面板分派）与 getArgumentCompletions（装配缺席 catch 臂）。引擎边界经装配槽
// 注入 fake；TUI 面板开屏（openWorkflowsRunPanel）mock 掉——本文件只锁「命令层把
// 哪个 runId 交给面板」的分派契约，面板内部渲染归 TUI 渲染族（本轮不测）。
//
// 独立 sid：同 worker 并行文件用不同 sid（测试间无共享状态纪律）。
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Workflow2Error } from "@zhushanwen/subagent-core/workflow2";

const { openWorkflowsRunPanel } = vi.hoisted(() => ({
	openWorkflowsRunPanel: vi.fn(async () => {}),
}));

vi.mock("../../interface/tui/views/WorkflowsView.ts", () => ({
	openWorkflowsRunPanel,
}));

import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { registerWorkflow2Commands } from "../commands.ts";

const ROOT_SESSION_ID = "04d59cc2-af1f-4a8b-b2d4-88f3e1b5c022";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
type Completion = { value: string; label: string; description: string };

function summaryRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		runId: "wf2-1797174960000-a1b2c3d4e5f6",
		name: "demo",
		lifecycle: "running",
		elapsedMs: 100,
		usage: { input: 1, output: 2, totalTokens: 3 },
		journalPath: "/tmp/journal.jsonl",
		...overrides,
	};
}

/** fake 引擎：默认空 run 集，用例按需覆写。 */
function fakeEngine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		listSummaries: vi.fn(() => [] as unknown[]),
		abortRun: vi.fn(async () => {}),
		resumeRun: vi.fn(async () => ({ runId: "wf2-1797174960000-a1b2c3d4e5f6" })),
		...overrides,
	};
}

type Harness = {
	commands: Map<string, CommandHandler>;
	completions?: (prefix: string) => Completion[] | null;
};

function captureCommands(engine: Record<string, unknown>): Harness {
	const commands = new Map<string, CommandHandler>();
	let completions: ((prefix: string) => Completion[] | null) | undefined;
	const pi = {
		registerCommand: (name: string, opts: { handler?: CommandHandler; getArgumentCompletions?: (prefix: string) => Completion[] | null }) => {
			if (name === "workflows") {
				commands.set(name, opts.handler as CommandHandler);
				completions = opts.getArgumentCompletions;
			}
		},
	} as unknown as ExtensionAPI;
	processSlot().assembly = { engine: engine as never, rootSessionId: ROOT_SESSION_ID };
	registerWorkflow2Commands(pi);
	return { commands, completions };
}

type NotifyRecord = {
	type: string;
	text: string;
};

function fakeCtx(mode: "rpc" | "tui", notify: NotifyRecord[], selectImpl?: (title: string, entries: string[]) => Promise<string | undefined>): ExtensionCommandContext {
	return {
		mode,
		ui: { notify: (text: string, type: string) => notify.push({ type, text }), select: selectImpl },
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
	} as unknown as ExtensionCommandContext;
}

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
	openWorkflowsRunPanel.mockClear();
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
});

describe("/workflows handler — RPC 共享命令面", () => {
	it("pause 动词 → 已废弃指路通知（不触引擎）", async () => {
		const engine = fakeEngine();
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("pause", fakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("/workflows pause is removed");
		expect(engine.listSummaries).not.toHaveBeenCalled();
	});

	it("空参 + 空 run 集 → 空态指引", async () => {
		const { commands } = captureCommands(fakeEngine());
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", fakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("No workflow runs in this session yet.");
	});

	it("空参 + 有 run → 清单渲染（outcome / scriptOutcomeTag / 用法提示）", async () => {
		const rows = [
			summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6", outcome: "done", scriptOutcomeTag: "partial" }),
			summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1", lifecycle: "interrupted" }),
		];
		const { commands } = captureCommands(fakeEngine({ listSummaries: vi.fn(() => rows) }));
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", fakeCtx("rpc", notify));
		const text = notify[0]?.text ?? "";
		expect(text).toContain("Workflow runs (2):");
		expect(text).toContain("wf2-1797174960000-a1b2c3d4e5f6 [running/done] demo tokens=3 script:partial");
		expect(text).toContain("wf2-1797174961000-b2c3d4e5f6a1 [interrupted] demo tokens=3");
		expect(text).toContain("Use /workflows abort <runId> or /workflows resume <runId> [model].");
	});

	it("abort：合法 runId → 引擎 abort + settled 通知", async () => {
		const engine = fakeEngine();
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", fakeCtx("rpc", notify));
		expect(engine.abortRun).toHaveBeenCalledWith(ROOT_SESSION_ID, "wf2-1797174960000-a1b2c3d4e5f6", "aborted via /workflows abort");
		expect(notify[0]?.text).toContain("settled as cancelled");
	});

	it("abort：runId 缺失 / 非法形态 → usage 通知（不触引擎）", async () => {
		const engine = fakeEngine();
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort", fakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("Usage: /workflows abort <runId>");
		expect(notify[0]?.text).toContain("wf2-<ts>-<rand>");
		await commands.get("workflows")!("abort not-a-run-id", fakeCtx("rpc", notify));
		expect(notify[1]?.text).toContain("Usage: /workflows abort <runId>");
		expect(engine.abortRun).not.toHaveBeenCalled();
	});

	it("abort：引擎拒绝 → 错误文本原样通知（结构化 message 不丢）", async () => {
		const engine = fakeEngine({
			abortRun: vi.fn(async () => {
				throw new Error("[member_still_running] 1 member(s) still running");
			}),
		});
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", fakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("[member_still_running]");
	});

	it("resume：runId + 可选 model 透传引擎；缺 runId / 非法 → usage 通知", async () => {
		const engine = fakeEngine();
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("resume wf2-1797174960000-a1b2c3d4e5f6 p/m", fakeCtx("rpc", notify));
		expect(engine.resumeRun).toHaveBeenCalledWith({ rootSessionId: ROOT_SESSION_ID, runId: "wf2-1797174960000-a1b2c3d4e5f6", model: "p/m" });
		expect(notify[0]?.text).toContain("resumed");

		await commands.get("workflows")!("resume", fakeCtx("rpc", notify));
		expect(notify[1]?.text).toContain("Usage: /workflows resume <runId>");
		await commands.get("workflows")!("resume wf2-bad", fakeCtx("rpc", notify));
		expect(notify[2]?.text).toContain("Usage: /workflows resume <runId>");
	});

	it("abort：引擎结构化拒绝（Workflow2Error）→ message 原样通知（commandErrorText 结构化臂）", async () => {
		const engine = fakeEngine({
			abortRun: vi.fn(async () => {
				throw new Workflow2Error("already_terminal", "run already terminal; nothing to abort");
			}),
		});
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", fakeCtx("rpc", notify));
		expect(notify[0]?.text).toBe("[already_terminal] run already terminal; nothing to abort");
	});

	it("resume：引擎拒绝 → 错误文本通知；未知动词 → unknown subcommand", async () => {
		const engine = fakeEngine({
			resumeRun: vi.fn(async () => {
				throw new Error("[args_mismatch] first-frame args mismatch");
			}),
		});
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("resume wf2-1797174960000-a1b2c3d4e5f6", fakeCtx("rpc", notify));
		expect(notify[0]?.text).toContain("[args_mismatch]");
		await commands.get("workflows")!("bogus", fakeCtx("rpc", notify));
		expect(notify[1]?.text).toContain('Unknown subcommand "bogus"');
	});
});

describe("/workflows handler — TUI 面板分派", () => {
	it("无参 + 空 run 集 → 空态通知，不开面板", async () => {
		const { commands } = captureCommands(fakeEngine());
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", fakeCtx("tui", notify));
		expect(notify[0]?.text).toContain("No workflow runs in this session yet.");
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
	});

	it("无参 + 恰 1 run → 直开该 run 面板", async () => {
		const rows = [summaryRow()];
		const { commands } = captureCommands(fakeEngine({ listSummaries: vi.fn(() => rows) }));
		await commands.get("workflows")!("", fakeCtx("tui", []));
		expect(openWorkflowsRunPanel).toHaveBeenCalledTimes(1);
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174960000-a1b2c3d4e5f6", rootSessionId: ROOT_SESSION_ID }));
	});

	it("无参 + 多 run → ctx.ui.select 选择后开面板；取消/无效选择不开", async () => {
		const rows = [summaryRow(), summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1", lifecycle: "interrupted" })];
		const { commands } = captureCommands(fakeEngine({ listSummaries: vi.fn(() => rows) }));
		const entries: string[] = [];
		const selectImpl = async (_title: string, options: string[]): Promise<string | undefined> => {
			entries.push(...options);
			return options[1];
		};
		await commands.get("workflows")!("", fakeCtx("tui", [], selectImpl));
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-b2c3d4e5f6a1" }));
		// 选择条目按 completionOrder（running 先行）渲染，副文本含 lifecycle 与短 id
		expect(entries[0]).toContain("demo [running]");

		// 取消选择（undefined）→ 不开面板
		openWorkflowsRunPanel.mockClear();
		await commands.get("workflows")!("", fakeCtx("tui", [], async () => undefined));
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();

		// 选择值不在条目集（indexOf -1）→ 不开面板
		await commands.get("workflows")!("", fakeCtx("tui", [], async () => "ghost-entry"));
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
	});

	it("单 token 精确 runId → 直开；唯一前缀 → 直开", async () => {
		const rows = [summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6" }), summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1" })];
		const { commands } = captureCommands(fakeEngine({ listSummaries: vi.fn(() => rows) }));
		await commands.get("workflows")!("wf2-1797174961000-b2c3d4e5f6a1", fakeCtx("tui", []));
		expect(openWorkflowsRunPanel).toHaveBeenCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-b2c3d4e5f6a1" }));
		await commands.get("workflows")!("wf2-1797174961000", fakeCtx("tui", []));
		expect(openWorkflowsRunPanel).toHaveBeenLastCalledWith(expect.objectContaining({ runId: "wf2-1797174961000-b2c3d4e5f6a1" }));
	});

	it("单 token 歧义前缀 → warning 列候选不开面板；零匹配 → warning", async () => {
		const rows = [
			summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6" }),
			summaryRow({ runId: "wf2-1797174960000-ffffffffffff" }),
		];
		const { commands } = captureCommands(fakeEngine({ listSummaries: vi.fn(() => rows) }));
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("wf2-1797174960000", fakeCtx("tui", notify));
		expect(notify[0]?.type).toBe("warning");
		expect(notify[0]?.text).toContain("ambiguous");
		expect(notify[0]?.text).toContain("2 runs share this prefix");
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();

		await commands.get("workflows")!("wf2-9999999999999", fakeCtx("tui", notify));
		expect(notify[1]?.text).toContain("No workflow run matches 'wf2-9999999999999'");
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
	});

	it("TUI abort/resume 动词不进面板通道（落共享命令面，RPC/TUI 同语义）", async () => {
		const engine = fakeEngine();
		const { commands } = captureCommands(engine);
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("abort wf2-1797174960000-a1b2c3d4e5f6", fakeCtx("tui", notify));
		expect(openWorkflowsRunPanel).not.toHaveBeenCalled();
		expect(engine.abortRun).toHaveBeenCalledTimes(1);
		expect(notify[0]?.text).toContain("settled as cancelled");
	});

	it("面板打开兜底：openWorkflowsRunPanel 抛错 → error notify（不炸命令通道）", async () => {
		const rows = [summaryRow()];
		const { commands } = captureCommands(fakeEngine({ listSummaries: vi.fn(() => rows) }));
		openWorkflowsRunPanel.mockRejectedValueOnce(new Error("journal unreadable"));
		const notify: NotifyRecord[] = [];
		await commands.get("workflows")!("", fakeCtx("tui", notify));
		expect(notify[0]?.type).toBe("error");
		expect(notify[0]?.text).toContain("Cannot open workflow panel");
		expect(notify[0]?.text).toContain("journal unreadable");
	});
});

describe("/workflows getArgumentCompletions", () => {
	it("装配缺席 → null（catch 臂；一级动词不弹）", () => {
		const { completions } = captureCommands(fakeEngine());
		_resetWorkflow2AssemblyForTest();
		expect(completions?.("abort ")).toBeNull();
	});

	it("abort/resume 二级补全按 lifecycle 分组序回引擎 run 集", () => {
		const rows = [
			summaryRow({ runId: "wf2-1797174960000-a1b2c3d4e5f6", lifecycle: "running" }),
			summaryRow({ runId: "wf2-1797174961000-b2c3d4e5f6a1", lifecycle: "terminal" }),
		];
		const { completions } = captureCommands(fakeEngine({ listSummaries: vi.fn(() => rows) }));
		expect(completions?.("abort ")?.map((c) => c.value)).toEqual([
			"abort wf2-1797174960000-a1b2c3d4e5f6",
			"abort wf2-1797174961000-b2c3d4e5f6a1",
		]);
		const resume = completions?.("resume ");
		expect(resume?.[0]?.description).toBe("resume");
	});

	it("一级动词补全：空前缀全给；部分输入过滤；其余前缀 null", () => {
		const { completions } = captureCommands(fakeEngine());
		expect(completions?.("")?.map((c) => c.value)).toEqual(["abort ", "resume "]);
		expect(completions?.("ab")?.map((c) => c.value)).toEqual(["abort "]);
		expect(completions?.("resu")?.map((c) => c.value)).toEqual(["resume "]);
		expect(completions?.("xyz")).toBeNull();
		// runId 直输通道：非空前缀返回 null（Enter 直执语义）
		expect(completions?.("wf2-1797174960000-a1b2")).toBeNull();
	});
});
