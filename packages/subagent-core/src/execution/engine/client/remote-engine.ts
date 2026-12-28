// src/execution/engine/client/remote-engine.ts
//
// RemoteEngine：cli 形态 EnginePort 适配（W2，impl-plan §2.2「RemoteEngine 同步成员
// 形态映射」必写死；[H1 U6] 交互控制范围与 subagentId 键路由面已随 chat 域退役删除）。
// 把 core EnginePort 的成员映射到 EngineClient 协议请求；
// 同步成员（capabilities / listModelsFromManifest / validateModel）**只读 manifest
// 注册期快照**——单源化原则（设计 §3.3「同步成员清单」v6 减法）：无握手缓存、
// 无失效时机，initialize 应答仅诊断（warn 由 EngineClient 留痕）。
// [listModels 异步面 2026-10-25] listModels 是该原则的唯一例外：union 门面——
// manifest 静态快照可枚举时同步返回（快照语义保形），无静态枚举（dynamic 引擎
// 占位/省略）时发协议 listModels 帧拿引擎活清单（async RPC；偏好层成员校验消费）。
//
// 直接 implements EnginePort：SDK 契约类型与 core 中立类型是结构等价闭包，
// implements 即编译期结构互证（字段漂移在 typecheck 期报错，与 protocol-closure
// 双向可赋值断言同向）。
//
// W3 消费契约：routing/registry 的 cli 形态 EnginePort 实例 = 本类（先写后读）。

import {
  EngineSdkError,
  type AgentCallOpts as SdkAgentCallOpts,
  type AgentOutcome as SdkAgentOutcome,
  type EngineHandleData as SdkEngineHandleData,
  type ModelCatalogEntry,
  type ProbeReport as SdkProbeReport,
  type SessionView as SdkSessionView,
} from "@zhushanwen/subagent-engine-sdk";

import type { AgentCallOpts } from "../../../shared/agent-call-types.ts";
import { getHostServices } from "../../../core/host-services.ts";
import { getSubagentSessionDir } from "../../assembly/path-encoding.ts";
import { assertGateCapabilitiesMatched } from "../common/capability-gate.ts";
import type {
  EngineCapabilities,
  EngineHandle,
  EngineHandleData,
  ProbeReport,
  SessionView,
  SetModelParams,
  SetModelResult,
  SteerParams,
  SteerResult,
} from "../types.ts";
import { staticModelListOf, type EngineModelSelectorInput, type EnginePort, type EngineRunResult, type EngineRunContext } from "../port.ts";
import type { EngineClient, RunRoute } from "./engine-client.ts";
import { matchCatalogEntry, translateByTable } from "./manifest-lookup.ts";
import { remoteListModelsFace } from "./list-models-face.ts";

/** manifest 注册期快照（发现器/注册表读取，构造时注入——同步成员唯一源；listModels 的活清单 RPC 面除外，见文件头）。 */
export interface RemoteEngineManifestSnapshot {
  /** manifest `capabilities`（同步能力位权威，注册期读，无缓存）。 */
  capabilities: EngineCapabilities;
  /**
   * manifest `modelCatalog` 三态（§2.4：缺省 = 不注入保持 undefined；null 合法等价
   * 省略；`models: []` 仅作者显式声明）。解析器**不得**把省略填成 `[]`——省略与
   * 显式 `[]` 的下游语义不同：validateModel 成员实现与否（构造器摘除判定）；
   * listModels 上 dynamic:false 的显式 `[]` 走 buildEmptyModelsHint（显式空清单），
   * 省略走 buildCoreAlignedHint（无枚举情形）——填充会让该区分不可达。
   */
  modelCatalog?: { dynamic: boolean; models: ModelCatalogEntry[] } | null;
  /**
   * manifest `modelTranslation`（[engine-ref-translation D5] 2026-10-16）：静态跨引擎
   * 翻译表声明（pi 词汇 provider 段 → 本引擎原生 provider 段）。缺省 undefined =
   * 无翻译面——构造器据此摘除 translateModelRef 成员（消费方按缺席语义降级 +
   * 生效回执 warn）。声明表与 in-process 引擎类代码表由对账锁步单测绑定。
   */
  modelTranslation?: Record<string, string>;
  /**
   * manifest `taiji.subagentEngine.processModel`（U0 / 设计 §3.3 决策 3）：宿主实例
   * 管理分流判据（per-window → 窗口作用域实例；shared-service → registry 单例）。
   * 缺省 undefined = 解析层缺省 'per-window'（轻壳是常态）。RemoteEngine 自身不消费
   * 本字段（引擎实例行为与形态无关——形态是宿主管理侧），承载仅为与 registry 的
   * EngineManifestSnapshot 结构闭包一致（漂移由 typecheck 期同形约束承载）。
   */
  processModel?: "per-window" | "shared-service";
}

