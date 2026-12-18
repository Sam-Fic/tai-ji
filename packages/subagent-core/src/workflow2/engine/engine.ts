/**
 * Workflow2 引擎装配（workflow-redesign trunk，最小可用编排）。
 *
 * 五个命令入口（api.md / design.md 转移表的执行体）：
 * - startRun：校验 → 首帧 run.created → pending 登记 → worker 启动（UC-02/03/05）
 * - interruptRun：running 广播 abort → run.interrupted（shutdown / crash / session_tree；
 *   不发通知，UC-21）
 * - settleRun：I4 收敛 + 注销 pending + delivery-port 单条 wf-done:<runId> 通知
 *   （details 按 WorkflowResultProducerSchema 全字段 + extractScriptOutcomeTag 首行标签）
 * - resumeRun：进程内互斥 + 中立文件锁 → 6 项只读校验 → model.overridden /
 *   run.resumed → 首帧 scriptSource 回放（ReplaySettleOrder 顺序闸）+ 断点重派
 *   （UC-25..30）
 * - abortRun：running 广播 abort 后 terminal(cancelled)；interrupted 直接
 *   terminal(cancelled)（UC-17/18）
 *
 * ADR-0190：零墙钟超时、零判死、零自动重试恢复——worker 异常退出按事实收敛
 * failed，在途步骤由 run.settled 原子收敛 cancelled；挂死由用户手动停止。
 *
 * 回显面与回放依据（两条面必须分治，见 storage/redact.ts 头注）：
 * - 磁盘事实（journal / spill）永远是原文：回放保真（I6）要求逐字重建脚本见过的历史，
 *   事后取证也要求原文。脱敏只发生在模型/用户可见回显面——`statusView` 的返回视图、
 *   终局通知正文与 details（经 delivery-port 写入主会话 JSONL，跨会话持久）。
 * - 回放依据必须校验（`readSpillResult`：常规文件前置 + sha256）：spill 落在会话
 *   artifacts 目录里，用户/备份/迁移/其它进程都能合法改写它，裸读等于允许事后篡改
 *   历史步骤结果——脚本据此算出的终局会静默切到错误值（实测同 run 两 epoch 两值）。
 *
 * 单写者约束（本文件全部写路径的唯一主线，加任何写代码前先对照）：
 * **权威 journal 只能有一条写路径、seq 只由单一写者分配、结算是一次性事件。**
 *  - 进程内活跃 run（running / interrupted 在内存表内）：`runtime.writer` 的串行链
 *    独享 seq（宿主写门链的持有者路由以此为准——见 setModelOnResidentWorkflowRun）；
 *  - 非活跃 run（跨进程 / 进程重启后）：`editJournal` = 进程内按 runId 排队 +
 *    `acquireLockSync` 跨进程互斥，且**锁内重读** journal 后才分配 seq（锁外读到的
 *    事件数一律作废，拿它算 seq 就是两个写者撞同一 seq）；
 *  - 结算：`runtime.settling` 闸门在**任何 await 之前**同步置位，先落权威事实
 *    （run.settled / run.interrupted）再尽力清理在途派发——取消语义不等待被取消
 *    对象回执（挂死的下游永不回执，等待即把用户的收终权交给对端）；
 *  - 派生判定不是新步骤：I7 的 member_in_flight 拒绝在重放期必须按历史回放，
 *    不能为同一 stepIndex 再落一条 step.started。
 * 违反任一条 = 同 seq 双写 / 同一步骤二次落定 → reduce 永久 stream_corrupted。
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";

import Ajv, { type ValidateFunction } from "ajv";

import { resolvePiWorkflowRunsDir } from "../../execution/assembly/workflow-state-root.ts";
import { canonicalJsonHash } from "../../shared/canonical-json.ts";
import { parseResourceMeta } from "../../shared/meta-parser.ts";
import { acquireLockSync, isPidAlive } from "../../shared/file-lock.ts";
import { collapseToSingleLine } from "../../shared/text-safety.ts";
import { JournalCorruptedError, MAX_RUN_LOG_EVENTS, MAX_RUN_LOG_MESSAGE_CHARS, type WorkflowSettlementOutcome, type StepOutcomeEnvelope, type WorkflowRun, type WorkflowRunEvent } from "../domain/types.ts";
import { generateWorkflowRunId, isWorkflowRunId } from "../domain/ids.ts";
import { applyEvent, previewEvent, reduce } from "../domain/reduce.ts";
import { parseCallSiteSkeleton } from "../domain/skeleton.ts";
import { createCallSiteBinder } from "../domain/callsite-bind.ts";
import {
  buildNotifyFirstLine,
  computeRunOutcome,
  extractScriptOutcomeTag,
  NON_CLEAN_REMINDER,
  outcomeToContractReason,
  type StepTally,
} from "../domain/script-outcome.ts";
import { checkScriptStaticSafety } from "../sandbox/static-check.ts";
import { WorkflowWorkerHost, type WorkerExitInfo, type WorkerOutboundMessage } from "../sandbox/worker-host.ts";
import { JournalWriter, readJournalEvents, readSpillResult, type PendingEvent } from "../storage/journal-store.ts";
import { redactForEcho, redactRunViewEcho, redactSecrets } from "../storage/redact.ts";
import { SpillWriter, maxSpilledPart, runArtifactsDir } from "../storage/spill.ts";
import { assertNotLegacyRunOnly, listNewFormatRunIds } from "../storage/legacy-guard.ts";
import { GLOBAL_SLOT_KEYS } from "../../shared/global-slots.ts";
import { Workflow2Error } from "./errors.ts";
import { ReplaySettleOrder } from "./replay-order.ts";
import { envelopeOfDispatch, type AgentStepOpts, type RunSummaryRow, type StepDetailRow, type StepDispatchResult, type Workflow2EnginePorts } from "./ports.ts";

export { Workflow2Error, isWorkflow2Error } from "./errors.ts";
export type { Workflow2ErrorCode } from "./errors.ts";
export { generateWorkflowRunId, isWorkflowRunId } from "../domain/ids.ts";
export { parseCallSiteSkeleton } from "../domain/skeleton.ts";
export type { CallSite, CallSiteSkeleton } from "../domain/skeleton-types.ts";
export { reduce, applyEvent } from "../domain/reduce.ts";
export { MAX_RUN_LOG_EVENTS, MAX_RUN_LOG_MESSAGE_CHARS } from "../domain/types.ts";
export { outcomeToContractReason, extractScriptOutcomeTag, buildNotifyFirstLine, computeRunOutcome } from "../domain/script-outcome.ts";
export { workflowRunJournalPath, workflowRunLockPath, RESULT_SPILL_THRESHOLD_BYTES } from "../storage/journal-store.ts";
export { listNewFormatRunIds } from "../storage/legacy-guard.ts";
export type { AgentStepOpts, Workflow2EnginePorts, RunSummaryRow, StepDetailRow } from "./ports.ts";

/** 回放 mismatch 错误里的 hash 前缀长度。 */
const HASH_PREFIX_CHARS = 12;
/** 通知 details.errorCode 截断长度。 */
const ERROR_CODE_MAX_CHARS = 120;
/** resultSummary 截断长度。 */
const RESULT_SUMMARY_MAX_CHARS = 2000;
/** runId `wf2-<13 位毫秒时戳>` 时间戳切片边界。 */
const RUN_ID_TIMESTAMP_START = 4;
const RUN_ID_TIMESTAMP_END = 17;

// ── 驻留引擎登记（宿主写门持有者路由的判定面，dmg-r2-1 单写者收口）─────────────

/**
 * 进程内全部引擎实例登记。为什么挂 Symbol.for 进程槽而不是模块级 Set：pi 的
 * extension reload 重建模块世代，而引擎实例（与其内存 seq 游标）跨世代存活
 * （workflow2Assembly 槽同款纪律）——模块级 Set 归零会让 reload 后的持有者判定漏掉
 * 旧世代引擎的驻留 run，路由退化回写门第二写者（同 seq 双写）。无反注册：引擎
 * 生命周期 = 进程生命周期，旧世代引擎的驻留 run 仍由它独家推进（startupSweep 以
 * 宿主 pid 判活，同进程旧引擎持有的 run 不会被新世代收编）。
 */
const ENGINE_RESIDENCY_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.workflow2ResidentEngines);

function residentWorkflowEngines(): Set<Workflow2Engine> {
  const existing: unknown = Reflect.get(globalThis, ENGINE_RESIDENCY_SLOT_KEY);
  if (existing instanceof Set) return existing;
  const registry = new Set<Workflow2Engine>();
  Reflect.set(globalThis, ENGINE_RESIDENCY_SLOT_KEY, registry);
  return registry;
}

/** 测试重置（vitest 同进程多用例；生产不得调用——清空即丢全部驻留判定面）。 */
export function _resetResidentWorkflowEnginesForTest(): void {
  residentWorkflowEngines().clear();
}

/**
 * runId 是否被本进程任一引擎驻留持有（running / interrupted 在内存表内皆算持有——
 * 两态的权威写者都是 runtime.writer）。宿主写门写入链的判定面：true = 必须改道
 * 引擎写者（setModelOnResidentWorkflowRun），落磁盘写门即第二写者（头注单写者
 * 约束第一条）。
 */
export function hasResidentWorkflowRun(runId: string): boolean {
  for (const engine of residentWorkflowEngines()) {
    if (engine.hasResidentRun(runId)) return true;
  }
  return false;
}

/**
 * 宿主模型切换的持有者路由（dmg-r2-1 单写者收口）：进程内引擎驻留 run（running /
 * interrupted 在内存表内）的 journal 由 runtime.writer 独家持 seq——宿主写门
 * （锁内重读磁盘分配 seq）对驻留 run 追加就是第二写者，引擎 stale 内存游标的下一帧
 * 必落同 seq（journal 永久 stream_corrupted，status/resume/abort 投影全链失效）。
 * 驻留且归属同源（journalPath 与调用方锚定路径一致）→ 经持有引擎落 model.overridden
 * 返回 true；其余形态返回 false，调用方落磁盘写门（其 lifecycle 收口承接非驻留
 * running/terminal 拒绝与 ①③ 竞态兜底）。
 */
export async function setModelOnResidentWorkflowRun(
  journalPath: string,
  runId: string,
  provider: string,
  modelId: string,
  thinkingLevel?: string,
): Promise<boolean> {
  for (const engine of residentWorkflowEngines()) {
    if (await engine.setModelOnResidentRun(journalPath, runId, provider, modelId, thinkingLevel)) return true;
  }
  return false;
}

/** result spill 尺寸度量（与存储阈值同源；值形态 = 终局脚本返回或步骤 value）。 */
function inlineSizeOf(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY; // 不可序列化按超大处理（走 spill 序列化失败分支）。
  }
}

