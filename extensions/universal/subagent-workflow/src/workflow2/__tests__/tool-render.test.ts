/**
 * workflow2 两工具的 TUI 渲染契约（card-07-A10）。
 *
 * base 的 workflow_run / workflow_control 都注册了 renderCall（标题行）+ renderResult；
 * 重写期一度全丢且无取舍登记。本用例锁回平台契约项：两工具各有一行可读标题，
 * 结果统一走 renderTextResult（与 subagent 工具族同款），参数残缺时降级不抛错
 * （renderCall 会在参数流式拼接中调用）。
 */

import os from "node:os";

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GLOBAL_SLOT_KEYS } from "@zhushanwen/subagent-core";
import { Workflow2Error } from "@zhushanwen/subagent-core/workflow2";

import { registerWorkflowControlTool, registerWorkflowRunTool } from "../tools.ts";
import {
	WORKFLOW2_TRAY_VIEW_ID,
	attachWorkflow2Tray,
	detachWorkflow2Tray,
	pushWorkflow2Tray,
	scheduleWorkflow2TrayPush,
} from "../tray-widget.ts";

type RenderCall = (args: Record<string, unknown>, theme: Theme) => { render(width: number): string[] };
type RenderResult = (result: { content?: Array<{ type: string; text?: string }> }) => { render(width: number): string[] };

type ToolRegistration = { name: string; renderCall?: RenderCall; renderResult?: RenderResult };

