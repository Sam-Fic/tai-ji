// [H3/D-R4-1 兑现] ChatTurns 聚合（Continuation 协作范围 + kickOffChatTurn 族）——
// 自 run-orchestration.ts 拆出的第三文件（设计
// docs/architecture/subagent-service-decomposition.md §3.1「ConversationContinuation 归
// RunOrchestration 协作范围」；拆分预案 = run-orchestration 头部 [G1 超限预授权拆分] 段
// 登记的「备选 = 第三文件再拆 Continuation 协作范围」，2026-09-13 design-code-sync 兑现：
// run-orchestration 折算 845 破 800 零余量锁定线，按预案拆出本文件并完成壳装配接线）。
//
// 单一职责：chat 域回合编排——ConversationContinuation 实例表（continuations，本聚合
// 唯一写者）+ 统一投递入口（deliverChatMessage）+ pi 会话形态回合 detached 派发主干
//（kickOffChatTurn，one-shot 与 Continuation 回合同路）+ 回合末收尾协作（finalizeTurnToIdle）+ message
// 资格引擎轴 gate（engineSupportsConversation——[modeless 波1] SP-5 记录级升级门
// canUpgradeToConversation 消亡后的唯一资格判据）+ Continuation 生命周期显式接口（清理/清队/在途回合
// 查询）。run 域执行入口（execute/executeAndAwait/executeViaEngine）、终态收尾
//（settleOneShotTurn）与 pool/worktree 资源装配留 run-orchestration。
//
// [G2 / R1 打样模式 3] 与 run-orchestration 零互调零 import：跨文件协作经壳 deps
// 回调编排（workflow-dispatch.ts 同款形态）——
//   - 本聚合 → RunOrchestration：taskSpecWithModel / outcomeToAgentResult /
//     settleOneShotTurn / writeBindingForRecord / effectiveMaxConcurrentFor /
//     resolveChatEnginePort（壳装配闭包指 runOrchestration 实例方法）；
//   - RunOrchestration → 本聚合：startFirstChatTurn（executeViaEngine 的派发调用
//    点，经其 deps 回调；[modeless 波1] 四象限归并后唯一派发路径）。
// 两方向均为窄函数接口注入，聚合文件间静态 import 仅 ResolvedIdentity type-only
//（subagent-access.ts，边界检查登记边）。
// [接线完成 2026-09-13 design-code-sync] 壳（subagent-service.ts）组装 ChatTurns 实例
// 并注入上述双向协作闭包（SubagentLifecycle 的 C-4/C-5 回调同步改指本聚合显式接口）；
// run-orchestration 折算行回落至 800 锁定线内，头部自述已按接线后现实校准。
//
// [R1 打样模式——R4 落地]（模式权威定义见 session-baselines.ts 文件头）
// 1. 依赖注入形态：deps 全晚绑定闭包（构造期零求值）——#1 留壳共享依赖
//   （store/modelService/notifyHost/pool/worktreeManager）
//   getter 现读同一实例；会话基线运行时可变态
//   （mainSessionId/streamSink/uiObservability/pi/cwd）经壳 getter 现读；R3 聚合显式
//    接口（finalizeFailed/finalizeAborted/archiveSubagent）壳装配指
//    SubagentLifecycle 实例方法。
// 2. 只搬不改：方法体除依赖通道替换（this.X → this.deps.Y()）外逐字节保留——
//    通道替换清单 = 上方「本聚合 → RunOrchestration」六项协作回调；Continuation
//    协作范围内部互调（continuationFor/kickOffChatTurn 等）随族同迁，保持 this 直调。
// 3. 模块常量：随唯一消费主体
//   （killStaleChildBeforeDispatch）自 run-orchestration 迁入；PRIORITY_BACKGROUND /
//    MS_PER_SECOND / SECONDS_PER_MINUTE 消费常量叶子文件 service-constants.ts。


