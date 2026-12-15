// tools-execute.test.ts — workflow2 三工具 execute 主体直调（mock 型单测）。
//
// 被测单元 = workflow2/tools.ts 的 execute 闭包；引擎边界经装配槽注入 fake
// Workflow2Engine（与 tool-render.test.ts 的注册捕获形态同源），断言面 =
// 工具结果文本 + details 载荷 + 引擎调用参数（参数映射 / ~/ 展开 / 前置拒绝 /
// 错误重抛契约）。不 mock 被测代码自身。
//
// 独立 sid：同 worker 并行文件用不同 sid（测试间无共享状态纪律）。
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Workflow2Error } from "@zhushanwen/subagent-core/workflow2";

import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { registerSubagentBatchTool, registerWorkflowControlTool, registerWorkflowRunTool } from "../tools.ts";

const ROOT_SESSION_ID = "03c48bb1-9ee2-4f7a-a1c3-77e2d0a4b911";
const RUN_ID = "wf2-1797174961944-a1b2c3d4e5f6";

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, unknown> };
type ExecuteFn = (
	id: string,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: unknown,
	ctx: ExtensionToolContext,
) => Promise<ToolResult>;

/** 可观测 fake 引擎（本文件只消费这六个方法；其余不进 fake 面）。 */
function fakeEngine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		startRun: vi.fn(async () => ({ runId: RUN_ID, workflowName: "demo", journalPath: "/tmp/journal.jsonl" })),
		listSummaries: vi.fn(() => [] as unknown[]),
		statusView: vi.fn(() => ({ summary: demoSummary(), steps: [] as unknown[] })),
		abortRun: vi.fn(async () => {}),
		resumeRun: vi.fn(async () => ({ runId: RUN_ID })),
		...overrides,
	};
}

function demoSummary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		runId: RUN_ID,
		name: "demo",
		lifecycle: "running",
		elapsedMs: 1200,
		usage: { input: 5, output: 7, totalTokens: 12 },
		journalPath: "/tmp/journal.jsonl",
		...overrides,
	};
}

/** 注册捕获 + 装配槽注入；返回三工具的 execute。 */
function captureExecutes(engine: Record<string, unknown>): Record<string, ExecuteFn> {
	const tools = new Map<string, { execute?: ExecuteFn }>();
	const pi = {
		registerTool: (tool: { name: string; execute?: ExecuteFn }) => {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	processSlot().assembly = { engine: engine as never, rootSessionId: ROOT_SESSION_ID };
	registerWorkflowRunTool(pi);
	registerSubagentBatchTool(pi);
	registerWorkflowControlTool(pi);
	const out: Record<string, ExecuteFn> = {};
	for (const [name, tool] of tools) {
		if (typeof tool.execute !== "function") throw new Error(`${name} execute missing`);
		out[name] = tool.execute;
	}
	return out;
}

/** AgentToolResult 的文本载荷（断言辅助）。 */
function textOf(result: ToolResult): string {
	return result.content.map((c) => c.text).join("\n");
}

const noopCtx = {} as ExtensionToolContext;

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
});

