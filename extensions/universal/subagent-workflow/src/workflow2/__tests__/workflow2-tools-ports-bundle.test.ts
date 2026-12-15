// workflow2-tools-ports-bundle.test.ts — workflow2 工具执行面 + 引擎端口兑现面 + batch 模板解析（bundle 合并）。
//
// test-growth 文件数棘轮（用户裁决「减量不 accept」）：原 tools-execute / batch-template /
// engine-assembly-ports 三文件合并为本文件，用例全集不变。三域共用装配槽 / Service 单例槽 /
// delivery-port 重置钩子；域间隔离靠独立 sid 常量（TOOLS_SID / PORTS_SID）。
//
// ── 域 A1（tools-execute）：workflow2 三工具 execute 主体直调（mock 型单测）──
// 被测单元 = workflow2/tools.ts 的 execute 闭包；引擎边界经装配槽注入 fake
// Workflow2Engine（与 tool-render.test.ts 的注册捕获形态同源），断言面 =
// 工具结果文本 + details 载荷 + 引擎调用参数（参数映射 / ~/ 展开 / 前置拒绝 /
// 错误重抛契约）。不 mock 被测代码自身。
//
// ── 域 A2（batch-template）：内置 batch.js 模板路径双候选解析 ──
// ① 源码形态 npm resolve 命中（packages/subagent-core/workflows/batch.js）；
// ② npm resolve 失败（createRequire 抛错）→ staged 兄弟目录候选落空 → 双候选落空
//    throw 且错误信息含 tried 列表（候选构造含 stagedSiblingPath 的 import.meta.url
//    推导，两用例都会实际执行该分支）。
//
// [已知生产缺陷记录 2026-12-15，本轮只测不改产码] staged 候选的两级上跳（"..",
// ".."）在打包/staged 形态解析到错误层级：bundle 后本文件平铺进 <staged>/@zhushanwen/
// pi-subagent-workflow/index.js，dirname 即扩展包根，两级上跳落到 Resources/extensions/
// 而真实 staged 布局是包目录内 workflows/batch.js（bundle-extensions.mjs copyWorkflowDir
// → join(outDir, "workflows")）。实证：对仓内 staged 树复刻实现推导 → candidates 命中
// Resources/extensions/workflows/batch.js（不存在），实际文件在
// apps/electron/resources/extensions/@zhushanwen/pi-subagent-workflow/workflows/batch.js。
// 打包态无 node_modules → npm 候选必败 → 唯一候选 staged 落空 → subagent_batch 恒抛
// "builtin batch.js template not found"（dev 源码形态被 npm-resolve 候选掩盖）。
// 修复落定后补 S1 点名的 staged 形态命中断言（tmp 构造 <staged>/@zhushanwen/
// pi-subagent-workflow/{index.js,workflows/batch.js} 布局 + 断言同包目录命中）——
// 在现实现下该断言恒红，故本文件不写假绿断言。
//
// ── 域 A3（engine-assembly-ports）：assembleWorkflow2 构造的 Workflow2EnginePorts ──
// dispatchStep（Service 缺席 fail-closed / 结果映射）/ findRunningMembers / assertModelAvailable /
// registerPending·unregisterPending（pi 事件通道 + best-effort 兜底）/ deliverSettlement
// （delivery-port 三态 × 重提阶梯）/ onJournalEvent（订阅扇出隔离）/ log 端口三臂。
// 端口对象经引擎实例的 ports 字段取用（构造注入面；取用带运行时形状守卫）。
// 双 Service 经 setSubagentService/setModelConfigService 单例槽注入，delivery-port 经
// bindDeliveryPort/_resetDeliveryPortForTest 绑定。
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	_resetDeliveryPortForTest,
	bindDeliveryPort,
	type DeliveryPortHost,
} from "@zhushanwen/pi-delivery-port";

