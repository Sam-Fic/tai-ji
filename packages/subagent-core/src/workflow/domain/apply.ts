/**
 * 事件应用（设计 §2.4 聚合不变量、§3.2 事件表、§4 状态机）——workflow 领域唯一写入语义。
 *
 * 纯函数、不可变、零 IO：applyEvent / replayRun 返回新实体，不修改入参 prev，
 * 返回实体的 steps 数组与每个 step 对象都新建（不回接入参引用，避免别名污染）。
 * 运行期内存实体增量同步与冷路径（resume / 冷读）按事件流重放共用本文件，无第二套 fold。
 *
 * 校验次序（先判后转再写，失败零部分应用）：
 * - 首帧：prev===undefined 时先判 `seq===1 && type==="run.created"`（否则 I2），
 *   再经状态机 init 转移；
 * - 后续帧：先判 `seq===prev.seq+1`（否则 I2），再经状态机转移
 *   （表外转移抛 IllegalTransitionError），最后按事件分支写字段
 *   （I5 / I6 / I7 违反抛 RunInvariantError）。
 */

import type { Step, WorkflowRun } from "./types.ts";
import type {
  ModelOverriddenEvent,
  RunCreatedEvent,
  RunInterruptedEvent,
  RunResumedEvent,
  RunSettledEvent,
  StepBoundEvent,
  StepSettledEvent,
  StepStartedEvent,
  WorkflowRunEvent,
} from "./events.ts";
import { transitionRunStatus } from "./machine.ts";
import { normalizeCausedBy } from "./causal-edge.ts";

/** 日志 / 重放不变量编号（I1 由字段不可变构造性保证，此处覆盖 I2 / I5 / I6 / I7）。 */
export type RunInvariant = "I2" | "I5" | "I6" | "I7";

/**
 * 领域内部错误：事件流不变量违反（I2 首帧/seq、I5 step 序号与 frontier、
 * I6 step.settled 匹配、I7 终局步骤收敛）。应用边界统一映射为 WorkflowOpError
 * （corrupt_run_log 等）；barrel 不导出。
 */
export class RunInvariantError extends Error {
  readonly invariant: RunInvariant;

  constructor(invariant: RunInvariant, message: string) {
    super(message);
    this.name = "RunInvariantError";
    this.invariant = invariant;
  }
}

/** 单事件应用：纯函数，返回新实体（不改入参 prev）。 */
export function applyEvent(prev: WorkflowRun | undefined, event: WorkflowRunEvent): WorkflowRun {
  if (prev === undefined) return applyFirstEvent(event);
  if (event.seq !== prev.seq + 1) {
    throw new RunInvariantError("I2", `seq 必须严格 +1：期望 ${prev.seq + 1}，实际 ${event.seq}（type=${event.type}）`);
  }
  // 状态机转移先于字段写入：表外转移直接抛 IllegalTransitionError，零部分应用。
  const nextStatus = transitionRunStatus(prev.status, event);
  const base: WorkflowRun = { ...prev, status: nextStatus, seq: event.seq, lastEventTs: event.ts };
  switch (event.type) {
    case "run.created":
      // 状态机在非 init 态已拒绝 run.created，不可达。
      throw new Error(`applyEvent 不可达：状态机已拒绝在 ${prev.status} 上重复 run.created`);
    case "step.started":
      return { ...base, steps: applyStepStarted(prev.steps, event) };
    case "step.bound":
      return { ...base, steps: applyStepBound(prev.steps, event) };
    case "step.settled":
      return { ...base, steps: applyStepSettled(prev.steps, event) };
    case "model.overridden":
      return applyModelOverridden(base, event);
    case "run.interrupted":
      return applyRunInterrupted(base, prev, event);
    case "run.resumed":
      return applyRunResumed(base, prev, event);
    case "run.settled":
      return applyRunSettled(base, prev, event);
  }
}

