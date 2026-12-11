// [H3/D-R4-1 兑现] ChatRounds 聚合（Continuation 协作范围 + kickOffChatRound 族）——
// 自 run-orchestration.ts 拆出的第三文件（设计
// docs/architecture/subagent-service-decomposition.md §3.1「ConversationContinuation 归
// RunOrchestration 协作范围」；拆分预案 = run-orchestration 头部 [G1 超限预授权拆分] 段
// 登记的「备选 = 第三文件再拆 Continuation 协作范围」，2026-09-13 design-code-sync 兑现：
// run-orchestration 折算 845 破 800 零余量锁定线，按预案拆出本文件并完成壳装配接线）。
//
// 单一职责：chat 域回合编排——ConversationContinuation 实例表（continuations，本聚合
// 唯一写者）+ 统一投递入口（deliverChatMessage）+ pi 会话形态回合 detached 派发主干
//（kickOffChatRound，one-shot 与 Continuation 回合同路）+ 回合末收尾协作（finalizeRoundToIdle）+ message
// 资格引擎轴 gate（engineSupportsConversation——[modeless 波1] SP-5 记录级升级门
// canUpgradeToConversation 消亡后的唯一资格判据）+ Continuation 生命周期显式接口（清理/清队/在途回合
// 查询）。run 域执行入口（execute/executeAndAwait/executeViaEngine）、终态收尾
//（settleOneShotOutcome）与 pool/worktree 资源装配留 run-orchestration。
//
// [G2 / R1 打样模式 3] 与 run-orchestration 零互调零 import：跨文件协作经壳 deps
// 回调编排（workflow-dispatch.ts 同款形态）——
//   - 本聚合 → RunOrchestration：taskSpecWithModel / outcomeToAgentResult /
//     settleOneShotOutcome / writeBindingForRecord / effectiveMaxConcurrentFor /
//     resolveChatEnginePort（壳装配闭包指 runOrchestration 实例方法）；
//   - RunOrchestration → 本聚合：startFirstChatRound（executeViaEngine 的派发调用
//    点，经其 deps 回调；[modeless 波1] 四象限归并后唯一派发路径）。
// 两方向均为窄函数接口注入，聚合文件间静态 import 仅 ResolvedIdentity type-only
//（record-access.ts，边界检查登记边）。
// [接线完成 2026-09-13 design-code-sync] 壳（subagent-service.ts）组装 ChatRounds 实例
// 并注入上述双向协作闭包（RecordLifecycle 的 C-4/C-5 回调同步改指本聚合显式接口）；
// run-orchestration 折算行回落至 800 锁定线内，头部自述已按接线后现实校准。
//
// [R1 打样模式——R4 落地]（模式权威定义见 session-baselines.ts 文件头）
// 1. 依赖注入形态：deps 全晚绑定闭包（构造期零求值）——#1 留壳共享依赖
//   （store/modelService/notifyHost/pool/worktreeManager）
//   getter 现读同一实例；会话基线运行时可变态
//   （sessionRootId/streamSink/uiObservability/pi/cwd）经壳 getter 现读；R3 聚合显式
//    接口（finalizeFailed/finalizeAborted/archiveRecord）壳装配指
//    RecordLifecycle 实例方法。
// 2. 只搬不改：方法体除依赖通道替换（this.X → this.deps.Y()）外逐字节保留——
//    通道替换清单 = 上方「本聚合 → RunOrchestration」六项协作回调；Continuation
//    协作范围内部互调（continuationFor/kickOffChatRound 等）随族同迁，保持 this 直调。
// 3. 模块常量：随唯一消费主体
//   （killStaleChildBeforeDispatch）自 run-orchestration 迁入；PRIORITY_BACKGROUND /
//    MS_PER_SECOND / SECONDS_PER_MINUTE 消费常量叶子文件 service-constants.ts。


import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { ConcurrencyPool } from "../assembly/concurrency-pool.ts";
import {
  ConversationContinuation,
  type ContinuationDispatchInput,
  type ContinuationRoundHandlers,
} from "../assembly/conversation-continuation.ts";
// [subagent-message-steer] 受理回执形态词表（deliverChatMessage 返回值）。
import type { ChatMessageDeliveryForm } from "./chat-delivery-queue.ts";
// [subagent-message-steer] 承诺队列工厂类型（deps 注入面）。
import type { ChatDeliveryQueue } from "./chat-delivery-queue.ts";
// [subagent-message-steer] best-effort 留痕（steer 协议错误吞错降级）。
import { bestEffort } from "../assembly/best-effort.ts";
import { updateFromEvent } from "../persistence/execution-record.ts";
import { doFinalizeRoundToIdle, type RoundSettlementOutcome } from "../persistence/finalize-record.ts";
// [W1/R1 方案 A] 锚派生单点（reopenRecord 闭包分派）+ zcode 新锚 binding 补写原语
//（D1b 边界③根治——回填点补写对齐 pi 链 writeBindingForRecord）。
import { transcriptAnchorOf } from "../assembly/cold-lookup.ts";
import { persistSettleSnapshot } from "../persistence/record-store-terminal.ts";
import { zcodeAnchorBasePath } from "../persistence/state-marker.ts";
import { SHARED_POOL_KEY } from "@zhushanwen/subagent-engine-sdk";
import { killRecordChildWithEscalation } from "../engine/host/spawned-children.ts";
import { resolveHostPiEnginePort } from "../engine/host/pi-host-binding.ts";
import { identityEnvelopeOf } from "../engine/port.ts";
import type { EnginePort, EngineRunResult } from "../engine/port.ts";
// [U3 pi-workflow-run-resource-model] 回合窗口实例解析单点 + 收尾释放原语（U2 在
// routing.ts「窗口实例状态」段建立，chat 回合窗口与 workflow run 窗口共用）。
import {
  disposeWorkflowWindowEngineState,
  resolveWorkflowWindowEnginePort,
} from "../engine/routing.ts";
import { splitEngineModelRef, joinEngineModelRef } from "../engine/model-validation.ts";
// 引擎路由裁决单点（engine 缺省 = pi / 带原生引擎锚却无 engine 字段 = 身份域损坏抛错）。
import { resolveEngineRouteId } from "../engine/common/session-view-service.ts";
import { DEFAULT_ENGINE_ID, getEngine } from "../engine/registry.ts";
import type { AgentOutcome } from "../engine/types.ts";
import { hasLiveProcessHandle } from "../lifecycle/lifecycle-predicates.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
import type { NotifyHost, PiLike } from "../notify/notify-host.ts";
import type { RecordStore } from "../persistence/record-store.ts";
// [R3] ResolvedIdentity 接口本体在 record-access.ts（生产者 resolveIdentity 所属聚合），
// 本聚合单向 type import（D-R3-2 同款非环形态，边界检查登记边）。
import type { ResolvedIdentity } from "./record-access.ts";
import { createBackgroundStream, type StreamSink } from "../assembly/stream-sink.ts";
import type { UiRequestObservability } from "../ui/ui-request-observability.ts";
import type { WorktreeManager } from "../worktree/worktree-manager.ts";
import type { AgentResult, RecordExecutionState } from "../domain/record-model.ts";
import type { AgentEvent, ExecuteOptions } from "../assembly/types.ts";
import type { ResumeAnchor } from "@zhushanwen/subagent-engine-sdk";
// [R6/D-R4-4] 值语义纯量消费常量叶子文件（聚合→支撑文件方向合法）。
import { PRIORITY_BACKGROUND } from "./service-constants.ts";
// [§1.4 (b)] pi 条目通道 best-effort 执行（stale pi 抛错留痕不冒泡）。
import { bestEffortPiCall } from "../assembly/best-effort.ts";
import type { AgentStreamSink } from "../../shared/agent-stream.ts";

/** 启动重放扫描 record 列表的上限（与收尾/对账扫描同口径）。 */
const REPLAY_DELIVERY_RECORD_SCAN_LIMIT = 500;

