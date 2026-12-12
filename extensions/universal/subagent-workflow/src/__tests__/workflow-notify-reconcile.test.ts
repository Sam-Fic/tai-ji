// workflow-notify-reconcile.test.ts — workflow 域通知对账步（直扫 workflow/runs/*.jsonl）。
//
// branch-sandbox-resume：停写 workflow-record 后候选发现面改直扫 runs 目录（真单
// 文件 journal + 共享 reduce 折叠终局事实）——本文件随判据换源重写。
//
// 层级（TEST-STRATEGY 两档）：真文件系统（mkdtemp 建真实 runs 目录与 session JSONL，
// JournalWriter 逐帧落盘）→ 集成池（TAIJI_TEST_INTEGRATION=1 真跑；登记表
// test-guard/integration-fs-pool.json）。delivery-port 以可控桩替换（投递受理/
// rejected 分支可编排）；resolveReconcileFactEntries / collectJournaledDeliveryIds
// 保持真实实现（送达痕迹读侧即被测面）。

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock, deliveryStub } = vi.hoisted(() => ({
	loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
	deliveryStub: {
		port: null as null | { deliver: ReturnType<typeof vi.fn> },
	},
}));

vi.mock("@zhushanwen/pi-extension-logger", () => ({
	getLogger: () => loggerMock,
}));

vi.mock("@zhushanwen/pi-delivery-port", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@zhushanwen/pi-delivery-port")>();
	return {
		...actual,
		// 投递出口替换为可控桩；判据读侧（resolveReconcileFactEntries /
		// collectJournaledDeliveryIds / isReconcileNotifyCandidate）保持真实实现。
		getDeliveryPort: () => deliveryStub.port,
	};
});