import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { ConcurrencyPool } from "../assembly/concurrency-pool.ts";
import {
  ConversationContinuation,
  type ContinuationDispatchInput,
  type ContinuationTurnHandlers,
} from "../assembly/conversation-continuation.ts";
// [subagent-message-steer] 受理回执形态词表（deliverChatMessage 返回值）。
import type { ChatMessageDeliveryForm } from "./chat-delivery-queue.ts";
// [subagent-message-steer] 承诺队列工厂类型（deps 注入面）。
import type { ChatDeliveryQueue } from "./chat-delivery-queue.ts";
// [subagent-message-steer] best-effort 留痕（steer 协议错误吞错降级）。
import { bestEffort } from "../assembly/best-effort.ts";
import { updateFromEvent } from "../persistence/subagent-execution.ts";
import { settleTurnToIdle, type SubagentTurnSettlementOutcome } from "../persistence/subagent-finalize.ts";
import type { SubagentTurnWriteGate } from "../persistence/subagent-store-turns.ts";
// [W1/R1 方案 A] 锚派生单点（reopenRecord 闭包分派）+ zcode 新锚 binding 补写原语
//（D1b 边界③根治——回填点补写对齐 pi 链 writeBindingForRecord）。
import { transcriptAnchorOf } from "../assembly/cold-lookup.ts";
import { markChildExitedInMirror } from "../pi/process/spawned-children.ts";
import type { AgentOutcome, ResumeAnchor } from "../pi/types.ts";
import type { PiRunnerPort } from "../pi/port.ts";
import { buildSpawnRunParams, buildSpawnRunCallbacks, toAgentOutcome, type PiRunContext } from "../pi/runner/run-task.ts";
import type { ChildBridgeBootstrapCallbacks } from "../pi/runner/host-bridge-bootstrap.ts";
import type { UiRequestHandler } from "../ui/ui-types.ts";
import { splitModelRef, joinModelRef } from "../../shared/model-ref.ts";
import { hasLiveProcessHandle } from "../lifecycle/lifecycle-predicates.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
import type { NotifyHost, PiLike } from "../notify/notify-host.ts";
import type { SubagentStore } from "../persistence/subagent-store.ts";
// [R3] ResolvedIdentity 接口本体在 subagent-access.ts（生产者 resolveIdentity 所属聚合），
// 本聚合单向 type import（D-R3-2 同款非环形态，边界检查登记边）。
import type { ResolvedIdentity } from "./subagent-access.ts";
import { createBackgroundStream, type StreamSink } from "../assembly/stream-sink.ts";
import type { UiRequestObservability } from "../ui/ui-request-observability.ts";
import type { WorktreeManager } from "../worktree/worktree-manager.ts";
import type { SubagentResult, SubagentState } from "../domain/subagent-model.ts";
import type { AgentEvent, ExecuteOptions } from "../assembly/types.ts";

import { PRIORITY_BACKGROUND } from "./service-constants.ts";
// [§1.4 (b)] pi 条目通道 best-effort 执行（stale pi 抛错留痕不冒泡）。
import { bestEffortPiCall } from "../assembly/best-effort.ts";
import type { AgentStreamSink } from "../../shared/agent-stream.ts";

/** 启动重放扫描子代理列表的上限（与收尾/对账扫描同口径）。 */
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
 * - 会话基线 getter（getMainSessionId/getStreamSink/getUiObservability）：initSession
 *   注入的运行时可变态现读（SessionBaselines 经壳 getter 透传）。
 * - R3 聚合显式接口（finalizeFailed/finalizeAborted/archiveSubagent）：意愿动作收尾
 *   的跨聚合协作（壳装配指 SubagentLifecycle 实例方法）。
 * - RunOrchestration 协作回调（taskSpecWithModel/outcomeToAgentResult/
 *   settleOneShotTurn/writeBindingForRecord/effectiveMaxConcurrentFor/
 *   resolveChatEnginePort）：与 run 域编排共享的编排原语，经壳编排指
 *   runOrchestration 实例方法（G2「经壳编排」形态，workflow-dispatch 同款）。
 */
