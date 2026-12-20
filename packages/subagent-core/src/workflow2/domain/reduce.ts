/**
 * 共享纯函数折叠 reduce(events) → WorkflowRun（workflow-redesign trunk）。
 *
 * 全部只读视图（引擎内存态 / resume 回放 / workflow_control status / 对账补投 /
 * 后续画布与托盘）等价于本函数的折叠产物（I8 单源折叠）。零 IO 零重依赖：
 * 输入是已反序列化的事件数组，输出是聚合视图。
 *
 * 落地不变量：
 * - I1 终局不可逆：terminal 经状态机拒一切事件（转移表无 terminal 出边）。
 * - I4 终局无在途步骤：run.settled 应用时将全部 running 步骤原子收敛为 cancelled
 *   并补齐 settledAt。
 * - I5 步骤序号单调与阶段实例强归属：stepIndex 必须 === 当前步数（0,1,2...），
 *   phaseOccurrenceIndex 必须引用已存在的阶段实例。
 * - I8 事件流严格有序与日志有界：seq 从 1 起严格 +1（断档即 stream_corrupted）；
 *   run.logged 折叠硬帽 MAX_RUN_LOG_EVENTS 条，超帽仅保留 1 条 truncated 标记。
 */

import {
  JournalCorruptedError,
  MAX_RUN_LOG_EVENTS,
  MAX_RUN_LOG_MESSAGE_CHARS,
  type LifecycleState,
  type PhaseOccurrence,
  type RunLogEntry,
  type Step,
  type UsageSummary,
  type WorkflowRun,
  type WorkflowRunEvent,
} from "./types.ts";
import { transitionLifecycle } from "./machine.ts";

/** 折叠入口：空数组非法（事件流至少含首事件 run.created）。 */
export function reduce(events: readonly WorkflowRunEvent[]): WorkflowRun {
  if (events.length === 0) {
    throw new JournalCorruptedError("empty event stream (missing first frame run.created)");
  }
  let run: WorkflowRun | undefined;
  for (const event of events) {
    run = applyEvent(run, event);
  }
  return run as WorkflowRun;
}

/** 单事件应用（机器转移先行，apply 在后——非法转移直接抛，零部分应用）。
 * 导出给引擎做内存视图的增量同步（写侧与折叠同源，禁止第二套折叠）。 */
export function applyEvent(prev: WorkflowRun | undefined, event: WorkflowRunEvent): WorkflowRun {
  const lifecycle = prev === undefined ? "init" : stateOf(prev);
  const nextLifecycle = transitionLifecycle(lifecycle, event);
  assertSeqContinuity(prev, event);

  const run: WorkflowRun =
		prev === undefined
		  ? initRun(event)
		  : { ...prev, lifecycle: nextLifecycle as LifecycleState };

  switch (event.type) {
    case "run.created":
      return run;
    case "phase.entered":
      return applyPhaseEntered(run, event);
    case "step.started":
      return applyStepStarted(run, event);
    case "step.settled":
      return applyStepSettled(run, event);
    case "run.logged":
      return applyRunLogged(run, event);
    default:
      // 其余全部是 run 级状态事件（model/中断/续跑/终局）；非法 type 已被
      // transitionLifecycle 在上方拒止，不会落入此分支。
      return applyRunStateEvent(run, event);
  }
}

/** seq 严格 +1 校验（首事件 seq === 1；I8）。磁盘读侧 journal-store 亦校验，此处
 * 对一切消费路径（内存事件注入 / 测试）兜底同一不变量。 */
function assertSeqContinuity(prev: WorkflowRun | undefined, event: WorkflowRunEvent): void {
  if (prev !== undefined && event.seq !== prev.seq + 1) {
    throw new JournalCorruptedError(`seq gap: expected ${prev.seq + 1}, got ${event.seq} (type=${event.type})`);
  }
  if (prev === undefined && event.seq !== 1) {
    throw new JournalCorruptedError(`first frame seq must be 1, got ${event.seq}`);
  }
}

