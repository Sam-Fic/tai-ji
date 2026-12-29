/**
 * workflow-next 生命周期挂点（B5 G5-1）。
 *
 * - session_start：目录探活 fail-visible（只读）——磁盘 running + owner alive=本进程
 *   （槽内有 live writer）→ 绑定恢复（重绑 mainSessionId 即接管，零写盘）；owner alive
 *   非本进程 → 提示由持有进程管理；dead → 提示可收编操作（首个变更 op 事务内收编）；
 *   unknown → 提示 fail-closed 拒绝。任何分支都不改盘（§6.2：崩溃残留查询只读）。
 * - session_shutdown：reload 分支只作废 pi 绑定 + 摘 publisher（活体接管语义，不中断）；
 *   非 reload 分支 service.dispose → dialogQueue.rejectAll → engine.interruptRunningRuns("shutdown")
 *   → detach publisher（中断事件发布完成后再拆通道）→ 解绑 mainSessionId（各步独立围栏）。
 * - 树导航（/tree / 撤回 / 编辑重发）不在此中断 run：session_before_tree 门（session-lifecycle.ts）
 *   对已存活 owner 的 running run 直接拦截放行前取消，owner 已死残留 run 不拦截也不发 session_tree 中断。
 * - session_start / agent_settled / 切回边沿 → engine.redeliverSettlement 幂等补投
 *   （notifyId 幂等键判重：已送达吞掉、未送达补投——delivery-port 对账先例同型）。
 * - session_start 从装配结果 SessionLifecycleResult.lastEngine 播种 engine-awareness
 *   基线（lastEngineBaseline），非 reload session_shutdown 清理该 session 基线。
 *
 * 无时间判死 / 无自动恢复（ADR-0190）：收编只由用户显式操作在事务内触发，探活失败
 * 显式上报（人看通知），首败即停。
 */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { getSubagentService } from "@zhushanwen/subagent-core";
import {
  isOwnerAlive,
  isWorkflowRunId,
  readRunLogEvents,
  replayRun,
  workflowRunsDir,
  type WorkflowRun,
} from "@zhushanwen/subagent-core/workflow";
import { subscribeResumeReconcile } from "@zhushanwen/pi-notify/delivery-port";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";

import { getOrCreateDialogQueue, setupSessionLifecycle, type SessionLifecycleResult } from "../session-lifecycle.ts";
import { processSlot, setWorkflowNextHostHooks, unbindMainSessionId, type WorkflowNextHostHooks } from "./assembly-slot.ts";
import { attachWorkflowNextEventPublisher, detachWorkflowNextEventPublisher } from "./event-publisher.ts";
import { deleteLastEngineBaseline, setLastEngineBaseline } from "./engine-baseline-state.ts";

const logger = getLogger("workflow-next-lifecycle");

/** 通知对账的进程内已投递窗（本进程去重；跨进程幂等由 delivery-port notifyId 承接）。
 * 登记：docs/architecture/data-source-registry.md #138（权威源 / 写点 / 清理语义以该条目为准）。 */
const notifiedRunIds = new Set<string>(); // @data-owner #138

/** 生命周期装配 seam：生产缺省 = session-lifecycle 全量装配；测试注入 no-op 驱动探活/清理链。 */
export interface WorkflowNextLifecycleDeps { // oe-exempt:20261221:framework:生命周期装配依赖注入契约（测试 seam 先立，单实现常态）
  /** session 服务装配（缺省 = setupSessionLifecycle；测试注入 fake 才能不起跑维护轮）。 */
  assembleSession?: (
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    reason: string | undefined,
  ) => Promise<SessionLifecycleResult | void>;
  /** 宿主钩子（G5-2 托盘接线经此传入；reload 后由新世代覆盖——槽世代语义）。 */
  hooks?: WorkflowNextHostHooks;
}