type RunRuntime = {
	runId: string;
	rootSessionId: string;
	journalPath: string;
	view: WorkflowRun;
	writer: JournalWriter;
	worker: WorkflowWorkerHost | undefined;
	/** 步骤派发中止面（interrupt/abort 时打断宿主侧在途子代理）。 */
	dispatchAbort: AbortController;
	spill: SpillWriter;
	/** 写侧日志计数（MAX_RUN_LOG_EVENTS 硬帽；截断标记只写一次）。 */
	logCount: number;
	logTruncated: boolean;
	/** 回放顺序闸（仅 resume 存在）。 */
	replay: ReplaySettleOrder | undefined;
	/** 静态骨架绑定器（callSiteId 三要素绑定）。 */
	binder: ReturnType<typeof createCallSiteBinder>;
	/** 步骤终态回执是否已收到（return / error / exit 收敛）。 */
	scriptFinished: boolean;
	/** 中止窗口标志（abort/interrupt 已广播）：派发回执不再落 step.settled，交 run.settled 的 I4 原子收敛为 cancelled。 */
	aborting: boolean;
	/** 结算闸门（一次性事件）：同步置位后并发调用共享同一 promise，第二个 abort 不会各落一条 run.settled；失败后复位（run 仍可重入收敛），见 settleRun。 */
	settling: Promise<void> | undefined;
}

/** 非活跃 run 的写闸门上下文（`editJournal` 提供；seq 分配只在 `append` 内）。 */
type JournalEditContext = {
	/** 锁内重读的折叠视图（一切判定基准；锁外读到的状态作废）。 */
	readonly view: WorkflowRun;
	/** 锁内 seq 唯一分配点（写入后同步推进上下文视图）。 */
	append: (event: PendingEvent) => Promise<void>;
}

/** 续跑期 createRuntime 的历史进度（从权威 journal 推导，不由调用方自报）。 */
type RuntimeHistory = {
	/** 已落盘的最高 spill part（续写而非重开）。 */
	spillPart?: number;
	/** 按 run 累计的已写日志条数（硬帽不随 resume 轮次重置）。 */
	logCount?: number;
	logTruncated?: boolean;
}

/** startRun 入参（脚本读取与 meta/args/静态校验在引擎内单点执行）。 */
export type StartRunInput = {
	rootSessionId: string;
	/** 脚本绝对路径（displayScriptPath 纯展示；源码一次性读入冻结）。 */
	scriptPath: string;
	args: Record<string, unknown>;
	slug?: string;
	model?: string;
	thinkingLevel?: string;
}

export type StartRunResult = {
	runId: string;
	journalPath: string;
	workflowName: string;
}

/** resume 入参（args 可选深比；model/thinkingLevel 可选切换）。 */
export type ResumeRunInput = {
	rootSessionId: string;
	runId: string;
	args?: Record<string, unknown>;
	model?: string;
	thinkingLevel?: string;
}

/** @pi-meta parameters 的 ajv 校验器缓存（同 schema 恒同编译产物）。 */
const argsValidatorCache = new Map<string, ValidateFunction>();
const argsAjv = new Ajv({ allErrors: true });

export class Workflow2Engine {
  private readonly runs = new Map<string, RunRuntime>();
  /** resume 进程内互斥（api.md：先查进程内 Set，再取文件锁）。 */
  private readonly resuming = new Set<string>();
  /** 每 run 的进程内写队列（非活跃 run 写门的排队面；存在即该 run 尚有排队写者）。 */
  private readonly writeChains = new Map<string, Promise<void>>();
  private readonly ports: Workflow2EnginePorts;
  private healthy = true;

  // 显式字段赋值而非 TS 参数属性：strip-only 运行时（裸 Node 加载轻量探针）不支持
  // 参数属性变换。
  constructor(ports: Workflow2EnginePorts) {
    this.ports = ports;
    // 驻留登记（持有者路由判定面）：构造即入表，进程生命周期 = 引擎生命周期。
    residentWorkflowEngines().add(this);
  }

  /** 存储面健康（session_start 扫描失败置 false → 发起/续跑 fail-fast；恢复时回置 true）。 */
  markUnhealthy(): void {
    this.healthy = false;
  }

  markHealthy(): void {
    this.healthy = true;
  }

  get isHealthy(): boolean {
    return this.healthy;
  }

  /** 本进程驻留判定（持有者路由判定面）：running / interrupted 在内存表内皆算持有。 */
  hasResidentRun(runId: string): boolean {
    return this.runs.has(runId);
  }

  private runsDir(rootSessionId: string): string {
    return resolvePiWorkflowRunsDir(rootSessionId);
  }

  private journalPath(rootSessionId: string, runId: string): string {
    return `${this.runsDir(rootSessionId)}/${runId}.jsonl`;
  }

  // ── startRun ────────────────────────────────────────────────────────────

  async startRun(input: StartRunInput): Promise<StartRunResult> {
    if (!this.healthy) {
      throw new Workflow2Error("data_dir_unhealthy", "workflow runs directory is unreadable; repair or remount the session storage tree before starting workflows");
    }
    // 前置拒绝（零副作用）：meta / args / 静态检查 / 模型目录，全部在首帧写盘前。
    if (!existsSync(input.scriptPath)) {
      throw new Workflow2Error("workflow_not_found", `workflow script not found: ${input.scriptPath}. Recovery: pass the absolute .js path of an existing script.`);
    }
    let source: string;
    try {
      source = readFileSync(input.scriptPath, "utf8");
    } catch (err) {
      throw new Workflow2Error("script_read_failed", `workflow script unreadable: ${String(err)}`);
    }
    const meta = parseResourceMeta(source, "workflow");
    if (meta === null || !meta.name || !meta.description) {
      throw new Workflow2Error(
        "invalid_script_meta",
        `script has no valid /* @pi-meta ... */ block (requires non-empty name, description and phases): ${input.scriptPath}`,
      );
    }
    if (meta.kind !== "workflow") {
      throw new Workflow2Error("invalid_script_meta", `script @pi-meta is not workflow kind: ${input.scriptPath}`);
    }
    const declaredPhases = meta.phases.map((p: string | { title: string }) => (typeof p === "string" ? p : p.title));
    this.assertArgsAgainstSchema(meta.parameters, input.args);
    const violations = checkScriptStaticSafety(source);
    if (violations.length > 0) {
      throw new Workflow2Error(
        "static_check_failed",
        `script failed sandbox static check: ${violations.map((v) => `L${v.line} ${v.message}`).join("; ")}`,
        { violations },
      );
    }
    if (input.model !== undefined) this.ports.assertModelAvailable(input.model);

    const runId = generateWorkflowRunId();
    const path = this.journalPath(input.rootSessionId, runId);
    const writer = new JournalWriter(path, 1);
    const created = await writer.append({
      type: "run.created",
      runId,
      rootSessionId: input.rootSessionId,
      host: `pid-${process.pid}`,
      workflowName: meta.name,
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      displayScriptPath: input.scriptPath,
      scriptSource: source,
      declaredPhases,
      args: input.args,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
    } as PendingEvent);
    const view = reduce([created]);
    this.publishJournalEvent(input.rootSessionId, runId, path, created, view);
    const runtime = this.createRuntime(runId, input.rootSessionId, path, writer, view, source);
    this.ports.registerPending({ id: runId, name: meta.name });
    this.launchWorker(runtime, input.args, source, input.model, input.thinkingLevel);
    return { runId, journalPath: path, workflowName: meta.name };
  }

  // ── resumeRun ───────────────────────────────────────────────────────────

  async resumeRun(input: ResumeRunInput): Promise<{ runId: string }> {
    if (!isWorkflowRunId(input.runId)) {
      throw new Workflow2Error("invalid_params", `runId is not a wf2 run id: ${input.runId}`);
    }
    if (!this.healthy) {
      throw new Workflow2Error("data_dir_unhealthy", "workflow runs directory is unreadable; repair before resuming");
    }
    if (this.resuming.has(input.runId)) {
      throw new Workflow2Error("run_already_running", `run ${input.runId} is already resuming in this process`);
    }
    this.resuming.add(input.runId);
    try {
      // 进程内也排队：resume 与 setModel/abortRun/interruptRun 的磁盘分支争同一
      // journal，两头各自「先读、后写」就是两个写者（seq 撞车）。
      return await this.serializeRun(input.runId, () => this.resumeCriticalSection(input));
    } finally {
      this.resuming.delete(input.runId);
    }
  }

  /**
	 * resume 临界区（持跨进程锁 + 进程内排队）：只读校验 → 事件写 → worker 启动。
	 * 任一校验失败均零事件写入（journal 字节无损，run 保持 interrupted）。
	 */
  private async resumeCriticalSection(input: ResumeRunInput): Promise<{ runId: string }> {
    const path = this.journalPath(input.rootSessionId, input.runId);
    let lockRelease: (() => void) | undefined;
    try {
      lockRelease = this.acquireResumeLockOrThrow(path, input.runId);
      assertNotLegacyRunOnly(this.runsDir(input.rootSessionId), input.runId);
      const { events, view } = this.strictRead(path, input.runId);
      const firstFrame = this.assertResumableState(input, events, view);
      const { settledIndexes, envelopes } = this.buildReplayEnvelopes(input, events, view);
      // 断点成员释放核实（校验期，事件写入前）：仍在收敛即拒绝 resume，零写入。
      await this.assertFrontierMembersReleased(input.runId, view);

      // 历史进度从权威 journal 推导（续跑不得重置 run 内硬帽与溢出 part）。
      const logProgress = logProgressOf(events);
      const spillPart = maxSpilledPart(input.runId, spillRefsOf(events));

      // 校验全过：落 model.overridden（如传）+ run.resumed，补登 revive pending。
      const writer = new JournalWriter(path, events.length + 1);
      let live = view;
      const append = async (event: PendingEvent): Promise<void> => {
        // 校验先行：转移非法在落盘前 fail-fast（零写入零 seq 消耗）。
        previewEvent(live, event);
        const envelope = await writer.append(event);
        live = applyEvent(live, envelope);
        this.publishJournalEvent(input.rootSessionId, input.runId, path, envelope, live);
      };
      await this.appendResumeEvents(input, live, append, settledIndexes.length);

      const runtime = this.createRuntime(input.runId, input.rootSessionId, path, writer, live, firstFrame.scriptSource, {
        spillPart,
        logCount: logProgress.count,
        logTruncated: logProgress.truncated,
      });
      runtime.replay = new ReplaySettleOrder(settledIndexes, envelopes);
      this.launchWorker(runtime, firstFrame.args, firstFrame.scriptSource, input.model, input.thinkingLevel);
      // 临界区结束（校验 + 事件写 + worker 已启动）：释放文件锁（稳态 0 锁）。
      return { runId: input.runId };
    } finally {
      lockRelease?.();
    }
  }

