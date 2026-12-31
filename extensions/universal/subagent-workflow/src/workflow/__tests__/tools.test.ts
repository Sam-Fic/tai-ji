// tools.test.ts —— workflow next 域工具面（B5/G5-2）。
//
// 三视角：
//   ①使用者（模型视角）——workflow_run / workflow_control 同输入同输出形态：成功输出
//     = WorkflowRunView JSON（parse 后含 runId/status/steps/ops 派生面），失败输出 =
//     {code,message,detail?} JSON（经 pi isError 通道，code 为 §7 闭集码原样透传）；
//   ②构建者——deps 注入 fake WorkflowService（零真装配零真 IO，readFileSync mock），
//     断言转发参数形状（mainSessionId/scriptSource/args/initialModel）与动词分派；
//   ③观察者——runId 预校验（wf-<uuid> 白名单，旧 wf2- 形态拒绝）、工具名下划线纪律、
//     工具名与输出形态纪律。

import { homedir } from "node:os";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { WorkflowOpError } from "@zhushanwen/subagent-core/workflow";
import type { ModelSelection, WorkflowService } from "@zhushanwen/subagent-core/workflow";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkflowModelParams } from "../model-params.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, readFileSync: vi.fn() };
});

import { readFileSync } from "node:fs";

import {
	registerWorkflowNextTools,
	runTotalTokens,
	settledStepCount,
	type WorkflowNextDomainDeps,
	type WorkflowRunView,
} from "../tools.ts";

// ── fixture ──────────────────────────────────────────────────────────────────

const RUN_ID = "wf-1b8d9c62-3f4e-4a5b-8c9d-0e1f2a3b4c5d";

function makeView(over: Partial<WorkflowRunView> = {}): WorkflowRunView {
	return {
		runId: RUN_ID,
		mainSessionId: "root-sess",
		workflowName: "review-loop",
		spec: { args: {}, workspace: "/tmp/ws" },
		artifactsDir: "/tmp/ws/artifacts",
		runLogPath: "/tmp/ws/workflow/runs/run.jsonl",
		status: "running",
		owner: { pid: 1, pidStartTimeSec: 100 },
		ownerAlive: true,
		steps: [],
		seq: 1,
		createdAt: 1000,
		lastEventTs: 1000,
		elapsed: 0,
		terminal: false,
		resumable: { resumable: false, code: "run_already_running", reason: "owner_alive" },
		ops: {
			stop: { allowed: true },
			discard: { allowed: true },
			resume: { allowed: false, code: "run_already_running", reason: "owner_alive" },
			setModel: { allowed: true },
		},
		usageTotal: { input: 5, output: 7 },
		...over,
	};
}

type ServiceFake = { [K in keyof WorkflowService]: ReturnType<typeof vi.fn> };

function makeService(over: Partial<ServiceFake> = {}): WorkflowService {
	const base: ServiceFake = {
		start: vi.fn(async () => makeView()),
		status: vi.fn(async () => makeView()),
		list: vi.fn(async () => [makeView()]),
		stop: vi.fn(async () => makeView({ status: "interrupted", interruptedReason: "user_stop" })),
		discard: vi.fn(async () => makeView({ status: "cancelled", terminal: true })),
		resume: vi.fn(async () => makeView()),
		setModel: vi.fn(async () => makeView()),
		interruptRunningRuns: vi.fn(async () => []),
		redeliverSettlement: vi.fn(async () => true),
	};
	return Object.assign(base, over) as unknown as WorkflowService;
}

interface RegisteredTool { // oe-exempt:20261222:test:测试夹具接口（单文件局部 mock 形状契约）
	name: string;
	description: string;
	execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }>;
}

function fakePi() {
	const tools = new Map<string, RegisteredTool>();
	const api = {
		registerTool: vi.fn((spec: RegisteredTool) => {
			tools.set(spec.name, spec);
		}),
		registerCommand: vi.fn(),
		on: vi.fn(),
	};
	return { api: api as unknown as ExtensionAPI, tools };
}

/** WorkflowModelParams fixture（G5-1 model-params 出口形状：model + tierTrail）。 */
function resolved(model: ModelSelection | undefined, tierTrail?: string): WorkflowModelParams {
	return { model, tierTrail };
}

