/**
 * running actor 的 worker 驱动与步骤执行编排（B4 G4-1）。
 *
 * 职责：
 * - 创建并启动 WorkflowWorkerHost（onMessage / onExit 回调交本驱动）；
 * - worker call 帧处理：opts / effect 校验 → 分配 stepIndex（仅成功形成 step 递增）
 *   → 回放匹配（已落定步按历史首次落定序释放；frontier attempt+1 重派；新步 attempt=1）
 *   → 写 step.started → 派发 agent / effect → spill 判定 → 写 step.settled → 回发结果；
 * - worker return / error / exit 一次性结算（同步闸门 claimSettlement）→ 清理 + 终局通知；
 * - 迟到帧（closed 后）与在途派发回执一律忽略。
 *
 * 不设任何时间窗 / 判死（ADR-0190）；全部推进由 worker 帧、Promise 落定与显式操作驱动。
 */

import { agentInputHash, effectInputHash } from "../domain/input-hash.ts";
import { releaseReplayPrefix } from "../domain/replay-order.ts";
import type {
  ModelSelection,
  SpillRef,
  Step,
  StepOutcomeEnvelope,
  TokenCounters,
  WorkflowRun,
} from "../domain/types.ts";
import { maxSpillPart, spillOutcomeEnvelope } from "../persistence/spill.ts";
import type { RunMutationContext, RunMutationResult, RunRepository } from "../persistence/run-repository.ts";
import type { WorkerExitInfo, WorkflowWorkerHostDeps } from "../sandbox/worker-host.ts";
import type { WorkflowWorkerHost } from "../sandbox/worker-host.ts";
import type { WorkerOutbound } from "../sandbox/worker-protocol.ts";
import type { WorkerPayload } from "../sandbox/worker-script-builder.ts";
import { translateCausedBy } from "./causal-translate.ts";
import { resolveStepModelWithPorts } from "./engine-support.ts";
import type { WorkflowPorts } from "./ports.ts";
import type { RunActor } from "./run-actor.ts";
import {
  collectSpillRefs,
  describeError,
  errorCodeOf,
  failureEnvelope,
  normalizeStepEnvelope,
  parseAgentOpts,
  type CallPreparation,
} from "./run-driver-support.ts";
import {
  closeAndCleanupActor,
  finalizeTerminal,
  settleCompleted,
  settleFailedWithError,
} from "./run-settlement.ts";

/** RunDriver 构造依赖。 */
export interface RunDriverDeps { // oe-exempt:20261221:framework:B4 驱动构造契约（跨层消费类型，单实现常态）
  repo: RunRepository;
  ports: WorkflowPorts;
  actor: RunActor;
  createWorker: (deps: WorkflowWorkerHostDeps) => WorkflowWorkerHost;
}

type CallFrame = Extract<WorkerOutbound, { type: "call" }>;

// InterruptReason 闭集（INTERRUPT_REASONS）只有 user_stop / shutdown / tree / owner_process_exited，
// 无模型错误专属 token：取「主动停下待人工恢复」的 user_stop（与 stop 后 interrupted 可续语义一致；
// owner_process_exited 会谎称进程已死）。具体模型失败原因经 ports.log(warn) 与 resumability.model_unavailable 透出。
const INTERRUPT_REASON_FOR_MODEL_FAILURE = "user_stop" as const;

type Allocation =
  | { type: "noop" }
  | { type: "dispatch"; stepIndex: number; attempt: number; model: ModelSelection }
  | { type: "failure_envelope"; envelope: StepOutcomeEnvelope }
  | { type: "run_failed" }
  | { type: "run_interrupted"; message: string };

export class RunDriver {
  private readonly repo: RunRepository;
  private readonly ports: WorkflowPorts;
  private readonly actor: RunActor;
  private readonly createWorker: (deps: WorkflowWorkerHostDeps) => WorkflowWorkerHost;

  constructor(deps: RunDriverDeps) {
    this.repo = deps.repo;
    this.ports = deps.ports;
    this.actor = deps.actor;
    this.createWorker = deps.createWorker;
  }

