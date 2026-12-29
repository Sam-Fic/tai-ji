// src/pi-engine.ts
//
// PiEngine 协议化引擎适配器（W7，impl-plan §2.7）——core engines/pi/pi-engine.ts
// 的引擎进程内形态。
//
// 归属对照（设计 §3.8 D2 表；[H1 U3/U5] chat-run 统一 docs/architecture/subagent-chat-run-unification.md
// §3.3 D6/D7 后形态）：
//   - spawn 执行链（runSpawn 本体 / sendPromptCommand / EPIPE 兜底 / stdin 驱动）
//     → 本包 spawn-runner（迁移物）；
//   - chat 回合 → run 派发形态（每回合一进程：首回合无锚点新建，续聊 resume 锚点
//     --session 续写原文件；agent_settled resolve + 收割——D7）。U5 起 registry 本体
//     与 interact 控制范围已删除（续聊不经 interact——deliverChatMessage 面 = U2 建
//     ConversationContinuation 后的 run 域派发）；
//   - 宿主编排侧（executeAndAwait / 子代理状态回写 / idle 定时器）→ core
//     （W3 改线消费本引擎的事件范围）；
//   - read：无自有会话存储——降级链终端 outcome-only（引擎运行日志退役后无②级
//     重放；pi 子代理历史生产链走 runtime sessionFile JSONL 直读，不经本方法）。
//
// capabilities 与 core PiEngine.capabilities() 逐位一致（manifest 快照同源）。

import * as fs from "node:fs";
import * as path from "node:path";

import {
  EngineSdkError,
  SET_MODEL_NOT_ACTIVE_CODE,
  getLogger,
  type AgentEvent,
  type AgentOutcome,
  type EngineCapabilities,
  type ModelRef,
  type ProbeReport,
  type SessionView,
  type SetModelParams,
  type SetModelResult,
  type SteerParams,
  type SteerResult,
  type UiRequest,
  type UiResponse,
} from "@zhushanwen/subagent-engine-sdk";

import { PI_ADAPTER_VERSION, PI_ENGINE_ID } from "./constants.ts";
import { setModelOnActiveChild, steerActiveChild } from "./control-responses.ts";
import { toErrorMessage } from "./error-message.ts";
import type { AgentCallOpts, EngineHandle, EnginePort, EngineCtxModel, EngineRunContext } from "./port-types.ts";
import type { PiInvocation } from "./pi-invocation.ts";
import { getPiInvocation } from "./pi-invocation.ts";
import type { ChildBridgeBootstrapCallbacks } from "./host-bridge-bootstrap.ts";
import {
  killAllActiveChildren,
  type SpawnRunCallbacks,
  type SpawnRunParams,
  type SpawnRunResult,
  runSpawnOnce,
} from "./spawn-runner.ts";
const logger = getLogger("pi-engine");

/** PiEngine 构造依赖。 */
export interface PiEngineDeps {
  /**
   * 数据根（run 前置 fail-fast 校验对象）。来源 = 显式注入
   * 或 env TAIJI_AGENT_DATA_DIR——注意协议 initialize 的 hostInfo.dataRoot 引擎**不
   * 消费**（initialize 仅版本协商 + capabilities 应答）；权威 session 目录也不由
   * 它推导（ctx.sessionDir 宿主注入，Option C）。缺失时 run 报错
   * （resolveEngineDataRootOrThrow 语义，显式报 engine_not_found 附期望路径，不猜
   * cwd）。
   */
  dataDir?: string;
  /** spawn 执行器（测试注入 fake；缺省 runSpawnOnce）。 */
  spawnRunner?: (params: Parameters<typeof runSpawnOnce>[0], callbacks: SpawnRunCallbacks) => Promise<SpawnRunResult>;
}

/** 数据根解析：显式注入 > env；皆无 → undefined（run/probe 时显式报错）。 */
function resolveDataRoot(explicit: string | undefined): string | undefined {
  if (explicit !== undefined && explicit !== "") return explicit;
  const env = process.env.TAIJI_AGENT_DATA_DIR;
  return env !== undefined && env !== "" ? env : undefined;
}

/** pi 引擎适配器（EnginePort 实现，协议服务器的驱动对象）。 */
export class PiEngine implements EnginePort {
  readonly id = PI_ENGINE_ID;

