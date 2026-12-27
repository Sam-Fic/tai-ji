// session-start-recovery.test.ts — 重启收尾路径（notify-once D7③ / U4）。
// 断言范围：活跃 type 'session' register 重开 watch（入参 = entry id 即 notifyId）/
// 类型过滤（workflow 与已注销条目不触碰）/ 覆盖序（W1 悬置被 W2 覆盖后该 entry 恰一次
// unregister、后续 entry 不受阻塞——每 entry 独立 handler 禁串行 await）/
// 收尾路径 label 降级源 = register 三键 name。
// 另含同族（completion-signal-delivery D8② 三入口同构）切回边沿订阅装配锁：
// 自 notify-reconcile-resume-edge.test.ts 并入——编排本体在 notify-reconcile.test.ts
// 直测，此处只锁 extension load 装配接线面。
// pi/ctx 装配、respondWatch、flushMicrotasks 走共享 harness（helpers/extension-harness.ts）；
// watch-only select（非 watch action 即抛）为本文件域行为，留在本地。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELIVERY_PORT_SLOT_KEY } from "@zhushanwen/pi-notify/delivery-port";
import {
	flushMicrotasks,
	makeRespondWatch,
	mountExtension,
	type ExtensionHarness,
	type WatchInvocation,
} from "./helpers/extension-harness.ts";

// pi-delivery-port 进程级槽（recordManagedNotify 的投递观测点——unified-delivery 波 2）。
const PORT_SLOT_KEY = DELIVERY_PORT_SLOT_KEY;

interface Harness extends ExtensionHarness {
	watches: WatchInvocation[];
	respondWatch(index: number, value: unknown): void;
}

const E1 = "sm-aaaaaaaa-0000-4000-8000-000000000001";
const E2 = "sm-bbbbbbbb-0000-4000-8000-000000000002";
const E3 = "sm-cccccccc-0000-4000-8000-000000000003";
const WF = "wf-run-1";

function staleEntries(): unknown[] {
	return [
		{ customType: "pending:register", data: { id: E1, type: "session", name: "Alpha", registeredAt: 1, sessionId: "parent-1" } },
		{ customType: "pending:register", data: { id: E2, type: "session", name: "Beta", registeredAt: 2, sessionId: "parent-1" } },
		// workflow 类型归 core 对账 sweep，收尾路径不得触碰
		{ customType: "pending:register", data: { id: WF, type: "workflow", name: "run-1" } },
		// 已注销（差集净空）→ 不重开
		{ customType: "pending:register", data: { id: E3, type: "session", name: "Gamma", registeredAt: 3, sessionId: "parent-1" } },
		{ customType: "pending:unregister", data: { id: E3, reason: "completed", status: "completed" } },
	];
}

function createHarness(entries: unknown[]): Harness {
	const watches: WatchInvocation[] = [];
	const selectMock = vi.fn((_marker: unknown, args: unknown[], _opts?: unknown) => {
		const payload = JSON.parse((args as string[])[0]) as {
			action: string;
			params: Record<string, unknown>;
		};
		if (payload.action !== "watch") throw new Error(`unexpected action ${payload.action}`);
		return new Promise((resolve) => {
			watches.push({ notifyId: String(payload.params.notifyId), resolve });
		});
	});
	return {
		...mountExtension(selectMock, entries),
		watches,
		respondWatch: makeRespondWatch(watches),
	};
}

function unregistersOf(h: Harness): Array<[string, unknown]> {
	return h.emitted
		.filter((e) => e.event === "pending:unregister")
		.map((e) => [String(e.data.id), e.data.reason]);
}

/** 单条 session register 的收尾路径驱动（fail-closed / label 降级两用例共用前置）：
 * 开表（session_start）→ 排干微任务 → 应答首个 watch → 再排干 */
async function startSingleEntrySession(respondValue: unknown): Promise<Harness> {
	const h = createHarness([
		{ customType: "pending:register", data: { id: E1, type: "session", name: "Alpha", registeredAt: 1, sessionId: "parent-1" } },
	]);
	h.handlers.session_start({ type: "session_start" }, h.ctx);
	await flushMicrotasks();
	h.respondWatch(0, respondValue);
	await flushMicrotasks();
	return h;
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
	Reflect.deleteProperty(globalThis, PORT_SLOT_KEY);
});