export interface RemoteEngineOptions {
  engineId: string;
  client: EngineClient;
  manifest: RemoteEngineManifestSnapshot;
  /** 引擎数据根（协议 read.dataDir 必填：存量池时代相对 dbPath 定位需要它）。 */
  dataDir: string;
  hostKind: string;
  hostVersion?: string;
  /** L3 显式配置 engines.<id>.config（initialize.engineConfig 透传；EngineClient 消费）。 */
  engineConfig?: Record<string, string>;
}

/**
 * cli 形态 EnginePort。构造同步、不 throw（缺包/坏包不在构造期报——descriptor
 * 首次使用才解析，设计 §3.5.3 代理形态）；真正的失败发生在首次协议调用。
 */
export class RemoteEngine implements EnginePort {
  readonly id: string;

  private readonly opts: RemoteEngineOptions;

  constructor(opts: RemoteEngineOptions) {
    this.opts = opts;
    this.id = opts.engineId;
    if (opts.manifest.modelCatalog === undefined || opts.manifest.modelCatalog === null) {
      // 同步成员形态映射（必写死）：manifest 省略 modelCatalog → validateModel 成员
      // **不实现**（消费方 model-validation.ts:115/:224 两处判定点
      // `typeof engine.validateModel !== "function"` → 跳过校验恒放行）。实例 own
      // property 置 undefined 遮蔽原型方法——
      // typeof engine.validateModel === "undefined"。
      (this as { validateModel?: unknown }).validateModel = undefined;
    }
    if (opts.manifest.capabilities.setModel !== "native") {
      // [subagent-model-switch §7.3] setModel 成员同款形态映射：manifest setModel 位
      // 非 'native'（含缺省 undefined = unsupported）→ 成员**不实现**——消费方
      // （U2 编排发送前预检）以 `typeof engine.setModel === "function"` 统一探测，
      // 位不支持即转覆盖记录路径，不经协议把 engine_protocol_unknown_method 原样
      // 抛给用户（capabilities 注释的消费点登记）。
      (this as { setModel?: unknown }).setModel = undefined;
    }
    if (opts.manifest.capabilities.steer !== "native") {
      // [subagent-message-steer] steer 成员同款形态映射：manifest steer 位非
      // 'native'（含缺省 undefined = unsupported）→ 成员**不实现**——消费方
      // （chat 域 steerBusyRound 发送前预检）以 capabilities().steer 位 + 成员探测，
      // 位不支持即承诺留守（回合边界送达），不经协议把未知方法错误抛进受理链。
      (this as { steer?: unknown }).steer = undefined;
    }
    if (opts.manifest.modelTranslation === undefined || opts.manifest.modelTranslation === null) {
      // [engine-ref-translation D5] translateModelRef 成员同款形态映射：manifest 无
      // modelTranslation 声明（null 合法等价省略，同 modelCatalog 三态）→ 成员
      // **不实现**——消费方
      // （resolveEngineModelWithTranslation）以 `route.engine.translateModelRef !==
      // undefined` 探测：缺席 = 翻译恒等透传 + 生效回执 warn（部署形态翻译面缺席
      // 不再静默——2026-10-16 修复：staged 引擎经 cli descriptor 装载时，此前
      // RemoteEngine 未实装本成员且无任何信号，偏好层死值直穿引擎侧炸
      // model_not_available，修复语义在部署形态整体失效）。
      (this as { translateModelRef?: unknown }).translateModelRef = undefined;
    }
  }

  /**
   * [engine-ref-translation D5] 翻译面（manifest 声明表查表改写，同步无协议）。
   * 查表语义（含自有属性判定）在 client/manifest-lookup.ts 单点实装；声明表
   * 缺席时本成员已在构造器摘除（见构造器注释）。
   */
  translateModelRef(modelRef: string): string {
    const table = this.opts.manifest.modelTranslation;
    // 运行时窄化替代 as 断言（S-15）：null 形态构造器已摘除本成员，此处兜住
    // 窄化缺口——缺席按翻译面恒等透传语义处理，不把 undefined/null 炸进查表。
    if (table === undefined || table === null) return modelRef;
    return translateByTable(table, modelRef);
  }

  /** 直读 manifest 注册期快照（无缓存——每次调用同值，快照不可变）。 */
  capabilities(): EngineCapabilities {
    return this.opts.manifest.capabilities;
  }

