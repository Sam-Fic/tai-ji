

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { setCanvasReviewerDispatcher } from "@zhushanwen/extension-protocol";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { oncePerProcess, toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";

import { getOrCreateChannelRegistry } from "@zhushanwen/subagent-core";
import { DialogGlobalQueue } from "@zhushanwen/subagent-core";
import { createUiRequestHandlerForMode } from "@zhushanwen/subagent-core";
import {
  getModelConfigService,
  ModelConfigService,
  setModelConfigService,
} from "@zhushanwen/subagent-core";
import { IDENTITY_CUSTOM_TYPE, type SubagentIdentityData } from "@zhushanwen/subagent-core";
import { startEngineArtifactGcTimer } from "@zhushanwen/subagent-core";

import { runRetentionMaintenanceSweep } from "@zhushanwen/subagent-core";
import { getSubagentRecordsDir } from "@zhushanwen/subagent-core";

import { deriveWorkflowName, isOwnerAlive, isWorkflowRunId, readRunLogEvents, replayRun, workflowRunsDir } from "@zhushanwen/subagent-core/workflow";
import { ENV_MAIN_SESSION_ID } from "@zhushanwen/subagent-core";
import {
  getSubagentService,
  setSubagentService,
  SubagentService,
} from "@zhushanwen/subagent-core";
import { SubprocessAgentRunner } from "@zhushanwen/subagent-core";
import { WorktreeManager } from "@zhushanwen/subagent-core";

import { countUnsettledDeliveriesFor } from "./delivery-records-count.ts";

import { createChatDeliveryStoreFor } from "./chat-delivery-store.ts";
import { GLOBAL_SLOT_KEYS } from "@zhushanwen/subagent-core";


const logger = getLogger("subagents");


let cachedMainSessionFile: string | undefined;

function getCachedMainSessionFile(): string | undefined {
  return cachedMainSessionFile;
}


function listSessionSlugDirs(agentDir: string): string[] {
  const sessionsRoot = path.join(agentDir, "sessions");
  return fs
    .readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .map((ent) => path.join(sessionsRoot, ent.name));
}

function resolveMainSessionFileById(sessionId: string): string | undefined {
  let slugDirs: string[];
  try {
    slugDirs = listSessionSlugDirs(getAgentDir());
  } catch {
    return undefined;
  }
  const suffix = `_${sessionId}.jsonl`;
  for (const dir of slugDirs) {
    try {
      const match = fs.readdirSync(dir).find((f) => f.endsWith(suffix));
      if (match !== undefined) return path.join(dir, match);
    } catch {
      continue; 
    }
  }
  return undefined;
}


export function resolveMainSessionId(ctx: ExtensionContext): string {
  const envRoot = process.env[ENV_MAIN_SESSION_ID];
  return envRoot !== undefined && envRoot !== "" ? envRoot : ctx.sessionManager.getSessionId();
}



const DIALOG_QUEUE_KEY = Symbol.for(GLOBAL_SLOT_KEYS.dialogQueue);


export function getOrCreateDialogQueue(): DialogGlobalQueue {
  let queue = Reflect.get(globalThis, DIALOG_QUEUE_KEY) as DialogGlobalQueue | undefined;
  if (!queue) {
    queue = new DialogGlobalQueue();
    Reflect.set(globalThis, DIALOG_QUEUE_KEY, queue);
  }
  return queue;
}


export interface ServicesBundle {
  service: SubagentService;
  modelService: ModelConfigService;
  reused: boolean;
}


export interface SessionLifecycleDeps {
  
  createServices?: (pi: ExtensionAPI, ctx: ExtensionContext) => ServicesBundle;
  
  worktreeManager?: Pick<WorktreeManager, "scan">;
}


export interface SessionStartOptions {
  
  reason?: string;
}


export interface SessionLifecycleResult {
  sessionId: string;
  
  runner: SubprocessAgentRunner;
  
  ctx: ExtensionContext;
}


function createOrReuseServices(pi: ExtensionAPI, ctx: ExtensionContext): ServicesBundle {
  const agentDir = getAgentDir();
  const cwd = ctx.cwd;
  const existingService = getSubagentService();
  const existingModelService = getModelConfigService();
  const modelService = existingModelService ?? new ModelConfigService({ agentDir, cwd });
  
  
  
  
  
  
  
  const service = existingService ?? new SubagentService({ cwd, modelService, getMainSessionFile: getCachedMainSessionFile, countUnsettledDeliveries: countUnsettledDeliveriesFor, createChatDeliveryStore: createChatDeliveryStoreFor });

  modelService.initModel({
    modelRegistry: ctx.modelRegistry,
    sessionId: ctx.sessionManager.getSessionId(),
    ctxModel: ctx.model ?? undefined,
    
    ctxThinking: ctx.thinkingLevel,
  });

  
  
  
  const channelRegistry = getOrCreateChannelRegistry();
  const dialogQueue = getOrCreateDialogQueue();
  const uiRequestHandler = createUiRequestHandlerForMode(ctx, channelRegistry, dialogQueue);

  
  
  
  
  
  cachedMainSessionFile =
    resolveMainSessionFileById(ctx.sessionManager.getSessionId()) ??
    ctx.sessionManager.getSessionFile() ??
    undefined;

  service.initSession({
    pi,
    sessionId: ctx.sessionManager.getSessionId(),
    mainSessionFile: cachedMainSessionFile,
    
    
    
    
    
    streamSink: ctx.mode === "rpc"
      ? { setWidget: (key, lines) => ctx.ui.setWidget(key, lines) }
      : undefined,
    
    
    
    
    
    uiRequestHandler: uiRequestHandler ?? null,
    mode: ctx.mode,
    
    
    dialogQueue,
    
    
    isIdle: () => ctx.isIdle(),
  });

  const reused = existingService !== null;
  if (!existingService) {
    setModelConfigService(modelService);
    setSubagentService(service);
    
    
    setCanvasReviewerDispatcher(service);
  }

  
  
  
  
  
  try {
    service.replayQueuedChatDeliveries();
  } catch (e) {
    logger.warn(`[subagents] chat delivery replay failed at session_start: ${e instanceof Error ? e.message : String(e)}`);
  }

  return { service, modelService, reused };
}


function appendSubagentIdentityEntry(pi: ExtensionAPI): void {
  const selfSubagentId = process.env.PI_SUBAGENT_SELF_SUBAGENT_ID;
  if (!selfSubagentId) return;
  try {
    
    
    const identity: SubagentIdentityData = {
      id: selfSubagentId,
      agent: process.env.PI_SUBAGENT_AGENT ?? "",
      task: process.env.PI_SUBAGENT_TASK ?? "",
      slug: process.env.PI_SUBAGENT_SLUG,
      startedAt: Number(process.env.PI_SUBAGENT_STARTED_AT ?? Date.now()),
      mainSessionId: process.env.PI_SUBAGENT_MAIN_SESSION_ID,
      parentSubagentId: process.env.PI_SUBAGENT_PARENT_SUBAGENT_ID,
      depth:
        process.env.PI_SUBAGENT_DEPTH !== undefined
          ? Number(process.env.PI_SUBAGENT_DEPTH)
          : undefined,
      forkDepth:
        process.env.PI_SUBAGENT_FORK_DEPTH !== undefined
          ? Number(process.env.PI_SUBAGENT_FORK_DEPTH)
          : undefined,
      
      
      worktree: process.env.PI_SUBAGENT_WORKTREE === "true",
    };
    pi.appendEntry(IDENTITY_CUSTOM_TYPE, identity);
  } catch (err) {
    logger.warn("[subagents] identity appendEntry failed in session_start", {
      reason: toErrorMessage(err),
    });
  }
}


export function isDispatchedChildProcess(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.PI_SUBAGENT_SELF_SUBAGENT_ID);
}