import { WORKFLOW_RESULT_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import {
	buildDoneNotifyId,
	collectDeliveredWorkflowNotifyIds,
	runNotifyReconcileMaintenance,
	type NotifyReconcileResult,
} from "../workflow-notify-reconcile.ts";
import { JournalWriter, type PendingEvent } from "@zhushanwen/subagent-core/workflow2";

const SID = "wf2-reconcile-test-root";

// ── 真单文件 journal 落盘（WorkflowWriter 唯一写面） ─────────────────────────────

function runsDirOf(dataDir: string, sid: string = SID): string {
	return join(dataDir, "ext-sessions", sid, "workflow", "runs");
}

async function writeTerminalJournal(runsDir: string, runId: string, opts: { outcome?: "done" | "failed" | "cancelled"; scriptResult?: unknown } = {}): Promise<string> {
	mkdirSync(runsDir, { recursive: true });
	const path = join(runsDir, `${runId}.jsonl`);
	const writer = new JournalWriter(path, 1);
	const base = { type: "run.created", runId, rootSessionId: SID, workflowName: "review", displayScriptPath: "/display-only/review.js", scriptSource: "log('x');", args: {} } as unknown as PendingEvent;
	await writer.append(base);
	await writer.append({ type: "step.started", stepIndex: 0, attempt: 1, name: "m0", inputHash: "h0", reuse: false } as PendingEvent);
	await writer.append({ type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", durationMs: 5 } as PendingEvent);
	await writer.append({
		type: "run.settled",
		outcome: opts.outcome ?? "done",
		...(opts.scriptResult !== undefined ? { result: opts.scriptResult } : {}),
	} as PendingEvent);
	await writer.flush();
	return path;
}

async function writeInterruptedJournal(runsDir: string, runId: string): Promise<string> {
	mkdirSync(runsDir, { recursive: true });
	const path = join(runsDir, `${runId}.jsonl`);
	const writer = new JournalWriter(path, 1);
	const base = { type: "run.created", runId, rootSessionId: SID, workflowName: "looper", displayScriptPath: "/display-only/looper.js", scriptSource: "log('x');", args: {} } as unknown as PendingEvent;
	await writer.append(base);
	await writer.append({ type: "run.interrupted", cause: "shutdown", reason: "probe" } as PendingEvent);
	await writer.flush();
	return path;
}

function writeCorruptedJournal(runsDir: string, runId: string): string {
	mkdirSync(runsDir, { recursive: true });
	const path = join(runsDir, `${runId}.jsonl`);
	// 中段损坏（seq 断档）——折叠硬拒的形态
	const first = JSON.stringify({ v: 1, seq: 1, ts: 1, type: "run.created", runId, rootSessionId: SID, workflowName: "x", displayScriptPath: "/x.js", scriptSource: "", args: {} });
	const broken = JSON.stringify({ v: 1, seq: 3, ts: 3, type: "run.logged", level: "log", message: "gap" });
	writeFileSync(path, `${first}\n${broken}\n`, "utf8");
	return path;
}

// ── session JSONL 条目（送达痕迹 / 投递日志判据事实源） ─────────────────────────

function notifyEntry(notifyId: string): string {
	return JSON.stringify({ type: "custom", customType: WORKFLOW_RESULT_CUSTOM_TYPE, content: "x", display: true, details: { notifyId } });
}

function ackEntry(id: string): string {
	return JSON.stringify({ type: "custom", customType: "delivery-port-ack", data: { v: 2, id, outcome: "delivered" } });
}

function outboxEntry(id: string, collectKey?: string[]): string {
	return JSON.stringify({
		type: "custom",
		customType: "delivery-port-outbox",
		data: { v: 2, id, timing: "steer", payload: { kind: "custom", customType: WORKFLOW_RESULT_CUSTOM_TYPE, content: "x", display: true }, recordedAt: 1, ...(collectKey !== undefined ? { collectKey } : {}) },
	});
}

/** 可控投递桩：受理（deliverAccepted）或连续 rejected。 */
function stubPort(deliverResults: Array<"accepted" | "rejected">): { calls: Array<{ envelope: Record<string, unknown>; options: unknown }> } {
	const calls: Array<{ envelope: Record<string, unknown>; options: unknown }> = [];
	let index = 0;
	deliveryStub.port = {
		deliver: vi.fn((envelope: Record<string, unknown>, options: unknown) => {
			calls.push({ envelope, options });
			const outcome = deliverResults[Math.min(index, deliverResults.length - 1)];
			index += 1;
			return outcome === "accepted" ? { kind: "accepted" as const } : { kind: "rejected" as const, reason: "persist-failed" };
		}),
	};
	return { calls };
}

/** deps 组装（runs 目录锚 = dataDir 推导；sessionFile 缺省落无通知条目的空文件）。 */
function makeDeps(dataDir: string, sessionLines: string[], opts: { rootSessionId?: string; notifiedRunIds?: Set<string>; sessionFile?: string } = {}) {
	const sessionFile = join(dataDir, "session.jsonl");
	writeFileSync(sessionFile, sessionLines.length > 0 ? `${sessionLines.join("\n")}\n` : "", "utf8");
	return {
		reason: "test",
		pi: {} as never,
		entries: [],
		sessionFile,
		// 显式 sid：测试进程不经过 initSession（进程级锚未绑定），对账必须参数化锚定。
		rootSessionId: opts.rootSessionId ?? SID,
		...(opts.notifiedRunIds !== undefined ? { notifiedRunIds: opts.notifiedRunIds } : {}),
	};
}

describe("workflow notify reconcile（直扫 workflow/runs/*.jsonl）", () => {
	let dataDir: string;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "wf-reconcile-"));
		process.env.TAIJI_AGENT_DATA_DIR = dataDir;
		deliveryStub.port = null;
		loggerMock.warn.mockClear();
	});

	afterEach(() => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("终局 run 直扫补投：契约载荷全字段 + 幂等键 wf-done:<runId> + collectKey 申报", async () => {
		const runsDir = runsDirOf(dataDir);
		const runId = "wf2-1700000000001-0000000000aa";
		await writeTerminalJournal(runsDir, runId, { outcome: "done", scriptResult: { ok: true } });
		const { calls } = stubPort(["accepted"]);

		const result = await runNotifyReconcileMaintenance(makeDeps(dataDir, []));
		expect(result.scanned).toBe(1);
		expect(result.terminal).toBe(1);
		expect(result.redelivered).toEqual([runId]);

		expect(calls).toHaveLength(1);
		const envelope = calls[0]?.envelope as {
			id: string;
			payload: { customType: string; content: string; display: boolean; details: Record<string, unknown> };
		};
		expect(envelope.id).toBe(buildDoneNotifyId(runId));
		expect(envelope.payload.customType).toBe(WORKFLOW_RESULT_CUSTOM_TYPE);
		expect(envelope.payload.display).toBe(true);
		expect(envelope.payload.content).toContain(`Workflow 'review' finished: done`);
		const details = envelope.payload.details;
		expect(details).toMatchObject({
			runId,
			name: "review",
			status: "done",
			reason: "completed",
			notifyId: buildDoneNotifyId(runId),
			outcome: "done",
		});
		expect(details.traceLength).toBe(1);
		expect(String(details.eventsJournalPath)).toContain(`${runId}.jsonl`);
		// collectKey 债权申报 = runId（result-collect 归并口径单点）
		expect(calls[0]?.options).toEqual({ collectKey: [runId] });
	});

	it("非终局与损坏 journal：skippedNotTerminal 保守跳过，损坏文件零写入", async () => {
		const runsDir = runsDirOf(dataDir);
		const interruptedId = "wf2-1700000000002-0000000000bb";
		const corruptedId = "wf2-1700000000003-0000000000cc";
		await writeInterruptedJournal(runsDir, interruptedId);
		writeCorruptedJournal(runsDir, corruptedId);
		stubPort(["accepted"]);

		const result = await runNotifyReconcileMaintenance(makeDeps(dataDir, []));
		expect(result.scanned).toBe(2);
		expect(result.terminal).toBe(0);
		expect(result.candidates).toBe(0);
		expect(result.skippedNotTerminal.sort()).toEqual([corruptedId, interruptedId].sort());
	});

	it("送达痕迹命中（session JSONL notifyId 条目）→ skippedDelivered 零投递", async () => {
		const runsDir = runsDirOf(dataDir);
		const runId = "wf2-1700000000004-0000000000dd";
		await writeTerminalJournal(runsDir, runId);
		const { calls } = stubPort(["accepted"]);

		const result = await runNotifyReconcileMaintenance(makeDeps(dataDir, [notifyEntry(buildDoneNotifyId(runId))]));
		expect(result.skippedDelivered).toEqual([runId]);
		expect(result.redelivered).toEqual([]);
		expect(calls).toHaveLength(0);
	});

	it("投递日志承载命中（outbox/ack 条目双通道）→ skippedJournaled", async () => {
		const runsDir = runsDirOf(dataDir);
		const runId = "wf2-1700000000005-0000000000ee";
		await writeTerminalJournal(runsDir, runId);
		const notifyId = buildDoneNotifyId(runId);
		stubPort(["accepted"]);

		const viaOutboxCollectKey = await runNotifyReconcileMaintenance(
			makeDeps(dataDir, [outboxEntry("ob-1", [runId])]),
		);
		expect(viaOutboxCollectKey.skippedJournaled).toEqual([runId]);

		const viaAckId = await runNotifyReconcileMaintenance(
			makeDeps(dataDir, [ackEntry(notifyId)]),
		);
		expect(viaAckId.skippedJournaled).toEqual([runId]);
	});

	it("进程内通知窗口命中 → skippedDelivered（同 factory 去重窗）", async () => {
		const runsDir = runsDirOf(dataDir);
		const runId = "wf2-1700000000006-0000000000ff";
		await writeTerminalJournal(runsDir, runId);
		stubPort(["accepted"]);

		const result = await runNotifyReconcileMaintenance(
			makeDeps(dataDir, [], { notifiedRunIds: new Set([runId]) }),
		);
		expect(result.skippedDelivered).toEqual([runId]);
		expect(result.redelivered).toEqual([]);
	});

	it("投递 rejected（主投 + 单次重提均拒）→ 不计 redelivered（下一对账边沿重查）", async () => {
		const runsDir = runsDirOf(dataDir);
		const runId = "wf2-1700000000007-0000000000aa";
		await writeTerminalJournal(runsDir, runId);
		const { calls } = stubPort(["rejected"]);

		const result = await runNotifyReconcileMaintenance(makeDeps(dataDir, []));
		expect(result.redelivered).toEqual([]);
		// 主投 + 立即单次重提 = 恰两次调用（RL10 单次停止位）
		expect(calls).toHaveLength(2);
	});

	it("显式 rootSessionId 依赖：候选源按参数 sid 锚定 runs 目录（跨实例加载安全语义）", async () => {
		// 同 dataDir 下两个 sid 树：显式 sid 指向 other 树 → 只扫 other 树（本 session
		// 树的同名终局 run 不进候选）。
		const otherRunId = "wf2-1700000000008-0000000000aa";
		const ownRunId = "wf2-1700000000009-0000000000bb";
		await writeTerminalJournal(runsDirOf(dataDir, "wf2-other-root"), otherRunId);
		await writeTerminalJournal(runsDirOf(dataDir), ownRunId);
		stubPort(["accepted"]);

		const result = await runNotifyReconcileMaintenance(
			makeDeps(dataDir, [], { rootSessionId: "wf2-other-root" }),
		);
		expect(result.scanned).toBe(1);
		expect(result.redelivered).toEqual([otherRunId]);
		expect(result.redelivered).not.toContain(ownRunId);
	});

	it("collectDeliveredWorkflowNotifyIds：notifyId / deliveryId 双通道精确收，content 不收", () => {
		// 函数消费解析后的 entry 对象（磁盘行 JSON.parse 后形态）
		const entries = [
			JSON.parse(notifyEntry("wf-done:r1")) as unknown,
			{ type: "custom", customType: WORKFLOW_RESULT_CUSTOM_TYPE, details: { deliveryId: "dlv-9" } },
			{ type: "custom", customType: WORKFLOW_RESULT_CUSTOM_TYPE, content: "mentions wf-done:r2 in text" },
			{ type: "custom", customType: "other", details: { notifyId: "wf-done:r3" } },
		].map((entry) => JSON.parse(JSON.stringify(entry)));
		const ids = collectDeliveredWorkflowNotifyIds(entries);
		expect(ids.has("wf-done:r1")).toBe(true);
		expect(ids.has("dlv-9")).toBe(true);
		expect(ids.has("wf-done:r2")).toBe(false);
		expect(ids.has("wf-done:r3")).toBe(false);
	});

	it("失败吞掉记 warn：runs 目录不可解析（锚未绑且无显式 sid）→ 空结果不抛", async () => {
		delete process.env.TAIJI_AGENT_DATA_DIR;
		// dataDir=rig 已不被 env 锚定 → resolveSessionStoreBase 回落宿主 dataRoot（本机
		// 不存在该 sid 树）→ 扫描空集；函数不抛（对账失败无害纪律）
		const result: NotifyReconcileResult = await runNotifyReconcileMaintenance(
			makeDeps(dataDir, [], { rootSessionId: SID }),
		);
		expect(result.redelivered).toEqual([]);
		expect(result.scanned).toBe(0);
	});
});