  private readonly deps: PiEngineDeps;
  private probeCache: ProbeReport | undefined;

  constructor(deps: PiEngineDeps = {}) {
    this.deps = deps;
  }

  /** pi 链路实际接通的能力（与 core PiEngine.capabilities() 逐位一致——manifest 同源）。 */
  capabilities(): EngineCapabilities {
    return {
      // PI_WORKFLOW_SCHEMA env 注入 + structured-output 扩展（方案 A 唯一校验权威）
      schemaEnforcement: "native",
      // [subagent-message-steer] spawn 链路已接通：steerActiveChild 定位活跃子进程 →
      // prompt + streamingBehavior:'steer' 写 stdin（busy 注入当前回合 / idle 开新回合）
      steer: "native",
      // chat 回合 = run 派发形态（每回合新 run + resume 锚点续写，D7）——conversation 位
      // 语义收窄为 resume 能力位（D5）
      conversation: "native",
      // persona 经 --skill / --append-system-prompt flag 通道注入
      personaInjection: "flag",
      // 30+ 事件流（六引擎最细粒度）
      eventGranularity: "stream",
      // 无 OS sandbox；worktree 隔离（公共层）= emulated
      sandbox: "emulated",
      // pi session JSONL 完整重建（session-reconstructor）
      sessionRead: "full",
      // 每回合新 run + resume 锚点（--session 续写原文件，冷续链路经真机验收）
      resume: "native",
      // 现链路 abort = SIGTERM（pi 子进程 trap 后 graceful shutdown）
      interrupt: "kill-only",
      // pi rpc 模式非交互（approval 不经 argv；--approve 是 project-local files
      // 信任语义，非工具批准），子代理工具执行无需批准回路
      permissionMode: "native",
      // turn limiter 兑现回合数上限（maxTurns 缺省/0/负 = 不限）
      maxTurns: true,
      // [subagent-model-switch] pi 子进程 set_model 通道现成 + 引擎 setModel 正向方法
      // 实装（setModelOnActiveChild：stdin 写入 → 读应答 → get_state 回读，§7.3 全
      // 竞态窗口处置）——与 package.json manifest 声明位同批翻 native
      setModel: "native",
    };
  }

  /** 探针（D7）：invocation 可解析（二进制/脚本存在）——纯文件事实检查。
   *（原版本探测（spawn `--version` + 10s 超时）已随时间机制删除：二进制好坏由
   * run 后的实际退出/握手链兜底报错。） */
  async probe(opts?: { force?: boolean }): Promise<ProbeReport> {
    if (!opts?.force && this.probeCache) return this.probeCache;

    const invocation = getPiInvocation([]);
    const invocationOk = isInvocationResolvable(invocation);
    const checks: ProbeReport["checks"] = [
      {
        name: "invocation",
        ok: invocationOk,
        detail: invocationOk
          ? `${invocation.command} ${invocation.args.join(" ")}`
          : `cannot resolve pi executable: ${invocation.command} (script missing and not on PATH)`,
      },
    ];

    const engineVersion = "";

    const ok = checks.every((c) => c.ok);
    const report: ProbeReport = {
      ok,
      engineVersion,
      checks,
      ...(ok ? {} : {
        error: {
          code: "engine_probe_failed",
          recovery:
            `Run \`${invocation.command} --version\` to confirm the pi binary works, then retry the probe. ` +
            `If the binary is missing, reinstall pi (npm i -g @earendil-works/pi-coding-agent) or fix PATH.`,
        },
      }),
    };
    this.probeCache = report;
    return report;
  }