// logger spy（log 端口三臂断言面；importOriginal 保留 setPiHandle 等其余导出）
const loggerSpy = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn() }));
vi.mock("@zhushanwen/pi-extension-logger", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@zhushanwen/pi-extension-logger")>();
	return { ...actual, getLogger: () => loggerSpy };
});

// [域 A2] fileURLToPath(import.meta.url) 在 vitest 下不可注入（实现单点无参数化），npm 候选
// 的失败臂经 node:module createRequire 代理模拟；fail=false 时透传真实 require（本文件
// 其余域的模块图不受扰动，含 subagent-core 的 require.resolve 消费点）。
const { resolveState } = vi.hoisted(() => ({
	resolveState: { fail: false },
}));

vi.mock("node:module", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:module")>();
	return {
		...actual,
		createRequire: (...args: Parameters<typeof actual.createRequire>) => {
			const req = actual.createRequire(...args);
			if (!resolveState.fail) return req;
			return new Proxy(req, {
				get(target, prop) {
					if (prop === "resolve") {
						return () => {
							throw new Error("mocked: module resolution unavailable (staged-form fallback probe)");
						};
					}
					return Reflect.get(target, prop);
				},
			});
		},
	};
});

import { GLOBAL_SLOT_KEYS, setModelConfigService, setSubagentService } from "@zhushanwen/subagent-core";
import {
	PENDING_REGISTER_ENTRY_TYPE,
	PENDING_REVIVE_EPOCH_KEY,
	PENDING_UNREGISTER_ENTRY_TYPE,
} from "@zhushanwen/extension-protocol";
import { Workflow2Error, type Workflow2EnginePorts } from "@zhushanwen/subagent-core/workflow2";

import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { registerSubagentBatchTool, registerWorkflowControlTool, registerWorkflowRunTool } from "../tools.ts";
import { builtinBatchTemplatePath } from "../batch-template.ts";
import {
	assembleWorkflow2,
	bindRootSessionId,
	bindWorkflow2Factory,
	requireRootSessionId,
	subscribeWorkflow2JournalEvents,
} from "../engine-assembly.ts";

// ── 域间隔离 sid（同 worker 各域独立 sid；数据面互不触碰）──
const TOOLS_SID = "03c48bb1-9ee2-4f7a-a1c3-77e2d0a4b911";
const PORTS_SID = "06f71ee4-c13b-4cad-b4f6-aa15a3d7e244";
const RUN_ID = "wf2-1797174961944-a1b2c3d4e5f6";

// ═══ 域 A1：三工具 execute 直调 ═══

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, unknown> };
type ExecuteFn = (
	id: string,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: unknown,
	ctx: ExtensionToolContext,
) => Promise<ToolResult>;

/** 可观测 fake 引擎（域 A1 只消费这六个方法；其余不进 fake 面）。 */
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
	processSlot().assembly = { engine: engine as never, rootSessionId: TOOLS_SID };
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

// ═══ 域 A3：引擎端口兑现面 ═══

/** 双 Service 单例槽重置（setter 不接受 null，测试清理用 Symbol 直写）。 */
function resetServiceSlots(): void {
	for (const key of [GLOBAL_SLOT_KEYS.service, GLOBAL_SLOT_KEYS.modelService]) {
		const slot = Reflect.get(globalThis, Symbol.for(key)) as { current: unknown } | undefined;
		if (slot) slot.current = null;
	}
}

/** 从引擎实例取 ports（构造注入面；运行时形状守卫替代盲断言）。 */
function portsOf(engine: unknown): Workflow2EnginePorts {
	const ports = (engine as { ports?: unknown }).ports;
	if (typeof ports !== "object" || ports === null) throw new Error("engine ports not accessible");
	const candidate = ports as Partial<Workflow2EnginePorts>;
	if (typeof candidate.dispatchStep !== "function" || typeof candidate.deliverSettlement !== "function") {
		throw new Error("engine ports shape mismatch");
	}
	return candidate as Workflow2EnginePorts;
}