/** run 级状态事件折叠（model/中断/续跑/终局；执行流事件归各自的 apply*）。 */
function applyRunStateEvent(run: WorkflowRun, event: WorkflowRunEvent): WorkflowRun {
  switch (event.type) {
    case "model.overridden": {
      run.modelOverride = {
        provider: event.provider,
        modelId: event.modelId,
        ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
      };
      break;
    }
    case "run.interrupted": {
      run.interruptCause = event.cause;
      run.interruptReason = event.reason;
      break;
    }
    case "run.resumed":
      run.host = event.host;
      break;
    case "run.settled":
      return applyRunSettled(run, event);
    default:
      // 不可达：执行流事件走各自的 apply*，非法转移已被 transitionLifecycle 拒止。
      throw new JournalCorruptedError(`unsupported run-state event: ${event.type}`);
  }
  run.seq = event.seq;
  run.lastEventTs = event.ts;
  return run;
}

/** 折叠视图的当前状态（持久态；折叠产物的 lifecycle 即状态机态）。 */
function stateOf(run: WorkflowRun): "init" | "running" | "interrupted" | "terminal" {
  return run.lifecycle === "terminal" ? "terminal" : run.lifecycle;
}

/** 首事件初始化聚合（run.created 是唯一进入点）。 */
function initRun(event: WorkflowRunEvent): WorkflowRun {
  if (event.type !== "run.created") {
    throw new JournalCorruptedError(`first frame must be run.created, got ${event.type}`);
  }
  return {
    spec: {
      runId: event.runId,
      mainSessionId: event.mainSessionId,
      workflowName: event.workflowName,
      ...(event.slug !== undefined ? { slug: event.slug } : {}),
      displayScriptPath: event.displayScriptPath,
      scriptSource: event.scriptSource,
      ...(event.declaredPhases !== undefined ? { declaredPhases: event.declaredPhases } : {}),
      args: event.args,
      ...(event.model !== undefined ? { model: event.model } : {}),
      ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
    },
    ...(event.host !== undefined ? { host: event.host } : {}),
    lifecycle: "running",
    phaseOccurrences: [],
    steps: new Map(),
    logs: [],
    logsTruncated: false,
    usageTotal: { input: 0, output: 0, totalTokens: 0 },
    seq: event.seq,
    lastEventTs: event.ts,
  };
}

function applyPhaseEntered(run: WorkflowRun, event: Extract<WorkflowRunEvent, { type: "phase.entered" }>): WorkflowRun {
  // occurrenceIndex 单调（同 phase 多轮重入各占独立实例；回退即漂移）。
  if (event.occurrenceIndex !== run.phaseOccurrences.length) {
    throw new JournalCorruptedError(
      `phase occurrenceIndex must be ${run.phaseOccurrences.length}, got ${event.occurrenceIndex}`,
    );
  }
  const occurrence: PhaseOccurrence = {
    occurrenceIndex: event.occurrenceIndex,
    phase: event.phase,
    enteredAt: event.ts,
    stepIndices: [],
  };
  run.phaseOccurrences.push(occurrence);
  run.seq = event.seq;
  run.lastEventTs = event.ts;
  return run;
}

function applyStepStarted(run: WorkflowRun, event: Extract<WorkflowRunEvent, { type: "step.started" }>): WorkflowRun {
  // I5：stepIndex 严格单调（0,1,2...），重复 / 回归 / 跳号都视为流漂移。
  if (event.stepIndex !== run.steps.size) {
    throw new JournalCorruptedError(
      `stepIndex must be ${run.steps.size} (monotonic 0,1,2...), got ${event.stepIndex}`,
    );
  }
  // I5 强归属：phaseOccurrenceIndex 必须引用已存在的阶段实例。
  let phase: string | undefined;
  if (event.phaseOccurrenceIndex !== undefined) {
    const occurrence = run.phaseOccurrences[event.phaseOccurrenceIndex];
    if (occurrence === undefined) {
      throw new JournalCorruptedError(
        `step ${event.stepIndex} binds unknown phaseOccurrenceIndex ${event.phaseOccurrenceIndex}`,
      );
    }
    phase = occurrence.phase;
    if (event.phase !== undefined && event.phase !== occurrence.phase) {
      throw new JournalCorruptedError(
        `step ${event.stepIndex} phase '${event.phase}' contradicts bound occurrence '${occurrence.phase}'`,
      );
    }
  }
  const step: Step = {
    stepIndex: event.stepIndex,
    attempt: event.attempt,
    name: event.name,
    ...(event.phaseOccurrenceIndex !== undefined
      ? { phaseOccurrenceIndex: event.phaseOccurrenceIndex }
      : {}),
    ...(phase !== undefined ? { phase } : event.phase !== undefined ? { phase: event.phase } : {}),
    ...(event.callSiteId !== undefined ? { callSiteId: event.callSiteId } : {}),
    inputHash: event.inputHash,
    reuse: event.reuse,
    startedAt: event.ts,
    status: "running",
    ...(event.memberSubagentId !== undefined ? { memberSubagentId: event.memberSubagentId } : {}),
    ...(event.model !== undefined ? { model: event.model } : {}),
    ...(event.thinkingLevel !== undefined ? { thinkingLevel: event.thinkingLevel } : {}),
  };
  run.steps.set(event.stepIndex, step);
  if (event.phaseOccurrenceIndex !== undefined) {
    run.phaseOccurrences[event.phaseOccurrenceIndex]?.stepIndices.push(event.stepIndex);
  }
  run.seq = event.seq;
  run.lastEventTs = event.ts;
  return run;
}

