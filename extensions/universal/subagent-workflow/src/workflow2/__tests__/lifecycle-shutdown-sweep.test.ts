// lifecycle-shutdown-sweep.test.ts — workflow2 生命周期挂点分支（mock 型单测）。
//
// 被测单元 = workflow2/lifecycle.ts setupWorkflow2Lifecycle 注册的挂点行为：
// - session_start：startupSweep 四态（runs 目录缺失 / 不可读 / 收编 running / 单文件损坏跳过）
//   + reload 跳过 + 目录不可解析 markUnhealthy；
// - session_shutdown：reload 保活早退 / 非 reload 全量中断（单条失败继续）；
// - session_tree：同款 interrupted 收尾；
// - agent_settled：通知对账（redeliver 受理成功才入进程内去重窗；失败保持候选）。
// 引擎边界经装配槽注入 fake（interruptRun/markHealthy/markUnhealthy/activeRunIds/
// redeliverSettlement spies）；journal 布景走真磁盘（TAIJI_AGENT_DATA_DIR tmp 树）。
// assembleSession 走 no-op seam（不起真实 Service 装配，那部分归 session-lifecycle
// 直测文件）。
//
// 独立 sid：同 worker 并行文件用不同 sid（测试间无共享状态纪律）。
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolvePiWorkflowRunsDir } from "@zhushanwen/subagent-core/workflow2";

import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { setupWorkflow2Lifecycle } from "../lifecycle.ts";

const ROOT_SESSION_ID = "07a82ff5-d24c-4dbe-bc07-bb26b4e8f355";
const OTHER_SESSION_ID = "07a82ff5-d24c-4dbe-bc07-bb26b4e8f356";

const dataDir = process.env.TAIJI_AGENT_DATA_DIR ?? "";
const runsDir = join(dataDir, "ext-sessions", ROOT_SESSION_ID, "workflow", "runs");

type AnyHandler = (...args: never[]) => unknown;

function fakeEngine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		markHealthy: vi.fn(),
		markUnhealthy: vi.fn(),
		interruptRun: vi.fn(async () => {}),
		activeRunIds: vi.fn(() => [] as string[]),
		redeliverSettlement: vi.fn(() => false),
		listSummaries: vi.fn(() => []),
		...overrides,
	};
}

type Harness = {
	handlers: Map<string, AnyHandler[]>;
	engine: Record<string, unknown>;
};

