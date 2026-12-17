// lifecycle-notify-reconcile.test.ts — 终局通知对账补投链（受理成功才入去重窗）。
//
// mock 型测试：真实 engine（真磁盘 journal，fs-guard tmp 数据根）+ 真实 delivery-port
// （最小 fake host）；断言三条对账边沿行为：
// - 投递失败（端口缺席）不进进程内去重窗：下一边沿（session_start）幂等重查并补投成功
//   （修复前：失败也标记已通知 → 对账边沿从此跳过该 id，通知永失）
// - 受理成功后不再重复补投（delivery-port 按 notifyId 判重）
// - 切回边沿（subscribeResumeReconcile 派发）同样驱动补投
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DeliveryPortHost } from "@zhushanwen/pi-delivery-port";
import {
	bindDeliveryPort,
	dispatchResumeReconcile,
	_resetDeliveryPortForTest,
	_resetResumeReconcileForTest,
} from "@zhushanwen/pi-delivery-port";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assembleWorkflow2, bindWorkflow2Factory } from "../engine-assembly.ts";
import { setupWorkflow2Lifecycle } from "../lifecycle.ts";

/** 合法 pi session id 形态（resolvePiWorkflowRunsDir 过 isPiSessionId 同域校验）。 */
// 独立 sid（数据面隔离）：同 worker 并行跑的 lifecycle-session-start.test.ts 用同一
// dataDir——若共用 sid，其 session_start 维护轮会清走本文件刚 seed 的 terminal journal
// （文件级并行互相踩，表现为补投 0 次的偶发红）。sid 形态仍过 isPiSessionId。
const ROOT_SESSION_ID = "02b37aa8-8ddb-88d2-c2a9-9eda4e214278";
let runId = "";

/** global-setup 钉好的测试数据根（C-proc-26 白名单内，测试可写）。 */
const dataDir = process.env.TAIJI_AGENT_DATA_DIR ?? "";
const sessionDir = join(dataDir, "ext-sessions", ROOT_SESSION_ID);
const runsDir = join(sessionDir, "workflow", "runs");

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
		{ v: 1, seq: 1, ts: 1700000000000, type: "run.created", runId, rootSessionId: ROOT_SESSION_ID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: "log(1);", args: {} },
		{ v: 1, seq: 2, ts: 1700000000001, type: "run.settled", outcome: "done" },
	];
	writeFileSync(join(runsDir, `${runId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
	return runId;
}

beforeEach(() => {
	if (dataDir === "") throw new Error("test-guard global-setup must pin TAIJI_AGENT_DATA_DIR before this file runs");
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

		// 先以端口缺席跑一条 session_start（绑定 rootSessionId；受理失败不入去重窗）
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
