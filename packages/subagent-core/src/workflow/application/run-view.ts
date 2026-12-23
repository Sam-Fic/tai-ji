/**
 * run 派生视图装配（设计 §8.2 派生字段；形状单源 = @zhushanwen/extension-protocol/workflow-contract）。
 *
 * 纯函数、零 IO：调用方（引擎）先查出 owner 活性与可续事实（settledReplayable /
 * frontierReleased / modelAvailable 经 inspectResumability 裁决），本模块只做视图
 * 拼装与 ops 派生——派生公式全量复用 domain/derive 与 domain/ops，不在这里另算一套。
 *
 * 字段纪律：
 * - ownerAlive：无 owner（interrupted / 终态）时 false；有 owner 时由 ownerLiveness 三态映射
 *   （unknown 不折算成 false）。
 * - workflowName = deriveWorkflowName(spec.scriptSource, runId)（解析失败回落 runId）。
 * - createdAt = createdAtOf(events)；elapsed = deriveElapsed(run, createdAt)。
 * - usageTotal = sumSettledUsage(events)（事件流累计，含历史 attempt；不是扁平 steps 求和）。
 * - step 视图 durationMs / totalTokens / cost 为派生字段；cost 依赖定价查询函数，
 *   本阶段缺省无定价源 → undefined（字段仍在视图类型中，不伪造 0）。
 */

import type {
  WorkflowRunView,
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
import type { WorkflowRunEvent } from "../domain/events.ts";
import { deriveOps } from "../domain/ops.ts";
import { toOwnerAlive } from "../engine/ownership.ts";
import type {
  ModelSelection,
  OwnerLiveness,
  ResumabilityResult,
  WorkflowRun,
} from "../domain/types.ts";

/** 定价查询（缺省 undefined = 无定价源；cost 派生为 undefined）。 */
export type ModelPricingLookup = (model: ModelSelection) => ModelPricing | undefined;

/** 视图派生入参（run + 事件流 + 归属/可续裁决 + 可选定价源）。 */
export interface RunViewInput { // oe-exempt:20261221:framework:B4 视图派生入参契约（跨层消费类型，单实现常态）
  run: WorkflowRun;
  events: readonly WorkflowRunEvent[];
  /** 仅 run.owner 存在时有效（无 owner 时视图 ownerAlive 恒 false）。 */
  ownerLiveness?: OwnerLiveness;
  /** 判定视角进程是否持有该 run 的 running actor（无 owner 传 false）。 */
  ownerIsSelf: boolean;
  resumability: ResumabilityResult;
  pricing?: ModelPricingLookup;
  /** spill 目录绝对路径（由持有 dataDir 的调用方用 workflowRunSpillDir 推导后传入）。 */
  artifactsDir: string;
  /** run log 绝对路径（由调用方用 workflowRunLogPath 推导后传入）。 */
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

/** 装配 WorkflowRunView（派生字段 + resumable + ops）。 */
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
    steps: run.steps.map((step) => deriveStepView(step, input.pricing)),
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
  };
}
