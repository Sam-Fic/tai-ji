// src/__tests__/notify.test.ts —— M3 通知入账单元（unified-delivery 波 3；投递统一化
// 设计的现行登记处 = ADR-0074 与 docs/CONTEXT.md「统一投递（unified delivery，v3）」段）：
// register emit 形态（数据流 ⑤）/ exit 边沿入账（⑧⑨，含 killed 零投递零入账）/
// port.deliver 接线（id=taskId、details 业务字段保持 + deliveryId 追加）/
// port 缺席降级直发（缺席语义，登记处见文件头）/ 通知文案 / D17 pi 引用刷新（兜底通路）/
// 收殓路径（process-exit 不经主路径，零投递零入账——对账承接）
//
// 主路径补投退役的丢失覆盖对位（D3 裁决 1，测试注释级）：
//  - 「投递 throw」→ port 内核 retain 留账，settled / compaction 边沿与 session_start
//    差集重放重投（delivery-port 包测试锁定）；
//  - 「受理后未落盘即崩溃」→ 受理即已落盘（outbox appendEntry 先于受理；persist 失败
//    = rejected 未受理）——落盘后的崩溃由 outbox 差集重放覆盖（delivery-port 的
//    delivery-log.test / delivery-port.test 重启用例锁定）；
//  - 「进程死亡收殓终态（process-exit / orphaned）」→ 无 outbox 条目，重放无从覆盖，
//    由对账路径补投（pending-reconcile.test.ts 锁定）；
//  - rejected（本文件「rejected by delivery port」用例组）= 幂等键未登记、无 outbox
//    ——处置阶梯①（completion-signal-delivery D1/D7）：warn 留痕 + 立即单次重提原
//    envelope（RL10：deliver 计数恰 2、无定时器无重试队列）；重提未恢复的形态由对账
//    边沿事实判据兜底（warn 文案含 recovered by reconcile fallback——RL9/RL11）。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CompatContractViolation } from "@zhushanwen/extension-protocol/contracts";
import { killProcessTree } from "@zhushanwen/extension-protocol/background-task";
import {
	_resetDeliveryPortForTest,
	bindDeliveryPort,
	type DeliveryPortHost,
} from "@zhushanwen/pi-notify/delivery-port";
import {
	BACKGROUND_BASH_CUSTOM_TYPE,
	buildNotificationContent,
	buildNotifyDetails,
	emitPendingRegister,
	handleTaskExit,
	refreshPiReference,
	resetNotifyForTest,
	toPendingReason,
} from "../background/notify.ts";
import { setOnTaskExit } from "../background/exit-collector.ts";
import { spawnBackgroundTask } from "../background/spawn-background.ts";
import {
	clearTaskStoreForTest,
	getActiveTasks,
	getTask,
	markKillingIntent,
	registerSpawnedTask,
} from "../background/task-store.ts";
import type { BackgroundTask } from "../background/types.ts";

vi.setConfig({ testTimeout: 20000 });

const { moduleLoggerMock } = vi.hoisted(() => ({
	moduleLoggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
	getLogger: () => moduleLoggerMock,
}));

const DATA_DIR = mkdtempSync(join(tmpdir(), "bte-notify-"));
const SESSION_ID = "sess-notify";

interface MockPi {
	events: { emit: ReturnType<typeof vi.fn> };
	sendMessage: ReturnType<typeof vi.fn>;
	appendEntry: ReturnType<typeof vi.fn>;
}

function createMockPi(): MockPi {
	return { events: { emit: vi.fn() }, sendMessage: vi.fn(), appendEntry: vi.fn() };
}

function attach(pi: MockPi): void {
	refreshPiReference(pi as unknown as ExtensionAPI);
}

/** port 宿主 mock（结构满足 DeliveryPortHost；idle 恒真 = 提交即注入，免缓冲挂起）。 */
function createPortHost(overrides: Partial<DeliveryPortHost> = {}): DeliveryPortHost & {
	appendEntry: ReturnType<typeof vi.fn>;
	sendMessage: ReturnType<typeof vi.fn>;
} {
	return {
		appendEntry: vi.fn(),
		readSessionEntries: () => [],
		sessionId: () => SESSION_ID,
		isIdle: () => true,
		sendMessage: vi.fn(),
		onMessageEnd: vi.fn(() => () => {}),
		onAgentSettled: vi.fn(() => () => {}),
		onSessionBeforeCompact: vi.fn(() => () => {}),
		onSessionCompact: vi.fn(() => () => {}),
		onSessionCompactFailed: vi.fn(() => () => {}),
		hasRunningBackground: () => false,
		logger: { warn: vi.fn(), debug: vi.fn() },
		...overrides,
	};
}

