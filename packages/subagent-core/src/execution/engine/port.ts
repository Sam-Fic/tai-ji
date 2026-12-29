// src/execution/engine/port.ts
//
// EnginePort 接口（P1）。本文件是 EnginePort 完整签名的可编码落地契约层，后续 wave（公共降级层
// P2 / zcode 引擎 P3 / 配置路由 P4）以本接口为实现契约，字段级变更先改本文件签名再改实现。
//
// 字段级扩展登记（接上文纪律——先改设计文档再扩接口）：
//   - [R1 已实施 2026-08-30] EnginePort.dispose?()——引擎停机路径。权威源：
//     docs/architecture/zcode-engine-appserver-resident.md §3.3 D6 / §3.4 不变量 4。
//   - [R4 已实施 2026-08-30] EngineRunContext.onHandleReady——运行中句柄回填通道
//     （同设计 §3.4 不变量 3：sessionRef 在 create 应答后经本回调送达编排层）。
//     [池抽象降级 2026-09-13] 原 EngineRunContext.poolKey 字段与 onPoolResolved 回调已删
//     （两引擎无池化实现，运行日志固定落 engines/<id>/shared/，历史头部叙述见 git）。
//     [handleReady 退役] onHandleReady 已删除：pi 由宿主派发即生成 sessionFile（ctx.sessionFile
//     → --session 显式路径）；zcode 锚经 run 应答 handle.data.sessionRef 在回合末回填。
//   - [u-h2 已实施 2026-09-05] EnginePort.validateModel?()——派发同步期 model 校验侧
//     （设计定案 D2-2）。
//   - [u7a 已删除 2026-09-13 oe-audit] EnginePort.inFlightSnapshot?()——引擎在途只读
//     快照侧自交付起 runtime 进程内零接线（引擎池活在 pi 进程），四段零调用链连同
//     zcode 实现一并删除；引擎宿主迁入 runtime 侧时按 git 历史恢复。原设计权威源：
//     docs/architecture/crash-forensics-and-watchdog.md §3.3 D5（zcode 侧注记）。
//   - [已删除 2026-09-23 oe-audit] EngineRunContext.onChildSpawned?——ChildProcess 全句柄注册
//     钩子零生产调用（引擎注册表只装 cli descriptor，RemoteEngine 不经协议传进程句柄；
//     引擎侧唯一数据消费者只读 pid/killed 窄载荷），三处宿主侧死注册一并删除。生命周期
//     谓词自 W6 起读协议镜像（childSpawned/childStateChanged，EngineClient）。
//   - [subagent-model-switch 已实施 2026-10-06] EnginePort.setModel?——执行中模型热切换
//     可选能力部分（设计 §7.3；manifest capabilities.setModel = 'native' 条件实现，成员摘除
//     形态同 validateModel）。错误分型值域 = SDK setModel 域词表（三型失败 + 无活进程码）。
//
// 三个能力侧（D1；[H1 U6] interact 面已随 chat 域退役删除——续聊统一为新 run + resume）：
//   run        —— 主语义：一次性 fire-to-completion 任务执行（会话形态续聊回合同走 run，
//                 resume 锚点经 EngineRunContext.resume 携带）；
//   read       —— session 历史读取（D6 三级降级链）；
//   probe      —— 探针（D7：二进制存在/版本解析/干跑校验）。
// capabilities() 同步无副作用——「调用前拒绝」（D11 处置三级）的判据。

import type { ModelCatalogEntry, ResumeAnchor } from "@zhushanwen/subagent-engine-sdk";

import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { ModelInfo } from "../assembly/model-resolver.ts";
import type { AgentStreamSink } from "../../shared/agent-stream.ts";
import type { AgentEvent } from "../assembly/types.ts";
import type {
  AgentOutcome,
  EngineCapabilities,
  EngineHandle,
  ProbeReport,
  SessionView,
  SetModelParams,
  SetModelResult,
  SteerParams,
  SteerResult,
} from "./types.ts";

// ============================================================
// EngineRunContext（run 的运行期上下文）
// ============================================================

/**
 * run 的运行期上下文。任务声明（AgentCallOpts，D6 合流后的单一形状）与运行期句柄
 * 分离——signal/ctxModel/onComplete 从 ExecuteOptions 移出（设计 §3.3.5 删字段去向），
 * 因为它们是宿主注入的运行期对象，不属于跨引擎持久化的任务声明。
 *
 * 常驻进程友好（D1）：onEvent 回调式（而非迭代器式）+ AbortSignal——引擎内部换常驻
 * server 实现（未来 driver host）时接口不动。
 */
