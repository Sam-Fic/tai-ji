// src/server.ts
//
// 引擎协议服务器（W5，impl-plan §2.5「cli 入口」；帧型/方法/错误码权威源 =
// SDK protocol 模块——设计 §3.3）。与 core 侧 W2 EngineClient 互为协议两端：
//
//   core EngineClient（spawn+握手+请求关联+反向路由） ←NDJSON stdio→ 本服务器
//
// 9 正向方法逐个映射到 EnginePort（本地 port-types 镜像）成员；run 期间事件经
// `event` 通知（runId + 单调 seq）外发，stream 经 host/* 反向请求上抛
//（[池抽象降级] host/poolResolved 通道已随 poolKey 协议范围退役删除）。run.params.task 是 SDK AgentCallOpts 引擎侧子集——model/
// cwd/model 从 run.params.ctx 还原进本地 AgentCallOpts/EngineRunContext
// （与 core RemoteEngine.toSdkTaskSubset 的映射互为镜像）。
//
// 反向请求客户端：帧④ {id:"rev-N", method:"host/*", params} 必须应答；每个请求
// 登记进 ReverseRequestClock（armEngineSelfDestruct 的辅助判据面——ack 后等待不计
// in-flight 超时）。数据范围应答 {ok:true} / 人机交互两阶段 {ack:true} 的分类按 SDK
// REVERSE_CHANNEL_TIMEOUT_CLASS。
//
// 本单元验收口径（任务书）：协议服务器以「能被 W2 EngineClient 驱动完成
// initialize→run→终态应答往返」为目标；conformance 全套（方法 + 反向通道 +
// 错误帧）归 W10。

import {
  EngineSdkError,
  getLogger,
  type AgentEvent,
  type EngineHandleData,
  type InitializeParams,
  type InitializeResult,
  type ProbeReport,
  type EngineReadParams,
  type ReverseResponseResult,
  type EngineRunParams,
  type SessionView,
} from "@zhushanwen/subagent-engine-sdk";

import { ZCODE_ADAPTER_VERSION } from "./constants.ts";
import { createDefaultZcodeEngine } from "./registration.ts";
import { parseCtxModel, type EnginePort, type EngineStream, type EngineCtxModel, type EngineRunContext } from "./port-types.ts";
import { toErrorMessage } from "./error-message.ts";
import {
  assembleFullTask,
  handleInboundFrame,
  initializeEngine,
  notInitializedError,
  sendReverseRequest,
  unknownMethodError,
  writeRunEvent,
  type FrameLoopContext,
  toProtocolError as toProtocolErrorShared,
  type ActiveRun,
  type FrameWriter,
  type ProtocolErrorPayload,
  type ReversePending,
} from "@zhushanwen/subagent-engine-sdk/server";

const logger = getLogger("subagents");

/** 入站帧来源（ readline 已拆行的请求帧 + 反向请求应答帧混流）。 */
export interface EngineProtocolServerOptions {
  /** stdout 写侧（每帧一行 JSON）。 */
  write: FrameWriter;
  /** 引擎实例（缺省 createDefaultZcodeEngine——测试注入 fake/DI 实例）。 */
  engine?: EnginePort;
}

// [§2.11] ReversePending / ActiveRun / FrameWriter 共用 SDK `./server` 子入口的
// 声明单源。

/**
 * 引擎协议服务器。生命周期 = 进程生命周期（单引擎实例，无重建逻辑——崩溃重建归
 * core EngineClient：杀进程再 spawn）。dispose 方法释放引擎常驻资源但进程不退出
 * （后续请求仍可服务——引擎进程退出归宿主 / 自灭检查）。
 */

/**
 * [Batch A 兼容读] 旧宿主 wire 帧键兼容：`run.params.resume.recordId` → `subagentId`、
 * `run.params.ctx.sessionRootId` → `mainSessionId`。写侧只写新键；读侧归一后进入
 * EngineRunContext（与 SDK `RunResumeParams` / `RunContextParams` 新键同形）。
 */
function normalizeLegacyRunParams(params: EngineRunParams): EngineRunParams {
  const rawResume = params.resume as unknown as { subagentId?: unknown; recordId?: unknown } | undefined;
  const rawCtx = params.ctx as unknown as { mainSessionId?: unknown; sessionRootId?: unknown };
  let resume = params.resume;
  if (
    resume !== undefined &&
    typeof rawResume?.subagentId !== "string" &&
    typeof rawResume?.recordId === "string"
  ) {
    resume = { ...resume, subagentId: rawResume.recordId };
  }
  const ctx = typeof rawCtx.mainSessionId !== "string" && typeof rawCtx.sessionRootId === "string"
    ? { ...params.ctx, mainSessionId: rawCtx.sessionRootId }
    : params.ctx;
  if (resume === params.resume && ctx === params.ctx) return params;
  return { ...params, resume, ctx };
}

