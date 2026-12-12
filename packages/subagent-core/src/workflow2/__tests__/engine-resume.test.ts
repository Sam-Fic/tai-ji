// engine-resume.test.ts — Workflow2Engine 断点续跑链路（真 Worker + 真单文件 journal）。
//
// 真文件系统 + 真线程协作测试（mkdtemp 自建自清；TAIJI_AGENT_DATA_DIR 指向临时目录）
// → 集成池（TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。
// 宿主端口 dispatchStep 走用例编排的 fake（真机形态的真 = worker 线程 / journal 落盘 /
// 状态机全真，fake 只在宿主派发边界）——与 scripts/probes/workflow-redesign/b4/b5 的
// 真机探针同构，本文件是低预算的常驻回归钩（b4/b5 是验收唯一仲裁）。
//
// 覆盖（branch-sandbox-resume 探针红 → 修实现的三处引擎缺口）：
// - 未落定断点重派（UC-25）：中断时在途步骤 resume 后同序号重派、零重复 step.started
//   （I5 单调——重派缺口的 stream_corrupted 回归锚）
// - I7 并发同名 reuse 互斥（member_in_flight 信封；worker 侧 pendingIndexes 快照锚）
// - I6 重放输入漂移 fail-fast failed(replay_mismatch) + 在途收敛（I4）
// - 6 项前置校验拒绝零写入（args 不一致 / 模型不可用；journal 字节级无损）

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

import type { Workflow2EnginePorts } from "../engine/ports.ts";
import { Workflow2Engine } from "../engine/engine.ts";
import { readJournalEvents } from "../storage/journal-store.ts";
import { reduce } from "../domain/reduce.ts";
import type { WorkflowRunEvent } from "../domain/types.ts";

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

// ── fake 端口（宿主派发边界） ────────────────────────────────────────────────────

type Behavior = (call: { stepIndex: number; opts: { name: string; prompt: string }; signal: AbortSignal }) => Promise<{
	ok: boolean;
	value?: unknown;
	rawText?: string;
	error?: { code: string; message: string };
	memberRecordId?: string;
	durationMs: number;
}>;

function makePorts(behaviors: Record<string, Behavior>, opts: { allowModels?: string[] } = {}): {
	ports: Workflow2EnginePorts;
	dispatchLog: Array<{ name: string; stepIndex: number; reuse: boolean }>;
} {
	const dispatchLog: Array<{ name: string; stepIndex: number; reuse: boolean }> = [];
	const allow = opts.allowModels;
	const ports: Workflow2EnginePorts = {
		workspace: "/display-only-workspace",
		assertModelAvailable(model) {
			if (model !== undefined && allow !== undefined && !allow.includes(model)) {
				const err = new Error(`model_not_available: ${model}`);
				(err as NodeJS.ErrnoException).code = "model_not_available";
				throw err;
			}
		},
		registerPending() {},
		unregisterPending() {},
		deliverSettlement() {},
		async dispatchStep(call) {
			dispatchLog.push({ name: call.opts.name, stepIndex: call.stepIndex, reuse: call.opts.reuse === true });
			const behavior = behaviors[call.opts.name];
			if (behavior === undefined) {
				return { ok: true, value: `ok:${call.opts.name}`, rawText: `ok:${call.opts.name}`, durationMs: 5 };
			}
			return behavior(call);
		},
	};
	return { ports, dispatchLog };
}

// 条件轮询带间隔 yield（同步忙等会饿死事件循环——worker 线程的 message 回调
// 在轮询线程让出前永远得不到处理，journal 事件序即被冻结在首帧）。
const POLL_INTERVAL_MS = 25;

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForEvent(path: string, predicate: (event: WorkflowRunEvent) => boolean, timeoutMs = 20_000): Promise<WorkflowRunEvent | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path)) {
			try {
				const hit = (readJournalEvents(path) as WorkflowRunEvent[]).find(predicate);
				if (hit !== undefined) return hit;
			} catch {
				/* 撕裂尾自愈窗内重试 */
			}
		}
		await sleep(POLL_INTERVAL_MS);
	}
	return undefined;
}

function writeWorkflowScript(dir: string, name: string, body: string): string {
	const path = join(dir, `${name}.js`);
	writeFileSync(path, `/* @pi-meta
name: ${name}
description: engine resume probe script
phases:
  - run
*/
${body}
`);
	return path;
}

function readEvents(path: string): WorkflowRunEvent[] {
	return readJournalEvents(path) as WorkflowRunEvent[];
}