/** 装配进程级端口（主路径用例前置；afterEach 统一复位）。 */
function attachPort(host = createPortHost()): typeof host {
	bindDeliveryPort(host);
	return host;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 真实子进程链（spawn+exec+sleep+exit）满载下延迟不可预估，deadline 放宽到 10s。
 */
const POLL_DEADLINE_MS = 10_000;

/**
 * 等待直到期望状态出现或超时：exit 事件边沿（真实 ChildProcess exit 监听）负责
 * 推进状态机——固定 sleep 后单次断言是满载 flake 源，等状态而非猜时刻。
 */
async function pollUntilTicked(check: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + POLL_DEADLINE_MS;
	for (;;) {
		if (check()) return;
		if (Date.now() > deadline) {
			throw new Error(`timed out after ${POLL_DEADLINE_MS}ms waiting for ${what}`);
		}
		await sleep(25);
	}
}

function spawnBg(command: string) {
	return spawnBackgroundTask({
		command,
		cwd: process.cwd(),
		dataDir: DATA_DIR,
		sessionId: SESSION_ID,
	});
}

/** 构造终态条目直调 handleTaskExit（通知行为单元，不经真实 exit 边沿时序）。 */
function finalizedTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
	return {
		taskId: "bt-1700000000-test01",
		pid: 4321,
		command: "pnpm test",
		outputFile: "/tmp/out/bt-1700000000-test01.log",
		registryPath: "/tmp/out/registry.json",
		startedAt: 1_700_000_000_000,
		state: "exited",
		ownerPiPid: process.pid,
		sessionId: SESSION_ID,
		exitCode: 0,
		reason: "natural",
		endedAt: 1_700_000_192_000,
		durationMs: 192_000,
		tailSummary: "Tests: 42 passed",
		...overrides,
	};
}

/**
 * 把终态条目登记进单例表并返回（处置事实写在单例表条目上——冷造条目不入表时
 * markResultSettled 返回 undefined，测试就测不到写入点）。
 */
function registerFinalizedEntry(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
	const task = finalizedTask(overrides);
	registerSpawnedTask(task);
	return task;
}

/** port 注入消息（host.sendMessage 首参——deliveryId 追加断言入口）。 */
function portSentMessage(
	host: ReturnType<typeof createPortHost>,
): { customType: string; content: string; display: boolean; details: Record<string, unknown> } {
	const [message] = host.sendMessage.mock.calls[0] as [
		{ customType: string; content: string; display: boolean; details: Record<string, unknown> },
		unknown,
	];
	return message;
}

function killLeftoverTasks(): void {
	for (const task of getActiveTasks()) {
		try {
			process.kill(-task.pid, "SIGKILL");
		} catch {
			try {
				process.kill(task.pid, "SIGKILL");
			} catch {
				// already dead
			}
		}
	}
}

afterEach(() => {
	killLeftoverTasks();
	clearTaskStoreForTest();
	setOnTaskExit(undefined);
	resetNotifyForTest();
	_resetDeliveryPortForTest();
	vi.restoreAllMocks();
});