  /**
   * manifest 注册期静态快照读取（同步面，永不触碰连接——EnginePort.listModels union
   * 的同步分支数据源）。四态映射单一权威源 = port.ts staticModelListOf（registry
   * readOnlyEngineProxy 代理面共用同一映射，防止双实现漂移）；四态语义逐条见彼处
   * 注释（B1 缺陷根因形态：dynamic:true+[] 不得映射为 []——「no credentialed
   * models」误导文案会让模型错误拒绝派发）。
   */
  listModelsFromManifest(): Array<{ id: string; name?: string }> | null {
    return staticModelListOf(this.opts.manifest.modelCatalog);
  }

  /**
   * [listModels 异步面 2026-10-25] union 混合门面（本体 = client/list-models-face.ts
   * remoteListModelsFace）：静态快照可枚举 → 同步返回（同步消费方经 syncEngineModelList
   * 窄化保形）；无静态枚举（省略 / null / dynamic:true+[]——zcode/pi manifest 均此
   * 占位形态）→ 协议 listModels 帧 async RPC 拿引擎活清单，engineDefaults 偏好层
   * 成员校验（resolveEngineModelWithTranslation → await）由此获得数据源。RPC 失败
   * 原样上浮（放行 + per-engine 一次性 warn 归偏好层消费方）。
   */
  listModels(): Array<{ id: string; name?: string }> | null | Promise<Array<{ id: string; name?: string }> | null> {
    return remoteListModelsFace(this.opts.manifest, this.opts.client);
  }

  /**
   * validateModel 同源 manifest 判定（成员在 catalog 省略时已被构造器摘除）：
   *   命中（id/canonicalRef/alias 全等）→ {canonicalRef: entry.canonicalRef ?? entry.id}；
   *   未命中且 dynamic:false → throw engine_model_unknown（同步拒，子代理不创建）；
   *   未命中且 dynamic:true → 放行，返回原样 ref（运行期以引擎为权威
   *   engine_model_mismatch；无斜杠 ref 的 core 侧拆分 = 契约变更④，归 W3）。
   * modelRef（未裁决词形，EngineModelSelectorInput——字符串边界入口的裁决见
   * EnginePort.validateModel 注释）undefined（查引擎缺省）对静态目录恒属未命中：
   * dynamic:true 放行回空串（缺省模型无静态 canonical 形态，运行期自证）；
   * dynamic:false 同步拒。
   */
  validateModel(modelRef: EngineModelSelectorInput): { canonicalRef: string } {
    const catalog = this.opts.manifest.modelCatalog;
    if (!catalog || modelRef === undefined || modelRef.trim() === "") {
      if (catalog?.dynamic === false) {
        throw new EngineSdkError(
          "engine_model_unknown",
          `engine '${this.id}' declares a static model catalog (dynamic:false) and has no engine-default entry; `
            + "an explicit `model` ref from the catalog is required.",
          "Retry with an exact model id from the engine's model list (engine listModels), or declare "
            + "the engine-default entry in the manifest modelCatalog.",
        );
      }
      return { canonicalRef: modelRef ?? "" };
    }
    const entry = matchCatalogEntry(catalog.models, modelRef);
    if (entry !== undefined) {
      return { canonicalRef: entry.canonicalRef ?? entry.id };
    }
    if (catalog.dynamic === false) {
      throw new EngineSdkError(
        "engine_model_unknown",
        `model '${modelRef}' is not in engine '${this.id}' static model catalog (dynamic:false)`,
        "Retry with an exact model id from the engine's model list (engine listModels), "
          + "or fix the manifest modelCatalog / upgrade the engine package.",
      );
    }
    return { canonicalRef: modelRef };
  }

  /**
   * 协议 probe。probeOpts.mainSessionId（DC-12）：service 层注入的权威根——probe 与
   * 后续 run 命中同一 (socket, root) 共享连接（双连接 = runtime 双 spawn + rebind 的
   * 3s close grace 等待）；缺席时由 runtime transport 以 control env 的 spawn 期值
   * 回落（嵌套宿主 env 已是真根，首层 create 路径可能是 temp id）。
   */
  async probe(probeOpts?: { force?: boolean; mainSessionId?: string }): Promise<ProbeReport> {
    await this.opts.client.ensureConnected(
      probeOpts?.mainSessionId !== undefined && probeOpts.mainSessionId.length > 0
        ? { mainSessionId: probeOpts.mainSessionId }
        : undefined,
    );
    const report = (await this.opts.client.request("probe", {
      force: probeOpts?.force ?? false,
    })) as SdkProbeReport;
    return report;
  }

