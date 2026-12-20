// journal-events.test.ts — E30 onJournalEvent 提交事件端口（真 Worker + 真单文件 journal）。
//
// 真文件系统 + 真线程协作测试（mkdtemp 自建自清；TAIJI_AGENT_DATA_DIR 指向临时目录）
// → 集成池（TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。
// 覆盖（api.md 面板数据通道契约的引擎侧三条）：
// - 订阅先于写入则事件全收（seq 严格 +1 无缺口，首事件 run.created 在场）
// - 后订阅补读 statusView 无重复（磁盘 journal 与已收事件按 seq 对账同集）
// - 每次提交恰一次发布（活跃 appendAndSync 与非活跃 editJournal 两路；按 seq 去重）
// - 订阅器异常不反向改变执行（throw 被吞，run 照常落 run.settled）

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";

import type { Workflow2EnginePorts } from "../engine/ports.ts";
import { Workflow2Engine } from "../engine/engine.ts";
import { JournalWriter, readJournalEvents, workflowRunJournalPath, type PendingEvent } from "../storage/journal-store.ts";
import { reduce } from "../domain/reduce.ts";
import type { WorkflowRun, WorkflowRunEvent } from "../domain/types.ts";

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

type ReceivedEvent = { seq: number; type: WorkflowRunEvent["type"] };

/** 端口 fake：onJournalEvent 收集（可选注入一次 throw 验证不反向影响执行）。 */
function makePorts(failOnceAtSeq?: number): {
	ports: Workflow2EnginePorts;
	received: ReceivedEvent[];
	throwState: { count: number };
} {
	const received: ReceivedEvent[] = [];
	const throwState = { count: 0 };
	const ports: Workflow2EnginePorts = {
		workspace: "/display-only-workspace",
		assertModelAvailable() {},
		registerPending() {},
		unregisterPending() {},
		deliverSettlement() {
			return true;
		},
		async dispatchStep() {
			return { ok: true, value: "ok", rawText: "ok", durationMs: 2 };
		},
		onJournalEvent(input) {
			received.push({ seq: input.event.seq, type: input.event.type });
			if (failOnceAtSeq !== undefined && input.event.seq === failOnceAtSeq) {
				throwState.count += 1;
				throw new Error("subscriber exploded");
			}
		},
	};
	return { ports, received, throwState };
}