export interface ChatTurnsDeps {
  /** [D4 下沉] assertReady 断言（本体在 SessionBaselines，壳转发）。 */
  readonly assertReady: () => void;
  /** SubagentStore（#1 留壳共享依赖；运行中句柄回填 reportSessionTransition / Continuation
   *  revive register 面 / 回合簿记原语 settleTurn·startTurn·markReopened）。 */
  readonly getStore: () => SubagentStore;
  /** ModelConfigService（finalizeTurnToIdle 的 FinalizeDeps）。 */
  readonly getModelService: () => ModelConfigService;
  /** 进程 cwd（Continuation worktree 重建锚点）。 */
  readonly getCwd: () => string;
  /** WorktreeManager（Continuation worktree 重建 + finalizeTurnToIdle 的 FinalizeDeps）。 */
  readonly getWorktreeManager: () => WorktreeManager;
  /** NotifyHost（Continuation 通知侧 + FinalizeDeps 注销侧）。 */
  readonly getNotifyHost: () => NotifyHost;
  /** ConcurrencyPool（chat 回合的并发槽）。 */
  readonly getPool: () => ConcurrencyPool;
  /** pi 句柄（worktree 冲突 appendEntry + FinalizeDeps manifest 写失败 appendEntry；
   *  initSession 晚绑定）。 */
  readonly getPi: () => PiLike | null;
  /** 根 session id（engine_open 归属键权威源；runCtx 注入）。 */
  readonly getMainSessionId: () => string | null;
  /** UI streaming sink（createBackgroundStream 的 widget 通道）。 */
  readonly getStreamSink: () => StreamSink | null;
  /** UI observability（stream 通道形态判据 getMode）。 */
  readonly getUiObservability: () => UiRequestObservability;
  /** [§1.4 (a)] 回合结束收尾的「句柄就绪」现读判定（本体 SessionBaselines.usablePiOrSkip）：
   *  pi 绑定可用返回句柄；作废（会话替换窗）/未注入返回 null（调用方降级跳过 pi 写，
   *  磁盘侧不受影响）。 */
  readonly waitForPiReady: (context: string) => PiLike | null;
  /** [R3 SubagentLifecycle 显式接口] 回合 run 失败的收尾（kickOffChatTurn catch 面）。 */
  readonly finalizeFailed: (record: SubagentState, err: unknown) => Promise<SubagentResult>;
  /** [R3 SubagentLifecycle 显式接口] one-shot 回合排队中被 abort 的收尾（[U5] cancel 语义
   *  settle）。 */
  readonly finalizeAborted: (record: SubagentState) => Promise<SubagentResult>;
  /** [R3 SubagentLifecycle 显式接口] close 收尾资源编排（source 供留痕；v13.1 D1 后
   *  只由 close 的立即路径调用——无「收尾回合通知之后」时序约束）。 */
  readonly archiveSubagent: (record: SubagentState, source: string) => Promise<void>;
  /** [RunOrchestration 协作回调] engine.run taskSpec 装配单一来源（executeOptions
   *  协议映射 + model = 子代理留痕词形覆盖 + thinkingLevel = 子代理盖章解析产物
   *  携带——F1-17，调用参数显式档位优先）。 */
  readonly taskSpecWithModel: (
    opts: ExecuteOptions,
    model: string | undefined,
    thinkingLevel: string | undefined,
  ) => AgentCallOpts;
  /** [RunOrchestration 协作回调] AgentOutcome → execution SubagentResult 单一映射源
   * （含 sessionFile 回填 + binding 落盘）。 */
  readonly outcomeToAgentResult: (record: SubagentState, outcome: AgentOutcome) => SubagentResult;
  /** [RunOrchestration 协作回调] one-shot 回合结束收尾（成功/失败 settle + abort cancel
   *  语义 + D7 workflow origin 分支）。[modeless 波1] 消费方只剩 workflow 域
   *  runAndFinalize（chat 域全子代理改经 Continuation 回合结束记录）。 */
  readonly settleOneShotTurn: (
    record: SubagentState,
    result: SubagentResult,
    aborted: boolean,
    expectation?: import("../persistence/subagent-store-turns.ts").SubagentTurnExpectation,
    pendingBashTaskIds?: readonly string[],
  ) => Promise<void>;
  /** [RunOrchestration 协作回调] 子代理绑定 sidecar 写（sessionFile 回填点统一入口，
   *  含 acquireWriteLease 写权声明）。 */
  readonly writeBindingForRecord: (record: SubagentState) => void;
  /** [RunOrchestration 协作回调] 分层并发配额（depth 越深可用配额越少，下限 1）。 */
  readonly effectiveMaxConcurrentFor: (record: SubagentState) => number;
  
  readonly getRunnerPort: () => PiRunnerPort;
  
  readonly getUiRequestHandler: () => UiRequestHandler | undefined;
  
  readonly getHostBridgeCallbacks: () => ChildBridgeBootstrapCallbacks;
  
  readonly getSendRawStdout: (subagentId: string) => ((lines: string[]) => void) | undefined;
  
  readonly getChatDeliveryQueue?: (subagentId: string) => ChatDeliveryQueue | undefined;
}

/**
 * Continuation 协作范围聚合：chat 域回合编排（[D-R4-1 兑现] 自 run-orchestration 拆出）。
 *
 * 字段所有权（r0-inventory 清单①）：#31 continuations（Continuation 实例表）——
 * 本聚合唯一写者；壳 dispose 经 clearContinuations() 显式接口触达（C-4 兑现），
 * 字段壳零感知。
 */
export class ChatTurns {
  private readonly deps: ChatTurnsDeps;

  constructor(deps: ChatTurnsDeps) {
    this.deps = deps;
  }

  // [R4 等价形态复刻] mainSessionId 经 getter 转发 deps（属性访问形态保留——TS 对
  // getter 可做 null 收窄，runCtx 条件 spread 的类型推导与壳内原形态一致；函数调用
  // 形态 this.deps.getMainSessionId() 不参与收窄）。
  private get mainSessionId(): string | null {
    return this.deps.getMainSessionId();
  }

  // [H1 U6] resumesInFlight（子代理级在途 resume 检查，[review MF1]）随 resumeColdTurn
  // 退役删除——Continuation 的 activeRunId 同步占位单飞（dispatchTurnGuarded）构造性
  // 承接防双写者语义。chatTurnRoutes（subagentId 键反向通道路由表）随 interact 面退役删除。

  /**
   * [H1 U2] ConversationContinuation 实例表（subagentId 键）：子代理的续聊编排承载
   * （§3.4）。[modeless 波1] 创建点 = 全子代理首回合派发前（四象限归并）/ message
   * 到达；清理点 = 子代理终态化路径（onRecordFinalizedCleanup）。跨重启冷查
   * （cold-lookup）重建会创建新子代理对象——continuationFor 对缓存实例做绑定
   * 一致性检查，换新即重建。
   */
  private readonly continuations = new Map<string, ConversationContinuation>();

  // [H1 U6] 旧 chat 域投递/续回合链已整体退役：deliverToRunning 消费链（V2 决策 3）、
  // resumeColdTurn（检查链 + 执行态信号清除 + resume 锚点组装——迁 Continuation
  // dispatchTurnGuarded / dispatchTurnAsync）、EPIPE/steer 协议知识（随 interact 面消亡）。

