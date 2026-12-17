/**
 * workflow2 journal 读侧投影单测（session_read(action="workflow") 解析链）。
 *
 * 断言面（修复波次 B；读侧独立实现的语义锁定，F11/E4 口径）：
 * ① interrupted → resumed 序列派生 running（run.resumed 清除中断标志——续跑中的
 *   运行不再被误报 interrupted）；
 * ② run.settled 后未 settle 的步骤收敛为 'cancelled'（I4 终局无在途残留；
 *   与引擎共享 reduce() 的 applyRunSettled 同语义）；
 * ③ 与引擎共享 reduce()（经 @zhushanwen/subagent-core/workflow2 barrel——
 *   packages/subagent-core workflow2 域折叠单点）
 *   在同样本 journal 上终态等价：lifecycle 三态映射、逐步骤状态（含 I4 收敛）一致。
 *
 * 读侧是独立只读投影（生产代码零跨包运行时耦合）；subagent-core 仅测试层等价性
 * 断言消费（package.json dependencies 声明 + extension-dependencies.json 登记，
 * 经 @zhushanwen/subagent-core/workflow2 barrel——不走 vitest 深路径 alias）。
 */
import { describe, expect, it } from "vitest";

import { reduce, type WorkflowRunEvent } from "@zhushanwen/subagent-core/workflow2";

import { parseWorkflow2JournalStream, renderWorkflowOverview } from "../core/workflow.ts";

const RUN_ID = "wf-1797040768120-test";
const STATE_FILE = `/data/ext-sessions/root-s/workflow/runs/${RUN_ID}.jsonl`;

/** 组装最小合法事件流（seq 从 1 起严格 +1；v:1 信封）。 */
function fullResumeLifecycle(): WorkflowRunEvent[] {
	return [
		{
			v: 1,
			seq: 1,
			ts: 1000,
			type: "run.created",
			runId: RUN_ID,
			rootSessionId: "root-s",
			workflowName: "resume-probe",
			displayScriptPath: "/project/resume-probe.js",
			scriptSource: "return 1;",
			args: {},
		},
		{ v: 1, seq: 2, ts: 1010, type: "step.started", stepIndex: 0, attempt: 1, name: "step-a", inputHash: "h-a", reuse: false },
		{ v: 1, seq: 3, ts: 1020, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", durationMs: 10 },
		{ v: 1, seq: 4, ts: 1030, type: "step.started", stepIndex: 1, attempt: 1, name: "step-b", inputHash: "h-b", reuse: false },
		{ v: 1, seq: 5, ts: 1040, type: "run.interrupted", cause: "shutdown", reason: "host restart" },
		{ v: 1, seq: 6, ts: 1050, type: "run.resumed", host: "pi", replayCount: 1 },
		{ v: 1, seq: 7, ts: 1060, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", durationMs: 20 },
		{ v: 1, seq: 8, ts: 1070, type: "run.settled", outcome: "done" },
	];
}

/** 终局作废样本：step 1 在途时 run.settled(cancelled)（I4 收敛样本）。 */
function cancelWithInFlight(): WorkflowRunEvent[] {
	return [
		{
			v: 1,
			seq: 1,
			ts: 2000,
			type: "run.created",
			runId: RUN_ID,
			rootSessionId: "root-s",
			workflowName: "cancel-probe",
			displayScriptPath: "/project/cancel-probe.js",
			scriptSource: "return 2;",
			args: {},
		},
		{ v: 1, seq: 2, ts: 2010, type: "step.started", stepIndex: 0, attempt: 1, name: "only-step", inputHash: "h-0", reuse: false },
		{ v: 1, seq: 3, ts: 2020, type: "run.settled", outcome: "cancelled" },
	];
}

function toJournal(events: WorkflowRunEvent[]): string {
	return events.map((e) => JSON.stringify(e)).join("\n");
}

/** 共享 reduce() 的 lifecycle → 读侧三态映射（读侧词表：running | interrupted | done）。 */
function expectedRunStatus(events: WorkflowRunEvent[]): "running" | "interrupted" | "done" {
	const view = reduce(events);
	if (view.lifecycle === "terminal") return "done";
	if (view.lifecycle === "interrupted") return "interrupted";
	return "running";
}

/** 共享 reduce() 的 Step.status → 读侧步骤状态映射（settled 的 done/failed 统一呈现 done，cancelled 保留）。 */
function expectedStepStatus(reduceStatus: string): "running" | "done" | "cancelled" {
	if (reduceStatus === "running") return "running";
	if (reduceStatus === "cancelled") return "cancelled";
	return "done";
}

describe("parseWorkflow2JournalStream", () => {
	it("① interrupted → resumed 序列派生 running（run.resumed 清除中断标志）", () => {
		const events = fullResumeLifecycle().slice(0, 6); // 至 run.resumed 为止（续跑中）
		const overview = parseWorkflow2JournalStream(toJournal(events), RUN_ID, STATE_FILE);
		expect(overview.status).toBe("running");

		// 反向锚：缺 run.resumed 的同前缀（真中断挂起）仍派生 interrupted
		const paused = parseWorkflow2JournalStream(toJournal(fullResumeLifecycle().slice(0, 5)), RUN_ID, STATE_FILE);
		expect(paused.status).toBe("interrupted");

		// 完整流（resumed 后落定）终态 done
		const done = parseWorkflow2JournalStream(toJournal(fullResumeLifecycle()), RUN_ID, STATE_FILE);
		expect(done.status).toBe("done");
	});

	it("② run.settled 后未 settle 的步骤收敛为 'cancelled'（I4，零 running 残留）", () => {
		const events = cancelWithInFlight();
		const overview = parseWorkflow2JournalStream(toJournal(events), RUN_ID, STATE_FILE);
		expect(overview.status).toBe("done");
		expect(overview.reason).toBe("cancelled");
		expect(overview.steps.map((s) => s.status)).toEqual(["cancelled"]);

		// 用户可见渲染面：cancelled 状态进入步骤行文本
		const text = renderWorkflowOverview(overview);
		expect(text).toContain("#0 [cancelled]");
		expect(text).not.toContain("[running]");
	});

	it("③ 与引擎共享 reduce() 在同样本 journal 上终态等价（lifecycle 映射 + 逐步骤状态）", () => {
		for (const events of [fullResumeLifecycle(), cancelWithInFlight()]) {
			const view = reduce(events);
			const overview = parseWorkflow2JournalStream(toJournal(events), RUN_ID, STATE_FILE);

			// run 级终态
			expect(overview.status).toBe(expectedRunStatus(events));
			expect(overview.runId).toBe(view.spec.runId);
			expect(overview.script).toBe(view.spec.workflowName);
			expect(overview.reason).toBe(view.outcome);

			// 步骤级终态（含 I4 收敛；同一 stepIndex 集合 + 同一状态词表投影）
			expect(overview.steps).toHaveLength(view.steps.size);
			for (const [stepIndex, step] of view.steps) {
				const projected = overview.steps.find((s) => s.index === stepIndex);
				expect(projected, `step ${stepIndex} present in read-side projection`).toBeDefined();
				expect(projected?.status).toBe(expectedStepStatus(step.status));
				expect(projected?.description).toBe(step.name);
			}
		}
	});
});