describe("workflow_run execute", () => {
	it("happy path：启动 run 并回吐 runId + collect 指引（details 恒带键）", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_run;
		const result = await execute("c1", { name: "/abs/path/review.js", args: { a: 1 }, slug: "nightly" }, undefined, undefined, noopCtx);

		expect(engine.startRun).toHaveBeenCalledTimes(1);
		expect(engine.startRun).toHaveBeenCalledWith({
			rootSessionId: ROOT_SESSION_ID,
			scriptPath: "/abs/path/review.js",
			args: { a: 1 },
			slug: "nightly",
		});
		const text = textOf(result);
		expect(text).toContain(`runId: ${RUN_ID}`);
		expect(text).toContain("name: demo");
		expect(text).toContain(`collect_results with id "${RUN_ID}"`);
		expect(result.details).toEqual({
			action: "run",
			name: "demo",
			runId: RUN_ID,
			status: "running",
			stateFile: "/tmp/journal.jsonl",
		});
	});

	it("~/ 前缀展开为 home 目录绝对路径", async () => {
		const os = await import("node:os");
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_run;
		await execute("c2", { name: "~/scripts/wf.js" }, undefined, undefined, noopCtx);
		expect(engine.startRun).toHaveBeenCalledWith(
			expect.objectContaining({ scriptPath: `${os.homedir()}/scripts/wf.js` }),
		);
	});

	it("dispatch 前 signal 已中止 → 原地 throw，引擎零触碰", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_run;
		const controller = new AbortController();
		controller.abort();
		await expect(execute("c3", { name: "/a.js" }, controller.signal, undefined, noopCtx)).rejects.toThrow(
			"workflow_run aborted before dispatch",
		);
		expect(engine.startRun).not.toHaveBeenCalled();
	});

	it("引擎结构化拒绝（Workflow2Error）原样重抛（code 语义不丢）", async () => {
		const engine = fakeEngine({
			startRun: vi.fn(async () => {
				throw new Workflow2Error("workflow_not_found", "script not found: /a.js");
			}),
		});
		const execute = captureExecutes(engine).workflow_run;
		await expect(execute("c4", { name: "/a.js" }, undefined, undefined, noopCtx)).rejects.toThrow(
			/\[workflow_not_found\] script not found/,
		);
	});

	it("引擎普通 Error / 非 Error 值同样重抛（errorText 通道）", async () => {
		const failing = (reason: unknown): Record<string, unknown> => ({
			startRun: vi.fn(async () => {
				throw reason;
			}),
		});
		await expect(
			captureExecutes(failing(new Error("disk full"))).workflow_run("c5", { name: "/a.js" }, undefined, undefined, noopCtx),
		).rejects.toThrow("disk full");
		await expect(
			captureExecutes(failing("plain string failure")).workflow_run("c6", { name: "/a.js" }, undefined, undefined, noopCtx),
		).rejects.toThrow("plain string failure");
	});
});

describe("subagent_batch execute", () => {
	const batchPathPattern = /workflows[/\\]batch\.js$/;

	it("happy path：固定走内置 batch.js，任务/可选参数全量透传", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).subagent_batch;
		const result = await execute(
			"b1",
			{
				tasks: [{ task: "t1" }, { task: "t2" }],
				agent: "/abs/agent.md",
				model: "p/m",
				thinkingLevel: "off",
				maxConcurrency: 2,
				slug: "scan",
			},
			undefined,
			undefined,
			noopCtx,
		);

		const call = (engine.startRun as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
		expect(call.scriptPath).toMatch(batchPathPattern);
		expect(call.args).toEqual({
			tasks: [{ task: "t1" }, { task: "t2" }],
			agent: "/abs/agent.md",
			model: "p/m",
			thinkingLevel: "off",
			maxConcurrency: 2,
			slug: "scan",
		});
		// run 级 override 与成员级默认同源透传
		expect(call.model).toBe("p/m");
		expect(call.thinkingLevel).toBe("off");
		expect(textOf(result)).toContain("Batch started in background (2 tasks)");
		expect(result.details).toMatchObject({ action: "batch", runId: RUN_ID, status: "running", taskCount: 2 });
	});

	it("缺省 slug 生成 batch-<base36> 形态", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).subagent_batch;
		await execute("b2", { tasks: [{ task: "t" }] }, undefined, undefined, noopCtx);
		const call = (engine.startRun as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { args: { slug?: string } };
		expect(call.args.slug).toMatch(/^batch-[0-9a-z]+$/);
	});

	it("入口侧越界拒绝（fail-closed，引擎零触碰）：空任务集 / 超上限 / 空白 task / 非法 maxConcurrency", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).subagent_batch;
		await expect(execute("b3", { tasks: [] }, undefined, undefined, noopCtx)).rejects.toThrow(/invalid_params.*1\.\.20/);
		const tooMany = Array.from({ length: 21 }, (_, i) => ({ task: `t${i}` }));
		await expect(execute("b4", { tasks: tooMany }, undefined, undefined, noopCtx)).rejects.toThrow(/invalid_params.*1\.\.20/);
		await expect(execute("b5", { tasks: [{ task: "   " }] }, undefined, undefined, noopCtx)).rejects.toThrow(
			/invalid_params.*tasks\[0\]\.task/,
		);
		for (const bad of [0, 21, 1.5]) {
			await expect(execute("b6", { tasks: [{ task: "t" }], maxConcurrency: bad }, undefined, undefined, noopCtx)).rejects.toThrow(
				/invalid_params.*maxConcurrency/,
			);
		}
		expect(engine.startRun).not.toHaveBeenCalled();
	});

	it("dispatch 前中止与引擎拒绝同 workflow_run 契约", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).subagent_batch;
		const controller = new AbortController();
		controller.abort();
		await expect(execute("b7", { tasks: [{ task: "t" }] }, controller.signal, undefined, noopCtx)).rejects.toThrow(
			"subagent_batch aborted before dispatch",
		);
		const failing = fakeEngine({
			startRun: vi.fn(async () => {
				throw new Workflow2Error("data_dir_unhealthy", "runs dir unreadable");
			}),
		});
		await expect(
			captureExecutes(failing).subagent_batch("b8", { tasks: [{ task: "t" }] }, undefined, undefined, noopCtx),
		).rejects.toThrow(/\[data_dir_unhealthy\]/);
	});
});

