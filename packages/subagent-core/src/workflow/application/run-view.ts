

import type {
  WorkflowRunView,
  WorkflowStaticDag,
  WorkflowStepView,
} from "@zhushanwen/extension-protocol/workflow-contract";

import {
  createdAtOf,
  deriveElapsed,
  deriveStepCost,
  deriveStepDurationMs,
  deriveStepTotalTokens,
  deriveTerminal,
  deriveWorkflowName,
  sumSettledUsage,
  type ModelPricing,
} from "../domain/derive.ts";
import { attributeInstances } from "./instance-attribution.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import { deriveOps } from "../domain/ops.ts";
import { toOwnerAlive } from "../engine/ownership.ts";
import type {
  ModelSelection,
  OwnerLiveness,
  ResumabilityResult,
  WorkflowRun,
} from "../domain/types.ts";


export type ModelPricingLookup = (model: ModelSelection) => ModelPricing | undefined;


export interface RunViewInput { // oe-exempt:20261221:framework:B4 视图派生入参契约（跨层消费类型，单实现常态）
  run: WorkflowRun;
  events: readonly WorkflowRunEvent[];
  /** scriptSource 静态蓝图（调用方在 run 加载时算一次传入；缺席 = 无静态骨架，视图不造键）。 */
  dag?: WorkflowStaticDag;
  
  ownerLiveness?: OwnerLiveness;
  
  ownerIsSelf: boolean;
  resumability: ResumabilityResult;
  pricing?: ModelPricingLookup;
  
  artifactsDir: string;
  
  runLogPath: string;
}

function deriveStepView(step: WorkflowRun["steps"][number], pricing: ModelPricingLookup | undefined): WorkflowStepView {
  const durationMs = deriveStepDurationMs(step);
  const totalTokens = deriveStepTotalTokens(step.usage);
  const cost = deriveStepCost(step.usage, pricing?.(step.model));
  return {
    stepIndex: step.stepIndex,
    kind: step.kind,
    attempt: step.attempt,
    name: step.name,
    ...(step.phase !== undefined ? { phase: step.phase } : {}),
    ...(step.causedBy !== undefined ? { causedBy: [...step.causedBy] } : {}),
    ...(step.dispatchChain !== undefined ? { dispatchChain: step.dispatchChain } : {}),
    inputHash: step.inputHash,
    status: step.status,
    startedAt: step.startedAt,
    ...(step.settledAt !== undefined ? { settledAt: step.settledAt } : {}),
    model: step.model,
    ...(step.subagentId !== undefined ? { subagentId: step.subagentId } : {}),
    ...(step.result !== undefined ? { result: step.result } : {}),
    ...(step.spill !== undefined ? { spill: step.spill } : {}),
    ...(step.usage !== undefined ? { usage: step.usage } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}


export function deriveRunView(input: RunViewInput): WorkflowRunView {
  const { run, events } = input;
  const ownerAlive = run.owner === undefined ? false : toOwnerAlive(input.ownerLiveness ?? "unknown");
  const ops = deriveOps({
    status: run.status,
    ownerLiveness: input.ownerLiveness,
    ownerIsSelf: input.ownerIsSelf,
    resumability: input.resumability,
  });
  const createdAt = createdAtOf(events);
  const stepViews = run.steps.map((step) => deriveStepView(step, input.pricing));
  return {
    runId: run.runId,
    mainSessionId: run.mainSessionId,
    workflowName: deriveWorkflowName(run.spec.scriptSource, run.runId),
    spec: {
      args: run.spec.args,
      workspace: run.spec.workspace,
      ...(run.spec.initialModel !== undefined ? { initialModel: run.spec.initialModel } : {}),
    },
    artifactsDir: input.artifactsDir,
    runLogPath: input.runLogPath,
    status: run.status,
    ...(run.owner !== undefined ? { owner: run.owner } : {}),
    ownerAlive,
    ...(run.modelOverride !== undefined ? { modelOverride: run.modelOverride } : {}),
    ...(run.interruptedReason !== undefined ? { interruptedReason: run.interruptedReason } : {}),
    steps: stepViews,
    ...(run.result !== undefined ? { result: run.result } : {}),
    ...(run.resultSpill !== undefined ? { resultSpill: run.resultSpill } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    seq: run.seq,
    createdAt,
    lastEventTs: run.lastEventTs,
    elapsed: deriveElapsed(run, createdAt),
    terminal: deriveTerminal(run.status),
    resumable: input.resumability,
    ops,
    usageTotal: sumSettledUsage(events),
    ...(input.dag !== undefined
      ? {
        dag: input.dag,
        // 实例归属 view-ready 投影（S-1-3）：匹配在视图派生单点算一次，renderer 只消费。
        instanceAttribution: attributeInstances(input.dag, stepViews),
      }
      : {}),
  };
}