  /**
   * message 统一投递入口（modeless：全子代理）——经 ConversationContinuation.onMessage
   *（§3.4 / D4 状态迁移表 / [subagent-message-steer] 受理入队语义）：
   *
   *   - running（回合之间 idle）→ 先兑付持久承诺（补投 FIFO）→ 新回合派发（新 run +
   *     resume 锚点，record.sessionFile 续写）；
   *   - running（有在途回合）→ 受理入队 + steer 送达（先承诺后受理；插播失败/不支持
   *     承诺留守）；
   *   - idle → revive 翻边（引擎 conversation 能力轴 message 资格 + tryEnterRunning）。
   *
   * @param 子代理目标子代理（messageHandler 已做归属校验 + 升级 gate）
   * @param text 消息正文
   * @param clientUuid 幂等键（工具层 toolCallId 透传；同键重复受理只投一次）
   * @returns 受理回执的送达形态（dispatched / steer / queued）
   */
  async deliverChatMessage(
    record: SubagentState,
    text: string,
    clientUuid?: string,
  ): Promise<{ delivery: ChatMessageDeliveryForm; deduped: boolean }> {
    this.deps.assertReady();
    return this.continuationFor(record).onMessage(text, clientUuid);
  }

  /**
   * pi 会话形态回合的 detached 编排（[W3 协议形态 → H1 U6 定形]）：回合经协议 run
   *（会话形态 resume{subagentId, resume?}）发往 pi-subagent-cli 引擎进程——
   *   - 应答时点 = agent_settled（D7 定案：pi 的 compact/收尾在 agent_end 后执行，
   *     agent_end 即 kill 会截断收尾；one-shot 的 agent_end 即终态语义不归本方法）；
   *   - 流式 delta 经 run 作用域反向通道回流（runId 键 ctx.stream）；[H1 U6] 回合
   *     相位帧反向通道与 subagentId 键路由已随 chat 域相位机退役，
   *     中段刷新 = run 事件通道既有事件、settle 交棒 = run 应答驱动；
   *   - chat 域不接 event 运行日志（pi 子代理 session JSONL 即原生数据源——运行日志
   *     接线仅 workflow 域 SAR 与非 pi 引擎路径）。
   *
   * [H1 U2 / D6 泛化] 本方法是 pi 引擎 background 派发的共享主干（one-shot 与
   * Continuation 回合同路）。`continuation` 存在 = Continuation 回合（chat 域统一进
   * run 域的新编排）：
   *   - 应答/reject/acquire 打断三分回调回流 Continuation（回合末分流 D7 单点收敛）；
   *   - 不终态化 acquire-abort（打断 ≠ cancel——子代理保持 running）；
   *   - 回合末通知归属 Continuation 双闸（成功 gate→route / 失败独立载荷过门），
   *     主干尾部回注跳过（防双 route）。
   * [modeless 波1] continuation 必填化：one-shot 主干分支（settleOneShotTurn 终态
   * 收尾 + 尾部回注）随四象限归并消亡——全子代理的回合都是 Continuation 回合
   * （万物可续：回合结束 settleTurn 留守、失败 MF-6 落 idle 可恢复）。one-shot 语义
   * 终态收尾只剩 workflow 域（runAndFinalize → settleOneShotTurn D7 分支）。
   */
  kickOffChatTurn(
    record: SubagentState,
    opts: ExecuteOptions,
    identity: ResolvedIdentity,
    signal: AbortSignal | undefined,
    priority: number,
    /** 续聊锚点（协议 ResumeAnchor）：run.params.resume.resume。undefined = 新 session。 */
    resume: ResumeAnchor | undefined,
    /** Continuation 回合回调面（[modeless 波1] 必填——见方法头注释）。 */
    continuation: ContinuationTurnHandlers,
  ): void {
    
    
    const stream = createBackgroundStream(record.id, this.deps.getStreamSink(), this.deps.getUiObservability().getMode());

    
    
    
    
    
    
    
    void (async () => {
      try {
        await this.deps.getPool().acquire(priority, this.deps.effectiveMaxConcurrentFor(record), signal);
      } catch {
        // S1: 排队中被 abort（signal.aborted）走 cancelled，与已运行被 abort 一致。
        // [H1 U2] Continuation 回合例外：abort 来源可能是打断（D2——回合级 signal，
        // 子代理保持 running）而非 cancel（子代理级，cancelBackground 已终态化）。
        // 不终态化（abort 不终态化），经 onAbandoned 回流 Continuation（cancel 场景
        // 该回调内终态检查 early-return，行为等价）。
        continuation.onAbandoned();
        return;
      }
      try {
        const outcome = await this.runChatTurn(record, opts, identity, signal, stream, resume);
        if (outcome.sessionFile !== undefined) {
          record.sessionFile = outcome.sessionFile;
          record.transcriptRef = undefined;
          this.deps.writeBindingForRecord(record);
        }
        continuation.onSettled(outcome);
      } catch (err) {
        // 回合 run 失败（prepare 期 reject / 引擎进程死亡 / cancel 后未收敛合成终态）：
        // [modeless 波1 / MF-6] 不销毁对话，回退可恢复（session 文件在盘，续聊 run
        // 接续）。cancel 抢先时子代理已终态化（Continuation 内终态检查），仅吞错。
        continuation.onRejected(err);
      } finally {
        this.deps.getPool().release();
        // streaming widget 清除（回合结束，幂等——续回合 delta 落已 dispose 的 stream 为 no-op）。
        stream?.dispose();
      }
    })();
  }

