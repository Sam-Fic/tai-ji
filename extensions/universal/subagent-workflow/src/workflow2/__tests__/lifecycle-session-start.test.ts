/**
 * workflow2 生命周期：session_start 的 runs 目录可用性判定（card-05-A4）。
 *
 * 来源节：lifecycle-notify-reconcile（原文件并入本文件）——终局通知对账补投链
 * （受理成功才入去重窗；端口缺席边沿不标记、绑定后补投、切回边沿驱动补投），
 * 独立 NR_SID 分区，reset 钩子随节内。
 *
 * 断言面 = 对外可观察行为：目录不可读时引擎健康标志为 false、用户收到 error 回执，
 * 且随后的 startRun 以设计内错误码 data_dir_unhealthy fail-fast（不再是半路的裸
 * EACCES）；目录不存在（首启）与目录可读都保持健康。
 *
 * 只驱动生产 handler（setupWorkflow2Lifecycle），仅注入「跳过 Service 装配」的
 * seam——不 mock 被测代码自身。数据根 per-test 私有（唯一 tmp 目录 + env 注入）：
 * 共享根上本文件的 sessionDir 整树 rmSync 会与并发 worker 同 sid 信箱读写竞速
 * （model-switch 信封「写→断言」被旁路清走 → 假红，reg-subagent-model-single /
 * commands-subagent-model 双向受害）。
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assembleWorkflow2, bindMainSessionId, bindWorkflow2Factory, getWorkflow2Assembly, requireMainSessionId } from "../engine-assembly.ts";
import { setupWorkflow2Lifecycle } from "../lifecycle.ts";
import {
	bindDeliveryPort,
	dispatchResumeReconcile,
	_resetDeliveryPortForTest,
	_resetResumeReconcileForTest,
	type DeliveryPortHost,
} from "@zhushanwen/pi-delivery-port";

/** 合法 pi session id 形态（resolvePiWorkflowRunsDir 过 isPiSessionId 同域校验）。 */
const ROOT_SESSION_ID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";

type SessionStartHandler = (event: { type: "session_start"; reason: string }, ctx: ExtensionContext) => Promise<void>;

type Harness = {
	engine: ReturnType<typeof getWorkflow2Assembly>["engine"];
	notify: ReturnType<typeof vi.fn>;
	sessionStart: SessionStartHandler;
};

const isRootUser = typeof process.getuid === "function" && process.getuid() === 0;

/** global-setup 模式退役：per-test 私有数据根（beforeEach 重建，见下方钩子注释）。 */
let dataDir = "";
let sessionDir = "";
let runsDir = "";

/**
 * 装配一次引擎 + 注册 handler，返回驱动面。引擎是进程级单例（生产不变量：一个进程
 * 一个写者），跨用例复用；每个用例只改磁盘状态并复位健康标志。
 */