  /** run 的引擎侧实现：协议 EngineRunParams → spawn-runner 单次执行（chat 回合 = run 派发
   * 形态，[H1 U3] 不再经 ChatSessionRegistry——见 buildRunParams）。
   *
   * run 期间事件经 ctx.onEvent（server 层 → `event` 通知）；session 身份经 run
   * 应答 handle.sessionRef 回传；子进程 pid/状态经镜像回调上报。
   * 抛错语义（core PiEngine.run ①）：prepare 期失败 reject，不产生 handle。 */
  async run(task: AgentCallOpts, ctx: EngineRunContext): Promise<{ handle: EngineHandle; outcome: AgentOutcome }> {
    // dataRoot 前置 fail-fast（缺失即 engine_not_found，prepare 期 reject 不产生
    // handle）。dataDir 本身不参与 sessionDir 推导——session 目录唯一源 = 宿主注入
    // ctx.sessionDir（Option C）。
    resolveEngineDataRootOrThrow(this.deps.dataDir);
    // [池抽象降级 2026-09-13] 原 onPoolResolved 恒值声明已随 poolKey 协议范围退役删除。

    const cwd = task.cwd ?? process.cwd();
    const spawn = this.deps.spawnRunner ?? runSpawnOnce;
    const result = await spawn(
      buildRunParams(task, ctx, cwd),
      buildRunCallbacks(ctx, this.askUserHandler, this.hostBridgeHandler),
    );
    return buildEngineRunResult(ctx.resume?.subagentId ?? ctx.subagentId, result);
  }

  /**
   * read：pi 无自有会话存储——恒 outcome-only（引擎运行日志退役后无②级重放；
   * pi 子代理历史生产链走 runtime sessionFile JSONL 直读，不经本方法）。
   */
  async read(_handle: EngineHandle): Promise<SessionView> {
    return { engineId: PI_ENGINE_ID, turns: [], source: "outcome-only" };
  }

  /**
   * [subagent-model-switch §7.3] setModel：执行中模型热切换。子进程通路
   * （定位活跃子进程 → stdin `set_model` → 读应答 → get_state 回读生效值）在
   * setModelOnActiveChild（spawn-runner）；本方法承载原始结局 → 协议应答的错误码
   * 映射（三型失败分型 + 无活进程码，值域 = SDK setModel 域词表）。
   *
   * 错误全部经 EngineSdkError 结构化上浮（server 层 toProtocolError 原样转错误帧，
   * code 不被改写）——「无活进程」形态（SET_MODEL_NOT_ACTIVE_CODE）与回读失败形态
   * （engine_state_readback_failed）严格分型，宿主按 §7.2 处置表分派记录与应答。
   */
  async setModel(params: SetModelParams): Promise<SetModelResult> {
    const model: ModelRef = params.model;
    const outcome = await setModelOnActiveChild(params.runId, model);
    switch (outcome.kind) {
      case "switched":
        return {
          effectiveModel: outcome.effectiveModel,
          effectiveThinkingLevel: outcome.effectiveThinkingLevel,
        };
      case "not-active":
        // 「无活进程」形态（§7.5 子进程已退出行——四竞态窗口同一处置）：宿主转纯
        // 记录路径（chat 已记录型应答 / 聚合 not-active 成员态），非失败分型。
        throw new EngineSdkError(
          SET_MODEL_NOT_ACTIVE_CODE,
          `no active child process for run '${params.runId}' (already exited, or exited during ` +
            `the locate/write/ack/readback window)`,
          "No recovery needed: the switch intent is recorded by the host and takes effect on the next run; in-flight work is unaffected.",
          { runId: params.runId },
        );
      case "model-not-in-snapshot":
        // 快照冻结（spawn 后新增模型；模型本身有效——宿主按写覆盖意图处置，§7.5 快照行）
        throw new EngineSdkError(
          "engine_model_not_in_snapshot",
          `model ${model.provider}/${model.modelId} is not in the child process snapshot of run '${params.runId}': ${outcome.detail}`,
          "The model snapshot is frozen at spawn time. Use a model already available to this run, or restart the run (terminate and resume / next round) to pick up newly added models.",
          { runId: params.runId, model },
        );
      case "credential-missing":
        // checkAuth 权威兜底（宿主预检通过后 registry 态漂移窗口；§7.5 凭据行）
        throw new EngineSdkError(
          "engine_credential_missing",
          `credential check failed for ${model.provider}/${model.modelId} in run '${params.runId}': ${outcome.detail}`,
          `Configure the API key for provider '${model.provider}', then retry the switch; the running task is unaffected.`,
          { runId: params.runId, model },
        );
      case "readback-failed":
        // 生效值回读失败（非进程退出情形——退出归 not-active；生效值未知如实报，§7.5 回读行）
        throw new EngineSdkError(
          "engine_state_readback_failed",
          `set_model was sent to run '${params.runId}' but the effective state could not be read back ` +
            `(stage: ${outcome.stage}): ${outcome.detail}`,
          "The switch command may or may not have taken effect. Retry the switch (idempotent override replace); the running task is unaffected.",
          { runId: params.runId, model, stage: outcome.stage },
        );
    }
  }