function setupLifecycle(engine: Record<string, unknown>, rootSessionId: string | null = ROOT_SESSION_ID): Harness {
	const handlers = new Map<string, AnyHandler[]>();
	const pi = {
		on: (event: string, handler: AnyHandler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
	} as unknown as ExtensionAPI;
	// null 哨兵 = 未绑定（显式 undefined 会吃掉默认参数）
	processSlot().assembly = { engine: engine as never, rootSessionId: rootSessionId === null ? undefined : rootSessionId };
	setupWorkflow2Lifecycle(pi, { assembleSession: async () => {} });
	return { handlers, engine };
}

function fakeCtx(sid: string = ROOT_SESSION_ID): ExtensionContext {
	return {
		cwd: dataDir,
		mode: "tui",
		sessionManager: { getSessionId: () => sid },
		ui: { notify: vi.fn(), setWidget: vi.fn() },
	} as unknown as ExtensionContext;
}

/** 派发全部同名 handler（pi 多 handler 并存语义）。 */
async function dispatch(handlers: Map<string, AnyHandler[]>, event: string, ...args: unknown[]): Promise<void> {
	for (const handler of handlers.get(event) ?? []) {
		await (handler as (...a: unknown[]) => unknown)(...args);
	}
}

/** 写一条 journal（events 逐行 JSON）。 */
function seedJournal(runId: string, events: Array<Record<string, unknown>> | string): void {
	mkdirSync(runsDir, { recursive: true });
	const body =
		typeof events === "string"
			? events
			: `${events.map((e) => JSON.stringify({ v: 1, ts: 1700000000000, ...e })).join("\n")}\n`;
	writeFileSync(join(runsDir, `${runId}.jsonl`), body, "utf8");
}

/** 用例唯一 runId（lifecycle.ts 的 notifiedRunIds 去重窗是模块级 Set，跨用例共享——
 * 各用例必须持独立 id 才能让对账断言有意义）。 */
let runIdSeq = 0;
function uniqueRunId(): string {
	runIdSeq += 1;
	return `wf2-${1797174960000 + runIdSeq}-${runIdSeq.toString(16).padStart(12, "0")}`;
}

function createdEvent(runId: string): Record<string, unknown> {
	return { seq: 1, type: "run.created", runId, rootSessionId: ROOT_SESSION_ID, workflowName: "demo", displayScriptPath: "/tmp/demo.js", scriptSource: "log(1);", args: {} };
}

/** 收尾微任务（attachWorkflow2Tray 的 queueMicrotask 推送链）。 */
async function flushTrayMicrotask(): Promise<void> {
	await new Promise<void>((resolve) => queueMicrotask(resolve));
}

beforeEach(() => {
	if (dataDir === "") throw new Error("test-guard global-setup must pin TAIJI_AGENT_DATA_DIR before this file runs");
	_resetWorkflow2AssemblyForTest();
	rmSync(join(dataDir, "ext-sessions", ROOT_SESSION_ID), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

afterEach(async () => {
	await flushTrayMicrotask();
	_resetWorkflow2AssemblyForTest();
	rmSync(join(dataDir, "ext-sessions", ROOT_SESSION_ID), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("session_start — startupSweep", () => {
	it("runs 目录缺失（从未发起）→ markHealthy，无中断", async () => {
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, fakeCtx());
		expect(engine.markHealthy).toHaveBeenCalledTimes(1);
		expect(engine.markUnhealthy).not.toHaveBeenCalled();
		expect(engine.interruptRun).not.toHaveBeenCalled();
		await flushTrayMicrotask();
	});

	it("reload 边沿跳过破坏性扫描（不 markHealthy 不中断）", async () => {
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "reload" }, fakeCtx());
		expect(engine.markHealthy).not.toHaveBeenCalled();
		expect(engine.interruptRun).not.toHaveBeenCalled();
	});

	it("仍 running 的磁盘 run → 收编补写中断（startup_sweep 语义）", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId)]);
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, fakeCtx());
		expect(engine.markHealthy).toHaveBeenCalledTimes(1);
		expect(engine.interruptRun).toHaveBeenCalledWith(ROOT_SESSION_ID, runId, "startup_sweep", expect.any(String));
	});

	it("单文件损坏 → 跳过记错，其余 run 照常收编", async () => {
		const corruptId = uniqueRunId();
		const goodId = uniqueRunId();
		seedJournal(corruptId, "this is not json at all\n{{{");
		seedJournal(goodId, [createdEvent(goodId)]);
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, fakeCtx());
		expect(engine.interruptRun).toHaveBeenCalledTimes(1);
		expect(engine.interruptRun).toHaveBeenCalledWith(ROOT_SESSION_ID, goodId, "startup_sweep", expect.any(String));
	});

	it("收编单条抛错 → 记错继续其余（降级行为）", async () => {
		const failId = uniqueRunId();
		const goodId = uniqueRunId();
		seedJournal(failId, [createdEvent(failId)]);
		seedJournal(goodId, [createdEvent(goodId)]);
		const engine = fakeEngine({
			interruptRun: vi.fn(async (_sid: string, runId: string) => {
				if (runId === failId) throw new Error("journal locked");
			}),
		});
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, fakeCtx());
		expect(engine.interruptRun).toHaveBeenCalledTimes(2);
		expect(engine.interruptRun).toHaveBeenCalledWith(ROOT_SESSION_ID, goodId, "startup_sweep", expect.any(String));
	});

	it("runs 目录不可读（路径被文件占据 → ENOTDIR）→ markUnhealthy + error notify", async () => {
		mkdirSync(join(dataDir, "ext-sessions", ROOT_SESSION_ID, "workflow"), { recursive: true });
		writeFileSync(runsDir, "occupied", "utf8");
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		const ctx = fakeCtx();
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(engine.markUnhealthy).toHaveBeenCalledTimes(1);
		expect(engine.markHealthy).not.toHaveBeenCalled();
		const notify = (ctx.ui as { notify: ReturnType<typeof vi.fn> }).notify;
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Workflow storage is unreadable"), "error");
	});

	it("runs 目录父路径被文件占据（statSync ENOTDIR，非 ENOENT 臂）→ markUnhealthy + notify", async () => {
		mkdirSync(join(dataDir, "ext-sessions", ROOT_SESSION_ID), { recursive: true });
		writeFileSync(join(dataDir, "ext-sessions", ROOT_SESSION_ID, "workflow"), "occupied");
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		const ctx = fakeCtx();
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(engine.markUnhealthy).toHaveBeenCalledTimes(1);
		expect(engine.markHealthy).not.toHaveBeenCalled();
		const notify = (ctx.ui as { notify: ReturnType<typeof vi.fn> }).notify;
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Workflow storage is unreadable"), "error");
	});

	it("rootSessionId 非法（目录解析失败）→ markUnhealthy fail-fast", async () => {
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, fakeCtx("../evil"));
		expect(engine.markUnhealthy).toHaveBeenCalledTimes(1);
	});
});