  /**
   * [subagent-model-switch §7.3] setModel 协议映射（EngineClient.setModel 类型化面，
   * cancelRun 同族控制范围单请求）。错误分型经协议 error 帧原样上浮（EngineSdkError
   * code 保留：三型失败 + engine_run_not_active 无活进程形态——消费方按 §7.2 处置表
   * 分派）。非 native 引擎的本成员已在构造器摘除（见构造器注释）；位 native 的调用
   * 若引擎侧漂移未实装，由引擎 server 的 setModel 分发行结构化拒。
   *
   * 无参 ensureConnected：setModel 作用于活 run（连接已按 run 锚定的权威根打开），
   * 与 read 同理不受 DC-12 双连接窗口影响。
   */
  async setModel(params: SetModelParams): Promise<SetModelResult> {
    await this.opts.client.ensureConnected();
    return this.opts.client.setModel(params);
  }

  /**
   * [subagent-message-steer] steer 协议映射（EngineClient.steer 类型化面，setModel
   * 同族控制范围单请求）。非 native 引擎的本成员已在构造器摘除（见构造器注释）；
   * 位 native 的调用若引擎侧漂移未实装，由引擎 server 的 steer 分发行结构化拒。
   *
   * 无参 ensureConnected：steer 作用于活 run（连接已按 run 锚定的权威根打开），
   * 与 setModel/read 同理不受 DC-12 双连接窗口影响。
   */
  async steer(params: SteerParams): Promise<SteerResult> {
    await this.opts.client.ensureConnected();
    return this.opts.client.steer(params);
  }

  /**
   * 协议 run 映射。task 收窄为引擎侧子集（model/cwd 改挂 run.params.ctx，协议层
   * 单列——SDK AgentCallOpts 注释的字段裁决；schema 本体经
   * wire task.schema 单字段承载，PI_WORKFLOW_SCHEMA env 由引擎侧派生——H1 schema
   * 传输归位）；事件经 run 作用域
   * 路由分发（event 通知 / streamDelta）；abort → cancel
   * 帧（收敛由 run 应答/引擎死亡退出链两路事件承载——见 wireAbortSignal 注释）。
   * 运行中失败
   * 不 reject——合成 error outcome + 正常
   * handle 返回（EnginePort 契约：子代理必须收尾）；run 帧发出前的失败（连接/握手）
   * reject。childSpawned/childStateChanged 镜像归 EngineClient（协议形态无
   * ChildProcess 实例，ctx.onChildSpawned 不调用——W6 起生命周期谓词读镜像）。
   */
  async run(task: AgentCallOpts, ctx: EngineRunContext): Promise<EngineRunResult> {
    // [B-U-1] 根会话权威 = per-run ctx（EngineRunContext.mainSessionId）→ engine_open
    // 归属键；不能依赖 control env 的 spawn 期 temp id（create 路径 rekey 不更新
    // 已 spawn 的 pi env，会致 live 流/流状态拉取双失效，且遮蔽嵌套身份根）。
    // [S-10] subagentId = 子代理锚（续聊回合沿用原子代理）→ launch.subagentId（channel
    // 树父链挂点），与引擎侧 buildRunIdentityParams 同源。
    await this.opts.client.ensureConnected({
      ...(ctx.mainSessionId !== undefined && ctx.mainSessionId.length > 0
        ? { mainSessionId: ctx.mainSessionId }
        : {}),
      subagentId: ctx.resume?.subagentId ?? ctx.subagentId,
    });

    // [W3 契约⑤ run 期接线] gate 位方向判定②：同步部分 assertTaskShapeSupported 读
    // manifest 拦「少声明」；「多声明」（manifest 声明可用、引擎实态不符）gate 同步部分
    // 读不到，由握手应答发现——manifest 快照 vs initialize 应答 capabilities 逐 gate
    // 位对照（common/capability-gate），命中抛 engine_capability_mismatch：本处位于
    // run 帧发出前 → prepare 期失败 reject、不产生 handle，上层 executeViaEngine 经
    // finalizeFailed → Step 3b cleanupWorktreeIfBound 清理 run 前已建的前置副作用。
    // 每次 run 都对照（纯内存比较，幂等）：崩溃重建重新握手后应答变化也能在下一 run
    // 发现。非 gate 位不一致不进此判定（诊断范围 warnOnManifestDiagnostics 已留痕）。
    const answeredCaps = this.opts.client.getInitializeDiagnostics()?.capabilities;
    if (answeredCaps !== undefined) {
      assertGateCapabilitiesMatched(this.id, this.opts.manifest.capabilities, answeredCaps);
    }

    // [B5 泛词消歧 A8] wire 寻址键 = record id（sa-*）：局部名 subagentId 与
    // wire 字面量 runId 区隔（键位镜像一致性——wire 帧键冻结 B0-13b）。
    const subagentId = ctx.subagentId;
    const runParams = buildRunParams(task, ctx, subagentId);

    const route = buildRunRouteHandlers(ctx);
    const unregister = this.opts.client.registerRunRoute(subagentId, route);

    // abort 分级：cancel 帧发出即返回受理结果；run 终态收敛由 run 应答本身承载
    //（引擎正常停回合返回 / 引擎死亡经退出链以 engine_crashed reject——由下方 catch
    // 合成 abort 终态）。进程回收归资源归属链——per-window 引擎随窗口收尾 dispose
    //（薄壳死 = 孙进程同进程组连带收割），shared-service 引擎 stall 出声不杀
    //（dispose 对其是宿主停机/引擎退役语义，ADR-0047 静默 ≠ 卡死）。
    const abort = wireAbortSignal(this.opts.client, subagentId, ctx);

    try {
      // wire 载荷收窄（帧 result unknown → 协议 EngineRunWireResult 形态）；SDK → core 结构
      // 兼容由 implements EnginePort 在 typecheck 期互证。
      const wireResult = (await this.opts.client.request("run", runParams)) as {
        handle: SdkEngineHandleData;
        outcome: SdkAgentOutcome;
      };
      return { handle: { data: wireResult.handle }, outcome: wireResult.outcome };
    } catch (err) {
      if (abort.isCancelSent()) {
        // cancel 后未收敛或引擎在 abort 期间报错：合成 abort 终态，不 reject
        //（exitCode null = 被信号杀死，回收链判据）。
        //
        // [时序窗登记（S1 验收实测修订）] 本合成 outcome 携 error + exitCode null，且
        // 其到达消费方的时间由 pi 停回合收敛链决定：SIGTERM → trap-flush → 退出实测
        // 可达 15s（收敛 30s 兜底窗内为**常态路径**，非窄窗）。原「CAS 恒先行、窗极窄」
        // 断言在 cancel → 用户 message resume 场景不成立：cancelBackground 的 settle
        // 不再终态化子代理（idle + interrupted，可随时 resume），15s 窗口内 message
        // 即把 status 翻回 running——本 outcome 到达时 status 检查失守，须由
        // Continuation 侧回合身份校验（activeRunId）丢弃迟到应答（S1 P1 修复②，
        // conversation-continuation.ts dispatchTurnAsync handlers）。
        return {
          handle: { data: this.synthesizeHandle(ctx) },
          outcome: abortedRunOutcome(this.id, subagentId, err),
        };
      }
      if (isTransientRunFailure(err)) {
        // 运行中失败（引擎崩溃 / 数据范围故障）：合成 error outcome + 正常 handle。
        return {
          handle: { data: this.synthesizeHandle(ctx) },
          outcome: transientRunOutcome(this.id, err),
        };
      }
      throw err; // prepare 期失败（连接/握手/model 拒）——进程创建前 reject，不产生 handle
    } finally {
      abort.dispose();
      unregister();
    }
  }