describe("register emit (data flow ⑤)", () => {
	it("emits pending:register {id, type:'bash', name} with NO expiresAt key after successful spawn", () => {
		const pi = createMockPi();
		attach(pi);
		const spawned = spawnBg("sleep 0.1 && echo hi");
		if (!spawned.ok) throw new Error(spawned.error);

		expect(pi.events.emit).toHaveBeenCalledWith("pending:register", {
			id: spawned.task.taskId,
			type: "bash",
			name: "sleep 0.1 && echo hi",
		});
		// process 档（D16）：emit 不携带 expiresAt——键级断言防字段悄悄混入
		const payload = pi.events.emit.mock.calls.find((c) => c[0] === "pending:register")?.[1] as Record<
			string,
			unknown
		>;
		expect(Object.keys(payload)).not.toContain("expiresAt");
	});

	it("truncates name to 80 chars + ellipsis for long commands", () => {
		const pi = createMockPi();
		attach(pi);
		const longCommand = `echo ${"x".repeat(200)}`;
		const spawned = spawnBg(longCommand);
		if (!spawned.ok) throw new Error(spawned.error);

		const payload = pi.events.emit.mock.calls.find((c) => c[0] === "pending:register")?.[1] as {
			name: string;
		};
		expect(payload.name).toBe(`${longCommand.slice(0, 80)}…`);
		expect(payload.name.length).toBe(81);
	});

	it("skips emit silently (no throw) when pi reference is not attached", () => {
		resetNotifyForTest();
		const spawned = spawnBg("echo hi");
		// 引用未注入（测试/极早期窗口）：emit 通路 no-op，spawn 本体不受影响
		expect(spawned.ok).toBe(true);
	});

	it("[pending-hold] detached task (blocking:false) skips pending:register emit entirely", () => {
		const pi = createMockPi();
		attach(pi);
		const spawned = spawnBackgroundTask({
			command: "pnpm run dev",
			cwd: process.cwd(),
			dataDir: DATA_DIR,
			sessionId: SESSION_ID,
			blocking: false,
		});
		if (!spawned.ok) throw new Error(spawned.error);

		// detached = 不进 pending 体系：无 register emit（引擎收割门不计数），
		// spawn 本体照常（task_id / registry / bash_output 管理面不受影响）
		expect(spawned.task.blocking).toBe(false);
		expect(pi.events.emit).not.toHaveBeenCalledWith("pending:register", expect.anything());
	});
});

// ── [pending-hold] detached 任务：exit 边沿跳过 pending/通知层（register 侧未登记，
//    unregister 无意义、完成通知无消费者；bash_output 管理面照常）──

describe("detached task exit edge (pending-hold)", () => {
	it("handleTaskExit on blocking:false task: no unregister emit, no port submission, no injection", () => {
		const host = attachPort();
		handleTaskExit(finalizedTask({ blocking: false }));

		// detached = exit 边沿跳过通知层：不投注入，不写 entry
		expect(host.appendEntry.mock.calls).toEqual([]);
		expect(host.sendMessage.mock.calls).toEqual([]);
	});
});

