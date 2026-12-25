// commands.test.ts —— workflow next 域命令面（B5/G5-2）。
//
// 三视角：
//   ①使用者（GUI/TUI 视角）——/workflows 动词转发与回执文案；/subagent-model 两分支
//     行为（冻结裁决①：flag=next 下命令继续注册——subagentId 分支直调既有单实现
//     runSubagentModelRpc，runId 分支给引导文案指向 workflow_control setModel）；
//   ②构建者——deps 注入 fake WorkflowService，断言动词 → service 方法转发表；
//   ③观察者——runId 预校验（wf-<uuid>）拒绝路径零 service 调用；命令错误走 notify
//     人读文本（WorkflowOpError.message）。

import { beforeEach, describe, expect, it, vi } from "vitest";

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { WorkflowOpError, encodeWorkflowModelArg, workflowActionReplyPath } from "@zhushanwen/subagent-core/workflow";
import type { WorkflowService } from "@zhushanwen/subagent-core/workflow";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

vi.mock("../../interface/command/subagent-model.ts", () => ({
	runSubagentModelRpc: vi.fn(async () => {}),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		mkdirSync: vi.fn(),
		writeFileSync: vi.fn(),
		renameSync: vi.fn(),
		rmSync: vi.fn(),
	};
});

import { runSubagentModelRpc } from "../../interface/command/subagent-model.ts";
import { registerWorkflowNextCommands } from "../commands.ts";
import type { WorkflowNextDomainDeps, WorkflowRunView } from "../tools.ts";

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
		owner: { pid: 1 },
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
			resume: { allowed: false },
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

interface RegisteredCommand { // oe-exempt:20261222:test:测试夹具接口（单文件局部 mock 形状契约）
	description: string;
	getArgumentCompletions?: (prefix: string) => unknown;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

function fakePi() {
	const commands = new Map<string, RegisteredCommand>();
	const api = {
		registerCommand: vi.fn((name: string, opts: RegisteredCommand) => {
			commands.set(name, opts);
		}),
		registerTool: vi.fn(),
		on: vi.fn(),
	};
	return { api: api as unknown as ExtensionAPI, commands };
}

function fakeCtx(mode: "rpc" | "tui" = "rpc"): ExtensionCommandContext {
	return {
		mode,
		ui: { notify: vi.fn() },
		sessionManager: { getSessionId: () => "root-sess" },
	} as unknown as ExtensionCommandContext;
}

function notifyTexts(ctx: ExtensionCommandContext): string[] {
	return (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
}

function makeDeps(service: WorkflowService): WorkflowNextDomainDeps {
	return {
		getService: () => service,
		getMainSessionId: () => "root-sess",
		resolveModel: ({ model }) => ({ model: model === undefined ? undefined : { provider: "p", modelId: model }, tierTrail: undefined }),
	};
}

beforeEach(() => {
	vi.mocked(runSubagentModelRpc).mockClear();
	vi.mocked(mkdirSync).mockReset();
	vi.mocked(writeFileSync).mockReset();
	vi.mocked(renameSync).mockReset();
	vi.mocked(rmSync).mockReset();
});

// ── 注册面（冻结裁决①：/subagent-model 在 flag=next 下继续存在）──────────────

describe("registerWorkflowNextCommands 注册面", () => {
	it("注册 /workflows + /subagent-model 两命令", () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		expect(commands.has("workflows")).toBe(true);
		expect(commands.has("subagent-model")).toBe(true);
	});
});

// ── /workflows ───────────────────────────────────────────────────────────────

describe("/workflows handler", () => {
	it("空参 + 零 run → 指引文案（点名 workflow_run）", async () => {
		const service = makeService({ list: vi.fn(async () => []) });
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler("", ctx);
		expect(notifyTexts(ctx)[0]).toContain("No workflow runs");
		expect(notifyTexts(ctx)[0]).toContain("workflow_run");
		expect(service.list).toHaveBeenCalledWith("root-sess");
	});

	it("list：逐行 [status] name（含 runId），回执点名动词用法", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler("list", ctx);
		const text = notifyTexts(ctx)[0];
		expect(text).toContain(RUN_ID);
		expect(text).toContain("[running]");
		expect(text).toContain("review-loop");
		expect(text).toContain("/workflows stop");
	});

	it("stop / discard / resume：转发对应方法并回执最新 status", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		const workflows = commands.get("workflows")!;
		await workflows.handler(`stop ${RUN_ID}`, ctx);
		expect(service.stop).toHaveBeenCalledWith("root-sess", RUN_ID);
		await workflows.handler(`discard ${RUN_ID}`, ctx);
		expect(service.discard).toHaveBeenCalledWith("root-sess", RUN_ID);
		await workflows.handler(`resume ${RUN_ID}`, ctx);
		expect(service.resume).toHaveBeenCalledWith("root-sess", RUN_ID);
		expect(notifyTexts(ctx).some((t) => t.includes("stopped"))).toBe(true);
		expect(notifyTexts(ctx).some((t) => t.includes("discarded"))).toBe(true);
		expect(notifyTexts(ctx).some((t) => t.includes("resumed"))).toBe(true);
	});