function fakePi(overrides: Record<string, unknown> = {}): ExtensionAPI {
	return {
		on: () => {
			/* no-op */
		},
		appendEntry: () => {
			/* no-op */
		},
		registerTool: () => {
			/* no-op */
		},
		registerCommand: () => {
			/* no-op */
		},
		registerMessageRenderer: () => {
			/* no-op */
		},
		events: { emit: vi.fn(), on: () => {} },
		...overrides,
	} as unknown as ExtensionAPI;
}

function portsBindCtx(): Parameters<typeof bindRootSessionId>[1] {
	return { sessionManager: { getSessionId: () => PORTS_SID } } as never;
}

/** 最小 fake delivery-port host（受理即出站；appendEntry 可编程失败）。 */
function createPortHost(appendEntryImpl: () => void = () => {}): DeliveryPortHost & {
	sendMessage: ReturnType<typeof vi.fn>;
	appendEntry: ReturnType<typeof vi.fn>;
} {
	return {
		appendEntry: vi.fn(appendEntryImpl),
		readSessionEntries: () => [],
		isIdle: () => true,
		sendMessage: vi.fn(),
		onMessageEnd: vi.fn(() => () => {}),
		onAgentSettled: vi.fn(() => () => {}),
		onSessionBeforeCompact: vi.fn(() => () => {}),
		onSessionCompact: vi.fn(() => () => {}),
		onSessionCompactFailed: vi.fn(() => () => {}),
		logger: { warn: vi.fn(), debug: vi.fn() },
	};
}

/** dispatchStep 输入（引擎侧 7 字段步骤入参）。 */
function dispatchInput(overrides: Record<string, unknown> = {}): Parameters<Workflow2EnginePorts["dispatchStep"]>[0] {
	return {
		runId: RUN_ID,
		stepIndex: 2,
		opts: { prompt: "do it", name: "step-a", agent: "/abs/a.md", model: "p/m", thinkingLevel: "off", schema: { type: "object" }, reuse: true },
		signal: new AbortController().signal,
		...overrides,
	};
}

beforeEach(() => {
	_resetWorkflow2AssemblyForTest();
	_resetDeliveryPortForTest();
	resetServiceSlots();
	loggerSpy.warn.mockClear();
	loggerSpy.error.mockClear();
	loggerSpy.debug.mockClear();
	loggerSpy.info.mockClear();
	resolveState.fail = false;
});

afterEach(() => {
	_resetWorkflow2AssemblyForTest();
	_resetDeliveryPortForTest();
	resetServiceSlots();
	resolveState.fail = false;
});