/**
 * [H1 U2 / 红线②] stale-child 兜底的退出等待窗（ms）：镜像在途子进程活项时，协议
 * cancel（引擎侧 SIGTERM → pi trap flush → 退出）后的派发前兜底。pi 对裸 SIGTERM 做
 * graceful shutdown（窗口几十~几百 ms，见 disposedUiRequestStub 注释实测口径）；
 * 残余双写窗与宿主重启窗口同属红线③经验性登记（量级 =
 * 引擎存活期状态错配频次 × 窗内未退出概率，罕见）。
 * [D-R4-1 兑现] 随唯一消费主体（killStaleChildBeforeDispatch）自 run-orchestration 迁入。 */

/**
 * [R1 打样模式 1] 聚合协作 deps——**全部晚绑定闭包，构造期零求值**。
 *
 * 窄结构类型只声明聚合真实消费的通道（不整实例注入）。四类成员：
 * - 断言范围（assertReady）：deliverChatMessage 入口就绪门（本体在 SessionBaselines，
 *   壳转发）。
 * - #1 留壳共享依赖 getter（getStore/getModelService/getNotifyHost/getPool/
 *   getWorktreeManager/getCwd/getPi）：
 *   getter 现读同一实例。
 * - 会话基线 getter（getSessionRootId/getStreamSink/getUiObservability）：initSession
 *   注入的运行时可变态现读（SessionBaselines 经壳 getter 透传）。
 * - R3 聚合显式接口（finalizeFailed/finalizeAborted/archiveRecord）：意愿动作收尾
 *   的跨聚合协作（壳装配指 RecordLifecycle 实例方法）。
 * - RunOrchestration 协作回调（taskSpecWithModel/outcomeToAgentResult/
 *   settleOneShotOutcome/writeBindingForRecord/effectiveMaxConcurrentFor/
 *   resolveChatEnginePort）：与 run 域编排共享的编排原语，经壳编排指
 *   runOrchestration 实例方法（G2「经壳编排」形态，workflow-dispatch 同款）。
 */
export interface ChatRoundsDeps {
  /** [D4 下沉] assertReady 断言（本体在 SessionBaselines，壳转发）。 */
  readonly assertReady: () => void;
  /** RecordStore（#1 留壳共享依赖；运行中句柄回填 reportRecordTransition / Continuation
   *  revive register 面 / 回合簿记原语 markRoundIdle·markRoundStarted·markReopened）。 */
  readonly getStore: () => RecordStore;
  /** ModelConfigService（finalizeRoundToIdle 的 FinalizeDeps）。 */
  readonly getModelService: () => ModelConfigService;
  /** 进程 cwd（Continuation worktree 重建锚点）。 */
  readonly getCwd: () => string;
  /** WorktreeManager（Continuation worktree 重建 + finalizeRoundToIdle 的 FinalizeDeps）。 */
  readonly getWorktreeManager: () => WorktreeManager;
  /** NotifyHost（Continuation 通知侧 + FinalizeDeps 注销侧）。 */
  readonly getNotifyHost: () => NotifyHost;
  /** ConcurrencyPool（chat 回合的并发槽）。 */
  readonly getPool: () => ConcurrencyPool;
  /** pi 句柄（worktree 冲突 appendEntry + FinalizeDeps manifest 写失败 appendEntry；
   *  initSession 晚绑定）。 */
  readonly getPi: () => PiLike | null;
  /** 根 session id（engine_open 归属键权威源；runCtx 注入）。 */
  readonly getSessionRootId: () => string | null;
  /** UI streaming sink（createBackgroundStream 的 widget 通道）。 */
  readonly getStreamSink: () => StreamSink | null;
  /** UI observability（stream 通道形态判据 getMode）。 */
  readonly getUiObservability: () => UiRequestObservability;
  /** [§1.4 (a)] 回合结束收尾的「句柄就绪」现读判定（本体 SessionBaselines.usablePiOrSkip）：
   *  pi 绑定可用返回句柄；作废（会话替换窗）/未注入返回 null（调用方降级跳过 pi 写，
   *  磁盘侧不受影响）。 */
  readonly waitForPiReady: (context: string) => PiLike | null;
  /** [R3 RecordLifecycle 显式接口] 回合 run 失败的收尾（kickOffChatRound catch 面）。 */
  readonly finalizeFailed: (record: RecordExecutionState, err: unknown) => Promise<AgentResult>;
  /** [R3 RecordLifecycle 显式接口] one-shot 回合排队中被 abort 的收尾（[U5] cancel 语义
   *  settle）。 */
  readonly finalizeAborted: (record: RecordExecutionState) => Promise<AgentResult>;
  /** [R3 RecordLifecycle 显式接口] close 收尾资源编排（source 供留痕；v13.1 D1 后
   *  只由 close 的立即路径调用——无「收尾回合通知之后」时序约束）。 */
  readonly archiveRecord: (record: RecordExecutionState, source: string) => Promise<void>;
  /** [RunOrchestration 协作回调] engine.run taskSpec 装配单一来源（executeOptions
   *  协议映射 + model = record 留痕词形覆盖 + thinkingLevel = record 盖章解析产物
   *  携带——F1-17，调用参数显式档位优先）。 */
  readonly taskSpecWithModel: (
    opts: ExecuteOptions,
    model: string | undefined,
    thinkingLevel: string | undefined,
  ) => AgentCallOpts;
  /** [RunOrchestration 协作回调] AgentOutcome → execution AgentResult 单一映射源
   * （含 sessionFile 回填 + binding 落盘）。 */
  readonly outcomeToAgentResult: (record: RecordExecutionState, outcome: AgentOutcome) => AgentResult;
  /** [RunOrchestration 协作回调] one-shot 回合结束收尾（成功/失败 settle + abort cancel
   *  语义 + D7 workflow origin 分支）。[modeless 波1] 消费方只剩 workflow 域
   *  runAndFinalize（chat 域全 record 改经 Continuation 回合结束记录）。 */
  readonly settleOneShotOutcome: (
    record: RecordExecutionState,
    result: AgentResult,
    aborted: boolean,
  ) => Promise<void>;
  /** [RunOrchestration 协作回调] record 绑定 sidecar 写（sessionFile 回填点统一入口，
   *  含 acquireWriteLease 写权声明）。 */
  readonly writeBindingForRecord: (record: RecordExecutionState) => void;
  /** [RunOrchestration 协作回调] 分层并发配额（depth 越深可用配额越少，下限 1）。 */
  readonly effectiveMaxConcurrentFor: (record: RecordExecutionState) => number;
  /** [RunOrchestration 协作回调] pi 引擎 port 解析（resolveRoundEnginePort 的 pi 分支
   *  ——未注册 = 不可用 stub）。[U3 pi-workflow-run-resource-model] chat 回合的 pi 解析
   *  已改道窗口实例形态（resolveRoundEnginePort 直调 pi-host-binding 的窗口感知解析
   *  ——窗口键 = record.id 无法经本无参闭包传递，壳装配闭包维持原形态），本成员在本
   *  聚合内已无消费点；保留 = 壳装配对象字面量兼容（subagent-service ChatRounds 构造
   *  literal 的 excess property check），调用点清理随壳装配收尾单元一并处理。 */
  readonly resolveChatEnginePort: () => EnginePort;
  /**
   * [subagent-message-steer] 忙时受理的承诺队列工厂（宿主注入 SubagentServiceInit.
   * createChatDeliveryStore 的闭包转发；缺席 = undefined → busy 回落 v13.1 D1 忙时
   * 拒绝）。每 Continuation 创建时调用一次（实例生命周期与 Continuation 同——
   * steered 偏移表在回合存活期保持）。可选成员：缺省 = 无承诺端口（测试直构
   * ChatRounds 的装配面无须感知本通道；生产壳 SubagentService 恒注入）。
   */
  readonly getChatDeliveryQueue?: (recordId: string) => ChatDeliveryQueue | undefined;
}

