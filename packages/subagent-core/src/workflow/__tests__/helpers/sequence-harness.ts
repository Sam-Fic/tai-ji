/**
 * G4-3 序列矩阵测试基建：真实 WorkflowEngine + 真实 worker 线程 + 真实 mkdtemp
 * run log/spill（集成门控）+ 可注入 ownerProbes / createWorker / publishEvent。
 *
 * 复用 engine-harness 的 FakeWorkflowPorts / writeManualRun / ownerProbes，不重写重复件。
 * 仅通过公开构造选项注入（无 fake 后门）；零定时器 / 零 sleep / 零轮询：
 * 全部等待经 SequencePorts.waitFor 事件驱动，或直接 await 操作 promise。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

import { WorkflowOpError } from "../../application/errors.ts";
import {
  createEffectRegistry,
  type WorkflowEffectRegistry,
} from "../../application/effect-registry.ts";
import type { WorkflowRunEvent } from "../../domain/events.ts";
import type { ExecutionOwner, SpillRef, StepOutcomeEnvelope } from "../../domain/types.ts";
import { WorkflowEngine } from "../../engine/engine.ts";
import type { OwnerProbes } from "../../engine/ownership.ts";
import type { SettlementDeliveryInput } from "../../engine/ports.ts";
import { workflowRunLogPath, workflowRunSpillDir } from "../../persistence/paths.ts";
import { readRunLogEvents, type PendingRunLogEvent } from "../../persistence/run-log-store.ts";
import { readSpillEnvelope } from "../../persistence/spill.ts";
import type { RunEventPublisherInput } from "../../persistence/run-repository.ts";
import {
  WorkflowWorkerHost,
  type WorkerExitInfo,
  type WorkflowWorkerHostDeps,
} from "../../sandbox/worker-host.ts";
import type { WorkerOutbound } from "../../sandbox/worker-protocol.ts";
import {
  FakeWorkflowPorts,
  HOST_DEFAULT,
  makeOwnerProbes,
  okEnvelope,
  okResult,
  writeManualRun,
  type EffectRunInput,
} from "./engine-harness.ts";

export { HOST_DEFAULT, makeOwnerProbes, okEnvelope, okResult };

/** SequencePorts 构造选项。 */
export interface SequencePortsOptions { // oe-exempt:20261221:test:序列矩阵测试端口构造选项（测试内单实现）
  workspacePath: string;
  registrySetup?: (registry: WorkflowEffectRegistry) => void;
}

/**
 * 扩展 FakeWorkflowPorts：
 * - effect 通道接真实 createEffectRegistry（host 中立机制 + EffectHandlerError 码传播）；
 * - log 记录并唤醒 waitFor 订阅者（事件驱动等日志落点）；
 * - deliverSettlement 可注入 throw（验证失败不抛 / 降级为 false）。
 */
export class SequencePorts extends FakeWorkflowPorts {
  readonly registry: WorkflowEffectRegistry = createEffectRegistry();
  deliverThrows = false;
  handlerCalls: string[] = [];

  constructor(options: SequencePortsOptions) {
    super(options.workspacePath);
    options.registrySetup?.(this.registry);
  }

  override hasEffect(name: string): boolean {
    return this.registry.has(name);
  }

  override async runEffect(input: EffectRunInput): Promise<StepOutcomeEnvelope> {
    this.effectCalls.push(input);
    this.notifyChange();
    this.handlerCalls.push(`${input.name}:${input.idempotencyKey}`);
    return this.registry.run(input.name, input.input, {
      idempotencyKey: input.idempotencyKey,
      runId: input.runId,
      stepIndex: input.stepIndex,
      attempt: input.attempt,
      workspace: input.workspace,
      signal: input.signal,
    });
  }

  override deliverSettlement(input: SettlementDeliveryInput): boolean {
    if (this.deliverThrows) {
      this.deliveries.push(input);
      this.notifyChange();
      throw new Error("deliverSettlement boom");
    }
    return super.deliverSettlement(input);
  }