/** 按事件流重放重建实体（空事件流 = 缺少首帧 → I2）。 */
export function replayRun(events: readonly WorkflowRunEvent[]): WorkflowRun {
  let run: WorkflowRun | undefined;
  for (const event of events) {
    run = applyEvent(run, event);
  }
  if (run === undefined) {
    throw new RunInvariantError("I2", "事件流为空：缺少首帧 run.created");
  }
  return run;
}

// ── 首帧 ────────────────────────────────────────────────────────────────────

function applyFirstEvent(event: WorkflowRunEvent): WorkflowRun {
  if (event.seq !== 1 || event.type !== "run.created") {
    throw new RunInvariantError("I2", `首帧必须是 seq=1 的 run.created；实际 seq=${event.seq}, type=${event.type}`);
  }
  const created: RunCreatedEvent = event;
  const status = transitionRunStatus("init", created);
  return {
    runId: created.runId,
    mainSessionId: created.mainSessionId,
    spec: created.spec,
    status,
    owner: created.owner,
    steps: [],
    seq: created.seq,
    lastEventTs: created.ts,
  };
}

// ── step 事件 ────────────────────────────────────────────────────────────────

function cloneStep(step: Step): Step {
  return { ...step };
}

/** 所有返回的新实体 steps 数组与 step 对象都新建（transform 收到已克隆的 step）。 */
function mapSteps(steps: readonly Step[], transform: (step: Step) => Step = (step) => step): Step[] {
  return steps.map((step) => transform(cloneStep(step)));
}

function applyStepStarted(steps: readonly Step[], event: StepStartedEvent): Step[] {
  if (event.attempt === 1) {
    // I5：新 step 的 stepIndex === 当前步数（0,1,2... 连续无跳号）。
    if (event.stepIndex !== steps.length) {
      throw new RunInvariantError(
        "I5",
        `step.started(attempt=1) 要求 stepIndex === 当前步数 ${steps.length}，实际 ${event.stepIndex}`,
      );
    }
    const next = mapSteps(steps);
    next.push(buildRunningStep(event));
    return next;
  }
  // I5：attempt+1 只允许 frontier（status=interrupted）且 inputHash 与上一 attempt 相同。
  const current = steps[event.stepIndex];
  if (
    current === undefined ||
    current.stepIndex !== event.stepIndex ||
    current.status !== "interrupted" ||
    event.attempt !== current.attempt + 1 ||
    event.inputHash !== current.inputHash
  ) {
    throw new RunInvariantError(
      "I5",
      `step.started(stepIndex=${event.stepIndex}, attempt=${event.attempt}) 只允许 frontier（status=interrupted）attempt+1 且 inputHash 与上一 attempt 相同（实际 status=${current?.status ?? "missing"}, attempt=${current?.attempt ?? "missing"}）`,
    );
  }
  const next = mapSteps(steps);
  // 全新对象：上一 attempt 的 settledAt/result/spill/usage/subagentId 自然清空。
  next[event.stepIndex] = buildRunningStep(event);
  return next;
}

function buildRunningStep(event: StepStartedEvent): Step {
  const causedBy = normalizeCausedBy(event.causedBy);
  return {
    stepIndex: event.stepIndex,
    kind: event.kind,
    attempt: event.attempt,
    name: event.name,
    ...(event.phase !== undefined ? { phase: event.phase } : {}),
    ...(causedBy !== undefined ? { causedBy } : {}),
    ...(event.dispatchChain !== undefined ? { dispatchChain: event.dispatchChain } : {}),
    inputHash: event.inputHash,
    status: "running",
    startedAt: event.ts,
    model: event.model,
  };
}

function applyStepSettled(steps: readonly Step[], event: StepSettledEvent): Step[] {
  const current = steps[event.stepIndex];
  // I6：必须匹配当前 (stepIndex, attempt) 且该步 status=running；outcome 仅 done | failed。
  if (
    current === undefined ||
    current.stepIndex !== event.stepIndex ||
    current.attempt !== event.attempt ||
    current.status !== "running"
  ) {
    throw new RunInvariantError(
      "I6",
      `step.settled(${event.stepIndex}, attempt=${event.attempt}) 必须匹配当前 (stepIndex, attempt) 且该步 status=running（实际 status=${current?.status ?? "missing"}, attempt=${current?.attempt ?? "missing"}）`,
    );
  }
  const next = mapSteps(steps);
  next[event.stepIndex] = applySettledFields(current, event);
  return next;
}

