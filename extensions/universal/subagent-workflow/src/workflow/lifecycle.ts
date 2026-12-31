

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

const logger = getLogger("workflow-next-lifecycle");


const notifiedRunIds = new Set<string>(); // @data-owner #138


export interface WorkflowNextLifecycleDeps { // oe-exempt:20261221:framework:生命周期装配依赖注入契约（测试 seam 先立，单实现常态）
  
  assembleSession?: (
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    reason: string | undefined,
  ) => Promise<SessionLifecycleResult | void>;
  
  hooks?: WorkflowNextHostHooks;
}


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
    try {
      await assembleSession(pi, ctx, event.reason);
    } catch (err) {
      assembledOk = false;
      logger.warn("[workflow-next] session service assembly failed — dispatch will fail closed until next session_start", {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    bindMainSessionIdOf(ctx);
    processSlot().hooks?.scheduleTrayPush();
    attachWorkflowNextEventPublisher(ctx);
    if (assembledOk && event.reason !== "reload") {
      
      probeRunsAtSessionStart(ctx);
    }
    
    await reconcileNotifies();
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason === "reload") {
      
      
      detachWorkflowNextEventPublisher();
      try {
        getSubagentService()?.invalidatePiBinding("session replacement (reload)");
      } catch (err) {
        logger.error("[workflow-next] session_shutdown(reload) invalidatePiBinding failed", { reason: toErrorMessage(err) });
      }
      return;
    }
    
    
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
    }
  });

  pi.on("agent_settled", async () => {
    await reconcileNotifies();
    processSlot().hooks?.scheduleTrayPush();
  });

  
  subscribeResumeReconcile("subagent-workflow-next", () => {
    void reconcileNotifies();
  });
  
  
  
  subscribeResumeReconcile("subagent-core", () => {
    getSubagentService()?.runNotifyReconcileMaintenance("resume");
  });
}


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


function sessionIdOf(ctx: ExtensionContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager.getSessionId();
  } catch (err) {
    logger.warn("[workflow-next] session id unavailable during session_shutdown", { reason: toErrorMessage(err) });
    return undefined;
  }
}



type RunsDirProbe =
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string }
  | { kind: "ready"; runIds: string[] };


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


export function listNextRunIds(runsDir: string): string[] {
  const runIds: string[] = [];
  for (const entry of readdirSync(runsDir)) {
    if (!entry.endsWith(".jsonl")) continue;
    const runId = entry.slice(0, -".jsonl".length);
    if (isWorkflowRunId(runId)) runIds.push(runId);
  }
  return runIds;
}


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


function reportRunningRun(
  ctx: ExtensionContext,
  engine: { hasLiveWriter(mainSessionId: string, runId: string): boolean },
  mainSessionId: string,
  run: WorkflowRun,
): void {
  if (run.owner === undefined) {
    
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
      return; 
    }
    for (const runId of runIds) {
      if (notifiedRunIds.has(runId)) continue;
      const run = foldRunLog(join(runsDir, `${runId}.jsonl`));
      if (run === undefined || !isTerminalStatus(run.status)) continue;
      
      
      if (await assembly.engine.redeliverSettlement(assembly.mainSessionId, runId)) {
        notifiedRunIds.add(runId);
      }
    }
  } catch (err) {
    
    logger.warn("[workflow-next] notify reconcile failed", { reason: err instanceof Error ? err.message : String(err) });
  }
}

function isTerminalStatus(status: WorkflowRun["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}


function foldRunLog(runLogPath: string): WorkflowRun | undefined {
  try {
    return replayRun(readRunLogEvents(runLogPath));
  } catch {
    return undefined;
  }
}