function makeDeps(service: WorkflowService, resolveModel?: (p: { model?: string; thinkingLevel?: string }) => WorkflowModelParams): WorkflowNextDomainDeps {
	return {
		getService: () => service,
		getMainSessionId: () => "root-sess",
		resolveModel: resolveModel ?? (() => resolved(undefined)),
	};
}

/** WorkflowOpError → execute throw 的 JSON 解析（错误输出形态断言辅助）。 */
async function executeErrorJson(tool: RegisteredTool, params: unknown): Promise<{ code: string; message: string; detail?: Record<string, unknown> }> {
	let thrown: unknown;
	try {
		await tool.execute("t1", params);
	} catch (err) {
		thrown = err;
	}
	expect(thrown).toBeInstanceOf(Error);
	const message = (thrown as Error).message;
	return JSON.parse(message) as { code: string; message: string; detail?: Record<string, unknown> };
}

async function executeText(tool: RegisteredTool, params: unknown): Promise<{ text: unknown; details: Record<string, unknown> | undefined }> {
	const result = await tool.execute("t1", params);
	return { text: JSON.parse(result.content[0]!.text) as unknown, details: result.details };
}

beforeEach(() => {
	vi.mocked(readFileSync).mockReset();
});

// ── 注册面 + 命名纪律 ────────────────────────────────────────────────────────

describe("registerWorkflowNextTools 注册面", () => {
	it("注册 workflow_run + workflow_control 两工具；description 引用下划线工具名", () => {
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(makeService()));
		expect(tools.has("workflow_run")).toBe(true);
		expect(tools.has("workflow_control")).toBe(true);
		const run = tools.get("workflow_run")!;
		const control = tools.get("workflow_control")!;
		expect(run.description).toContain("workflow_control");
		expect(control.description).toContain("setModel");
		for (const spec of [run, control]) {
			expect(spec.description).not.toMatch(/workflow-run|workflow-control/);
		}
	});

	it("workflow_control 带非空 promptSnippet（deferred 工具激活后索引条目）", () => {
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(makeService()));
		const control = tools.get("workflow_control") as RegisteredTool & { promptSnippet?: string };
		expect(control.promptSnippet).toMatch(/\S/);
	});
});

// ── workflow_run：同输入同输出形态 + 转发形状 ────────────────────────────────

describe("workflow_run execute", () => {
	it("成功：readFile 传 scriptSource，输出 = WorkflowRunView JSON（runId/status/steps/ops 在场）", async () => {
		vi.mocked(readFileSync).mockReturnValue("/* @pi-meta */\nexport default () => {};");
		const service = makeService({
			start: vi.fn(async () => makeView()),
		});
		const resolve = vi.fn(() => resolved({ provider: "anthropic", modelId: "claude-sonnet-4-5" }));
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service, resolve));
		const { text, details } = await executeText(tools.get("workflow_run")!, {
			name: "/tmp/wf/review-loop.js",
			args: { pr: 42 },
			model: "anthropic/claude-sonnet-4-5",
			thinkingLevel: "high",
		});
		expect(text).toMatchObject({
			runId: RUN_ID,
			workflowName: "review-loop",
			status: "running",
			steps: [],
			ops: expect.objectContaining({ stop: expect.objectContaining({ allowed: true }) }),
		});
		expect(details).toMatchObject({ action: "run", runId: RUN_ID, workflowName: "review-loop", status: "running" });
		expect(service.start).toHaveBeenCalledWith({
			mainSessionId: "root-sess",
			scriptSource: "/* @pi-meta */\nexport default () => {};",
			args: { pr: 42 },
			initialModel: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
		});
	});

	it("~/ 展开：name 以 ~ 开头 → readFileSync 收到 homedir 展开路径", async () => {
		vi.mocked(readFileSync).mockReturnValue("x");
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(makeService()));
		await executeText(tools.get("workflow_run")!, { name: "~/wf/x.js" });
		expect(vi.mocked(readFileSync)).toHaveBeenCalledWith(`${homedir()}/wf/x.js`, "utf8");
	});

	it("args 缺省传 {}；resolveModel 返回 model=undefined 时不带 initialModel", async () => {
		vi.mocked(readFileSync).mockReturnValue("x");
		const service = makeService();
		const resolve = vi.fn(() => resolved(undefined));
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service, resolve));
		await executeText(tools.get("workflow_run")!, { name: "/tmp/x.js" });
		expect(service.start).toHaveBeenCalledWith({ mainSessionId: "root-sess", scriptSource: "x", args: {} });
		expect(resolve).toHaveBeenCalledWith({});
	});

	it("脚本不可读 → 错误 JSON code=invalid_script（零写入：service.start 未调）", async () => {
		vi.mocked(readFileSync).mockImplementation(() => {
			throw new Error("ENOENT");
		});
		const service = makeService();
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service));
		const payload = await executeErrorJson(tools.get("workflow_run")!, { name: "/tmp/missing.js" });
		expect(payload).toMatchObject({ code: "invalid_script" });
		expect(payload.message).toContain("/tmp/missing.js");
		expect(service.start).not.toHaveBeenCalled();
	});

	it("档位命中后的下游失败：错误输出首行前置 tierTrail（C-P1 溯源行）", async () => {
		vi.mocked(readFileSync).mockReturnValue("x");
		const service = makeService({
			start: vi.fn(async () => {
				throw new WorkflowOpError("model_unavailable", "Model not in catalog", { reason: "model_unavailable" });
			}),
		});
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service, () => resolved({ provider: "p", modelId: "m" }, 'tier "fast" → "p/m"')));
		const tool = tools.get("workflow_run")!;
		let thrown: Error | undefined;
		try {
			await tool.execute("t1", { name: "/tmp/x.js", model: "fast" });
		} catch (err) {
			thrown = err as Error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const lines = thrown!.message.split("\n");
		expect(lines[0]).toBe('tier "fast" → "p/m"');
		expect(JSON.parse(lines[1]!)).toMatchObject({ code: "model_unavailable" });
	});
});

