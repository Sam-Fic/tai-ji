/**
 * workflow2 生命周期装配回归锚：session 生命周期挂点的推送通道 / 清理链恢复。
 *
 * 覆盖（旧 workflow-events seam 删除后丢失的五项装配）：
 *   1. subagent 托盘 pusher 在 session_start（装配成功后）attach、两条 shutdown 分支 detach；
 *   2. journal 落盘监听（setJournalAppendListener）转发 reporter + run 域触发 workflow 托盘
 *      重推，reporter 故障隔离不阻断托盘；
 *   3. 非 reload shutdown 的清理链（service.dispose → 通道 detach → dialogQueue.rejectAll →
 *      shutdownInterruptAll → mainSessionId 解绑 + lastEngine 基线清理，各步失败隔离）；
 *   4. reload shutdown 只作废 pi 绑定 + detach 通道（不 dispose / rejectAll / 中断）；
 *   5. session_start 用 SessionLifecycleResult.lastEngine 播种 engine-awareness 基线。
 *
 * 隔离：assembleSession 走 deps seam 注入；pusher / reporter 用 fake 注入；
 * getSubagentService 经 core barrel mock 提供可控 fake（dispose / invalidatePiBinding）。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

// ── hoisted mocks ─────────────────────────────────────────────────────────────

const loggerSpies = vi.hoisted(() => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));

vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => loggerSpies,
}));

const coreState = vi.hoisted(() => ({
	service: null as { dispose(): void; invalidatePiBinding(reason: string): void } | null,
}));

vi.mock("@zhushanwen/subagent-core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@zhushanwen/subagent-core")>();
	return {
		...actual,
		getSubagentService: () => coreState.service,
	};
});

import { notifyJournalAppended, setJournalAppendListener } from "@zhushanwen/subagent-core";

import { getOrCreateDialogQueue, type SessionLifecycleResult } from "../../session-lifecycle.ts";
import { _resetWorkflow2AssemblyForTest, processSlot } from "../assembly-slot.ts";
import { getLastEngineBaseline, setLastEngineBaseline } from "../engine-baseline-state.ts";
import { requireMainSessionId } from "../engine-assembly.ts";
import { setupWorkflow2Lifecycle, type Workflow2LifecycleDeps } from "../lifecycle.ts";
import { detachWorkflow2Tray } from "../tray-widget.ts";

const SID = "01a26ff7-7cba-77c1-b1f8-8fcf7d103167";

type AnyHandler = (event: Record<string, unknown>, ctx?: ExtensionContext) => Promise<void> | void;

type FakePusher = { attach: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> };
type FakeReporter = {
	attachSession: ReturnType<typeof vi.fn>;
	detachSession: ReturnType<typeof vi.fn>;
	onJournalAppended: ReturnType<typeof vi.fn>;
};

function makeEngine() {
	return {
		markHealthy: vi.fn(),
		markUnhealthy: vi.fn(),
		interruptRun: vi.fn(async () => {}),
		activeRunIds: vi.fn(() => [] as string[]),
		redeliverSettlement: vi.fn(() => false),
		listSummaries: vi.fn(() => []),
		statusView: vi.fn(() => ({ steps: [] })),
	};
}

type FakeEngine = ReturnType<typeof makeEngine>;

function makeCtx(): { ctx: ExtensionContext; setWidget: ReturnType<typeof vi.fn>; notify: ReturnType<typeof vi.fn> } {
	const setWidget = vi.fn();
	const notify = vi.fn();
	const ctx = {
		cwd: process.env.TAIJI_AGENT_DATA_DIR ?? "",
		mode: "tui",
		sessionManager: { getSessionId: () => SID },
		ui: { notify, setWidget },
	} as unknown as ExtensionContext;
	return { ctx, setWidget, notify };
}

function setupHarness(options: {
	assembleSession?: Workflow2LifecycleDeps["assembleSession"];
	pusher?: FakePusher;
	reporter?: FakeReporter;
	engine?: FakeEngine;
} = {}): { handlers: Map<string, AnyHandler[]>; engine: FakeEngine; pusher: FakePusher; reporter: FakeReporter } {
	const handlers = new Map<string, AnyHandler[]>();
	const pi = {
		on: (event: string, handler: AnyHandler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		appendEntry: () => {},
		events: { emit: () => {}, on: () => {} },
	} as unknown as ExtensionAPI;
	const engine = options.engine ?? makeEngine();
	processSlot().assembly = { engine: engine as never, mainSessionId: undefined };
	const pusher = options.pusher ?? { attach: vi.fn(), detach: vi.fn() };
	const reporter =
		options.reporter ?? { attachSession: vi.fn(), detachSession: vi.fn(), onJournalAppended: vi.fn() };
	setupWorkflow2Lifecycle(pi, {
		assembleSession: options.assembleSession ?? (async () => undefined),
		trayWidgetPusher: pusher as never,
		journalReporter: reporter as never,
	});
	return { handlers, engine, pusher, reporter };
}

async function fire(
	handlers: Map<string, AnyHandler[]>,
	event: string,
	payload: Record<string, unknown>,
	ctx: ExtensionContext,
): Promise<void> {
	const list = handlers.get(event);
	if (list === undefined || list.length === 0) throw new Error(`${event} handler not registered`);
	for (const handler of list) await handler(payload, ctx);
}

async function flushMicrotask(): Promise<void> {
	await new Promise<void>((resolve) => queueMicrotask(resolve));
}

afterEach(() => {
	setJournalAppendListener(null);
	detachWorkflow2Tray();
	_resetWorkflow2AssemblyForTest();
	coreState.service = null;
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe("session_start 推送通道装配与 lastEngine 播种", () => {
	it("装配完成后 attach subagent 托盘 pusher + journal reporter；workflow 托盘 attach 仍存在；lastEngine 入基线", async () => {
		const order: string[] = [];
		const pusher: FakePusher = { attach: vi.fn(() => order.push("attach")), detach: vi.fn() };
		const reporter: FakeReporter = {
			attachSession: vi.fn(),
			detachSession: vi.fn(),
			onJournalAppended: vi.fn(),
		};
		const { ctx, setWidget } = makeCtx();
		const harness = setupHarness({
			pusher,
			reporter,
			assembleSession: async () => {
				order.push("assemble");
				return { sessionId: SID, lastEngine: "zcode" } as unknown as SessionLifecycleResult;
			},
		});

		await fire(harness.handlers, "session_start", { reason: "new" }, ctx);

		expect(reporter.attachSession).toHaveBeenCalledWith(ctx);
		expect(pusher.attach).toHaveBeenCalledWith(ctx);
		// attach 必须在 assembleSession（service 装配）完成之后（订阅 queries.onChange 需要 service）
		expect(order).toEqual(["assemble", "attach"]);
		expect(getLastEngineBaseline(SID)).toBe("zcode");

		// workflow 托盘 attach（原有装配位）仍生效：空投影推清屏帧到 viewId "workflow"
		await flushMicrotask();
		expect(setWidget).toHaveBeenCalledWith("workflow", undefined);
	});

	it("assembleSession 抛错 → 不 attach 托盘，后续会话启动（mainSessionId 绑定等）照常", async () => {
		const pusher: FakePusher = { attach: vi.fn(), detach: vi.fn() };
		const { ctx } = makeCtx();
		const harness = setupHarness({
			pusher,
			assembleSession: async () => {
				throw new Error("assembly boom");
			},
		});

		await fire(harness.handlers, "session_start", { reason: "new" }, ctx);

		expect(pusher.attach).not.toHaveBeenCalled();
		expect(requireMainSessionId()).toBe(SID);
	});
});

describe("journal 落盘监听接线（event-push-channel W-P1）", () => {
	it("转发 reporter.onJournalAppended；run 域触发 workflow 托盘重推；record 域不推；reporter 抛错隔离", async () => {
		const reporter: FakeReporter = {
			attachSession: vi.fn(),
			detachSession: vi.fn(),
			onJournalAppended: vi.fn(),
		};
		const { ctx, setWidget } = makeCtx();
		const harness = setupHarness({ reporter });
		await fire(harness.handlers, "session_start", { reason: "new" }, ctx);
		await flushMicrotask();
		setWidget.mockClear();

		notifyJournalAppended("run", "wf2-a", [{ seq: 1 }]);
		await flushMicrotask();
		expect(reporter.onJournalAppended).toHaveBeenCalledWith("run", "wf2-a", [{ seq: 1 }]);
		expect(setWidget).toHaveBeenCalledWith("workflow", undefined);

		setWidget.mockClear();
		notifyJournalAppended("record", "r-1", [{ seq: 2 }]);
		await flushMicrotask();
		expect(reporter.onJournalAppended).toHaveBeenLastCalledWith("record", "r-1", [{ seq: 2 }]);
		expect(setWidget).not.toHaveBeenCalled();

		// reporter 故障不得阻断托盘推送，也不得向落盘主链抛错
		reporter.onJournalAppended.mockImplementation(() => {
			throw new Error("reporter boom");
		});
		setWidget.mockClear();
		expect(() => notifyJournalAppended("run", "wf2-b", [{ seq: 3 }])).not.toThrow();
		await flushMicrotask();
		expect(setWidget).toHaveBeenCalledWith("workflow", undefined);
		expect(loggerSpies.warn).toHaveBeenCalledWith(expect.stringContaining("journal reporter dispatch failed"));
	});
});

describe("session_shutdown 清理链", () => {
	it("非 reload：dispose → 通道 detach → rejectAll → 中断 → 解绑 + 清基线；dispose 抛错不跳过后续", async () => {
		const pusher: FakePusher = { attach: vi.fn(), detach: vi.fn() };
		const reporter: FakeReporter = {
			attachSession: vi.fn(),
			detachSession: vi.fn(),
			onJournalAppended: vi.fn(),
		};
		const service = {
			dispose: vi.fn(() => {
				throw new Error("dispose boom");
			}),
			invalidatePiBinding: vi.fn(),
		};
		coreState.service = service;
		const engine = makeEngine();
		engine.activeRunIds = vi.fn(() => ["wf2-run-1"]);
		const { ctx } = makeCtx();
		const harness = setupHarness({ pusher, reporter, engine });
		await fire(harness.handlers, "session_start", { reason: "new" }, ctx);
		setLastEngineBaseline(SID, "zcode");
		const queue = getOrCreateDialogQueue();
		const rejectAll = vi.spyOn(queue, "rejectAll");

		await fire(harness.handlers, "session_shutdown", { reason: "quit" }, ctx);

		expect(service.dispose).toHaveBeenCalledTimes(1);
		expect(pusher.detach).toHaveBeenCalledTimes(1);
		expect(reporter.detachSession).toHaveBeenCalledTimes(1);
		expect(rejectAll).toHaveBeenCalledTimes(1);
		expect(engine.interruptRun).toHaveBeenCalledWith(SID, "wf2-run-1", "shutdown", expect.any(String));
		expect(service.invalidatePiBinding).not.toHaveBeenCalled();
		expect(() => requireMainSessionId()).toThrow();
		expect(getLastEngineBaseline(SID)).toBeUndefined();
		expect(loggerSpies.error).toHaveBeenCalledWith(
			expect.stringContaining("SubagentService.dispose failed"),
			expect.anything(),
		);
	});

	it("reload：invalidatePiBinding + 通道 detach；不 dispose / rejectAll / 中断，mainSessionId 保留", async () => {
		const pusher: FakePusher = { attach: vi.fn(), detach: vi.fn() };
		const reporter: FakeReporter = {
			attachSession: vi.fn(),
			detachSession: vi.fn(),
			onJournalAppended: vi.fn(),
		};
		const service = { dispose: vi.fn(), invalidatePiBinding: vi.fn() };
		coreState.service = service;
		const engine = makeEngine();
		engine.activeRunIds = vi.fn(() => ["wf2-run-1"]);
		const { ctx } = makeCtx();
		const harness = setupHarness({ pusher, reporter, engine });
		await fire(harness.handlers, "session_start", { reason: "new" }, ctx);
		setLastEngineBaseline(SID, "zcode");
		const queue = getOrCreateDialogQueue();
		const rejectAll = vi.spyOn(queue, "rejectAll");
		// startup_sweep 可能收编同数据目录下其它用例遗留的 running run；reload 断言只看关闭自身调用。
		engine.interruptRun.mockClear();
		engine.activeRunIds.mockClear();

		await fire(harness.handlers, "session_shutdown", { reason: "reload" }, ctx);

		expect(service.invalidatePiBinding).toHaveBeenCalledWith("session replacement (reload)");
		expect(pusher.detach).toHaveBeenCalledTimes(1);
		expect(reporter.detachSession).toHaveBeenCalledTimes(1);
		expect(service.dispose).not.toHaveBeenCalled();
		expect(rejectAll).not.toHaveBeenCalled();
		expect(engine.activeRunIds).not.toHaveBeenCalled();
		expect(engine.interruptRun).not.toHaveBeenCalled();
		expect(requireMainSessionId()).toBe(SID);
	});
});
