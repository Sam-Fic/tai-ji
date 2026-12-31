/**
 * workflow 引擎（B4 G4-1）：start / status / list / stop / discard / resume / setModel
 * + interruptRunningRuns / redeliverSettlement / hasLiveWriter。
 *
 * 写路径统一收敛到 RunRepository.mutateRun / mutateActor / withColdRunTransaction：
 * - 预检失败零写入（无 runId、无 run log）；start 先落 run.created 再启动 worker；
 * - stop / discard / setModel 对 dead-owner running 在事务内先收编（run.interrupted
 *   owner_process_exited）再执行原 op；stop 收编即完成（无第二次写）；
 * - resume 在冷事务内按 §6.3 顺序裁决（状态/归属 → settledReplayable → frontierReleased
 *   → modelAvailable），全通过才写 run.interrupted（若原 running）+ run.resumed；
 * - 运行期 worker 帧 / 步骤派发 / 结算 / 回放由 RunDriver 承接（见 run-driver.ts）。
 */

import { parseResourceMeta } from "../../shared/meta-parser.ts";
import { WorkflowOpError } from "../application/errors.ts";
import type { RunViewInput } from "../application/run-view.ts";
import { deriveRunView, type ModelPricingLookup } from "../application/run-view.ts";
import { parseStaticDag } from "../dag/parse-static-dag.ts";
import { createdAtOf, deriveWorkflowName } from "../domain/derive.ts";
import { generateWorkflowRunId, isWorkflowRunId } from "../domain/ids.ts";
import { createReplayReleaseState } from "../domain/replay-order.ts";
import { inspectResumability } from "../domain/resumability.ts";
import type {
  InterruptReason,
  ModelSelection,
  OwnerLiveness,
  ResumabilityResult,
  StepOutcomeEnvelope,
  WorkflowRun,
  WorkflowRunSpec,
} from "../domain/types.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import { workflowRunLogPath, workflowRunSpillDir } from "../persistence/paths.ts";
import { RunLogWriter } from "../persistence/run-log-store.ts";
import {
  RunRepository,
  type RunEventPublisherInput,
} from "../persistence/run-repository.ts";
import { checkScriptStatic } from "../sandbox/static-check.ts";
import { WorkflowWorkerHost, type WorkflowWorkerHostDeps } from "../sandbox/worker-host.ts";
import type { WorkflowRunView } from "@zhushanwen/extension-protocol/workflow-contract";
import { classifyOwnerLiveness, currentExecutionOwner, type OwnerProbes } from "./ownership.ts";
import type { WorkflowPorts } from "./ports.ts";
import { RunActor } from "./run-actor.ts";
import { RunDriver } from "./run-driver.ts";
import { closeAndCleanupActor } from "./run-settlement.ts";
import { deliverRunSettlement } from "./settlement-delivery.ts";
import {
  evaluateResumabilityFacts,
  toResumabilityFacts,
} from "./resume-facts.ts";
import {
  assertArgsAgainstSchema,
  defaultOwnerProbes,
  describeError,
  isPlainArgsObject,
  isTerminalStatus,
  resolveModelOrThrow,
} from "./engine-support.ts";

/** 引擎构造选项（createWorker / publishEvent / pricing 为测试与宿主注入缝）。 */
export interface WorkflowEngineOptions { // oe-exempt:20261221:framework:B4 引擎构造契约（跨层消费类型，单实现常态）
  ports: WorkflowPorts;
  dataDir?: string;
  ownerProbes?: OwnerProbes;
  createWorker?: (deps: WorkflowWorkerHostDeps) => WorkflowWorkerHost;
  publishEvent?: (input: RunEventPublisherInput) => void;
  pricing?: ModelPricingLookup;
}

/** start 入参（scriptSource 为源码正文；args 必须纯 JSON 对象）。 */
export interface StartRunInput { // oe-exempt:20261221:framework:B4 引擎 start 契约（跨层消费类型，单实现常态）
  mainSessionId: string;
  scriptSource: string;
  args?: Record<string, unknown>;
  workspace?: string;
  initialModel?: ModelSelection;
}

export class WorkflowEngine {
  private readonly ports: WorkflowPorts;
  private readonly dataDir: string | undefined;
  private readonly ownerProbes: OwnerProbes;
  private readonly createWorker: (deps: WorkflowWorkerHostDeps) => WorkflowWorkerHost;
  private readonly pricing: ModelPricingLookup | undefined;
  private readonly repo: RunRepository;