export class EngineProtocolServer {
  private readonly write: FrameWriter;
  private readonly engine: EnginePort;
  private readonly frameLoop: FrameLoopContext;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly reversePending = new Map<string, ReversePending>();
  private revSeq = 0;
  private initialized = false;

  constructor(opts: EngineProtocolServerOptions) {
    this.write = opts.write;
    this.engine = opts.engine ?? createDefaultZcodeEngine();
    this.frameLoop = {
      write: this.write,
      settleReverse: (id, frame) => this.settleReverse(id, frame),
      dispatch: (id, method, params) => this.dispatch(id, method, params),
      toError: (err) => toProtocolError(err),
    };
  }

  /** 入站帧消费（请求帧 + 反向请求应答帧；main.ts 的行解析器拆行后喂入）。 */
  handleFrame(frame: unknown): void {
    handleInboundFrame(frame, this.frameLoop);
  }

  /** 9 正向方法分发（表驱动：method → 处理器；未知方法 → engine_protocol_unknown_method）。 */
  private async dispatch(id: number, method: string, params: unknown): Promise<unknown> {
    const handler = this.methodHandlers[method];
    if (handler === undefined) throw unknownMethodError(id, method);
    return handler(params);
  }

  /**
   * 9 正向方法 → 处理器映射（每个处理器消费原始 params 并自行收敛类型——
   * 与原 switch case 表达式一一对应）。
   */
  private readonly methodHandlers: Record<string, (params: unknown) => unknown> = {
    initialize: (p) => this.initialize(p as InitializeParams),
    probe: (p) => this.engine.probe(probeParamsOf(p)) as Promise<ProbeReport>,
    run: (p) => this.run(p as EngineRunParams),
    cancel: (p) => this.cancel(p as { runId: string; reason: string }),
    read: (p) => this.read(p as EngineReadParams),
    listModels: () => ({ models: this.engine.listModels?.() ?? null }),
    validateModel: (p) => this.validateModel(p as { modelRef?: string }),
    dispose: async () => {
      await this.engine.dispose?.();
      return { ok: true };
    },
    ping: () => ({ pong: true }),
  };

  // ── initialize：版本协商（越界 → engine_protocol_mismatch）+ 能力应答 ──

  private initialize(params: InitializeParams): InitializeResult {
    const result = initializeEngine(params, {
      engineId: this.engine.id,
      adapterVersion: ZCODE_ADAPTER_VERSION,
      capabilities: this.engine.capabilities(),
      listModels: () => this.engine.listModels?.() ?? null,
    });
    this.initialized = true;
    return result;
  }

  // ── run：协议载荷 → 本地 AgentCallOpts/EngineRunContext；事件 → 通知/host 通道 ──

  private async run(rawParams: EngineRunParams): Promise<{ handle: EngineHandleData; outcome: unknown }> {
    if (!this.initialized) throw notInitializedError();
    const params = normalizeLegacyRunParams(rawParams);
    const { runId, task, ctx } = params;
    const controller = new AbortController();
    const active: ActiveRun = { controller, seq: 0 };
    this.activeRuns.set(runId, active);

    // task 子集 + ctx 还原 = 本地全量 AgentCallOpts（RemoteEngine.toSdkTaskSubset 镜像）。
    // cwd 有值才还原（wire additive 语义）——session/create workspacePath 的任务级载体。
    const fullTask = assembleFullTask(task, ctx);
    const ctxModel: EngineCtxModel | undefined = parseCtxModel(ctx.ctxModel);
    const stream: EngineStream | undefined = ctx.streamMode === "stream"
      ? {
        onDelta: (delta) => {
          void this.reverseRequestInternal("host/streamDelta", { runId, delta })
            .catch(this.warnReverseFailure("host/streamDelta", `run ${runId}`));
        },
      }
      : undefined;

    const runCtx: EngineRunContext = {
      subagentId: runId,
      signal: controller.signal,
      onEvent: (event: AgentEvent) => this.emitEvent(runId, event),
      ...(ctxModel !== undefined ? { ctxModel } : {}),
      ...(stream !== undefined ? { stream } : {}),
      // [U6 / §3.2.6 要点 3] resume 锚点透传（宿主 → 引擎的续聊通道：zcode 锚
      // sessionRef {sessionId, dbPath}，引擎侧 resume 读 + 新 session 注入消费）。
      ...(params.resume !== undefined ? { resume: params.resume } : {}),
    };

    try {
      const r = await this.engine.run(fullTask, runCtx);
      // 协议 EngineRunWireResult.handle = EngineHandleData 本体（进程内 {data} 包装拆掉——
      // 对端 RemoteEngine `handle: { data: result.handle }` 互证）
      return { handle: r.handle.data, outcome: r.outcome };
    } finally {
      this.activeRuns.delete(runId);
    }
  }