/**
 * Continuation 协作范围聚合：chat 域回合编排（[D-R4-1 兑现] 自 run-orchestration 拆出）。
 *
 * 字段所有权（r0-inventory 清单①）：#31 continuations（Continuation 实例表）——
 * 本聚合唯一写者；壳 dispose 经 clearContinuations() 显式接口触达（C-4 兑现），
 * 字段壳零感知。
 */
export class ChatRounds {
  private readonly deps: ChatRoundsDeps;

  constructor(deps: ChatRoundsDeps) {
    this.deps = deps;
  }

  // [R4 等价形态复刻] sessionRootId 经 getter 转发 deps（属性访问形态保留——TS 对
  // getter 可做 null 收窄，runCtx 条件 spread 的类型推导与壳内原形态一致；函数调用
  // 形态 this.deps.getSessionRootId() 不参与收窄）。
  private get sessionRootId(): string | null {
    return this.deps.getSessionRootId();
  }

  // [H1 U6] resumesInFlight（record 级在途 resume 检查，[review MF1]）随 resumeColdRound
  // 退役删除——Continuation 的 activeRunId 同步占位单飞（dispatchRoundGuarded）构造性
  // 承接防双写者语义。chatRoundRoutes（recordId 键反向通道路由表）随 interact 面退役删除。

  /**
   * [H1 U2] ConversationContinuation 实例表（recordId 键）：record 的续聊编排承载
   * （§3.4）。[modeless 波1] 创建点 = 全 record 首回合派发前（四象限归并）/ message
   * 到达；清理点 = record 终态化路径（onRecordFinalizedCleanup）。跨重启冷查
   * （cold-lookup）重建会创建新 record 对象——continuationFor 对缓存实例做绑定
   * 一致性检查，换新即重建。
   */
  private readonly continuations = new Map<string, ConversationContinuation>();

  // [H1 U6] 旧 chat 域投递/续回合链已整体退役：deliverToRunning 消费链（V2 决策 3）、
  // resumeColdRound（检查链 + 执行态信号清除 + resume 锚点组装——迁 Continuation
  // dispatchRoundGuarded / dispatchRoundAsync）、EPIPE/steer 协议知识（随 interact 面消亡）。

  /**
   * message 统一投递入口（modeless：全 record）——经 ConversationContinuation.onMessage
   *（§3.4 / D4 状态迁移表 / [subagent-message-steer] 受理入队语义）：
   *
   *   - running（回合之间 idle）→ 先兑付持久承诺（补投 FIFO）→ 新回合派发（新 run +
   *     resume 锚点，record.sessionFile 续写）；
   *   - running（有在途回合）→ 受理入队 + steer 送达（先承诺后受理；插播失败/不支持
   *     承诺留守）；
   *   - idle → revive 翻边（引擎 conversation 能力轴 message 资格 + tryEnterRunning）。
   *
   * @param record 目标 record（messageHandler 已做归属校验 + 升级 gate）
   * @param text 消息正文
   * @param clientUuid 幂等键（工具层 toolCallId 透传；同键重复受理只投一次）
   * @returns 受理回执的送达形态（dispatched / steer / queued）
   */
  async deliverChatMessage(
    record: RecordExecutionState,
    text: string,
    clientUuid?: string,
  ): Promise<{ delivery: ChatMessageDeliveryForm; deduped: boolean }> {
    this.deps.assertReady();
    return this.continuationFor(record).onMessage(text, clientUuid);
  }

  /**
   * pi 会话形态回合的 detached 编排（[W3 协议形态 → H1 U6 定形]）：回合经协议 run
   *（会话形态 resume{recordId, resume?}）发往 pi-subagent-cli 引擎进程——
   *   - 应答时点 = agent_settled（D7 定案：pi 的 compact/收尾在 agent_end 后执行，
   *     agent_end 即 kill 会截断收尾；one-shot 的 agent_end 即终态语义不归本方法）；
   *   - 流式 delta 经 run 作用域反向通道回流（runId 键 ctx.stream）；[H1 U6] 回合
   *     相位帧反向通道与 recordId 键路由已随 chat 域相位机退役，
   *     中段刷新 = run 事件通道既有事件、settle 交棒 = run 应答驱动；
   *   - chat 域不接 event journal（pi 子代理 session JSONL 即原生数据源——journal
   *     接线仅 workflow 域 SAR 与非 pi 引擎路径）。
   *
   * [H1 U2 / D6 泛化] 本方法是 pi 引擎 background 派发的共享主干（one-shot 与
   * Continuation 回合同路）。`continuation` 存在 = Continuation 回合（chat 域统一进
   * run 域的新编排）：
   *   - 应答/reject/acquire 打断三分回调回流 Continuation（回合末分流 D7 单点收敛）；
   *   - 不终态化 acquire-abort（打断 ≠ cancel——record 保持 running）；
   *   - 回合末通知归属 Continuation 双闸（成功 gate→route / 失败独立载荷过门），
   *     主干尾部回注跳过（防双 route）。
   * [modeless 波1] continuation 必填化：one-shot 主干分支（settleOneShotOutcome 终态
   * 收尾 + 尾部回注）随四象限归并消亡——全 record 的回合都是 Continuation 回合
   * （万物可续：回合结束 markRoundIdle 留守、失败 MF-6 落 idle 可恢复）。one-shot 语义
   * 终态收尾只剩 workflow 域（runAndFinalize → settleOneShotOutcome D7 分支）。
   */
  kickOffChatRound(
    record: RecordExecutionState,
    opts: ExecuteOptions,
    identity: ResolvedIdentity,
    signal: AbortSignal | undefined,
    priority: number,
    /** 续聊锚点（协议 ResumeAnchor）：run.params.resume.resume。undefined = 新 session。 */
    resume: ResumeAnchor | undefined,
    /** Continuation 回合回调面（[modeless 波1] 必填——见方法头注释）。 */
    continuation: ContinuationRoundHandlers,
  ): void {
    // 创建 streaming 生命周期对象。策略（含 widget 退役步骤 2：GUI + control 激活时停发
    // 私货、TUI/未激活原样创建、sink 未注入降级 undefined）集中在 createBackgroundStream。
    const stream = createBackgroundStream(record.id, this.deps.getStreamSink(), this.deps.getUiObservability().getMode(), process.env);

    // [H1 U6] recordId 键反向通道路由注册段已随 interact 面退役删除——流式 delta
    // 恒经 run 作用域路由（runId 键 ctx.stream），中段守护刷新由 ctx.onEvent 承担。
    // [U6b / B-routing] 回合引擎按 record.engine 分派（非 pi 会话回合——zcode cold 续聊
    // 经 dispatchChatRoundForContinuation 进入本主干，写死 pi 会把 zcode 回合
    // 派给 pi 引擎进程）：[U3] pi（缺省）与非 pi 一律经回合窗口实例解析单点
    // （resolveRoundEnginePort，窗口键 = record.id）——per-window 引擎回合内创建登记
    // 复用、shared-service 透传 registry；未注册同步 throw 的失败回合末分流承接不变。
    const engine = this.resolveRoundEnginePort(record);

    void (async () => {
      try {
        await this.deps.getPool().acquire(priority, this.deps.effectiveMaxConcurrentFor(record), signal);
      } catch {
        // S1: 排队中被 abort（signal.aborted）走 cancelled，与已运行被 abort 一致。
        // [H1 U2] Continuation 回合例外：abort 来源可能是打断（D2——回合级 signal，
        // record 保持 running）而非 cancel（record 级，cancelBackground 已终态化）。
        // 不终态化（abort 不终态化），经 onAbandoned 回流 Continuation（cancel 场景
        // 该回调内终态检查 early-return，行为等价）。
        continuation.onAbandoned();
        return;
      }
      try {
        // 协议 run + [H2 Gate B 修复] live reducer 喂入 + [U6b / B-routing] 运行中句柄
        // 回填：闭包装配（observedEvent / backfillRoundHandle）与 RunContext 条件
        // spread [metrics-gate cyclo 偿还 / 行为保持] 原样提取至 runChatRoundViaEngine
        //（判据 / 载荷 / 闭包时序逐字节等价——详细锚点注释随迁该方法）。
        const { outcome } = await this.runChatRoundViaEngine(
          record,
          opts,
          identity,
          signal,
          stream,
          engine,
          resume,
        );
        if (outcome.sessionFile !== undefined) {
          record.sessionFile = outcome.sessionFile;
          // [W1/R1 D1b] 新回合锚确立点清空 transcriptRef：它是「重开已发生、新回合未
          // 确立」窗口内的过渡锚（markReopened 写入的重开时刻旧锚），新锚
          //（sessionFile 派生键）一经确立即过期——残留会让 transcriptAnchorOf 的
          // transcriptRef 优先分支持续读到死锚，下一条消息再次触发 reopen（永久
          // 循环，U1b 专防）。清空后锚派生回落 sessionFile 派生键（与写入值同源）。
          record.transcriptRef = undefined;
          // [UF-1] 回合应答锚点落盘：跨重启后 coldLookupForAction 据此解析 id→file；
          // [D3a 时机①] 统一入口内 acquire 写权声明（fresh 首回合与 resume 续回合同经）。
          this.deps.writeBindingForRecord(record);
        }
        // [H1 U2 / modeless 波1] 回合末分流：run 应答（= agent_settled）回流
        // Continuation——round+1 / 通知 / 交棒 / drain 全在 onRunSettled 单点（D7）。
        continuation.onSettled(outcome);
      } catch (err) {
        // 回合 run 失败（prepare 期 reject / 引擎进程死亡 / cancel 后未收敛合成终态）：
        // [modeless 波1 / MF-6] 不销毁对话，回退可恢复（session 文件在盘，续聊 run
        // 接续）。cancel 抢先时 record 已终态化（Continuation 内终态检查），仅吞错。
        continuation.onRejected(err);
      } finally {
        this.deps.getPool().release();
        // streaming widget 清除（回合结束，幂等——续回合 delta 落已 dispose 的 stream 为 no-op）。
        stream?.dispose();
      }
    })();
  }

