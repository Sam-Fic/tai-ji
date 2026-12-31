

import { Worker } from "node:worker_threads";

import type { StepOutcomeEnvelope, WorkflowDispatchFrame } from "../domain/types.ts";
import { buildWorkerScript, type WorkerPayload } from "./worker-script-builder.ts";
import type { WorkerOutbound } from "./worker-protocol.ts";


export type WorkerExitInfo = {
  exitCode: number;
  
  error?: string;
};

export interface WorkflowWorkerHostDeps { // oe-exempt:20261221:framework:B3 宿主接线契约（跨层消费类型，单实现常态）
  payload: WorkerPayload;
  
  onMessage(message: WorkerOutbound): void;
  
  onExit(info: WorkerExitInfo): void;
  
  buildSource?: (payload: WorkerPayload) => string;
  
  workerData?: unknown;
  
  log?: (level: "warn" | "error", message: string, meta?: Record<string, unknown>) => void;
}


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

  
  get isExited(): boolean {
    return this.exited;
  }

  
  start(): void {
    if (this.worker !== undefined || this.suppressMessages) return;
    const payload = this.deps.payload;
    const workerData =
      this.deps.workerData !== undefined ? this.deps.workerData : { args: payload.args, ctx: payload.ctx };
    const worker = new Worker(this.source, { eval: true, workerData });
    this.worker = worker;
    worker.on("message", (raw: unknown) => {
      if (this.suppressMessages || this.exited) return;
      const message = asWorkerOutbound(raw, this.deps.log);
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

  
  postCallResult(callId: number, envelope: StepOutcomeEnvelope): void {
    if (this.suppressMessages || this.exited || this.aborting) return;
    this.pendingCallIds.delete(callId);
    this.worker?.postMessage({ type: "call-result", callId, envelope });
  }

  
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

  
  private handleWorkerCall(frame: Extract<WorkerOutbound, { type: "call" }>): void {
    if (this.aborting) {
      const reason = this.abortReason === undefined ? "aborted" : this.abortReason;
      this.deps.onMessage({ type: "call-aborted", callId: frame.callId, envelope: abortedEnvelope(reason) });
      return;
    }
    this.pendingCallIds.add(frame.callId);
    this.deps.onMessage(frame);
  }

  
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


function asWorkerOutbound(raw: unknown, log: WorkflowWorkerHostDeps["log"]): WorkerOutbound | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  switch (record.type) {
    case "call":
      return asCallFrame(record, log);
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

/** 帧可选字段（phase / causedByCallIds / dispatchChain）——畸形整字段丢弃并补 warn。 */
type CallFrameExtras = {
  phase?: string;
  causedByCallIds?: number[];
  dispatchChain?: WorkflowDispatchFrame[];
};

function resolveCallFrameExtras(record: Record<string, unknown>, log: WorkflowWorkerHostDeps["log"]): CallFrameExtras {
  const phase = typeof record.phase === "string" ? record.phase : undefined;
  const causedByCallIds = asCausalCallIds(record.causedByCallIds);
  if (record.causedByCallIds !== undefined && causedByCallIds === undefined) {
    log?.("warn", "workflow worker frame causedByCallIds malformed — field dropped", {
      callId: record.callId,
    });
  }
  const dispatchChain = asDispatchChain(record.dispatchChain);
  if (record.dispatchChain !== undefined && dispatchChain === undefined) {
    log?.("warn", "workflow worker frame dispatchChain malformed — field dropped", {
      callId: record.callId,
    });
  }
  return { phase, causedByCallIds, dispatchChain };
}

/** extras → 条件展开的帧可选字段（undefined 不产键）。 */
function callFrameOptionalFields(extras: CallFrameExtras): CallFrameExtras {
  return {
    ...(extras.phase !== undefined ? { phase: extras.phase } : {}),
    ...(extras.causedByCallIds !== undefined ? { causedByCallIds: extras.causedByCallIds } : {}),
    ...(extras.dispatchChain !== undefined ? { dispatchChain: extras.dispatchChain } : {}),
  };
}

function asCallFrame(record: Record<string, unknown>, log: WorkflowWorkerHostDeps["log"]): WorkerOutbound | undefined {
  if (typeof record.callId !== "number" || !Number.isInteger(record.callId)) return undefined;
  const extras = resolveCallFrameExtras(record, log);
  if (record.kind === "agent") {
    return {
      type: "call",
      callId: record.callId,
      kind: "agent",
      opts: record.opts,
      ...callFrameOptionalFields(extras),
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
      ...callFrameOptionalFields(extras),
    };
  }
  return undefined;
}

function asCausalCallIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.every((id) => typeof id === "number" && Number.isInteger(id) && id >= 0)) return undefined;
  return [...value];
}

/**
 * dispatchChain 帧校验：数组、每项 { line, column } 均为 ≥1 整数（脚本相对 1-based
 * 坐标）。畸形整字段丢弃（调用方补 warn）——静默放行半畸形链会让挂接坐标错位。
 */
function asDispatchChain(value: unknown): WorkflowDispatchFrame[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const frames: WorkflowDispatchFrame[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined;
    const record = item as Record<string, unknown>;
    if (!Number.isInteger(record.line) || (record.line as number) < 1) return undefined;
    if (!Number.isInteger(record.column) || (record.column as number) < 1) return undefined;
    frames.push({ line: record.line as number, column: record.column as number });
  }
  return frames;
}