export function setupChildProcessLifecycle(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    appendSubagentIdentityEntry(pi);
  });
}


async function runProcessLevelMaintenance(
  agentDir: string,
  ctx: ExtensionContext,
  service: SubagentService,
  deps: SessionLifecycleDeps,
): Promise<void> {
  try {
    
    
    
    
    
    
    oncePerProcess("subagent-workflow:engine-artifact-gc", () =>
      startEngineArtifactGcTimer());
  } catch (err) {
    logger.warn("[subagents] engine event log gc failed", {
      reason: toErrorMessage(err),
    });
  }

  
  
  
  
  
  try {
    const swept = await oncePerProcess("subagent-workflow:sweep-manifest-tmp-files", () =>
      service.recoverManifestTmpFiles());
    if (swept.deleted > 0) {
      logger.warn(`[subagents] manifest tmp sweep: ${swept.deleted} stale tmp file(s) removed (manifest is rebuildable cache)`);
    }
  } catch (err) {
    logger.warn("[subagents] manifest tmp sweep failed", {
      reason: toErrorMessage(err),
    });
  }

  
  
  
  
  
  try {
    oncePerProcess("subagent-workflow:rebuild-record-indexes", () =>
      service.rebuildIndexes());
  } catch (err) {
    logger.warn("[subagents] record index rebuild failed", {
      reason: toErrorMessage(err),
    });
  }

  try {
    
    
    
    await oncePerProcess("subagent-workflow:worktree-scan", async () => {
      const wtm = deps.worktreeManager ?? new WorktreeManager(agentDir);
      await wtm.scan();
    });
  } catch (err) {
    logger.warn("[subagents] worktree reaper scan failed", {
      reason: toErrorMessage(err),
    });
  }

  
  
  
  
  
  
  
  try {
    await oncePerProcess("subagent-workflow:retention-maintenance-round", async () => {
      const mainSessionId = resolveMainSessionId(ctx);
      await runRetentionMaintenanceSweep(
        {
          recordsDir: getSubagentRecordsDir(mainSessionId),
        },
        {},
        {
          warn: (msg: string) => logger.warn(`[subagent-workflow] ${msg}`),
          debug: (msg: string) => logger.debug(`[subagent-workflow] ${msg}`),
          toMsg: (err: unknown) => toErrorMessage(err),
        },
      );
    });
  } catch (err) {
    logger.warn("[subagents] retention maintenance round failed", {
      reason: toErrorMessage(err),
    });
  }
}