  // ── kickOffChatRound 派发主干的分段 helper（[metrics-gate cyclo 偿还] IIFE 原地拆解）──
  // 行为保持总依据：各自片段自 kickOffChatRound 的 IIFE 逐字节搬移（判据 / 调用次序 /
  // 回调闭包时序零变化）；分流判据在调用点保留，分段体内的 await 链与原内联形态同构。

  /**
   * 协议 run 的载荷装配与发起（自 IIFE 原样提取）。协议 run 恒为会话形态
   * （[modeless 波1] resume 键恒构造——recordId = 关联键；锚点存在 = 续聊；
   * 应答时点 = agent_settled——回合末分流归属 Continuation onRunSettled）。
   *
   * [H2 Gate B 修复] live reducer 喂入（runWorkflowEngineTask observedEvent 同款）：
   * W3 删 inproc pi 引擎时，原 engines/pi/session-runner.ts agentEvent 出口的
   * updateFromEvent(record, event) 一并消失——chat 回合（Continuation）与 tool
   * one-shot 在 live 通路零喂入，record.turns/totalTokens 恒 0（journal-replay /
   * session-view-service 重放路径反而保真，live ≡ replay 契约被破坏）。此处恢复：
   * reducer 与重放路径同源（C5 守护），事件序 = 引擎协议事件序，message_end(usage)
   * 携带 token 增量。Continuation 回合之间共用同一 record 实例（continuationFor 绑定），
   * 跨回合累积天然持续。喂入窗口 = run await 窗口——cancel 抢先终态化后 run
   * 收敛前到达的残余事件仅写内存 record 不落盘（终态 entry 已写，后续无
   * reportRecordTransition），且事件流随 kill 枯竭，与 workflow 域修法同一取舍（不
   * 加状态检查，维持单一形态）。
   *
   * [U6b / B-routing] 非 pi 会话回合（zcode cold 续聊）的运行中句柄回填通道：每回合
   * session/create 新会话，新 sessionRef 经 onHandleReady 回传——**覆写**语义，
   * 刻意区别于 one-shot 回填的按字段补缺语义（one-shot 单回合 + LC-4 迟到补发
   * 用补缺；cold 续聊每轮换锚，旧 sessionId 必须被替换——否则
   * transcriptAnchorOf 派生的 resume 锚停在旧 session，引擎侧注入的历史每回合缺最新
   * 一回合）。落 entry 经 store.reportRecordTransition（appendEvent 既有 engineHandle
   * 派生视图通道——GUI 经 entry 重建 record 即拿到新锚）。pi 不挂本回调：pi 会话锚是
   * outcome.sessionFile 回填面（调用方 writeBindingForRecord），pi 行为零变化。
   */
  private async runChatRoundViaEngine(
    record: RecordExecutionState,
    opts: ExecuteOptions,
    identity: ResolvedIdentity,
    signal: AbortSignal | undefined,
    stream: AgentStreamSink | undefined,
    engine: EnginePort,
    resume: ResumeAnchor | undefined,
  ): Promise<EngineRunResult> {
    const observedEvent = (event: AgentEvent): void => {
      updateFromEvent(record, event);
    };
    // [modeless 波1] 运行中句柄回填的两段语义（每 run 局部状态——承接 one-shot
    // 单回合按字段补缺 + 每轮换锚两形态的并集）：
    //   - 本 run 首回调 = 权威整替（zcode 每回合 session/create 的新 sessionRef 必须
    //     覆盖旧回合锚点——旧 sessionId 残留会把 resume 锚停在旧 session）；
    //   - 后续回调 = 按字段补缺（LC-4 迟到只补 sessionFile 的 partial 不丢
    //     dbPath/sessionId；冲突值不覆盖已落位值——幂等）。
    let roundHandleEstablished = false;
    const backfillRoundHandle = (partial: { sessionRef: Record<string, string> }): void => {
      const filtered: Record<string, string> = {};
      for (const [key, value] of Object.entries(partial.sessionRef)) {
        if (value !== undefined && value !== "") filtered[key] = value;
      }
      if (!roundHandleEstablished) {
        roundHandleEstablished = true;
        record.engineHandle = {
          ...(record.engineHandle ?? {}),
          sessionRef: filtered,
          // 持久化形状保留字段（record-store 读侧检查要求非空）；恒 'shared'——
          // [池抽象降级 2026-09-13] 协议范围 poolKey 已删，无引擎侧实际值。
          poolKey: SHARED_POOL_KEY,
        };
        // [W1/R1 D1b] 新回合锚确立点（zcode 侧）：① 清空 transcriptRef 过渡锚——
        // 语义与 pi sessionFile 回填点同构（死锚残留会让下一条消息经
        // transcriptAnchorOf 的 transcriptRef 优先分支再次触发 reopen，U1b 专防）；
        // 先清再派生，锚回落刚覆写的 engineHandle.sessionRef 派生键。
        // ② 补写新锚 binding（persistSettleSnapshot merge-or-create，best-effort
        // 同 pi 链 writeBindingForRecord 记录侧）——消 D1b 边界③双引擎不对称：
        // 此前本回填点只落 entry 不写 binding，重开窗口内崩溃重启后新锚下
        // epoch/统计基线从零开始（违反「epoch 随 binding 持久化是硬要求」）。
        record.transcriptRef = undefined;
        const freshAnchor = transcriptAnchorOf(record);
        if (freshAnchor !== undefined && freshAnchor.engine === "zcode") {
          persistSettleSnapshot(zcodeAnchorBasePath(freshAnchor), record, freshAnchor);
        }
        this.deps.getStore().reportRecordTransition(record);
        return;
      }
      const current = record.engineHandle;
      if (current === undefined) return;
      const merged: Record<string, string> = { ...current.sessionRef };
      let filled = false;
      for (const [key, value] of Object.entries(filtered)) {
        const existing = merged[key];
        if (existing === undefined || existing === "") {
          merged[key] = value;
          filled = true;
        }
      }
      if (!filled) return;
      record.engineHandle = { ...current, sessionRef: merged };
      this.deps.getStore().reportRecordTransition(record);
    };
    return engine.run(
      // resume 锚点回合引擎侧覆盖 model 解析（taskSpec 装配单一来源见 taskSpecWithModel；
      // thinkingLevel 携带 record 盖章解析产物——F1-17，调用参数显式档位优先）。
      this.deps.taskSpecWithModel(opts, record.model, record.thinkingLevel),
      {
        taskId: record.id,
        // [D4] record 身份信封（引擎写进任务子进程身份 env；构造单点 = identityEnvelopeOf）
        identity: identityEnvelopeOf(record),
        signal,
        ...(stream !== undefined ? { stream } : {}),
        ctxModel: identity.resolved.model,
        onEvent: observedEvent,
        // [U6b / B-routing] 非 pi 会话回合挂 onHandleReady（见 backfillRoundHandle）。
        ...(engine.id !== DEFAULT_ENGINE_ID
          ? { onHandleReady: backfillRoundHandle }
          : {}),
        // [F6] 根 session id 注入（engine_open 归属键权威源；null/空串不上 wire）。
        // 本方法是 pi 引擎 background 回合派发的主路径（含一次性任务——modeless
        // 下同走会话形态 resume 键），漏注 = pi child exit 13。
        ...(this.sessionRootId !== null && this.sessionRootId !== ""
          ? { sessionRootId: this.sessionRootId }
          : {}),
        // [modeless 波1→波2·core→cli 接缝] 会话形态由 resume 键携带（唯一形态键）：
        // pi-cli 引擎内建唯一回合结束语义 = agent_end 收敛不 kill + agent_settled resolve
        // 并收割（[modeless 波2] SpawnRunParams.chatMode 过渡桥已删）——万物可续 =
        // 所有 run 都走回合语义。续聊回合带锚点（resume.resume），
        // 首回合 / fresh session 无锚点（引擎开新 session，锚由 run 应答回填）。
        resume: {
          recordId: record.id,
          ...(resume !== undefined ? { resume } : {}),
        },
      },
    );
  }