  override log(level: "info" | "warn" | "error", message: string, data?: unknown): void {
    this.logs.push({ level, message, ...(data !== undefined ? { data } : {}) });
    this.notifyChange();
  }
}

/** SequenceEnv 构造选项（只走公开注入缝）。 */
export interface SequenceEnvOptions { // oe-exempt:20261221:test:序列矩阵测试环境构造选项（测试内单实现）
  ownerProbes?: OwnerProbes;
  createWorker?: (deps: WorkflowWorkerHostDeps) => WorkflowWorkerHost;
  publishEvent?: (input: RunEventPublisherInput) => void;
  registrySetup?: (registry: WorkflowEffectRegistry) => void;
}

/** 一个用例独立的数据目录 + ports + engine + 发布事件记录；dispose 清理全部资源。 */
export class SequenceEnv {
  readonly dir: string;
  readonly session = "sess-seq";
  readonly ports: SequencePorts;
  readonly published: RunEventPublisherInput[] = [];
  readonly engine: WorkflowEngine;
  private readonly engines: WorkflowEngine[] = [];

  constructor(options: SequenceEnvOptions = {}) {
    this.dir = mkdtempSync(join(tmpdir(), "wf-seq-"));
    this.ports = new SequencePorts({ workspacePath: this.dir, registrySetup: options.registrySetup });
    this.engine = this.addEngine(options);
  }

  /** 追加一个共享同一 dataDir / ports 的 engine（模拟另一进程：无本进程 actor）。 */
  addEngine(options: SequenceEnvOptions = {}): WorkflowEngine {
    const engine = new WorkflowEngine({
      ports: this.ports,
      dataDir: this.dir,
      publishEvent: (input) => {
        this.published.push(input);
        options.publishEvent?.(input);
      },
      ...(options.ownerProbes !== undefined ? { ownerProbes: options.ownerProbes } : {}),
      ...(options.createWorker !== undefined ? { createWorker: options.createWorker } : {}),
    });
    this.engines.push(engine);
    return engine;
  }

  runLogPath(runId: string): string {
    return workflowRunLogPath(this.session, runId, this.dir);
  }

  artifactsDir(): string {
    return workflowRunSpillDir(this.session, this.dir);
  }

  readEvents(runId: string): WorkflowRunEvent[] {
    return [...readRunLogEvents(this.runLogPath(runId))];
  }

  logText(runId: string): string {
    return readFileSync(this.runLogPath(runId), "utf8");
  }

  waitDelivery(runId?: string): Promise<void> {
    if (runId === undefined) return this.ports.waitFor(() => this.ports.deliveries.length >= 1);
    return this.ports.waitFor(() => this.ports.deliveries.some((d) => d.runId === runId));
  }

  /** 手工写一个 running run log（死主 / unknown owner / 回放依据损坏等构造用）。 */
  manualRun(input: {
    runId: string;
    scriptSource: string;
    owner: ExecutionOwner;
    args?: Record<string, unknown>;
    extraEvents?: PendingRunLogEvent[];
  }): { runLogPath: string; artifactsDir: string } {
    return writeManualRun({
      dataDir: this.dir,
      mainSessionId: this.session,
      runId: input.runId,
      scriptSource: input.scriptSource,
      owner: input.owner,
      ...(input.args !== undefined ? { args: input.args } : {}),
      ...(input.extraEvents !== undefined ? { extraEvents: input.extraEvents } : {}),
    });
  }

