/**
 * running actor（本进程对某 running run 的唯一执行归属句柄，B4 G4-1）。
 *
 * 职责：持有运行期内存实体（run / events）、RunLogWriter 游标、worker host、closed /
 * settling 同步闸门、在途 callId 映射、派发中止 AbortController 与回放期状态。
 *
 * 边界（与设计 §6.1 一致）：
 * - actor 不自行写 run log：所有事件写入经 RunRepository.mutateActor / mutateRun 的
 *   ctx.stage / ctx.commit（actor 只提供 writer 游标与内存实体供事务上下文更新）；
 * - closed 为同步闸门：stop / discard / 终态结算后立即置位，迟到 worker 帧（call /
 *   call-result / call-aborted / return / error / exit）与在途派发回执一律忽略；
 * - claimSettlement 为一次性同步闸门：return / error / exit 竞速时只有首个胜出者
 *   落 run.settled，绝不双写终局事件；
 * - 不设任何时间窗 / 判死（ADR-0190）：生命周期只由事件、退出事实与显式操作推进。
 */

import type { ReplayReleaseState } from "../domain/replay-order.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import type {
  Step,
  StepKind,
  StepOutcomeEnvelope,
  WorkflowRun,
} from "../domain/types.ts";
import type { RunLogWriter } from "../persistence/run-log-store.ts";
import type { RegisteredRunActor } from "../persistence/run-repository.ts";
import type { WorkflowWorkerHost } from "../sandbox/worker-host.ts";

/** 在途 call 记录（callId → 步骤身份；abort / 迟到回执判定用）。 */
export interface TrackedCall { // oe-exempt:20261221:framework:B4 actor 调用跟踪记录（跨层消费类型，单实现常态）
  callId: number;
  stepIndex: number;
  attempt: number;
  kind: StepKind;
  name: string;
  inputHash: string;
}

/** 回放期状态（resume 创建；call 到达序对应 stepIndex，已落定步按历史首次落定序释放）。 */
export interface ReplayContext { // oe-exempt:20261221:framework:B4 actor 回放状态契约（跨层消费类型，单实现常态）
  /** 历史步骤快照（resume 提交后 run.steps 的副本；frontier 为 interrupted）。 */
  steps: Step[];
  /** 已落定步骤的完整回放信封（result 或 spill 严格读回）。 */
  envelopes: Map<number, StepOutcomeEnvelope>;
  /** 历史落定序释放闸状态（releaseReplayPrefix reducer 状态）。 */
  releaseState: ReplayReleaseState;
  /** 已到达但尚未释放的 stepIndex → callId（按历史序释放时回发对应 callId）。 */
  callIds: Map<number, number>;
}

/** RunActor 构造入参。 */
export interface RunActorInit { // oe-exempt:20261221:framework:B4 actor 构造契约（跨层消费类型，单实现常态）
  run: WorkflowRun;
  events: WorkflowRunEvent[];
  writer: RunLogWriter;
  runLogPath: string;
  artifactsDir: string;
}

export class RunActor implements RegisteredRunActor {
  readonly runId: string;
  readonly mainSessionId: string;
  readonly runLogPath: string;
  readonly artifactsDir: string;
  run: WorkflowRun;
  events: WorkflowRunEvent[];
  readonly writer: RunLogWriter;

  /** 回放期状态（仅 resume 创建的 actor 存在）。 */
  replay: ReplayContext | undefined;
  /** 当前代 call 到达序（成功形成 step / 匹配历史步时递增；即下一 call 的 stepIndex）。 */
  callOrdinal = 0;

  // 跨 attempt 复用逻辑 stepIndex 的 run 级映射，重放时随新 worker 的调用帧逐步重建。
  readonly callIdToStepIndex = new Map<number, number>();

  private worker: WorkflowWorkerHost | undefined;
  private closedFlag = false;
  private settlingFlag = false;
  private readonly abortController = new AbortController();
  private readonly trackedCalls = new Map<number, TrackedCall>();

  constructor(init: RunActorInit) {
    this.runId = init.run.runId;
    this.mainSessionId = init.run.mainSessionId;
    this.runLogPath = init.runLogPath;
    this.artifactsDir = init.artifactsDir;
    this.run = init.run;
    this.events = init.events;
    this.writer = init.writer;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get isSettling(): boolean {
    return this.settlingFlag;
  }

  get workerHost(): WorkflowWorkerHost | undefined {
    return this.worker;
  }

  attachWorker(worker: WorkflowWorkerHost): void {
    this.worker = worker;
  }

  /** 同步关闭闸门（幂等）：关闭后迟到帧与在途派发回执全部忽略。 */
  close(): void {
    this.closedFlag = true;
  }

  /** 中止在途派发信号（幂等；不改 closed）。 */
  abortSignal(reason: string): void {
    if (!this.abortController.signal.aborted) this.abortController.abort(reason);
  }

  /** 一次性结算闸门（同步置位）：true = 本次调用获得结算权。 */
  claimSettlement(): boolean {
    if (this.settlingFlag || this.closedFlag) return false;
    this.settlingFlag = true;
    return true;
  }

  /** 释放 worker 线程（幂等；不设判死时限）。 */
  async disposeWorker(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    if (worker === undefined) return;
    await worker.dispose();
  }

  trackCall(call: TrackedCall): void {
    this.trackedCalls.set(call.callId, call);
  }

  untrackCall(callId: number): void {
    this.trackedCalls.delete(callId);
  }

  getTrackedCall(callId: number): TrackedCall | undefined {
    return this.trackedCalls.get(callId);
  }

  clearTrackedCalls(): void {
    this.trackedCalls.clear();
  }
}
