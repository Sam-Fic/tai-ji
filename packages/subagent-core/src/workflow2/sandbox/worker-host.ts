/**
 * Worker 宿主（workflow-redesign trunk，api.md「Worker ↔ Host IPC 消息协议」7 条）。
 *
 * `new Worker(code, { eval: true, workerData })` 启动沙箱线程；出站消息（worker→host）
 * 五类 step-call / phase / log / return / error，入站消息（host→worker）两类
 * step-result / abort。宿主侧不做任何时间窗判死（ADR-0190）：worker 异常退出（exit
 * 且无 return/error 消息）由引擎按事实收敛 failed，不重试不自动恢复。
 */

import { Worker } from "node:worker_threads";

import type { StepOutcomeEnvelope } from "../domain/types.ts";
import { buildWorkerScript, type WorkerDataPayload } from "./worker-script-builder.ts";

/** Worker → Host 出站消息（判别联合，7 条协议的 5 条出站成员）。 */
export type WorkerOutboundMessage =
	| { type: "step-call"; stepIndex: number; opts: unknown; phase?: string; pendingIndexes?: number[] }
	| { type: "phase"; phase: string }
	| { type: "log"; level: "log" | "warn" | "error"; message: string }
	| { type: "return"; value: unknown }
	| { type: "error"; code: string; message: string };

/** Worker 退出信息（code = 退出码；error = 线程级异常载荷，通常先于 exit 触发）。 */
export type WorkerExitInfo = {
	exitCode: number;
	/** 线程级 error 载荷（未捕获异常 / eval 源码语法错误等）；无 error 事件退出时缺席。 */
	error?: string;
}

export type WorkerHostDeps = {
	payload: WorkerDataPayload;
	/** 出站消息消费点（引擎单点接线；异常不外溢）。 */
	onMessage: (message: WorkerOutboundMessage) => void;
	/** 退出消费点（引擎按「无 return/error 的 exit」收敛 failed）。 */
	onExit: (info: WorkerExitInfo) => void;
	/** 生成源码注入缝（测试可替换；缺省 buildWorkerScript）。 */
	buildSource?: (payload: WorkerDataPayload) => string;
}

/**
 * 沙箱 worker 句柄。生命周期：start() → 消息泵 → abortBroadcast()/terminate()。
 */
export class WorkflowWorkerHost {
  private worker: Worker | undefined;
  private readonly source: string;
  private readonly deps: WorkerHostDeps;
  private exited = false;

  // 显式字段赋值而非 TS 参数属性：strip-only 运行时（裸 Node 加载轻量探针）不支持
  // 参数属性变换。
  constructor(deps: WorkerHostDeps) {
    this.deps = deps;
    this.source = (deps.buildSource ?? buildWorkerScript)(deps.payload);
  }

  /** 启动 worker（消息泵接线；重复调用幂等拒绝）。 */
  start(): void {
    if (this.worker !== undefined) return;
    const worker = new Worker(this.source, {
      eval: true,
      // 结构化通道只传 args/ctx；scriptSource 已内联进 eval 源码——消除
      // workerData.scriptPath 加载锚载体（F20），跨升级快照不可被外部改写。
      workerData: { args: this.deps.payload.args, ctx: this.deps.payload.ctx },
    });
    this.worker = worker;
    worker.on("message", (raw: unknown) => {
      const message = asOutboundMessage(raw);
      if (message === undefined) return;
      this.deps.onMessage(message);
    });
    // 线程级异常载荷（未捕获同步 throw / eval 源码语法错误等）：worker 线程自身通常
    // 随后 exit，且 error 事件恒先于 exit——捕获后随退出信息交引擎（run.settled.error
    // 可操作化，脚本语法错误的位置就在载荷里）。此前此处空 catch 吞事件，线程崩溃
    // 只能收敛成无诊断的「exited without a script settlement」。
    let threadError: string | undefined;
    worker.on("error", (err: Error) => {
      threadError = err instanceof Error ? err.message : String(err);
    });
    worker.on("exit", (exitCode: number) => {
      if (this.exited) return;
      this.exited = true;
      this.deps.onExit({ exitCode, ...(threadError !== undefined ? { error: threadError } : {}) });
    });
  }

  /** 是否已退出。 */
  get isExited(): boolean {
    return this.exited;
  }

  /** 回发步骤结果（ReplaySettleOrder 释放序由引擎保证后调）。 */
  postStepResult(stepIndex: number, envelope: StepOutcomeEnvelope, replayed: boolean): void {
    this.worker?.postMessage({ type: "step-result", stepIndex, envelope, replayed });
  }

  /** 广播中止信号（触发沙箱 AbortController.abort(reason) + 在途步骤信封化失败）。 */
  abortBroadcast(reason: string): void {
    this.worker?.postMessage({ type: "abort", reason });
  }

  /** 终止线程（abortBroadcast 之后由引擎调用；返回退出码 Promise，异常吞为 -1）。 */
  terminate(): Promise<number> {
    const worker = this.worker;
    if (worker === undefined) return Promise.resolve(-1);
    return worker
      .terminate()
      .then((code) => code)
      .catch(() => -1);
  }
}

/** 出站消息形态守卫（非协议形态静默丢弃，不炸宿主）。 */
function asOutboundMessage(raw: unknown): WorkerOutboundMessage | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.type !== "string") return undefined;
  switch (record.type) {
    case "step-call":
      return asStepCallMessage(record);
    case "phase":
      return asPhaseMessage(record);
    case "log":
      return asLogMessage(record);
    case "return":
      return { type: "return", value: record.value };
    case "error":
      return asErrorMessage(record);
    default:
      return undefined;
  }
}

/** step-call 帧（stepIndex 必须是 number，可选 phase/pendingIndexes 形态清洗）。 */
function asStepCallMessage(record: Record<string, unknown>): WorkerOutboundMessage | undefined {
  if (typeof record.stepIndex !== "number") return undefined;
  return {
    type: "step-call",
    stepIndex: record.stepIndex,
    opts: record.opts,
    ...(typeof record.phase === "string" ? { phase: record.phase } : {}),
    ...(Array.isArray(record.pendingIndexes)
      ? { pendingIndexes: record.pendingIndexes.filter((n): n is number => typeof n === "number") }
      : {}),
  };
}

function asPhaseMessage(record: Record<string, unknown>): WorkerOutboundMessage | undefined {
  if (typeof record.phase !== "string") return undefined;
  return { type: "phase", phase: record.phase };
}

/** log 帧（level 白名单外归 log；message 必须 string）。 */
function asLogMessage(record: Record<string, unknown>): WorkerOutboundMessage | undefined {
  if (typeof record.message !== "string") return undefined;
  return {
    type: "log",
    level: record.level === "warn" || record.level === "error" ? record.level : "log",
    message: record.message,
  };
}

/** error 帧（code 非 string 降 script_error，message 非 string 归 String()）。 */
function asErrorMessage(record: Record<string, unknown>): WorkerOutboundMessage {
  return {
    type: "error",
    code: typeof record.code === "string" ? record.code : "script_error",
    message: typeof record.message === "string" ? record.message : String(record.message ?? ""),
  };
}