  // ── kickOffChatTurn 派发主干的分段 helper（[metrics-gate cyclo 偿还] IIFE 原地拆解）──
  // 行为保持总依据：各自片段自 kickOffChatTurn 的 IIFE 逐字节搬移（判据 / 调用次序 /
  // 回调闭包时序零变化）；分流判据在调用点保留，分段体内的 await 链与原内联形态同构。

  
  private async runChatTurn(
    record: SubagentState,
    opts: ExecuteOptions,
    identity: ResolvedIdentity,
    signal: AbortSignal | undefined,
    stream: AgentStreamSink | undefined,
    resume: ResumeAnchor | undefined,
  ): Promise<AgentOutcome> {
    const observedEvent = (event: AgentEvent): void => {
      updateFromEvent(record, event);
    };
    const runCtx: PiRunContext = {
      subagentId: record.id,
      ...(record.slug !== "" ? { identity: { slug: record.slug, startedAt: record.startedAt } } : { identity: { startedAt: record.startedAt } }),
      signal,
      ...(stream !== undefined ? { stream } : {}),
      ctxModel: identity.resolved.model,
      onEvent: observedEvent,
      ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
      ...(this.mainSessionId !== null && this.mainSessionId !== ""
        ? { mainSessionId: this.mainSessionId }
        : {}),
      resume: {
        subagentId: record.id,
        ...(resume !== undefined ? { resume } : {}),
      },
      askUser: this.deps.getUiRequestHandler(),
      hostBridge: this.deps.getHostBridgeCallbacks(),
      sendRawStdout: this.deps.getSendRawStdout(record.id),
    };
    return toAgentOutcome(
      await this.deps.getRunnerPort().run(
        buildSpawnRunParams(this.deps.taskSpecWithModel(opts, record.model, record.thinkingLevel), runCtx),
        buildSpawnRunCallbacks(runCtx),
      ),
    );
  }

  

  // [H1 U6] chat 域相位机整族已随旧协议回合相位通道退役删除（语义迁移归属）：
  //   - handleChatTurnPhase（settled/idle/failed/active 相位分诊）
  //     → settle 交棒 = run 应答驱动（Continuation onRunSettled，先于回合结束记录）。
  //     无守护段：原回合开跑武装（armMidTurnNoProgress）/ 中段刷新 / settle 交棒
  //     （noteTurnSettledFromProtocol）随 settled-watchdog 本体一并删除（D9，
  //     2026-09-26 用户裁决）——引擎活着但事件不达的场景不再自动回收。
  //   - armChatIdleTimer（idle 相位帧 → idle timer 挂载）→ 相位帧消费方退役；
  //     [u7a 重接] arm 语义由 Continuation.settleTurnSuccess 回合结束记录后的
  //     回合结束在途翻边承载（活句柄保活 + D5 在途推送，见 conversation-continuation.ts）
  //     ——idle 子代理留内存可续聊、不终态化（原 30 天内存回收机制已退役，见 ADR）。
  //   - backfillChatAnchor（idle 帧锚点回填）→ sessionFile 回填改由 run 应答
  //     outcome.sessionFile 承载（+ writeBindingForRecord 落盘，UF-1）。
  //   - onChatTurnFailed（failed 相位分诊）→ Continuation.onRunSettled 失败分支
  //     统一收尾（settleTurnToIdle outcome=failed + 失败通知，D7）。
  //   - settleChatRoundFromResponse（首回合成功 settle 载体）→ 语义按 D7 迁移清单并入
  //     Continuation.settleTurnSuccess（round+1 / result=content / 门→route；
  //     closeAfterRound 消费随 v13.1 D1 整体退役、base 推进退役不迁移）。
  //   - terminateChatSession / chatHandleFor（interact cancel/close 终止意图）→
  //     随 interact 面退役：真实杀链 = 回合级 abort signal → 协议 cancel 帧（引擎侧
  //     杀链）+ 镜像置死记录（killRecordChildWithEscalation）+ 引擎退出链收割
  //     （engine-client teardownProcess，红线①）。

  
  runnerPortForSwitch(): PiRunnerPort {
    return this.deps.getRunnerPort();
  }

  /**
   * 首回合派发入口（[D-R4-1 兑现] RunOrchestration.executeViaEngine 的 Continuation
   * 协作回调面；[modeless 波1] 四象限归并后的唯一派发路径）：continuationFor
   * ensure + startFirstTurn（首回合 task = dispatchTurn([opts.task])，无 resume——
   * 新 session，锚点由 run 应答回填）。opts 全量透传（保 schema/maxTurns 等首回合
   * 声明——Continuation 续回合按子代理最小重建；identity 从 record.model 重建等价）。
   */
  startFirstChatTurn(record: SubagentState, opts: ExecuteOptions): void {
    this.continuationFor(record).startFirstTurn(opts);
  }