describe("session_start 重启收尾路径（D7③）", () => {
	it("重开 watch 覆盖序：W1 悬置被 W2 覆盖后该 entry 恰一次 unregister，且后续 entry 不受阻塞", async () => {
		const h = createHarness(staleEntries());
		expect(h.handlers.session_start).toBeTypeOf("function");

		// 第一次 session_start：E1 的 watch 永挂（模拟被后续 W2 覆盖 / runtime 只应答最新槽），
		// E2 仍须立刻开表——串行 await 链（先等 E1 再开 E2）在此必挂死
		h.handlers.session_start({ type: "session_start" }, h.ctx);
		await flushMicrotasks();
		expect(h.watches.map((w) => w.notifyId)).toEqual([E1, E2]);

		// E2 先应答 orphaned（杀父路径，触发器②批量转移先行）→ 即时静默 unregister
		h.respondWatch(1, JSON.stringify({ reason: "orphaned", sessionId: "child-b" }));
		await flushMicrotasks();
		expect(unregistersOf(h)).toEqual([[E2, "orphaned"]]);

		// 第二次 session_start（如 /resume 再触发）：E1 的 W2 到达并获应答——
		// W1 悬置全程未 resolve，恰一次 unregister 由「单槽只应答最新 + 写侧差集幂等」保证
		h.handlers.session_start({ type: "session_start" }, h.ctx);
		await flushMicrotasks();
		expect(h.watches).toHaveLength(4);
		expect(h.watches[2].notifyId).toBe(E1);
		h.respondWatch(2, JSON.stringify({ reason: "cancelled" }));
		await flushMicrotasks();
		await vi.advanceTimersByTimeAsync(50);

		// E1 恰一次、E2 恰一次（第二次的 watch 不再应答 → 不重复注销）
		expect(unregistersOf(h).sort()).toEqual(
			[
				[E1, "cancelled"],
				[E2, "orphaned"],
			].sort(),
		);
		// workflow / 已注销条目全程未触碰
		const watchedIds = h.watches.map((w) => w.notifyId);
		expect(watchedIds).not.toContain(WF);
		expect(watchedIds).not.toContain(E3);
	});

	it("runtime 已重启查无 claim → fail-closed 'cancelled' 路径：静默注销（活跃集回归基线）", async () => {
		const h = await startSingleEntrySession(JSON.stringify({ reason: "cancelled" }));
		expect(unregistersOf(h)).toEqual([[E1, "cancelled"]]);
	});

	it("收尾路径 label 降级源 = register 三键 name（D9 label 两路径的恢复路径）", async () => {
		const delivered: Array<{ id?: string; content: string }> = [];
		Reflect.set(globalThis, PORT_SLOT_KEY, {
			proxy: {
				deliver: (envelope: { id?: string; payload: { content: string } }) => {
					delivered.push({ id: envelope.id, content: envelope.payload.content });
					return { kind: "accepted", id: envelope.id ?? "gen-id" };
				},
				flush: () => {},
			},
		});
		const h = await startSingleEntrySession(
			JSON.stringify({ reason: "completed", sessionId: "child-x", settleSeq: 1, fulfillsN: 1 }),
		);
		await vi.advanceTimersByTimeAsync(50);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.content).toContain('Managed session "Alpha" (child-x)');
		Reflect.deleteProperty(globalThis, PORT_SLOT_KEY);
	});
});

// ── 切回边沿订阅装配（D8② 入口③，U2 修复；自 notify-reconcile-resume-edge.test.ts 并入）──
// extension load 装配期经 pi-delivery-port 进程级注册槽订阅切回派发——漏挂 =
// 「进程存活 + rejected + 用户切走再切回」场景补投不触发的缺陷形态（入口①②
// 在该场景不可达：切回不重发 session_start、无新回合则 agent_settled 不达）。
// 观察点：mock ./notify-reconcile.ts 的 runNotifyReconcileMaintenance（编排本体
// 行为在 notify-reconcile.test.ts 直测权威，本段只锁装配接线面）——default
// export 执行后 dispatchResumeReconcile（真实槽）应驱动本域闭包以 reason="resume"
// 调编排，且 deps 的 entries / sessionFile 从派发 ctx 现读。

const { reconcileMock } = vi.hoisted(() => ({
	reconcileMock: vi.fn(() => ({ replayed: 0, portAbsent: false })),
}));

vi.mock("../notify-reconcile.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../notify-reconcile.ts")>();
	return { ...actual, runNotifyReconcileMaintenance: reconcileMock };
});

import {
	_resetResumeReconcileForTest,
	dispatchResumeReconcile,
	type ResumeReconcileContext,
} from "@zhushanwen/pi-notify/delivery-port";
import registerExtension from "../index.ts";

function makeMockPi() {
	return {
		registerTool: vi.fn(),
		on: vi.fn(),
		appendEntry: vi.fn(),
	} as never;
}

function makeEdgeCtx(): ResumeReconcileContext {
	return {
		sessionManager: {
			getEntries: () => [{ customType: "pending:register", data: { id: "sm-r1", type: "session", name: "worker" } }],
			getSessionFile: () => "/sessions/edge.jsonl",
			getSessionId: () => "sess-edge",
		},
	};
}

describe("切回边沿订阅装配（D8② 入口③，U2 修复）", () => {
	beforeEach(() => {
		_resetResumeReconcileForTest();
		reconcileMock.mockClear();
	});

	afterEach(() => {
		_resetResumeReconcileForTest();
	});

	it("extension load 后切回派发 → 本域对账闭包以 reason=resume 调编排", () => {
		registerExtension(makeMockPi());
		const ctx = makeEdgeCtx();

		const failures = dispatchResumeReconcile(ctx);

		expect(failures).toEqual([]);
		expect(reconcileMock).toHaveBeenCalledTimes(1);
		const deps = reconcileMock.mock.calls[0][0] as { reason: string };
		expect(deps.reason).toBe("resume");
	});

	it("重复 load（同进程 session 替换形态）覆盖旧订阅：派发只打新闭包一次（无死 handler 双派发）", () => {
		registerExtension(makeMockPi());
		registerExtension(makeMockPi());

		expect(dispatchResumeReconcile(makeEdgeCtx())).toEqual([]);
		expect(reconcileMock).toHaveBeenCalledTimes(1);
	});

	it("未 load 本扩展时空槽派发零调用（扩展禁用形态，缺席语义非错误）", () => {
		expect(dispatchResumeReconcile(makeEdgeCtx())).toEqual([]);
		expect(reconcileMock).not.toHaveBeenCalled();
	});
});