  private cancel(params: { runId: string; reason: string }): { ok: true } {
    const active = this.activeRuns.get(params.runId);
    if (active !== undefined) active.controller.abort(new Error(`cancelled by host: ${params.reason}`));
    return { ok: true };
  }

  private read(params: EngineReadParams): Promise<SessionView> {
    return this.engine.read({ data: params.handle });
  }

  private validateModel(params: { modelRef?: string }): { canonicalRef: string } {
    if (this.engine.validateModel === undefined) {
      throw new EngineSdkError(
        "engine_capability_unsupported",
        "engine does not implement validateModel",
        "Manifest omits modelCatalog; model validation falls back to run-time engine checks.",
      );
    }
    return this.engine.validateModel(params.modelRef);
  }

  // ── 出站：事件通知 + 反向请求客户端 ──

  private emitEvent(runId: string, event: AgentEvent): void {
    writeRunEvent(this.write, this.activeRuns, runId, event);
  }

  /**
   * 发反向请求并等应答（帧④必须应答）。计时侧登记：发出 → clock.started；收到
   * ack 形态应答 → clock.acked（两阶段第一段，等待不计超时）；终结 → clock.settled。
   * 应答超时兜底 reject——数据范围通道（host/log 等）core 10s 应答，reject 由调用方
   * 吞掉留痕（数据范围丢失不拖死主链路）。
   */
  /**
   * fire-and-forget 反向请求（`void this.reverseRequestInternal(...)` 形态）的
   * rejection 兜底：60s 超时（reverseRequestInternal 计时器）或宿主 error 帧
   * （settleReverse）都会 reject——无 handler 即 unhandled rejection（Node ≥15
   * 默认崩引擎进程）。失败只降级该次通道上报，warn 留痕不断流。
   */
  private warnReverseFailure(method: string, context: string): (err: unknown) => void {
    return (err: unknown) => {
      logger.warn(`[protocol] ${method} reverse request failed (${context}); continuing without it`, {
        detail: toErrorMessage(err),
      });
    };
  }

  /** 反向请求发送（对外公开：main.ts 的 host/log 桥接消费；内部 run 通道同路）。 */
  reverseRequest(method: string, params: unknown): Promise<unknown> {
    return this.reverseRequestInternal(method, params);
  }

  private reverseRequestInternal(method: string, params: unknown): Promise<unknown> {
    return sendReverseRequest(
      {
        write: this.write,
        pending: this.reversePending,
        nextId: () => `rev-${++this.revSeq}`,
      },
      method,
      params,
    );
  }

  /** 反向请求应答落位（原 ack 计时侧登记已随自灭计时辅助判据删除）。 */
  private settleReverse(id: number | string, frame: { result?: unknown; error?: unknown }): void {
    const pending = this.reversePending.get(String(id));
    if (pending === undefined) return;
    this.reversePending.delete(String(id));
    if (frame.error !== undefined) pending.reject(new Error(`reverse request ${String(id)} rejected: ${toErrorMessage(frame.error)}`));
    else pending.resolve(frame.result as ReverseResponseResult);
  }
}

/** probe params 归一：对象形态透传（force 面），缺省/非对象 → undefined。 */
function probeParamsOf(params: unknown): { force?: boolean } | undefined {
  return typeof params === "object" && params !== null
    ? (params as { force?: boolean })
    : undefined;
}

/** unknown → 协议错误帧载荷（可操作恢复指引，规则 16）。 */
const RUN_FAILURE_RECOVERY =
  "Check the engine process logs (engineDataDir/logs/) and rerun; if persistent, reinstall or upgrade the engine package.";

/** [§2.11] 错误帧构造共用 SDK 纯函数；本引擎只提供自己的恢复指引文案。 */
function toProtocolError(err: unknown): ProtocolErrorPayload {
  return toProtocolErrorShared(err, RUN_FAILURE_RECOVERY);
}