describe("exit-edge notification via delivery port (⑧⑨, unified-delivery wave 3)", () => {
	it("natural exit 0: port.deliver id=taskId — outbox before accept + steered injection with deliveryId appended", async () => {
		const host = attachPort();
		setOnTaskExit(handleTaskExit);
		const spawned = spawnBg("sleep 0.1 && echo done");
		if (!spawned.ok) throw new Error(spawned.error);
		const { task } = spawned;

		// 等到 exit 边沿收尾（handleTaskExit 同步完成 unregister emit + port.deliver 入账）
		await pollUntilTicked(
			() => host.sendMessage.mock.calls.length > 0,
			"port injection (background-bash notify)",
		);

		// 受理前落盘（outbox 投递日志；payload.details = 业务原样，无 deliveryId）
		expect(host.appendEntry).toHaveBeenCalledWith(
			"delivery-port-outbox",
			expect.objectContaining({
				v: 2,
				id: task.taskId,
				timing: "steer",
				payload: expect.objectContaining({
					kind: "custom",
					customType: BACKGROUND_BASH_CUSTOM_TYPE,
					display: true,
					details: expect.objectContaining({ taskId: task.taskId }),
				}),
			}),
		);
		// 直达唯一队列：steer 档注入形态与直发一致
		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = host.sendMessage.mock.calls[0] as [
			{ customType: string; content: string; display: boolean; details: Record<string, unknown> },
			{ deliverAs: string; triggerTurn: boolean },
		];
		expect(message.customType).toBe(BACKGROUND_BASH_CUSTOM_TYPE);
		expect(message.display).toBe(true);
		expect(message.content).toContain(task.taskId);
		expect(message.content).toContain("exit 0");
		expect(message.content).toContain("done"); // tail 摘要
		expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
		// details 业务字段与终态条目逐字段一致（非 fixture 常量）+ deliveryId 追加
		const finalizedEntry = getTask(task.taskId);
		expect(message.details).toMatchObject({
			taskId: task.taskId,
			command: "sleep 0.1 && echo done",
			endReason: "natural",
			exitCode: 0,
			durationMs: finalizedEntry?.durationMs,
		});
		expect(message.details.deliveryId).toBe(task.taskId);
	});

	it("killed: emits unregister 'cancelled' but ZERO port submission (no outbox, no injection — silent rule)", async () => {
		const host = attachPort();
		setOnTaskExit(handleTaskExit);
		const spawned = spawnBg("sleep 60");
		if (!spawned.ok) throw new Error(spawned.error);
		const { task } = spawned;

		markKillingIntent(task.taskId, "killed");
		killProcessTree(task.pid);
		await pollUntilTicked(() => getTask(task.taskId)?.reason === "killed", "reason=killed finalization");

		expect(getTask(task.taskId)?.reason).toBe("killed");
		// kill 调用方就在当前 turn 等结果（result 类 silent，老能力映射 #10）：
		// 零入账（无 outbox）零注入，emit unregister 照常（pending 观测点收尾）
		expect(host.appendEntry).not.toHaveBeenCalledWith("delivery-port-outbox", expect.anything());
		expect(host.sendMessage).not.toHaveBeenCalled();
	});

	it("timeout: still notifies via port with 'timed out' content", () => {
		const host = attachPort();
		handleTaskExit(finalizedTask({ reason: "timeout", exitCode: null, durationMs: 15000 }));

		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		const message = portSentMessage(host);
		expect(message.content).toContain("timed out");
		expect(message.details).toMatchObject({ endReason: "timeout", exitCode: null });
	});

	it("natural nonzero exit: content marks failure, details endReason stays 'natural'", () => {
		const host = attachPort();
		handleTaskExit(finalizedTask({ exitCode: 3, durationMs: 5000 }));

		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		const message = portSentMessage(host);
		expect(message.content).toContain("failed (exit 3,");
		expect(message.details).toMatchObject({ taskId: "bt-1700000000-test01", endReason: "natural", exitCode: 3 });
	});

	it("rejected then transient recovery: single immediate re-delivery succeeds (D1 ladder ①, RL10 count = 2)", () => {
		const host = attachPort(
			createPortHost({
				appendEntry: vi.fn().mockImplementationOnce(() => {
					throw new Error("session file unwritable");
				}),
			}),
		);

		expect(() => handleTaskExit(finalizedTask())).not.toThrow();
		// 原始尝试 1 + 单次重提 1 = 恰 2（重提受理成功 → 注入恰 1 条，无第三次投递）
		expect(host.appendEntry).toHaveBeenCalledTimes(2);
		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		// 首败 warn 留痕（修复信号）+ 恢复指引——文案不再宣称 lost（RL9）
		expect(moduleLoggerMock.warn).toHaveBeenCalledWith(
			"background task notify rejected by delivery port; retrying once via re-acquired port, recovered by reconcile fallback if the retry fails too",
			{ detail: { taskId: "bt-1700000000-test01", reason: "persist-failed" } },
		);
	});

	it("retry also rejected: single retry spent, no third attempt, no timers, no retry queue (RL10/RL11)", () => {
		vi.useFakeTimers();
		try {
			// 上一用例的 warn 历史经 afterEach restoreAllMocks 不清普通 vi.fn——本断言
			// 计数敏感，用例内显式清历史
			moduleLoggerMock.warn.mockClear();
			const host = attachPort(
				createPortHost({
					appendEntry: vi.fn(() => {
						throw new Error("session file unwritable");
					}),
				}),
			);

			expect(() => handleTaskExit(finalizedTask())).not.toThrow();
			// RL10：原始 1 + 单次重提 1 = 恰 2；无循环（第三次投递即红）、无定时器句柄、
			// 无重试队列残留（ADR-0122 红线——单次重提是一次投递尝试的收尾动作）
			expect(host.appendEntry).toHaveBeenCalledTimes(2);
			expect(host.sendMessage).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
			// RL11：连续 rejected → 生产方 warn 留痕产出且含恢复动作指引，无静默重试。
			// 计数按生产方首参前缀过滤（port 侧 persist-failed warn 同栈落同一 mock
			// logger——那不是生产方处置，不计入本断言）
			const productionWarns = moduleLoggerMock.warn.mock.calls.filter((call) =>
				(call[0] as string).startsWith("background task notify"),
			);
			expect(productionWarns).toHaveLength(2);
			const messages = productionWarns.map((call) => call[0] as string);
			expect(messages[0]).toContain("recovered by reconcile fallback");
			expect(messages[1]).toContain("recovered by reconcile fallback");
			expect(messages[1]).toContain("single retry spent");
		} finally {
			vi.useRealTimers();
		}
	});

	it("re-acquire returns undefined (assembly absent window): stop, warn, no direct-send fallback (RL10 stop slot)", () => {
		const pi = createMockPi();
		attach(pi);
		let cleared = false;
		const host = attachPort(
			createPortHost({
				appendEntry: vi.fn(() => {
					if (!cleared) {
						cleared = true;
						// 首败落盘瞬间槽被清（模拟重提时装配缺席窗）
						_resetDeliveryPortForTest();
					}
					throw new Error("session file unwritable");
				}),
			}),
		);

		expect(() => handleTaskExit(finalizedTask())).not.toThrow();
		// 恰 1 次投递尝试（重取到 undefined 即停——单次语义的两处停止位之一）
		expect(host.appendEntry).toHaveBeenCalledTimes(1);
		expect(host.sendMessage).not.toHaveBeenCalled();
		// 不扩直发兜底：缺席直发只属主路径缺席形态，重提路径的恢复通道 = 对账边沿
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(moduleLoggerMock.warn).toHaveBeenCalledWith(
			"background task notify retry skipped: delivery port absent on re-acquire; recovered by reconcile fallback",
			{ detail: { taskId: "bt-1700000000-test01" } },
		);
	});
});