  async dispose(): Promise<void> {
    for (const engine of this.engines.splice(0)) await engine.interruptRunningRuns(this.session, "shutdown");
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

/** 断言 promise 以指定 WorkflowOpError code（可选 detail.reason）拒绝。 */
export async function expectOpError(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<WorkflowOpError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WorkflowOpError);
  const opError = caught as WorkflowOpError;
  expect(opError.code).toBe(code);
  if (reason !== undefined) expect(opError.detail?.reason).toBe(reason);
  return opError;
}

/** 事件流按 type 过滤（类型收窄，免 any）。 */
export function eventsOfType<T extends WorkflowRunEvent["type"]>(
  events: readonly WorkflowRunEvent[],
  type: T,
): Array<Extract<WorkflowRunEvent, { type: T }>> {
  return events.filter((event): event is Extract<WorkflowRunEvent, { type: T }> => event.type === type);
}

/** 让已排队的 microtask / promise 续体全部执行完（事件循环推进，非时间等待）。 */
export function flushEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** 读 fixture workflow 脚本源码（fixtures/sequences/<name>.js）。 */
export function fixtureScript(name: string): string {
  const url = new URL(`../fixtures/sequences/${name}.js`, import.meta.url);
  return readFileSync(fileURLToPath(url), "utf8");
}

/**
 * 构造一个字符串值，使 `JSON.stringify({ ok:true, value, rawText: JSON.stringify(value) })`
 * 的 UTF-8 字节数恰好等于 targetBytes（用于 spill 阈值边界 131072 / 131073）。
 *
 * 自适应校准：纯 "a" 填充每字符贡献固定偶数字节（value 与 rawText 两处各一份）。
 * 奇偶不齐时前置一个 "\n"（其在 rawText 内的转义链贡献奇数字节偏移）再补 "a"。
 * 两条填充路径都凑不出目标字节时抛错（fail-visible，调用方测试直接红）。
 */
export function exactEnvelopeValue(targetBytes: number): string {
  const sizeOf = (value: string): number => Buffer.byteLength(JSON.stringify(okEnvelope(value)), "utf8");
  const base = sizeOf("");
  for (const adjust of ["", "\n"]) {
    const remaining = targetBytes - base - (sizeOf(adjust) - base);
    if (remaining >= 0 && remaining % 2 === 0) {
      const candidate = adjust + "a".repeat(remaining / 2);
      if (sizeOf(candidate) === targetBytes) return candidate;
    }
  }
  throw new Error(`exactEnvelopeValue: cannot construct a string whose envelope is exactly ${targetBytes} bytes`);
}

/** 读回 spill 并返回信封（测试断言用，不吞错误）。 */
export function readSpill(spill: SpillRef, artifactsDir: string): StepOutcomeEnvelope {
  return readSpillEnvelope(spill, artifactsDir);
}

/**
 * 可编排 worker host：不真起线程，捕获 onMessage / onExit 供测试注入迟到帧与
 * 无结算退出（仅经 engine 的 createWorker 注入缝使用）。
 */
export class ControllableWorkerHost extends WorkflowWorkerHost {
  readonly hostDeps: WorkflowWorkerHostDeps;
  abortedReason: string | undefined;
  disposed = false;

  constructor(deps: WorkflowWorkerHostDeps) {
    super(deps);
    this.hostDeps = deps;
  }

  override start(): void {}

  override abort(reason: string): void {
    this.abortedReason = reason;
  }

  override dispose(): Promise<void> {
    this.disposed = true;
    return Promise.resolve();
  }

  emit(frame: WorkerOutbound): void {
    this.hostDeps.onMessage(frame);
  }

  emitExit(info: WorkerExitInfo): void {
    this.hostDeps.onExit(info);
  }
}

/** 无结算退出 host：start 立即上报 onExit（worker 未落 run.settled 即退出）。 */
export class ExitWithoutSettleHost extends WorkflowWorkerHost {
  private readonly exitDeps: WorkflowWorkerHostDeps;

  constructor(deps: WorkflowWorkerHostDeps) {
    super(deps);
    this.exitDeps = deps;
  }

  override start(): void {
    this.exitDeps.onExit({ exitCode: 7 });
  }

  override abort(): void {}

  override dispose(): Promise<void> {
    return Promise.resolve();
  }
}