  // [H1 U6] chat 域相位机整族已随旧协议回合相位通道退役删除（语义迁移归属）：
  //   - handleChatRoundPhase（settled/idle/failed/active 相位分诊）
  //     → settle 交棒 = run 应答驱动（Continuation onRunSettled，先于回合结束记录）。
  //     无守护段：原回合开跑武装（armMidRoundNoProgress）/ 中段刷新 / settle 交棒
  //     （noteRoundSettledFromProtocol）随 settled-watchdog 本体一并删除（D9，
  //     2026-09-26 用户裁决）——引擎活着但事件不达的场景不再自动回收。
  //   - armChatIdleTimer（idle 相位帧 → idle timer 挂载）→ 相位帧消费方退役；
  //     [u7a 重接] arm 语义由 Continuation.settleRoundSuccess 回合结束记录后的
  //     回合结束在途翻边承载（活句柄保活 + D5 在途推送，见 conversation-continuation.ts）
  //     ——idle record 留内存可续聊、不终态化（原 30 天内存回收机制已退役，见 ADR）。
  //   - backfillChatAnchor（idle 帧锚点回填）→ sessionFile 回填改由 run 应答
  //     outcome.sessionFile 承载（+ writeBindingForRecord 落盘，UF-1）。
  //   - onChatRoundFailed（failed 相位分诊）→ Continuation.onRunSettled 失败分支
  //     统一收尾（doFinalizeRoundToIdle outcome=failed + 失败通知，D7）。
  //   - settleChatRoundFromResponse（首回合成功 settle 载体）→ 语义按 D7 迁移清单并入
  //     Continuation.settleRoundSuccess（round+1 / result=content / 门→route；
  //     closeAfterRound 消费随 v13.1 D1 整体退役、base 推进退役不迁移）。
  //   - terminateChatSession / chatHandleFor（interact cancel/close 终止意图）→
  //     随 interact 面退役：真实杀链 = 回合级 abort signal → 协议 cancel 帧（引擎侧
  //     杀链）+ 镜像置死记录（killRecordChildWithEscalation）+ 引擎退出链收割
  //     （engine-client teardownProcess，红线①）。

  /**
   * [U6b / B-routing] 会话回合引擎解析按 record.engine 分派（kickOffChatRound 主干）：
   *   - pi（engine 未盖章 / 显式 'pi' / pi 兜底盖章）：pi 专属解析（未注册返回不可用
   *     stub，拒绝点延迟到首次 run，pi 既有行为零变化；已注册 = 回合窗口实例解析）；
   *   - 非 pi（zcode 等，Continuation dispatchChatRoundForContinuation 唯一
   *     可达）：窗口实例解析单点——未注册的 shared-service 引擎仍由单点内 registry
   *     透传同步 throw EngineNotFoundError，kickOffChatRound 的 Continuation 调用点
   *     在 dispatchRoundAsync 的 try 内，同步 throw 被 catch 转失败回合末分流（失败
   *     通知可达，record 保持可续聊）。
   *
   * [U3 pi-workflow-run-resource-model] 回合窗口实例改道（窗口 = chat record 回合，
   * 设计 §3.3 决策 2：回合 running 期间复用、回合 idle 即释放、不等 record 关闭）：解析
   * 经窗口实例单点（resolveWorkflowWindowEnginePort / pi 走 pi-host-binding 的窗口
   * 感知形态），窗口键 = record.id——per-window 引擎在本回合窗口内首触创建并登记
   * （U1 表）、回合内复用同一实例，零 registry 触达（registry 惰性单例是薄壳跨窗口
   * 常驻的根源）；shared-service 引擎（zcode，现行全部引擎的缺省网关判定）透传
   * registry 单例路径，现状保形。回合 idle 收尾由 finalizeRoundToIdle 统一 dispose
   * 本回合窗口实例（见该方法注释）。
   *
   * markRoundIdle 调用拓扑核实结论（设计「诚实待验证」项，2026-09-27 实施期核实，
   * 依据 = 全仓 store.markRoundIdle 生产写点逐一回溯调用链）：
   * store.markRoundIdle 的生产写点共 3 处，chat 域回合结束收敛为**单写点**——
   *   ① chat Continuation 回合结束（唯一编排收尾，成功/失败同路）：成功分支
   *     （conversation-continuation settleRoundSuccess）与失败分支
   *     （settleRoundFailed——run reject / 派发主干同步段 throw 同经 onRoundRejected）都经 finalizeRoundOutcome 回调
   *     （continuationFor 装配的单挂点）→ ChatRounds.finalizeRoundToIdle →
   *     doFinalizeRoundToIdle → store.markRoundIdle（finalize-record.ts :277）；
   *     cancel 抢先回合（status 检查 / 回合身份迟到检查拦截）与排队窗放弃（onAbandoned）
   *     不经 markRoundIdle——其窗口实例由 abortContinuationRound /
   *     onRecordFinalizedCleanup 两个打断/终态汇聚点补释（见各自接线处）。
   *   ② record-lifecycle.ts :566 finalizeFailed（record 创建期失败的失败回合直写）：
   *     发生在首回合派发（kickOffChatRound）之前，回合窗口实例尚未创建，无需释放接线。
   *   ③ run-orchestration.ts :745/:748 settleOneShotOutcome：workflow 域专属（消费方
   *     只剩 workflow 域 runAndFinalize），窗口收尾归 U2 的 finalizeRun 接线管辖。
   * 故 chat 域回合 idle 释放接线点 = finalizeRoundToIdle（①）。
   */
  private resolveRoundEnginePort(
    record: Pick<RecordExecutionState, "engine" | "engineHandle" | "id">,
  ): EnginePort {
    // 引擎路由裁决单点（resolveEngineRouteId）：engine 缺省 → pi；带原生引擎锚却无
    // engine 字段（身份域损坏）→ 显式抛 RecordEngineIdentityError，禁止静默把原生引擎
    // record 投给 pi 引擎进程。
    const engineId = resolveEngineRouteId(record, record.id);
    if (engineId === DEFAULT_ENGINE_ID) return resolveHostPiEnginePort(undefined, record.id);
    return resolveWorkflowWindowEnginePort(record.id, engineId);
  }