  /** 创建 worker host 并启动（抛错由调用方按 worker 启动失败结算）。 */
  startWorker(payload: WorkerPayload): void {
    const worker = this.createWorker({
      payload,
      onMessage: (message) => this.handleMessage(message),
      onExit: (info) => this.handleExit(info),
      log: (level, message, meta) => this.ports.log?.(level, message, { runId: this.actor.runId, ...meta }),
    });
    this.actor.attachWorker(worker);
    worker.start();
  }

  /** 引擎侧 worker 启动失败 / 内部异常时的一次性失败结算（claim 闸门保护）。 */
  async failRun(error: string): Promise<void> {
    if (this.actor.closed) return;
    if (!this.actor.claimSettlement()) return;
    await settleFailedWithError(this.repo, this.ports, this.actor, error);
  }

  /** 关闭 actor 并清理资源（无终局投递的中断路径专用；pendingReason 提供时注销 pending）。 */
  async closeAndCleanup(pendingReason?: string): Promise<void> {
    try {
      await closeAndCleanupActor(this.repo, this.actor);
    } finally {
      if (pendingReason !== undefined) this.ports.unregisterPending(this.actor.runId, pendingReason);
    }
  }

  // ── worker 帧处理 ────────────────────────────────────────────────────────

  private handleMessage(message: WorkerOutbound): void {
    if (this.actor.closed) return;
    switch (message.type) {
      case "call":
        void this.processCall(message);
        return;
      case "phase":
        return;
      case "log":
        this.ports.log?.(message.level === "log" ? "info" : message.level, message.message, {
          runId: this.actor.runId,
        });
        return;
      case "return":
        this.handleReturn(message.value);
        return;
      case "error":
        this.handleScriptError(message.code, message.message);
        return;
      case "call-aborted":
        this.actor.untrackCall(message.callId);
        return;
    }
  }

  private handleExit(info: WorkerExitInfo): void {
    const actor = this.actor;
    if (actor.closed) return;
    if (!actor.claimSettlement()) return;
    const error = info.error !== undefined
      ? `worker_exit: ${info.error}`
      : `worker_exit: exit code ${info.exitCode}`;
    void settleFailedWithError(this.repo, this.ports, this.actor, error);
  }

  private handleReturn(value: unknown): void {
    const actor = this.actor;
    if (actor.closed) return;
    if (!actor.claimSettlement()) return;
    void settleCompleted(this.repo, this.ports, this.actor, value);
  }

  private handleScriptError(code: string, message: string): void {
    const actor = this.actor;
    if (actor.closed) return;
    if (!actor.claimSettlement()) return;
    const error = code === "script_threw" ? message : `${code}: ${message}`;
    void settleFailedWithError(this.repo, this.ports, this.actor, error);
  }

  // ── call 帧处理 ──────────────────────────────────────────────────────────

  private postEnvelope(callId: number, envelope: StepOutcomeEnvelope): void {
    if (this.actor.closed) return;
    this.actor.workerHost?.postCallResult(callId, envelope);
  }

  private postFailure(callId: number, code: string, message: string): void {
    this.postEnvelope(callId, failureEnvelope(code, message));
  }

