/**
 * workflow2 生命周期：session_start 的 runs 目录可用性判定（card-05-A4）。
 *
 * 断言面 = 对外可观察行为：目录不可读时引擎健康标志为 false、用户收到 error 回执，
 * 且随后的 startRun 以设计内错误码 data_dir_unhealthy fail-fast（不再是半路的裸
 * EACCES）；目录不存在（首启）与目录可读都保持健康。
 *
 * 只驱动生产 handler（setupWorkflow2Lifecycle），仅注入「跳过 Service 装配」的
 * seam——不 mock 被测代码自身。数据根取 vitest 全局装好的 tmp（test-guard
 * global-setup），不另建隔离目录：本用例只需要一个可改权限的目录，不需要目录级
 * 隔离，改动全在该 sid 分区内并在 afterEach 收回。
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assembleWorkflow2, bindWorkflow2Factory, getWorkflow2Assembly } from "../engine-assembly.ts";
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

/** global-setup 钉好的测试数据根（C-proc-26 白名单内，测试可写）。 */
const dataDir = process.env.TAIJI_AGENT_DATA_DIR ?? "";
const sessionDir = join(dataDir, "ext-sessions", ROOT_SESSION_ID);
const runsDir = join(sessionDir, "workflow", "runs");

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
	if (dataDir === "") throw new Error("test-guard global-setup must pin TAIJI_AGENT_DATA_DIR before this file runs");
	rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(() => {
	try {
		chmodSync(runsDir, 0o755);
	} catch {
		/* runs 目录可能不存在：清理前无需恢复 */
	}
	rmSync(sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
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