  /** dispose：全量收割活跃子进程（幂等）。await 三分类记录完成（杀链 promise 同步
   *  settle，微任务级返回——leaked 形态的取证日志在 dispose 返回前必达）。 */
  async dispose(): Promise<void> {
    await killAllActiveChildren();
  }

  /**
   * [subagent-message-steer] steer：运行中消息插播（写入级事实，不等待 pi 消费回执）。
   * 通路实装 = steerActiveChild（control-responses，与 setModelOnActiveChild 同
   * active-children 定位键空间）；失败非错误分型——delivered:false 由宿主按
   * 「承诺留守，回合边界送达」处置，不抛 EngineSdkError。
   */
  async steer(params: SteerParams): Promise<SteerResult> {
    return steerActiveChild(params.runId, params.message);
  }

  // ── 反向通道注入点（server 构造后接线 host/askUser） ──

  private askUserHandler: ((req: UiRequest) => Promise<UiResponse>) | undefined;
  private hostBridgeHandler: ChildBridgeBootstrapCallbacks | undefined;

  /** server 层注入 host/askUser 两阶段等待体（ui-request-queue 消费）。 */
  bindAskUser(handler: ((req: UiRequest) => Promise<UiResponse>) | undefined): void {
    this.askUserHandler = handler;
  }

  /** server 层注入 Host Bridge 孙 bootstrap 通道（host/openHostBridge / host/bridgeReady）。 */
  bindHostBridge(handler: ChildBridgeBootstrapCallbacks | undefined): void {
    this.hostBridgeHandler = handler;
  }
}

/** 数据根解析：显式注入 > env；皆无 → engine_not_found（prepare 期失败 reject，不产生 handle）。 */
function resolveEngineDataRootOrThrow(explicit: string | undefined): string {
  const dataDir = resolveDataRoot(explicit);
  if (dataDir !== undefined) return dataDir;
  throw new EngineSdkError(
    "engine_not_found",
    "pi-subagent-cli cannot resolve the engine data root (neither the explicit deps.dataDir nor env TAIJI_AGENT_DATA_DIR is set)",
    "The host must inject TAIJI_AGENT_DATA_DIR into the engine child env (initialize hostInfo.dataRoot is "
      + "not consumed by this engine). Expected shape: <taiji dataDir>. Note the authoritative sessionDir "
      + "is injected per-run via ctx.sessionDir and is not derived from the data root.",
  );
}

/** run 的 spawn 入参还原（协议 EngineRunParams → SpawnRunParams；首回合与续聊回合
 * 共用同一派发形态——[H1 U3/U6] chat-run 统一 + resume 键为唯一会话形态键，设计 §3.3 D6/D7）：
 *   - 子代理锚：续聊回合 = ctx.resume.subagentId（childSpawned 帧的关联键），
 *     首回合 = runId；
 *   - resume 锚点穿透：ctx.resume.resume.sessionRef.sessionFile → resumeSessionFile →
 *     spawn-args `--session` 续写原文件（首回合无锚点 = 新建）。 */
function buildRunParams(
  task: AgentCallOpts,
  ctx: EngineRunContext,
  cwd: string,
): SpawnRunParams {
  const resumeParams = ctx.resume;
  const resumeFile = resolveResumeSessionFile(resumeParams);
  // [Option C 协议化] session 目录唯一源 = 宿主注入 ctx.sessionDir（宿主
  // getSubagentSessionDir 推导，恒有值上 wire；server 版本门禁结构性排除旧宿主）。
  // 缺失 = 宿主接线错误，fail-fast 不猜——自推导目录与宿主布局不等价，产出的
  // session 文件与 .binding 绑定 sidecar 会落到宿主冷查扫描根之外（读取期才暴露）。
  const sessionDir = ctx.sessionDir;
  if (sessionDir === undefined || sessionDir === "") {
    throw missingSessionDirError();
  }
  return {
    task: task.prompt,
    ...buildRunIdentityParams(task, ctx, resumeParams !== undefined),
    ...buildRunOptionalFlags(task, ctx),
    sessionDir,
    // 宿主派发即确定的 fresh session 文件路径（record.sessionFile）：无 resume 锚时
    // spawn-args 以 --session <path> 新建并保留显式路径（发起即知 sessionFile）。
    ...(ctx.sessionFile !== undefined ? { sessionFile: ctx.sessionFile } : {}),
    cwd,
    ...buildRunResumeFlags(resumeFile),
  };
}