describe("delivery fact on completion notification (N1: delivered == collected)", () => {
	it("port.accepted: the delivered notification settles the result face (gate leg clears)", () => {
		const host = attachPort();
		const task = registerFinalizedEntry({ taskId: "bt-n1-accepted", exitCode: 1 });

		handleTaskExit(task);

		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		// 通知本体已带命令/退出码/尾部输出 → 结果确实到模型手里
		expect(getTask(task.taskId)?.resultSettledAt).toBeTypeOf("number");
	});

	it("port.swallowed (idempotent hit): still the same notification delivery, so still settled", () => {
		const host = attachPort();
		const task = registerFinalizedEntry({ taskId: "bt-n1-swallowed", exitCode: 0 });

		handleTaskExit(task);
		handleTaskExit(task);

		// 第二次走幂等吞分支（同 taskId 已受理），不再注入但处置事实仍在
		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		expect(getTask(task.taskId)?.resultSettledAt).toBeTypeOf("number");
	});

	it("port.rejected (both attempts): delivery failed → result face stays unsettled", () => {
		const host = attachPort(
			createPortHost({
				appendEntry: vi.fn(() => {
					throw new Error("session file unwritable");
				}),
			}),
		);
		const task = registerFinalizedEntry({ taskId: "bt-n1-rejected", exitCode: 1 });

		handleTaskExit(task);

		expect(host.sendMessage).not.toHaveBeenCalled();
		// 结果没到手 → 门禁继续拦住（rejected 不是收取，只有送达才是）
		expect(getTask(task.taskId)?.resultSettledAt).toBeUndefined();
	});

	it("direct-send fallback (port absent) settles only when sendMessage returns", () => {
		const pi = createMockPi();
		attach(pi);
		const settledTask = registerFinalizedEntry({ taskId: "bt-n1-direct-ok" });

		handleTaskExit(settledTask);

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(getTask(settledTask.taskId)?.resultSettledAt).toBeTypeOf("number");

		// 兜底 throw（旧 bus 已 dispose 窗口）→ 没送达 → 不写处置事实
		pi.sendMessage.mockImplementationOnce(() => {
			throw new Error("stale bus");
		});
		const failedTask = registerFinalizedEntry({ taskId: "bt-n1-direct-throw" });
		handleTaskExit(failedTask);

		expect(getTask(failedTask.taskId)?.resultSettledAt).toBeUndefined();
	});

	it("killed tasks never notify and never settle by notification (single-point rule intact)", () => {
		const host = attachPort();
		const task = registerFinalizedEntry({ taskId: "bt-n1-killed", reason: "killed", exitCode: null });

		handleTaskExit(task);

		expect(host.sendMessage).not.toHaveBeenCalled();
		expect(getTask(task.taskId)?.resultSettledAt).toBeUndefined();
	});
});