	it("model <runId> <model>：resolveModel 解析后转发 setModel", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`model ${RUN_ID} provider-x/model-y`, ctx);
		expect(service.setModel).toHaveBeenCalledWith("root-sess", RUN_ID, { provider: "p", modelId: "provider-x/model-y" });
		expect(notifyTexts(ctx)[0]).toContain("p/provider-x/model-y");
	});

	it("model 缺目标模型 → usage 提示，service.setModel 零调用", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`model ${RUN_ID}`, ctx);
		expect(notifyTexts(ctx)[0]).toContain("Usage:");
		expect(service.setModel).not.toHaveBeenCalled();
	});

	it("runId 非 wf- 形态 → usage 警告，service 零调用", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler("stop wf2-1700000000000-abc", ctx);
		expect(notifyTexts(ctx)[0]).toContain("wf-<uuid>");
		expect(service.stop).not.toHaveBeenCalled();
	});

	it("service 抛 WorkflowOpError → notify 人读 message（错误码词表不进命令文案）", async () => {
		const service = makeService({
			stop: vi.fn(async () => {
				throw new WorkflowOpError("already_terminal", "Run is terminal (cancelled); event run.interrupted is not allowed");
			}),
		});
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`stop ${RUN_ID}`, ctx);
		expect(notifyTexts(ctx)[0]).toContain("Run is terminal (cancelled)");
	});

	it("未知动词 → usage 提示", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`pause ${RUN_ID}`, ctx);
		expect(notifyTexts(ctx)[0]).toContain("Unknown subcommand");
	});

	it("旧动词 abort → 迁移提示指向 stop，service 零调用", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`abort ${RUN_ID}`, ctx);
		expect(notifyTexts(ctx)[0]).toContain('"abort" was renamed to "stop"');
		expect(notifyTexts(ctx)[0]).toContain("/workflows stop");
		expect(service.stop).not.toHaveBeenCalled();
	});

	it("resume / stop / discard 带多余参数（旧 resume <model> 用法）→ invalid_params 早失败并指向 /workflows model", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		const workflows = commands.get("workflows")!;
		await workflows.handler(`resume ${RUN_ID} provider-x/model-y`, ctx);
		await workflows.handler(`stop ${RUN_ID} extra`, ctx);
		await workflows.handler(`discard ${RUN_ID} extra`, ctx);
		for (const text of notifyTexts(ctx)) {
			expect(text).toContain("takes only <runId>");
			expect(text).toContain("/workflows model <runId>");
		}
		expect(service.resume).not.toHaveBeenCalled();
		expect(service.stop).not.toHaveBeenCalled();
		expect(service.discard).not.toHaveBeenCalled();
	});

	it("model 内联形态带多余参数 → invalid_params 早失败，resolveModel / setModel 零调用", async () => {
		const service = makeService();
		const deps = makeDeps(service);
		const resolveModel = vi.fn(deps.resolveModel);
		deps.resolveModel = resolveModel;
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, deps);
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`model ${RUN_ID} provider-x/model-y extra`, ctx);
		expect(notifyTexts(ctx)[0]).toContain('"model" takes <runId> <provider/modelId|tierId> only');
		expect(resolveModel).not.toHaveBeenCalled();
		expect(service.setModel).not.toHaveBeenCalled();
	});

	it("命令描述与补全提示写明档位 id（provider/modelId|tierId），resume 不承诺 model 位", () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const workflows = commands.get("workflows")!;
		expect(workflows.description).toContain("model <runId> <provider/modelId|tierId>");
		expect(workflows.description).toContain("provider/modelId|tierId>]");
		expect(workflows.description).not.toContain("resume <runId> <");
		expect(workflows.description).not.toContain("abort");
		const completions = workflows.getArgumentCompletions?.("m") as Array<{ description: string }>;
		expect(completions[0]?.description).toContain("provider/modelId|tierId");
	});

	it("动词补全：空前缀给五个动词；动词后 runId 候选不做（list 异步）", () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const completions = commands.get("workflows")!.getArgumentCompletions?.("") as Array<{ label: string }>;
		expect(completions.map((c) => c.label)).toEqual(["list", "stop", "discard", "resume", "model"]);
		expect(commands.get("workflows")!.getArgumentCompletions?.("stop ")).toBeNull();
	});
});