let treeGateRegistered = false;


type TreeGateCtx = {
  sessionManager: { getSessionId(): string };
  ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
};

type BlockingWorkflowRun = { runId: string; workflowName: string };


async function collectBlockingWorkflowRuns(mainSessionId: string): Promise<BlockingWorkflowRun[]> {
  let runsDir: string;
  try {
    runsDir = workflowRunsDir(mainSessionId);
  } catch {
    return [];
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(runsDir);
  } catch {
    return [];
  }
  const running: BlockingWorkflowRun[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    const runId = entry.slice(0, -".jsonl".length);
    if (!isWorkflowRunId(runId)) continue;
    try {
      const run = replayRun(readRunLogEvents(path.join(runsDir, entry)));
      if (run.status !== "running") continue;
      const ownerAlive = run.owner === undefined ? "unknown" : isOwnerAlive(run.owner);
      if (ownerAlive === "dead") continue;
      running.push({ runId: run.runId, workflowName: deriveWorkflowName(run.spec.scriptSource, run.runId) });
    } catch (err) {
      logger.warn("[subagent-workflow] tree gate skipped unreadable workflow run log", {
        detail: { runId, reason: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  return running;
}


function registerTreeNavigationGate(pi: ExtensionAPI): void {
  if (treeGateRegistered) return;
  treeGateRegistered = true;
  pi.on("session_before_tree", async (_event: unknown, ctx: TreeGateCtx) => {
    const sid = ctx.sessionManager.getSessionId();
    const running = await collectBlockingWorkflowRuns(sid);
    if (running.length === 0) return undefined;
    logger.warn(`[subagent-workflow] tree navigation blocked (workflow-running): ${running.length} running run(s); finish or stop them before rewinding`, {
      detail: { sessionId: sid, runningRuns: running.map((item) => item.runId) },
    });
    const runList = running.map((item) => `${item.workflowName} (${item.runId})`).join(", ");
    try {
      ctx.ui?.notify?.(
        `Cannot rewind or edit while workflow runs are still running: ${runList}. Wait for them to complete or stop them first, then retry.`,
        "warning",
      );
    } catch (err) {
      logger.warn("[subagent-workflow] tree gate notify failed", { detail: { reason: toErrorMessage(err) } });
    }
    return { cancel: true };
  });
}

export async function setupSessionLifecycle(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  deps: SessionLifecycleDeps,
  _options?: SessionStartOptions,
): Promise<SessionLifecycleResult> {
  const agentDir = getAgentDir();
  const sessionId = ctx.sessionManager.getSessionId();

  
  
  registerTreeNavigationGate(pi);

  
  
  
  
  appendSubagentIdentityEntry(pi);

  
  
  
  const { service } = deps.createServices
    ? deps.createServices(pi, ctx)
    : createOrReuseServices(pi, ctx);

  
  
  
  await runProcessLevelMaintenance(agentDir, ctx, service, deps);

  
  const runner = new SubprocessAgentRunner({
    subagentService: service,
  });

  return {
    sessionId,
    runner,
    ctx,
  };
}
