/**
 * run 写事务仓库（唯一写入口 mutateRun / mutateActor，设计 §6.1）。
 *
 * 事务组合规则：
 * - 每 runId 一条进程内 promise 串行队列（actor 路径与冷事务共用，天然互斥）；
 * - 本进程持有该 run 的 running actor 且未关闭 → actor 路径（不取跨进程锁）；
 * - 否则冷事务 = withRunLogLockAsync（拿不到锁立即 WorkflowOpError("lock_held")，不等待
 *   不重试）→ repairRunLogTail → readRunLogEvents → replayRun → fn → commit；
 * - stage 全部先在预览实体上 applyEvent 试应用（失败零写入零 seq；IllegalTransitionError /
 *   RunInvariantError 向上抛由 application 映射）；commit 按序逐条 RunLogWriter.append +
 *   applyEvent 更新实体 + publishEvent；
 * - 只读查询（readRun / listRunIds / hasLiveWriter）永不走 mutateRun、永不 repair 写盘。
 *
 * actor 契约：仓库只持有 RegisteredRunActor 接口引用（run / events / writer / closed）；
 * actor 自身不写 run log，所有写入经本仓库 ctx.stage / ctx.commit 完成。
 */

import { existsSync, readdirSync } from "node:fs";

import { isPidAlive, readPidStartTimeSec } from "../../shared/file-lock.ts";
import { GLOBAL_SLOT_KEYS } from "../../shared/global-slots.ts";
import { WorkflowOpError } from "../application/errors.ts";
import { applyEvent, replayRun } from "../domain/apply.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import { isWorkflowRunId } from "../domain/ids.ts";
import type { ExecutionOwner, WorkflowRun, WorkflowRunSpec } from "../domain/types.ts";
import { classifyOwnerLiveness, type OwnerProbes } from "../engine/ownership.ts";
import { withRunLogLockAsync } from "../engine/run-lock.ts";
import type { WorkflowPorts } from "../engine/ports.ts";
import {
  workflowRunLogPath,
  workflowRunsDir,
  workflowRunSpillDir,
} from "./paths.ts";
import {
  readRunLogEvents,
  repairRunLogTail,
  RunLogWriter,
  type PendingRunLogEvent,
} from "./run-log-store.ts";

/** 发布事件端口（提交成功后的唯一推送点；订阅方异常不反向改变已落盘事实）。 */
export interface RunEventPublisherInput { // oe-exempt:20261221:framework:B4 仓库事件发布端口（宿主 adapter 与测试 fake 双实现）
  mainSessionId: string;
  runId: string;
  runLogPath: string;
  event: WorkflowRunEvent;
  run: WorkflowRun;
}

/** 仓库构造选项（ports 按契约透传；dataDir / ownerProbes / publishEvent 为注入缝）。 */
export interface RunRepositoryOptions { // oe-exempt:20261221:framework:B4 仓库构造契约（跨层消费类型，单实现常态）
  ports: WorkflowPorts;
  dataDir?: string;
  ownerProbes?: OwnerProbes;
  publishEvent?: (input: RunEventPublisherInput) => void;
}

/** 写事务上下文（stage 校验先行；commit 落盘并推送；currentRun 返回最新预览态）。 */
export interface RunMutationContext { // oe-exempt:20261221:framework:B4 写事务上下文契约（引擎消费面，单实现常态）
  mainSessionId: string;
  runId: string;
  runLogPath: string;
  artifactsDir: string;
  viaActor: boolean;
  run: WorkflowRun;
  events: WorkflowRunEvent[];
  stage(pending: PendingRunLogEvent): WorkflowRun;
  commit(): { run: WorkflowRun; events: WorkflowRunEvent[] };
  currentRun(): WorkflowRun;
}

/** 仓库持有的 running actor 形状（RunActor 实现；仓库经 ctx 写其 writer/实体）。 */
export interface RegisteredRunActor { // oe-exempt:20261221:framework:B4 仓库-actor 接线契约（跨层消费类型，单实现常态）
  readonly runId: string;
  readonly mainSessionId: string;
  readonly runLogPath: string;
  readonly artifactsDir: string;
  run: WorkflowRun;
  events: WorkflowRunEvent[];
  readonly writer: RunLogWriter;
  readonly closed: boolean;
}

/** 写事务结果（最新实体 + 完整事件流）。 */
export type RunMutationResult = {
  run: WorkflowRun;
  events: WorkflowRunEvent[];
};

/** 冷读结果（run + 事件流 + 路径）。 */
export type ReadRunResult = RunMutationResult & {
  runLogPath: string;
  artifactsDir: string;
};