// ── /workflows --__req 结果回执（P1-1）─────────────────────────────────────────

describe("/workflows --__req 结果回执", () => {
	const REQ_ID = "12345678-abcd-4ef0-9876-0123456789ab";

	function writtenReceipt(): { path: string; tmpPath: string; body: unknown } {
		const writeCalls = vi.mocked(writeFileSync).mock.calls;
		expect(writeCalls).toHaveLength(1);
		const tmpPath = String(writeCalls[0]![0]);
		const body = JSON.parse(String(writeCalls[0]![1])) as unknown;
		const renameCalls = vi.mocked(renameSync).mock.calls;
		expect(renameCalls).toHaveLength(1);
		expect(renameCalls[0]![0]).toBe(tmpPath);
		return { path: String(renameCalls[0]![1]), tmpPath, body };
	}

	it("stop 成功带合法 --__req → 原子写 { ok: true } 到 workflowActionReplyPath 后照常 notify", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`stop ${RUN_ID} --__req ${REQ_ID}`, ctx);
		expect(service.stop).toHaveBeenCalledWith("root-sess", RUN_ID);
		expect(mkdirSync).toHaveBeenCalled();
		const receipt = writtenReceipt();
		expect(receipt.path).toBe(workflowActionReplyPath("root-sess", REQ_ID));
		expect(receipt.tmpPath).toBe(`${receipt.path}.tmp`);
		expect(receipt.tmpPath).not.toBe(receipt.path);
		expect(receipt.body).toEqual({ ok: true });
		expect(notifyTexts(ctx).some((t) => t.includes("stopped"))).toBe(true);
	});

	it("service 拒绝（WorkflowOpError）→ 回执写 { ok: false, error: { code, message } } 且 notify error", async () => {
		const service = makeService({
			stop: vi.fn(async () => {
				throw new WorkflowOpError("already_terminal", "Run is terminal (cancelled)");
			}),
		});
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`stop ${RUN_ID} --__req ${REQ_ID}`, ctx);
		expect(writtenReceipt().body).toEqual({
			ok: false,
			error: { code: "already_terminal", message: "Run is terminal (cancelled)" },
		});
		expect(notifyTexts(ctx)).toContain("Run is terminal (cancelled)");
	});

	it("model <runId> --__model <token>：decodeWorkflowModelArg 直解后透传 setModel，不经 deps.resolveModel；回执写固定 .tmp 名", async () => {
		for (const selection of [
			{ provider: "prov-a", modelId: "model-b", thinkingLevel: "high" },
			{ provider: "prov-c", modelId: "model-d" },
		]) {
			const service = makeService();
			const deps = makeDeps(service);
			const resolveModel = vi.fn(deps.resolveModel);
			deps.resolveModel = resolveModel;
			const { api, commands } = fakePi();
			registerWorkflowNextCommands(api, deps);
			const ctx = fakeCtx();
			const token = encodeWorkflowModelArg(selection);

			await commands.get("workflows")!.handler(`model ${RUN_ID} --__model ${token} --__req ${REQ_ID}`, ctx);

			expect(resolveModel).not.toHaveBeenCalled();
			expect(service.setModel).toHaveBeenCalledTimes(1);
			expect(service.setModel).toHaveBeenCalledWith("root-sess", RUN_ID, selection);
			const receipt = writtenReceipt();
			expect(receipt.path).toBe(workflowActionReplyPath("root-sess", REQ_ID));
			expect(receipt.tmpPath).toBe(`${receipt.path}.tmp`);
			expect(receipt.body).toEqual({ ok: true });
			expect(notifyTexts(ctx).some((t) => t.includes(`Run ${RUN_ID} model set to ${selection.provider}/${selection.modelId}`))).toBe(true);
			vi.mocked(writeFileSync).mockClear();
			vi.mocked(renameSync).mockClear();
		}
	});

	it("model --__model 畸形 token / 缺 token / 参数个数不符 → 回执 { ok:false, error.code: 'invalid_params' }，不调 setModel / resolveModel", async () => {
		const validToken = encodeWorkflowModelArg({ provider: "prov-a", modelId: "model-b" });
		const nonJsonToken = Buffer.from("not-json", "utf8").toString("base64url");
		const badShapeToken = Buffer.from(JSON.stringify({ provider: "", modelId: "m" }), "utf8").toString("base64url");
		const cases = [
			`model ${RUN_ID} --__model bad!token`,
			`model ${RUN_ID} --__model ${nonJsonToken}`,
			`model ${RUN_ID} --__model ${badShapeToken}`,
			`model ${RUN_ID} --__model`,
			`model ${RUN_ID} --__model ${validToken} extra`,
			`model ${RUN_ID} --__model ${validToken} --__model ${validToken}`,
		];
		for (const cmd of cases) {
			const service = makeService();
			const deps = makeDeps(service);
			const resolveModel = vi.fn(deps.resolveModel);
			deps.resolveModel = resolveModel;
			const { api, commands } = fakePi();
			registerWorkflowNextCommands(api, deps);
			const ctx = fakeCtx();

			await commands.get("workflows")!.handler(`${cmd} --__req ${REQ_ID}`, ctx);

			const receipt = writtenReceipt();
			expect(receipt.tmpPath).toBe(`${receipt.path}.tmp`);
			const body = receipt.body as { ok: boolean; error: { code: string; message: string } };
			expect(body.ok).toBe(false);
			expect(body.error.code).toBe("invalid_params");
			expect(service.setModel).not.toHaveBeenCalled();
			expect(resolveModel).not.toHaveBeenCalled();
			vi.mocked(writeFileSync).mockClear();
			vi.mocked(renameSync).mockClear();
		}
	});

	it("model ref 带 :level 后缀解析保留；回执 { ok: true }", async () => {
		const service = makeService();
		const deps = makeDeps(service);
		const resolveModel = vi.fn(deps.resolveModel);
		deps.resolveModel = resolveModel;
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, deps);
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`model ${RUN_ID} p/m:high --__req ${REQ_ID}`, ctx);
		expect(resolveModel).toHaveBeenCalledWith({ model: "p/m:high" });
		expect(service.setModel).toHaveBeenCalledWith("root-sess", RUN_ID, { provider: "p", modelId: "p/m:high" });
		expect(writtenReceipt().body).toEqual({ ok: true });
	});

	it("参数校验失败（runId 非法）也写 ok:false invalid_params 回执（不让 runtime 干等）", async () => {
		const service = makeService();
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`stop bad-id --__req ${REQ_ID}`, ctx);
		const body = writtenReceipt().body as { ok: boolean; error: { code: string } };
		expect(body.ok).toBe(false);
		expect(body.error.code).toBe("invalid_params");
		expect(service.stop).not.toHaveBeenCalled();
	});

	it("无 --__req 或 requestId 非法 → 不写回执文件（人手敲命令行为照旧）", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		await commands.get("workflows")!.handler(`stop ${RUN_ID}`, fakeCtx());
		await commands.get("workflows")!.handler(`stop ${RUN_ID} --__req short`, fakeCtx());
		expect(writeFileSync).not.toHaveBeenCalled();
		expect(renameSync).not.toHaveBeenCalled();
	});

	it("回执写盘失败（writeFileSync 抛错）→ 清理 tmp + 改发 error 级未确认提示，不弹成功 toast", async () => {
		vi.mocked(writeFileSync).mockImplementationOnce(() => {
			throw new Error("disk full");
		});
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx();
		await expect(commands.get("workflows")!.handler(`stop ${RUN_ID} --__req ${REQ_ID}`, ctx)).resolves.toBeUndefined();
		expect(renameSync).not.toHaveBeenCalled();
		expect(rmSync).toHaveBeenCalled();
		// 配对契约：runtime 在 prompt 后读回执文件，写失败读不到会抛 workflow_action_reply_missing；
		// 扩展侧因此不得弹「stopped」成功 toast（否则 GUI 提示成功而 runtime 报错），只发 error 未确认提示。
		const notifyMock = ctx.ui.notify as ReturnType<typeof vi.fn>;
		expect(notifyMock).toHaveBeenCalledTimes(1);
		expect(notifyMock.mock.calls[0]?.[1]).toBe("error");
		expect(String(notifyMock.mock.calls[0]?.[0])).toContain("receipt could not be written");
		expect(notifyTexts(ctx).some((t) => t.includes("stopped"))).toBe(false);
	});

	it("回执 sessionId 缺席（装配与 ctx 均取不到 id）→ 不写盘且发 error 级未确认提示，不弹业务 toast", async () => {
		const deps = makeDeps(makeService());
		deps.getMainSessionId = () => {
			throw new Error("unbound");
		};
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, deps);
		const ctx = fakeCtx();
		(ctx.sessionManager as { getSessionId: () => string }).getSessionId = () => {
			throw new Error("stale");
		};
		await commands.get("workflows")!.handler(`stop ${RUN_ID} --__req ${REQ_ID}`, ctx);

		expect(writeFileSync).not.toHaveBeenCalled();
		const notifyMock = ctx.ui.notify as ReturnType<typeof vi.fn>;
		expect(notifyMock).toHaveBeenCalledTimes(1);
		expect(notifyMock.mock.calls[0]?.[1]).toBe("error");
		expect(notifyTexts(ctx).some((t) => t.includes("stopped"))).toBe(false);
	});

	it("业务失败回执 { ok: false } 成功落盘 → 仍按原业务 notice（error + 原 message）提示", async () => {
		const service = makeService({
			stop: vi.fn(async () => {
				throw new WorkflowOpError("already_terminal", "Run is terminal (cancelled)");
			}),
		});
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(service));
		const ctx = fakeCtx();
		await commands.get("workflows")!.handler(`stop ${RUN_ID} --__req ${REQ_ID}`, ctx);
		const notifyMock = ctx.ui.notify as ReturnType<typeof vi.fn>;
		expect(notifyMock).toHaveBeenCalledWith("Run is terminal (cancelled)", "error");
	});
});

