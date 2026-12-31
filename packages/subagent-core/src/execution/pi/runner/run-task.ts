// AgentCallOpts + 运行上下文 → SpawnRunParams/SpawnRunCallbacks 映射与结果回转
// （服务层与 runner 之间的派发契约）。

import type { AgentCallOpts } from "../../../shared/agent-call-types.ts";
import type { ModelInfo } from "../../assembly/model-resolver.ts";
import type { AgentStreamSink } from "../../../shared/agent-stream.ts";
import { getSubagentSessionDir } from "../../assembly/path-encoding.ts";
import { getHostServices } from "../../../core/host-services.ts";
import type { ResumeAnchor } from "../types.ts";
import type {
  AgentOutcome,
  AgentEvent,
  AgentOutcomeUsage,
} from "../types.ts";
import type { UiRequest, UiResponse } from "../../ui/ui-types.ts";
import type { ChildBridgeBootstrapCallbacks } from "./host-bridge-bootstrap.ts";
import type {
  SpawnRunParams,
  SpawnRunCallbacks,
  SpawnRunResult,
} from "./spawn-runner.ts";
import type { ExecuteOptions } from "../../assembly/types.ts";

const PI_ROOT_SESSION_ID_ENV = "PI_SUBAGENT_MAIN_SESSION_ID";


export function executeOptionsToRunTask(opts: ExecuteOptions): AgentCallOpts {
  return {
    prompt: opts.task,
    ...(opts.slug !== undefined ? { description: opts.slug } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.thinkingLevel !== undefined ? { thinkingLevel: opts.thinkingLevel } : {}),
    ...(opts.skillPath !== undefined ? { skillPath: opts.skillPath } : {}),
    ...(opts.appendSystemPrompt !== undefined ? { appendSystemPrompt: opts.appendSystemPrompt } : {}),
    ...(opts.schema !== undefined ? { schema: opts.schema } : {}),
    ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
    ...(opts.graceTurns !== undefined ? { graceTurns: opts.graceTurns } : {}),
    ...(opts.forkFromSessionFile !== undefined ? { forkSource: opts.forkFromSessionFile } : {}),
    ...(opts.worktree !== undefined ? { worktree: opts.worktree } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  };
}



export type PiRunContext = {
  
  subagentId: string;
  
  signal?: AbortSignal;
  
  onEvent?: (event: AgentEvent) => void;
  
  ctxModel?: ModelInfo;
  
  stream?: AgentStreamSink;
  
  mainSessionId?: string;
  
  sessionFile?: string;
  
  identity?: {
    slug?: string;
    startedAt?: number;
  };
  
  noAsk?: boolean;
  
  hostBridgeRequired?: boolean;
  
  resume?: { subagentId: string; resume?: ResumeAnchor };
  
  askUser?: ((req: UiRequest) => Promise<UiResponse>) | undefined;
  
  hostBridge?: ChildBridgeBootstrapCallbacks;
  
  sendRawStdout?: (lines: string[]) => void;
};
export function subagentSessionDirOf(mainSessionId: string | undefined): string {
  const root = mainSessionId ?? process.env[PI_ROOT_SESSION_ID_ENV];
  if (root === undefined || root === "") {
    throw new Error(
      "[pi-runner] subagent sessionDir derivation failed: no session bound (run ctx.mainSessionId absent) " +
        `and no ${PI_ROOT_SESSION_ID_ENV} env (host process without session binding). ` +
        "Recovery: the dispatcher injects mainSessionId after session_start — check the run is dispatched inside an active session.",
    );
  }
  return getSubagentSessionDir(root);
}

/** 条件展开单点（值在场才产键；undefined 不产键）——逐字段三元展开的分支收拢于此。 */
function optionalField<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value !== undefined ? ({ [key]: value } as Partial<Record<K, V>>) : {};
}

/** 会话恢复锚 → sessionFile 字符串（resume 缺席或锚无 sessionFile 时 undefined）。 */
function resolveResumeFile(resumeParams: PiRunContext["resume"]): string | undefined {
  if (resumeParams === undefined) return undefined;
  return refString(resumeParams.resume?.sessionRef ?? {}, "sessionFile");
}

/** model 裁决：ctxModel（解析链产物）优先，回落 task.model。 */
function resolveModelRef(ctx: PiRunContext, task: AgentCallOpts): string | undefined {
  if (ctx.ctxModel !== undefined) return `${ctx.ctxModel.provider}/${ctx.ctxModel.id}`;
  return task.model;
}

