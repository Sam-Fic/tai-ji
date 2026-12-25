/**
 * running actor 的终局结算与清理（B4 G4-1，从 run-driver 拆出）。
 *
 * 结算路径（return / error / exit / 外部失败）共用：run.settled 落盘（含 result / spill /
 * error 规范化与 spill 写失败降级为 failed）→ 关闭 actor 与 worker → 投递首条终局通知
 * （notifyId = wf-done:<runId>）→ 注销 pending（reason = 终局 outcome）。
 * 顺序契约（先投递后注销）：注销 pending 会唤醒 collect_results 等挂起消费方，必须先让终局
 * 通知真投递进 outbox，否则消费方读到未注册占位而抢跑真结果。无终局投递的 stop / interrupt
 * 路径只做清理并注销 pending（不发终局通知）。
 */

import type { StepOutcomeEnvelope, WorkflowRun } from "../domain/types.ts";
import { maxSpillPart, spillOutcomeEnvelope } from "../persistence/spill.ts";
import type { RunMutationResult, RunRepository } from "../persistence/run-repository.ts";
import type { WorkflowPorts } from "./ports.ts";
import type { RunActor } from "./run-actor.ts";
import {
  collectSpillRefs,
  describeError,
  safeRawText,
  tryJsonSerialize,
} from "./run-driver-support.ts";
import { deliverRunSettlement, type TerminalOutcome } from "./settlement-delivery.ts";

/** 关闭 actor 并清理资源（幂等；本函数不注销 pending——注销时机归调用方按是否投递终局通知裁决）。 */
export async function closeAndCleanupActor(
  repo: RunRepository,
  actor: RunActor,
): Promise<void> {
  actor.close();
  actor.abortSignal("closed");
  try {
    const worker = actor.workerHost;
    if (worker !== undefined) {
      worker.abort("closed");
      await actor.disposeWorker();
    }
  } finally {
    // disposeWorker 抛错仍须清理跟踪表并摘出在册 actor（防泄漏 actor 阻塞后续控制面判定），错误继续上抛。
    actor.clearTrackedCalls();
    repo.unregisterActor(actor);
  }
}

/** 结算后收尾：清理 → 投递终局通知 → 注销 pending（注销必达，不被投递异常阻断）。 */
export async function finalizeTerminal(
  repo: RunRepository,
  ports: WorkflowPorts,
  actor: RunActor,
  run: WorkflowRun,
  outcome: TerminalOutcome,
): Promise<void> {
  await closeAndCleanupActor(repo, actor);
  try {
    deliverRunSettlement(ports, run, outcome);
  } finally {
    ports.unregisterPending(actor.runId, outcome);
  }
}

/** 脚本正常 return：result 可序列化判定 / spill 阈值判定 / run.settled completed。 */
export async function settleCompleted(
  repo: RunRepository,
  ports: WorkflowPorts,
  actor: RunActor,
  value: unknown,
): Promise<void> {
  const holder: { outcome: TerminalOutcome } = { outcome: "completed" };
  let result: RunMutationResult | undefined;
  try {
    result = await repo.mutateActor(actor, (ctx) => {
      if (actor.closed) return;
      if (value === undefined) {
        ctx.stage({ type: "run.settled", outcome: "completed" });
        ctx.commit();
        holder.outcome = "completed";
        return;
      }
      const envelopeCandidate: StepOutcomeEnvelope = { ok: true, value, rawText: safeRawText(value) };
      const serialized = tryJsonSerialize(envelopeCandidate);
      if (!serialized.ok) {
        ctx.stage({ type: "run.settled", outcome: "failed", error: `value_not_serializable: ${serialized.message}` });
        ctx.commit();
        holder.outcome = "failed";
        return;
      }
      try {
        const part = maxSpillPart(actor.runId, collectSpillRefs(actor.events)) + 1;
        const spill = spillOutcomeEnvelope(envelopeCandidate, {
          artifactsDir: actor.artifactsDir,
          runId: actor.runId,
          part,
        });
        if (spill !== undefined) {
          ctx.stage({ type: "run.settled", outcome: "completed", resultSpill: spill });
        } else {
          ctx.stage({ type: "run.settled", outcome: "completed", result: value });
        }
        ctx.commit();
        holder.outcome = "completed";
      } catch (err) {
        ctx.stage({ type: "run.settled", outcome: "failed", error: `spill_write_failed: ${describeError(err)}` });
        ctx.commit();
        holder.outcome = "failed";
      }
    });
  } catch (err) {
    ports.log?.("error", "workflow settle failed", { runId: actor.runId, error: describeError(err) });
    try {
      await closeAndCleanupActor(repo, actor);
    } finally {
      ports.unregisterPending(actor.runId, "failed");
    }
    return;
  }
  if (result === undefined) return;
  await finalizeTerminal(repo, ports, actor, result.run, holder.outcome);
}

/** 失败结算（脚本 throw / worker exit / worker 启动失败 / spill 写失败）。 */
export async function settleFailedWithError(
  repo: RunRepository,
  ports: WorkflowPorts,
  actor: RunActor,
  error: string,
): Promise<void> {
  let result: RunMutationResult | undefined;
  try {
    result = await repo.mutateActor(actor, (ctx) => {
      if (actor.closed) return;
      ctx.stage({ type: "run.settled", outcome: "failed", error });
      ctx.commit();
    });
  } catch (err) {
    ports.log?.("error", "workflow settle failed", { runId: actor.runId, error: describeError(err) });
    try {
      await closeAndCleanupActor(repo, actor);
    } finally {
      ports.unregisterPending(actor.runId, "failed");
    }
    return;
  }
  if (result === undefined) return;
  await finalizeTerminal(repo, ports, actor, result.run, "failed");
}