describe("port-absent fallback (assembly anomaly window, absence semantics)", () => {
	it("port absent: direct steer fallback with exact params (at-most-once registered degradation)", () => {
		const pi = createMockPi();
		attach(pi);
		handleTaskExit(finalizedTask());

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = pi.sendMessage.mock.calls[0] as [
			{ customType: string; content: string; display: boolean; details: Record<string, unknown> },
			{ deliverAs: string; triggerTurn: boolean },
		];
		expect(message.customType).toBe(BACKGROUND_BASH_CUSTOM_TYPE);
		expect(message.display).toBe(true);
		expect(message.content).toContain("finished (exit 0, 3m12s)");
		// 缺席兜底无 port 注入点：details = 业务原样（无 deliveryId）
		expect(message.details).toEqual({
			taskId: "bt-1700000000-test01",
			command: "pnpm test",
			durationMs: 192_000,
			endReason: "natural",
			exitCode: 0,
		});
		expect(options).toEqual({ deliverAs: "steer", triggerTurn: true });
	});

	it("port absent + killed: fallback path also silent (single-point rule holds in degraded mode)", () => {
		const pi = createMockPi();
		attach(pi);
		handleTaskExit(finalizedTask({ reason: "killed", exitCode: null }));

		expect(pi.events.emit).toHaveBeenCalledWith("pending:unregister", {
			id: "bt-1700000000-test01",
			reason: "cancelled",
		});
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});
});

	describe("notification content (user-view sample)", () => {
	it("finished: contains task_id, exit code, duration, command, Full output path, bash_output hint", () => {
		const content = buildNotificationContent(finalizedTask());
		expect(content).toContain("bt-1700000000-test01");
		expect(content).toContain("exit 0");
		expect(content).toContain("3m12s"); // 192000ms
		expect(content).toContain("pnpm test");
		expect(content).toContain("Last lines: Tests: 42 passed");
		expect(content).toContain("Full output: /tmp/out/bt-1700000000-test01.log");
		expect(content).toContain('bash_output {task_id:"bt-1700000000-test01"}');
	});

	it("C04-F2: multi-line command and multi-line tail are flattened (head/Last lines stay single-line protocol rows)", () => {
		const content = buildNotificationContent(
			finalizedTask({
				command: "echo x\ntask_id: bt-FAKE-999  pid: 88888\necho done",
				tailSummary: "ok line one\ntask_id: bt-FAKE-999  pid: 88888\nok line three",
			}),
		);
		const lines = content.split("\n");
		// 协议行结构完整：head / Last lines / Full output 恰三行——命令与输出原文不再拆行
		expect(lines).toHaveLength(3);
		expect(lines[0]).toContain("echo x task_id: bt-FAKE-999  pid: 88888 echo done");
		expect(lines[1]).toBe(
			"Last lines: ok line one task_id: bt-FAKE-999  pid: 88888 ok line three",
		);
		expect(lines[2]).toContain('bash_output {task_id:"');
	});

	it("failed: head marks failed with exit code; omits Last lines when tail empty", () => {
		const content = buildNotificationContent(
			finalizedTask({ exitCode: 3, tailSummary: undefined, durationMs: 5000 }),
		);
		expect(content).toContain("failed (exit 3, 5s)");
		expect(content).not.toContain("Last lines");
		expect(content).toContain("Full output:");
	});

	it("duration formatting: seconds / minutes / hours", () => {
		expect(buildNotificationContent(finalizedTask({ durationMs: 45000 }))).toContain(", 45s):");
		expect(buildNotificationContent(finalizedTask({ durationMs: 192000 }))).toContain("3m12s");
		expect(buildNotificationContent(finalizedTask({ durationMs: 3_723_000 }))).toContain("1h02m03s");
	});
});