export interface EngineRunContext {
  /** = record.id（`sa-<uuid>`，生产源 subagent-access.ts 的 sa-${crypto.randomUUID()}）——运行日志文件名。 */
  subagentId: string;
  /**
   * 本次 run 的协议 runId（wire EngineRunParams.runId，由引擎 server 帧入口注入）。
   * Host Bridge 主体 runId 权威源；缺省（直调引擎）undefined，pi 引擎侧 fail-fast。
   * additive：旧宿主不上 wire，zcode 等引擎忽略。
   */
  runId?: string;
  /** abort 分级入口（D1：引擎原生中断 → 公共杀链兜底）。 */
  signal?: AbortSignal;
  /** 事件流出口（host 消费后统一落运行日志，D6 第②级）。 */
  onEvent?: (event: AgentEvent) => void;
  /**
   * model 解析第三层兜底（现有 D-008 语义不变）——**pi 链路专属兜底**：经
   * taskSpecToExecuteOptions → resolveModel 第三层消费（PiEngine 直通）。自带
   * provider 体系与缺省模型的引擎（如 zcode：requested > 引擎缺省常量链）按自身
   * 默认链解析，不消费本字段（zcode 侧在「ctx 有模型但被忽略」时出声留痕，
   * zcode-engine.warnIgnoredCtxModel）。
   */
  ctxModel?: ModelInfo;
  /**
   * text_delta streaming 通道（宿主侧 UI widget）。与 onEvent 平行的 text_delta 出口：
   * background 路径 onEvent=undefined 但流式仍需送达（双通道互斥设计，见 session-runner
   * agentEvent 出口注释）。pi 回填期承载 AgentRunner port 的 stream 透传（行为零变化），
   * 语义上是宿主设施而非引擎专有——未来引擎的 text_delta 同样可走此通道。
   */
  stream?: AgentStreamSink;
  /**
   * [F6] 根 session id（SubagentService.mainSessionId 注入）——pi 引擎 engine_open 归属键
   * SESSION_ID 的权威来源（经 wire ctx.mainSessionId → server 还原 → SpawnRunParams
   * → buildChildEnv）。刻意走 per-run ctx 而非 EngineClient 的进程级 env：客户端按
   * 引擎缓存为惰性单例，进程级 env 在 pi fork 换 sessionId 后会陈旧；per-run ctx 恒
   * 新鲜，且与 RECORD_ID 已有的 per-run 形态一致。additive：undefined/null/空串不
   * 上 wire，zcode 等引擎忽略。
   */
  mainSessionId?: string;
  /**
   * [Option C 协议化] 权威 subagent session 目录（getSubagentSessionDir(agentDir,
   * rootCwd) 宿主推导值）——经 wire ctx.sessionDir 送达 pi 引擎组装 `--session-dir`。
   * 生产注入方 = RemoteEngine（cli 形态引擎的唯一宿主侧适配点，env 同源推导，见
   * remote-engine buildRunParams）；编排层显式注入（ctx.sessionDir 有值）时优先于
   * RemoteEngine 自推导。zcode 等不消费 session 目录的引擎忽略本字段。编排层可
   * 不注入；RemoteEngine 缺省以同源 env 推导值补齐后恒上 wire；[LEGACY] fallback
   * 仅旧宿主/独立运行引擎形态可达。
   */
  sessionDir?: string;
  /**
   * 宿主派发时已确定的 subagent session 文件绝对路径（record.sessionFile，pi 子代理
   * 创建时即生成）——经 wire ctx.sessionFile 送达 pi 引擎：fresh run（无 resume 锚）
   * 组装 `--session <path>`，使 sessionFile 发起即已知（运行中读取历史可用）。
   * resume 回合仍以 resume 锚的 sessionFile 为准。zcode 等不消费该字段的引擎忽略。
   * additive 可选：undefined 不上 wire。
   */
  sessionFile?: string;
  /**
   * [D4 子代理身份信封] 协议 `run.params.ctx.identity` 的宿主侧值（唯一构造点 =
   * `identityEnvelopeOf`）——引擎据此写任务子进程身份 env 的 slug / startedAt。
   */
  identity?: {
    slug?: string;
    startedAt?: number;
  };
  /**
   * [no-ask 孙进程快照] 全托管模式的派发时刻快照——构造点现读（extension-protocol
   * `isNoAskActive()`，构造即快照），引擎据此写任务子进程 env `TAIJI_AGENT_NO_ASK=1`，
   * 孙进程扩展（goal 禁载 → slot 缺席）经同一谓词回落 env 读法。快照语义 = 派发
   * 时刻：派发后主会话模式变化不回写本 run。additive：false/undefined 不上 wire，
   * 旧引擎忽略未知字段。
   */
  noAsk?: boolean;
  /** [Host Bridge 全量迁移] required 模式：孙 pi 未 READY 不发任务 prompt（协议 ctx.hostBridgeRequired）。 */
  hostBridgeRequired?: boolean;
  /**
   * [W3 v1.x → H1 U6 终态] 会话形态参数（协议 run.params.resume 的 EngineRunContext
   * 承载位，键已随 U6 键切换从 `chat` 泛化为 `resume`）：
   *   - subagentId：core 预建子代理的关联键（引擎据此上报 childSpawned/childStateChanged
   *     的子代理键形态与 handle 锚定）——会话形态回合（message 续聊回合，task.conversation
   *     协议键已随 modeless 波2 删除）必传；
   *   - resume：续聊锚点（record.sessionFile 续写原文件；pi 消费
   *     sessionRef.sessionFile——对照协议化设计前 SpawnResumeOpts.sessionFile 的锚点面）。
   * 类型权威 = SDK RunResumeParams（remote-engine 直传，结构互证由 implements 关系
   * 在 typecheck 期承载）。一次性回合不传，wire 上不出现该键。
   */
  resume?: { subagentId: string; resume?: ResumeAnchor };
}

