/**
 * workflow2 生命周期：session_start 的 runs 目录可用性判定（card-05-A4）。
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

import { assembleWorkflow2, bindWorkflow2Factory, getWorkflow2Assembly, requireRootSessionId } from "../engine-assembly.ts";
import { setupWorkflow2Lifecycle } from "../lifecycle.ts";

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
		await expect(harness.engine.startRun({ rootSessionId: ROOT_SESSION_ID, scriptPath, args: {} })).rejects.toMatchObject({
			code: "data_dir_unhealthy",
		});
	});
});

// ── 崩溃收编 / 关闭中断 / 通知对账（api.md 挂点表其余三行）────────────────────

const SWEPT_RUN_ID = "wf2-1797174961944-bb57f5fb0c5c";
const DONE_RUN_ID = "wf2-1797174962000-aaaaaaaaaaaa";

function journalLines(runId: string, frames: Array<Record<string, unknown>>): string {
	const created = { v: 1, type: "run.created", seq: 1, ts: 1000, runId, rootSessionId: ROOT_SESSION_ID, workflowName: "swept", displayScriptPath: "/x.js", scriptSource: 'await agent({ description: "a" })', args: {} };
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

	it("assembleSession 抛错 → 记 warn 不阻断：rootSessionId 仍绑定、收编照常", async () => {
		mkdirSync(runsDir, { recursive: true });
		const running = join(runsDir, `${SWEPT_RUN_ID}.jsonl`);
		writeFileSync(running, journalLines(SWEPT_RUN_ID, [STEP_STARTED]));
		const harness = setupLifecycleHarness(async () => {
			throw new Error("service assembly boom");
		});
		await fire(harness.handlers, "session_start", { type: "session_start", reason: "new" }, harness.ctx);
		expect(requireRootSessionId()).toBe(ROOT_SESSION_ID);
		expect(lastFrameType(running)).toBe("run.interrupted:startup_sweep");
	});
});

describe("session_shutdown / session_tree：全部 running 中断（单条失败隔离）", () => {
	it("非 reload 关闭：activeRunIds 逐个 interruptRun(shutdown)，单条失败记日志继续；reload 跳过；rootSessionId 未绑定不动", async () => {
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