function applyStepSettled(run: WorkflowRun, event: Extract<WorkflowRunEvent, { type: "step.settled" }>): WorkflowRun {
  const step = run.steps.get(event.stepIndex);
  if (step === undefined) {
    throw new JournalCorruptedError(`step.settled for unknown stepIndex ${event.stepIndex}`);
  }
  if (step.status !== "running") {
    throw new JournalCorruptedError(
      `step ${event.stepIndex} settled twice (status=${step.status})`,
    );
  }
  if (event.attempt !== step.attempt) {
    throw new JournalCorruptedError(
      `step ${event.stepIndex} attempt mismatch: started ${step.attempt}, settled ${event.attempt}`,
    );
  }
  const usage = event.usage;
  run.steps.set(event.stepIndex, {
    ...step,
    status: event.outcome,
    settledAt: event.ts,
    durationMs: event.durationMs,
    ...(event.result !== undefined ? { result: event.result } : {}),
    ...(event.spillRef !== undefined ? { spillRef: event.spillRef } : {}),
    ...(event.spillSha256 !== undefined ? { spillSha256: event.spillSha256 } : {}),
    ...(event.memberSubagentId !== undefined ? { memberSubagentId: event.memberSubagentId } : {}),
    ...(event.sessionFile !== undefined ? { sessionFile: event.sessionFile } : {}),
    ...(event.toolCallCount !== undefined ? { toolCallCount: event.toolCallCount } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(event.error !== undefined ? { error: event.error } : {}),
  });
  run.usageTotal = addUsage(run.usageTotal, usage);
  run.seq = event.seq;
  run.lastEventTs = event.ts;
  return run;
}

function applyRunLogged(run: WorkflowRun, event: Extract<WorkflowRunEvent, { type: "run.logged" }>): WorkflowRun {
  // I8 硬帽：折叠视图最多保留 MAX_RUN_LOG_EVENTS 条真实日志；溢出场景下折叠产物
  // 仅追加 1 条截断标记（写侧在事件流里只写 1 条 truncated 事件，读侧对历史超帽
  // 流兜底同语义——不放大事件数）。早退也必须推进 run.seq/lastEventTs：截断标记
  // 之后仍有后续事件（resume 的 run.resumed / model.overridden 等），漏推进会
  // 被 seq 严格 +1 校验误判为断档炸掉整个折叠。
  if (run.logs.length >= MAX_RUN_LOG_EVENTS) {
    if (!run.logsTruncated) {
      run.logs.push({
        seq: event.seq,
        ts: event.ts,
        level: "warn",
        message: `run log truncated at ${MAX_RUN_LOG_EVENTS} entries`,
        truncated: true,
      });
      run.logsTruncated = true;
    }
    run.seq = event.seq;
    run.lastEventTs = event.ts;
    return run;
  }
  const entry: RunLogEntry = {
    seq: event.seq,
    ts: event.ts,
    level: event.level,
    message: event.message.length > MAX_RUN_LOG_MESSAGE_CHARS
      ? `${event.message.slice(0, MAX_RUN_LOG_MESSAGE_CHARS)}…`
      : event.message,
    ...(event.phaseOccurrenceIndex !== undefined ? { phaseOccurrenceIndex: event.phaseOccurrenceIndex } : {}),
    ...(event.phase !== undefined ? { phase: event.phase } : {}),
    ...(event.truncated === true ? { truncated: true } : {}),
  };
  run.logs.push(entry);
  if (event.truncated === true) run.logsTruncated = true;
  run.seq = event.seq;
  run.lastEventTs = event.ts;
  return run;
}

function applyRunSettled(run: WorkflowRun, event: Extract<WorkflowRunEvent, { type: "run.settled" }>): WorkflowRun {
  // I4：全部 running 步骤原子收敛为 cancelled 并补齐 settledAt（根治终局在途残留）。
  const steps = new Map<number, Step>();
  for (const [index, step] of run.steps) {
    if (step.status === "running") {
      steps.set(index, { ...step, status: "cancelled", settledAt: event.ts });
    } else {
      steps.set(index, step);
    }
  }
  run.steps = steps;
  run.outcome = event.outcome;
  run.settlement = {
    outcome: event.outcome,
    settledAt: event.ts,
    ...(event.result !== undefined ? { result: event.result } : {}),
    ...(event.spillRef !== undefined ? { spillRef: event.spillRef } : {}),
    ...(event.spillSha256 !== undefined ? { spillSha256: event.spillSha256 } : {}),
    ...(event.error !== undefined ? { error: event.error } : {}),
    ...(event.failedSteps !== undefined ? { failedSteps: event.failedSteps } : {}),
  };
  run.seq = event.seq;
  run.lastEventTs = event.ts;
  return run;
}

/** 可选数值字段合并（双侧均缺省 → undefined；任一在场 → 求和，缺席侧按零）。 */
function mergedAmount(total: number | undefined, add: number | undefined): number | undefined {
  if (total === undefined && add === undefined) return undefined;
  return (total ?? 0) + (add ?? 0);
}

/** 草稿事件（PendingEvent 同形；域层不反向依赖存储层，按同公式镜像）。 */
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
type DraftEvent = DistributiveOmit<WorkflowRunEvent, "seq" | "ts" | "v">;

/**
 * 校验先行专用：在 view 的**隔离克隆**上试应用一个事件（合法返回克隆，非法原样抛）。
 *
 * 为什么存在：写侧必须在 writer.append **之前**确认转移合法（非法事件落到磁盘 =
 * journal 永久不可折叠 + seq 已消耗的空洞），而 applyEvent 的 apply* 会对传入视图的
 * 嵌套容器原位变更（steps Map / phaseOccurrences 及其 stepIndices / logs），直接对
 * 活跃视图试应用会把「预检」变成「预提交」。克隆面恰好覆盖这些原位变更点，其余字段
 * 浅拷贝即可（apply 只整体换引用）。seq/ts 用占位值驱动与正式折叠同一套校验（机器
 * 转移 + I4/I5 + seq 续延）；调用方拿克隆只做合法性判定，不落地。
 */
export function previewEvent(view: WorkflowRun, event: DraftEvent): WorkflowRun {
  const draft = { v: 1, seq: view.seq + 1, ts: view.lastEventTs, ...event } as WorkflowRunEvent;
  const clone: WorkflowRun = {
    ...view,
    steps: new Map(view.steps),
    phaseOccurrences: view.phaseOccurrences.map((o) => ({ ...o, stepIndices: [...o.stepIndices] })),
    logs: [...view.logs],
    usageTotal: { ...view.usageTotal },
  };
  return applyEvent(clone, draft);
}

/** 用量累加（usage 缺席按零处理；totalTokens = input + output）。 */
function addUsage(total: UsageSummary, usage: UsageSummary | undefined): UsageSummary {
  if (usage === undefined) return total;
  const input = total.input + (usage.input ?? 0);
  const output = total.output + (usage.output ?? 0);
  const cacheRead = mergedAmount(total.cacheRead, usage.cacheRead);
  const cacheWrite = mergedAmount(total.cacheWrite, usage.cacheWrite);
  const cost = mergedAmount(total.cost, usage.cost);
  return {
    input,
    output,
    totalTokens: input + output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}