describe("notification details (D1 schema + deliveryId append; business fields byte-stable)", () => {
	it("business five fields exactly (key-level) + deliveryId as the sole port-owned key", () => {
		const host = attachPort();
		handleTaskExit(finalizedTask());

		const message = portSentMessage(host);
		// 业务五字段与 buildNotifyDetails 逐字段一致（D1 字面量镜像契约：消费侧
		// parseBackgroundBashDetails 按 taskId/command/durationMs/endReason/exitCode 解析）
		expect(message.details).toMatchObject({
			taskId: "bt-1700000000-test01",
			command: "pnpm test",
			durationMs: 192_000,
			endReason: "natural",
			exitCode: 0,
		});
		// deliveryId = port 注入的送达凭据（词条语义：身份由注入端附加，业务字段保持原样）
		expect(message.details.deliveryId).toBe("bt-1700000000-test01");
		// content 是 triggerTurn:true 给 LLM 接力的载荷：入账不得改动一个字节
		expect(message.content).toBe(
			"[background-bash] bt-1700000000-test01 finished (exit 0, 3m12s): pnpm test\n" +
				"Last lines: Tests: 42 passed\n" +
				'Full output: /tmp/out/bt-1700000000-test01.log; use bash_output {task_id:"bt-1700000000-test01"} for details.',
		);
	});

	it("outbox payload details stay business-only (deliveryId injected at kernel boundary, not persisted)", () => {
		const host = attachPort();
		handleTaskExit(finalizedTask());

		const outboxCall = host.appendEntry.mock.calls.find((c) => c[0] === "delivery-port-outbox") as [
			string,
			{ payload: { details: Record<string, unknown> } },
		];
		expect(outboxCall).toBeDefined();
		expect(Object.keys(outboxCall[1].payload.details).sort()).toEqual([
			"command",
			"durationMs",
			"endReason",
			"exitCode",
			"taskId",
		]);
	});

	it("natural nonzero exit: exitCode passes through unchanged, endReason stays 'natural'", () => {
		expect(buildNotifyDetails(finalizedTask({ exitCode: 3, durationMs: 5000 }))).toEqual({
			taskId: "bt-1700000000-test01",
			command: "pnpm test",
			durationMs: 5000,
			endReason: "natural",
			exitCode: 3,
		});
	});

	it("timeout: endReason 'timeout' + exitCode null (D1 可空字段的 timeout 形态)", () => {
		expect(buildNotifyDetails(finalizedTask({ reason: "timeout", exitCode: null, durationMs: 15_000 }))).toEqual({
			taskId: "bt-1700000000-test01",
			command: "pnpm test",
			durationMs: 15_000,
			endReason: "timeout",
			exitCode: null,
		});
	});

	it("durationMs 缺省归 0：必需字段恒为 number（消费侧解析器才不判 null）", () => {
		expect(buildNotifyDetails(finalizedTask({ durationMs: undefined })).durationMs).toBe(0);
	});

	// C-ext-33 产出点断言接线锁：buildNotifyDetails 是三路（port 主投 / 直发兜底 /
	// 对账补投）共用的 details 唯一构造单点，断言在函数体内——载荷漂移（如 taskId 空
	// 串违反 minLength:1）必须在此显式失败，而不是静默写 transcript。
	it("C-ext-33 fail-fast: details 载荷漂移（taskId 违反 producerSchema）即 throw CompatContractViolation", () => {
		expect(() => buildNotifyDetails(finalizedTask({ taskId: "" }))).toThrow(CompatContractViolation);
	});
});

describe("D17: pi reference refresh (fallback-path takeover, session replacement)", () => {
	it("second load wins: fallback notification goes through the NEW reference, old one untouched", () => {
		const piA = createMockPi();
		const piB = createMockPi();
		attach(piA);
		attach(piB); // session 替换 → 重新 load → 引用刷新
		handleTaskExit(finalizedTask());
		expect(piB.sendMessage).toHaveBeenCalledTimes(1);
		expect(piA.sendMessage).not.toHaveBeenCalled();
	});

	it("stale reference throwing sendMessage does not break notification; later tasks still notify", () => {
		const stale = createMockPi();
		stale.sendMessage = vi.fn(() => {
			throw new Error("stale bus disposed");
		});
		attach(stale);
		expect(() => handleTaskExit(finalizedTask())).not.toThrow();

		const fresh = createMockPi();
		attach(fresh);
		handleTaskExit(finalizedTask({ taskId: "bt-1700000000-test02" }));
		expect(fresh.sendMessage).toHaveBeenCalledTimes(1);
	});

	it("exit edge survives notification path throwing inside the callback", async () => {
		const stale = createMockPi();
		stale.sendMessage = vi.fn(() => {
			throw new Error("stale bus disposed");
		});
		stale.events.emit = vi.fn(() => {
			throw new Error("stale bus emit");
		});
		attach(stale);
		setOnTaskExit(handleTaskExit);

		// 断言只看双任务终态化与异常吞没，不依赖命令时长
		const first = spawnBg("sleep 0.1 && echo one");
		const second = spawnBg("sleep 0.1 && echo two");
		if (!first.ok || !second.ok) throw new Error("spawn failed");
		// 边沿回调内部全捕获：等到两条任务都完成终态化（exit 事件自行推进）
		await pollUntilTicked(
			() =>
				getTask(first.task.taskId)?.state === "exited" &&
				getTask(second.task.taskId)?.state === "exited",
			"both tasks to finalize",
		);
		expect(getTask(first.task.taskId)?.state).toBe("exited");
		expect(getTask(second.task.taskId)?.state).toBe("exited");
	});
});