// ============================================================
// run 返回（handle + outcome）
// ============================================================

/**
 * run 的返回：终态 + 可持久化 handle。
 *
 * handle 语义（设计 §3.3.5 run 错误语义三条）：prepare 期错误（credential_missing /
 * model_not_available / prompt_too_large）在进程创建前 reject、不产生 handle；运行中
 * 失败不 reject——合成 error outcome + 正常 handle 返回（子代理必须收尾）；abort 走
 * 完杀链后同前（exitCode=null + error 含杀链标记）。
 */
export interface EngineRunResult {
  handle: EngineHandle;
  outcome: AgentOutcome;
}

// ============================================================
// EnginePort
// ============================================================

/**
 * subagent 执行引擎的唯一契约点（D1）。core 侧唯一实现 = RemoteEngine（cli 形态引擎的
 * 宿主侧协议适配，engine/registry 只装 cli descriptor）——把本接口成员映射到
 * EngineClient 协议请求；引擎进程内各引擎（pi-subagent-cli / zcode-subagent-cli）实现
 * 各自本地 port-types 同构契约经协议暴露，与 core 契约的结构互证由 implements 关系在
 * typecheck 期承载。上层（工具范围/workflow 引擎/GUI）只消费中立类型，不感知引擎。
 *
 * 贯穿纪律（设计 §3.3.1）：宿主编排——引擎只当单 agent 执行器，六家原生多 agent 机制
 * 一律禁用不依赖。
 */
export interface EnginePort {
  /** 注册表 key（'pi' | 'zcode' | ...）。 */
  readonly id: string;

  /** D3（同步无副作用——调用前拒绝的判据）。 */
  capabilities(): EngineCapabilities;

  /**
   * D7（factory 初始化 + 版本变化检测触发；opts.force 跳过缓存强探）。
   * opts.mainSessionId（DC-12）：调用方注入的权威根——probe 与后续 run 命中同一
   * (socket, root) 共享连接（双连接 = runtime 双 spawn 引擎 + rebind 的 3s close
   * grace 等待）；缺席时 runtime transport 以 control env 的 spawn 期值回落。
   */
  probe(opts?: { force?: boolean; mainSessionId?: string }): Promise<ProbeReport>;

  /** D1 主语义：fire-to-completion。[D6 合流] task = AgentCallOpts（单一任务形状，
   *  原 AgentTaskSpec 已并入——字段裁定见 orchestration/models/types.ts）。会话形态
   *  续聊回合同走本方法（resume 锚点经 ctx.resume 携带，[H1 U6] interact 面退役）。 */
  run(task: AgentCallOpts, ctx: EngineRunContext): Promise<EngineRunResult>;