  /**
   * 协议 read（dataDir 必填——引擎数据根，构造注入）。无参 ensureConnected：连接
   * 归属键沿用 run 锚定的权威值（requestedMainSessionId——run 后调用恒安全；DC-12
   * 的双连接只发生在「probe 以 env temp 根先建连」的首回合窗口）。
   */
  async read(handle: EngineHandle): Promise<SessionView> {
    await this.opts.client.ensureConnected();
    const view = (await this.opts.client.request("read", {
      handle: handle.data,
      dataDir: this.opts.dataDir,
    })) as SdkSessionView;
    return view;
  }

  /** 协议 dispose（幂等）→ EngineClient 停机清理（镜像置死 + pidfile + 按进程组终止兜底）。 */
  async dispose(): Promise<void> {
    await this.opts.client.dispose();
  }

  /** 运行中失败的合成 handle：优先携带宿主已确定的 sessionFile（ctx.sessionFile），缺省空 sessionRef。 */
  private synthesizeHandle(ctx: EngineRunContext): EngineHandleData {
    const diag = this.opts.client.getInitializeDiagnostics();
    return {
      v: 1,
      engineId: this.id,
      sessionRef: ctx.sessionFile !== undefined ? { sessionFile: ctx.sessionFile } : {},
      engineVersion: diag?.engineVersion,
      adapterVersion: diag?.adapterVersion ?? `remote-engine/${this.id}`,
    };
  }
}