  constructor(options: WorkflowEngineOptions) {
    this.ports = options.ports;
    this.dataDir = options.dataDir;
    this.ownerProbes = options.ownerProbes ?? defaultOwnerProbes();
    this.createWorker = options.createWorker ?? ((deps) => new WorkflowWorkerHost(deps));
    this.pricing = options.pricing;
    this.repo = new RunRepository({
      ports: options.ports,
      dataDir: options.dataDir,
      ownerProbes: this.ownerProbes,
      publishEvent: options.publishEvent,
    });
  }

  // ── start ────────────────────────────────────────────────────────────────

  async start(input: StartRunInput): Promise<WorkflowRunView> {
    const meta = parseResourceMeta(input.scriptSource, "workflow");
    if (meta === null) {
      throw new WorkflowOpError(
        "invalid_script",
        "workflow script has no valid /* @pi-meta ... */ block (requires non-empty name, description and a valid phases array); nothing was written",
        { reason: "meta_invalid" },
      );
    }
    const violations = await checkScriptStatic(input.scriptSource);
    if (violations.length > 0) {
      throw new WorkflowOpError(
        "invalid_script",
        `workflow script failed sandbox static check: ${violations.map((v) => `L${v.line} ${v.message}`).join("; ")}`,
        { reason: "static_check_failed" },
      );
    }
    const args = input.args ?? {};
    if (!isPlainArgsObject(args)) {
      throw new WorkflowOpError(
        "invalid_params",
        "workflow args must be a pure JSON-serializable plain object (undefined / non-finite numbers / functions / class instances are not allowed)",
        { reason: "args_invalid" },
      );
    }
    if (meta.kind === "workflow" && meta.parameters !== undefined) assertArgsAgainstSchema(meta.parameters, args);
    const initialModel = input.initialModel !== undefined
      ? resolveModelOrThrow(this.ports, input.initialModel)
      : (resolveModelOrThrow(this.ports, undefined), undefined);
    const workspace = input.workspace ?? this.ports.workspace();
    const runId = generateWorkflowRunId();
    const spec: WorkflowRunSpec = {
      scriptSource: input.scriptSource,
      args,
      workspace,
      ...(initialModel !== undefined ? { initialModel } : {}),
    };
    const created = await this.repo.createRun({
      mainSessionId: input.mainSessionId,
      runId,
      owner: currentExecutionOwner(),
      spec,
    });
    const actor = new RunActor({
      run: created.run,
      events: created.events,
      writer: new RunLogWriter(created.runLogPath, created.run.seq + 1),
      runLogPath: created.runLogPath,
      artifactsDir: created.artifactsDir,
    });
    this.repo.registerActor(actor);
    this.ports.registerPending({
      id: runId,
      name: deriveWorkflowName(input.scriptSource, runId),
      resumed: false,
    });
    const driver = this.driverFor(actor);
    try {
      driver.startWorker({
        scriptSource: input.scriptSource,
        args,
        ctx: { runId, createdAt: createdAtOf(created.events), workspace },
      });
    } catch (err) {
      await driver.failRun(`worker_start_failed: ${describeError(err)}`);
    }
    return this.buildView(input.mainSessionId, actor.run, [...actor.events]);
  }

  // ── 只读查询 ──────────────────────────────────────────────────────────────

  async status(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    this.ensureRunId(runId);
    const read = this.repo.readRun(mainSessionId, runId);
    return this.buildView(mainSessionId, read.run, read.events);
  }

  async list(mainSessionId: string): Promise<WorkflowRunView[]> {
    const views: WorkflowRunView[] = [];
    for (const runId of this.repo.listRunIds(mainSessionId)) {
      // 逐 run 容错：单个损坏/不可读 run log 不能拖垮整表（否则托盘 catch 推空会把健康 run 全清掉）。
      // 坏 run 跳过并 warn 留痕——走 engine 现有日志端口 ports.log（宿主侧接 logger.warn，不裸 console）。
      try {
        const read = this.repo.readRun(mainSessionId, runId);
        views.push(await this.buildView(mainSessionId, read.run, read.events));
      } catch (err) {
        this.ports.log?.("warn", "workflow list skipped unreadable run log", {
          mainSessionId,
          runId,
          error: describeError(err),
        });
      }
    }
    return views;
  }