  /** D6 三级降级链：①引擎原生读取 → ②宿主 event 运行日志（P2）→ ③outcome-only。 */
  read(handle: EngineHandle): Promise<SessionView>;

  /**
   * [U7] 可选能力部分：模型可发现性——引擎自带 provider/model 体系时（如 zcode 的 v2 桌面
   * 登录态），列出当前环境实际可用的模型清单（带凭据校验），供 system prompt 引擎段
   * 与 GUI 引擎选择器消费。返回 null = 无静态枚举情形（省略成员，或清单运行期动态
   * 发现的引擎在静态目录为空时——modelCatalog dynamic:true 且 models:[] 的 RemoteEngine
   * 映射，system prompt 落「与主 agent 模型体系一致」声明段）。
   * engine-neutral：未来引擎（AcpEngine 等）实现本方法即自动获得注入与展示，宿主
   * 侧零改动。
   *
   * [listModels 异步面 2026-10-25] 返回 union：同步面 = manifest 注册期静态快照
   * （引擎进程内实现恒同步；RemoteEngine 静态目录可枚举时同样同步返回——prompt
   * 注入/错误文案等同步消费方经 syncEngineModelList 窄化保形）；异步面 = 协议
   * listModels 帧的活清单（RemoteEngine 无静态枚举的 dynamic 引擎走 async RPC——
   * engineDefaults 偏好层成员校验（resolveEngineModelWithTranslation）await 消费，
   * RPC 失败放行 + per-engine 一次性 warn）。同步上下文消费 Promise 侧按 null 降级
   * （无静态枚举语义，与快照 null 同形态）。
   */
  listModels?(): EngineModelList | Promise<EngineModelList>;

  /**
   * [u-h2 D2-2] 可选能力部分：派发同步期 model 校验（引擎 registry 单源裁决）。实现引擎复用其
   * prepare 期同一校验函数（zcode: resolveZcodeModelRef——同一函数两处消费，canonicalRef
   * 归一化与短名缺省 provider 决策不产生双实现漂移）；校验失败同步 throw（编排层包装为
   * 「引擎与模型不配套」错误，见 engine/model-validation.ts）。
   *
   * modelRef undefined = 查询引擎缺省模型（D2-1：主 agent 的 pi id 不透传给非 pi 引擎，
   * 缺省语义归引擎——zcode 裁决为空串 = create 帧省略 model 键、CLI 自身缺省解析，
   * 2026-09-29 account 体系迁移后不再有可用的 plan 家族兜底 id）。缺席输入的裁决值仅作
   * 诊断呈现，不进留痕；显式 model 经裁决 canonicalRef 盖章（alias 解析产物），
   * 缺席不产生留痕（resolveIdentityForEngine 条件留空，R4/D6-②）。
   * [W3 契约变更④] 协议化后 canonicalRef 允许**无斜杠**形态
   * （引擎原样返回的 ref）——core 侧按 provider=""/id=ref/整串进 name 拆分留痕
   * （splitEngineModelRef 单一权威），不落 "<ref>/" 畸形。
   *
   * 未实现：model 透传，引擎自身 prepare 期校验兜底（现状语义）；pi 不实现（pi 链走
   * 既有三层解析 + assertCanonicalModelRef 裁决，搬迁是大重构，设计 D2-2 不采用②）。
   *
   * [⑦ 模型引用三元组化 · 字符串边界裁决] 本成员的 modelRef 参数**刻意保持字符串**，
   * 是 ModelRef 结构体传导链上保留的两类边界入口之一：
   *   ① 输入域是**未裁决词形**（用户原始串：alias 短名 / 缺省 provider 形态 / 待剥的
   *      `:thinking` 后缀）——解析成 {provider, id} 会伪造 provider 空串的三元组、
   *      丢掉 alias 裁决语义；裁决正是本成员的职责，产物侧才结构体化（裁决产物经
   *      model-validation.ts validateModelForEngine 收敛为 SplitModelRef 三元组，
   *      core 内部不再以裸串穿层）。
   *   ② 跨包镜像侧：SDK `@zhushanwen/subagent-engine-sdk` port-contract 的 EnginePort
   *      同签名镜像 + 协议 validateModel 帧（{modelRef?: string}）同形，签名变更会
   *      波及引擎包实现（清单外）。
   * 输入词形统一用 EngineModelSelectorInput 别名表达（契约派生，禁裸 string 重写）。
   */
  validateModel?(modelRef: EngineModelSelectorInput): { canonicalRef: string };