/**
 * step.bound 只写匹配 (stepIndex, attempt) 且未落定（running / interrupted）的 step。
 * 迟到绑定（旧 attempt / 步已落定）按重放侧幂等 no-op 惯例忽略载荷而非抛 I6：绑定是
 * 留痕不是状态推进，抛错会把已重派步的旧 attempt 迟到回执升级成 run 日志损坏；忽略后
 * 增量同步与冷重放对同一事件流走同一纯分支，live ≡ reload（seq / lastEventTs 照常推进）。
 */
function applyStepBound(steps: readonly Step[], event: StepBoundEvent): Step[] {
  const current = steps[event.stepIndex];
  if (
    current === undefined ||
    current.stepIndex !== event.stepIndex ||
    current.attempt !== event.attempt ||
    (current.status !== "running" && current.status !== "interrupted")
  ) {
    return mapSteps(steps);
  }
  return mapSteps(steps, (step) =>
    step.stepIndex === event.stepIndex ? { ...step, subagentId: event.subagentId } : step,
  );
}

function applySettledFields(current: Step, event: StepSettledEvent): Step {
  const settled: Step = {
    ...current,
    status: event.outcome,
    settledAt: event.ts,
  };
  if (event.subagentId !== undefined) settled.subagentId = event.subagentId;
  if (event.result !== undefined) settled.result = event.result;
  if (event.spill !== undefined) settled.spill = event.spill;
  if (event.usage !== undefined) settled.usage = event.usage;
  return settled;
}

// ── run 级事件 ───────────────────────────────────────────────────────────────

function applyModelOverridden(base: WorkflowRun, event: ModelOverriddenEvent): WorkflowRun {
  // 整替 modelOverride（不合并旧字段）；只影响之后写入的 step.started（I8）。
  return { ...base, modelOverride: event.model, steps: mapSteps(base.steps) };
}

function applyRunInterrupted(base: WorkflowRun, prev: WorkflowRun, event: RunInterruptedEvent): WorkflowRun {
  const interrupted: WorkflowRun = {
    ...withoutOwner(base),
    interruptedReason: event.reason,
    steps: mapSteps(prev.steps, (step) => (step.status === "running" ? { ...step, status: "interrupted" } : step)),
  };
  return interrupted;
}

function applyRunResumed(base: WorkflowRun, prev: WorkflowRun, event: RunResumedEvent): WorkflowRun {
  return { ...base, owner: event.owner, steps: mapSteps(prev.steps) };
}

function applyRunSettled(base: WorkflowRun, prev: WorkflowRun, event: RunSettledEvent): WorkflowRun {
  // 状态机已按 outcome 三分派（completed/failed/cancelled）；终局清 owner，I7 收敛未终态步。
  const settled: WorkflowRun = {
    ...withoutOwner(base),
    steps: settleOpenSteps(prev.steps, event.ts),
  };
  if (event.result !== undefined) settled.result = event.result;
  if (event.resultSpill !== undefined) settled.resultSpill = event.resultSpill;
  if (event.error !== undefined) settled.error = event.error;
  return settled;
}

/** I7：终局时所有未终态步骤（running / interrupted）收敛为 cancelled 并补 settledAt。 */
function settleOpenSteps(steps: readonly Step[], settledAt: number): Step[] {
  return mapSteps(steps, (step) =>
    step.status === "running" || step.status === "interrupted" ? { ...step, status: "cancelled", settledAt } : step,
  );
}

/** 只 running 有 owner（I3）：interrupted / 终态清空 owner 字段本身（非置 undefined）。 */
function withoutOwner(run: WorkflowRun): WorkflowRun {
  const cleared: WorkflowRun = { ...run };
  delete cleared.owner;
  return cleared;
}