/**
 * 运行中失败（合成 outcome）vs prepare 期失败（reject）的分界：EngineSdkError 的
 * run 期瞬态码由「run 帧已发出后的进程死亡/链路故障/通道终局」产生；其余
 *（engine_protocol_mismatch、engine_model_*、未知错误）按 prepare 期失败上抛
 *（调用方分诊）。进程被按进程组终止引发的 stdin 写失败同属 engine_crashed
 *（engine-client.request 统一包装）。
 *
 * [m-core-2] 集合补齐 runtime transport 在 run 期可能出现的四条码：
 *   - engine_transport_lost（control 连接中途丢失）；
 *   - engine_frame_too_large / engine_backpressure_overflow（帧/队列超限，通道终局）；
 *   - unknown_channel（通道已不存在，连接仍活）。
 * 与 prepare 期同码的区分不在码表而在位置：`ensureConnected`/握手在 run() 的 try
 * 之外，prepare 期抛这些码仍走 reject，不会落入本判定。
 */
const RUN_PHASE_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "engine_crashed",
  "engine_request_timeout",
  "engine_handshake_timeout",
  "engine_transport_lost",
  "engine_frame_too_large",
  "engine_backpressure_overflow",
  "unknown_channel",
]);

function isTransientRunFailure(err: unknown): boolean {
  if (!(err instanceof EngineSdkError)) return false;
  return RUN_PHASE_TRANSIENT_CODES.has(err.code);
}

/** run 帧 wire 载荷（EngineClient.request("run") 入参形态）。 */
interface WireRunParams {
  /** wire 帧键 runId 冻结（B0-13b）；值 = record id。 */
  runId: string;
  task: SdkAgentCallOpts;
  ctx: {
    cwd?: string;
    model: string | undefined;
    ctxModel: string | undefined;
    streamMode: "stream" | undefined;
    mainSessionId?: string;
    /** [Option C] 恒有值（宿主注入 ?? 同源 env 推导）——与 mainSessionId 的
     * "undefined 不上 wire" 不同，本字段派生恒产出字符串。 */
    sessionDir: string;
    /** 宿主派发时已确定的 subagent session 文件绝对路径（fresh run --session 显式路径；
     * undefined 不上 wire，协议 additive）。 */
    sessionFile?: string;
    /** [D2 扩展加载显式化] 孙进程显式加载的扩展路径集（HostServices 端口取值；
     * 宿主未实现端口 = undefined 不上 wire）。 */
    extensionPaths?: string[];
  };
  resume?: NonNullable<EngineRunContext["resume"]>;
}

// pi 壳宿主进程内贯穿的 env（子进程身份贯穿，session-baselines 同 env 同值）：
// PI_SUBAGENT_MAIN_SESSION_ID——真 ROOT 的 session id（嵌套 subagent 场景宿主 spawn
// 子进程时注入）。[session-store-layout-inversion D2/D3] session 目录分区键 =
// mainSessionId，deriveHostSubagentSessionDir 缺省推导从它取分区键（主路径 =
// run ctx.mainSessionId 编排层注入，见 buildRunParams）。
const PI_ROOT_SESSION_ID_ENV = "PI_SUBAGENT_MAIN_SESSION_ID";

/**
 * [Option C 协议化] 宿主权威 subagent session 目录（Gate B S6 修复）：env 通道缺省
 * 推导——嵌套派发（子进程内再派发）时 ctx.mainSessionId 缺席的 fallback，从贯穿 env
 * 取分区键（session-store-layout-inversion 后布局 = `<root>/<rootSid>/subagents/
 * sessions/`，path-encoding.ts 宿主单一权威推导）。每次调用重新解析（env 读取零
 * 成本，不缓存防测试/宿主切换读旧值，对齐 common/data-dir.ts getEngineDataDir 惯例）。
 * env 缺失 = 非 pi 宿主进程内无 session 绑定的异常调用——fail-fast（目录分不出
 * 会话树即写错树，静默缺省比响亮更危险）。
 */
function deriveHostSubagentSessionDir(): string {
  const envRoot = process.env[PI_ROOT_SESSION_ID_ENV];
  if (envRoot === undefined || envRoot === "") {
    throw new Error(
      "[remote-engine] subagent sessionDir derivation failed: no PI_SUBAGENT_MAIN_SESSION_ID env " +
        "(host process without session binding) and run ctx.mainSessionId absent. " +
        "Recovery: the dispatcher injects ctx.mainSessionId after session_start — check the run is dispatched inside an active session.",
    );
  }
  return getSubagentSessionDir(envRoot);
}

/**
 * [D2 扩展加载显式化] HostServices.extensionPaths 端口取值（每次 run 现取——
 * P-C2 惰性求值，扫描/注册期早于 configureCore 的坑不在此复现：buildRunParams
 * 只在 run 派发时执行）。返回 wire 展开形态（undefined = 端口缺席，不挂键）。
 */