// ═══ 域 A1 用例：三工具 execute（原 tools-execute.test.ts）═══
describe("workflow_run execute", () => {
	it("happy path：启动 run 并回吐 runId + collect 指引（details 恒带键）", async () => {
		const engine = fakeEngine();
		const execute = captureExecutes(engine).workflow_run;
		const result = await execute("c1", { name: "/abs/path/review.js", args: { a: 1 }, slug: "nightly" }, undefined, undefined, noopCtx);

		expect(engine.startRun).toHaveBeenCalledTimes(1);
		expect(engine.startRun).toHaveBeenCalledWith({
			rootSessionId: TOOLS_SID,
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
		expect(engine.listSummaries).toHaveBeenCalledWith(TOOLS_SID);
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
		expect(engine.statusView).toHaveBeenCalledWith(TOOLS_SID, RUN_ID);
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
		// 截断标记完整性（曾因字符串被 spread 进数组退化成逐字符竖排——2026-12-15 修复）
		expect(body).toContain("(truncated; failed rows prioritized)");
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
		expect(engine.abortRun).toHaveBeenCalledWith(TOOLS_SID, RUN_ID, "aborted via workflow_control");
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
			rootSessionId: TOOLS_SID,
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

// ═══ 域 A2 用例：batch.js 模板路径双候选（原 batch-template.test.ts）═══
describe("builtinBatchTemplatePath 双候选解析", () => {
	it("源码形态：npm resolve 命中 subagent-core 包内 workflows/batch.js（存在性成立）", () => {
		const resolved = builtinBatchTemplatePath();
		expect(existsSync(resolved)).toBe(true);
		expect(resolved.replaceAll("\\", "/")).toContain("packages/subagent-core/workflows/batch.js");
	});

	it("npm 候选失败 → staged 候选落空 → 双候选落空 throw，错误含 tried 列表", () => {
		resolveState.fail = true;
		let message = "";
		try {
			builtinBatchTemplatePath();
			expect.unreachable("must throw when both candidates miss");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toContain("builtin batch.js template not found");
		expect(message).toContain("tried:");
		// tried 列表含 staged 候选推导路径（bundle 平铺单文件 → dirname 即包根 → 零上跳）
		expect(message).toMatch(/workflows[/\\]batch\.js/);
		expect(message).toContain("Recovery:");
		// staged 候选推导与实现同形（零上跳）：vitest 下实现的 import.meta.url =
		// src/workflow2/batch-template.ts → dirname = src/workflow2/ → 候选 =
		// src/workflow2/workflows/batch.js；本测试文件在 __tests__/，上跳一级对齐实现目录
		const stagedCandidate = join(dirname(dirname(fileURLToPath(import.meta.url))), "workflows", "batch.js");
		expect(message).toContain(stagedCandidate);
		expect(existsSync(stagedCandidate)).toBe(false);
	});
});

// S1 防回归（electron-build/extension-api 审查 C1）：staged 候选必须解析到包目录内
// workflows/batch.js。bundle 单文件平铺 → dirname 即包根 → 零上跳；源码形态不落此候选
// （走 npm resolve），故以「实现源码公式 + 仓内 staged 真树布局」双锚锁定。
it("staged 候选公式 = 包目录内 workflows/batch.js（零上跳，防两级上跳回归）", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../batch-template.ts", import.meta.url), "utf8");
	expect(src).toContain('"workflows", "batch.js"');
	// 两级上跳形态（曾致打包态 subagent_batch 恒炸）不得回归
	expect(src).not.toMatch(/join\(dirname\([^)]*\),\s*"\.\.",\s*"\.\."/);
	// 仓内 staged 真树锚（bundle-extensions 产物在盘时）：包目录内布局成立
	const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // → <pkg>
	const repoRoot = join(pkgRoot, "..", "..", "..");
	const stagedPkg = join(repoRoot, "apps", "electron", "resources", "extensions", "@zhushanwen", "pi-subagent-workflow");
	if (existsSync(join(stagedPkg, "index.js"))) {
		expect(existsSync(join(stagedPkg, "workflows", "batch.js"))).toBe(true);
	}
});

// ═══ 域 A3 用例：引擎端口兑现面（原 engine-assembly-ports.test.ts）═══
describe("dispatchStep — SubagentService 委托与结果映射", () => {
	it("Service 缺席 → fail-closed service_unavailable（零派发，恢复指引在 message）", async () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput());
		expect(result.ok).toBe(false);
		expect(result.error?.code).toBe("service_unavailable");
		expect(result.error?.message).toContain("Recovery:");
		expect(result.durationMs).toBe(0);
	});

	it("成功回执全字段映射：沙箱 7 字段 → AgentCallOpts + 信封原料", async () => {
		const executeWorkflowAgent = vi.fn(async () => ({
			content: "raw answer",
			parsedOutput: { verdict: "ok" },
			sessionId: "sub-session-1",
			sessionFile: "/tmp/sub-session-1.jsonl",
			toolCalls: [{ name: "bash" }, { name: "read" }],
			usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: 0.01 },
			durationMs: 4200,
		}));
		setSubagentService({ executeWorkflowAgent } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput());

		// 调用形态：mapped opts / runId / signal / stepIndex 逐参透传
		expect(executeWorkflowAgent).toHaveBeenCalledTimes(1);
		const [opts, runId, signal, , , stepIndex] = executeWorkflowAgent.mock.calls[0] as unknown[];
		expect(opts).toEqual({ prompt: "do it", description: "step-a", agent: "/abs/a.md", model: "p/m", thinkingLevel: "off", schema: { type: "object" } });
		expect(runId).toBe(RUN_ID);
		expect(stepIndex).toBe(2);
		expect((signal as AbortSignal).aborted).toBe(false);

		expect(result.ok).toBe(true);
		expect(result.value).toEqual({ verdict: "ok" });
		expect(result.rawText).toBe("raw answer");
		expect(result.sessionId).toBe("sub-session-1");
		expect(result.sessionFile).toBe("/tmp/sub-session-1.jsonl");
		expect(result.toolCallCount).toBe(2);
		expect(result.usage).toEqual({ input: 10, output: 5, totalTokens: 15, cacheRead: 3, cacheWrite: 2, cost: 0.01 });
		expect(result.durationMs).toBe(4200);
	});

	it("失败回执映射：error 通道（failureKind 缺省 step_failed）+ parsedOutput 缺席回落 content", async () => {
		const executeWorkflowAgent = vi.fn(async () => ({
			content: "partial text",
			error: "engine blew up",
			durationMs: undefined,
		}));
		setSubagentService({ executeWorkflowAgent } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput({ opts: { prompt: "x", name: "step-b" } as never }));
		expect(result.ok).toBe(false);
		expect(result.error).toEqual({ code: "step_failed", message: "engine blew up" });
		expect(result.value).toBe("partial text");
		expect(result.rawText).toBe("partial text");
		expect(result.durationMs).toBe(0);
		expect(result.usage).toBeUndefined();
		expect(result.toolCallCount).toBeUndefined();
	});

	it("failureKind 在场 → 透传为错误 code（送达错误码前缀分诊契约）", async () => {
		const executeWorkflowAgent = vi.fn(async () => ({
			content: "",
			error: "exit 1",
			failureKind: "unknown",
			durationMs: 10,
		}));
		setSubagentService({ executeWorkflowAgent } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const result = await ports.dispatchStep(dispatchInput());
		expect(result.error?.code).toBe("unknown");
	});
});

describe("findRunningMembers — 断点成员收敛事实查询", () => {
	it("Service 缺席 → 空集放行（装配失败形态，resume 后续链收口）", async () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(ports.findRunningMembers).toBeDefined();
		await expect(ports.findRunningMembers!({ runId: RUN_ID, members: ["a", "b"] })).resolves.toEqual([]);
	});

	it("Service 在场 → 逐参转发", async () => {
		const findRunningWorkflowMembers = vi.fn(async () => ["a"]);
		setSubagentService({ findRunningWorkflowMembers } as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		await expect(ports.findRunningMembers!({ runId: RUN_ID, members: ["a", "b"] })).resolves.toEqual(["a"]);
		expect(findRunningWorkflowMembers).toHaveBeenCalledWith(RUN_ID, ["a", "b"]);
	});
});

describe("assertModelAvailable — 模型目录校验", () => {
	it("model 缺席 → no-op（缺省继承主模型）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(() => ports.assertModelAvailable(undefined)).not.toThrow();
	});

	it("modelService 缺席 → 跳过目录检查（派发期身份解析仍权威）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(() => ports.assertModelAvailable("p/m")).not.toThrow();
	});

	it("命中放行 / 未命中抛分类化错误", () => {
		setModelConfigService({
			getModelRegistry: () => ({ getAvailable: () => [{ provider: "p1", id: "m1" }] }),
		} as never);
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(() => ports.assertModelAvailable("p1/m1")).not.toThrow();
		expect(() => ports.assertModelAvailable("p1/nope")).toThrow(/m1/);
	});
});

describe("registerPending / unregisterPending — pending 通知协议通道", () => {
	it("register：events.emit + type workflow + reviveEpoch 标记条件展开", () => {
		const pi = fakePi();
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		const ports = portsOf(engine);
		ports.registerPending!({ id: RUN_ID, name: "demo", reviveEpoch: true });
		ports.registerPending!({ id: "wf2-1797174960000-b2c3d4e5f6a1", name: "other" });
		const emit = (pi.events as { emit: ReturnType<typeof vi.fn> }).emit;
		expect(emit).toHaveBeenNthCalledWith(1, PENDING_REGISTER_ENTRY_TYPE, {
			id: RUN_ID,
			type: "workflow",
			name: "demo",
			[PENDING_REVIVE_EPOCH_KEY]: true,
		});
		expect(emit).toHaveBeenNthCalledWith(2, PENDING_REGISTER_ENTRY_TYPE, {
			id: "wf2-1797174960000-b2c3d4e5f6a1",
			type: "workflow",
			name: "other",
		});
	});

	it("unregister：只发事件（落盘归 pending-notifications 监听器，单写者）", () => {
		const pi = fakePi();
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		portsOf(engine).unregisterPending!(RUN_ID, "workflow:cancelled");
		const emit = (pi.events as { emit: ReturnType<typeof vi.fn> }).emit;
		expect(emit).toHaveBeenCalledWith(PENDING_UNREGISTER_ENTRY_TYPE, { id: RUN_ID, reason: "workflow:cancelled" });
	});

	it("pi 句柄事件通道抛错 → best-effort 留痕不冒泡（stale ctx 防御）", () => {
		const pi = fakePi({ events: { emit: () => { throw new Error("channel closed"); }, on: () => {} } });
		const engine = assembleWorkflow2(pi);
		bindWorkflow2Factory(pi, engine);
		const ports = portsOf(engine);
		expect(() => ports.registerPending!({ id: RUN_ID, name: "demo" })).not.toThrow();
		expect(() => ports.unregisterPending!(RUN_ID, "workflow:cancelled")).not.toThrow();
	});

	it("pi 句柄缺席（未 bind）→ 同样 no-op 不抛", () => {
		const engine = assembleWorkflow2(fakePi());
		const ports = portsOf(engine);
		expect(() => ports.registerPending!({ id: RUN_ID, name: "demo" })).not.toThrow();
	});
});

describe("deliverSettlement — delivery-port 三态 × 重提阶梯", () => {
	/** 契约合法的 producer details（extension-protocol workflow-result producer schema）。 */
	function contractDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			runId: RUN_ID,
			name: "demo",
			status: "done",
			reason: "completed",
			traceLength: 3,
			notifyId: `wf-done:${RUN_ID}`,
			outcome: "done",
			...overrides,
		};
	}

	function deliver(ports: Workflow2EnginePorts, overrides: Record<string, unknown> = {}): boolean {
		return ports.deliverSettlement({
			runId: RUN_ID,
			workflowName: "demo",
			outcome: "done",
			content: "settled",
			details: contractDetails(),
			...overrides,
		});
	}

	it("端口缺席 → false（对账边沿按同幂等键补投）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(false);
	});

	it("受理（accepted）→ true；同幂等键重发（swallowed 判重吞掉）→ true", () => {
		bindDeliveryPort(createPortHost());
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(true);
		expect(deliver(ports)).toBe(true);
	});

	it("swallowed 语义锚定 notifyId：同 id 不同 runId 仍判重（缺省键取 details.notifyId）", () => {
		bindDeliveryPort(createPortHost());
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports, { runId: "wf2-1797174960000-a1b2c3d4e5f6" })).toBe(true);
		// 另一 runId 携同一 notifyId → 幂等键相同 → swallowed（证明信封 id 源自 details.notifyId）
		expect(deliver(ports, { runId: "wf2-1797174961000-b2c3d4e5f6a1" })).toBe(true);
	});

	it("rejected ×2（persist-failed 双落）→ false，恢复移交对账边沿", () => {
		bindDeliveryPort(createPortHost(() => { throw new Error("append failed"); }));
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(false);
	});

	it("rejected → 立即单次重提成功 → true（处置阶梯①）", () => {
		let calls = 0;
		bindDeliveryPort(createPortHost(() => {
			calls += 1;
			if (calls === 1) throw new Error("transient append failure");
		}));
		const ports = portsOf(assembleWorkflow2(fakePi()));
		expect(deliver(ports)).toBe(true);
	});

	it("details.notifyId 缺席 → 幂等键回落 wf-done:<runId>（默认分支；契约随后拒收非法 producer details）", () => {
		bindDeliveryPort(createPortHost());
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const base = { runId: RUN_ID, workflowName: "demo", outcome: "done" as const, content: "settled" };
		// 默认键臂在 envelope 构造前执行；producer 契约（notifyId 必填）在 port.deliver
		// 入口拒收 → 不落盘不投递（机器契约拒收即终态，无部分投递）
		expect(() => ports.deliverSettlement({ ...base, details: {} })).toThrow(/workflow-result/);
	});
});

