/**
 * workflow run log 读侧投影单测（session_read(action="workflow") 解析链）。
 *
 * 新域 8 事件读面（run.created / step.started / step.bound / step.settled /
 * model.overridden / run.interrupted / run.resumed / run.settled）语义锁定：
 * ① interrupted → resumed 序列派生 running（run.resumed 清除中断标志）；
 * ② run.settled 后未 settle 的步骤收敛为 cancelled（终局无在途残留）；
 * ③ status 五值映射（running / interrupted / completed / failed / cancelled）与
 *    workflowName 从 spec.scriptSource 的 @pi-meta name 解析（失败回落 runId）；
 * ④ step.bound 在步骤运行中即暴露 subagentId（call=<前缀>），落定后沿用绑定。
 */
import { describe, expect, it } from "vitest";

import { parseWorkflowRunLogStream, renderWorkflowOverview } from "../core/workflow.ts";

const RUN_ID = "wf-17970407-6812-4000-8000-000000000001";
const STATE_FILE = `/data/ext-sessions/root-s/workflow/runs/${RUN_ID}.jsonl`;

type LooseEvent = Record<string, unknown>;

const created = (ts: number, scriptSource = "/* @pi-meta\nname: resume-probe\n*/\nreturn 1;"): LooseEvent => ({
  seq: 1,
  ts,
  type: "run.created",
  runId: RUN_ID,
  mainSessionId: "root-s",
  owner: { pid: 1 },
  spec: { scriptSource, args: {}, workspace: "/project" },
});

const model = { provider: "prov", modelId: "m1" };

/** 组装最小合法事件流（seq 从 1 起严格 +1）。 */
function fullResumeLifecycle(): LooseEvent[] {
	return [
		created(1000),
		{ seq: 2, ts: 1010, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "step-a", inputHash: "h-a", model },
		{ seq: 3, ts: 1020, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", subagentId: "sa-a" },
		{ seq: 4, ts: 1030, type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "step-b", inputHash: "h-b", model },
		{ seq: 5, ts: 1040, type: "run.interrupted", reason: "shutdown" },
		{ seq: 6, ts: 1050, type: "run.resumed", owner: { pid: 2 } },
		{ seq: 7, ts: 1060, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", subagentId: "sa-b" },
		{ seq: 8, ts: 1070, type: "run.settled", outcome: "completed" },
	];
}

/** 终局作废样本：step 0 在途时 run.settled(cancelled)。 */
function cancelWithInFlight(): LooseEvent[] {
	return [
		created(2000, "return 2;"),
		{ seq: 2, ts: 2010, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "only-step", inputHash: "h-0", model },
		{ seq: 3, ts: 2020, type: "run.settled", outcome: "cancelled" },
	];
}

function toRunLog(events: LooseEvent[]): string {
	return events.map((e) => JSON.stringify(e)).join("\n");
}

describe("parseWorkflowRunLogStream", () => {
	it("① interrupted → resumed 序列派生 running（run.resumed 清除中断标志）", () => {
		const events = fullResumeLifecycle().slice(0, 6); // 至 run.resumed 为止（续跑中）
		const overview = parseWorkflowRunLogStream(toRunLog(events), RUN_ID, STATE_FILE);
		expect(overview.status).toBe("running");

		// 反向锚：缺 run.resumed 的同前缀（真中断挂起）仍派生 interrupted
		const paused = parseWorkflowRunLogStream(toRunLog(fullResumeLifecycle().slice(0, 5)), RUN_ID, STATE_FILE);
		expect(paused.status).toBe("interrupted");

		// 完整流（resumed 后落定）终态 completed
		const done = parseWorkflowRunLogStream(toRunLog(fullResumeLifecycle()), RUN_ID, STATE_FILE);
		expect(done.status).toBe("completed");
	});

	it("② run.settled 后未 settle 的步骤收敛为 cancelled（零 running 残留）", () => {
		const events = cancelWithInFlight();
		const overview = parseWorkflowRunLogStream(toRunLog(events), RUN_ID, STATE_FILE);
		expect(overview.status).toBe("cancelled");
		expect(overview.reason).toBe("cancelled");
		expect(overview.steps.map((s) => s.status)).toEqual(["cancelled"]);

		const text = renderWorkflowOverview(overview);
		expect(text).toContain("#0 [cancelled]");
		expect(text).not.toContain("[running]");
	});

	it("③ 五值 status 映射 + workflowName @pi-meta 解析（失败回落 runId）+ steps 聚合", () => {
		const resumed = parseWorkflowRunLogStream(toRunLog(fullResumeLifecycle()), RUN_ID, STATE_FILE);
		expect(resumed.script).toBe("resume-probe");
		expect(resumed.steps.map((s) => s.status)).toEqual(["done", "done"]);
		expect(resumed.steps[0]?.description).toBe("step-a");
		expect(resumed.steps[0]?.sessionId).toBe("sa-a");
		expect(resumed.steps[0]?.model).toBe("prov/m1");

		const failed = parseWorkflowRunLogStream(
			toRunLog([
				created(3000, "return 3;"),
				{ seq: 2, ts: 3010, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "boom", inputHash: "h", model },
				{ seq: 3, ts: 3020, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "failed" },
				{ seq: 4, ts: 3030, type: "run.settled", outcome: "failed", error: "boom" },
			]),
			RUN_ID,
			STATE_FILE,
		);
		expect(failed.status).toBe("failed");
		expect(failed.error).toBe("boom");
		expect(failed.steps[0]?.status).toBe("failed");
		expect(failed.script).toBe(RUN_ID); // 无 @pi-meta name → 回落 runId
	});

	it("④ step.bound 运行中即暴露 subagentId（概览 call=<前缀>），落定后沿用绑定", () => {
		const events: LooseEvent[] = [
			created(4000),
			{ seq: 2, ts: 4010, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "live-step", inputHash: "h", model },
			{ seq: 3, ts: 4020, type: "step.bound", stepIndex: 0, attempt: 1, subagentId: "sa-live-000000000001" },
		];
		const running = parseWorkflowRunLogStream(toRunLog(events), RUN_ID, STATE_FILE);
		expect(running.status).toBe("running");
		expect(running.steps[0]?.status).toBe("running");
		expect(running.steps[0]?.sessionId).toBe("sa-live-000000000001");
		const runningText = renderWorkflowOverview(running);
		expect(runningText).toContain("#0 [running] live-step");
		expect(runningText).toContain("call=sa-live-0000"); // 12 字符前缀截断（LLM 读到的 call 显示位）

		// 落定事件未带 subagentId 时沿用 step.bound 绑定（不丢 call）
		const settled = parseWorkflowRunLogStream(
			toRunLog([
				...events,
				{ seq: 4, ts: 4030, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done" },
				{ seq: 5, ts: 4040, type: "run.settled", outcome: "completed" },
			]),
			RUN_ID,
			STATE_FILE,
		);
		expect(settled.status).toBe("completed");
		expect(settled.steps[0]?.status).toBe("done");
		expect(settled.steps[0]?.sessionId).toBe("sa-live-000000000001");
		expect(renderWorkflowOverview(settled)).toContain("call=sa-live-0000");
	});
});