// ── 用例 ────────────────────────────────────────────────────────────────────────

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`Workflow2Engine 断点续跑（真 Worker + 真单文件 journal）${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	let rig: string;
	const originalDataDir = process.env.TAIJI_AGENT_DATA_DIR;

	beforeEach(() => {
		rig = mkdtempSync(join(tmpdir(), "wf2-engine-resume-"));
		process.env.TAIJI_AGENT_DATA_DIR = rig;
	});

	afterEach(() => {
		if (originalDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR;
		else process.env.TAIJI_AGENT_DATA_DIR = originalDataDir;
		rmSync(rig, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("未落定断点重派（UC-25）：中断时在途步骤 resume 后同序号重派、零重复 step.started（I5）", { timeout: 30_000 }, async () => {
		const rootSessionId = "wf2-engine-resume-root";
		// hold = 首派在途挂起（供中断制造断点）；resume 前关闭 → 重派立即返回。
		const hold = { value: true };
		const holdPromise = new Promise<never>(() => {});
		const { ports, dispatchLog } = makePorts({
			s0: async () => ({ ok: true, value: "A", rawText: "A", durationMs: 3 }),
			s1: async (call) => {
				if (call.signal.aborted) return { ok: false, error: { code: "aborted", message: "aborted" }, durationMs: 1 };
				if (hold.value) await holdPromise.catch(() => undefined);
				return { ok: true, value: "B", rawText: "B", durationMs: 3 };
			},
		});
		const engine = new Workflow2Engine(ports);
		const scriptPath = writeWorkflowScript(rig, "engine-frontier", `
const a = await agent({ prompt: "step zero", name: "s0" });
const b = await agent({ prompt: "step one", name: "s1" });
return { a: a.value, b: b.value };
`);
		const run = await engine.startRun({ rootSessionId, scriptPath, args: {} });
		const journalPath = run.journalPath;
		expect(await waitForEvent(journalPath, (e) => e.type === "step.started" && e.stepIndex === 1)).toBeDefined();

		await engine.interruptRun(rootSessionId, run.runId, "shutdown", "engine-resume probe interrupt");
		const eventsAtInterrupt = readEvents(journalPath);
		expect(eventsAtInterrupt.find((e) => e.type === "run.interrupted")).toBeDefined();

		hold.value = false;
		await engine.resumeRun({ rootSessionId, runId: run.runId });
		const settled = (await waitForEvent(journalPath, (e) => e.type === "run.settled")) as
			| Extract<WorkflowRunEvent, { type: "run.settled" }>
			| undefined;
		expect(settled?.outcome).toBe("done");

		const events = readEvents(journalPath);
		// I5 单调：断点步骤零重复 started（重派缺口的 stream_corrupted 回归锚）
		const startedOne = events.filter((e) => e.type === "step.started" && e.stepIndex === 1);
		expect(startedOne).toHaveLength(1);
		expect(events.filter((e) => e.type === "run.resumed")).toHaveLength(1);
		// 已落定 s0 零重派；断点 s1 恰重派一次
		expect(dispatchLog.filter((d) => d.name === "s0")).toHaveLength(1);
		expect(dispatchLog.filter((d) => d.name === "s1")).toHaveLength(2);
	});

	it("I7 并发同名 reuse 互斥：第二个调用即拒 member_in_flight（零派发）", { timeout: 30_000 }, async () => {
		const rootSessionId = "wf2-engine-resume-root";
		const { ports, dispatchLog } = makePorts({
			worker: async () => ({ ok: true, value: "W", rawText: "W", memberRecordId: "member-worker", durationMs: 3 }),
		});
		const engine = new Workflow2Engine(ports);
		const scriptPath = writeWorkflowScript(rig, "engine-mutex", `
const first = agent({ prompt: "v1", name: "worker", reuse: true });
const clash = agent({ prompt: "v2", name: "worker", reuse: true });
const r1 = await first;
const r2 = await clash;
const third = await agent({ prompt: "v3", name: "worker", reuse: true });
return { first: r1.memberRecordId, secondError: r2.ok ? null : r2.error.code, third: third.memberRecordId };
`);
		const run = await engine.startRun({ rootSessionId, scriptPath, args: {} });
		const journalPath = run.journalPath;
		const settled = (await waitForEvent(journalPath, (e) => e.type === "run.settled")) as
			| Extract<WorkflowRunEvent, { type: "run.settled" }>
			| undefined;
		expect(settled?.outcome).toBe("partially_succeeded");

		const result = settled?.result as { first: string; secondError: string | null; third: string };
		expect(result.secondError).toBe("member_in_flight");
		expect(result.first).toBe("member-worker");
		expect(result.third).toBe("member-worker");
		// 拒绝零派发：worker 真实派发恰两次（first + third；clash 未派发）
		expect(dispatchLog.filter((d) => d.name === "worker")).toHaveLength(2);
		// 被拒步骤落 started + 立即 settled(failed)（I5 无空洞 + 审计可见）
		const events = readEvents(journalPath);
		const clashSettled = events.find((e) => e.type === "step.settled" && e.stepIndex === 1) as
			| Extract<WorkflowRunEvent, { type: "step.settled" }>
			| undefined;
		expect(clashSettled?.outcome).toBe("failed");
		expect(clashSettled?.error).toContain("member_in_flight");
	});

	it("I6 重放输入漂移：Date.now 拼进 prompt → resume 即 fail-fast failed(replay_mismatch) 收敛在途", { timeout: 30_000 }, async () => {
		const rootSessionId = "wf2-engine-resume-root";
		const gatePromise = new Promise<never>(() => {});
		const { ports, dispatchLog } = makePorts({
			nx: async () => ({ ok: true, value: "X", rawText: "X", durationMs: 3 }),
			ny: async (call) => {
				if (call.signal.aborted) return { ok: false, error: { code: "aborted", message: "aborted" }, durationMs: 1 };
				await gatePromise.catch(() => undefined);
				return { ok: true, value: "Y", rawText: "Y", durationMs: 3 };
			},
		});
		const engine = new Workflow2Engine(ports);
		const scriptPath = writeWorkflowScript(rig, "engine-drift", `