export function buildSpawnRunParams(task: AgentCallOpts, ctx: PiRunContext): SpawnRunParams {
  const resumeFile = resolveResumeFile(ctx.resume);
  const hasResume = ctx.resume !== undefined;
  const cwd = task.cwd ?? process.cwd();
  return {
    subagentId: ctx.subagentId,
    task: task.prompt,
    agent: task.description ?? task.agent ?? (hasResume ? "chat-agent" : "workflow-agent"),
    model: resolveModelRef(ctx, task),
    ...optionalField("thinkingLevel", task.thinkingLevel),
    ...optionalField("schema", task.schema),
    ...optionalField("maxTurns", task.maxTurns),
    ...optionalField("graceTurns", task.graceTurns),
    ...optionalField("signal", ctx.signal),
    ...(task.skillPath !== undefined ? { skillPaths: [task.skillPath] } : {}),
    ...optionalField("appendSystemPrompt", task.appendSystemPrompt),
    ...optionalField("forkSource", task.forkSource),
    ...optionalField("mainSessionId", ctx.mainSessionId),
    ...(hostExtensionPaths() ?? {}),
    ...optionalField("identity", ctx.identity),
    ...(ctx.noAsk === true ? { noAsk: true } : {}),
    ...(ctx.hostBridgeRequired === true ? { hostBridgeRequired: true } : {}),
    sessionDir: subagentSessionDirOf(ctx.mainSessionId),
    ...optionalField("sessionFile", ctx.sessionFile),
    cwd,
    ...optionalField("resumeSessionFile", resumeFile),
  };
}

function hostExtensionPaths(): { extensionPaths: string[] } | undefined {
  const paths = getHostServices().extensionPaths?.();
  return paths !== undefined ? { extensionPaths: paths } : undefined;
}

export function buildSpawnRunCallbacks(ctx: PiRunContext): SpawnRunCallbacks {
  return {
    onEvent: (event: AgentEvent) => {
      ctx.onEvent?.(event);
    },
    onChildSpawned: (pid) => {
      void pid;
    },
    ...(ctx.stream !== undefined ? { onDelta: (delta: string) => ctx.stream?.onDelta(delta) } : {}),
    ...(ctx.askUser !== undefined ? { askUser: (req: UiRequest) => ctx.askUser!(req) } : {}),
    ...(ctx.hostBridge?.openHostBridge !== undefined
      ? { openHostBridge: ctx.hostBridge.openHostBridge }
      : {}),
    ...(ctx.hostBridge?.bridgeReady !== undefined
      ? { bridgeReady: ctx.hostBridge.bridgeReady }
      : {}),
    ...(ctx.sendRawStdout !== undefined ? { sendRawStdout: ctx.sendRawStdout } : {}),
  };
}

export function toAgentOutcome(result: SpawnRunResult): AgentOutcome {
  return {
    content: result.content,
    ...(result.failureKind !== undefined ? { failureKind: result.failureKind } : {}),
    ...(result.failure !== undefined ? { failure: result.failure } : {}),
    ...(result.parsedOutput !== undefined ? { parsedOutput: result.parsedOutput } : {}),
    ...(result.usage !== undefined ? { usage: toOutcomeUsage(result) } : {}),
    durationMs: result.durationMs,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
    ...(result.sessionFile !== undefined ? { sessionFile: result.sessionFile } : {}),
    ...(result.stderrTeePath !== undefined ? { stderrTeePath: result.stderrTeePath } : {}),
    ...(result.stopReason !== undefined ? { stopReason: result.stopReason } : {}),
    ...(result.bashPendingTaskIds !== undefined ? { bashPendingTaskIds: result.bashPendingTaskIds } : {}),
    ...(result.retryAttempts !== undefined && result.retryAttempts > 0
      ? { retryAttempts: result.retryAttempts }
      : {}),
    ...(result.promptDisposition !== undefined ? { promptDisposition: result.promptDisposition } : {}),
    ...(result.observations !== undefined ? { observations: result.observations } : {}),
    toolCalls: result.toolCalls.map((tc) => ({
      name: tc.toolName,
      input: tc.args === undefined ? "" : JSON.stringify(tc.args),
    })),
  };
}

function toOutcomeUsage(result: SpawnRunResult): AgentOutcomeUsage {
  const u = result.usage!;
  return {
    input: u.input,
    output: u.output,
    cacheRead: u.cacheRead,
    cacheWrite: u.cacheWrite,
    cost: u.cost ?? 0,
    contextTokens: u.input + u.cacheRead,
    turns: result.turns,
  };
}

function refString(ref: Record<string, string>, key: string): string | undefined {
  const v = ref[key];
  return typeof v === "string" ? v : undefined;
}