function hostExtensionPaths(): { extensionPaths: string[] } | undefined {
  const paths = getHostServices().extensionPaths?.();
  return paths !== undefined ? { extensionPaths: paths } : undefined;
}

/**
 * run 帧 wire 载荷构建。协议 ctx 承载（EngineRunContext 字段映射表）：cwd 取任务声明值
 * （有值才上 wire——缺省不上，引擎侧回退自身进程 cwd；worktree 隔离路径由
 * taskSpecWithModel 合流后必有值）；ctxModel 映射 canonical 词形（provider/id，
 * ModelInfo 字段裁决）。
 * [H1 U6] 会话形态参数直传（EngineRunContext.resume → run.params.resume；结构由
 * EngineRunContext.resume 注释与 SDK RunResumeParams 的 implements 互证承载）。一次性回合
 * ctx.resume === undefined → wire 上不出现该键（协议 additive 语义）。
 */
function buildRunParams(task: AgentCallOpts, ctx: EngineRunContext, subagentId: string): WireRunParams {
  const ctxModelRef = ctx.ctxModel ? `${ctx.ctxModel.provider}/${ctx.ctxModel.id}` : undefined;
  return {
    runId: subagentId,
    task: toSdkTaskSubset(task),
    ctx: {
      // cwd 有值才上 wire（additive，与 mainSessionId 同写法）——引擎侧 task.cwd
      // undefined 时回退进程 cwd，与「core 进程 cwd 兜底上 wire」的旧行为相比不
      // 改变无 worktree/无显式 cwd 任务的落点。
      ...(task.cwd !== undefined ? { cwd: task.cwd } : {}),
      model: task.model,
      ctxModel: ctxModelRef,
      streamMode: ctx.stream !== undefined ? ("stream" as const) : undefined,
      // [F6] 根 session id（engine_open 归属键权威源）——undefined 不上 wire
      //（additive 语义，与顶层 chat 参数同写法）。
      ...(ctx.mainSessionId !== undefined ? { mainSessionId: ctx.mainSessionId } : {}),
      // [no-ask 孙进程快照] 全托管派发时刻快照上行（引擎写任务子进程 env
      // TAIJI_AGENT_NO_ASK=1；undefined/false 不上 wire，协议 additive）。
      ...(ctx.noAsk !== undefined ? { noAsk: ctx.noAsk } : {}),
      ...(ctx.hostBridgeRequired === true ? { hostBridgeRequired: true } : {}),
      // [Option C 协议化] 权威 subagent session 目录（Gate B S6）：宿主注入值优先，
      // 缺省同源 env 推导（deriveHostSubagentSessionDir）——恒有值恒上 wire，引擎
      // 据此组装 --session-dir 不自推导（引擎本地推导降级 [LEGACY] fallback）。
      sessionDir:
        ctx.sessionDir ??
        (ctx.mainSessionId !== undefined && ctx.mainSessionId !== ""
          ? getSubagentSessionDir(ctx.mainSessionId)
          : deriveHostSubagentSessionDir()),
      // 宿主派发时已确定的 session 文件绝对路径（record.sessionFile）：pi 引擎 fresh run
      // 据此组装 --session <path>，发起即知 sessionFile；undefined 不上 wire。
      ...(ctx.sessionFile !== undefined ? { sessionFile: ctx.sessionFile } : {}),
      // [D2 扩展加载显式化] 孙进程扩展路径集走 HostServices 端口（per-host 常量，
      // 不经 per-run 载荷）：pi 壳双形态注入（taiji 宿主 argv 白名单 / 独立 peerDep
      // 回退）。端口缺席（zsw 壳 / 未配置）= undefined 不上 wire（协议 additive）；
      // 在场时空数组也上 wire（显式「无扩展」，引擎侧不拼 --extension）。
      ...(hostExtensionPaths() ?? {}),
    },
    ...(ctx.resume !== undefined ? { resume: ctx.resume } : {}),
  };
}

/** run 作用域事件路由（event / streamDelta）。 */
function buildRunRouteHandlers(ctx: EngineRunContext): RunRoute {
  return {
    onEvent: (event) => ctx.onEvent?.(event as Parameters<NonNullable<EngineRunContext["onEvent"]>>[0]),
    onStreamDelta: (delta) => ctx.stream?.onDelta(delta),
  };
}

// ============================================================
// abort 接线与回收形态（ADR-0079 窗口资源模型——时间收敛窗已删后的残形）
// ============================================================