const nonce = Date.now();
const x = await agent({ prompt: "n-" + nonce, name: "nx" });
const y = await agent({ prompt: "tail-" + nonce, name: "ny" });
return { x: x.value, y: y.value };
`);
		const run = await engine.startRun({ rootSessionId, scriptPath, args: {} });
		const journalPath = run.journalPath;
		expect(await waitForEvent(journalPath, (e) => e.type === "step.started" && e.stepIndex === 1)).toBeDefined();
		await engine.interruptRun(rootSessionId, run.runId, "shutdown", "drift interrupt");
		await engine.resumeRun({ rootSessionId, runId: run.runId });

		const settled = (await waitForEvent(journalPath, (e) => e.type === "run.settled")) as
			| Extract<WorkflowRunEvent, { type: "run.settled" }>
			| undefined;
		expect(settled?.outcome).toBe("failed");
		expect(settled?.error).toContain("replay_mismatch");
		// I4 收敛：在途 ny 在折叠视图中原子收敛为 cancelled（run.settled 应用即收敛，
		// journal 不另写 step.settled(cancelled) 帧）——零 running 残留。
		const view = reduce(readEvents(journalPath));
		expect(view.steps.get(1)?.status).toBe("cancelled");
		expect([...view.steps.values()].filter((step) => step.status === "running")).toHaveLength(0);
		// 漂移发生在重放首步：tail 零重派
		expect(dispatchLog.filter((d) => d.name === "ny")).toHaveLength(1);
	});

	it("6 项前置校验拒绝零写入：args 不一致 / 模型不可用 → journal 字节无损保持 interrupted", { timeout: 30_000 }, async () => {
		const rootSessionId = "wf2-engine-resume-root";
		const gatePromise = new Promise<never>(() => {});
		const { ports } = makePorts(
			{
				s0: async () => ({ ok: true, value: "A", rawText: "A", durationMs: 3 }),
				s1: async (call) => {
					if (call.signal.aborted) return { ok: false, error: { code: "aborted", message: "aborted" }, durationMs: 1 };
					await gatePromise.catch(() => undefined);
					return { ok: true, value: "B", rawText: "B", durationMs: 3 };
				},
			},
			{ allowModels: ["mockllm/mock-slow"] },
		);
		const engine = new Workflow2Engine(ports);
		const scriptPath = writeWorkflowScript(rig, "engine-reject", `
const a = await agent({ prompt: "step zero", name: "s0" });
const b = await agent({ prompt: "step one", name: "s1" });
return { a: a.value, b: b.value };
`);
		const run = await engine.startRun({ rootSessionId, scriptPath, args: { topic: "resume" } });
		const journalPath = join(rig, "ext-sessions", rootSessionId, "workflow", "runs", `${run.runId}.jsonl`);
		expect(await waitForEvent(journalPath, (e) => e.type === "step.started" && e.stepIndex === 1)).toBeDefined();
		await engine.interruptRun(rootSessionId, run.runId, "shutdown", "reject probe interrupt");
		const bytesAtInterrupt = readFileSync(journalPath, "utf8");

		await expect(engine.resumeRun({ rootSessionId, runId: run.runId, args: { topic: "tampered" } })).rejects.toThrow(
			/args_mismatch/,
		);
		expect(readFileSync(journalPath, "utf8")).toBe(bytesAtInterrupt);

		await expect(engine.resumeRun({ rootSessionId, runId: run.runId, model: "ghost/gone" })).rejects.toThrow(
			/model_not_available/,
		);
		expect(readFileSync(journalPath, "utf8")).toBe(bytesAtInterrupt);
	});
});
