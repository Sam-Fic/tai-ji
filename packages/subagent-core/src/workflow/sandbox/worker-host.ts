/**
 * workflow worker 宿主句柄（B3 G3-3）。
 *
 * 职责边界：只管 worker_threads 线程生命周期与协议帧转发——启动、出站校验转发、
 * postCallResult、abort、dispose、退出事实上报。不做任何领域语义：不解释 return /
 * error 的含义、不派生 step / seq / replay / effect 注册表、不 import domain apply /
 * engine（这些归 B4 引擎）。不设任何时间窗判死（ADR-0190）：worker 退出只由
 * error / exit 事件的事实驱动上报。
 *
 * abort 契约（在途 call 结算由 host 负责，不依赖 worker 回执）：abort(reason) 向
 * worker 发 abort 帧并把 host 置为 aborting，然后对每个「已收到 call 帧且尚未被
 * postCallResult 结算」的 callId 各发一帧 `call-aborted`（WorkerOutbound 的 host 合成
 * 成员），信封为 { ok:false, error:{ code:"aborted", message: reason } }——即使下游
 * 派发挂死，调用方也能立即结算。abort 之后迟到的 call 帧同样立即以该帧结算而不进入
 * 在途集合；postCallResult 在 aborting 后被忽略（worker 侧已自行以 aborted 结算）。
 *
 * dispose 契约：幂等（同一 promise，重复调用返回同一引用）；只 terminate 一次；不设
 * 等待超时；等 worker.terminate() 的 promise 落定后确保 onExit 恰好上报一次；
 * dispose 调用后不再向 onMessage 投递任何消息。
 */

import { Worker } from "node:worker_threads";

import type { StepOutcomeEnvelope } from "../domain/types.ts";
import { buildWorkerScript, type WorkerPayload } from "./worker-script-builder.ts";
import type { WorkerOutbound } from "./worker-protocol.ts";

/** Worker 退出信息（exitCode = 线程退出码；error = 线程级异常载荷，通常先于 exit 触发）。 */
export type WorkerExitInfo = {
  exitCode: number;
  /** 线程级 error 载荷（脚本语法错误 / 异步未捕获异常等）；无 error 事件退出时缺席。 */
  error?: string;
};

export interface WorkflowWorkerHostDeps { // oe-exempt:20261221:framework:B3 宿主接线契约（跨层消费类型，单实现常态）
  payload: WorkerPayload;
  /** 出站帧消费点（校验后的协议帧 + abort 合成的 call-aborted 帧）。 */
  onMessage(message: WorkerOutbound): void;
  /** 退出事实消费点（恰好一次）。 */
  onExit(info: WorkerExitInfo): void;
  /** 生成源码注入缝（测试可替换；缺省 buildWorkerScript）。 */
  buildSource?: (payload: WorkerPayload) => string;
  /** workerData 覆盖缝（缺省 { args, ctx }；仅测试注入用）。 */
  workerData?: unknown;
}

/** 沙箱 worker 句柄。生命周期：start() → 消息泵 → abort() / dispose()。 */
export class WorkflowWorkerHost {
  private readonly deps: WorkflowWorkerHostDeps;
  private readonly source: string;
  private worker: Worker | undefined;
  private exited = false;
  private aborting = false;
  private abortReason: string | undefined;
  private suppressMessages = false;
  private threadError: string | undefined;
  private disposePromise: Promise<void> | undefined;
  private readonly pendingCallIds = new Set<number>();

  constructor(deps: WorkflowWorkerHostDeps) {
    this.deps = deps;
    this.source = (deps.buildSource ?? buildWorkerScript)(deps.payload);
  }

  /** 是否已退出（exit 事件已上报，或被 dispose 收束）。 */
  get isExited(): boolean {
    return this.exited;
  }

  /** 启动 worker（幂等：重复调用无副作用；dispose 后不再启动）。 */
  start(): void {
    if (this.worker !== undefined || this.suppressMessages) return;
    const payload = this.deps.payload;
    const workerData =
      this.deps.workerData !== undefined ? this.deps.workerData : { args: payload.args, ctx: payload.ctx };
    const worker = new Worker(this.source, { eval: true, workerData });
    this.worker = worker;
    worker.on("message", (raw: unknown) => {
      if (this.suppressMessages || this.exited) return;
      const message = asWorkerOutbound(raw);
      if (message === undefined) return;
      if (message.type === "call") {
        this.handleWorkerCall(message);
        return;
      }
      this.deps.onMessage(message);
    });
    worker.on("error", (error: Error) => {
      if (this.threadError !== undefined) return;
      this.threadError = error instanceof Error ? error.message : String(error);
    });
    worker.on("exit", (exitCode: number) => {
      this.finishExit(exitCode);
    });
  }