describe("session_start — 装配失败降级", () => {
	it("session Service 装配抛错 → 留痕继续（bindRootSessionId + 扫描照常推进）", async () => {
		const engine = fakeEngine();
		const handlers = new Map<string, AnyHandler[]>();
		const pi = {
			on: (event: string, handler: AnyHandler) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
		} as unknown as ExtensionAPI;
		processSlot().assembly = { engine: engine as never, rootSessionId: undefined };
		setupWorkflow2Lifecycle(pi, {
			assembleSession: async () => {
				throw new Error("service assembly exploded");
			},
		});
		await dispatch(handlers, "session_start", { type: "session_start", reason: "startup" }, fakeCtx());
		// 装配失败被吞；后续挂点照常推进：rootSessionId 已重绑 + 扫描已跑（缺失目录 → markHealthy）
		expect(processSlot().assembly?.rootSessionId).toBe(ROOT_SESSION_ID);
		expect(engine.markHealthy).toHaveBeenCalledTimes(1);
		await flushTrayMicrotask();
	});
});

describe("session_shutdown / session_tree — 中断收尾", () => {
	it("非 reload 关闭：全部 running 中断（cause=shutdown）；单条失败继续其余", async () => {
		const firstId = uniqueRunId();
		const secondId = uniqueRunId();
		const engine = fakeEngine({
			activeRunIds: vi.fn(() => [firstId, secondId]),
			interruptRun: vi.fn(async (_sid: string, runId: string) => {
				if (runId === firstId) throw new Error("already settling");
			}),
		});
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_shutdown", { type: "session_shutdown", reason: "exit" });
		expect(engine.interruptRun).toHaveBeenCalledTimes(2);
		expect(engine.interruptRun).toHaveBeenCalledWith(ROOT_SESSION_ID, secondId, "shutdown", expect.any(String));
	});

	it("reload 关闭 → 保活早退（零中断）", async () => {
		const engine = fakeEngine({ activeRunIds: vi.fn(() => [uniqueRunId()]) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_shutdown", { type: "session_shutdown", reason: "reload" });
		expect(engine.interruptRun).not.toHaveBeenCalled();
	});

	it("rootSessionId 未绑定 → 早退（reload 后窗口）", async () => {
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine, null);
		await dispatch(handlers, "session_shutdown", { type: "session_shutdown", reason: "exit" });
		expect(engine.activeRunIds).not.toHaveBeenCalled();
	});

	it("session_tree：与非 reload 关闭同款 interrupted 收尾", async () => {
		const runId = uniqueRunId();
		const engine = fakeEngine({ activeRunIds: vi.fn(() => [runId]) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "session_tree");
		expect(engine.interruptRun).toHaveBeenCalledWith(ROOT_SESSION_ID, runId, "shutdown", expect.any(String));
	});
});

describe("agent_settled — 通知对账", () => {
	it("终局 run：redeliver 受理成功 → 入去重窗（下一边沿跳过）", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId), { seq: 2, type: "run.settled", outcome: "done" }]);
		const engine = fakeEngine({ redeliverSettlement: vi.fn(() => true) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "agent_settled");
		await dispatch(handlers, "agent_settled");
		expect(engine.redeliverSettlement).toHaveBeenCalledTimes(1);
	});

	it("redeliver 失败 → 保持候选（下一对账边沿幂等重查）", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId), { seq: 2, type: "run.settled", outcome: "done" }]);
		const engine = fakeEngine({ redeliverSettlement: vi.fn(() => false) });
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "agent_settled");
		await dispatch(handlers, "agent_settled");
		expect(engine.redeliverSettlement).toHaveBeenCalledTimes(2);
	});

	it("非终局 run / 目录缺失 / 未绑定 sid → 零 redeliver", async () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId)]);
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		await dispatch(handlers, "agent_settled");
		expect(engine.redeliverSettlement).not.toHaveBeenCalled();

		const missing = setupLifecycle(fakeEngine(), OTHER_SESSION_ID);
		await dispatch(missing.handlers, "agent_settled");
		expect(missing.engine.redeliverSettlement).not.toHaveBeenCalled();

		const unbound = setupLifecycle(fakeEngine(), null);
		await dispatch(unbound.handlers, "agent_settled");
		expect(unbound.engine.redeliverSettlement).not.toHaveBeenCalled();
	});

	it("runs 目录异常（文件占据）→ 对账整体 catch 留痕不冒泡", async () => {
		mkdirSync(join(dataDir, "ext-sessions", ROOT_SESSION_ID, "workflow"), { recursive: true });
		writeFileSync(runsDir, "occupied", "utf8");
		const engine = fakeEngine();
		const { handlers } = setupLifecycle(engine);
		await expect(dispatch(handlers, "agent_settled")).resolves.toBeUndefined();
		expect(engine.redeliverSettlement).not.toHaveBeenCalled();
	});

	it("seed 的 runs 目录与 resolvePiWorkflowRunsDir 同源（布景自检）", () => {
		const runId = uniqueRunId();
		seedJournal(runId, [createdEvent(runId)]);
		expect(statSync(resolvePiWorkflowRunsDir(ROOT_SESSION_ID)).isDirectory()).toBe(true);
	});
});