  /**
   * [subagent-model-switch §7.2 步骤②] 会话级操作的引擎解析转发（setModel 转发侧
   * 消费——与回合派发同一路由裁决单点 {@link resolveRoundEnginePort}：per-window
   * 引擎复用回合窗口登记实例、shared-service 透传 registry，切换命中的进程与派发
   * 进程同源）。public 转发 = 跨聚合消费方（model-switch deps 装配闭包指本方法；
   * private 本体与回合派发共享，防两处路由判据漂移）。
   */
  resolveEnginePortForSwitch(
    record: Pick<RecordExecutionState, "engine" | "engineHandle" | "id">,
  ): EnginePort {
    return this.resolveRoundEnginePort(record);
  }

  /**
   * 首回合派发入口（[D-R4-1 兑现] RunOrchestration.executeViaEngine 的 Continuation
   * 协作回调面；[modeless 波1] 四象限归并后的唯一派发路径）：continuationFor
   * ensure + startFirstRound（首回合 task = dispatchRound([opts.task])，无 resume——
   * 新 session，锚点由 run 应答回填）。opts 全量透传（保 schema/maxTurns 等首回合
   * 声明——Continuation 续回合按 record 最小重建；identity 从 record.model 重建等价）。
   */
  startFirstChatRound(record: RecordExecutionState, opts: ExecuteOptions): void {
    this.continuationFor(record).startFirstRound(opts);
  }

  /**
   * Continuation 实例解析（ensure 语义）。跨重启 revive（cold-resurrect）会重建新
   * record 对象并 register——缓存实例的 record 绑定不一致时重建（Continuation 的
   * 状态写必须落 store 在册对象）。
   */
  continuationFor(record: RecordExecutionState): ConversationContinuation {
    const existing = this.continuations.get(record.id);
    if (existing !== undefined && existing.boundRecord === record) return existing;
    const created = new ConversationContinuation(
      record,
      {
        dispatchChatRound: (rec, input) => this.dispatchChatRoundForContinuation(rec, input),
        finalizeRoundOutcome: (rec, outcome) => this.finalizeRoundToIdle(rec, outcome),
        notifyComplete: (rec) => this.deps.getNotifyHost().notifyComplete(rec),
        notifyRecord: (n) => this.deps.getNotifyHost().notify(n),
        killStaleChild: (id) => this.killStaleChildBeforeDispatch(id),
        engineSupportsConversation: (rec) => this.engineSupportsConversation(rec),
        reviveClosedRecord: (rec) => {
          // D4 revive 宿主侧：register（跨重启重建后不在内存的形态）+ 迁移上报
          //（W16 类外状态写点同构——entry 落盘，live/reload 视图同步）。
          // [复活登记] 不在此发射——续跑回合的复活登记由回合开始写点（markRoundStarted 的
          // emitPendingReviveRegister 注入位）统一承接：与回合结束注销同点成对，且覆盖
          // onMessage / drain / reopen 三入口；此处发射会对「消息打断在途回合（D2，
          // 无翻边发生）」的续聊误发幻影登记。
          this.deps.getStore().register(rec);
          this.deps.getStore().reportRecordTransition(rec);
        },
        // [U4 / §3.2.3] reopen 降级原语接线：锚失效 → store.markReopened（同 id 带
        // 历史重开——round 归零 + epoch+1 + stopReason=reopened + 新锚 binding 落盘）。
        // [W1/R1 方案 A] 锚入参经 transcriptAnchorOf 单点派生（引擎中立判别联合——
        // pi = sessionFile、zcode = engineHandle.sessionRef {sessionId,dbPath}，与
        // 判活 isAnchorResolvable / fork 检查共享同一派生逻辑，无双源）。pi 锚取
        // rec.sessionFile 派生键（每回合回填更新，绕开 transcriptRef 过渡死锚——D1b
        // 清空后 transcriptRef 只在「重开已发生、新回合未确立」窗口内有值）；zcode 锚
        // 派生自 engineHandle.sessionRef。undefined = 无锚（从未开跑）——无世代可
        // 推进，返回 false 由调用方降级（派发检查按全新 session 直派，不在此路径：
        // reviveOrThrow 仅在锚在且不可解析时调用本闭包）。
        reopenRecord: (rec) => {
          const anchor = transcriptAnchorOf(rec);
          if (anchor === undefined) return false;
          return this.deps.getStore().markReopened(rec, anchor);
        },
        // [U2b 修复回合/D2] 回合开始簿记（store.markRoundStarted）——Continuation 的唯一回合开始写点。
        markRoundStarted: (rec) => {
          this.deps.getStore().markRoundStarted(rec.id);
        },
        // [U5 / §3.2.5] worktree 绑定丢失自动重建（三失败形态在 outcome 判别联合内）。
        // [S5 修复] repoPath 传进程 cwd——与 create() 的 mainCwd 同源（record/session/
        // binding 全按 encodeCwd(cwd) 物理分区，扫得到 record 的进程 cwd 必与创建时
        // 一致）；reconstruct 不再依赖注册表反查（收尾 cleanup 已删条目）。
        rebuildWorktree: (rec) =>
          this.deps.getWorktreeManager().reconstruct(this.deps.getCwd(), rec.id, rec.patchFile),
        // [U5 / §3.2.5 形态②] apply 冲突用户可见提示（entry 落主 session，含 patch
        // 备份路径——prompt 前缀通道由 Continuation worktreeNotice 承担，双通道互补）。
        // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（PS-30，登记 §1.4）。
        notifyWorktreeConflict: (recordId, patchFile) => {
          bestEffortPiCall(this.deps.getPi(), `worktree-rebuild-conflict entry (${recordId})`, (active) => {
            active.appendEntry?.("subagent:worktree-rebuild-conflict", {
              id: recordId,
              patchFile,
            });
          });
        },
        // [subagent-message-steer] 引擎插播预检：capabilities.steer 位 native + 成员
        // 在场 + 路由解析成功（fail-closed = false，回落排队形态）。
        chatSteerAvailable: (rec) => this.chatSteerAvailable(rec),
        // [subagent-message-steer] 引擎插播投递（fire-and-forget）：写入级事实经
        // onOutcome 回流；协议错误/落空吞错降级（onOutcome(false)）+ best-effort 留痕
        //——verdict（落定边沿）与重放（启动边沿）兑底，受理链不因插播失败中断。
        issueChatSteer: (rec, text, onOutcome) => {
          try {
            const engine = this.resolveRoundEnginePort(rec);
            const pending = engine.steer?.({ runId: rec.id, message: text });
            if (pending === undefined) {
              onOutcome(false);
              return;
            }
            void pending
              .then((res) => onOutcome(res.delivered === true))
              .catch((err) => {
                bestEffort(err, `chat steer protocol (${rec.id})`, "error");
                onOutcome(false);
              });
          } catch (err) {
            bestEffort(err, `chat steer dispatch (${rec.id})`, "error");
            onOutcome(false);
          }
        },
      },
      // [subagent-message-steer] 承诺队列（宿主注入端口缺席 = undefined → busy 回落
      // 忙时拒绝）；每 Continuation 一个实例（偏移表随回合存活期保持）。
      this.deps.getChatDeliveryQueue?.(record.id),
    );
    this.continuations.set(record.id, created);
    return created;
  }

  /**
   * [subagent-message-steer] busy 目标的引擎插播预检（ContinuationHost.chatSteer-
   * Available 宿主侧）：回合派发同一路由裁决单点（resolveRoundEnginePort）→
   * capabilities.steer 位 native + 成员在场（RemoteEngine 构造器按 manifest 摘除非
   * native 成员——位与成员成对进退，双判定防声明/实装漂移）。路由解析失败（窗口
   * 未建立 / 引擎未注册）= false：fail-closed 回落排队形态，不把路由错误炸进受理链。
   */
  private chatSteerAvailable(record: RecordExecutionState): boolean {
    try {
      const engine = this.resolveRoundEnginePort(record);
      return engine.capabilities().steer === "native" && typeof engine.steer === "function";
    } catch {
      return false;
    }
  }