  private async processCall(frame: CallFrame): Promise<void> {
    const actor = this.actor;
    if (actor.closed) return;
    const callId = frame.callId;
    const preparation = this.prepareCall(frame, callId);
    if (preparation === undefined) return;

    const state: { allocation: Allocation } = { allocation: { type: "noop" } };
    let result: RunMutationResult | undefined;
    try {
      result = await this.repo.mutateActor(actor, (ctx) => {
        if (actor.closed) return;
        const stepIndex = actor.callOrdinal;
        const history = actor.replay?.steps[stepIndex];
        if (actor.replay !== undefined && history !== undefined) {
          this.allocateFromHistory(ctx, actor, history, preparation, frame, state);
          return;
        }
        this.allocateNewStep(ctx, actor, stepIndex, preparation, frame, state);
      });
    } catch (err) {
      this.ports.log?.("error", "workflow call allocation failed", {
        runId: actor.runId,
        callId,
        error: describeError(err),
      });
      if (!actor.closed) {
        await this.failRun(`internal_error: ${describeError(err)}`).catch(() => undefined);
      }
      return;
    }
    if (result === undefined) return;
    const allocation = state.allocation;
    if (allocation.type === "failure_envelope") {
      this.postEnvelope(callId, allocation.envelope);
      return;
    }
    if (allocation.type === "run_failed") {
      await finalizeTerminal(this.repo, this.ports, actor, result.run, "failed");
      return;
    }
    if (allocation.type === "run_interrupted") {
      // frontier 模型解析失败不是脚本 agent() 业务失败：不塞失败信封让脚本继续跑（后续不同调用会
      // 拿未推进的 ordinal 撞旧 frontier 触发 replay_mismatch 永久 failed）。改写 run.interrupted
      // 保持可恢复中断（用户修好模型/配额或 setModel 后可 resume），清理 worker 且不写 run.settled。
      this.ports.log?.(
        "warn",
        "workflow run interrupted before step dispatch: model unavailable (fix model/quota or workflow_control setModel, then resume)",
        { runId: actor.runId, error: allocation.message },
      );
      await this.closeAndCleanup("interrupted");
      return;
    }
    if (allocation.type === "dispatch") {
      await this.dispatchAndSettle(callId, preparation, allocation);
    }
  }

  private prepareCall(frame: CallFrame, callId: number): CallPreparation | undefined {
    if (frame.kind === "agent") {
      const parsed = parseAgentOpts(frame.opts);
      if (!parsed.ok) {
        this.postFailure(callId, "invalid_step_opts", parsed.message);
        return undefined;
      }
      try {
        const hash = agentInputHash({
          prompt: parsed.opts.prompt,
          name: parsed.opts.name,
          ...(parsed.opts.agent !== undefined ? { agent: parsed.opts.agent } : {}),
          ...(parsed.opts.schema !== undefined ? { schema: parsed.opts.schema } : {}),
        });
        return {
          kind: "agent",
          opts: parsed.opts,
          ...(parsed.declared !== undefined ? { declared: parsed.declared } : {}),
          hash,
          name: parsed.opts.name,
        };
      } catch (err) {
        this.postFailure(callId, "invalid_step_opts", `agent opts not hashable: ${describeError(err)}`);
        return undefined;
      }
    }
    if (typeof frame.name !== "string") {
      this.postFailure(callId, "invalid_step_opts", "effect name must be a string");
      return undefined;
    }
    if (!this.ports.hasEffect(frame.name)) {
      this.postFailure(callId, "unknown_effect", `unknown effect: ${frame.name}`);
      return undefined;
    }
    try {
      const hash = effectInputHash({ name: frame.name, input: frame.input });
      return { kind: "effect", name: frame.name, input: frame.input, hash };
    } catch (err) {
      this.postFailure(callId, "invalid_step_opts", `effect input not hashable: ${describeError(err)}`);
      return undefined;
    }
  }