// ── workflow_control：动词分派 + runId 预校验 + 错误码透传 ──────────────────

describe("workflow_control execute", () => {
	it("list：service.list → {runs:[view]} JSON", async () => {
		const service = makeService();
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service));
		const { text, details } = await executeText(tools.get("workflow_control")!, { action: "list" });
		expect(Array.isArray((text as { runs: unknown[] }).runs)).toBe(true);
		expect(details).toMatchObject({ action: "list", count: 1 });
		expect(service.list).toHaveBeenCalledWith("root-sess");
	});

	it("status / stop / discard / resume / setModel：各转发对应方法并输出 view JSON", async () => {
		const service = makeService();
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service, () => resolved({ provider: "p", modelId: "m", thinkingLevel: "high" })));
		const control = tools.get("workflow_control")!;
		await executeText(control, { action: "status", runId: RUN_ID });
		expect(service.status).toHaveBeenCalledWith("root-sess", RUN_ID);
		await executeText(control, { action: "stop", runId: RUN_ID });
		expect(service.stop).toHaveBeenCalledWith("root-sess", RUN_ID);
		await executeText(control, { action: "discard", runId: RUN_ID });
		expect(service.discard).toHaveBeenCalledWith("root-sess", RUN_ID);
		await executeText(control, { action: "resume", runId: RUN_ID });
		expect(service.resume).toHaveBeenCalledWith("root-sess", RUN_ID);
		const { text } = await executeText(control, { action: "setModel", runId: RUN_ID, model: "p/m", thinkingLevel: "high" });
		expect(service.setModel).toHaveBeenCalledWith("root-sess", RUN_ID, { provider: "p", modelId: "m", thinkingLevel: "high" });
		expect(text).toMatchObject({ runId: RUN_ID });
	});

	it("runId 预校验：旧 wf2- 形态 / 缺失 → invalid_params，service 方法零调用", async () => {
		const service = makeService();
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service));
		const control = tools.get("workflow_control")!;
		const old = await executeErrorJson(control, { action: "stop", runId: "wf2-1700000000000-abc" });
		expect(old.code).toBe("invalid_params");
		const missing = await executeErrorJson(control, { action: "resume" });
		expect(missing.code).toBe("invalid_params");
		expect(service.stop).not.toHaveBeenCalled();
		expect(service.resume).not.toHaveBeenCalled();
	});

	it("错误码透传：WorkflowOpError(code,message,detail) → 输出 JSON 同形", async () => {
		const service = makeService({
			stop: vi.fn(async () => {
				throw new WorkflowOpError("run_already_running", "Run is running in another process", { reason: "owner_alive" });
			}),
		});
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service));
		const payload = await executeErrorJson(tools.get("workflow_control")!, { action: "stop", runId: RUN_ID });
		expect(payload).toEqual({
			code: "run_already_running",
			message: "Run is running in another process",
			detail: { reason: "owner_alive" },
		});
	});

	it("setModel 档位命中后的下游失败：错误输出首行前置 tierTrail（C-P1 溯源行）", async () => {
		const service = makeService({
			setModel: vi.fn(async () => {
				throw new WorkflowOpError("model_unavailable", "Model not in catalog", { reason: "model_unavailable" });
			}),
		});
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service, () => resolved({ provider: "p", modelId: "m" }, 'tier "fast" → "p/m"')));
		const tool = tools.get("workflow_control")!;
		let thrown: Error | undefined;
		try {
			await tool.execute("t1", { action: "setModel", runId: RUN_ID, model: "fast" });
		} catch (err) {
			thrown = err as Error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const lines = thrown!.message.split("\n");
		expect(lines[0]).toBe('tier "fast" → "p/m"');
		expect(JSON.parse(lines[1]!)).toMatchObject({ code: "model_unavailable" });
	});

	it("setModel 缺 model / resolveModel 未解析 → invalid_params，service.setModel 零调用", async () => {
		const service = makeService();
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service));
		const control = tools.get("workflow_control")!;
		const noModel = await executeErrorJson(control, { action: "setModel", runId: RUN_ID });
		expect(noModel.code).toBe("invalid_params");
		const unresolved = await executeErrorJson(control, { action: "setModel", runId: RUN_ID, model: "p/m" });
		expect(unresolved.code).toBe("invalid_params");
		expect(service.setModel).not.toHaveBeenCalled();
	});

	it("non-setModel 动作携带 model / thinkingLevel → invalid_params，service 零调用", async () => {
		const service = makeService();
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service));
		const control = tools.get("workflow_control")!;
		for (const action of ["status", "stop", "discard", "resume"]) {
			const withModel = await executeErrorJson(control, { action, runId: RUN_ID, model: "p/m" });
			expect(withModel.code).toBe("invalid_params");
			const withLevel = await executeErrorJson(control, { action, runId: RUN_ID, thinkingLevel: "high" });
			expect(withLevel.code).toBe("invalid_params");
		}
		expect(service.status).not.toHaveBeenCalled();
		expect(service.stop).not.toHaveBeenCalled();
		expect(service.discard).not.toHaveBeenCalled();
		expect(service.resume).not.toHaveBeenCalled();
	});

	it("signal 已中止 → throw（pi isError 通道），service 零调用", async () => {
		const service = makeService();
		const { api, tools } = fakePi();
		registerWorkflowNextTools(api, makeDeps(service));
		const controller = new AbortController();
		controller.abort();
		const control = tools.get("workflow_control")!;
		await expect(control.execute("t1", { action: "list" }, controller.signal)).rejects.toThrow(/aborted/i);
		expect(service.list).not.toHaveBeenCalled();
	});
});