  /**
   * 泛化派发主干的 Continuation 回合入口（§3.4 ②载荷组装——归自 resumeColdRound
   * 现有实现）：model 身份重建（splitEngineModelRef，防多回合模型漂移探针 P-10）、
   * ExecuteOptions 组装（worktree 句柄）、detached 交棒 kickOffChatRound（priority
   * = background，回合在 background 跑）。
   *
   * [modeless 波1] 首回合全量声明透传：input.firstRoundSpec（executeViaEngine 的
   * opts）存在时优先消费——schema/maxTurns/skillPath 等首回合声明不因走 Continuation
   * 编排而丢失（旧 chatMode 首回合亦有此缺口，归并后一并修复）；缺省（续回合）按
   * record 最小重建。task 恒以 input.task 为准（检查段可能注入 reopen 摘要 /
   * worktree 重建提示前缀），worktree 恒以 record.worktreeHandle 现值为准。
   * identity 恒从 record.model 重建（resolved 留痕词形往返自洽，等价；[R4/D6-④]
   * record.model 缺席 = 用户未指定 → resolved.model 留空、任务不带 model，与首回合
   * 「缺席不盖章」同语义）。
   */
  dispatchChatRoundForContinuation(record: RecordExecutionState, input: ContinuationDispatchInput): void {
    const spec = input.firstRoundSpec;
    // [subagent-model-switch 第 0 层接线] 用户覆盖在场 → 解析覆盖值 + 新一回合启动
    // 盖章（§7.2 chat 域跨回合接线：第 0 层命中覆盖 → 本回合 record.model 盖新模型 →
    // taskSpec 自然带新值）。盖章时点语义 = 不变量 1「最近一回合启动模型」——新一回合
    // 启动前的最后取值点定值（重派视作新一回合启动的盖章动作，非切换对历史的改写，
    // 不变量 5 不受影响）。解析走 resolveModel 第 0 层参数（canonical ref 全等 +
    // auth + 档位候选链对新模型完整裁决，§6.2 记录形态）——覆盖值后来失效（模型
    // 下架 / 凭据撤销 / frontmatter 档位不可用）在此抛错 → onRoundRejected 失败回合末
    // 分流（fail-fast 不降级，与显式指定不可用即抛错的现役语义同构）。
    if (record.modelOverride !== undefined) {
      const resolvedOverride = this.deps.getModelService().resolveModel(
        record.agent,
        undefined,
        undefined,
        undefined,
        {
          model: `${record.modelOverride.ref.provider}/${record.modelOverride.ref.modelId}`,
          ...(record.modelOverride.thinkingLevel !== undefined
            ? { thinkingLevel: record.modelOverride.thinkingLevel }
            : {}),
        },
      );
      type MutableStampRecord = { -readonly [K in keyof RecordExecutionState]: RecordExecutionState[K] };
      (record as MutableStampRecord).model = joinEngineModelRef(resolvedOverride.model);
      (record as MutableStampRecord).thinkingLevel = resolvedOverride.thinkingLevel;
      this.kickOffChatRound(
        record,
        spec !== undefined
          ? { ...spec.opts, task: input.task, worktree: record.worktreeHandle }
          : { task: input.task, slug: record.slug, worktree: record.worktreeHandle },
        { agent: record.agent, agentConfig: undefined, resolved: resolvedOverride },
        input.signal,
        PRIORITY_BACKGROUND,
        input.resume,
        {
          onSettled: input.handlers.onSettled,
          onRejected: input.handlers.onRejected,
          onAbandoned: input.handlers.onAbandoned,
        },
      );
      return;
    }
    // [R4/D6-④] 续聊 identity 重建对 record.model 判空：undefined = 用户未指定模型
    //（引擎自身缺省解析）——跳过 splitEngineModelRef 重建、resolved.model 留空，
    // 与首回合「缺席不盖章」同语义（禁空串哨兵：读侧水合归一后 "" 不再产生）。
    const splitModel =
      record.model !== undefined && record.model !== "" ? splitEngineModelRef(record.model) : undefined;
    const identity: ResolvedIdentity = {
      agent: record.agent,
      agentConfig: undefined,
      resolved: {
        model:
          splitModel === undefined
            ? undefined
            : { id: splitModel.id, name: splitModel.name, provider: splitModel.provider, reasoning: false },
        thinkingLevel: record.thinkingLevel,
      },
    };
    const opts: ExecuteOptions =
      spec !== undefined
        ? { ...spec.opts, task: input.task, worktree: record.worktreeHandle }
        : { task: input.task, slug: record.slug, worktree: record.worktreeHandle };
    this.kickOffChatRound(record, opts, identity, input.signal, PRIORITY_BACKGROUND, input.resume, {
      onSettled: input.handlers.onSettled,
      onRejected: input.handlers.onRejected,
      onAbandoned: input.handlers.onAbandoned,
    });
  }

  /**
   * [红线②派发前兜底] stale-child：镜像在途子进程活着（引擎存活期的状态错配——
   * Continuation 无在途 run 但镜像有活项）→ 镜像置死记录 + 协议 cancel（引擎侧杀链，
   * 无退出等待窗）。引擎已死场景的孤儿由引擎退出链收割兜底（红线①——engine-client
   * teardownProcess，镜像此刻已整体置死，本兜底查不到，两通道正交）。
   */
  async killStaleChildBeforeDispatch(recordId: string): Promise<void> {
    if (!hasLiveProcessHandle(recordId)) return;
    killRecordChildWithEscalation(recordId, "stale-child guard (dispatch)");
  }

  /**
   * [modeless 波1] message 资格的引擎能力轴检查（原 SP-5 升级 gate 的 canUpgradeTo
   * Conversation 记录级门删除后保留的引擎轴）：record 所属引擎经引擎路由裁决单点
   * resolveEngineRouteId 解析（engine 留痕 ?? 默认引擎；带原生引擎锚却无 engine
   * 字段 = 身份域损坏，显式抛错不回落 pi）——该引擎 capabilities().conversation 非
   * 'unsupported' 才放行（pi native / zcode cold 均可续）。与 record 无关——万物可续
   * 后不存在「一次性 record 不可续」的记录级形态。引擎未注册 = 无法验证续聊能力，
   * fail-closed 拒绝。消费双写点：①messageHandler 入口（subagent-actions-core）
   * ②Continuation revive 翻边格。
   *
   * 入参型面 = Pick<engine> + 可选 engineHandle/id：壳侧与 Continuation 的声明侧只
   * 保证 engine 字段，运行期传入的是完整 record；锚判据与错误定位需读 engineHandle/id
   * （领地外签名不因此改动）。
   *
   * @throws RecordEngineIdentityError record 带原生引擎锚却无 engine 字段（身份域损坏）
   */
  engineSupportsConversation(
    record: Pick<RecordExecutionState, "engine"> & {
      engineHandle?: RecordExecutionState["engineHandle"];
      id?: string;
    },
  ): boolean {
    const engineId = resolveEngineRouteId(record, record.id);
    try {
      const engine = getEngine(engineId);
      return engine.capabilities().conversation !== "unsupported";
    } catch {
      return false;
    }
  }

  /**
   * record 终态化路径的宿主侧收尾汇聚点（[H1 U2] Continuation 实例清理——终态后
   * 容器不再接收 message，实例滞留即泄漏；[H1 U6] 路由注销侧已随 interact 面退役）。
   *
   * [U3 pi-workflow-run-resource-model] 终态补释：不经过回合 idle 收尾（finalizeRoundToIdle）
   * 就消亡的窗口实例在此兜底释放——「回合被打断后 record 直接归档/终态化」路径
   * 没有回合结束记录，漏释 = 薄壳随 record 滞留（G1）。fire-and-forget：本汇聚点是同步
   * 链（doFinalizeRecord onFinalized 钩子），disposeAll 自身收集失败留痕不抛。
   */
  onRecordFinalizedCleanup(recordId: string): void {
    this.continuations.delete(recordId);
    void disposeWorkflowWindowEngineState(recordId, "record-finalized", "chat record finalized cleanup");
  }