describe("log 端口 — 引擎诊断日志桥接", () => {
	it("三级别桥接 extension-logger：error/warn 直透，其余级别归 debug（消息带域前缀）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		ports.log!("error", "journal write failed", { runId: RUN_ID });
		ports.log!("warn", "status scan skipped", { runId: RUN_ID });
		ports.log!("info", "worker stopped");
		expect(loggerSpy.error).toHaveBeenCalledWith("[workflow2] journal write failed", { runId: RUN_ID });
		expect(loggerSpy.warn).toHaveBeenCalledWith("[workflow2] status scan skipped", { runId: RUN_ID });
		expect(loggerSpy.debug).toHaveBeenCalledWith("[workflow2] worker stopped", undefined);
	});
});

describe("onJournalEvent — E30 提交事件扇出", () => {
	it("订阅者扇出 + 坏订阅者隔离（不吞其余订阅方）", () => {
		const ports = portsOf(assembleWorkflow2(fakePi()));
		const seen: string[] = [];
		const unsubscribe = subscribeWorkflow2JournalEvents((input) => {
			seen.push(input.runId);
		});
		subscribeWorkflow2JournalEvents(() => {
			throw new Error("bad subscriber");
		});
		const input = {
			rootSessionId: PORTS_SID,
			runId: RUN_ID,
			journalPath: "/tmp/journal.jsonl",
			event: { seq: 1 } as never,
			view: {} as never,
		};
		expect(() => ports.onJournalEvent!(input)).not.toThrow();
		expect(seen).toEqual([RUN_ID]);

		unsubscribe();
		ports.onJournalEvent!(input);
		expect(seen).toEqual([RUN_ID]);
	});
});

describe("装配槽访问面", () => {
	it("跨世代槽形状补齐：journalSubscribers 非 Set 时修复为 Set（同槽实例原地修复）", () => {
		const slot = processSlot();
		(slot as { journalSubscribers: unknown }).journalSubscribers = "corrupted-generations";
		const repaired = processSlot();
		expect(repaired).toBe(slot);
		expect(repaired.journalSubscribers).toBeInstanceOf(Set);
	});

	it("bindRootSessionId 在槽未装配时 no-op；rootSessionId 空串同样 fail-fast", () => {
		expect(() => bindRootSessionId(portsBindCtx())).not.toThrow();
		const engine = assembleWorkflow2(fakePi());
		bindWorkflow2Factory(fakePi(), engine);
		// bind 用另一个 pi 也不影响：绑定走槽内 assembly
		bindRootSessionId(portsBindCtx());
		expect(requireRootSessionId()).toBe(PORTS_SID);
		// 空串形态：bindWorkflow2Factory 清空后 requireRootSessionId 抛
		bindWorkflow2Factory(fakePi(), engine);
		expect(() => requireRootSessionId()).toThrow(/root session id not bound/);
	});
});