// ── view 级小派生 + 开关判定 ─────────────────────────────────────────────────

describe("runTotalTokens / settledStepCount", () => {
	it("tokens = input+output+cacheRead+cacheWrite；settled 只计 done/failed（interrupted/cancelled/running 不算）", () => {
		const view = makeView({
			usageTotal: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
			steps: [
				{ stepIndex: 0, kind: "agent", attempt: 1, name: "a", inputHash: "h", status: "done", startedAt: 1, model: { provider: "p", modelId: "m" } },
				{ stepIndex: 1, kind: "agent", attempt: 1, name: "b", inputHash: "h", status: "running", startedAt: 2, model: { provider: "p", modelId: "m" } },
				{ stepIndex: 2, kind: "agent", attempt: 1, name: "c", inputHash: "h", status: "interrupted", startedAt: 3, model: { provider: "p", modelId: "m" } },
				{ stepIndex: 3, kind: "agent", attempt: 1, name: "d", inputHash: "h", status: "cancelled", startedAt: 4, model: { provider: "p", modelId: "m" } },
				{ stepIndex: 4, kind: "agent", attempt: 1, name: "e", inputHash: "h", status: "failed", startedAt: 5, model: { provider: "p", modelId: "m" } },
			],
		});
		expect(runTotalTokens(view)).toBe(10);
		expect(settledStepCount(view)).toEqual({ settled: 2, total: 5 });
	});
});