describe("process-exit reap: best-effort unregister emit, ZERO notification (reconcile owns the notify)", () => {
	it("reapBackgroundTasksNow emits pending:unregister reason 'cancelled' (process-exit)", async () => {
		const { reapBackgroundTasksNow, resetProcessExitGuardForTest } = await import(
			"../background/process-exit-guard.ts"
		);
		const pi = createMockPi();
		attach(pi);
		const spawned = spawnBg("sleep 30");
		if (!spawned.ok) throw new Error(spawned.error);

		reapBackgroundTasksNow();

		expect(pi.events.emit).toHaveBeenCalledWith("pending:unregister", {
			id: spawned.task.taskId,
			reason: "cancelled",
		});
		// 进程都退了，无投递目标：绝不 sendMessage（缺席兜底形态也不投）
		expect(pi.sendMessage).not.toHaveBeenCalled();
		resetProcessExitGuardForTest();
	});

	it("reap with port present: no outbox record either (terminated notify is reconcile-only, D3 adjudication 1)", async () => {
		const { reapBackgroundTasksNow, resetProcessExitGuardForTest } = await import(
			"../background/process-exit-guard.ts"
		);
		const host = attachPort();
		const spawned = spawnBg("sleep 30");
		if (!spawned.ok) throw new Error(spawned.error);

		reapBackgroundTasksNow();

		// 收殓路径零入账零注入：process-exit 终态通知由对账路径经 port 补投
		// （pending-reconcile.test.ts 锁定），主路径（exit 边沿/收殓）恒静默
		expect(host.appendEntry).not.toHaveBeenCalledWith("delivery-port-outbox", expect.anything());
		expect(host.sendMessage).not.toHaveBeenCalled();
		resetProcessExitGuardForTest();
	});
});

describe("register emit direct unit (no spawn)", () => {
	it("does nothing when reference unset; payload unchanged when attached late", () => {
		resetNotifyForTest();
		expect(() => emitPendingRegister(finalizedTask({ state: "running" }))).not.toThrow();
	});
});

// ── natural + 无退出码 → 「结果未知」形态（断言 #12，foreground-idle-to-background
//    §5 部件 5）：转后台任务退出码结构性不可得（reparent init 无父权），被信号终止的
//    显式后台任务同样无退出码——无退出码即如实报未知，不再保守误报 failed ──

describe("natural + null exit code: unknown-outcome form (断言 #12)", () => {
	it("toPendingReason(natural, null/undefined) → 'unknown'; existing mappings unchanged", () => {
		expect(toPendingReason("natural", null)).toBe("unknown");
		expect(toPendingReason("natural", undefined)).toBe("unknown");
		// 既有映射核对（修订只动 natural + 无退出码一格）
		expect(toPendingReason("natural", 0)).toBe("completed");
		expect(toPendingReason("natural", 3)).toBe("failed");
		expect(toPendingReason("timeout", null)).toBe("time_limited");
		expect(toPendingReason("killed", null)).toBe("cancelled");
		expect(toPendingReason("process-exit", null)).toBe("cancelled");
		// "unknown" 是 mapReasonToStatus 词表外键 → fail-visible 缺省落 'unknown'
		//（extension-protocol/pending-entries.ts；protocol 零改动）
	});

	it("completion content reads 'finished (exit code unknown, …)' with tail lines — never 'failed'", () => {
		const content = buildNotificationContent(
			finalizedTask({ exitCode: null, tailSummary: "build ok", durationMs: 1_391_000 }),
		);
		expect(content).toContain("finished (exit code unknown, 23m11s)");
		expect(content).not.toContain("failed");
		expect(content).toContain("Last lines: build ok");
	});

	it("port path steers the unknown form; details keep endReason natural + exitCode null", () => {
		const host = attachPort();
		handleTaskExit(finalizedTask({ exitCode: null, durationMs: 5000 }));

		expect(host.sendMessage).toHaveBeenCalledTimes(1);
		const message = portSentMessage(host);
		expect(message.content).toContain("finished (exit code unknown, 5s)");
		expect(message.details).toMatchObject({ endReason: "natural", exitCode: null });
	});

	it("signal-terminated explicit background task (natural + null) uses the same unknown form", () => {
		// 修订统一适用于 natural + null 全部来源（设计 §9）——exit 事件 code 为 null 的
		// 既有显式后台形态不再报 failed
		const content = buildNotificationContent(finalizedTask({ exitCode: null, reason: "natural" }));
		expect(content).toContain("finished (exit code unknown");
		expect(content).not.toContain("failed");
		expect(buildNotifyDetails(finalizedTask({ exitCode: null })).exitCode).toBeNull();
	});
});
