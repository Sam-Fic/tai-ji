/**
 * B4 G4-1 引擎测试基建：可配置 fake WorkflowPorts + 脚本构造 + 手工 run log 写入。
 * 零定时器 / 零轮询 / 零 sleep：waitFor 为纯事件驱动 notifier（条件满足即 resolve）。
 */

import { isPidAlive, readPidStartTimeSec } from "../../../shared/file-lock.ts";
import { WorkflowOpError } from "../../application/errors.ts";
import type { WorkflowRunEvent } from "../../domain/events.ts";
import type {
  ExecutionOwner,
  ModelSelection,
  SpillRef,
  StepKind,
  StepOutcomeEnvelope,
  TokenCounters,
  WorkflowRunSpec,
} from "../../domain/types.ts";
import type { OwnerProbes } from "../../engine/ownership.ts";
import type {
  AgentDispatchInput,
  AgentDispatchResult,
  SettlementDeliveryInput,
  WorkflowPorts,
} from "../../engine/ports.ts";
import { workflowRunLogPath, workflowRunSpillDir } from "../../persistence/paths.ts";
import { RunLogWriter, type PendingRunLogEvent } from "../../persistence/run-log-store.ts";

export const HOST_DEFAULT: ModelSelection = { provider: "host", modelId: "default" };

export type EffectRunInput = {
  name: string;
  input: unknown;
  idempotencyKey: string;
  runId: string;
  stepIndex: number;
  attempt: number;
  workspace: string;
  signal: AbortSignal;
};

export type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function workflowScript(name: string, body: string): string {
  return `/* @pi-meta
name: ${name}
description: ${name} test workflow
phases:
  - main
*/
${body}`;
}

export function makeOwnerProbes(overrides: Partial<OwnerProbes> = {}): OwnerProbes {
  return {
    isPidAlive: (pid) => isPidAlive(pid),
    readStartTimeSec: (pid) => readPidStartTimeSec(pid),
    ...overrides,
  };
}

export function okResult(value: unknown, usage?: TokenCounters): AgentDispatchResult {
  const rawText = JSON.stringify(value) ?? "null";
  return {
    envelope: { ok: true, value, rawText },
    ...(usage !== undefined ? { usage } : {}),
  };
}

export function okEnvelope(value: unknown): StepOutcomeEnvelope {
  return { ok: true, value, rawText: JSON.stringify(value) ?? "null" };
}

export function failureEnvelope(code: string, message: string): StepOutcomeEnvelope {
  return { ok: false, error: { code, message } };
}

export class FakeWorkflowPorts implements WorkflowPorts {
  workspacePath: string;
  hostDefault: ModelSelection = HOST_DEFAULT;
  hostDefaultUnavailable = false;
  /** 可选解析变换钩子（测试宿主规范化/条件失败注入用；未设走默认 unavailableProviders 规则）。 */
  resolveModelTransform?: (input: { selection?: ModelSelection }) => ModelSelection;
  unavailableProviders = new Set<string>(["unavailable"]);
  frontierRelease: boolean | ((input: {
    runId: string;
    steps: ReadonlyArray<{ stepIndex: number; kind: StepKind; name: string; attempt: number }>;
  }) => boolean | Promise<boolean>) = true;
  deliverResult = true;

  agentCalls: AgentDispatchInput[] = [];
  effectCalls: EffectRunInput[] = [];
  pendingRegistrations: Array<{ id: string; name: string; resumed?: boolean }> = [];
  unregisterCalls: Array<{ id: string; reason: string }> = [];
  deliveries: SettlementDeliveryInput[] = [];
  logs: Array<{ level: string; message: string; data?: unknown }> = [];