  // ── stop / discard / setModel ─────────────────────────────────────────────

  async stop(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    this.ensureRunId(runId);
    const actorBefore = this.actorOf(mainSessionId, runId);
    const holder: { cleanup?: RunActor } = {};
    const result = await this.repo.mutateRun({ mainSessionId, runId, op: "stop" }, (ctx) => {
      const run = ctx.currentRun();
      this.rejectIfTerminal(run, "stop");
      if (run.status === "interrupted") {
        throw new WorkflowOpError("not_interrupted", `Run ${runId} is already interrupted; stop does not apply`, {
          reason: "wrong_status",
        });
      }
      const liveness = this.livenessOf(run);
      if (liveness === "unknown") throw this.ownerUnknownError(runId);
      if (liveness === "alive" && !ctx.viaActor) throw this.ownerAliveError(runId);
      const reason: InterruptReason = liveness === "dead" ? "owner_process_exited" : "user_stop";
      ctx.stage({ type: "run.interrupted", reason });
      ctx.commit();
      if (ctx.viaActor && actorBefore !== undefined) {
        actorBefore.close();
        holder.cleanup = actorBefore;
      }
    });
    if (holder.cleanup !== undefined) {
      await this.driverFor(holder.cleanup).closeAndCleanup("interrupted");
    } else {
      this.ports.unregisterPending(runId, "interrupted");
    }
    return this.buildView(mainSessionId, result.run, result.events);
  }

  async discard(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    this.ensureRunId(runId);
    const actorBefore = this.actorOf(mainSessionId, runId);
    const holder: { cleanup?: RunActor } = {};
    const result = await this.repo.mutateRun({ mainSessionId, runId, op: "discard" }, (ctx) => {
      const run = ctx.currentRun();
      this.rejectIfTerminal(run, "discard");
      if (run.status === "running") {
        const liveness = this.livenessOf(run);
        if (liveness === "unknown") throw this.ownerUnknownError(runId);
        if (liveness === "alive" && !ctx.viaActor) throw this.ownerAliveError(runId);
        if (liveness === "dead") ctx.stage({ type: "run.interrupted", reason: "owner_process_exited" });
      }
      ctx.stage({ type: "run.settled", outcome: "cancelled" });
      ctx.commit();
      if (ctx.viaActor && actorBefore !== undefined) {
        actorBefore.close();
        holder.cleanup = actorBefore;
      }
    });
    // 先投递 cancelled 终局通知再注销 pending（同 finalizeTerminal 顺序契约）；有/无 actor 两分支同序。
    try {
      if (holder.cleanup !== undefined) {
        await closeAndCleanupActor(this.repo, holder.cleanup);
      }
      deliverRunSettlement(this.ports, result.run, "cancelled");
    } finally {
      this.ports.unregisterPending(runId, "cancelled");
    }
    return this.buildView(mainSessionId, result.run, result.events);
  }

  async setModel(mainSessionId: string, runId: string, model: ModelSelection): Promise<WorkflowRunView> {
    this.ensureRunId(runId);
    const actorBefore = this.actorOf(mainSessionId, runId);
    const holder: { cleanup?: RunActor; recovered: boolean } = { recovered: false };
    const result = await this.repo.mutateRun({ mainSessionId, runId, op: "setModel" }, (ctx) => {
      const run = ctx.currentRun();
      this.rejectIfTerminal(run, "setModel");
      if (run.status === "running") {
        const liveness = this.livenessOf(run);
        if (liveness === "unknown") throw this.ownerUnknownError(runId);
        if (liveness === "alive" && !ctx.viaActor) throw this.ownerAliveError(runId);
        if (liveness === "dead") {
          ctx.stage({ type: "run.interrupted", reason: "owner_process_exited" });
          holder.recovered = true;
        }
      }
      const resolved = resolveModelOrThrow(this.ports, model);
      ctx.stage({ type: "model.overridden", model: resolved });
      ctx.commit();
      if (holder.recovered && ctx.viaActor && actorBefore !== undefined) {
        actorBefore.close();
        holder.cleanup = actorBefore;
      }
    });
    if (holder.recovered) {
      if (holder.cleanup !== undefined) {
        await this.driverFor(holder.cleanup).closeAndCleanup("interrupted");
      } else {
        this.ports.unregisterPending(runId, "interrupted");
      }
    }
    return this.buildView(mainSessionId, result.run, result.events);
  }

