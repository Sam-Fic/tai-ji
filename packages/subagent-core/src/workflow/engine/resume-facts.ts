/**
 * 可续判定事实采集（设计 §6.3 第 2-4 步的 IO 侧事实；纯函数裁决仍归 domain/resumability）。
 *
 * 三个事实（任一查询失败按 fail-closed 置 false，不猜测）：
 * - settledReplayable：所有已落定步骤（done/failed）都有完整回放信封（内联 result 或
 *   spill 严格读回）；缺失/损坏 → false。同时产出回放信封表供 resume 复用。
 * - frontierReleased：frontier（未落定步骤：interrupted / running）对应的前一代子代理 /
 *   effect 已释放；无 frontier 恒 true。
 * - modelAvailable：frontier 每步将使用的生效模型（与执行 step.started 共用
 *   resolveStepModelWithPorts 公式：run.modelOverride > step 声明/上次固化模型 >
 *   spec.initialModel > 宿主缺省，统一经 ports.resolveModel 规范化）在当前目录/凭据下可用；
 *   无 frontier 恒 true。
 *
 * 只读：读 spill 文件与端口查询，不写盘、不改 run log。
 */

import { readSpillEnvelope } from "../persistence/spill.ts";
import type { StepOutcomeEnvelope, Step, WorkflowRun } from "../domain/types.ts";
import type { ResumabilityFacts } from "../domain/resumability.ts";
import type { WorkflowPorts } from "./ports.ts";
import { resolveStepModelWithPorts } from "./engine-support.ts";

/** 已落定步骤回放信封采集结果（失败带可操作原因，供 replay_unavailable 文案）。 */
export type ReplayEnvelopeCollection =
  | { ok: true; envelopes: Map<number, StepOutcomeEnvelope> }
  | { ok: false; reason: string };

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 采集全部已落定步骤（done/failed）的完整回放信封（result 优先，否则严格读 spill）。 */
export function collectReplayEnvelopes(run: WorkflowRun, artifactsDir: string): ReplayEnvelopeCollection {
  const envelopes = new Map<number, StepOutcomeEnvelope>();
  for (const step of run.steps) {
    if (step.status !== "done" && step.status !== "failed") continue;
    if (step.result !== undefined) {
      envelopes.set(step.stepIndex, step.result);
      continue;
    }
    if (step.spill === undefined) {
      return { ok: false, reason: `step ${step.stepIndex} has neither result nor spill` };
    }
    try {
      envelopes.set(step.stepIndex, readSpillEnvelope(step.spill, artifactsDir));
    } catch (err) {
      return { ok: false, reason: `step ${step.stepIndex} spill unreadable: ${describeError(err)}` };
    }
  }
  return { ok: true, envelopes };
}

/** frontier 步骤（未落定：interrupted，或崩溃残留 running）；按 stepIndex 升序。 */
export function frontierStepsOf(run: WorkflowRun): Step[] {
  return run.steps.filter((step) => step.status === "interrupted" || step.status === "running");
}

/** 可续事实评估结果（事实 + 复用的回放信封表）。 */
export interface ResumabilityEvaluation { // oe-exempt:20261221:framework:B4 可续事实评估结果（跨层消费类型，单实现常态）
  settledReplayable: boolean;
  frontierReleased: boolean;
  modelAvailable: boolean;
  envelopes: Map<number, StepOutcomeEnvelope>;
}

/** 采集可续判定第 2-4 步事实（只读；查询异常 fail-closed 为 false）。 */
export async function evaluateResumabilityFacts(input: {
  run: WorkflowRun;
  artifactsDir: string;
  ports: WorkflowPorts;
}): Promise<ResumabilityEvaluation> {
  const collection = collectReplayEnvelopes(input.run, input.artifactsDir);
  const settledReplayable = collection.ok;
  const envelopes = collection.ok ? collection.envelopes : new Map<number, StepOutcomeEnvelope>();
  const frontier = frontierStepsOf(input.run);

  let frontierReleased = true;
  if (frontier.length > 0) {
    try {
      const released = await input.ports.areFrontierStepsReleased({
        runId: input.run.runId,
        steps: frontier.map((step) => ({
          stepIndex: step.stepIndex,
          kind: step.kind,
          name: step.name,
          attempt: step.attempt,
        })),
      });
      frontierReleased = released === true;
    } catch {
      frontierReleased = false;
    }
  }

  let modelAvailable = true;
  for (const step of frontier) {
    try {
      // 预检时脚本尚未重放，step 显式声明以该 frontier 上次 step.started 固化的 step.model 为代理；
      // 候选优先级与规范化仍走与执行共用的 resolveStepModelWithPorts（override 恒优先）。
      resolveStepModelWithPorts(input.ports, input.run, step.model);
    } catch {
      modelAvailable = false;
      break;
    }
  }

  return { settledReplayable, frontierReleased, modelAvailable, envelopes };
}

/** 把评估结果组装成 inspectResumability 的入参事实。 */
export function toResumabilityFacts(
  run: WorkflowRun,
  ownerLiveness: ResumabilityFacts["ownerLiveness"],
  evaluation: ResumabilityEvaluation,
): ResumabilityFacts {
  return {
    status: run.status,
    ...(ownerLiveness !== undefined ? { ownerLiveness } : {}),
    settledReplayable: evaluation.settledReplayable,
    frontierReleased: evaluation.frontierReleased,
    modelAvailable: evaluation.modelAvailable,
  };
}