describe("workflow_control execute — status", () => {
	it("无 runId + 空 run 集 → 空态指引", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_control;
		const result = await execute("s1", { action: "status" }, undefined, undefined, noopCtx);
		expect(textOf(result)).toContain("No workflow runs in this session yet.");
	});

	it("无 runId + 多 run → 摘要行渲染（outcome / scriptOutcomeTag 披露）", async () => {
		const rows = [
			demoSummary({ runId: "wf2-1797174960000-aaaaaaaaaaaa", outcome: "done", scriptOutcomeTag: "partial" }),
			demoSummary({ runId: "wf2-1797174961000-bbbbbbbbbbbb" }),
		];
		const engine = fakeEngine({ listSummaries: vi.fn(() => rows) });
		const execute = captureExecutes(engine).workflow_control;
		const result = await execute("s2", { action: "status" }, undefined, undefined, noopCtx);
		const text = textOf(result);
		expect(text).toContain("Workflow runs (2):");
		expect(text).toContain("wf2-1797174960000-aaaaaaaaaaaa [running/done] demo elapsed=1200ms tokens=12 script:partial");
		expect(text).toContain("wf2-1797174961000-bbbbbbbbbbbb [running] demo elapsed=1200ms tokens=12");
		expect(engine.listSummaries).toHaveBeenCalledWith(ROOT_SESSION_ID);
	});

	it("非法 runId 形态 → invalid_params（路径穿越防线出口）", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_control;
		await expect(execute("s3", { action: "status", runId: "../evil" }, undefined, undefined, noopCtx)).rejects.toThrow(
			/invalid_params.*not a wf2 run id/,
		);
		expect(engine.statusView).not.toHaveBeenCalled();
	});

	it("单 run 视图：summary 行 + 步骤行（model/duration/tokens/error 全字段）", async () => {
		const steps = [
			{ stepIndex: 0, status: "completed", name: "step-a", model: "p/m", durationMs: 100, tokens: 5 },
			{ stepIndex: 1, status: "failed", name: "step-b", error: "boom" },
			{ stepIndex: 2, status: "running", name: "step-c" },
		];
		const engine = fakeEngine({ statusView: vi.fn(() => ({ summary: demoSummary(), steps })) });
		const execute = captureExecutes(engine).workflow_control;
		const result = await execute("s4", { action: "status", runId: RUN_ID }, undefined, undefined, noopCtx);
		const text = textOf(result);
		expect(text).toContain(`wf2-1797174961944-a1b2c3d4e5f6 [running] demo elapsed=1200ms tokens=12`);
		expect(text).toContain("#0 [completed] step-a model=p/m 100ms tokens=5");
		expect(text).toContain("#1 [failed] step-b error=boom");
		expect(text).toContain("#2 [running] step-c");
		expect(engine.statusView).toHaveBeenCalledWith(ROOT_SESSION_ID, RUN_ID);
	});

	it("步骤行超 8000 字符预算：失败行优先保留 + 步骤行丢弃，总长不超预算", async () => {
		const longName = "x".repeat(300);
		const steps = Array.from({ length: 30 }, (_, i) => ({
			stepIndex: i,
			status: i === 7 ? "failed" : "completed",
			name: `${longName}-${i}`,
		}));
		const engine = fakeEngine({ statusView: vi.fn(() => ({ summary: demoSummary(), steps })) });
		const execute = captureExecutes(engine).workflow_control;
		const result = await execute("s5", { action: "status", runId: RUN_ID }, undefined, undefined, noopCtx);
		const text = textOf(result);
		const body = text.slice(text.indexOf("\n") + 1);
		expect(body.length).toBeLessThanOrEqual(8000);
		expect(body).toContain(`#7 [failed] ${longName}-7`);
		// 超预算的其余步骤行被丢弃（优先保留失败行）
		expect(body).not.toContain(`${longName}-0`);
		// [生产缺陷留痕 2026-12-15，本轮只测不改产码] renderStepRows 的截断标记臂把
		// "\n(truncated; failed rows prioritized)" 字符串 spread 进数组（逐字符元素）再
		// join("\n")，标记被打散成每字符一行的竖排文本——标记字符串不完整。本用例只断
		// 言不受该缺陷影响的稳定契约（预算 / 失败行保留 / 其余行丢弃）；标记完整性断言
		// 待产码修复后补（修复形态应为 ["\n(truncated..."] 或直接字符串拼接）。
	});

	it("超预算且无失败行 → 步骤区清空（只留 summary，不无差别截断）", async () => {
		const longName = "y".repeat(300);
		const steps = Array.from({ length: 30 }, (_, i) => ({ stepIndex: i, status: "completed", name: `${longName}-${i}` }));
		const engine = fakeEngine({ statusView: vi.fn(() => ({ summary: demoSummary(), steps })) });
		const execute = captureExecutes(engine).workflow_control;
		const result = await execute("s6", { action: "status", runId: RUN_ID }, undefined, undefined, noopCtx);
		const text = textOf(result);
		expect(text.startsWith(`wf2-1797174961944-a1b2c3d4e5f6 [running] demo`)).toBe(true);
		expect(text).not.toContain(longName);
	});
});