/** ctx.sessionDir 缺失的具名错误（对齐 resolveEngineDataRootOrThrow 的 fail-fast
 * 先例：错误码 + 指向恢复动作的 recovery，不静默兜底）。 */
function missingSessionDirError(): EngineSdkError {
  return new EngineSdkError(
    "engine_not_found",
    "pi-subagent-cli run requires ctx.sessionDir (the authoritative subagent session directory injected by the host per-run), but it is missing on this run's ctx",
    "The host must derive and inject ctx.sessionDir on every run (host getSubagentSessionDir, wired through the protocol run.params.ctx). "
      + "The engine does not fall back to a self-derived directory: derived paths sit outside the host's session scan roots, so session files "
      + "and .binding markers (legacy .record-binding) would become invisible to host reads. Fix the host wiring, then re-dispatch the run.",
  );
}

/** ctx.runId 缺失的具名错误（同 missingSessionDirError 先例：fail-fast 不静默兑底
 * ——以子代理锚充 runId 会把 Host Bridge binding.runId 归属到续聊回合锚上失真）。 */
function missingRunIdError(): EngineSdkError {
  return new EngineSdkError(
    "engine_not_found",
    "pi-subagent-cli run requires ctx.runId (the protocol run id injected by the engine server frame entry), but it is missing on this run's ctx",
    "The engine server frame entry (buildRunContext) must inject the wire runId into EngineRunContext on every run; "
      + "direct engine invocation without the protocol frame is not supported for pi-subagent-cli runs. Fix the server wiring, then re-dispatch the run.",
  );
}

/** resume 锚点提取：ctx.resume.resume.sessionRef.sessionFile → spawn-args `--session`
 * 续写原文件（首回合无锚点 = 新建）。string 之外的类型经 refString guard 丢弃。 */
function resolveResumeSessionFile(resumeParams: EngineRunContext["resume"]): string | undefined {
  return resumeParams === undefined
    ? undefined
    : refString(resumeParams.resume?.sessionRef ?? {}, "sessionFile");
}

/** 身份域：子代理锚（续聊回合 = ctx.resume.subagentId（childSpawned 帧的关联键），
 * 首回合 = runId）+ 本次 run 协议 runId（Host Bridge 主体 runId 权威源，与子代理锚
 * 解耦——续聊回合锚 ≠ 当前 runId）+ agent 名 + canonical model。hasResume 决定 agent 兜底名
 * （续聊回合 chat-agent / 首回合 workflow-agent）。 */
function buildRunIdentityParams(
  task: AgentCallOpts,
  ctx: EngineRunContext,
  hasResume: boolean,
): Pick<SpawnRunParams, "subagentId" | "runId" | "agent" | "model"> {
  if (ctx.runId === undefined || ctx.runId === "") throw missingRunIdError();
  return {
    subagentId: ctx.resume?.subagentId ?? ctx.subagentId,
    runId: ctx.runId,
    agent: task.description ?? task.agent ?? (hasResume ? "chat-agent" : "workflow-agent"),
    model: ctx.ctxModel !== undefined
      ? `${(ctx.ctxModel as EngineCtxModel).provider}/${(ctx.ctxModel as EngineCtxModel).id}`
      : task.model,
  };
}