function setupHarness(): Harness {
	const handlers = new Map<string, SessionStartHandler>();
	const pi = {
		on: (event: string, handler: SessionStartHandler) => {
			handlers.set(event, handler);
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
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;

	const engine = assembleWorkflow2(pi);
	bindWorkflow2Factory(pi, engine);
	engine.markHealthy();
	setupWorkflow2Lifecycle(pi, {
		assembleSession: async () => {
			/* Service 装配不在本用例断言面（且会在单测里起真实维护扫描） */
		},
	});

	const sessionStart = handlers.get("session_start");
	if (sessionStart === undefined) throw new Error("session_start handler not registered");

	const notify = vi.fn();
	const ctx = {
		cwd: dataDir,
		mode: "tui",
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
		ui: { notify },
	} as unknown as ExtensionContext;

	return {
		engine,
		notify,
		sessionStart: async (event, overriddenCtx) => {
			await sessionStart(event, overriddenCtx ?? ctx);
		},
	};
}

beforeEach(() => {
	// 数据根 per-test 私有（唯一 tmp 目录 + env 注入）：getEngineDataDir 每次调用重读
	// env，stub 即全链生效。唯一名经 mkdirSync 而非 mkdtemp：本文件是 mock 型单测，
	// 保持默认档收集（mkdtemp 命中 fs-pool 判据会整文件转门控收集）。
	dataDir = mkdirSync(join(tmpdir(), `wf2-session-start-${randomUUID()}`), { recursive: true });
	vi.stubEnv("TAIJI_AGENT_DATA_DIR", dataDir);
	sessionDir = join(dataDir, "ext-sessions", ROOT_SESSION_ID);
	runsDir = join(sessionDir, "workflow", "runs");
});

afterEach(() => {
	vi.unstubAllEnvs();
	try {
		chmodSync(runsDir, 0o755);
	} catch {
		/* runs 目录可能不存在：清理前无需恢复 */
	}
	rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("before_agent_start 写者唯一性（card-04-A1 / card-04-A3）", () => {
	/** 捕获全部 handler（按事件分组；同一事件可多个）。 */
	function capturePi(): { api: ExtensionAPI; handlers: Map<string, ((...args: never[]) => unknown)[]> } {
		const handlers = new Map<string, ((...args: never[]) => unknown)[]>();
		const api = {
			on: (event: string, handler: (...args: never[]) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			appendEntry: () => {
				/* no-op */
			},
			events: { emit: () => {}, on: () => {} },
		} as unknown as ExtensionAPI;
		return { api, handlers };
	}

	it("只装一个 <available_workflows> 写者（canonical injector），生命周期不自己注入", () => {
		const { api, handlers } = capturePi();
		setupWorkflow2Lifecycle(api, { assembleSession: async () => {} });

		for (const event of ["session_start", "session_shutdown", "session_tree", "agent_settled"]) {
			expect(handlers.get(event)?.length ?? 0).toBeGreaterThan(0);
		}
		// pi 的 before_agent_start 是 last-writer-wins 全量替换：写者只能有一个，且必须是
		// append 形态。生命周期原本的第二个写者（返回裸块）已删（card-04-A1 根因）。
		expect(handlers.get("before_agent_start")).toHaveLength(1);
	});

	it("重复调用不双注册（入口组合两种形态都调，后调方幂等 no-op）", () => {
		const { api, handlers } = capturePi();
		setupWorkflow2Lifecycle(api, { assembleSession: async () => {} });
		setupWorkflow2Lifecycle(api, { assembleSession: async () => {} });

		// 双注册会在同一回合注入两段同名清单（重复列同一批脚本）。
		expect(handlers.get("before_agent_start")).toHaveLength(1);
	});
});

describe("session_start runs 目录可用性（card-05-A4）", () => {
	it("runs 目录不存在（首启）→ 健康标志 true、零错误回执", async () => {
		const harness = setupHarness();
		await harness.sessionStart({ type: "session_start", reason: "new" });

		expect(harness.engine.isHealthy).toBe(true);
		expect(harness.notify).not.toHaveBeenCalled();
	});

	it("runs 目录可读 → 健康标志 true、零错误回执", async () => {
		mkdirSync(runsDir, { recursive: true });
		const harness = setupHarness();
		await harness.sessionStart({ type: "session_start", reason: "new" });

		expect(harness.engine.isHealthy).toBe(true);
		expect(harness.notify).not.toHaveBeenCalled();
	});

	it.skipIf(isRootUser)("runs 目录不可读 → markUnhealthy + error 回执 + startRun 报 data_dir_unhealthy", async () => {
		mkdirSync(runsDir, { recursive: true });
		chmodSync(runsDir, 0o000);

		const harness = setupHarness();
		await harness.sessionStart({ type: "session_start", reason: "new" });

		expect(harness.engine.isHealthy).toBe(false);
		expect(harness.notify).toHaveBeenCalledTimes(1);
		const [message, level] = harness.notify.mock.calls[0] as [string, string];
		expect(level).toBe("error");
		expect(message).toContain(runsDir);

		const scriptPath = join(sessionDir, "probe-wf.js");
		writeFileSync(scriptPath, "/* @pi-meta\nname: probe\ndescription: p\nphases: [run]\n*/\nreturn { ok: true }\n");
		await expect(harness.engine.startRun({ mainSessionId: ROOT_SESSION_ID, scriptPath, args: {} })).rejects.toMatchObject({
			code: "data_dir_unhealthy",
		});
	});
});

// ── 崩溃收编 / 关闭中断 / 通知对账（api.md 挂点表其余三行）────────────────────

const SWEPT_RUN_ID = "wf2-1797174961944-bb57f5fb0c5c";
const DONE_RUN_ID = "wf2-1797174962000-aaaaaaaaaaaa";

function journalLines(runId: string, frames: Array<Record<string, unknown>>): string {
	const created = { v: 1, type: "run.created", seq: 1, ts: 1000, runId, mainSessionId: ROOT_SESSION_ID, workflowName: "swept", displayScriptPath: "/x.js", scriptSource: 'await agent({ description: "a" })', args: {} };
	return [created, ...frames.map((f, i) => ({ v: 1, seq: i + 2, ts: 1000 + (i + 1) * 10, ...f }))].map((l) => JSON.stringify(l)).join("\n") + "\n";
}

const STEP_STARTED = { type: "step.started", stepIndex: 0, attempt: 1, name: "a", inputHash: "h", reuse: false };
const RUN_SETTLED_DONE = { type: "run.settled", outcome: "done" };

function lastFrameType(path: string): string | undefined {
	const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "");
	const last = lines[lines.length - 1];
	return last === undefined ? undefined : (JSON.parse(last) as { type?: string; cause?: string }).type === "run.interrupted" ? `run.interrupted:${(JSON.parse(last) as { cause?: string }).cause}` : (JSON.parse(last) as { type?: string }).type;
}

type LifecycleHandler = (event: Record<string, unknown>, ctx: ExtensionContext) => Promise<void>;

/** 装配引擎 + 捕获全部生命周期 handler（事件名 → handler 列表）。 */
function setupLifecycleHarness(assembleSession?: () => Promise<void>): {
	engine: ReturnType<typeof getWorkflow2Assembly>["engine"];
	handlers: Map<string, LifecycleHandler[]>;
	ctx: ExtensionContext;
	notify: ReturnType<typeof vi.fn>;
} {
	const handlers = new Map<string, LifecycleHandler[]>();
	const pi = {
		on: (event: string, handler: LifecycleHandler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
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
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
	const engine = assembleWorkflow2(pi);
	bindWorkflow2Factory(pi, engine);
	engine.markHealthy();
	setupWorkflow2Lifecycle(pi, { assembleSession: assembleSession ?? (async () => {}) });
	const notify = vi.fn();
	const ctx = {
		cwd: dataDir,
		mode: "tui",
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
		ui: { notify },
	} as unknown as ExtensionContext;
	return { engine, handlers, ctx, notify };
}

function fire(handlers: Map<string, LifecycleHandler[]>, event: string, payload: Record<string, unknown>, ctx: ExtensionContext): Promise<void> {
	const list = handlers.get(event);
	if (list === undefined || list.length === 0) throw new Error(`${event} handler not registered`);
	return Promise.all(list.map((h) => h(payload, ctx))).then(() => undefined);
}

describe("session_start 崩溃收编（startup sweep）", () => {
	it("盘上 running run → 补写 run.interrupted(startup_sweep)；损坏 journal 跳过不阻断；已终态不动；reload 跳过收编", async () => {
		mkdirSync(runsDir, { recursive: true });
		const running = join(runsDir, `${SWEPT_RUN_ID}.jsonl`);
		const corrupt = join(runsDir, "wf2-1797174963000-cccccccccccc.jsonl");
		const done = join(runsDir, `${DONE_RUN_ID}.jsonl`);
		writeFileSync(running, journalLines(SWEPT_RUN_ID, [STEP_STARTED]));
		writeFileSync(corrupt, "not-json\n\n");
		writeFileSync(done, journalLines(DONE_RUN_ID, [RUN_SETTLED_DONE]));

		const harness = setupLifecycleHarness();
		await fire(harness.handlers, "session_start", { type: "session_start", reason: "reload" }, harness.ctx);
		expect(lastFrameType(running)).toBe("step.started");

		await fire(harness.handlers, "session_start", { type: "session_start", reason: "new" }, harness.ctx);
		expect(lastFrameType(running)).toBe("run.interrupted:startup_sweep");
		expect(lastFrameType(done)).toBe("run.settled");
		expect(readFileSync(corrupt, "utf8")).toBe("not-json\n\n");
		expect(harness.engine.isHealthy).toBe(true);
		expect(harness.notify).not.toHaveBeenCalled();
	});

	it("assembleSession 抛错 → 记 warn 不阻断：mainSessionId 仍绑定、收编照常", async () => {
		mkdirSync(runsDir, { recursive: true });
		const running = join(runsDir, `${SWEPT_RUN_ID}.jsonl`);
		writeFileSync(running, journalLines(SWEPT_RUN_ID, [STEP_STARTED]));
		const harness = setupLifecycleHarness(async () => {
			throw new Error("service assembly boom");
		});
		await fire(harness.handlers, "session_start", { type: "session_start", reason: "new" }, harness.ctx);
		expect(requireMainSessionId()).toBe(ROOT_SESSION_ID);
		expect(lastFrameType(running)).toBe("run.interrupted:startup_sweep");
	});
});

describe("session_shutdown / session_tree：全部 running 中断（单条失败隔离）", () => {
	it("非 reload 关闭：activeRunIds 逐个 interruptRun(shutdown)，单条失败记日志继续；reload 跳过；mainSessionId 未绑定不动", async () => {
		const harness = setupLifecycleHarness();
		await fire(harness.handlers, "session_start", { type: "session_start", reason: "new" }, harness.ctx);
		const activeRunIds = vi.spyOn(harness.engine, "activeRunIds").mockReturnValue([SWEPT_RUN_ID, DONE_RUN_ID]);
		const interruptRun = vi.spyOn(harness.engine, "interruptRun").mockImplementation(async (_sid: string, runId: string) => {
			if (runId === DONE_RUN_ID) throw new Error("lock busy");
		});

		await fire(harness.handlers, "session_shutdown", { type: "session_shutdown", reason: "shutdown" }, harness.ctx);
		expect(interruptRun).toHaveBeenCalledTimes(2);
		expect(interruptRun).toHaveBeenCalledWith(ROOT_SESSION_ID, SWEPT_RUN_ID, "shutdown", "session shutdown / tree navigation");
		expect(interruptRun).toHaveBeenCalledWith(ROOT_SESSION_ID, DONE_RUN_ID, "shutdown", "session shutdown / tree navigation");
		// 非 reload 关闭后 mainSessionId 解绑（stale 绑定不可读）；下方 session_tree 断言
		// 前重绑以模拟 shutdown 未发生的同会话内边沿。
		expect(() => requireMainSessionId()).toThrow();
		bindMainSessionId(harness.ctx);

		interruptRun.mockClear();
		await fire(harness.handlers, "session_shutdown", { type: "session_shutdown", reason: "reload" }, harness.ctx);
		expect(interruptRun).not.toHaveBeenCalled();

		await fire(harness.handlers, "session_tree", { type: "session_tree" }, harness.ctx);
		expect(interruptRun).toHaveBeenCalledTimes(2);

		// factory 重跑清空绑定（reload 窗口）：关闭/切树无归属，不动任何 run
		interruptRun.mockClear();
		bindWorkflow2Factory({} as ExtensionAPI, harness.engine);
		await fire(harness.handlers, "session_shutdown", { type: "session_shutdown", reason: "shutdown" }, harness.ctx);
		await fire(harness.handlers, "session_tree", { type: "session_tree" }, harness.ctx);
		expect(interruptRun).not.toHaveBeenCalled();
		activeRunIds.mockRestore();
		interruptRun.mockRestore();
	});
});

describe("agent_settled 通知对账（终局 run 的 wf-done 幂等补投）", () => {
	it("runs 目录缺席不动；盘上终局 run 首次 redeliverSettlement，进程内按 runId 去重；非终态/损坏不补投", async () => {
		const harness = setupLifecycleHarness();
		await fire(harness.handlers, "session_start", { type: "session_start", reason: "new" }, harness.ctx);
		const redeliver = vi.spyOn(harness.engine, "redeliverSettlement").mockImplementation(() => true);
		await fire(harness.handlers, "agent_settled", { type: "agent_settled" }, harness.ctx);
		expect(redeliver).not.toHaveBeenCalled();

		mkdirSync(runsDir, { recursive: true });
		writeFileSync(join(runsDir, `${DONE_RUN_ID}.jsonl`), journalLines(DONE_RUN_ID, [RUN_SETTLED_DONE]));
		writeFileSync(join(runsDir, `${SWEPT_RUN_ID}.jsonl`), journalLines(SWEPT_RUN_ID, [STEP_STARTED]));
		writeFileSync(join(runsDir, "wf2-1797174963000-cccccccccccc.jsonl"), "garbage\n");
		await fire(harness.handlers, "agent_settled", { type: "agent_settled" }, harness.ctx);
		expect(redeliver).toHaveBeenCalledTimes(1);
		const view = redeliver.mock.calls[0]![0] as { lifecycle: string; spec: { runId: string } };
		expect(view.lifecycle).toBe("terminal");
		expect(view.spec.runId).toBe(DONE_RUN_ID);

		await fire(harness.handlers, "agent_settled", { type: "agent_settled" }, harness.ctx);
		expect(redeliver).toHaveBeenCalledTimes(1);
		redeliver.mockRestore();
	});
});

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("workflow2 终局通知对账补投（原独立文件并簇）", () => {
/** 合法 pi session id 形态（resolvePiWorkflowRunsDir 过 isPiSessionId 同域校验）。 */
// 独立 sid（与外层用例的 01a26ff7… 区分；形态仍过 isPiSessionId。
// [HISTORICAL] 独立成文件时代它与本文件共享 global-setup 数据根，需 sid 隔离防维护轮
// 清走刚 seed 的 journal；并簇后各用例已用 per-test tmp 根，仅作命名惯性保留。）
const ROOT_SESSION_ID = "02b37aa8-8ddb-88d2-c2a9-9eda4e214278";
let runId = "";

// 数据根每用例从当前 env 推导（beforeEach 赋值；此时外层钩子已 vi.stubEnv 到
// per-test tmp）。不能模块加载期捕获：实现链 resolvePiWorkflowRunsDir →
// getEngineDataDir 每次调用重读 env，加载期常量会与实现实际读的树错位
// （journal seed 在 global-setup 根、对账扫描在 per-test 根 → 补投恒 0 次）。
let dataDir = "";
let sessionDir = "";
let runsDir = "";

type SessionStartHandler = (event: { type: "session_start"; reason: string }, ctx: ExtensionContext) => Promise<void>;
type AgentSettledHandler = () => Promise<void>;

/** 最小 fake delivery-port host（受理即出站；sendMessage 捕获作断言面）。 */
function createPortHost(): DeliveryPortHost & { sendMessage: ReturnType<typeof vi.fn>; appendEntry: ReturnType<typeof vi.fn> } {
	return {
		appendEntry: vi.fn(),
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

/** 装配引擎 + 生命周期 handler（assembleSession 走 no-op seam，不起真实 Service 扫描）。 */
function setupHarness() {
	const handlers = new Map<string, ((...args: never[]) => unknown)[]>();
	const pi = {
		on: (event: string, handler: (...args: never[]) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		appendEntry: () => {},
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;

	const engine = assembleWorkflow2(pi);
	bindWorkflow2Factory(pi, engine);
	engine.markHealthy();
	setupWorkflow2Lifecycle(pi, {
		assembleSession: async () => {},
	});

	const sessionHandlers = (handlers.get("session_start") ?? []) as SessionStartHandler[];
	const settledHandlers = (handlers.get("agent_settled") ?? []) as AgentSettledHandler[];
	if (sessionHandlers.length === 0 || settledHandlers.length === 0) throw new Error("lifecycle handlers not registered");

	const ctx = {
		cwd: dataDir,
		mode: "tui",
		sessionManager: { getSessionId: () => ROOT_SESSION_ID },
		ui: { notify: vi.fn() },
	} as unknown as ExtensionContext;

	return {
		engine,
		// 派发全部 handler（pi 语义；装配面多 handler 并存——canonical injector 也注册 session_start）
		sessionStart: async (reason = "startup") => {
			for (const handler of sessionHandlers) await handler({ type: "session_start", reason }, ctx);
		},
		agentSettled: async () => {
			for (const handler of settledHandlers) await handler();
		},
	};
}

/** 直写一条 terminal run journal（对账候选；每用例独立 runId——去重窗跨用例持久）。 */
function seedTerminalRun(): string {
	runId = `wf2-1700000000000-${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
	mkdirSync(runsDir, { recursive: true });
	const lines = [
		{ v: 1, seq: 1, ts: 1700000000000, type: "run.created", runId, mainSessionId: ROOT_SESSION_ID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: "log(1);", args: {} },
		{ v: 1, seq: 2, ts: 1700000000001, type: "run.settled", outcome: "done" },
	];
	writeFileSync(join(runsDir, `${runId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
	return runId;
}

beforeEach(() => {
	// 内层 beforeEach 晚于外层钩子执行：此刻 env 已被外层 stub 到 per-test tmp，
	// 从当前 env 推导即与实现读取链（getEngineDataDir 重读 env）同树。
	dataDir = process.env.TAIJI_AGENT_DATA_DIR ?? "";
	if (dataDir === "") throw new Error("test-guard global-setup must pin TAIJI_AGENT_DATA_DIR before this file runs");
	sessionDir = join(dataDir, "ext-sessions", ROOT_SESSION_ID);
	runsDir = join(sessionDir, "workflow", "runs");
	// 进程级槽（globalThis）跨测试文件存活：先前文件绑定的 delivery-port 会让「端口缺席」
	// 边沿失效——本文件测试前显式清空，保证边沿①的端口缺席事实成立。
	_resetDeliveryPortForTest();
	_resetResumeReconcileForTest();
	rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(() => {
	_resetDeliveryPortForTest();
	_resetResumeReconcileForTest();
	rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("workflow2 终局通知对账（受理成功才入进程内去重窗）", () => {
	it("投递失败不标记已通知：端口缺席的首条 session_start 不投，绑定端口后的下一边沿补投成功", async () => {
		const seededRunId = seedTerminalRun();
		const { sessionStart, agentSettled } = setupHarness();

		// 边沿①：delivery-port 未绑定 → redeliverSettlement 受理失败，不得入去重窗
		await sessionStart("startup");
		const wfDoneId = `wf-done:${seededRunId}`;

		// 边沿②：端口绑定 → 同一 run 幂等键补投成功（修复前：边沿①已标记，本边沿跳过）
		const host = createPortHost();
		bindDeliveryPort(host);
		await agentSettled();
		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		const sent = host.sendMessage.mock.calls[0]?.[0] as { customType: string; details?: { notifyId?: string } };
		expect(sent?.details?.notifyId).toBe(wfDoneId);
	});

	it("受理成功后重复对账不重投（notifyId 判重）", async () => {
		seedTerminalRun();
		const host = createPortHost();
		bindDeliveryPort(host);
		const { sessionStart, agentSettled } = setupHarness();

		await sessionStart("startup");
		await agentSettled();
		await agentSettled();
		// 首次 session_start 补投 1 条；后续边沿去重窗命中跳过，delivery-port 判重兜底
		expect(host.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("切回边沿（subscribeResumeReconcile 派发）驱动补投", async () => {
		const seededRunId = seedTerminalRun();
		const { sessionStart } = setupHarness();

		// 先以端口缺席跑一条 session_start（绑定 mainSessionId；受理失败不入去重窗）
		await sessionStart("startup");
		const host = createPortHost();
		bindDeliveryPort(host);

		// base-tool-enhance 的 __taiji_bg_reconcile__ 同款派发通道（进程级槽）：切走切回
		// 不重发 session_start 的场景由本边沿承接
		dispatchResumeReconcile({
			sessionManager: {
				getEntries: () => [],
				getSessionFile: () => undefined,
				getSessionId: () => ROOT_SESSION_ID,
			},
		});
		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		const sent = host.sendMessage.mock.calls[0]?.[0] as { details?: { notifyId?: string } };
		expect(sent?.details?.notifyId).toBe(`wf-done:${seededRunId}`);
	});
});
})