/** 注册全部生命周期挂点（factory 期调用一次；G5-2 开关分支接入）。 */
export function setupWorkflowNextLifecycle(pi: ExtensionAPI, deps: WorkflowNextLifecycleDeps = {}): void {
  if (deps.hooks !== undefined) {
    setWorkflowNextHostHooks(deps.hooks);
  }
  const assembleSession =
    deps.assembleSession ??
    (async (activePi: ExtensionAPI, ctx: ExtensionContext, reason: string | undefined): Promise<SessionLifecycleResult | void> => {
      return await setupSessionLifecycle(activePi, ctx, {}, { reason });
    });

  pi.on("session_start", async (event, ctx) => {
    let assembledOk = true;
    let assembledResult: SessionLifecycleResult | void = undefined;
    try {
      assembledResult = await assembleSession(pi, ctx, event.reason);
    } catch (err) {
      assembledOk = false;
      logger.warn("[workflow-next] session service assembly failed — dispatch will fail closed until next session_start", {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    bindMainSessionIdOf(ctx);
    // 首帧托盘推送挂绑定之后（托盘 attach handler 先注册先执行但不自推；绑定前读投影
    // 无会话归属事实）。
    processSlot().hooks?.scheduleTrayPush();
    if (assembledResult && assembledResult.lastEngine !== undefined) {
      setLastEngineBaseline(assembledResult.sessionId, assembledResult.lastEngine);
    }
    attachWorkflowNextEventPublisher(ctx);
    if (assembledOk && event.reason !== "reload") {
      // 探活只读（reload 活体接管跳过——在途 run 由槽内 actor 持有，探活无新事实）。
      probeRunsAtSessionStart(ctx);
    }
    // 终局通知对账（含 reload）：进程死亡窗口丢失的 wf-done 通知按 notifyId 幂等补投。
    await reconcileNotifies();
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason === "reload") {
      // reload 保活：跳过破坏性清理（引擎与在途 run 交给 reload 后 session_start 接管），
      // 只作废 SubagentService 的 pi 绑定（initSession 在新 session_start 重注入）并摘旧 ctx。
      detachWorkflowNextEventPublisher();
      try {
        getSubagentService()?.invalidatePiBinding("session replacement (reload)");
      } catch (err) {
        logger.error("[workflow-next] session_shutdown(reload) invalidatePiBinding failed", { reason: toErrorMessage(err) });
      }
      return;
    }
    // 非 reload：会话真离开。各步独立围栏（失败留痕不跳过后续清理）。
    // publisher 保持挂载直到 interruptRunningRuns 完成，确保 run.interrupted 事件先发出再拆通道。
    const sessionId = sessionIdOf(ctx);
    try {
      getSubagentService()?.dispose();
    } catch (err) {
      logger.error(`[workflow-next] session_shutdown SubagentService.dispose failed (sessionId=${sessionId ?? "unknown"})`, {
        reason: toErrorMessage(err),
      });
    }
    try {
      getOrCreateDialogQueue().rejectAll();
    } catch (err) {
      logger.error("[workflow-next] session_shutdown dialogQueue.rejectAll failed", { reason: toErrorMessage(err) });
    }
    try {
      const assembly = processSlot().assembly;
      if (assembly !== undefined && assembly.mainSessionId !== undefined) {
        await assembly.engine.interruptRunningRuns(assembly.mainSessionId, "shutdown");
      }
    } catch (err) {
      logger.warn("[workflow-next] shutdown interrupt failed", { reason: toErrorMessage(err) });
    } finally {
      detachWorkflowNextEventPublisher();
      unbindMainSessionId();
      if (sessionId !== undefined) deleteLastEngineBaseline(sessionId);
    }
  });

  pi.on("agent_settled", async () => {
    await reconcileNotifies();
    processSlot().hooks?.scheduleTrayPush();
  });

  // 切回边沿对账（切走会话再切回不重发 session_start，切走期间结算的 run 的通知债权由本边沿承接）。
  subscribeResumeReconcile("subagent-workflow-next", () => {
    void reconcileNotifies();
  });
  // subagent-core 执行域的切回补强（入口③）：SubagentService 自挂 session_start /
  // agent_settled 两入口，切回边沿原由 base-tools 直连转发（A4 违规）——改由本域
  // 扩展订阅共享通道后转发进程单例（域自订阅，base-tools 只发事件不触他域）。
  subscribeResumeReconcile("subagent-core", () => {
    getSubagentService()?.runNotifyReconcileMaintenance("resume");
  });
}

/** session_start 绑定 mainSessionId（写侧目录归属锚；ctx 取 id 失败不反噬启动）。 */
function bindMainSessionIdOf(ctx: ExtensionContext): void {
  const assembly = processSlot().assembly;
  if (assembly === undefined) return;
  try {
    assembly.mainSessionId = ctx.sessionManager.getSessionId();
  } catch (err) {
    logger.warn("[workflow-next] session id unavailable at session_start — binding deferred", {
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}

/** session_id 读取（session_shutdown 分支/日志共用；ctx 缺席或取 id 失败不反噬清理）。 */
function sessionIdOf(ctx: ExtensionContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager.getSessionId();
  } catch (err) {
    logger.warn("[workflow-next] session id unavailable during session_shutdown", { reason: toErrorMessage(err) });
    return undefined;
  }
}

// ── runs 目录探活（只读 fail-visible） ────────────────────────────────────────

type RunsDirProbe =
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string }
  | { kind: "ready"; runIds: string[] };

/**
 * runs 目录可用性探测（三分判定）：statSync 而非 existsSync 立案（EACCES
 * 下 existsSync 也返回 false，会把「不可读」伪装成「不存在」）；readdir 先探可读性。
 * 列表过滤 = isWorkflowRunId（B5 冻结裁决④：wf2- 旧格式共存期合法，不入新投影）。
 */
function probeRunsDirectory(runsDir: string): RunsDirProbe {
  try {
    statSync(runsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", reason: toErrorMessage(err) };
  }
  try {
    readdirSync(runsDir);
  } catch (err) {
    return { kind: "unreadable", reason: toErrorMessage(err) };
  }
  return { kind: "ready", runIds: listNextRunIds(runsDir) };
}

/** 新格式 runId 列表（`<runId>.jsonl` 且 isWorkflowRunId 命中；旧格式与杂项文件不入列）。 */
export function listNextRunIds(runsDir: string): string[] {
  const runIds: string[] = [];
  for (const entry of readdirSync(runsDir)) {
    if (!entry.endsWith(".jsonl")) continue;
    const runId = entry.slice(0, -".jsonl".length);
    if (isWorkflowRunId(runId)) runIds.push(runId);
  }
  return runIds;
}

/**
 * session_start 探活（只读；fail-visible = 显式通知 + 日志，零写盘零收编）。
 * 单 run 折叠失败跳过记错，不阻断启动（降级行为）。
 */
function probeRunsAtSessionStart(ctx: ExtensionContext): void {
  const assembly = processSlot().assembly;
  if (assembly === undefined) return;
  const mainSessionId = assembly.mainSessionId;
  if (mainSessionId === undefined) return;
  let runsDir: string;
  try {
    runsDir = workflowRunsDir(mainSessionId);
  } catch (err) {
    logger.warn("[workflow-next] runs dir unresolvable at session_start", {
      reason: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const probe = probeRunsDirectory(runsDir);
  if (probe.kind === "unreadable") {
    logger.error("[workflow-next] runs dir unreadable at session_start (start/resume will fail until the storage tree is repaired)", {
      runsDir,
      reason: probe.reason,
    });
    ctx.ui.notify(
      `Workflow storage is unreadable: ${runsDir} (${probe.reason}). Starting or resuming workflows will fail until the session storage tree is repaired.`,
      "error",
    );
    return;
  }
  if (probe.kind === "missing") return;
  for (const runId of probe.runIds) {
    try {
      const run = foldRunLog(join(runsDir, `${runId}.jsonl`));
      if (run === undefined || run.status !== "running") continue;
      reportRunningRun(ctx, assembly.engine, mainSessionId, run);
    } catch (err) {
      logger.warn("[workflow-next] session_start probe skipped unreadable run log", {
        runId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 单个磁盘 running run 的归属判定与提示（只读三分，不改盘）。 */
function reportRunningRun(
  ctx: ExtensionContext,
  engine: { hasLiveWriter(mainSessionId: string, runId: string): boolean },
  mainSessionId: string,
  run: WorkflowRun,
): void {
  if (run.owner === undefined) {
    // 不变量 I3（running 必有 owner）破形：按 unknown fail-closed 提示，不做任何推断。
    notifyOrLog(
      ctx,
      `Workflow run ${run.runId} is running but has no owner record (unexpected state); operations are rejected until an operation can re-establish ownership (fail-closed).`,
      "warning",
      { runId: run.runId, ownerLiveness: "unknown" },
    );
    return;
  }
  const liveness = isOwnerAlive(run.owner);
  if (liveness === "alive") {
    const inThisProcess = run.owner.pid === process.pid && engine.hasLiveWriter(mainSessionId, run.runId);
    if (inThisProcess) {
      // 绑定恢复：槽内 live writer 在位，session_start 重绑即接管，零写盘。
      logger.debug("[workflow-next] running run adopted by session rebind (in-process live writer intact)", {
        runId: run.runId,
      });
      return;
    }
    notifyOrLog(
      ctx,
      `Workflow run ${run.runId} is running in another live process (pid ${run.owner.pid}); manage it from that process — resume here is rejected until it settles.`,
      "info",
      { runId: run.runId, ownerPid: run.owner.pid },
    );
    return;
  }
  if (liveness === "dead") {
    notifyOrLog(
      ctx,
      `Workflow run ${run.runId} is orphaned (owner process exited). Resume, stop, or discard will adopt it (a run.interrupted event is written by the first operation).`,
      "warning",
      { runId: run.runId, ownerLiveness: "dead" },
    );
    return;
  }
  notifyOrLog(
    ctx,
    `Workflow run ${run.runId} owner liveness is unknown (fail-closed); operations are rejected until liveness can be determined.`,
    "warning",
    { runId: run.runId, ownerLiveness: "unknown" },
  );
}

/** 通知降级到日志（ctx.ui 缺席 / notify 抛错只留痕——探活不反噬会话启动）。 */
function notifyOrLog(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error", data: object): void {
  try {
    ctx.ui.notify(message, level);
  } catch (err) {
    logger.warn(`[workflow-next] notify failed (${level}): ${message}`, {
      ...data,
      reason: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  logger.debug(`[workflow-next] probe notice (${level})`, { ...data, message });
}

// ── 终局通知对账 ────────────────────────────────────────────────────────────

/** 轻量通知对账：磁盘终局 run 的 wf-done 通知按 notifyId 幂等补投。 */
async function reconcileNotifies(): Promise<void> {
  try {
    const assembly = processSlot().assembly;
    if (assembly === undefined || assembly.mainSessionId === undefined) return;
    let runsDir: string;
    try {
      runsDir = workflowRunsDir(assembly.mainSessionId);
    } catch {
      return;
    }
    let runIds: string[];
    try {
      runIds = listNextRunIds(runsDir);
    } catch {
      return; // 目录未落盘 / 不可读 = 无候选（终局通知随存储恢复由后续边沿补投）。
    }
    for (const runId of runIds) {
      if (notifiedRunIds.has(runId)) continue;
      const run = foldRunLog(join(runsDir, `${runId}.jsonl`));
      if (run === undefined || !isTerminalStatus(run.status)) continue;
      // 受理成功才入进程内去重窗：投递失败（端口缺席 / rejected）保持候选，下一对账
      // 边沿幂等重查（幂等键 = wf-done:<runId>；已送达由 delivery-port 判重吞掉）。
      if (await assembly.engine.redeliverSettlement(assembly.mainSessionId, runId)) {
        notifiedRunIds.add(runId);
      }
    }
  } catch (err) {
    // 对账异常只记日志不抛错影响主回合（降级行为）。
    logger.warn("[workflow-next] notify reconcile failed", { reason: err instanceof Error ? err.message : String(err) });
  }
}

function isTerminalStatus(status: WorkflowRun["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/** 运行日志折叠（读侧共用引擎严格读；损坏静默跳过——探活/对账的降级口径）。 */
function foldRunLog(runLogPath: string): WorkflowRun | undefined {
  try {
    return replayRun(readRunLogEvents(runLogPath));
  } catch {
    return undefined;
  }
}