function captureTools(): Map<string, ToolRegistration> {
	const tools = new Map<string, ToolRegistration>();
	const pi = {
		registerTool: (tool: ToolRegistration) => {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	registerWorkflowRunTool(pi);
	registerWorkflowControlTool(pi);
	return tools;
}

/** 无 ANSI 的 theme 桩：fg 原样返回文本，bold 原样返回（断言只关心可见文本）。 */
const plainTheme = {
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function rendered(component: { render(width: number): string[] }): string {
	return component.render(120).join("\n");
}

describe("workflow2 两工具 TUI 渲染", () => {
	it("workflow_run 标题行显示 basename 短名与 slug", () => {
		const tool = captureTools().get("workflow_run");
		expect(tool?.renderCall).toBeDefined();
		const line = rendered(tool!.renderCall!({ name: "/abs/path/review-fix-loop.js", slug: "nightly" }, plainTheme));
		expect(line).toContain("workflow_run ");
		expect(line).toContain("review-fix-loop");
		expect(line).not.toContain("/abs/path");
		expect(line).toContain("nightly");
	});

	it("workflow_control 标题行显示 action 与 runId 短前缀", () => {
		const tool = captureTools().get("workflow_control");
		expect(tool?.renderCall).toBeDefined();
		const line = rendered(
			tool!.renderCall!({ action: "abort", runId: "wf2-1797174961944-bb57f5fb0c5c" }, plainTheme),
		);
		expect(line).toContain("workflow_control ");
		expect(line).toContain("abort");
		expect(line).toContain("wf2-1797");
		expect(line).not.toContain("bb57f5fb0c5c");
	});

	it("两工具 renderResult 统一渲染文本内容", () => {
		const tools = captureTools();
		for (const name of ["workflow_run", "workflow_control"]) {
			const renderResult = tools.get(name)?.renderResult;
			expect(renderResult, `${name} renderResult`).toBeDefined();
			const out = rendered(renderResult!({ content: [{ type: "text", text: `result-of-${name}` }] }));
			expect(out).toContain(`result-of-${name}`);
		}
	});

	it("参数残缺（流式拼接中）不抛错，降级为空标题", () => {
		const tools = captureTools();
		for (const name of ["workflow_run", "workflow_control"]) {
			const renderCall = tools.get(name)?.renderCall;
			expect(() => renderCall!({}, plainTheme)).not.toThrow();
		}
	});
});

// ── 工具 execute 契约（引擎装配槽注入 fake engine；断言面 = 工具结果文本 / details / 引擎入参）──

type ToolExecute = (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown>; isError?: boolean }>;
type ExecutableTool = { name: string; execute: ToolExecute };

const ASSEMBLY_SLOT = Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly);

/** 进程级装配槽直写（engine-assembly 的 processSlot 读取面）：fake engine + 已绑定 mainSessionId。 */
function installAssembly(engine: Record<string, unknown>, mainSessionId = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167"): void {
	Reflect.set(globalThis, ASSEMBLY_SLOT, { assembly: { engine, mainSessionId }, pi: undefined, hooks: undefined, journalSubscribers: new Set() });
}

function captureExecutableTools(): Map<string, ExecutableTool> {
	const tools = new Map<string, ExecutableTool>();
	const pi = {
		registerTool: (tool: ExecutableTool) => {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	registerWorkflowRunTool(pi);
	registerWorkflowControlTool(pi);
	return tools;
}

const text = (result: { content: Array<{ text: string }> }): string => result.content.map((c) => c.text).join("\n");

afterEach(() => {
	Reflect.set(globalThis, ASSEMBLY_SLOT, undefined);
});

describe("workflow_run execute", () => {
	it("发起成功：结果文本带 runId / 名 / collect 指引，details 为 running 骨架；~/ 展开 + 可选字段透传", async () => {
		const startRun = vi.fn(async () => ({ runId: "wf2-1797174961944-bb57f5fb0c5c", workflowName: "review-fix-loop", journalPath: "/data/runs/wf2-1797174961944-bb57f5fb0c5c.jsonl" }));
		installAssembly({ startRun });
		const tool = captureExecutableTools().get("workflow_run")!;
		const result = await tool.execute("call-1", { name: "~/flows/rfl.js", args: { base: "main" }, slug: "nightly", model: "p/m", thinkingLevel: "high" });
		expect(text(result)).toContain("Workflow started in background.");
		expect(text(result)).toContain("runId: wf2-1797174961944-bb57f5fb0c5c");
		expect(text(result)).toContain('collect_results with id "wf2-1797174961944-bb57f5fb0c5c"');
		expect(result.details).toEqual(expect.objectContaining({ action: "run", name: "review-fix-loop", runId: "wf2-1797174961944-bb57f5fb0c5c", status: "running", stateFile: "/data/runs/wf2-1797174961944-bb57f5fb0c5c.jsonl" }));
		expect(result.isError).toBeUndefined();
		expect(startRun).toHaveBeenCalledWith({
			mainSessionId: "01a26ff7-7cba-77c1-b1f8-8fcf7d103167",
			scriptPath: `${os.homedir()}/flows/rfl.js`,
			args: { base: "main" },
			slug: "nightly",
			model: "p/m",
			thinkingLevel: "high",
		});
	});

	it("缺省可选字段不挂键（args 缺省 {}）", async () => {
		const startRun = vi.fn(async () => ({ runId: "wf2-1797174961944-bb57f5fb0c5c", workflowName: "x", journalPath: "/j.jsonl" }));
		installAssembly({ startRun });
		const tool = captureExecutableTools().get("workflow_run")!;
		await tool.execute("call-2", { name: "/abs/x.js" });
		expect(startRun).toHaveBeenCalledWith({ mainSessionId: "01a26ff7-7cba-77c1-b1f8-8fcf7d103167", scriptPath: "/abs/x.js", args: {} });
	});

	it("发起前置拒绝零副作用：结构化 Workflow2Error 与普通 Error 都原样抛（pi agent-loop 置 isError）", async () => {
		const startRun = vi.fn(async () => {
			throw new Workflow2Error("invalid_params", "script not found: /abs/missing.js");
		});
		installAssembly({ startRun });
		const tool = captureExecutableTools().get("workflow_run")!;
		await expect(tool.execute("call-3", { name: "/abs/missing.js" })).rejects.toThrow(
			"[invalid_params] script not found: /abs/missing.js",
		);

		startRun.mockImplementationOnce(async () => {
			throw new Error("plain boom");
		});
		await expect(tool.execute("call-4", { name: "/abs/x.js" })).rejects.toThrow("plain boom");
	});

	it("已中止的 signal → 发起前直接抛错（不触碰引擎）", async () => {
		const startRun = vi.fn();
		installAssembly({ startRun });
		const tool = captureExecutableTools().get("workflow_run")!;
		await expect(tool.execute("call-5", { name: "/abs/x.js" }, AbortSignal.abort())).rejects.toThrow("aborted before dispatch");
		expect(startRun).not.toHaveBeenCalled();
	});
});

describe("workflow_control execute", () => {
	const summaryRow = (over: Record<string, unknown> = {}) => ({
		runId: "wf2-1797174961944-bb57f5fb0c5c",
		lifecycle: "running",
		name: "review-fix-loop",
		elapsedMs: 1200,
		usage: { totalTokens: 321 },
		...over,
	});

	it("status 无 runId：零 run 提示 / 多 run 列表行（lifecycle/outcome、elapsed、tokens、script 标签）", async () => {
		const listSummaries = vi.fn(() => []);
		installAssembly({ listSummaries });
		const tool = captureExecutableTools().get("workflow_control")!;
		expect(text(await tool.execute("c", { action: "status" }))).toBe("No workflow runs in this session yet.");

		listSummaries.mockImplementationOnce(() => [
			summaryRow(),
			summaryRow({ runId: "wf2-1797174962000-aaaaaaaaaaaa", lifecycle: "terminal", outcome: "failed", scriptOutcomeTag: "status=error" }),
		]);
		const listed = await tool.execute("c", { action: "status" });
		expect(listed.isError).toBeUndefined();
		expect(text(listed)).toContain("Workflow runs (2):");
		expect(text(listed)).toContain("wf2-1797174961944-bb57f5fb0c5c [running] review-fix-loop elapsed=1200ms tokens=321");
		expect(text(listed)).toContain("wf2-1797174962000-aaaaaaaaaaaa [terminal/failed] review-fix-loop elapsed=1200ms tokens=321 script:status=error");
		expect(listSummaries).toHaveBeenCalledWith("01a26ff7-7cba-77c1-b1f8-8fcf7d103167");
	});

	it("status 单 run：statusView 摘要 + 步骤行（model / 时长 / tokens / error）；非 wf2 runId → invalid_params", async () => {
		const statusView = vi.fn(() => ({
			summary: summaryRow({ lifecycle: "terminal", outcome: "partially_succeeded" }),
			steps: [
				{ stepIndex: 0, status: "done", name: "reviewer", model: "p/m", durationMs: 40, tokens: 12 },
				{ stepIndex: 1, status: "failed", name: "fixer", error: "boom" },
			],
		}));
		installAssembly({ statusView });
		const tool = captureExecutableTools().get("workflow_control")!;
		const single = await tool.execute("c", { action: "status", runId: "wf2-1797174961944-bb57f5fb0c5c" });
		expect(text(single)).toContain("wf2-1797174961944-bb57f5fb0c5c [terminal/partially_succeeded] review-fix-loop elapsed=1200ms tokens=321");
		expect(text(single)).toContain("#0 [done] reviewer model=p/m 40ms tokens=12");
		expect(text(single)).toContain("#1 [failed] fixer error=boom");

		await expect(tool.execute("c", { action: "status", runId: "not-a-wf2-id" })).rejects.toThrow(
			"runId is not a wf2 run id",
		);
	});

	it("status 步骤行超 8000 字符预算：失败行优先保留 + 截断标注", async () => {
		const statusView = vi.fn(() => ({
			summary: summaryRow(),
			steps: [
				...Array.from({ length: 40 }, (_, i) => ({ stepIndex: i, status: "done", name: `s-${i}-${"x".repeat(300)}` })),
				{ stepIndex: 40, status: "failed", name: "the-failed-one", error: "late failure" },
			],
		}));
		installAssembly({ statusView });
		const tool = captureExecutableTools().get("workflow_control")!;
		const out = text(await tool.execute("c", { action: "status", runId: "wf2-1797174961944-bb57f5fb0c5c" }));
		expect(out).toContain("#40 [failed] the-failed-one error=late failure");
		expect(out).toContain("(truncated; failed rows prioritized)");
		expect(out).not.toContain("#39 [done]");
	});

	it("abort：缺 runId → usage 错误抛；成功 → cancelled 文案 + 引擎入参；引擎拒绝 → 原样抛", async () => {
		const abortRun = vi.fn(async () => {});
		installAssembly({ abortRun });
		const tool = captureExecutableTools().get("workflow_control")!;
		await expect(tool.execute("c", { action: "abort" })).rejects.toThrow("action=abort requires runId");

		const ok = await tool.execute("c", { action: "abort", runId: "wf2-1797174961944-bb57f5fb0c5c" });
		expect(text(ok)).toContain("settled as cancelled");
		expect(abortRun).toHaveBeenCalledWith("01a26ff7-7cba-77c1-b1f8-8fcf7d103167", "wf2-1797174961944-bb57f5fb0c5c", "aborted via workflow_control");

		abortRun.mockImplementationOnce(async () => {
			throw new Workflow2Error("run_not_active", "run_not_active: already terminal");
		});
		await expect(tool.execute("c", { action: "abort", runId: "wf2-1797174961944-bb57f5fb0c5c" })).rejects.toThrow(
			"[run_not_active] run_not_active: already terminal",
		);
	});

	it("resume：可选 args / model / thinkingLevel 透传；成功文案", async () => {
		const resumeRun = vi.fn(async () => {});
		installAssembly({ resumeRun });
		const tool = captureExecutableTools().get("workflow_control")!;
		const ok = await tool.execute("c", { action: "resume", runId: "wf2-1797174961944-bb57f5fb0c5c", args: { k: "v" }, model: "p/m2", thinkingLevel: "low" });
		expect(text(ok)).toContain("resumed (settled steps replay from cache, the frontier re-dispatches)");
		expect(resumeRun).toHaveBeenCalledWith({ mainSessionId: "01a26ff7-7cba-77c1-b1f8-8fcf7d103167", runId: "wf2-1797174961944-bb57f5fb0c5c", args: { k: "v" }, model: "p/m2", thinkingLevel: "low" });
	});

	it("已中止的 signal → 控制前直接抛错", async () => {
		installAssembly({});
		const tool = captureExecutableTools().get("workflow_control")!;
		await expect(tool.execute("c", { action: "status" }, AbortSignal.abort())).rejects.toThrow("aborted before dispatch");
	});
});

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("workflow2 托盘推送投影（原独立文件并簇）", () => {
const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";
const ASSEMBLY_SLOT = Symbol.for(GLOBAL_SLOT_KEYS.workflow2Assembly);

const RUNNING_ID = "wf2-1797174961000-aaaaaaaaaaaa";
const INTERRUPTED_ID = "wf2-1797174962000-bbbbbbbbbbbb";
const FAILED_ID = "wf2-1797174963000-cccccccccccc";
const DONE_ID = "wf2-1797174964000-dddddddddddd";

type SummaryRow = {
	runId: string;
	lifecycle: "running" | "interrupted" | "terminal";
	name: string;
	elapsedMs: number;
	usage: { totalTokens: number };
	outcome?: string;
	scriptOutcomeTag?: string;
	journalPath?: string;
};

function rows(): SummaryRow[] {
	return [
		{ runId: RUNNING_ID, lifecycle: "running", name: "live-flow", elapsedMs: 10, usage: { totalTokens: 50 }, journalPath: `/data/runs/${RUNNING_ID}.jsonl` },
		{ runId: INTERRUPTED_ID, lifecycle: "interrupted", name: "paused-flow", elapsedMs: 0, usage: { totalTokens: 0 } },
		{ runId: FAILED_ID, lifecycle: "terminal", outcome: "failed", name: "failed-flow", elapsedMs: 0, usage: { totalTokens: 9 }, scriptOutcomeTag: "status=error" },
		{ runId: DONE_ID, lifecycle: "terminal", outcome: "done", name: "done-flow", elapsedMs: 0, usage: { totalTokens: 0 } },
	];
}

function installAssembly(engine: Record<string, unknown>): void {
	Reflect.set(globalThis, ASSEMBLY_SLOT, { assembly: { engine, mainSessionId: ROOT_SESSION_ID }, pi: undefined, hooks: undefined, journalSubscribers: new Set() });
}

/** 缺省投影：running 行 2 步（1 落定）；interrupted 行 statusView 抛错（计数归 0）；终局行不读 statusView。 */
function defaultEngine(): { listSummaries: ReturnType<typeof vi.fn>; statusView: ReturnType<typeof vi.fn> } {
	const listSummaries = vi.fn(() => rows());
	const statusView = vi.fn((_sid: string, runId: string) => {
		if (runId === INTERRUPTED_ID) throw new Error("journal not readable");
		return { summary: {}, steps: [{ stepIndex: 0, status: "done" }, { stepIndex: 1, status: "running" }] };
	});
	return { listSummaries, statusView };
}

function makeCtx(mode: "tui" | "rpc"): { ctx: ExtensionContext; setWidget: ReturnType<typeof vi.fn> } {
	const setWidget = vi.fn();
	const ctx = { mode, ui: { setWidget } } as unknown as ExtensionContext;
	return { ctx, setWidget };
}

/** 微任务边界（scheduleWorkflow2TrayPush 的 queueMicrotask 合并）落定 + 推送 promise 收尾。 */
async function settlePush(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

beforeEach(() => {
	installAssembly(defaultEngine());
});

afterEach(() => {
	detachWorkflow2Tray();
	Reflect.set(globalThis, ASSEMBLY_SLOT, undefined);
	vi.restoreAllMocks();
});

describe("workflow2 托盘推送", () => {
	it("未 attach 不推送（stale ctx 防推）；detach 后再推也静默", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		await pushWorkflow2Tray();
		expect(setWidget).not.toHaveBeenCalled();
		attachWorkflow2Tray(ctx);
		await settlePush();
		expect(setWidget).toHaveBeenCalledTimes(1);
		detachWorkflow2Tray();
		await pushWorkflow2Tray();
		expect(setWidget).toHaveBeenCalledTimes(1);
	});

	it("TUI 臂：行文本 `[lifecycle] name · N/M · tokens · [script: tag]`；序 = 引擎投影序", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		attachWorkflow2Tray(ctx);
		await pushWorkflow2Tray();
		expect(setWidget).toHaveBeenCalledWith(WORKFLOW2_TRAY_VIEW_ID, [
			`[running] live-flow · 1/2 · tokens=50`,
			"[interrupted] paused-flow",
			"[terminal] failed-flow · tokens=9 · [script: status=error]",
			"[terminal] done-flow",
		]);
	});

	it("GUI 臂：running 行带 abort 动作（confirm 两段式）、interrupted 行带 resume 动作与中断标签、终局行无动作；每行 overlay 导航 params.runId", async () => {
		const { ctx, setWidget } = makeCtx("rpc");
		attachWorkflow2Tray(ctx); // attach 边沿自动排一次推送
		await settlePush();
		expect(setWidget).toHaveBeenCalledTimes(1);
		const [key, encoded] = setWidget.mock.calls[0] as [string, string[]];
		expect(key).toBe(WORKFLOW2_TRAY_VIEW_ID);
		expect(Array.isArray(encoded)).toBe(true);
		const json = encoded[0]!;
		expect(json).toContain(`"id":"abort-${RUNNING_ID}"`);
		expect(json).toContain('"commandId":"taiji.workflowAbort"');
		expect(json).toContain(`"args":{"runId":"${RUNNING_ID}"}`);
		expect(json).toContain(`"id":"resume-${INTERRUPTED_ID}"`);
		expect(json).toContain('"commandId":"taiji.workflowResume"');
		expect(json).toContain('"statusLabel"');
		expect(json).not.toContain(`"id":"abort-${FAILED_ID}"`);
		expect(json).not.toContain(`"id":"resume-${FAILED_ID}"`);
		expect(json).toContain(`"tabId":"ui.workflow","params":{"runId":"${DONE_ID}"}`);
		expect(json).toContain('"fullLabel":"/data/runs/wf2-1797174961000-aaaaaaaaaaaa.jsonl"');
	});

	it("引擎投影读失败 → 清屏（undefined）且不抛；statusView 单行失败只把该行计数归 0", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		attachWorkflow2Tray(ctx);
		const engine = defaultEngine();
		Reflect.set(globalThis, ASSEMBLY_SLOT, { assembly: { engine: { ...engine, listSummaries: () => { throw new Error("engine projection down"); } }, mainSessionId: ROOT_SESSION_ID }, pi: undefined, hooks: undefined, journalSubscribers: new Set() });
		await expect(pushWorkflow2Tray()).resolves.toBeUndefined();
		expect(setWidget).toHaveBeenLastCalledWith(WORKFLOW2_TRAY_VIEW_ID, undefined);
		// interrupted 行的 statusView 抛错已在缺省投影中：其行文本无 N/M 段（计数 0 不显）
		expect(engine.statusView).not.toHaveBeenCalled(); // 上面的失败引擎不读 statusView
	});

	it("scheduleWorkflow2TrayPush 同 tick 多次信号合并为一次推送（微任务边界，无 timer）", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		attachWorkflow2Tray(ctx); // 自身排一次
		scheduleWorkflow2TrayPush();
		scheduleWorkflow2TrayPush();
		scheduleWorkflow2TrayPush();
		await settlePush();
		expect(setWidget).toHaveBeenCalledTimes(1);
	});

	it("宿主 setWidget 抛错：首败不抛（留痕走扩展 logger），后续推送照常", async () => {
		const { ctx, setWidget } = makeCtx("tui");
		setWidget.mockImplementationOnce(() => {
			throw new Error("widget channel closed");
		});
		attachWorkflow2Tray(ctx);
		await settlePush(); // attach 排的那一次撞上宿主抛错
		await expect(pushWorkflow2Tray()).resolves.toBeUndefined();
		await pushWorkflow2Tray();
		// 三次推送全部抵达宿主（首败不留死标志：之后每次边沿照常推）
		expect(setWidget).toHaveBeenCalledTimes(3);
	});
});
})