  /**
   * Continuation 实例解析（ensure 语义）。跨重启 revive（cold-resurrect）会重建新
   * 子代理对象并 register——缓存实例的子代理绑定不一致时重建（Continuation 的
   * 状态写必须落 store 在册对象）。
   */
  continuationFor(record: SubagentState): ConversationContinuation {
    const existing = this.continuations.get(record.id);
    if (existing !== undefined && existing.boundRecord === record) return existing;
    const created = new ConversationContinuation(
      record,
      {
        dispatchChatTurn: (rec, input) => this.dispatchChatTurnForContinuation(rec, input),
        finalizeTurnOutcome: (rec, outcome, gate) => this.finalizeTurnToIdle(rec, outcome, gate),
        notifyComplete: (rec) => this.deps.getNotifyHost().notifyComplete(rec),
        notifyRecord: (n) => this.deps.getNotifyHost().notify(n),
        killStaleChild: (id) => this.killStaleChildBeforeDispatch(id),
        resumeClosedRecord: (rec) => {
          // D4 revive 宿主侧：register（跨重启重建后不在内存的形态）+ 迁移上报
          //（W16 类外状态写点同构——entry 落盘，live/reload 视图同步）。
          // [复活登记] 不在此发射——续跑回合的复活登记由回合开始写点（startTurn 的
          // emitPendingResumeRegister 注入位）统一承接：与回合结束注销同点成对，且覆盖
          // onMessage / drain / reopen 三入口；此处发射会对「消息打断在途回合（D2，
          // 无翻边发生）」的续聊误发幻影登记。
          this.deps.getStore().register(rec);
          this.deps.getStore().reportSessionTransition(rec);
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
        // resumeOrThrow 仅在锚在且不可解析时调用本闭包）。
        reopenRecord: (rec) => {
          const anchor = transcriptAnchorOf(rec);
          if (anchor === undefined) return false;
          return this.deps.getStore().markReopened(rec, anchor);
        },
        // [U2b 修复回合/D2] 回合开始簿记（store.startTurn）——Continuation 的唯一回合开始写点。
        startTurn: (rec, gate) => {
          this.deps.getStore().startTurn(rec.id, gate);
        },
        // [U5 / §3.2.5] worktree 绑定丢失自动重建（三失败形态在 outcome 判别联合内）。
        // [S5 修复] repoPath 传进程 cwd——与 create() 的 mainCwd 同源（record/session/
        // binding 全按 encodeCwd(cwd) 物理分区，扫得到子代理的进程 cwd 必与创建时
        // 一致）；reconstruct 不再依赖注册表反查（收尾 cleanup 已删条目）。
        rebuildWorktree: (rec) =>
          this.deps.getWorktreeManager().reconstruct(this.deps.getCwd(), rec.id, rec.patchFile),
        // [U5 / §3.2.5 形态②] apply 冲突用户可见提示（entry 落主 session，含 patch
        // 备份路径——prompt 前缀通道由 Continuation worktreeNotice 承担，双通道互补）。
        // [§1.4 (b)] best-effort：stale pi 抛错留痕不冒泡（PS-30，登记 §1.4）。
        notifyWorktreeConflict: (subagentId, patchFile) => {
          bestEffortPiCall(this.deps.getPi(), `worktree-rebuild-conflict entry (${subagentId})`, (active) => {
            active.appendEntry?.("subagent:worktree-rebuild-conflict", {
              id: subagentId,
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
            const pending = this.deps.getRunnerPort().steer(rec.id, text);
            void Promise.resolve(pending)
              .then((res) => onOutcome(res.delivered === true))
              .catch((err) => {
                bestEffort(err, `chat steer dispatch (${rec.id})`, "error");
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

  
  private chatSteerAvailable(_record: SubagentState): boolean {
    return true;
  }

  /**
   * 泛化派发主干的 Continuation 回合入口（§3.4 ②载荷组装——归自 resumeColdTurn
   * 现有实现）：model 身份重建（splitEngineModelRef，防多回合模型漂移探针 P-10）、
   * ExecuteOptions 组装（worktree 句柄）、detached 交棒 kickOffChatTurn（priority
   * = background，回合在 background 跑）。
   *
   * [modeless 波1] 首回合全量声明透传：input.firstTurnSpec（executeViaEngine 的
   * opts）存在时优先消费——schema/maxTurns/skillPath 等首回合声明不因走 Continuation
   * 编排而丢失（旧 chatMode 首回合亦有此缺口，归并后一并修复）；缺省（续回合）按
   * 子代理最小重建。task 恒以 input.task 为准（检查段可能注入 reopen 摘要 /
   * worktree 重建提示前缀），worktree 恒以 record.worktreeHandle 现值为准。
   * identity 恒从 record.model 重建（resolved 留痕词形往返自洽，等价；[R4/D6-④]
   * record.model 缺席 = 用户未指定 → resolved.model 留空、任务不带 model，与首回合
   * 「缺席不盖章」同语义）。
   */
  dispatchChatTurnForContinuation(record: SubagentState, input: ContinuationDispatchInput): void {
    const spec = input.firstTurnSpec;
    // [subagent-model-switch 第 0 层接线] 用户覆盖在场 → 解析覆盖值 + 新一回合启动
    // 盖章（§7.2 chat 域跨回合接线：第 0 层命中覆盖 → 本回合 record.model 盖新模型 →
    // taskSpec 自然带新值）。盖章时点语义 = 不变量 1「最近一回合启动模型」——新一回合
    // 启动前的最后取值点定值（重派视作新一回合启动的盖章动作，非切换对历史的改写，
    // 不变量 5 不受影响）。解析走 resolveModel 第 0 层参数（canonical ref 全等 +
    // auth + 档位候选链对新模型完整裁决，§6.2 记录形态）——覆盖值后来失效（模型
    // 下架 / 凭据撤销）在此抛错 → onTurnRejected 失败回合末分流（fail-fast 不降级）；
    // 档位不可用不抛错——解析链钳到同一模型的最高可用档（2026-12 四象限）。
    let identity: ResolvedIdentity;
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
      type MutableStampRecord = { -readonly [K in keyof SubagentState]: SubagentState[K] };
      (record as MutableStampRecord).model = joinModelRef(resolvedOverride.model);
      (record as MutableStampRecord).thinkingLevel = resolvedOverride.thinkingLevel;
      identity = { agent: record.agent, agentConfig: undefined, resolved: resolvedOverride };
    } else {
      // [R4/D6-④] 续聊 identity 重建对 record.model 判空：undefined = 用户未指定模型
      //（引擎自身缺省解析）——跳过 splitEngineModelRef 重建、resolved.model 留空，
      // 与首回合「缺席不盖章」同语义（禁空串哨兵：读侧水合归一后 "" 不再产生）。
      const splitModel =
        record.model !== undefined && record.model !== "" ? splitModelRef(record.model) : undefined;
      identity = {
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
    }
    const opts: ExecuteOptions =
      spec !== undefined
        ? { ...spec.opts, task: input.task, worktree: record.worktreeHandle }
        : { task: input.task, slug: record.slug, worktree: record.worktreeHandle };
    this.kickOffChatTurn(record, opts, identity, input.signal, PRIORITY_BACKGROUND, input.resume, {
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
  async killStaleChildBeforeDispatch(subagentId: string): Promise<void> {
    if (!hasLiveProcessHandle(subagentId)) return;
    markChildExitedInMirror(subagentId, "stale-child guard (dispatch)");
  }

  

  /**
   * 子代理终态化路径的宿主侧收尾汇聚点（[H1 U2] Continuation 实例清理——终态后
   * 容器不再接收 message，实例滞留即泄漏；[H1 U6] 路由注销侧已随 interact 面退役）。
   *
   * [U3 pi-workflow-run-resource-model] 终态补释：不经过回合 idle 收尾（finalizeTurnToIdle）
   * 就消亡的窗口实例在此兜底释放——「回合被打断后子代理直接归档/终态化」路径
   * 没有回合结束记录，漏释 = 薄壳随子代理滞留（G1）。fire-and-forget：本汇聚点是同步
   * 链（doFinalizeRecord onFinalized 钩子），disposeAll 自身收集失败留痕不抛。
   */
  onRecordFinalizedCleanup(subagentId: string): void {
    this.continuations.delete(subagentId);
  }

  /**
   * [subagent-message-steer] 启动重放（消费方 = SubagentService.replayQueuedChat-
   * Deliveries，宿主 session_start 边沿 fire-and-forget）：扫描内存子代理集，对
   * 持有未结清承诺的子代理逐个补投（drainQueuedForReplay——archived/workflow/
   * 在途回合收窄闸在闸内）。范围 = 内存子代理（终态化/归档子代理不在内存恢复面
   * ——close 回执 pending:N 已申报，承诺随子代理死信；manifest-only 子代理本就
   * 无承诺写入面）。逐子代理隔离：单个失败留痕不阻断其余（与 continuation 容器
   * 的围栏纪律同形）。
   */
  replayQueuedChatDeliveries(): void {
    const store = this.deps.getStore();
    const seen = new Set<string>();
    const candidates: SubagentState[] = [];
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
   * 对话模式回合完成收尾：委托 settleTurnToIdle（子代理进 idle，保留内存 + worktree）。
   * 与 finalizeRecord 对称的委托方法，deps 同源注入。[H1 U2 / D7] 入参改回合结束 outcome
   * 判别联合（成功 = content / 失败 = reason——result 写入规则归 subagent-finalize 单点）。
   * Continuation 回合末分流（success/failed 两分支）消费；one-shot SP-5 共享点已
   * [U2b] 改直连 store.settleTurn（settleOneShotTurn 成功分支，不再经本方法）。
   *
   * [U3 pi-workflow-run-resource-model] 回合 idle 收尾追加窗口实例释放（设计 §3.3 决策
   * 2「回合 idle 即释放」+ 决策 1 按载体回收；接线点选取依据 = resolveRoundEnginePort
   * 注释的 settleTurn 拓扑核实结论——本方法是 chat 域回合结束的唯一编排收尾，成功/
   * 失败两分支同经此处）：簿记落 idle 后遍历 dispose 本回合窗口登记的引擎实例（薄壳
   * dispose = 孙进程同进程组连带收割）。disposeAll 幂等（无登记状态时 no-op）且
   * 单实例失败收集留痕不阻断收尾（U1/U2 同款围栏纪律）——释放失败不影响回合结束记录
   * 与后续 drain（下一回合经回合窗口解析单点重新创建实例，respawn 语义）。
   *
   * [fire-and-forget 收割] 窗口收割不 await（void），与本文件 onRecordFinalizedCleanup /
   * abortContinuationTurn 的既有 void 形态一致。理由：① dispose 的完成不 gate 任何
   * 下游——先摘后放（窗口状态同步摘除）后，续聊 drain 经回合窗口解析单点 respawn 新实
   * 例，与在途收割无共享状态；失败收集在 disposeWorkflowWindowEngineState 内部留痕；
   * ② 通知时延契约：settleTurnSuccess/settleTurnFailed 在本方法返回后立即发回合结束通
   * 知，await 收割会把通知钉在引擎进程回收时延上（2026-10-25 实测：runtime transport
   * 的 engine_close 宽限上界 CONTROL_CLOSE_GRACE_MS=3s，engine_closed 迟到时通知恒
   * 迟 3s——失败回合通知 <1s 预算被资源回收时延击穿，排查与修复记录见 git 提交
   * 2ed6f5133）。收割是资源回收面，通知是用户可见时延面
   * ，两者无数据依赖，不得互相阻塞。
   */
  async finalizeTurnToIdle(
    record: SubagentState,
    outcome: SubagentTurnSettlementOutcome,
    gate?: SubagentTurnWriteGate,
  ): Promise<boolean> {
    // [§1.4 (a)] 回合结束收尾的「句柄就绪」现读判定：pi 绑定可用 → 条目写落进当前权威
    // session（正常路径完成写）；作废（会话替换窗）/ 未注入 → null（下方 FinalizeDeps.pi
    // 走可选链跳过 pi 写，磁盘运行日志/manifest 面不受影响）。headless / 纯内存测试
    // 形态恒返回 null，零等待。
    const roundFinalPi = this.deps.waitForPiReady(
      `turn final to idle (record=${record.id}, outcome=${outcome.kind})`,
    );
    // [R3 A10] 透传调用方 gate（expect + 引擎侧本次回合 pending ids）；不在此强制读盘
    // 派生（缺省才由 store 原语回退读盘）。
    const settled = await settleTurnToIdle(
      {
        worktreeManager: this.deps.getWorktreeManager(),
        store: this.deps.getStore(),
        modelService: this.deps.getModelService(),
        pi: roundFinalPi,
        emitUnregister: (id, st) => this.deps.getNotifyHost().emitPendingUnregister(id, st),
      },
      record,
      outcome,
      gate,
    );
    return settled;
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
   * `this.continuations.get(id)?.abortAndClearQueue()`（SubagentLifecycle deps 的
   * abortContinuationTurn 回调）：回调经壳装配指本聚合接口。[v13.1 D1] 内存队列
   * 已删，本接口只做回合级打断（打断 = 回合级 signal 中止 + 窗口引擎态 dispose，
   * 无排队语义——方法名不含 queue 即此原因）。
   *
   * [U3 pi-workflow-run-resource-model] 打断面窗口实例补释：消费方 = cancelBackground /
   * disposeAllRecords 的立即打断路径——被取消回合不再有回合结束记录（回合身份已废弃，迟到
   * 应答按迟到丢弃，settleTurn 不可达），其窗口实例若不在此释放，cancel 中断的
   * 子代理在续聊/归档前会一直持有薄壳（G1：回合已死、进程常驻）。释放与引擎停回合链
   * （killRecordChildWithEscalation）正交：薄壳 dispose 收割自身进程组，子代理侧
   * 镜像记录不受影响；续聊 revive 的新回合经回合窗口解析单点重新创建实例（respawn）。
   * fire-and-forget（同步打断链无 await 位；disposeAll 失败收集留痕不抛）。
   */
  abortContinuationTurn(subagentId: string): void {
    this.continuations.get(subagentId)?.abortActiveTurn();
  }

  /**
   * [v13.1 D1] 在途执行查询（Continuation.activeRunId 权威）——close 忙时拒绝 vs
   * 立即归档的分流判据。进程镜像判据（isResumable）对协议回合存在 spawn 窗/镜像未注册
   * 的误判面，在途执行状态是单一权威。
   */
  hasActiveContinuationTurn(subagentId: string): boolean {
    return this.continuations.get(subagentId)?.hasActiveTurn === true;
  }
}
