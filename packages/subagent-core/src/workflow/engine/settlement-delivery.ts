/**
 * 终局通知投递（首投与 redeliver 共用；notifyId 幂等键 = wf-done:<runId>）。
 * 返回 false 不抛：投递未受理交生命周期边沿按同幂等键补投；端口异常降级为 false 并记诊断。
 */

import { deriveWorkflowName } from "../domain/derive.ts";
import type { WorkflowRun } from "../domain/types.ts";
import type { SettlementDeliveryInput, WorkflowPorts } from "./ports.ts";

/** 终局通知 outcome（与 RunStatus 终态子集同值）。 */
export type TerminalOutcome = "completed" | "failed" | "cancelled";

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 组装终局通知投递入参（result / resultSpill / error 按 run 实体现状带出）。 */
export function settlementDeliveryInput(run: WorkflowRun, outcome: TerminalOutcome): SettlementDeliveryInput {
  return {
    runId: run.runId,
    mainSessionId: run.mainSessionId,
    workflowName: deriveWorkflowName(run.spec.scriptSource, run.runId),
    outcome,
    notifyId: `wf-done:${run.runId}`,
    ...(run.result !== undefined ? { result: run.result } : {}),
    ...(run.resultSpill !== undefined ? { resultSpill: run.resultSpill } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
  };
}

/** 投递终局通知（返回 false 不抛）。 */
export function deliverRunSettlement(ports: WorkflowPorts, run: WorkflowRun, outcome: TerminalOutcome): boolean {
  try {
    return ports.deliverSettlement(settlementDeliveryInput(run, outcome)) === true;
  } catch (err) {
    ports.log?.("warn", "deliverSettlement failed", { runId: run.runId, error: describeError(err) });
    return false;
  }
}