  private allocateFromHistory(
    ctx: RunMutationContext,
    actor: RunActor,
    history: Step,
    preparation: CallPreparation,
    frame: CallFrame,
    state: { allocation: Allocation },
  ): void {
    const callId = frame.callId;
    const phase = frame.phase;
    const stepIndex = history.stepIndex;
    const mismatch = this.replayMismatchReason(history, preparation);
    if (mismatch !== undefined) {
      ctx.stage({ type: "run.settled", outcome: "failed", error: `replay_mismatch: ${mismatch}` });
      ctx.commit();
      state.allocation = { type: "run_failed" };
      return;
    }
    if (history.status === "done" || history.status === "failed") {
      const replay = actor.replay;
      const envelope = replay?.envelopes.get(stepIndex);
      if (replay === undefined || envelope === undefined) {
        ctx.stage({
          type: "run.settled",
          outcome: "failed",
          error: `replay_unavailable: missing replay envelope for settled step ${stepIndex}`,
        });
        ctx.commit();
        state.allocation = { type: "run_failed" };
        return;
      }
      actor.callOrdinal += 1;
      actor.callIdToStepIndex.set(callId, stepIndex);
      replay.callIds.set(stepIndex, callId);
      const released = releaseReplayPrefix(replay.releaseState, stepIndex);
      replay.releaseState = released.next;
      for (const releasedIndex of released.released) {
        const releasedCallId = replay.callIds.get(releasedIndex);
        const releasedEnvelope = replay.envelopes.get(releasedIndex);
        if (releasedCallId === undefined || releasedEnvelope === undefined) continue;
        replay.callIds.delete(releasedIndex);
        actor.workerHost?.postCallResult(releasedCallId, releasedEnvelope);
      }
      state.allocation = { type: "noop" };
      return;
    }
    if (history.status !== "interrupted") {
      ctx.stage({
        type: "run.settled",
        outcome: "failed",
        error: `replay_mismatch: historical step ${stepIndex} has unexpected status ${history.status}`,
      });
      ctx.commit();
      state.allocation = { type: "run_failed" };
      return;
    }
    const declared = preparation.kind === "agent" ? preparation.declared : undefined;
    const model = this.resolveEffectiveModel(ctx.currentRun(), declared);
    if (!model.ok) {
      ctx.stage({ type: "run.interrupted", reason: INTERRUPT_REASON_FOR_MODEL_FAILURE });
      ctx.commit();
      state.allocation = { type: "run_interrupted", message: model.message };
      return;
    }
    const attempt = history.attempt + 1;
    const causedBy = this.resolveCausedBy(actor, stepIndex, frame.causedByCallIds);
    ctx.stage({
      type: "step.started",
      stepIndex,
      kind: preparation.kind,
      attempt,
      name: preparation.name,
      ...(phase !== undefined ? { phase } : {}),
      inputHash: preparation.hash,
      model: model.model,
      ...(causedBy !== undefined ? { causedBy } : {}),
      ...(frame.dispatchChain !== undefined ? { dispatchChain: frame.dispatchChain } : {}),
    });
    ctx.commit();
    actor.callOrdinal += 1;
    actor.callIdToStepIndex.set(callId, stepIndex);
    state.allocation = { type: "dispatch", stepIndex, attempt, model: model.model };
  }

  private allocateNewStep(
    ctx: RunMutationContext,
    actor: RunActor,
    stepIndex: number,
    preparation: CallPreparation,
    frame: CallFrame,
    state: { allocation: Allocation },
  ): void {
    const declared = preparation.kind === "agent" ? preparation.declared : undefined;
    const model = this.resolveEffectiveModel(ctx.currentRun(), declared);
    if (!model.ok) {
      ctx.stage({ type: "run.interrupted", reason: INTERRUPT_REASON_FOR_MODEL_FAILURE });
      ctx.commit();
      state.allocation = { type: "run_interrupted", message: model.message };
      return;
    }
    const causedBy = this.resolveCausedBy(actor, stepIndex, frame.causedByCallIds);
    ctx.stage({
      type: "step.started",
      stepIndex,
      kind: preparation.kind,
      attempt: 1,
      name: preparation.name,
      ...(frame.phase !== undefined ? { phase: frame.phase } : {}),
      inputHash: preparation.hash,
      model: model.model,
      ...(causedBy !== undefined ? { causedBy } : {}),
      ...(frame.dispatchChain !== undefined ? { dispatchChain: frame.dispatchChain } : {}),
    });
    ctx.commit();
    actor.callOrdinal += 1;
    actor.callIdToStepIndex.set(frame.callId, stepIndex);
    state.allocation = { type: "dispatch", stepIndex, attempt: 1, model: model.model };
  }

  private resolveCausedBy(
    actor: RunActor,
    currentStepIndex: number,
    causedByCallIds: readonly number[] | undefined,
  ): number[] | undefined {
    if (causedByCallIds === undefined) return undefined;
    const resolveCallId = (callId: number): number | undefined => {
      const mapped = actor.callIdToStepIndex.get(callId);
      return mapped !== undefined && mapped < currentStepIndex ? mapped : undefined;
    };
    const causedBy = translateCausedBy(causedByCallIds, resolveCallId) ?? [];
    if (causedByCallIds.some((callId) => resolveCallId(callId) === undefined)) {
      this.ports.log?.("warn", "workflow causal predecessor callIds skipped", {
        runId: actor.runId,
        stepIndex: currentStepIndex,
        receivedCount: causedByCallIds.length,
        resolvedCount: causedBy.length,
      });
    }
    return causedBy;
  }