function defaultOwnerProbes(): OwnerProbes {
  return {
    isPidAlive: (pid) => isPidAlive(pid),
    readStartTimeSec: (pid) => readPidStartTimeSec(pid),
  };
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

type LiveRunActorEntry = {
  repo: RunRepository;
  actor: RegisteredRunActor;
};

type LiveRunActorSlot = {
  entries: Map<string, LiveRunActorEntry>;
};

const LIVE_RUN_ACTOR_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.workflowLiveRunActors);

/** 活体 actor 表（runId → 活体 actor 与其所属仓库）挂进程级全局槽，避免 CJS/ESM 多入口 bundle 各持 Map 分裂。 */
function getLiveActorEntries(): Map<string, LiveRunActorEntry> {
  let slot = Reflect.get(globalThis, LIVE_RUN_ACTOR_SLOT_KEY) as LiveRunActorSlot | undefined;
  if (!slot) {
    slot = { entries: new Map<string, LiveRunActorEntry>() };
    Reflect.set(globalThis, LIVE_RUN_ACTOR_SLOT_KEY, slot);
  }
  return slot.entries;
}

export class RunRepository {
  private readonly dataDir: string | undefined;
  private readonly ownerProbes: OwnerProbes;
  private readonly publishEvent: ((input: RunEventPublisherInput) => void) | undefined;
  private readonly actors = new Map<string, RegisteredRunActor>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: RunRepositoryOptions) {
    this.dataDir = options.dataDir;
    this.ownerProbes = options.ownerProbes ?? defaultOwnerProbes();
    this.publishEvent = options.publishEvent;
  }

  /** 每 runId 进程内串行队列（前序任务失败不阻塞后续）。 */
  private enqueue<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(runId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    this.queues.set(runId, tail);
    void tail.then(() => {
      if (this.queues.get(runId) === tail) this.queues.delete(runId);
    });
    return run;
  }

  private emit(mainSessionId: string, runId: string, runLogPath: string, event: WorkflowRunEvent, run: WorkflowRun): void {
    this.publishEvent?.({ mainSessionId, runId, runLogPath, event, run });
  }

  /** 创建 run：写 seq=1 run.created（不覆盖已存在文件）；返回实体与事件流。 */
  async createRun(input: {
    mainSessionId: string;
    runId: string;
    owner: ExecutionOwner;
    spec: WorkflowRunSpec;
  }): Promise<ReadRunResult> {
    const runLogPath = workflowRunLogPath(input.mainSessionId, input.runId, this.dataDir);
    const artifactsDir = workflowRunSpillDir(input.mainSessionId, this.dataDir);
    return this.enqueue(input.runId, () =>
      withRunLogLockAsync(runLogPath, async () => {
        if (existsSync(runLogPath)) {
          throw new WorkflowOpError(
            "invalid_params",
            `Run log already exists for ${input.runId}: ${runLogPath}. Refusing to overwrite an existing run; ` +
              `Recovery: use a fresh runId from generateWorkflowRunId()`,
          );
        }
        const writer = new RunLogWriter(runLogPath, 1);
        const event = writer.append({
          type: "run.created",
          runId: input.runId,
          mainSessionId: input.mainSessionId,
          owner: input.owner,
          spec: input.spec,
        });
        const run = applyEvent(undefined, event);
        this.emit(input.mainSessionId, input.runId, runLogPath, event, run);
        return { run, events: [event], runLogPath, artifactsDir };
      }),
    );
  }

  /** 唯一写事务：actor 命中走 actor 路径，否则冷事务（持跨进程锁）。 */
  async mutateRun(
    input: { mainSessionId: string; runId: string; op?: string },
    fn: (ctx: RunMutationContext) => Promise<void> | void,
  ): Promise<RunMutationResult> {
    const runLogPath = workflowRunLogPath(input.mainSessionId, input.runId, this.dataDir);
    const artifactsDir = workflowRunSpillDir(input.mainSessionId, this.dataDir);
    return this.enqueue(input.runId, async () => {
      const actor = this.getActor(input.mainSessionId, input.runId);
      if (actor !== undefined) {
        const built = this.createActorContext(actor);
        await fn(built.ctx);
        return built.getCommitted() ?? { run: actor.run, events: [...actor.events] };
      }
      return this.coldTransaction(input.mainSessionId, input.runId, runLogPath, artifactsDir, fn);
    });
  }

  /** 强制冷事务（resume 需持跨进程锁 await 事实查询，即使本进程存在同名 actor）。 */
  async withColdRunTransaction(
    input: { mainSessionId: string; runId: string; op?: string },
    fn: (ctx: RunMutationContext) => Promise<void> | void,
  ): Promise<RunMutationResult> {
    const runLogPath = workflowRunLogPath(input.mainSessionId, input.runId, this.dataDir);
    const artifactsDir = workflowRunSpillDir(input.mainSessionId, this.dataDir);
    return this.enqueue(input.runId, () =>
      this.coldTransaction(input.mainSessionId, input.runId, runLogPath, artifactsDir, fn),
    );
  }

  private async coldTransaction(
    mainSessionId: string,
    runId: string,
    runLogPath: string,
    artifactsDir: string,
    fn: (ctx: RunMutationContext) => Promise<void> | void,
  ): Promise<RunMutationResult> {
    return withRunLogLockAsync(runLogPath, async () => {
      repairRunLogTail(runLogPath);
      const events = [...readRunLogEvents(runLogPath)];
      const run = replayRun(events);
      const built = this.createColdContext(mainSessionId, runId, runLogPath, artifactsDir, run, events);
      await fn(built.ctx);
      return built.getCommitted() ?? { run, events: [...events] };
    });
  }

  /** actor 路径写事务（仅 actor 仍为当前且未关闭时执行，否则 undefined）。 */
  async mutateActor(
    actor: RegisteredRunActor,
    fn: (ctx: RunMutationContext) => Promise<void> | void,
  ): Promise<RunMutationResult | undefined> {
    return this.enqueue(actor.runId, async () => {
      if (this.actors.get(actor.runId) !== actor || actor.closed) return undefined;
      const built = this.createActorContext(actor);
      await fn(built.ctx);
      return built.getCommitted() ?? { run: actor.run, events: [...actor.events] };
    });
  }

  registerActor(actor: RegisteredRunActor): void {
    this.actors.set(actor.runId, actor);
    getLiveActorEntries().set(actor.runId, { repo: this, actor });
  }

  unregisterActor(actor: RegisteredRunActor): void {
    if (this.actors.get(actor.runId) === actor) this.actors.delete(actor.runId);
    const entries = getLiveActorEntries();
    if (entries.get(actor.runId)?.actor === actor) entries.delete(actor.runId);
  }

  /**
   * 成员派发调引擎 run 前经活体 actor 写事务固化 step.bound；actor 关闭 / run 非 running / step 缺席返回 false。
   * 本进程无该 run 的活体 actor（SAR 直调占位 / 非新域托管 run）= 无新域 run log 可写，返回 true 放行。
   */
  static async writeStepBound(
    runId: string,
    stepIndex: number | undefined,
    subagentId: string,
  ): Promise<boolean> {
    if (stepIndex === undefined) return true;
    const entry = getLiveActorEntries().get(runId);
    if (entry === undefined) return true;
    const holder = { bound: false };
    await entry.repo.mutateActor(entry.actor, (ctx) => {
      if (entry.actor.closed || ctx.currentRun().status !== "running") return;
      const step = ctx.currentRun().steps[stepIndex];
      if (step === undefined) return;
      ctx.stage({ type: "step.bound", stepIndex, attempt: step.attempt, subagentId });
      ctx.commit();
      holder.bound = true;
    });
    return holder.bound;
  }

  getActor(mainSessionId: string, runId: string): RegisteredRunActor | undefined {
    const actor = this.actors.get(runId);
    if (actor === undefined) return undefined;
    if (actor.mainSessionId !== mainSessionId) return undefined;
    if (actor.closed) return undefined;
    return actor;
  }

  /** 本进程全部未关闭 actor（可按会话过滤；interruptRunningRuns / dispose 消费）。 */
  listActors(mainSessionId?: string): RegisteredRunActor[] {
    const result: RegisteredRunActor[] = [];
    for (const actor of this.actors.values()) {
      if (actor.closed) continue;
      if (mainSessionId !== undefined && actor.mainSessionId !== mainSessionId) continue;
      result.push(actor);
    }
    return result;
  }

  /** 是否存在 live writer（本进程 actor 或磁盘 running 且 owner 非 dead）；只读不改盘。 */
  hasLiveWriter(mainSessionId: string, runId: string): boolean {
    if (this.getActor(mainSessionId, runId) !== undefined) return true;
    try {
      const runLogPath = workflowRunLogPath(mainSessionId, runId, this.dataDir);
      const events = readRunLogEvents(runLogPath);
      const run = replayRun(events);
      if (run.status !== "running" || run.owner === undefined) return false;
      return classifyOwnerLiveness(run.owner, this.ownerProbes) !== "dead";
    } catch {
      return false;
    }
  }

  /** 只读冷读（严格读，不 repair 写盘）；缺失/损坏抛 RunLogStoreError，重放不变量抛 RunInvariantError。 */
  readRun(mainSessionId: string, runId: string): ReadRunResult {
    const runLogPath = workflowRunLogPath(mainSessionId, runId, this.dataDir);
    const artifactsDir = workflowRunSpillDir(mainSessionId, this.dataDir);
    const events = [...readRunLogEvents(runLogPath)];
    const run = replayRun(events);
    return { run, events, runLogPath, artifactsDir };
  }

  /** 列出会话内合法 runId（目录缺失 = 空；只读不写盘）。 */
  listRunIds(mainSessionId: string): string[] {
    const dir = workflowRunsDir(mainSessionId, this.dataDir);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    const ids: string[] = [];
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      if (isWorkflowRunId(id)) ids.push(id);
    }
    return ids.sort();
  }

  // ── 事务上下文构造 ────────────────────────────────────────────────────────

  private createColdContext(
    mainSessionId: string,
    runId: string,
    runLogPath: string,
    artifactsDir: string,
    initialRun: WorkflowRun,
    initialEvents: WorkflowRunEvent[],
  ): { ctx: RunMutationContext; getCommitted: () => RunMutationResult | undefined } {
    const events = [...initialEvents];
    const pending: PendingRunLogEvent[] = [];
    let preview = initialRun;
    let committed: RunMutationResult | undefined;
    const emit = (event: WorkflowRunEvent, run: WorkflowRun): void =>
      this.emit(mainSessionId, runId, runLogPath, event, run);

    const ctx: RunMutationContext = {
      mainSessionId,
      runId,
      runLogPath,
      artifactsDir,
      viaActor: false,
      get run() {
        return preview;
      },
      get events() {
        return events;
      },
      currentRun: () => preview,
      stage: (pendingEvent: PendingRunLogEvent): WorkflowRun => {
        if (committed !== undefined) throw new Error("run mutation context: stage() after commit()");
        const predicted = { ...pendingEvent, seq: preview.seq + 1, ts: Date.now() } as WorkflowRunEvent;
        const next = applyEvent(preview, predicted);
        pending.push(pendingEvent);
        preview = next;
        return next;
      },
      commit: (): RunMutationResult => {
        if (committed !== undefined) return committed;
        if (pending.length > 0) {
          const writer = new RunLogWriter(runLogPath, initialRun.seq + 1);
          let current = initialRun;
          for (const item of pending) {
            const event = writer.append(item);
            current = applyEvent(current, event);
            events.push(event);
            emit(event, current);
          }
          preview = current;
        }
        committed = { run: preview, events: [...events] };
        return committed;
      },
    };
    return { ctx, getCommitted: () => committed };
  }

  private createActorContext(actor: RegisteredRunActor): { ctx: RunMutationContext; getCommitted: () => RunMutationResult | undefined } {
    const pending: PendingRunLogEvent[] = [];
    let preview = actor.run;
    let committed: RunMutationResult | undefined;
    const emit = (event: WorkflowRunEvent, run: WorkflowRun): void =>
      this.emit(actor.mainSessionId, actor.runId, actor.runLogPath, event, run);

    const ctx: RunMutationContext = {
      mainSessionId: actor.mainSessionId,
      runId: actor.runId,
      runLogPath: actor.runLogPath,
      artifactsDir: actor.artifactsDir,
      viaActor: true,
      get run() {
        return preview;
      },
      get events() {
        return actor.events;
      },
      currentRun: () => preview,
      stage: (pendingEvent: PendingRunLogEvent): WorkflowRun => {
        if (committed !== undefined) throw new Error("run mutation context: stage() after commit()");
        const predicted = { ...pendingEvent, seq: preview.seq + 1, ts: Date.now() } as WorkflowRunEvent;
        const next = applyEvent(preview, predicted);
        pending.push(pendingEvent);
        preview = next;
        return next;
      },
      commit: (): RunMutationResult => {
        if (committed !== undefined) return committed;
        for (const item of pending) {
          const event = actor.writer.append(item);
          const run = applyEvent(actor.run, event);
          actor.run = run;
          actor.events.push(event);
          preview = run;
          emit(event, run);
        }
        committed = { run: actor.run, events: [...actor.events] };
        return committed;
      },
    };
    return { ctx, getCommitted: () => committed };
  }
}