  /** 回发步骤结果（call-result 入站帧）。 */
  postCallResult(callId: number, envelope: StepOutcomeEnvelope): void {
    if (this.suppressMessages || this.exited || this.aborting) return;
    this.pendingCallIds.delete(callId);
    this.worker?.postMessage({ type: "call-result", callId, envelope });
  }

  /** 中止：向 worker 发 abort 帧，并把 host 追踪的在途 call 逐个以 aborted 结算。 */
  abort(reason: string): void {
    if (this.aborting || this.exited || this.suppressMessages) return;
    this.aborting = true;
    const message = typeof reason === "string" ? reason : String(reason);
    this.abortReason = message;
    const worker = this.worker;
    if (worker !== undefined) {
      try {
        worker.postMessage({ type: "abort", reason: message });
      } catch (error) {
        // best-effort：线程已不可达（已退出 / 端口关闭）时 abort 帧无处可送——把投递失败
        // 原因记入 threadError 让随后的 onExit 仍带诊断，在途 call 仍在下方逐个结算。
        if (this.threadError === undefined) {
          this.threadError = error instanceof Error ? error.message : String(error);
        }
      }
    }
    const callIds = [...this.pendingCallIds];
    this.pendingCallIds.clear();
    for (const callId of callIds) {
      this.deps.onMessage({ type: "call-aborted", callId, envelope: abortedEnvelope(message) });
    }
  }

  /** 释放：幂等、terminate 一次、不设超时；dispose 后不再 onMessage。 */
  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise;
    this.suppressMessages = true;
    const worker = this.worker;
    if (worker === undefined) {
      this.disposePromise = Promise.resolve();
      return this.disposePromise;
    }
    this.disposePromise = worker
      .terminate()
      .catch(() => -1)
      .then((code) => {
        this.finishExit(typeof code === "number" ? code : -1);
      });
    return this.disposePromise;
  }

  /** 追踪 call 帧：aborting 后迟到帧立即以 aborted 结算，其余入在途集合后转发。 */
  private handleWorkerCall(frame: Extract<WorkerOutbound, { type: "call" }>): void {
    if (this.aborting) {
      const reason = this.abortReason === undefined ? "aborted" : this.abortReason;
      this.deps.onMessage({ type: "call-aborted", callId: frame.callId, envelope: abortedEnvelope(reason) });
      return;
    }
    this.pendingCallIds.add(frame.callId);
    this.deps.onMessage(frame);
  }

  /** 退出上报闸门：onExit 恰好一次。 */
  private finishExit(exitCode: number): void {
    if (this.exited) return;
    this.exited = true;
    this.pendingCallIds.clear();
    const error = this.threadError;
    this.deps.onExit(error !== undefined ? { exitCode, error } : { exitCode });
  }
}

function abortedEnvelope(reason: string): StepOutcomeEnvelope {
  return { ok: false, error: { code: "aborted", message: reason } };
}

/** 出站帧形态守卫（非协议形态静默丢弃；不截断 / 不改写字段内容）。 */
function asWorkerOutbound(raw: unknown): WorkerOutbound | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  switch (record.type) {
    case "call":
      return asCallFrame(record);
    case "phase":
      return typeof record.name === "string" ? { type: "phase", name: record.name } : undefined;
    case "log":
      if (typeof record.message !== "string") return undefined;
      return {
        type: "log",
        level: record.level === "warn" || record.level === "error" ? record.level : "log",
        message: record.message,
      };
    case "return":
      return { type: "return", value: record.value };
    case "error":
      return {
        type: "error",
        code: typeof record.code === "string" ? record.code : "script_threw",
        message: typeof record.message === "string" ? record.message : String(record.message ?? ""),
      };
    default:
      return undefined;
  }
}

function asCallFrame(record: Record<string, unknown>): WorkerOutbound | undefined {
  if (typeof record.callId !== "number" || !Number.isInteger(record.callId)) return undefined;
  const phase = typeof record.phase === "string" ? record.phase : undefined;
  if (record.kind === "agent") {
    return {
      type: "call",
      callId: record.callId,
      kind: "agent",
      opts: record.opts,
      ...(phase !== undefined ? { phase } : {}),
    };
  }
  if (record.kind === "effect") {
    if (typeof record.name !== "string") return undefined;
    return {
      type: "call",
      callId: record.callId,
      kind: "effect",
      name: record.name,
      input: record.input,
      ...(phase !== undefined ? { phase } : {}),
    };
  }
  return undefined;
}