// ── /subagent-model 两分支 ───────────────────────────────────────────────────

describe("/subagent-model handler", () => {
	it("非 rpc 模式 → 指引提示，runSubagentModelRpc 零调用", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx("tui");
		await commands.get("subagent-model")!.handler("{}", ctx);
		expect(notifyTexts(ctx)[0]).toContain("internal taiji GUI channel");
		expect(runSubagentModelRpc).not.toHaveBeenCalled();
	});

	it("subagentId 分支（delegate 域）→ 直调既有单实现 runSubagentModelRpc（args 原样）", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx();
		const args = JSON.stringify({ requestId: "req-1", subagentId: "sub-1", provider: "p", modelId: "m" });
		await commands.get("subagent-model")!.handler(args, ctx);
		expect(runSubagentModelRpc).toHaveBeenCalledTimes(1);
		expect(vi.mocked(runSubagentModelRpc).mock.calls[0]![1]).toBe(args);
	});

	it("runId 分支（wf- 前缀）→ 引导文案指向 workflow_control setModel；不进 subagent 通道", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx();
		const args = JSON.stringify({ requestId: "req-2", runId: RUN_ID, provider: "p", modelId: "m" });
		await commands.get("subagent-model")!.handler(args, ctx);
		expect(notifyTexts(ctx)[0]).toContain("workflow_control");
		expect(notifyTexts(ctx)[0]).toContain("setModel");
		expect(notifyTexts(ctx)[0]).toContain(RUN_ID);
		expect(runSubagentModelRpc).not.toHaveBeenCalled();
	});

	it("requestId 缺失 / JSON 畸形 → delegate（envelope 分型归既有单实现）", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx();
		await commands.get("subagent-model")!.handler("not-json", ctx);
		await commands.get("subagent-model")!.handler(JSON.stringify({ subagentId: "sub-1", provider: "p", modelId: "m" }), ctx);
		expect(runSubagentModelRpc).toHaveBeenCalledTimes(2);
	});

	it("runId + subagentId 并存（二选一违约）→ delegate（校验归既有单实现）", async () => {
		const { api, commands } = fakePi();
		registerWorkflowNextCommands(api, makeDeps(makeService()));
		const ctx = fakeCtx();
		const args = JSON.stringify({ requestId: "req-3", runId: RUN_ID, subagentId: "sub-1", provider: "p", modelId: "m" });
		await commands.get("subagent-model")!.handler(args, ctx);
		expect(runSubagentModelRpc).toHaveBeenCalledTimes(1);
	});
});