  private replayMismatchReason(history: Step, preparation: CallPreparation): string | undefined {
    if (history.kind !== preparation.kind) {
      return `step ${history.stepIndex} kind changed: history=${history.kind}, replay=${preparation.kind}`;
    }
    if (history.name !== preparation.name) {
      return `step ${history.stepIndex} name changed: history=${JSON.stringify(history.name)}, replay=${JSON.stringify(preparation.name)}`;
    }
    if (history.inputHash !== preparation.hash) {
      return `step ${history.stepIndex} inputHash changed: history=${history.inputHash}, replay=${preparation.hash}`;
    }
    return undefined;
  }

  private resolveEffectiveModel(
    run: WorkflowRun,
    declared: ModelSelection | undefined,
  ): { ok: true; model: ModelSelection } | { ok: false; message: string } {
    try {
      return { ok: true, model: resolveStepModelWithPorts(this.ports, run, declared) };
    } catch (err) {
      return { ok: false, message: describeError(err) };
    }
  }

  private async dispatchAndSettle(
    callId: number,
    preparation: CallPreparation,
    allocation: Extract<Allocation, { type: "dispatch" }>,
  ): Promise<void> {
    const actor = this.actor;
    if (actor.closed) return;
    const { stepIndex, attempt, model } = allocation;
    actor.trackCall({
      callId,
      stepIndex,
      attempt,
      kind: preparation.kind,
      name: preparation.name,
      inputHash: preparation.hash,
    });
    const signal = actor.signal;
    let envelope: StepOutcomeEnvelope;
    let subagentId: string | undefined;
    let usage: TokenCounters | undefined;
    if (preparation.kind === "agent") {
      try {
        const dispatched = await this.ports.dispatchAgent({
          runId: actor.runId,
          stepIndex,
          attempt,
          opts: preparation.opts,
          model,
          signal,
        });
        envelope = dispatched.envelope;
        subagentId = dispatched.subagentId;
        usage = dispatched.usage;
      } catch (err) {
        envelope = failureEnvelope(errorCodeOf(err) ?? "dispatch_failed", describeError(err));
      }
    } else {
      try {
        envelope = await this.ports.runEffect({
          name: preparation.name,
          input: preparation.input,
          idempotencyKey: `${actor.runId}:${stepIndex}`,
          runId: actor.runId,
          stepIndex,
          attempt,
          workspace: actor.run.spec.workspace,
          signal,
        });
      } catch (err) {
        envelope = failureEnvelope(errorCodeOf(err) ?? "effect_failed", describeError(err));
      }
    }
    actor.untrackCall(callId);
    if (actor.closed) return;
    const normalized = normalizeStepEnvelope(envelope);
    const outcome = normalized.ok ? "done" : "failed";
    const holder: { spillFailed: boolean } = { spillFailed: false };
    const settled = await this.repo.mutateActor(actor, (ctx) => {
      if (actor.closed) return;
      let spill: SpillRef | undefined;
      try {
        const part = maxSpillPart(actor.runId, collectSpillRefs(actor.events)) + 1;
        spill = spillOutcomeEnvelope(normalized, { artifactsDir: actor.artifactsDir, runId: actor.runId, part });
      } catch (err) {
        ctx.stage({ type: "run.settled", outcome: "failed", error: `spill_write_failed: ${describeError(err)}` });
        ctx.commit();
        holder.spillFailed = true;
        return;
      }
      ctx.stage({
        type: "step.settled",
        stepIndex,
        attempt,
        outcome,
        ...(spill !== undefined ? { spill } : { result: normalized }),
        ...(subagentId !== undefined ? { subagentId } : {}),
        ...(usage !== undefined ? { usage } : {}),
      });
      ctx.commit();
    });
    if (settled === undefined) return;
    if (holder.spillFailed) {
      await finalizeTerminal(this.repo, this.ports, actor, settled.run, "failed");
      return;
    }
    this.postEnvelope(callId, normalized);
  }

}