function writeWorkflowScript(dir: string, name: string, body: string): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${name}.js`);
	writeFileSync(
		path,
		`/* @pi-meta
name: ${name}
description: journal events probe script
phases:
  - run
*/
${body}
`,
	);
	return path;
}

function readEvents(path: string): WorkflowRunEvent[] {
	return readJournalEvents(path) as WorkflowRunEvent[];
}

// 条件轮询带间隔 yield（worker 线程 message 回调需要事件循环让出）。
async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(path: string, predicate: (events: WorkflowRunEvent[]) => boolean, timeoutMs = 20_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path) && predicate(readEvents(path))) return true;
		await sleep(25);
	}
	return false;
}

const EDIT_RUN_ID = "wf2-1700000000000-0000000000ed";

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`Workflow2Engine onJournalEvent 提交事件端口（真 Worker）${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
	let rig: string;
	const originalDataDir = process.env.TAIJI_AGENT_DATA_DIR;

	beforeEach(() => {
		rig = mkdtempSync(join(tmpdir(), "wf2-journal-events-"));
		process.env.TAIJI_AGENT_DATA_DIR = rig;
	});

	afterEach(() => {
		if (originalDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR;
		else process.env.TAIJI_AGENT_DATA_DIR = originalDataDir;
		rmSync(rig, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("订阅先于写入则事件全收：seq 严格 +1、首事件 run.created 在场、订阅器异常不阻断执行", async () => {
		const { ports, received, throwState } = makePorts(2); // 第 2 条事件（首个派发窗口内）注入异常
		const engine = new Workflow2Engine(ports);
		const script = writeWorkflowScript(
			join(rig, "scripts"),
			"journal-events-flow",
			['phase("run");', 'log("mid-run log line");', 'await agent({ prompt: "one step", name: "solo" });', "return { clean: true };"].join("\n"),
		);
		const { runId, journalPath } = await engine.startRun({ mainSessionId: "root-journal-events", scriptPath: script, args: {} });
		expect(await waitFor(journalPath, (events) => events.some((e) => e.type === "run.settled"))).toBe(true);

		// 全收：磁盘 journal 与已收事件按 seq 对账同集（无缺口无重复）。
		const disk = readEvents(journalPath);
		expect(disk.length).toBeGreaterThanOrEqual(4); // run.created + run.logged + step.started + step.settled + run.settled
		expect(received.map((e) => e.seq)).toEqual(disk.map((e) => e.seq));
		expect(received[0]?.type).toBe("run.created");
		expect(received[received.length - 1]?.type).toBe("run.settled");
		for (let i = 1; i < received.length; i++) {
			expect((received[i] as ReceivedEvent).seq).toBe((received[i - 1] as ReceivedEvent).seq + 1);
		}
		expect(throwState.count).toBe(1); // 异常被吞（只记录），执行未受影响
	});

	it("后订阅补读 statusView 无重复：事件 view 与 statusView 事实读同源且 seq 单调", async () => {
		const { ports, received } = makePorts();
		const engine = new Workflow2Engine(ports);
		const script = writeWorkflowScript(
			join(rig, "scripts"),
			"journal-events-status",
			['phase("run");', 'await agent({ prompt: "one step", name: "solo" });', "return { clean: true };"].join("\n"),
		);
		const { runId, journalPath } = await engine.startRun({ mainSessionId: "root-journal-events-status", scriptPath: script, args: {} });
		expect(await waitFor(journalPath, (events) => events.some((e) => e.type === "run.settled"))).toBe(true);

		// 事实读（statusView）与最后一次事件携带的 view 同源：seq 一致、步骤收敛一致。
		const status = engine.statusView("root-journal-events-status", runId);
		const diskSeq = readEvents(journalPath).length;
		expect(received[received.length - 1]?.seq).toBe(diskSeq);
		expect(status.view.seq).toBe(diskSeq);
		// 按 seq 去重后无重复（received 序列本身严格递增 = 去重后全集）。
		const seqs = new Set(received.map((e) => e.seq));
		expect(seqs.size).toBe(received.length);
	});

	it("非活跃 editJournal 提交点发布（setModel 磁盘分支）且每次提交恰一次", async () => {
		const { ports, received } = makePorts();
		const engine = new Workflow2Engine(ports);
		// 手工落一个 interrupted 态 journal（run.created + run.interrupted），引擎活跃表为空
		// → setModel 走 editJournal 分支（进程内排队 + 跨进程锁 + 锁内重读分配 seq）。
		const rootSid = "root-journal-events-edit";
		const runId = EDIT_RUN_ID;
		const path = workflowRunJournalPath(rootSid, runId);
		mkdirSync(join(path, ".."), { recursive: true });
		const writer = new JournalWriter(path, 1);
		await writer.append({
			type: "run.created",
			runId,
			mainSessionId: rootSid,
			workflowName: "journal-events-edit",
			displayScriptPath: "/display-only/edit.js",
			scriptSource: '/* @pi-meta\nname: journal-events-edit\ndescription: edit-path fixture\nphases:\n  - run\n*/\nphase("run");\n',
			declaredPhases: ["run"],
			args: {},
		} as PendingEvent);
		await writer.append({ type: "run.interrupted", cause: "shutdown", reason: "test fixture" } as PendingEvent);
		await writer.flush();

		await engine.setModel(rootSid, runId, "prov", "model-a");
		const viewAfter = reduce(readEvents(path));
		expect(viewAfter.modelOverride).toEqual({ provider: "prov", modelId: "model-a" });

		// 提交恰一次：model.overridden 恰发布一次，seq = journal 第三条（首事件 + interrupted + overridden）。
		const overrides = received.filter((e) => e.type === "model.overridden");
		expect(overrides).toHaveLength(1);
		expect(overrides[0]?.seq).toBe(3);
	});
});