  /**
   * [subagent-message-steer] 启动重放（消费方 = SubagentService.replayQueuedChat-
   * Deliveries，宿主 session_start 边沿 fire-and-forget）：扫描内存 record 集，对
   * 持有未结清承诺的 record 逐个补投（drainQueuedForReplay——archived/workflow/
   * 在途回合收窄闸在闸内）。范围 = 内存 record（终态化/归档 record 不在内存恢复面
   * ——close 回执 pending:N 已申报，承诺随 record 死信；manifest-only record 本就
   * 无承诺写入面）。逐 record 隔离：单个失败留痕不阻断其余（与 continuation 容器
   * 的围栏纪律同形）。
   */
  replayQueuedChatDeliveries(): void {
    const store = this.deps.getStore();
    const seen = new Set<string>();
    const candidates: RecordExecutionState[] = [];
    for (const mutable of store.listRunningMutable()) {
      if (seen.has(mutable.id)) continue;
      seen.add(mutable.id);
      candidates.push(mutable);
    }
    for (const snapshot of store.collectRecords(REPLAY_DELIVERY_RECORD_SCAN_LIMIT, "all", undefined, false)) {
      if (seen.has(snapshot.id)) continue;
      const mutable = store.getMutable(snapshot.id);
      if (mutable === undefined) continue; // manifest-only：无承诺写入面，跳过
      seen.add(mutable.id);
      candidates.push(mutable);
    }
    for (const record of candidates) {
      const queue = this.deps.getChatDeliveryQueue?.(record.id);
      if (queue === undefined) continue;
      if (queue.pendingCount() === 0) continue;
      try {
        this.continuationFor(record).drainQueuedForReplay();
      } catch (err) {
        bestEffort(err, `chat delivery replay (${record.id})`, "error");
      }
    }
  }

  /**
   * 对话模式回合完成收尾：委托 doFinalizeRoundToIdle（record 进 idle，保留内存 + worktree）。
   * 与 finalizeRecord 对称的委托方法，deps 同源注入。[H1 U2 / D7] 入参改回合结束 outcome
   * 判别联合（成功 = content / 失败 = reason——result 写入规则归 finalize-record 单点）。
   * Continuation 回合末分流（success/failed 两分支）消费；one-shot SP-5 共享点已
   * [U2b] 改直连 store.markRoundIdle（settleOneShotOutcome 成功分支，不再经本方法）。
   *
   * [U3 pi-workflow-run-resource-model] 回合 idle 收尾追加窗口实例释放（设计 §3.3 决策
   * 2「回合 idle 即释放」+ 决策 1 按载体回收；接线点选取依据 = resolveRoundEnginePort
   * 注释的 markRoundIdle 拓扑核实结论——本方法是 chat 域回合结束的唯一编排收尾，成功/
   * 失败两分支同经此处）：簿记落 idle 后遍历 dispose 本回合窗口登记的引擎实例（薄壳
   * dispose = 孙进程同进程组连带收割）。disposeAll 幂等（无登记状态时 no-op）且
   * 单实例失败收集留痕不阻断收尾（U1/U2 同款围栏纪律）——释放失败不影响回合结束记录
   * 与后续 drain（下一回合经回合窗口解析单点重新创建实例，respawn 语义）。
   *
   * [fire-and-forget 收割] 窗口收割不 await（void），与本文件 onRecordFinalizedCleanup /
   * abortContinuationRound 的既有 void 形态一致。理由：① dispose 的完成不 gate 任何
   * 下游——先摘后放（窗口状态同步摘除）后，续聊 drain 经回合窗口解析单点 respawn 新实
   * 例，与在途收割无共享状态；失败收集在 disposeWorkflowWindowEngineState 内部留痕；
   * ② 通知时延契约：settleRoundSuccess/settleRoundFailed 在本方法返回后立即发回合结束通
   * 知，await 收割会把通知钉在引擎进程回收时延上（2026-10-25 实测：runtime transport
   * 的 engine_close 宽限上界 CONTROL_CLOSE_GRACE_MS=3s，engine_closed 迟到时通知恒
   * 迟 3s——失败回合通知 <1s 预算被资源回收时延击穿，排查与修复记录见 git 提交
   * 2ed6f5133）。收割是资源回收面，通知是用户可见时延面
   * ，两者无数据依赖，不得互相阻塞。
   */
  async finalizeRoundToIdle(
    record: RecordExecutionState,
    outcome: RoundSettlementOutcome,
  ): Promise<void> {
    // [§1.4 (a)] 回合结束收尾的「句柄就绪」现读判定：pi 绑定可用 → 条目写落进当前权威
    // session（正常路径完成写）；作废（会话替换窗）/ 未注入 → null（下方 FinalizeDeps.pi
    // 走可选链跳过 pi 写，磁盘 journal/manifest 面不受影响）。headless / 纯内存测试
    // 形态恒返回 null，零等待。
    const roundFinalPi = this.deps.waitForPiReady(
      `round final to idle (record=${record.id}, outcome=${outcome.kind})`,
    );
    await doFinalizeRoundToIdle(
      {
        worktreeManager: this.deps.getWorktreeManager(),
        store: this.deps.getStore(),
        modelService: this.deps.getModelService(),
        pi: roundFinalPi,
        emitUnregister: (id, st) => this.deps.getNotifyHost().emitPendingUnregister(id, st),
      },
      record,
      outcome,
    );
    void disposeWorkflowWindowEngineState(record.id, outcome.kind, "chat round idle (finalizeRoundToIdle)");
  }

  /**
   * [R4 / C-4 兑现] Continuation 实例全量清理显式接口——原壳 dispose 直调
   * `this.continuations.clear()` 的跨聚合边（r0-inventory 清单① C-4）：字段所有权
   * 随 Continuation 协作范围在本聚合，壳 dispose 编排改调本接口（聚合间零直写，G2）。
   */
  clearContinuations(): void {
    this.continuations.clear();
  }

  /**
   * [R4 / C-5 邻接兑现] Continuation 在途回合打断显式接口——原壳装配闭包
   * `this.continuations.get(id)?.abortAndClearQueue()`（RecordLifecycle deps 的
   * abortContinuationRound 回调）：回调经壳装配指本聚合接口。[v13.1 D1] 内存队列
   * 已删，本接口只做回合级打断（打断 = 回合级 signal 中止 + 窗口引擎态 dispose，
   * 无排队语义——方法名不含 queue 即此原因）。
   *
   * [U3 pi-workflow-run-resource-model] 打断面窗口实例补释：消费方 = cancelBackground /
   * disposeAllRecords 的立即打断路径——被取消回合不再有回合结束记录（回合身份已废弃，迟到
   * 应答按迟到丢弃，markRoundIdle 不可达），其窗口实例若不在此释放，cancel 中断的
   * record 在续聊/归档前会一直持有薄壳（G1：回合已死、进程常驻）。释放与引擎停回合链
   * （killRecordChildWithEscalation）正交：薄壳 dispose 收割自身进程组，record 侧
   * 镜像记录不受影响；续聊 revive 的新回合经回合窗口解析单点重新创建实例（respawn）。
   * fire-and-forget（同步打断链无 await 位；disposeAll 失败收集留痕不抛）。
   */
  abortContinuationRound(recordId: string): void {
    this.continuations.get(recordId)?.abortActiveRound();
    void disposeWorkflowWindowEngineState(recordId, "round-aborted", "chat round interrupt (abortContinuationRound)");
  }

  /**
   * [v13.1 D1] 在途执行查询（Continuation.activeRunId 权威）——close 忙时拒绝 vs
   * 立即归档的分流判据。进程镜像判据（isResumable）对协议回合存在 spawn 窗/镜像未注册
   * 的误判面，在途执行状态是单一权威。
   */
  hasActiveContinuationRound(recordId: string): boolean {
    return this.continuations.get(recordId)?.hasActiveRound === true;
  }
}