describe("workflow_control execute — abort / resume", () => {
	it("abort：runId 缺失 / 非法 → invalid_params；合法 → 引擎 abort + settled 文案", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_control;
		await expect(execute("a1", { action: "abort" }, undefined, undefined, noopCtx)).rejects.toThrow(
			/invalid_params.*requires runId/,
		);
		await expect(execute("a2", { action: "abort", runId: "nope" }, undefined, undefined, noopCtx)).rejects.toThrow(
			/invalid_params.*not a wf2 run id/,
		);
		const result = await execute("a3", { action: "abort", runId: RUN_ID }, undefined, undefined, noopCtx);
		expect(engine.abortRun).toHaveBeenCalledWith(ROOT_SESSION_ID, RUN_ID, "aborted via workflow_control");
		expect(textOf(result)).toContain(`Run ${RUN_ID} settled as cancelled`);
	});

	it("abort 引擎拒绝（member_still_running）原样重抛", async () => {
		const engine = fakeEngine({
			abortRun: vi.fn(async () => {
				throw new Workflow2Error("member_still_running", "2 member(s) still running; abort or wait first");
			}),
		});
		const execute = captureExecutes(engine).workflow_control;
		await expect(execute("a4", { action: "abort", runId: RUN_ID }, undefined, undefined, noopCtx)).rejects.toThrow(
			/\[member_still_running\]/,
		);
	});

	it("resume：合法 runId + args/model/thinkingLevel 透传", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_control;
		const result = await execute(
			"r1",
			{ action: "resume", runId: RUN_ID, args: { a: 1 }, model: "p/m", thinkingLevel: "high" },
			undefined,
			undefined,
			noopCtx,
		);
		expect(engine.resumeRun).toHaveBeenCalledWith({
			rootSessionId: ROOT_SESSION_ID,
			runId: RUN_ID,
			args: { a: 1 },
			model: "p/m",
			thinkingLevel: "high",
		});
		expect(textOf(result)).toContain(`Run ${RUN_ID} resumed`);
	});

	it("resume：runId 缺失 / 非法 → invalid_params；中止前置同族", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_control;
		await expect(execute("r2", { action: "resume" }, undefined, undefined, noopCtx)).rejects.toThrow(
			/invalid_params.*requires runId/,
		);
		await expect(execute("r3", { action: "resume", runId: "bad-id" }, undefined, undefined, noopCtx)).rejects.toThrow(
			/invalid_params.*not a wf2 run id/,
		);
		const controller = new AbortController();
		controller.abort();
		await expect(
			captureExecutes(fakeEngine()).workflow_control("r4", { action: "resume", runId: RUN_ID }, controller.signal, undefined, noopCtx),
		).rejects.toThrow("workflow_control aborted before dispatch");
	});
});