  private readonly effectHandlers = new Map<string, (input: EffectRunInput) => StepOutcomeEnvelope | Promise<StepOutcomeEnvelope>>();
  private agentHandler: (input: AgentDispatchInput) => Promise<AgentDispatchResult> = async (input) =>
    okResult({ step: input.stepIndex, name: input.opts.name }, { input: 10, output: 5 });
  private readonly waiters: Array<{ predicate: () => boolean; resolve: () => void }> = [];

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath;
  }

  setAgentHandler(handler: (input: AgentDispatchInput) => Promise<AgentDispatchResult>): void {
    this.agentHandler = handler;
  }

  registerEffect(name: string, handler: (input: EffectRunInput) => StepOutcomeEnvelope | Promise<StepOutcomeEnvelope>): void {
    this.effectHandlers.set(name, handler);
  }

  notifyChange(): void {
    const pending = [...this.waiters];
    this.waiters.length = 0;
    for (const waiter of pending) {
      if (waiter.predicate()) waiter.resolve();
      else this.waiters.push(waiter);
    }
  }

  waitFor(predicate: () => boolean): Promise<void> {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push({ predicate, resolve });
    });
  }

  resolveModel(input: { selection?: ModelSelection }): ModelSelection {
    if (this.resolveModelTransform !== undefined) return this.resolveModelTransform(input);
    if (input.selection === undefined) {
      if (this.hostDefaultUnavailable) throw new WorkflowOpError("model_unavailable", "host default model unavailable");
      return { ...this.hostDefault };
    }
    if (this.unavailableProviders.has(input.selection.provider)) {
      throw new WorkflowOpError("model_unavailable", `model ${input.selection.provider}/${input.selection.modelId} unavailable`);
    }
    return { ...input.selection };
  }

  async dispatchAgent(input: AgentDispatchInput): Promise<AgentDispatchResult> {
    this.agentCalls.push(input);
    this.notifyChange();
    return this.agentHandler(input);
  }

  hasEffect(name: string): boolean {
    return this.effectHandlers.has(name);
  }

  async runEffect(input: EffectRunInput): Promise<StepOutcomeEnvelope> {
    this.effectCalls.push(input);
    this.notifyChange();
    const handler = this.effectHandlers.get(input.name);
    if (handler === undefined) return failureEnvelope("unknown_effect", `unknown effect: ${input.name}`);
    return handler(input);
  }

  registerPending(input: { id: string; name: string; resumed?: boolean }): void {
    this.pendingRegistrations.push(input);
    this.notifyChange();
  }

  unregisterPending(id: string, reason: string): void {
    this.unregisterCalls.push({ id, reason });
    this.notifyChange();
  }

  deliverSettlement(input: SettlementDeliveryInput): boolean {
    this.deliveries.push(input);
    this.notifyChange();
    return this.deliverResult;
  }

  areFrontierStepsReleased(input: {
    runId: string;
    steps: ReadonlyArray<{ stepIndex: number; kind: StepKind; name: string; attempt: number }>;
  }): boolean | Promise<boolean> {
    if (typeof this.frontierRelease === "function") return this.frontierRelease(input);
    return this.frontierRelease;
  }

  workspace(): string {
    return this.workspacePath;
  }

  log(level: "info" | "warn" | "error", message: string, data?: unknown): void {
    this.logs.push({ level, message, ...(data !== undefined ? { data } : {}) });
  }
}

/** 手工写一个 running run log（死主 / unknown owner / 损坏回放依据等构造用）。 */
export function writeManualRun(input: {
  dataDir: string;
  mainSessionId: string;
  runId: string;
  scriptSource: string;
  owner: ExecutionOwner;
  args?: Record<string, unknown>;
  workspace?: string;
  extraEvents?: PendingRunLogEvent[];
}): { runLogPath: string; artifactsDir: string } {
  const runLogPath = workflowRunLogPath(input.mainSessionId, input.runId, input.dataDir);
  const artifactsDir = workflowRunSpillDir(input.mainSessionId, input.dataDir);
  const spec: WorkflowRunSpec = {
    scriptSource: input.scriptSource,
    args: input.args ?? {},
    workspace: input.workspace ?? "/workspace",
  };
  const writer = new RunLogWriter(runLogPath, 1);
  writer.append({
    type: "run.created",
    runId: input.runId,
    mainSessionId: input.mainSessionId,
    owner: input.owner,
    spec,
  });
  for (const event of input.extraEvents ?? []) writer.append(event);
  return { runLogPath, artifactsDir };
}

export function spillRefOf(events: readonly WorkflowRunEvent[], stepIndex: number): SpillRef | undefined {
  for (const event of events) {
    if (event.type === "step.settled" && event.stepIndex === stepIndex) return event.spill;
  }
  return undefined;
}