/**
 * [裁决登记（ADR-0079 决策 6 D1/D3/D8）] abort 路径的回收形态——「合成终态 + 按载体
 * 回收」，定点杀链（镜像 subagentId 过滤逐 pid 杀）随共享薄壳形态一并退役：
 *
 * | # | 触发范围 | 行为 |
 * |---|--------|------|
 * | ① | cancel 帧受理后 run 未收敛（wireAbortSignal） | 引擎停回合应答 / 引擎死亡退出链（engine_crashed reject）两路事件驱动收敛；捕获路径合成 abort 终态（子代理必须收尾）；进程回收归资源归属链——per-window 引擎随窗口收尾 dispose（finalizeRun / 回合 idle 收尾 / cancel 打断面补释；薄壳死 = 孙进程同进程组连带收割），shared-service 引擎 stall 出声不回收 |
 * | — | dispose 通道（宿主停机 / 引擎退役语义） | engine-client.ts dispose（dispose 帧 → 按进程组终止兜底）——窗口收尾与引擎退役的共用回收通道，按进程组终止语义保留（停机时引擎本就该全灭） |
 *
 * shared-service 降级出口（①的 zcode 分支）：不杀任何进程、不触发任何 dispose
 * ——stall warn 出声（ADR-0047 静默 ≠ 卡死：活跃产出不得判死，无进展的判定由
 * 任务级无进展检测承载，core 不在回收路径上另开通知侧）。
 */

/**
 * abort 接线的运行态句柄（isCancelSent 供 run catch 分支分诊；dispose 归 finally）。
 * 原「cancel 帧 → 收敛窗超时本地合成终态」的时间收敛面已删：收敛事实源 = run 应答
 *（引擎停回合正常返回）或引擎死亡（退出链 reject with engine_crashed）。
 */
interface AbortWiring {
  isCancelSent(): boolean;
  dispose(): void;
}

/**
 * abort 接线：signal abort → cancel 帧（受理失败 debug 留痕——run 应答收敛由引擎
 * 退出链兜底）。dispose 在 run 终态（finally）摘 listener。
 */
function wireAbortSignal(
  client: EngineClient,
  subagentId: string,
  ctx: EngineRunContext,
): AbortWiring {
  let cancelSent = false;
  const onAbort = (): void => {
    if (cancelSent) return;
    cancelSent = true;
    void client.cancelRun(subagentId, "abort").catch(() => {
      // 受理失败：引擎死亡场景由退出链统一收口（run 请求 reject → catch 合成 abort
      // 终态）；引擎存活但不受理的形态由协议 error 帧原样 reject，同路径收口。
    });
  };
  if (ctx.signal !== undefined) {
    if (ctx.signal.aborted) onAbort();
    else ctx.signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    isCancelSent: () => cancelSent,
    dispose: () => {
      if (ctx.signal !== undefined) ctx.signal.removeEventListener("abort", onAbort);
    },
  };
}

/** abort 期合成 outcome（exitCode null = 被信号杀死，回收链判据）。 */
function abortedRunOutcome(engineId: string, subagentId: string, err: unknown): SdkAgentOutcome {
  return {
    content: "",
    error: `engine_run_failed: run ${subagentId} aborted before terminal answer${
      err instanceof Error ? ` (${err.message})` : ""
    }`,
    exitCode: null,
    engineId,
  };
}

/** 运行中失败合成 outcome（引擎崩溃 / 数据范围故障）。 */
function transientRunOutcome(engineId: string, err: unknown): SdkAgentOutcome {
  return {
    content: "",
    error: err instanceof Error ? err.message : String(err),
    exitCode: null,
    engineId,
  };
}

/** core AgentCallOpts → SDK 引擎侧子集（宿主自持字段不透传，SDK 契约类型注释裁决）。 */
function toSdkTaskSubset(task: AgentCallOpts): SdkAgentCallOpts {
  return {
    prompt: task.prompt,
    schema: task.schema,
    thinkingLevel: task.thinkingLevel,
    scene: task.scene,
    maxTurns: task.maxTurns,
    graceTurns: task.graceTurns,
    skill: task.skill,
    skillPath: task.skillPath,
    description: task.description,
    agent: task.agent,
    appendSystemPrompt: task.appendSystemPrompt,
    fork: task.fork,
    // fork-from 源（fork-from 回合 --fork 的协议载体，W3 断链修复）：host-task-spec
    // 已把 ExecuteOptions.forkFromSessionFile 改名为 task.forkSource，此处同名透传。
    // 缺省 undefined 不落 wire（JSON 序列化丢弃，与相邻可选字段同语义）。
    forkSource: task.forkSource,
    worktree: task.worktree,
  };
}