/** 可选透传 flags：协议 task/ctx 的条件字段逐项展开（undefined 不挂键）。 */
function buildRunOptionalFlags(task: AgentCallOpts, ctx: EngineRunContext): Partial<SpawnRunParams> {
  return {
    ...(task.thinkingLevel !== undefined ? { thinkingLevel: task.thinkingLevel } : {}),
    // [D1 schema 传输归位] schema 本体经 wire task.schema 单字段透传（env 字符串
    // 不再跨层——PI_WORKFLOW_SCHEMA 值由 spawn-runner 从本体派生）
    ...(task.schema !== undefined ? { schema: task.schema } : {}),
    ...(task.maxTurns !== undefined ? { maxTurns: task.maxTurns } : {}),
    ...(task.graceTurns !== undefined ? { graceTurns: task.graceTurns } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...(task.skillPath !== undefined ? { skillPaths: [task.skillPath] } : {}),
    ...(task.appendSystemPrompt !== undefined ? { appendSystemPrompt: task.appendSystemPrompt } : {}),
    // fork-from 显式分叉源（协议 task.forkSource → --fork）。fork-from 与会话形态回合
    // 互不相交（fork-from 无 resume 键——宿主保证，续写走 resumeSessionFile）。
    ...(task.forkSource !== undefined ? { forkSource: task.forkSource } : {}),
    // [F6] 根 session id 透传（嵌套引擎 engine_open 归属键；undefined 不挂键）。
    ...(ctx.mainSessionId !== undefined ? { mainSessionId: ctx.mainSessionId } : {}),
    // [D2 扩展加载显式化] 孙进程扩展路径集透传（协议 ctx 还原 → spawn-args 逐项拼
    // --extension；undefined 不挂键 = 不拼）。
    ...(ctx.extensionPaths !== undefined ? { extensionPaths: ctx.extensionPaths } : {}),
    // [D4] 子代理身份信封透传（spawn-runner 据此写子进程身份 env；undefined 不挂键）
    ...(ctx.identity !== undefined ? { identity: ctx.identity } : {}),
    // [no-ask 孙进程快照] 全托管派发时刻快照透传（spawn-runner 据此写子进程 env
    // TAIJI_AGENT_NO_ASK=1；仅 true 挂键，false 不产生拦截面）。
    ...(ctx.noAsk === true ? { noAsk: true } : {}),
    ...(ctx.hostBridgeRequired === true ? { hostBridgeRequired: true } : {}),
  };
}

/** resume 回合 flags（resume 键为唯一会话形态键，[H1 U3/U6] + [modeless 波2]）：
 * agent_end 回合收敛不 kill + agent_settled resolve 并收割是引擎内建唯一语义（无
 * per-run 形态参数）；此处仅携带 resume 锚点 resumeSessionFile 续写原文件。 */
function buildRunResumeFlags(resumeFile: string | undefined): Partial<SpawnRunParams> {
  return {
    ...(resumeFile !== undefined ? { resumeSessionFile: resumeFile } : {}),
  };
}

/** 一次性 run 的回调装配（事件/句柄/镜像回调 + stream/askUser 接线）。 */
function buildRunCallbacks(
  ctx: EngineRunContext,
  askUserHandler: ((req: UiRequest) => Promise<UiResponse>) | undefined,
  hostBridgeHandler: ChildBridgeBootstrapCallbacks | undefined,
): SpawnRunCallbacks {
  return {
    onEvent: (event: AgentEvent) => ctx.onEvent?.(event),
    onChildSpawned: (pid) => {
      ctx.onChildSpawned?.({ pid, killed: false });
    },
    onChildStateChanged: (p) => {
      ctx.onChildStateChanged?.(p);
    },
    ...(ctx.stream !== undefined
      ? { onDelta: (delta: string) => ctx.stream?.onDelta(delta) }
      : {}),
    ...(askUserHandler !== undefined
      ? { askUser: (req: UiRequest) => askUserHandler(req) }
      : {}),
    ...(hostBridgeHandler?.openHostBridge !== undefined
      ? { openHostBridge: hostBridgeHandler.openHostBridge }
      : {}),
    ...(hostBridgeHandler?.bridgeReady !== undefined
      ? { bridgeReady: hostBridgeHandler.bridgeReady }
      : {}),
  };
}

/** EngineHandle + AgentOutcome 应答装配（一次性 run 与 chat 回合共用应答形态）。 */
function buildEngineRunResult(
  subagentId: string,
  result: SpawnRunResult,
): { handle: EngineHandle; outcome: AgentOutcome } {
  return {
    handle: {
      data: {
        v: 1,
        engineId: PI_ENGINE_ID,
        sessionRef: {
          subagentId,
          ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
          ...(result.sessionFile !== undefined ? { sessionFile: result.sessionFile } : {}),
        },
        adapterVersion: PI_ADAPTER_VERSION,
      },
    },
    outcome: toOutcome(result),
  };
}

/** SpawnRunResult → AgentOutcome（core workflowResultToOutcome 的引擎侧等价）。 */
function toOutcome(result: SpawnRunResult): AgentOutcome {
  return {
    content: result.content,
    ...(result.failureKind !== undefined ? { failureKind: result.failureKind } : {}),
    // [subagent-observability §3.3.8] 失败分类透传上协议（CollectedOutcome.failure
    // 产出链闭合——run 终局成员交付结算 failedMembers[].cause 点拼的数据源）。
    ...(result.failure !== undefined ? { failure: result.failure } : {}),
    ...(result.parsedOutput !== undefined ? { parsedOutput: result.parsedOutput } : {}),
    ...(result.usage !== undefined
      ? { usage: toOutcomeUsage(result) }
      : {}),
    durationMs: result.durationMs,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
    ...(result.sessionFile !== undefined ? { sessionFile: result.sessionFile } : {}),
    // [D5 诊断引用写入运行日志记录] 失败伴随的 stderr tee 路径透传上协议（spawn-runner 装配，
    // 判据见 AgentOutcome.stderrTeePath 注释）。
    ...(result.stderrTeePath !== undefined ? { stderrTeePath: result.stderrTeePath } : {}),
    // [subagent-observability §3.3.3] 回合结束停因引擎原值透传上协议（CollectedOutcome
    // 收尾边沿事实 → 宿主回合落定 lastRound.engineStopReason 数据源）。
    ...(result.engineStopReason !== undefined ? { engineStopReason: result.engineStopReason } : {}),
    // [R3 pending-hold 写点门] 泵侧本次回合 pending 在册集合透传上协议（宿主 settleTurn
    // 写点权威入参；正常收割时恒空数组）。
    ...(result.bashPendingTaskIds !== undefined ? { bashPendingTaskIds: result.bashPendingTaskIds } : {}),
    // [§3.3.3 P5] 重试失败尝试计数透传（>0 才上报——无重试不落键）。
    ...(result.retryAttempts !== undefined && result.retryAttempts > 0
      ? { retryAttempts: result.retryAttempts }
      : {}),
    // [§3.3.1/§3.3.3 P6-A] 被接管回合标注透传上协议（宿主回合落定 lastRound.promptDisposition
    // 数据源——被接管回合不产失败分类、结清走 no_result）。
    ...(result.promptDisposition !== undefined ? { promptDisposition: result.promptDisposition } : {}),
    // [§3.3.2/§3.3.10] 观察性事实透传上协议（宿主回合落定 lastRound.observations 数据源）。
    ...(result.observations !== undefined ? { observations: result.observations } : {}),
    toolCalls: result.toolCalls.map((tc) => ({
      name: tc.toolName,
      input: tc.args === undefined ? "" : JSON.stringify(tc.args),
    })),
    engineId: PI_ENGINE_ID,
  };
}

/** usage 域映射（collector 聚合范围 → AgentOutcomeUsage 的必填字段装配）。 */
function toOutcomeUsage(result: SpawnRunResult): import("@zhushanwen/subagent-engine-sdk").AgentOutcomeUsage {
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

/** sessionRef 取 string 值的运行时 guard。 */
function refString(ref: Record<string, string>, key: string): string | undefined {
  const v = ref[key];
  return typeof v === "string" ? v : undefined;
}

/**
 * invocation 是否可解析：非 PATH 依赖形态直接认；PATH 形态扫 PATH 目录核实。
 */
function isInvocationResolvable(invocation: PiInvocation): boolean {
  if (invocation.command !== "pi") return true;
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir === "") continue;
    try {
      if (fs.existsSync(path.join(dir, "pi"))) return true;
    } catch (err) {
      logger.debug(
        `[pi-engine] PATH dir probe failed (continue scanning): ${dir}: ${toErrorMessage(err)}`,
      );
    }
  }
  return false;
}