  /** resume 锁获取：ELOCKED 分诊为 lock_held 领域错误（提示等持锁方结束），其余原样抛。 */
  private acquireResumeLockOrThrow(path: string, runId: string): () => void {
    try {
      // 锁目录 = <runId>.jsonl.lock（api.md 存储节；acquireLock* 自追加 .lock 后缀，
      // 传 journal 路径本身，不预拼后缀——双重后缀会偏离锁路径契约）。
      return acquireLockSync(path);
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED") {
        throw new Workflow2Error("lock_held", `resume lock held by another process for ${runId}; retry after the holder finishes`);
      }
      throw err;
    }
  }

  /**
	 * resume 只读校验（任一失败 → 零事件写入，保持 interrupted 无损）：
	 * ① 锁独占（acquireResumeLockOrThrow）② 严格读（reduce，撕裂尾自愈后仍断档/损坏即拒）
	 * ③ lifecycle === interrupted ④ 首帧 scriptSource 存在且过静态检查
	 * ⑤ 可选 args 深全等 ⑥ 可选 model 目录合法。返回校验过的首帧（run.created）。
	 */
  private assertResumableState(input: ResumeRunInput, events: readonly WorkflowRunEvent[], view: WorkflowRun): Extract<WorkflowRunEvent, { type: "run.created" }> {
    if (view.lifecycle === "terminal") {
      throw new Workflow2Error("already_terminal", `run ${input.runId} already reached terminal (outcome=${view.outcome ?? "unknown"}); resuming is not possible`);
    }
    if (view.lifecycle === "running") {
      throw new Workflow2Error("run_already_running", `run ${input.runId} is running (possibly resumed by another process); abort it or wait for settlement`);
    }
    const firstFrame = events[0];
    if (firstFrame.type !== "run.created" || typeof firstFrame.scriptSource !== "string" || firstFrame.scriptSource === "") {
      throw new Workflow2Error("stream_corrupted", `run ${input.runId} first frame has no frozen scriptSource`);
    }
    const violations = checkScriptStaticSafety(firstFrame.scriptSource);
    if (violations.length > 0) {
      throw new Workflow2Error("static_check_failed", `frozen scriptSource fails sandbox static check: ${violations.map((v) => `L${v.line} ${v.message}`).join("; ")}`);
    }
    if (input.args !== undefined && canonicalJsonHash(input.args) !== canonicalJsonHash(firstFrame.args)) {
      throw new Workflow2Error("args_mismatch", `resume args differ from the first-frame args of ${input.runId}; pass the original args or omit to reuse them`);
    }
    if (input.model !== undefined) this.ports.assertModelAvailable(input.model);
    return firstFrame;
  }

  /**
	 * 回放集重建（I6）：历史已落定步骤按首次落定序释放（I5/I6），溢出步骤结果从
	 * spill 文件重建信封（回放保真）。回放依据缺失必须在写盘前拒绝：缺少信封的
	 * 步骤会从回放集里消失、被当成断点重派，落定后向同一 stepIndex 追加第二条
	 * step.settled——权威 journal 永久不可读。故 fail-fast。
	 */
  private buildReplayEnvelopes(input: ResumeRunInput, events: readonly WorkflowRunEvent[], view: WorkflowRun): { settledIndexes: number[]; envelopes: Map<number, StepOutcomeEnvelope> } {
    const settledIndexes = events.filter((e): e is Extract<WorkflowRunEvent, { type: "step.settled" }> => e.type === "step.settled").map((e) => e.stepIndex);
    const envelopes = new Map<number, StepOutcomeEnvelope>();
    const unavailable: string[] = [];
    // 相对 spillRef 的解析锚（会话树搬迁后指针按目录展开；历史 journal 写绝对路径）。
    const artifactsDir = runArtifactsDir(input.rootSessionId);
    for (const [index, step] of view.steps) {
      if (step.status === "running") continue; // 断点：重派，无回放信封
      const restored = restoreSettledEnvelope(step, artifactsDir);
      if (!("envelope" in restored)) {
        // 原因必须透出（缺文件 / 非普通文件 / 摘要不符 → 对应不同恢复动作），
        // 否则用户只能看到「回放依据失效」而不知道要修哪个文件。
        unavailable.push(`step ${index}: ${restored.reason}`);
        continue;
      }
      envelopes.set(index, restored.envelope);
    }
    if (unavailable.length > 0) {
      throw new Workflow2Error(
        "stream_corrupted",
        `replay_unavailable: ${input.runId} cannot be resumed — the replay basis of settled steps is gone (${unavailable.join("; ")}). The journal was left untouched and the run stays interrupted; recovery: /workflows abort ${input.runId} if the run is no longer needed.`,
      );
    }
    return { settledIndexes, envelopes };
  }

  /** resume 事件写：model.overridden（显式传或 thinkingLevel 单独热切）+ run.resumed + revive pending。 */
  private async appendResumeEvents(
    input: ResumeRunInput,
    live: WorkflowRun,
    append: (event: PendingEvent) => Promise<void>,
    replayCount: number,
  ): Promise<void> {
    if (input.model !== undefined) {
      const { provider, modelId } = splitProviderModel(input.model);
      await append({
        type: "model.overridden",
        provider,
        modelId,
        ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
      });
    } else if (input.thinkingLevel !== undefined) {
      // thinkingLevel 单独热切也必须落**全量两半**：无历史覆盖时从首帧 spec.model
      // 拆出 provider/modelId 再写——写 {provider:"", modelId:""} 会被折叠成
      // modelOverride 在场，effectiveModelOf 折出 "/" 并在派发侧顶掉 spec.model
      //（resume 只换档位却把 run 级模型覆盖写成空）。
      const base = live.modelOverride ?? splitProviderModelOf(live.spec.model);
      await append({
        type: "model.overridden",
        provider: base.provider,
        modelId: base.modelId,
        thinkingLevel: input.thinkingLevel,
      });
    }
    await append({ type: "run.resumed", host: `pid-${process.pid}`, replayCount });
    this.ports.registerPending({ id: input.runId, name: live.spec.workflowName, reviveEpoch: true });
  }

  /**
	 * 断点成员释放核实（resume 校验期，事件写入前；事件驱动零计时）。
	 *
	 * 为什么存在：interruptRun 广播 abort 后立即落 run.interrupted，不等在途派发收敛
	 * （收终权不交给挂死下游）。断点步骤的上一代成员可能仍在运行——不核实就重派会在
	 * 派发链撞 inFlight fail-fast，断点步永久 failed 且文案误导为「脚本并行同名调用」。
	 * 这里经宿主端口以成员绑定池 + 记录域活态查询裁决（确定性事实，非时间窗）：仍在
	 * 收敛即拒 resume（可操作错误：等成员收敛后重发 resume 即可），零事件写入。
	 */
  private async assertFrontierMembersReleased(runId: string, view: WorkflowRun): Promise<void> {
    if (this.ports.findRunningMembers === undefined) return;
    const members = [...view.steps.values()].filter((s) => s.status === "running").map((s) => s.name);
    if (members.length === 0) return;
    const stillRunning = await this.ports.findRunningMembers({ runId, members });
    if (stillRunning.length === 0) return;
    throw new Workflow2Error(
      "member_still_running",
      `resume rejected: frontier member(s) ${stillRunning.map((n) => `"${n}"`).join(", ")} of run ${runId} are still converging from the interrupted generation. Nothing was written and the run stays interrupted; re-issue the resume after the member(s) settle (each aborted dispatch releases on its own; no timer-based recovery by design)`,
      { members: stillRunning },
    );
  }

  // ── abortRun / interruptRun / settleRun / setModel ──────────────────────

  async abortRun(rootSessionId: string, runId: string, reason = "user abort"): Promise<void> {
    const runtime = this.runs.get(runId);
    if (runtime !== undefined && runtime.rootSessionId === rootSessionId) {
      if (runtime.view.lifecycle === "terminal") {
        throw new Workflow2Error("already_terminal", `run ${runId} already terminal`);
      }
      // running：广播中止后结清；interrupted（本进程内暂停）：直接结清（UC-18）。
      // 两条边共用一个一次性结算闸门（settleRun）。
      if (runtime.view.lifecycle === "running") {
        runtime.aborting = true;
        runtime.dispatchAbort.abort(reason);
        runtime.worker?.abortBroadcast(reason);
      }
      await this.settleRun(runtime, "cancelled", { error: reason });
      return;
    }
    // 非活跃（跨进程 / 重启后）：锁内读盘分诊 + 锁内分配 seq（否则两个调用方各读到
    // 同一事件数 → 同 seq 双写，journal 永久 stream_corrupted 而两次调用都成功）。
    const settledView = await this.editJournal(rootSessionId, runId, async (ctx) => {
      if (ctx.view.lifecycle === "terminal") {
        throw new Workflow2Error("already_terminal", `run ${runId} already terminal`);
      }
      if (ctx.view.lifecycle === "running") {
        throw new Workflow2Error("run_already_running", `run ${runId} is running in another process; stop it there first`);
      }
      // 磁盘 interrupted：直接合法边转 terminal(cancelled)（UC-18 跨进程形态）。
      await ctx.append({ type: "run.settled", outcome: "cancelled", error: reason });
    });
    this.ports.unregisterPending(runId, "workflow:cancelled");
    this.deliverSettlementOf(settledView, "cancelled", settledView.settlement?.result);
  }

  /** 被动中断（shutdown / session_tree / 崩溃收编）：run.interrupted，不发通知。 */
  async interruptRun(rootSessionId: string, runId: string, cause: "shutdown" | "crash" | "startup_sweep", reason: string): Promise<void> {
    const runtime = this.runs.get(runId);
    // 归属守卫（与 abortRun/setModel 同判据）：跨会话调用不得中断别人的在途 run，
    // 不匹配则按磁盘分支处理（别人的会话目录里没有它的 journal，读面自然拒绝）。
    if (runtime !== undefined && runtime.rootSessionId === rootSessionId) {
      if (runtime.view.lifecycle !== "running") return;
      runtime.aborting = true;
      runtime.dispatchAbort.abort(reason);
      const worker = runtime.worker;
      runtime.worker = undefined;
      worker?.abortBroadcast(reason);
      void worker?.terminate();
      await this.appendAndSync(runtime, { type: "run.interrupted", cause, reason });
      return;
    }
    // 非活跃：锁内读盘分诊 + 锁内分配 seq（startup sweep 收编链；幂等——已非 running 不动）。
    // 稳态单写者归属判定：以 journal 最后一条 run.created/run.resumed 的宿主 pid
    // 判活——活宿主持有 run，外部写它的 journal 就是第二写者（同 seq 双写风险）；
    // 死宿主（崩溃残留）才由本进程收编追加。host 字段缺席（旧 journal）无活性
    // 事实可依，按收编默认放行（收编链的存在理由就是崩溃恢复）。
    await this.editJournal(rootSessionId, runId, async (ctx) => {
      if (ctx.view.lifecycle !== "running") return;
      const owner = hostPidOf(ctx.view);
      if (owner !== undefined && isPidAlive(owner)) {
        throw new Workflow2Error(
          "run_already_running",
          `run ${runId} is running in another live process (host pid ${owner}); interrupt it there, or wait for that process to exit and re-issue the interrupt`,
        );
      }
      await ctx.append({ type: "run.interrupted", cause, reason });
    });
  }

  /**
	 * 终局结算（I4 收敛 + 注销 pending + 单条通知）。
	 *
	 * 结算是一次性事件：`settling` 闸门在**任何 await 之前**同步置位，并发调用（双 abort
	 * / abort 与脚本 return 赛跑）共享同一 promise，绝不会各落一条 run.settled。
	 * 权威事实先落盘：在途派发只做尽力清理（abort 信号），不阻塞结算——挂死的下游永
	 * 不回执，若先等 inFlight 则用户的收终路径被交给被中止对象（abort 永久悬停、pending
	 * 不注销、无通知）。迟到的派发回执由 aborting / lifecycle 判定丢弃。
	 */
  private async settleRun(runtime: RunRuntime, outcome: WorkflowSettlementOutcome, extras: { result?: unknown; error?: string }): Promise<void> {
    if (runtime.settling !== undefined) {
      await runtime.settling;
      return;
    }
    if (runtime.view.lifecycle === "terminal") return;
    const attempt = this.commitSettlement(runtime, outcome, extras);
    runtime.settling = attempt;
    try {
      await attempt;
    } catch (err) {
      // 闸门复位（显式失败处置）：结算失败（如 journal 写盘瞬时故障）后 run 仍可重入
      // 收敛——不复位会让后续 abortRun await 同一 rejected promise 原样重抛，本进程内
      // 该 run 既不能完成也不能取消，只剩进程重启可收编。并发调用方仍共享本次失败
      // （await 同一 attempt 原样重抛，绝不各落一条 run.settled）。
      if (runtime.settling === attempt) runtime.settling = undefined;
      throw err;
    }
  }

  /** settleRun 的落盘体（一次性闸门内部；只能经 settleRun 进入）。 */
  private async commitSettlement(runtime: RunRuntime, outcome: WorkflowSettlementOutcome, extras: { result?: unknown; error?: string }): Promise<void> {
    // 结算之后任何派发回执都无落点；顺带尽力通知宿主侧在途派发停止（不等待回执）。
    runtime.aborting = true;
    runtime.dispatchAbort.abort(outcome === "cancelled" ? (extras.error ?? "cancelled") : "run settled");
    const worker = runtime.worker;
    runtime.worker = undefined;
    if (outcome === "cancelled") worker?.abortBroadcast(extras.error ?? "cancelled");
    // 终局即释放执行资源：worker 线程与 run 内存态一起退场（活跃集只保留
    // running/interrupted）——否则每个跑完的 run 永久泄漏一线程 + 一视图，
    // 事件循环被已终止的 run 撑住无法退出。
    void worker?.terminate();

    const failedSteps = [...runtime.view.steps.values()]
      .filter((s) => s.status === "failed")
      .map((s) => ({ stepIndex: s.stepIndex, name: s.name, ...(s.error !== undefined ? { error: s.error } : {}) }));
    const scriptResult = extras.result;
    let spillRef: string | undefined;
    let spillSha256: string | undefined;
    let resultInline: unknown = scriptResult;
    if (scriptResult !== undefined) {
      const spill = runtime.spill.spillIfLarge(scriptResult);
      if (spill !== undefined) {
        spillRef = spill.spillRef;
        spillSha256 = spill.sha256;
        resultInline = undefined; // 溢出后事件只留指针（api.md：常规内联 / 超限溢出）。
      }
    }
    await this.appendAndSync(runtime, {
      type: "run.settled",
      outcome,
      ...(resultInline !== undefined ? { result: resultInline } : {}),
      ...(spillRef !== undefined ? { spillRef } : {}),
      ...(spillSha256 !== undefined ? { spillSha256 } : {}),
      ...(extras.error !== undefined ? { error: extras.error } : {}),
      ...(failedSteps.length > 0 ? { failedSteps } : {}),
    } as PendingEvent);
    // 终局后从进程内活跃集移除（身份校验：resume 已换新 runtime 时不动新实例）。
    if (this.runs.get(runtime.runId) === runtime) this.runs.delete(runtime.runId);
    this.ports.unregisterPending(runtime.runId, `workflow:${outcome}`);
    this.deliverSettlementOf(runtime.view, outcome, scriptResult);
  }

  /** setModel：running / interrupted 热切落 model.overridden；terminal 拒绝（UC-19/20）。 */
  async setModel(rootSessionId: string, runId: string, provider: string, modelId: string, thinkingLevel?: string): Promise<void> {
    const runtime = this.runs.get(runId);
    if (runtime !== undefined && runtime.rootSessionId === rootSessionId) {
      if (runtime.view.lifecycle === "terminal") {
        throw new Workflow2Error("already_terminal", `run ${runId} already terminal; model override rejected`);
      }
      await this.appendAndSync(runtime, { type: "model.overridden", provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) });
      return;
    }
    // 非活跃：锁内重读再分配 seq（锁外读到的事件数作废）。
    // running 态拒绝（稳态单写者归属）：running = 活宿主的 worker 正在推进该 run，
    // 外部进程对它 editJournal 就是第二写者（同 seq 双写 / 覆盖活写者的事实）。旧文案
    // 「running 也允许」的缺口由宿主记录缺席造成，归属判据在本分支 fail-fast 收口。
    await this.editJournal(rootSessionId, runId, async (ctx) => {
      if (ctx.view.lifecycle === "terminal") {
        throw new Workflow2Error("already_terminal", `run ${runId} already terminal; model override rejected`);
      }
      if (ctx.view.lifecycle === "running") {
        throw new Workflow2Error(
          "run_already_running",
          `run ${runId} is running under another host (or its journal is incomplete); its journal is not editable from here. Recovery: re-issue setModel in the process that owns the run`,
        );
      }
      await ctx.append({ type: "model.overridden", provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) });
    });
  }

  /**
	 * 驻留 run 的宿主 setModel 承接（dmg-r2-1 持有者路由的实例面，调用方 =
	 * setModelOnResidentWorkflowRun）：仅承接本引擎内存表内的 run 且 journalPath 与
	 * 调用方锚定路径同源（归属校验——别人的会话树 runId 不得劫持本进程驻留 journal），
	 * 承接即经 appendAndSync（runtime.writer 权威串行链 + previewEvent 校验先行）落
	 * model.overridden——与 setModel 内存分支同一写通道。非驻留 / 非本会话归属返回
	 * false（调用方落磁盘写门）；terminal 理论不可达（结算即出表），防御性返回 false
	 * 由写门 already_terminal 兜底。
	 */
  async setModelOnResidentRun(journalPath: string, runId: string, provider: string, modelId: string, thinkingLevel?: string): Promise<boolean> {
    const runtime = this.runs.get(runId);
    if (runtime === undefined) return false;
    if (runtime.journalPath !== journalPath) return false;
    if (runtime.view.lifecycle === "terminal") return false;
    await this.appendAndSync(runtime, { type: "model.overridden", provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) });
    return true;
  }

  // ── status 投影（内存活跃 + 磁盘同源 reduce；旧 .record.jsonl 不混入）────

  statusView(rootSessionId: string, runId: string): { summary: RunSummaryRow; steps: StepDetailRow[]; view: WorkflowRun } {
    // 归属守卫（与 abortRun/setModel 同判据）：内存 runtime 只按属主会话供给；不匹配
    // 走磁盘分支（别人的会话目录里没有该 run 的 journal，读面自然拒绝）——否则同进程
    // 另一个会话拿 runId 就能读出 spec.args / scriptSource 与步骤明细。
    const owned = this.runs.get(runId);
    const runtime = owned !== undefined && owned.rootSessionId === rootSessionId ? owned : undefined;
    if (runtime === undefined) {
      // 磁盘读面：legacy-only run 先守卫（api.md：按 id 显式查询报
      // legacy_format_unsupported，不落 stream_corrupted/missing 误判）。
      assertNotLegacyRunOnly(this.runsDir(rootSessionId), runId);
    }
    const view = runtime !== undefined ? runtime.view : this.strictRead(this.journalPath(rootSessionId, runId), runId).view;
    // 回显面与磁盘事实分治：本方法三处出口都进模型/用户上下文（workflow_control
    // status 回吐、托盘详情、session_read 家族跳转），视图一律过 redactRunViewEcho。
    // 磁盘 journal/spill 保留原文作回放依据与取证源（见 storage/redact.ts 头注）。
    const echo = redactRunViewEcho(view);
    return { summary: summaryRowOf(echo, this.journalPath(rootSessionId, runId)), steps: stepRowsOf(echo), view: echo };
  }

  /** 全部已知 run 摘要（活跃内存优先，磁盘扫描补齐）。 */
  listSummaries(rootSessionId: string): RunSummaryRow[] {
    const rows = new Map<string, RunSummaryRow>();
    for (const runtime of this.runs.values()) {
      if (runtime.rootSessionId !== rootSessionId) continue;
      rows.set(runtime.runId, summaryRowOf(runtime.view, runtime.journalPath));
    }
    const runsDir = this.runsDir(rootSessionId);
    for (const runId of this.listRunIdsOrThrow(runsDir)) {
      if (rows.has(runId)) continue;
      try {
        const { view } = this.strictRead(this.journalPath(rootSessionId, runId), runId);
        rows.set(runId, summaryRowOf(view, this.journalPath(rootSessionId, runId)));
      } catch (err) {
        // 存储不可用不是「这个 run 不存在」：吞掉会让安全依据（run 清单）显示为空，
        // 而发起/续跑随后在半路以裸 EACCES 崩掉。单文件损坏仍按 api.md 降级
        // 跳过（其余 run 的摘要照常可见）——两者恢复动作不同，不能同一处理。
        if (err instanceof Workflow2Error && err.code === "data_dir_unhealthy") throw err;
        this.ports.log?.("warn", "workflow status scan skipped unreadable journal", { runId, reason: String(err) });
      }
    }
    return [...rows.values()].sort((a, b) => b.runId.localeCompare(a.runId));
  }

  /**
	 * run 目录清单（读面安全依据；目录存在但不可读 → data_dir_unhealthy）。
	 *
	 * `listNewFormatRunIds` 把 readdir 错误吞成 []（core 单文件读的 fail-safe 口径），
	 * 单独拿它判「无 run」会把「目录不可读」伪装成「目录为空」：status 显示
	 * 「No workflow runs」，而发起/续跑随后在半路以裸 EACCES 崩掉（card-05-A4）。
	 * ENOENT 是「目录从未落盘」（本会话还没发起过 run），只有存在性成立而读不了才
	 * 归存储不可用——两类事实的恢复动作相反（等创建 vs 改权限/修挂载）。
	 */
  private listRunIdsOrThrow(runsDir: string): string[] {
    try {
      readdirSync(runsDir);
    } catch (err) {
      const code = ioErrorCodeOf(err) ?? "unknown";
      if (code === "ENOENT") return [];
      throw new Workflow2Error(
        "data_dir_unhealthy",
        `workflow runs directory is unreadable (${code}): ${runsDir}; nothing was read and nothing was modified; Recovery: fix the permission bits on ${runsDir} (or its parent directory, e.g. chmod u+rwx) or repair the mount, then retry`,
      );
    }
    return listNewFormatRunIds(runsDir);
  }

  /**
	 * 对账补投（notify reconcile 边沿）：磁盘终局 run 的终局通知按原幂等键重投——
	 * delivery-port 以 notifyId（wf-done:<runId>）判重，已送达吞掉、未送达补投。
	 * 返回受理结果（true = 已交付）：调用方只在受理成功后才入进程内去重窗；投递失败
	 * 的 run 保持候选，下一对账边沿幂等重查。
	 */
  redeliverSettlement(view: WorkflowRun): boolean {
    const settlement = view.settlement;
    if (settlement === undefined) return false;
    // 补投必须与首发同源：首发从内存脚本结果提取 `[script: …]` 披露与防偷懒提醒，
    // 而溢出后被只留 spillRef（settlement.result 恒 undefined）——只读 settlement.result
    // 的补投会退回裸 outcome 首行，把「有非正常业务终局」的通知伪造成普通完成。
    if (settlement.result !== undefined) {
      return this.deliverSettlementOf(view, settlement.outcome, settlement.result);
    }
    const restored = restoreSpilledResult(settlement.spillRef, settlement.spillSha256, runArtifactsDir(view.spec.rootSessionId));
    return this.deliverSettlementOf(view, settlement.outcome, restored.result, restored.reason);
  }

  /** 会话的活跃（running）runId 集（session_shutdown / sweep 消费用）。 */
  activeRunIds(rootSessionId: string): string[] {
    const ids: string[] = [];
    for (const runtime of this.runs.values()) {
      if (runtime.rootSessionId === rootSessionId && runtime.view.lifecycle === "running") ids.push(runtime.runId);
    }
    return ids;
  }

  // ── worker 消息泵与生命周期内部 ──────────────────────────────────────────

  private createRuntime(
    runId: string,
    rootSessionId: string,
    journalPath: string,
    writer: JournalWriter,
    view: WorkflowRun,
    scriptSource: string,
    history: RuntimeHistory = {},
  ): RunRuntime {
    const skeleton = parseCallSiteSkeleton(scriptSource, view.spec.declaredPhases ?? []);
    const runtime: RunRuntime = {
      runId,
      rootSessionId,
      journalPath,
      view,
      writer,
      worker: undefined,
      dispatchAbort: new AbortController(),
      spill: new SpillWriter(runArtifactsDir(rootSessionId), runId, history.spillPart ?? 0),
      logCount: history.logCount ?? 0,
      logTruncated: history.logTruncated ?? false,
      replay: undefined,
      binder: createCallSiteBinder(skeleton),
      scriptFinished: false,
      aborting: false,
      settling: undefined,
    };
    this.runs.set(runId, runtime);
    return runtime;
  }

  private launchWorker(
    runtime: RunRuntime,
    args: Record<string, unknown>,
    scriptSource: string,
    model: string | undefined,
    thinkingLevel: string | undefined,
  ): void {
    const host = new WorkflowWorkerHost({
      payload: {
        scriptSource,
        args,
        ctx: Object.freeze({
          runId: runtime.runId,
          ...(model !== undefined ? { model } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          workspace: this.ports.workspace,
        }),
      },
      onMessage: (message) => {
        // 消息泵 rejection 必须有落点：写盘失败（writer 毒化）后 appendAndSync 上抛，
        // 裸 void 丢弃 = 未处理 rejection 且 run 静默停在半路。收尾不写盘（写通道已
        // 证坏）：终止 worker 释放线程 + 抑制 exit 收敛，人工收终。
        this.handleWorkerMessage(runtime, message).catch((err) => this.handleJournalWriteFailure(runtime, err));
      },
      onExit: (info) => {
        this.handleWorkerExit(runtime, info).catch((err) => this.handleJournalWriteFailure(runtime, err));
      },
    });
    runtime.worker = host;
    host.start();
  }

  /**
	 * 消息泵写盘失败收尾（appendAndSync 已标记不健康 + 留痕，这里只做不写盘的收尾）：
	 * aborting 置位抑制后续 exit 收敛（settleRun 还要写盘，注定再败）、广播中止 +
	 * 终止 worker 释放线程。run 停留在中断前事实态，人工收终（ADR-0190：零重试零判死）。
	 */
  private handleJournalWriteFailure(runtime: RunRuntime, err: unknown): void {
    runtime.aborting = true;
    runtime.dispatchAbort.abort("journal write failed");
    const worker = runtime.worker;
    runtime.worker = undefined;
    worker?.abortBroadcast("journal write failed");
    void worker?.terminate();
    this.ports.log?.("error", `worker stopped after journal write failure for ${runtime.runId}; the run stays abortable — abort it to converge; run left as-is on disk for manual recovery`, err instanceof Error ? err.message : String(err));
  }

  private async handleWorkerMessage(runtime: RunRuntime, message: WorkerOutboundMessage): Promise<void> {
    switch (message.type) {
      case "phase": {
        if (runtime.view.lifecycle !== "running") return;
        await this.appendAndSync(runtime, { type: "phase.entered", occurrenceIndex: runtime.view.phaseOccurrences.length, phase: message.phase });
        return;
      }
      case "log": {
        if (runtime.view.lifecycle !== "running") return;
        // I8 硬帽（写侧）：200 条后仅追加 1 条截断标记，静默丢弃冗余日志。
        // logCount/logTruncated 在 resume 时从权威 journal 推导（按 run 累计，非按
        // resume 轮次）：续跑不重置才能保证「单 run 200 条」是全局硬帽。
        if (runtime.logCount >= MAX_RUN_LOG_EVENTS) {
          if (!runtime.logTruncated) {
            runtime.logTruncated = true;
            await this.appendAndSync(runtime, { type: "run.logged", level: "warn", message: `run log truncated at ${MAX_RUN_LOG_EVENTS} entries`, truncated: true });
          }
          return;
        }
        runtime.logCount += 1;
        const lastOccurrence = runtime.view.phaseOccurrences[runtime.view.phaseOccurrences.length - 1];
        await this.appendAndSync(runtime, {
          type: "run.logged",
          level: message.level,
          message: message.message.slice(0, MAX_RUN_LOG_MESSAGE_CHARS),
          ...(lastOccurrence !== undefined
            ? { phaseOccurrenceIndex: lastOccurrence.occurrenceIndex, phase: lastOccurrence.phase }
            : {}),
        });
        return;
      }
      case "step-call":
        await this.handleStepCall(runtime, message);
        return;
      case "return":
        await this.handleScriptReturn(runtime, message.value);
        return;
      case "error":
        await this.handleScriptError(runtime, message);
        return;
    }
  }

  private async handleStepCall(runtime: RunRuntime, message: Extract<WorkerOutboundMessage, { type: "step-call" }>): Promise<void> {
    // 中止 / 终局窗口的迟到 step-call 一律丢弃：abort 已广播（在途 agent() 收 aborted
    // 信封），此时再派发会在用户取消之后追加 step.started 并产生真实成员副作用。
    if (runtime.view.lifecycle !== "running" || runtime.aborting) return;
    const opts = sanitizeStepOpts(message.opts);
    if (opts === undefined) {
      // 畸形入参：信封化失败回发（不炸 worker，对齐 agent() 恒信封契约）。
      runtime.worker?.postStepResult(message.stepIndex, { ok: false, error: { code: "invalid_step_opts", message: "agent() requires non-empty string prompt and name" }, durationMs: 0 }, false);
      return;
    }
    const phaseOccurrenceIndex = phaseOccurrenceIndexOf(runtime, message.phase);
    const inputHash = canonicalJsonHash({ prompt: opts.prompt, name: opts.name, agent: opts.agent, schema: opts.schema, reuse: opts.reuse === true });
    const historical = runtime.view.steps.get(message.stepIndex);

    // 回放命中检测（I6）必须早于一切派生判定：I7 的 member_in_flight 是宿主派生结论
    // （不是新步骤），历史上已落定的拒绝只能按缓存回放——重放期再走一次拒绝分支就
    // 会为同一 stepIndex 落第二条 step.started（I5 永久损坏）。已落定步骤 inputHash
    // 比对；漂移 fail-fast failed(replay_mismatch)。
    if (await this.settleOrReplayHistoricalStep(runtime, message, inputHash, historical)) return;

    // I7 显式同名互斥（并发事实锚 = worker 侧发起时 pendingIndexes 快照，宿主投递
    // 滞后免疫）：本调用发起时同名调用仍未决 → 拒（member_in_flight）。新步骤落
    // started + 立即 settled(failed)（I5 单调无空洞 + 审计可见），零派发零成员副作
    // 用；先发调用全部落定后的同名复用调用不受限（续写复用）。
    if (await this.rejectMemberInFlight(runtime, message, opts, phaseOccurrenceIndex, inputHash, historical)) return;

    // 未落定断点重派（UC-25）：resume 期 worker 重发的历史在途步骤（中断时
    // step.started 已落盘、无 step.settled）。I5 单调禁重复写 started——重派静默
    // 直发（不追加事件），落定走常规 step.settled（attempt 与历史一致）。输入确定性
    // 判据与已落定步骤同法（I6）：inputHash 漂移 fail-fast failed(replay_mismatch)。
    if (await this.redispatchFrontierStep(runtime, message, inputHash, historical, opts)) return;

    // 新步骤：callSiteId 绑定（I10 五步，含段游标轮转的 occurrence 归零键）→ step.started → 派发 → step.settled。
    await this.appendAndSync(runtime, buildStepStartedEvent(runtime, message, opts, phaseOccurrenceIndex, inputHash));
    await this.dispatchStep(runtime, message.stepIndex, opts);
  }

  /** 回放命中分支（已落定步骤）：hash 漂移 fail-fast；命中按首次落定信封回放。返回该 step-call 是否已消费。 */
  private async settleOrReplayHistoricalStep(
    runtime: RunRuntime,
    message: Extract<WorkerOutboundMessage, { type: "step-call" }>,
    inputHash: string,
    historical: { inputHash: string } | undefined,
  ): Promise<boolean> {
    if (runtime.replay === undefined || !runtime.replay.isReplay(message.stepIndex)) return false;
    if (historical !== undefined && historical.inputHash !== inputHash) {
      await this.settleReplayMismatch(runtime, message.stepIndex, "step", historical, inputHash);
      return true;
    }
    const released = runtime.replay.arrive(message.stepIndex);
    for (const item of released) {
      runtime.worker?.postStepResult(item.stepIndex, item.envelope as StepOutcomeEnvelope, true);
    }
    return true;
  }

  /** 回放 mismatch fail-fast（abort 广播 + 终止 worker + settle failed；原 journal 不回滚）。 */
  private async settleReplayMismatch(
    runtime: RunRuntime,
    stepIndex: number,
    stepLabel: string,
    historical: { inputHash: string },
    inputHash: string,
  ): Promise<void> {
    runtime.worker?.abortBroadcast("replay_mismatch");
    void runtime.worker?.terminate();
    await this.settleRun(runtime, "failed", {
      error: `replay_mismatch: replay input hash mismatch at ${stepLabel} ${stepIndex} (non-deterministic script input); original=${historical.inputHash.slice(0, HASH_PREFIX_CHARS)} replay=${inputHash.slice(0, HASH_PREFIX_CHARS)}`,
    });
  }

  /** I7 同名互斥检测（pendingIndexes 长度 >1 才生效）；命中即落盘拒绝。返回该 step-call 是否已消费。 */
  private async rejectMemberInFlight(
    runtime: RunRuntime,
    message: Extract<WorkerOutboundMessage, { type: "step-call" }>,
    opts: AgentStepOpts,
    phaseOccurrenceIndex: number | undefined,
    inputHash: string,
    historical: { attempt?: number } | undefined,
  ): Promise<boolean> {
    const concurrencyIndexes = message.pendingIndexes ?? [];
    if (concurrencyIndexes.length <= 1) return false;
    for (const other of concurrencyIndexes) {
      if (other === message.stepIndex) continue;
      const otherStep = runtime.view.steps.get(other);
      if (otherStep === undefined || otherStep.name !== opts.name) continue;
      await this.recordMemberInFlightRejection(runtime, message, opts, phaseOccurrenceIndex, inputHash, historical);
      return true;
    }
    return false;
  }

  /**
	 * member_in_flight 拒绝落盘：派发给 worker 的信封同时落盘（回放必须回发完全相同的
	 * 信封，脚本可能按 err.code 分支；「失败步骤无 result」会让回放集缺成员，续跑只能
	 * 被拒）。断点重放形态（历史已有 started，如上轮在该步的 started→settled 间被中断）
	 * 不重写 started：I5 禁重复，只补派生结论的 settled（attempt 随历史）。
	 */
  private async recordMemberInFlightRejection(
    runtime: RunRuntime,
    message: Extract<WorkerOutboundMessage, { type: "step-call" }>,
    opts: AgentStepOpts,
    phaseOccurrenceIndex: number | undefined,
    inputHash: string,
    historical: { attempt?: number } | undefined,
  ): Promise<void> {
    const rejectMessage =
			`workflow member "${opts.name}" is still running — a run must not have two agent() calls with the same name in flight (zcode-aligned name uniqueness). ` +
			`Recovery: await the in-flight call, or use a distinct name (e.g. "${opts.name}-2") for the concurrent call.`;
    const rejectEnvelope: StepOutcomeEnvelope = {
      ok: false,
      error: { code: "member_in_flight", message: rejectMessage },
      durationMs: 0,
    };
    if (historical === undefined) {
      await this.appendAndSync(runtime, buildStepStartedEvent(runtime, message, opts, phaseOccurrenceIndex, inputHash));
    }
    await this.appendAndSync(runtime, {
      type: "step.settled",
      stepIndex: message.stepIndex,
      attempt: historical?.attempt ?? 1,
      outcome: "failed",
      result: rejectEnvelope,
      durationMs: 0,
      error: `member_in_flight: ${rejectMessage}`,
    } as PendingEvent);
    runtime.worker?.postStepResult(message.stepIndex, rejectEnvelope, false);
  }

  /** 未落定断点重派分支：hash 漂移 fail-fast；否则静默直发（不重复写 started）。返回是否已消费。 */
  private async redispatchFrontierStep(
    runtime: RunRuntime,
    message: Extract<WorkerOutboundMessage, { type: "step-call" }>,
    inputHash: string,
    historical: { inputHash: string } | undefined,
    opts: AgentStepOpts,
  ): Promise<boolean> {
    if (runtime.replay === undefined || historical === undefined) return false;
    if (historical.inputHash !== inputHash) {
      await this.settleReplayMismatch(runtime, message.stepIndex, "frontier step", historical, inputHash);
      return true;
    }
    await this.dispatchStep(runtime, message.stepIndex, opts);
    return true;
  }

  private async dispatchStep(runtime: RunRuntime, stepIndex: number, opts: AgentStepOpts): Promise<void> {
    const startedAt = Date.now();
    // 模型覆盖经端口下发（单事实源 = 本引擎 journal 折叠出的 run 生效模型）：
    // 脚本 per-call model 优先，否则用 run 级生效值。派发侧不得再读另一处覆盖源
    // （旧 .record.jsonl 已废弃，读它就是第二个事实源且永远 miss）。
    const effectiveModel = opts.model ?? effectiveModelOf(runtime);
    const effectiveThinking = opts.thinkingLevel ?? effectiveThinkingOf(runtime);
    const result = await this.dispatchViaPorts(runtime, stepIndex, opts, effectiveModel, effectiveThinking, startedAt);
    if (runtime.view.lifecycle !== "running" || runtime.aborting) return; // 中断/终局/中止窗口后的迟到回执：不再落事件（在途步骤交 I4 收敛）。
    const envelope = envelopeOfDispatch(result);
    const { eventResult, spillRef, spillSha256 } = spillOfStepResult(runtime, envelope);
    await this.appendAndSync(runtime, buildStepSettledEvent(stepIndex, envelope, eventResult, spillRef, spillSha256));
    // 信封回发 worker（agent() Promise resolve 面；漏发 = 脚本永久挂起在 await agent）。
    runtime.worker?.postStepResult(stepIndex, envelope, false);
  }

  /** 宿主端口派发（异常信封化为 dispatch_failed 失败结果，不 reject——单步失败不炸脚本契约）。 */
  private async dispatchViaPorts(
    runtime: RunRuntime,
    stepIndex: number,
    opts: AgentStepOpts,
    effectiveModel: string | undefined,
    effectiveThinking: string | undefined,
    startedAt: number,
  ): Promise<StepDispatchResult> {
    try {
      return await this.ports.dispatchStep({
        runId: runtime.runId,
        stepIndex,
        opts: {
          ...opts,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveThinking !== undefined ? { thinkingLevel: effectiveThinking } : {}),
        },
        signal: runtime.dispatchAbort.signal,
      });
    } catch (err) {
      return {
        ok: false as const,
        error: { code: "dispatch_failed", message: err instanceof Error ? err.message : String(err) },
        durationMs: Date.now() - startedAt,
      };
    }
  }

  private async handleScriptReturn(runtime: RunRuntime, value: unknown): Promise<void> {
    if (runtime.scriptFinished) return;
    // 中止窗口内脚本的 return 是 abort 广播的下游后果（aborted 信封驱动脚本提前收尾），
    // 终局收敛权归 abortRun/interruptRun 的 cancelled——这里抢先落盘会把用户取消伪造成
    // 脚本自然完成。
    if (runtime.aborting) return;
    runtime.scriptFinished = true;
    const tally = tallyOf(runtime.view);
    const outcome = computeRunOutcome(tally, value);
    await this.settleRun(runtime, outcome, { result: value });
  }

  private async handleScriptError(runtime: RunRuntime, message: { code: string; message: string }): Promise<void> {
    if (runtime.scriptFinished) return;
    // 同 handleScriptReturn：中止窗口内的脚本 throw（aborted 驱动）交 cancel 收敛，不算失败。
    if (runtime.aborting) return;
    runtime.scriptFinished = true;
    // UC-29：脚本抛异常 → run.settled(failed)；I4 原子收敛在途步骤（含断点残留）。
    await this.settleRun(runtime, "failed", { error: `${message.code}: ${message.message}` });
  }

  private async handleWorkerExit(runtime: RunRuntime, info: WorkerExitInfo): Promise<void> {
    // 无 return / error 消息的事实退出（SIGKILL / 线程崩溃）：收敛 failed；零重试零判死。
    // 线程级 error 载荷（未捕获异常 / eval 源码语法错误等，通常先于 exit 触发）随退出
    // 信息进终局 error——恢复动作可操作（脚本语法错误位置就在消息里）。
    if (runtime.scriptFinished) return;
    // 中止窗口内的 exit 是 terminate()/abort 广播的预期下游（abort 消息可能未及被
    // worker 处理即被终止），非「无结算的意外退出」——交 abortRun/interruptRun 的
    // run.settled(cancelled) 收敛，否则抢先落 failed 把用户取消伪造成崩溃。
    if (runtime.view.lifecycle !== "running" || runtime.aborting) return;
    runtime.scriptFinished = true;
    await this.settleRun(runtime, "failed", {
      error: info.error !== undefined
        ? `worker exited with an uncaught error before a script settlement: ${info.error} (Recovery: fix the script — a SyntaxError carries its source position in this message; the start-time static check covers the sandbox rule set, not full syntax validation of every worker-only code path)`
        : "worker exited without a script settlement",
    });
  }

  // ── 追加与视图同步（写侧与折叠同源）──────────────────────────────────────

  /**
	 * 活跃 run 的追加通道（单写者主链）：**校验先行**——转移合法性先在草稿克隆上
	 * 确认（previewEvent），非法事件在 writer.append 之前 fail-fast（journal 零写入
	 * 零 seq 消耗）；落盘后 applyEvent 同步内存视图（与磁盘同源）。
	 *
	 * 写失败处置：writer 已回退 seq（失败事件零落盘、无断档），本层标记存储不健康 +
	 * 留痕后原样上抛（首败即停、失败显式上报；恢复只走人工——ADR-0190）。
	 */
  private async appendAndSync(runtime: RunRuntime, event: PendingEvent): Promise<void> {
    previewEvent(runtime.view, event);
    let envelope: WorkflowRunEvent;
    try {
      envelope = await runtime.writer.append(event);
    } catch (err) {
      this.markUnhealthy();
      this.ports.log?.("error", `workflow journal write failed for ${runtime.runId}; the event was not appended and its seq was returned to the writer. Recovery: repair the storage tree (permissions/space/mount), then retry the operation (no automatic retry by design)`, err);
      throw err;
    }
    runtime.view = applyEvent(runtime.view, envelope);
    this.publishJournalEvent(runtime.rootSessionId, runtime.runId, runtime.journalPath, envelope, runtime.view);
  }

  /**
	 * journal 提交事件发布（E30 onJournalEvent 唯一发布点；调用方 = writer.append 成功且
	 * applyEvent 更新内存视图之后）：订阅器异常仅记日志，不反向改变执行。view 是折叠
	 * 产物快照（applyEvent 每次产新对象），订阅方持有旧引用不影响后续提交。
	 */
  private publishJournalEvent(rootSessionId: string, runId: string, journalPath: string, event: WorkflowRunEvent, view: WorkflowRun): void {
    const publish = this.ports.onJournalEvent;
    if (publish === undefined) return;
    try {
      publish({ rootSessionId, runId, journalPath, event, view });
    } catch (err) {
      this.ports.log?.("warn", `onJournalEvent subscriber failed for ${runId} seq ${event.seq}; execution unaffected`, err);
    }
  }

  /**
	 * 非活跃 run 的写门（文件头单写者约束的唯一落点）：进程内按 runId 排队 → 持跨进程
	 * 锁 → **锁内**严格读 + 从 events.length 分配 seq → 编辑 → flush → 解锁。
	 *
	 * 为什么必须是这一层：三个调用方（setModel / abortRun / interruptRun 的磁盘分支）
	 * 以前各自「先读、再 new JournalWriter(len+1)」——两个并发调用读到同一事件数就
	 * 落两行同 seq，journal 永久 stream_corrupted 而两次调用都返回成功。进程内排队
	 * 消除同进程竞争，跨进程锁消除多进程竞争，锁内重读消除「锁外事件数过时」。
	 */
  private async editJournal(
    rootSessionId: string,
    runId: string,
    edit: (ctx: JournalEditContext) => Promise<void>,
  ): Promise<WorkflowRun> {
    return this.serializeRun(runId, async () => {
      const path = this.journalPath(rootSessionId, runId);
      let release: (() => void) | undefined;
      try {
        release = acquireLockSync(path);
      } catch (err) {
        if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ELOCKED") {
          throw new Workflow2Error("lock_held", `journal for ${runId} is locked by another process (${path}.lock); retry after the holder finishes`);
        }
        throw err;
      }
      try {
        assertNotLegacyRunOnly(this.runsDir(rootSessionId), runId);
        const { events, view } = this.strictRead(path, runId);
        const writer = new JournalWriter(path, events.length + 1);
        let live = view;
        const append = async (event: PendingEvent): Promise<void> => {
          // 校验先行：转移非法在落盘前 fail-fast（零写入零 seq 消耗）。
          previewEvent(live, event);
          const envelope = await writer.append(event);
          live = applyEvent(live, envelope);
          this.publishJournalEvent(rootSessionId, runId, path, envelope, live);
        };
        await edit({ view, append });
        await writer.flush();
        return live;
      } finally {
        release();
      }
    });
  }

  /** 进程内单 run 串行队列（前一个失败不阻塞后一个；队列清空即出表）。 */
  private serializeRun<T>(runId: string, op: () => Promise<T>): Promise<T> {
    const prev = this.writeChains.get(runId) ?? Promise.resolve();
    const run = prev.then(op, op);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.writeChains.set(runId, tail);
    void tail.then(() => {
      if (this.writeChains.get(runId) === tail) this.writeChains.delete(runId);
    });
    return run;
  }

  private strictRead(path: string, runId: string): { events: WorkflowRunEvent[]; view: WorkflowRun } {
    let events: WorkflowRunEvent[];
    try {
      events = readJournalEvents(path);
    } catch (err) {
      if (err instanceof JournalCorruptedError) {
        throw new Workflow2Error("stream_corrupted", `journal for ${runId} is corrupted (${err.message}); the file was left untouched`);
      }
      throw err;
    }
    return { events, view: reduce(events) };
  }

  private assertArgsAgainstSchema(parameters: unknown, args: Record<string, unknown>): void {
    if (parameters === undefined || parameters === null) return;
    const cacheKey = canonicalJsonHash(parameters);
    let validate = argsValidatorCache.get(cacheKey);
    if (validate === undefined) {
      validate = argsAjv.compile(parameters);
      argsValidatorCache.set(cacheKey, validate);
    }
    if (!validate(args)) {
      const text = validate.errors?.map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`).join("; ") ?? "args failed schema validation";
      throw new Workflow2Error("invalid_args", `workflow args failed @pi-meta parameters schema: ${text}`);
    }
  }

  /** 终局通知（I9：每 runId 恰一条 wf-done:<runId>；首行脚本终局诚实披露）。
	 *
	 * `unavailableReason` = 补投时结果载荷不可还原（spill 文件缺失/损坏或被改写）：标签
	 * 不可判读就必须显式披露，不能退回裸 `finished: <outcome>`——那正是 #01a2686c 类误报。
	 *
	 * 脱敏归属：通知正文与 details 经 delivery-port 写入主会话 JSONL（跨会话持久、进
	 * 模型上下文），所以两处都是回显面——正文里的 `[script: …]` 标签订在脱敏前构造，
	 * 脱敏只替换凭据形态（标签本身无凭据形态，原样保留；判定见 storage/redact.ts）。 */
  private deliverSettlementOf(view: WorkflowRun, outcome: WorkflowSettlementOutcome, scriptResult?: unknown, unavailableReason?: string): boolean {
    const result = scriptResult !== undefined ? scriptResult : view.settlement?.result;
    const tag = extractScriptOutcomeTag(result);
    const firstLine = buildNotifyFirstLine(view.spec.workflowName, outcome, result);
    const notes: string[] = [];
    if (tag !== undefined) notes.push(NON_CLEAN_REMINDER);
    if (unavailableReason !== undefined) notes.push(RESULT_UNAVAILABLE_NOTE);
    const content = redactSecrets([firstLine, ...notes].join("\n"));
    if (unavailableReason !== undefined) {
      // 原因只进日志（不进通知正文）：「结果可不可信」进通知，具体修哪个文件给诊断面。
      this.ports.log?.("warn", "workflow settlement result payload could not be reloaded from its spill artifact", {
        runId: view.spec.runId,
        reason: unavailableReason,
      });
    }
    const settledCount = view.steps.size;
    return this.ports.deliverSettlement({
      runId: view.spec.runId,
      workflowName: view.spec.workflowName,
      outcome,
      content,
      details: {
        runId: view.spec.runId,
        name: view.spec.workflowName,
        status: "done",
        reason: outcomeToContractReason(outcome),
        traceLength: settledCount,
        notifyId: `wf-done:${view.spec.runId}`,
        outcome,
        ...(view.settlement?.error !== undefined ? { errorCode: redactSecrets(view.settlement.error.slice(0, ERROR_CODE_MAX_CHARS)) } : {}),
        // 结构化脱敏在前（按键名 + 字符串形态），截断在后：先截 2000 字会把一个
        // 长 token 切成「不再是 token 形态」的片段，脱敏随即失察。
        ...(result !== undefined ? { resultSummary: boundedSummary(redactForEcho(result)) } : {}),
        eventsJournalPath: this.journalPath(view.spec.rootSessionId, view.spec.runId),
      },
    });
  }
}

// ── 模块级 helper（引擎私有；与折叠/存储同源，无第二套口径）───────────────────

const spillThreshold = 131_072;

/** 步骤归属的阶段实例（同 phase 最近一次重入；无 phase 或未找到 → undefined）。 */
function phaseOccurrenceIndexOf(runtime: RunRuntime, phase: string | undefined): number | undefined {
  if (phase === undefined) return undefined;
  for (let i = runtime.view.phaseOccurrences.length - 1; i >= 0; i--) {
    if (runtime.view.phaseOccurrences[i]?.phase === phase) {
      return runtime.view.phaseOccurrences[i]?.occurrenceIndex;
    }
  }
  return undefined;
}

/**
 * step.started 事件构造（I10 callSiteId 绑定 + 生效模型快照）；新步骤与
 * member_in_flight 拒绝共用同一形态（两次落盘的事件字段完全一致）。
 */
function buildStepStartedEvent(
  runtime: RunRuntime,
  message: Extract<WorkerOutboundMessage, { type: "step-call" }>,
  opts: AgentStepOpts,
  phaseOccurrenceIndex: number | undefined,
  inputHash: string,
): PendingEvent {
  const callSiteId = runtime.binder.bind({ phase: message.phase, phaseOccurrenceIndex, stepName: opts.name });
  return {
    type: "step.started",
    stepIndex: message.stepIndex,
    attempt: 1,
    name: opts.name,
    ...(phaseOccurrenceIndex !== undefined ? { phaseOccurrenceIndex } : {}),
    ...(message.phase !== undefined ? { phase: message.phase } : {}),
    ...(callSiteId !== undefined ? { callSiteId } : {}),
    inputHash,
    reuse: opts.reuse === true,
    ...(effectiveModelOf(runtime) !== undefined ? { model: effectiveModelOf(runtime) } : {}),
    ...(effectiveThinkingOf(runtime) !== undefined ? { thinkingLevel: effectiveThinkingOf(runtime) } : {}),
  } as PendingEvent;
}

/**
 * 大结果溢出分流：事件流只留 spillRef + sha256（信封本体仍回 worker；回放从 spill
 * 文件重建，摘要以 journal 内值为权威判据）。
 */
function spillOfStepResult(runtime: RunRuntime, envelope: StepOutcomeEnvelope): {
	eventResult: StepOutcomeEnvelope | undefined;
	spillRef: string | undefined;
	spillSha256: string | undefined;
} {
  if (envelope.ok && inlineSizeOf(envelope.value) > spillThreshold) {
    const spill = runtime.spill.spillIfLarge(envelope.value);
    if (spill !== undefined) return { eventResult: undefined, spillRef: spill.spillRef, spillSha256: spill.sha256 };
  }
  return { eventResult: envelope, spillRef: undefined, spillSha256: undefined };
}

/** step.settled 事件构造（信封内联或 spillRef 指针 + 摘要；字段集与 reduce 折叠输入契约对齐）。 */
function buildStepSettledEvent(
  stepIndex: number,
  envelope: StepOutcomeEnvelope,
  eventResult: StepOutcomeEnvelope | undefined,
  spillRef: string | undefined,
  spillSha256: string | undefined,
): PendingEvent {
  return {
    type: "step.settled",
    stepIndex,
    attempt: 1,
    outcome: envelope.ok ? "done" : "failed",
    ...(eventResult !== undefined ? { result: eventResult } : {}),
    ...(spillRef !== undefined ? { spillRef } : {}),
    ...(spillSha256 !== undefined ? { spillSha256 } : {}),
    ...(envelope.memberRecordId !== undefined ? { memberRecordId: envelope.memberRecordId } : {}),
    ...(envelope.sessionFile !== undefined ? { sessionFile: envelope.sessionFile } : {}),
    ...(envelope.toolCallCount !== undefined ? { toolCallCount: envelope.toolCallCount } : {}),
    ...(envelope.usage !== undefined ? { usage: envelope.usage } : {}),
    durationMs: envelope.durationMs,
    ...(envelope.ok ? {} : { error: envelope.error.message }),
  } as PendingEvent;
}

/** "provider/model" 拆分（无斜杠或斜杠在首位 = 整串同作 provider 与 modelId）。 */
function splitProviderModel(model: string): { provider: string; modelId: string } {
  const slash = model.indexOf("/");
  return slash > 0
    ? { provider: model.slice(0, slash), modelId: model.slice(slash + 1) }
    : { provider: model, modelId: model };
}

/** spec.model（可缺席）的拆分形态：缺席 = 空 provider/modelId（模型未指定，派发面回落 undefined）。 */
function splitProviderModelOf(model: string | undefined): { provider: string; modelId: string } {
  return model !== undefined ? splitProviderModel(model) : { provider: "", modelId: "" };
}

/**
 * journal 归属宿主 pid（折叠视图 host 字段，形态 `pid-<pid>`；run.created / run.resumed
 * 写入，取最后一条）。无 host 记录 → undefined（无活性事实可依，调用方按收编默认放行）。
 */
function hostPidOf(view: WorkflowRun): number | undefined {
  const host = view.host;
  if (host === undefined) return undefined;
  const match = /^pid-(\d+)$/.exec(host);
  return match !== null && match[1] !== undefined ? Number(match[1]) : undefined;
}

/** 已落定步骤的回放信封（内联结果优先；spillRef 走文件还原；均缺 → 显式原因）。 */
function restoreSettledEnvelope(
  step: { result?: StepOutcomeEnvelope; spillRef?: string; spillSha256?: string; durationMs?: number; memberRecordId?: string; sessionFile?: string; toolCallCount?: number },
  artifactsDir: string,
): SpillEnvelopeRestore {
  if (step.result !== undefined) return { envelope: step.result };
  if (step.spillRef !== undefined) return restoreSpilledEnvelope(step.spillRef, step.spillSha256, step, artifactsDir);
  return { reason: "inline result missing (no result and no spillRef in the settled event)" };
}

/** 补投时结果载荷不可还原的显式披露（不伪造裸 outcome 首行；保持防偷懒语义）。 */
const RESULT_UNAVAILABLE_NOTE =
	"Note: the script result payload could not be reloaded from its spill artifact — the business outcome tag is unverifiable; read the journal before reporting this run as a success.";

/** journal 内全部 spillRef（步骤落定 + 终局结果；续跑 part 派生输入）。 */
function spillRefsOf(events: readonly WorkflowRunEvent[]): string[] {
  const refs: string[] = [];
  for (const event of events) {
    if (event.type !== "step.settled" && event.type !== "run.settled") continue;
    if (event.spillRef !== undefined) refs.push(event.spillRef);
  }
  return refs;
}

/**
 * 写侧日志硬帽进度（从权威 journal 推导）：硬帽是「单 run 200 条」，不是「每 epoch
 * 200 条」——resume 把计数归零会让同一文件每续跑一次再长 201 行。
 */
function logProgressOf(events: readonly WorkflowRunEvent[]): { count: number; truncated: boolean } {
  let count = 0;
  let truncated = false;
  for (const event of events) {
    if (event.type !== "run.logged") continue;
    if (event.truncated === true) {
      truncated = true;
      continue;
    }
    count += 1;
  }
  return { count, truncated };
}

/** 从 spill 文件还原终局结果（补投与首发同源；读失败 → unavailable + 原因）。 */
function restoreSpilledResult(spillRef: string | undefined, expectedSha256: string | undefined, artifactsDir: string): { result?: unknown; unavailable: boolean; reason?: string } {
  if (spillRef === undefined) return { unavailable: false };
  try {
    return { result: readSpillResult(spillRef, artifactsDir, expectedSha256).value, unavailable: false };
  } catch (err) {
    return { unavailable: true, reason: err instanceof Error ? err.message : String(err) };
  }
}

function boundedSummary(result: unknown): string {
  try {
    return JSON.stringify(result)?.slice(0, RESULT_SUMMARY_MAX_CHARS) ?? "";
  } catch {
    return String(result).slice(0, RESULT_SUMMARY_MAX_CHARS);
  }
}

/** 步骤落定统计（批量终局判定输入）。 */
function tallyOf(view: WorkflowRun): StepTally {
  let done = 0;
  let failed = 0;
  let cancelled = 0;
  for (const step of view.steps.values()) {
    if (step.status === "done") done += 1;
    else if (step.status === "failed") failed += 1;
    else if (step.status === "cancelled") cancelled += 1;
  }
  return { done, failed, cancelled };
}

/** 步骤生效模型/档位（run 覆盖优先，spec 缺省兜底；互斥分支与常规派发同源取值）。 */
function effectiveModelOf(runtime: RunRuntime): string | undefined {
  const override = runtime.view.modelOverride;
  // 空 provider 的历史覆盖（旧 bug 产物：thinkingLevel 单独热切曾写 {provider:"",
  // modelId:""}）不视作有效覆盖——否则折出 "/" 并在派发侧顶掉 spec.model；回落首帧
  // spec.model（该 run 的原始生效模型），新写入路径已落全量两半不再产生此形态。
  if (override !== undefined && override.provider !== "") return `${override.provider}/${override.modelId}`;
  return runtime.view.spec.model;
}

function effectiveThinkingOf(runtime: RunRuntime): string | undefined {
  return runtime.view.modelOverride?.thinkingLevel ?? runtime.view.spec.thinkingLevel;
}

/** 沙箱入参净化（prompt/name 必填字符串；其余字段按可选白名单收窄）。 */
function sanitizeStepOpts(raw: unknown): AgentStepOpts | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.prompt !== "string" || record.prompt.trim() === "") return undefined;
  if (typeof record.name !== "string" || record.name === "") return undefined;
  return {
    prompt: record.prompt,
    name: record.name,
    ...(typeof record.agent === "string" ? { agent: record.agent } : {}),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
    ...(typeof record.thinkingLevel === "string" ? { thinkingLevel: record.thinkingLevel } : {}),
    ...(typeof record.schema === "object" && record.schema !== null ? { schema: record.schema as Record<string, unknown> } : {}),
    reuse: record.reuse === true,
  };
}

/** run 摘要行（status 列表投影；elapsedMs 以 runId 时戳为起点、末事件时戳为终点）。 */
function summaryRowOf(view: WorkflowRun, journalPath: string): RunSummaryRow {
  const startedAt = Number(view.spec.runId.slice(RUN_ID_TIMESTAMP_START, RUN_ID_TIMESTAMP_END));
  const tag = view.settlement !== undefined ? extractScriptOutcomeTag(view.settlement.result) : undefined;
  return {
    runId: view.spec.runId,
    // run 名来自仓库内容（@pi-meta 的 name / workflow_run 的 slug），而摘要行按
    // 「一行一条 run」渲染给模型：不压平就能用换行伪造出整行记录（card-04-A4 实测）。
    // 压平收在 core 单实现（shared/text-safety.ts），两个消费面（工具 status 列表、
    // /workflows 命令列表）都从这里的 name 取值，改一处即全覆盖。
    name: collapseToSingleLine(view.spec.workflowName),
    lifecycle: view.lifecycle,
    ...(view.outcome !== undefined ? { outcome: view.outcome } : {}),
    ...(tag !== undefined ? { scriptOutcomeTag: redactSecrets(tag.label) } : {}),
    elapsedMs: Math.max(0, (view.lastEventTs || Date.now()) - (Number.isFinite(startedAt) && startedAt > 0 ? startedAt : view.lastEventTs)),
    usage: { input: view.usageTotal.input, output: view.usageTotal.output, totalTokens: view.usageTotal.totalTokens },
    journalPath,
  };
}

/** status 单 run 步骤明细行（api.md：stepIndex / status / name / model / duration / tokens / error）。 */
function stepRowsOf(view: WorkflowRun): StepDetailRow[] {
  return [...view.steps.values()].map((step) => ({
    stepIndex: step.stepIndex,
    status: step.status,
    name: step.name,
    ...(step.model !== undefined ? { model: step.model } : {}),
    ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
    ...(step.usage !== undefined ? { tokens: step.usage.input + step.usage.output } : {}),
    ...(step.error !== undefined ? { error: redactSecrets(step.error) } : {}),
  }));
}

/** spill 信封还原结果（失败必带原因：resume 的 replay_unavailable 回执要能指向哪个文件、哪类故障）。 */
type SpillEnvelopeRestore = { envelope: StepOutcomeEnvelope } | { reason: string };

/**
 * 从 spill 文件重建回放信封（保真回放）。
 *
 * 读依据走 `readSpillResult`（常规文件前置 + sha256 校验）：裸 readFileSync 在 FIFO 上
 * 永久阻塞（无写端），且会把被改写的内容当成历史结果回放给脚本（I6 只盖输入哈希，
 * 不盖结果依据）。任一故障 → 返回原因，调用方必须 fail-fast 拒续跑。
 */
function restoreSpilledEnvelope(
  spillRef: string,
  expectedSha256: string | undefined,
  step: { durationMs?: number; memberRecordId?: string; sessionFile?: string; toolCallCount?: number },
  artifactsDir: string,
): SpillEnvelopeRestore {
  try {
    const { value } = readSpillResult(spillRef, artifactsDir, expectedSha256);
    return {
      envelope: {
        ok: true,
        value,
        rawText: "",
        ...(step.memberRecordId !== undefined ? { memberRecordId: step.memberRecordId } : {}),
        ...(step.sessionFile !== undefined ? { sessionFile: step.sessionFile } : {}),
        ...(step.toolCallCount !== undefined ? { toolCallCount: step.toolCallCount } : {}),
        durationMs: step.durationMs ?? 0,
      },
    };
  } catch (err) {
    return { reason: `spill ${spillRef} — ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** fs 错误 code 收窄（in 收窄，禁 as 断言）。 */
function ioErrorCodeOf(err: unknown): string | undefined {
  return err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
}