  /**
   * [engine-ref-translation D1] 可选能力部分：派发期模型 ref 翻译（2026-10-14 用户裁决）。
   *
   * pi 词汇 ref → 引擎原生 ref（zcode 实装：`zai-coding-cn/*` →
   * `account:bigmodel-individual-coding-plan/*`，模型段大小写归一——同一「智谱 GLM
   * coding plan」通道在两个引擎世界的名字互译；其余 provider 两世界 1:1 原样，不在
   * 表内原样透传）。翻译表来源 = manifest `modelTranslation` 静态声明（cli 形态由
   * RemoteEngine 构造期按声明装配本成员，见 EngineManifestSnapshot.modelTranslation
   * 注释；声明缺省 undefined = 引擎无翻译面，本成员摘除）。幂等契约：翻译产物再入
   * 恒等（引擎内 validateModel/run prepare 的同名翻译分支零冲突）。无跨世界等价表
   * 的引擎省略本成员（pi 不实现）。
   *
   * 错误语义：翻译不可达（目标通道缺失 / 模型无等价）同步 throw = 显式失败
   * （首败即停，错误自带恢复指引），禁静默回落、禁伪造兜底。消费点：
   * resolveIdentityForRoute 四层解析后、validateModel 与子代理 stamp 前——子代理/
   * 上报侧呈现实际发给引擎的 ref（UI 跟随事实）。
   */
  translateModelRef?(modelRef: string): string;

  /**
   * [subagent-model-switch §7.3] 可选能力部分：执行中模型热切换（协议 setModel 正向方法的
   * 宿主侧承载，经 EngineClient 协议帧转发引擎）。实现 = cli 形态引擎的 RemoteEngine
   * 按 manifest `capabilities.setModel === "native"` 条件实现（非 native 引擎成员
   * 摘除——validateModel 构造器摘除同款形态，消费方以
   * `typeof engine.setModel === "function"` 统一探测）。
   *
   * 消费点 = 宿主编排的发送前预检（§7.2 步骤②，capabilities.setModel 位非 native
   * 不发调用、转覆盖记录路径——ADR-0071 判据 7 消费点登记，位注释见 SDK
   * contract-types.ts）。错误分型值域 = SDK setModel 域词表：三型失败
   * （engine_model_not_in_snapshot / engine_credential_missing /
   * engine_state_readback_failed）+ 无活进程码（engine_run_not_active——宿主转
   * 已记录型应答 / not-active 成员态，非失败分型）。
   */
  setModel?(params: SetModelParams): Promise<SetModelResult>;

  /**
   * [subagent-message-steer] 可选能力部分：运行中消息插播（协议 steer 正向方法的
   * 宿主侧承载，经 EngineClient 协议帧转发引擎）。实现 = cli 形态引擎的 RemoteEngine
   * 按 manifest `capabilities.steer === "native"` 条件实现（非 native 引擎成员摘除
   * ——消费方以 `typeof engine.steer === "function"` 统一探测；发送前预检 =
   * capabilities().steer 位，位非 native 不发调用，承诺留守回合边界送达）。
   *
   * 应答 = 写入级事实（delivered = 命令帧已写入子进程 stdin）；消费事实由调用方在
   * 回合落定边沿以会话记录裁决（chat-delivery-queue settleVerdict）——本方法不
   * 等待 pi 消费回执。delivered:false 非错误分型（无活跃子进程 / stdin 不可用），
   * 调用方按「承诺留守」处置；协议层错误（声明/实装漂移）经异常上抛，调用方吞错
   * 降级留守 + 留痕。
   */
  steer?(params: SteerParams): Promise<SteerResult>;

  /**
   * [R1 D6] 可选停机路径：释放引擎持有的常驻资源（如 app-server 常驻进程 / 长连接）。
   * 幂等契约（§3.4 不变量 4）：重复调用无副作用；dispose 后首个 run 自动重建（与
   * 「进程死后重建」同一代码路径）。可选成员保持向后兼容——无常驻资源的引擎（pi
   * 现状 spawn 单回合）不必实现。等待策略（D6①「触发不等待」）：宿主收割入口
   * （registry disposeEngines → markAllSpawnedChildrenDead）只同步调用拿 Promise 不
   * await，引擎实现须自行保证同步部分（立即 fire close 帧 + 同步 SIGTERM）在返回
   * Promise 前完成；grace→SIGKILL 升级序列属异步侧（promise 段）。
   */
  dispose?(): Promise<void>;
}