  // ── resume ────────────────────────────────────────────────────────────────

  async resume(mainSessionId: string, runId: string): Promise<WorkflowRunView> {
    this.ensureRunId(runId);
    const runLogPath = workflowRunLogPath(mainSessionId, runId, this.dataDir);
    const artifactsDir = workflowRunSpillDir(mainSessionId, this.dataDir);
    const holder: {
      plan?: { run: WorkflowRun; events: WorkflowRunEvent[]; envelopes: Map<number, StepOutcomeEnvelope> };
    } = {};
    await this.repo.withColdRunTransaction({ mainSessionId, runId, op: "resume" }, async (ctx) => {
      const run = ctx.currentRun();
      this.rejectIfTerminal(run, "resume");
      let liveness: OwnerLiveness | undefined;
      if (run.status === "running") {
        liveness = this.livenessOf(run);
        if (liveness === "alive") throw this.ownerAliveError(runId);
        if (liveness !== "dead") throw this.ownerUnknownError(runId);
      }
      const evaluation = await evaluateResumabilityFacts({ run, artifactsDir: ctx.artifactsDir, ports: this.ports });
      const resumability = inspectResumability(toResumabilityFacts(run, liveness, evaluation));
      if (!resumability.resumable) {
        throw new WorkflowOpError(
          resumability.code,
          `Run ${runId} cannot be resumed (${resumability.code}${resumability.reason !== undefined ? `/${resumability.reason}` : ""}); nothing was written`,
          resumability.reason !== undefined ? { reason: resumability.reason } : undefined,
        );
      }
      if (run.status === "running") ctx.stage({ type: "run.interrupted", reason: "owner_process_exited" });
      ctx.stage({ type: "run.resumed", owner: currentExecutionOwner() });
      const committed = ctx.commit();
      holder.plan = { run: committed.run, events: committed.events, envelopes: evaluation.envelopes };
    });
    const plan = holder.plan;
    if (plan === undefined) throw new Error(`resume(${runId}) transaction produced no plan`);
    const actor = new RunActor({
      run: plan.run,
      events: plan.events,
      writer: new RunLogWriter(runLogPath, plan.run.seq + 1),
      runLogPath,
      artifactsDir,
    });
    actor.replay = {
      steps: plan.run.steps.map((step) => ({ ...step })),
      envelopes: plan.envelopes,
      releaseState: createReplayReleaseState(plan.events),
      callIds: new Map(),
    };
    this.repo.registerActor(actor);
    this.ports.registerPending({
      id: runId,
      name: deriveWorkflowName(plan.run.spec.scriptSource, runId),
      resumed: true,
    });
    const driver = this.driverFor(actor);
    try {
      driver.startWorker({
        scriptSource: plan.run.spec.scriptSource,
        args: plan.run.spec.args,
        ctx: { runId, createdAt: createdAtOf(plan.events), workspace: plan.run.spec.workspace },
      });
    } catch (err) {
      await driver.failRun(`worker_start_failed: ${describeError(err)}`);
    }
    return this.buildView(mainSessionId, actor.run, [...actor.events]);
  }

  // ── 生命周期 / 补投 / live writer ──────────────────────────────────────────

  async interruptRunningRuns(mainSessionId: string, reason: "shutdown" | "tree"): Promise<string[]> {
    const interrupted: string[] = [];
    for (const registered of this.repo.listActors(mainSessionId)) {
      if (!(registered instanceof RunActor)) continue;
      const actor = registered;
      if (actor.run.status !== "running") continue;
      try {
        const holder: { done: boolean } = { done: false };
        await this.repo.mutateActor(actor, (ctx) => {
          if (actor.closed || ctx.currentRun().status !== "running") return;
          ctx.stage({ type: "run.interrupted", reason });
          ctx.commit();
          holder.done = true;
          actor.close();
        });
        if (!holder.done) continue;
        await this.driverFor(actor).closeAndCleanup("interrupted");
        interrupted.push(actor.runId);
      } catch (err) {
        // 单 actor 落盘/清理失败不拖垮整批 shutdown/tree 中断——留痕后继续处理其余 actor。
        this.ports.log?.("error", "workflow interrupt running run failed", {
          mainSessionId,
          runId: actor.runId,
          reason,
          error: describeError(err),
        });
      }
    }
    return interrupted;
  }