/**
 * [⑦ 模型引用三元组化] 跨引擎边界的模型**词形**（未裁决用户串）：EnginePort.validateModel
 * 的输入域。本别名是该域的唯一权威定义——内部新代码禁再手写裸 `string | undefined`
 * 表达同一域（穿层是否越界由类型名可检索：结构体传导见 model-validation.ts
 * validateModelForEngine；跨包镜像侧见 EnginePort.validateModel 注释的边界裁决）。
 */
export type EngineModelSelectorInput = string | undefined;

/**
 * [listModels 异步面] listModels 单侧返回形态（union 的同步分支本体）：
 * 数组 = 有枚举；null = 无静态枚举情形（port 契约语义，见 EnginePort.listModels 注释）。
 */
export type EngineModelList = Array<{ id: string; name?: string }> | null;

/**
 * [listModels 异步面] 同步上下文消费 union 的统一窄化：Promise 侧（协议 RPC 活清单）
 * 在同步上下文不可达，按 null 降级——与 manifest 快照 null 同形态（无静态枚举语义，
 * prompt 注入落「与主 agent 模型体系一致」段、错误文案省略清单行），不是错误。
 * 消费方：model-prompt（system prompt 注入）/ model-validation（错误文案清单）。
 *
 * Promise 侧降级时必须同时挂 reject 处理器：syncEngineModelList 是「同步消费方放弃
 * 异步结果」的唯一放弃点，被放弃的 Promise 若无处理器，其后续失败（如 dynamic 引擎
 * RPC 连接失败 engine_transport_unavailable）会成为 unhandled rejection 炸掉进程
 * （vitest 记 Unhandled Errors 判红）。异步面的失败呈现归 await 消费方（偏好层
 * 放行 + per-engine 一次性 warn），同步窄化路径显式不关心——no-op catch 即该契约。
 */
export function syncEngineModelList(list: EngineModelList | Promise<EngineModelList>): EngineModelList {
  if (!(list instanceof Promise)) return list;
  list.catch(() => {});
  return null;
}

/**
 * [listModels 异步面] manifest modelCatalog → listModels 同步面的四态映射（单一权威源，
 * 两处消费：RemoteEngine.listModelsFromManifest / registry readOnlyEngineProxy——
 * registry 依赖纪律禁 import client/，故落本契约层）：
 *   省略 / null → null（buildCoreAlignedHint 语义）；
 *   dynamic:true 且 models:[] → null（「无静态枚举情形」：静态空目录 ≠ 无模型——
 *     若映射为 []，model-prompt 会走 buildEmptyModelsHint「no credentialed models」
 *     误导文案，模型据此错误拒绝派发，B1 缺陷根因）；
 *   dynamic:false 且 models:[] → []（显式空清单语义）；
 *   静态非空数组 → 原样返回（dynamic 任意；dynamic:true 非空仍返回静态部分作提示面）。
 */
export function staticModelListOf(
  catalog: { dynamic: boolean; models: ModelCatalogEntry[] } | null | undefined,
): EngineModelList {
  if (catalog === undefined || catalog === null) return null;
  if (catalog.dynamic === true && catalog.models.length === 0) return null;
  return catalog.models;
}

/**
 * [D4] record → 身份信封（宿主侧**唯一构造点**）：引擎把它整封写进任务子进程的
 * 身份 env（SDK `SUBAGENT_IDENTITY_ENV` 的 slug / startedAt / mode）。
 *
 * 三处 run 组装点（workflow 派发 / 会话回合 / chat 回合）共用本函数——身份字段的取值
 * 口径只有一处，避免「某条派发链漏填某个键 → 该链的子代理身份条目缺字段」。
 * `slug` 空串不上 wire（子代理允许空 slug）；`startedAt` 是子代理不变式字段，恒有值。
 * [Batch B-4] mode 段随 wire identity.mode 退役删除。
 */
export function identityEnvelopeOf(record: {
  slug: string;
  startedAt: number;
}): EngineRunContext["identity"] {
  return {
    ...(record.slug !== "" ? { slug: record.slug } : {}),
    startedAt: record.startedAt,
  };
}