  async redeliverSettlement(mainSessionId: string, runId: string): Promise<boolean> {
    this.ensureRunId(runId);
    const read = this.repo.readRun(mainSessionId, runId);
    if (!isTerminalStatus(read.run.status)) return false;
    return deliverRunSettlement(this.ports, read.run, read.run.status);
  }

  hasLiveWriter(mainSessionId: string, runId: string): boolean {
    if (typeof runId !== "string" || !isWorkflowRunId(runId)) return false;
    return this.repo.hasLiveWriter(mainSessionId, runId);
  }

  // ── 视图装配与判定 ────────────────────────────────────────────────────────

  private async buildView(
    mainSessionId: string,
    run: WorkflowRun,
    events: readonly WorkflowRunEvent[],
  ): Promise<WorkflowRunView> {
    const liveness = run.owner !== undefined ? classifyOwnerLiveness(run.owner, this.ownerProbes) : undefined;
    const ownerIsSelf = this.repo.getActor(mainSessionId, run.runId) !== undefined;
    const resumability = await this.computeResumability(mainSessionId, run, liveness);
    const input: RunViewInput = {
      run,
      events,
      ...(liveness !== undefined ? { ownerLiveness: liveness } : {}),
      ownerIsSelf,
      resumability,
      artifactsDir: workflowRunSpillDir(mainSessionId, this.dataDir),
      runLogPath: workflowRunLogPath(mainSessionId, run.runId, this.dataDir),
      ...(this.pricing !== undefined ? { pricing: this.pricing } : {}),
      // 引擎路径按 RPC 次解析（低频查询面）；高频面板路径由 runtime 投影在冷读点算一次。
      dag: parseStaticDag(run.spec.scriptSource),
    };
    return deriveRunView(input);
  }

  private async computeResumability(
    mainSessionId: string,
    run: WorkflowRun,
    liveness: OwnerLiveness | undefined,
  ): Promise<ResumabilityResult> {
    if (isTerminalStatus(run.status)) return { resumable: false, code: "already_terminal" };
    if (run.status === "running") {
      if (liveness === "alive") return { resumable: false, code: "run_already_running", reason: "owner_alive" };
      if (liveness !== "dead") return { resumable: false, code: "run_already_running", reason: "owner_unknown" };
    }
    const artifactsDir = workflowRunSpillDir(mainSessionId, this.dataDir);
    const evaluation = await evaluateResumabilityFacts({ run, artifactsDir, ports: this.ports });
    return inspectResumability(toResumabilityFacts(run, run.status === "running" ? liveness : undefined, evaluation));
  }

  // ── 内部工具 ──────────────────────────────────────────────────────────────

  private ensureRunId(runId: string): void {
    if (typeof runId !== "string" || !isWorkflowRunId(runId)) {
      throw new WorkflowOpError("invalid_params", `Invalid workflow runId: ${JSON.stringify(runId)}; expected wf-<uuid v4>`);
    }
  }

  private actorOf(mainSessionId: string, runId: string): RunActor | undefined {
    const actor = this.repo.getActor(mainSessionId, runId);
    return actor instanceof RunActor ? actor : undefined;
  }

  private driverFor(actor: RunActor): RunDriver {
    return new RunDriver({ repo: this.repo, ports: this.ports, actor, createWorker: this.createWorker });
  }

  private livenessOf(run: WorkflowRun): OwnerLiveness {
    if (run.owner === undefined) return "unknown";
    return classifyOwnerLiveness(run.owner, this.ownerProbes);
  }

  private rejectIfTerminal(run: WorkflowRun, op: string): void {
    if (isTerminalStatus(run.status)) {
      throw new WorkflowOpError(
        "already_terminal",
        `Run ${run.runId} is already terminal (status=${run.status}); ${op} is not possible`,
      );
    }
  }

  private ownerAliveError(runId: string): WorkflowOpError {
    return new WorkflowOpError(
      "run_already_running",
      `Run ${runId} is running in another live process; nothing was written`,
      { reason: "owner_alive" },
    );
  }

  private ownerUnknownError(runId: string): WorkflowOpError {
    return new WorkflowOpError(
      "run_already_running",
      `Run ${runId} owner liveness is unknown (fail-closed); nothing was written`,
      { reason: "owner_unknown" },
    );
  }


}
