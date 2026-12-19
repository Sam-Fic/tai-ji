/**
 * EventInterpreter — 消费 PiTranslatedEvent[]，执行业务编排（R1 重构）。
 *
 * [定位] service 层。承接 EventAdapter（infra 纯翻译器）产出的中间事件，做副作用：
 *   1. plugin hook 触发（onBeforeToolCall 阻断/改写、onAfterToolResult 改写、onPiEvent 观测）
 *   2. file_changes diff（turn 内写操作实时 + agent_end 最终对账）—— 经 IFileChangeDiff port
 *      （W18 采集异步化：diffChain 串行链 + turnGen 代际 + turnFinalizing 压制，03 D3-3）
 *   3. context 事件失效（sessionService.applyContextUpdate——W12 起只做 usage 实例失效，
 *      context.update 广播由快照应用后的挂钩发布）
 *   4. extension-ui 路由到 server（注册超时）
 *   5. subagent/workflow record 失效信号（W18 D4：entry_appended 主信号 + bg-notify/
 *      workflow-result/tool-call-end 兜底信号 → onRecordEntriesInvalidated——事件直写
 *      退役，数据写路径唯一 = journal 派生视图重算（sessionService 派生缓存是派生视图快照镜像））
 *
 * 持有的可变态（从 event-adapter 迁来）：
 *   - currentMessageId（message_start 设置，file_changes 挂载目标）
 *   - writeContents（本 turn write 工具写入的 content，untracked 行数回退用）
 *   - diffChain / turnGen / turnFinalizing（W18 帧序三件套）
 *
 * [T4 协作对象拆分] 五个特性域中状态侧独立、与主循环无时序耦合的四域抽为同目录协作对象
 *（本类构造时装配、方法委托；协作对象不持本类引用，只收窄接口回调）：
 *   - event-interpreter-gen-stats.ts：LlmWindowSampler——composer-gen-stats LLM 请求窗口
 *     状态机（turnStartedAt / llmWindowDurationMs 配对消费，登记方向 ①）
 *   - event-interpreter-settled-delay.ts：AgentSettledDelayer——agent_settled V7 延迟注入
 *     + disposed 销毁短路（登记方向 ②）
 *   - event-interpreter-compaction.ts：CompactionNotifier——compaction 双事件到 WS 帧 +
 *     副作用回调的纯同步编排（无内部状态，不牵动主循环时序，评估为低风险）
 *   - event-interpreter-file-changes.ts：FileChangesEmissionState——file_changes 发射状态
 *     （宿主锚 / 内容签名去重 / 迟到守卫日志），不持 diffChain（帧序三件套仍在主类）
 * 保留在本类：file_changes 帧序三件套（diffChain/turnGen/turnFinalizing 与 turn-start/end、
 * tool-call hook 链交织，抽取牵动主循环时序）、session-manager 路由（单 case 5 行透传，
 * 不构成独立变化原因量）、occupancy 原语与 UserStoppedGate（多模块共享原语/门面，非本类私有域）。
 *
 * [ADR-0024 D5] git 作为唯一真值源：写操作后 diff 当前 git status，agent_end 推 ready 全集。
 * 非 git 仓库 / cwd 缺省 → 跳过 diff（不推 file_changes）。
 * [R-09] turn-start 不再采 baseline——diffSnapshots 输出只依赖 current（死参数已删）。
 *
 * 依赖经构造注入：send（WS 帧）、fileChangeDiff（port，git 纯函数经组合根注入）、
 * 各业务回调（executeHooks / contextUpdate / thinkingLevel / extension-ui 路由）。
 */
import type { ServerMessage, ServerMessageMap, ServerMessageType } from '@taiji/shared'
import type { FileChange } from '@taiji/shared'
import { SUBAGENT_TOOL_NAMES, WORKFLOW_TOOL_NAMES } from '@taiji/shared'
// subagent-record 词表单源 core（与 subagent-extractor/event-adapter 同源消费；
// workflow-record 词表随 E28 读臂拆除退役，失效链只剩 subagent 域 + journal 收敛边沿）
import { SUBAGENT_RECORD_CUSTOM_TYPE } from '@zhushanwen/subagent-core'
// [chat-flow-consistency D1] occupancy turn 维声明式状态机基建（ADR-0152 第 5 条承接）
import { defineStateMachine } from '@zhushanwen/state-machine'
// [M5] smart-context 落盘信号词表与解析（extension-protocol 单源；写侧扩展 / 读侧 runtime 同值依赖）
import { parseCompactionPersistSignal, SMART_CONTEXT_NOTICE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { CompactionNotifier } from './event-interpreter-compaction.js'
import { LlmWindowSampler } from './event-interpreter-gen-stats.js'
import { AgentSettledDelayer } from './event-interpreter-settled-delay.js'
import { FileChangesEmissionState } from './event-interpreter-file-changes.js'
// [chat-log T-b1] 内容块全量体簿记（块闭合记录帧的来源，抽取自本文件）
import { BlockTextTracker } from './event-interpreter-block-tracker.js'
// [chat-log T-b2] message.turn_complete 记录帧构造单点（agent_end 翻译点双发的记录侧）
import { buildTurnCompleteFrame } from './event-interpreter-turn-complete.js'
import { attachLiveUserKey, userKeyRegistry, type UserKeyRegistry } from './user-key-registry.js'

import { toErrorMessage } from '../../utils/errors.js'
// [fix-chat-flow-stuck A-6] occupancy 转移边沿 → runtime-checkpoint 占用快照搭车刷新（best-effort 旁路）
import { refreshCheckpointOnOccupancyEdge } from './crash-forensics-hooks.js'
import type { SessionManagerAction, CanvasMarkerAction } from '@zhushanwen/extension-protocol'
// notify 通道 customType 词表单源（extension-protocol，与壳写点同源）；smart-context 落盘信号
// 词表与 details 判读同源（C1 分界行实时化，扩展写侧同源消费）
import {
  SUBAGENT_BG_NOTIFY_CUSTOM_TYPE,
  WORKFLOW_RESULT_CUSTOM_TYPE,
} from '@zhushanwen/extension-protocol'
import type { IFileChangeDiff } from '../ports/file-change-diff.js'
import type {
  ForceQuitSource,
  GenStatsSample,
  IManagedSessionView,
  PiTranslatedEvent,
  SessionOccupancy,
  SessionOccupancyStateStore,
  SessionOccupancyTransition,
  SessionTurnPhase,
  UserStoppedMarkStore,
} from './types.js'
// pi 事件名经常量表具名出口引用（pi1-disposition-chat-flow U3⑦，D5⑥ 字面量单点化——
// onPiEvent 派发载荷 / hook 变体判别的字符串完整值 = 扫描词表词，字面量直写即违规）
import { PI_EVENT } from '../../infra/pi/pi-protocol.js'

/**
 * [thinking-time-fix F1/E4] 出站时间戳盖章帧词表（协议契约见 @taiji/shared
 * ServerMessageMapBase 各帧 timestamp 字段注释）：pi 事件不带时间（实装锚点 node_modules/@earendil-works/pi-ai/dist/types.d.ts:625-653），帧出站时刻是最接近
 * 发生时刻的事实；时间由事实产生方（runtime）盖章一次，live 链所有消费者（core 两分区、
 * 多窗口、InflightTracker 快照）读同一值，不再各自 Date.now()。词表外帧不盖（协议未登记
 * 该字段，盖了也无消费方）。delta_batch 由拍批合并器自盖（它不经本 send，见
 * delta-batch-coalescer.ts buildBatchFrame）——出站盖章仍是每帧族单点。
 */
const TIMESTAMPED_FRAME_TYPES = new Set<string>([
  'message.message_start',
  'message.thinking_start',
  'message.thinking_end',
  'message.thinking_delta',
  'message.delta_batch',
  'message.block_end',
  'message.tool_call_start',
  'message.tool_call_end',
])

/** 帧出站前写 payload.timestamp = Date.now()（send 词表帧族的盖章单点，另一处 = delta_batch 合并器 buildBatchFrame；快照/重建路径禁仿造）。 */
function stampOutboundTimestamp(frame: ServerMessage): void {
  if (!TIMESTAMPED_FRAME_TYPES.has(frame.type)) return
  const payload: unknown = frame.payload
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return
  ;(payload as Record<string, unknown>)['timestamp'] = Date.now()
}

/**
 * occupancy 的 idle 初值（session-occupancy-send-closure D3）：registerSession 初始化与
 * updateSessionOccupancy 对「记录尚无 occupancy 字段」的兜底合并共用。
 */
export const IDLE_SESSION_OCCUPANCY: SessionOccupancy = {
  turn: 'idle',
  compacting: false,
  bash: false,
  handingOff: false,
}

/**
 * turn 维声明式状态机（chat-flow-consistency §3.3 D1 采用 1，ADR-0152 第 5 条 session 域
 * 立项承接）：表形态 = **全组合合法表**——每事件 × 每状态一行（数组 from 定义期展开为逐态
 * 规范行，幂等 no-op 也是行）。现状「事件 → 目标值」的绝对式幂等 patch 是有意设计（任何
 * 事件在任何当前态都合法、写目标值幂等，乱序/重复事件不产生错误状态），不收紧为「只声明
 * 合法转移、表外拒绝」——否则会把现状合法的乱序形态（如 settling 中再收 turn-end）变成
 * illegal 抛错，违背「读侧零回归」。
 *
 * 迁移收益三件：转移表即文档（本声明即行为权威）；定义期词表外事件拦截（新事件未声明即
 * 定义期 throw——原靠 TS 联合类型静态拦、运行时无拦）；`generateTableTests` 穷举测试替代
 * 人肉（见 session-turn-machine.test.ts，4 态 × 6 事件全组合）。
 *
 * 只管 turn 维度：compacting/bash/handingOff 是正交两态布尔维（ADR-0080 先例，两态域
 * 布尔判定更严，不建机器），由原语层直接 patch（编排拆解见 applySessionOccupancyTransition）。
 * 挂点纪律（哪些链路允许发 'idle' 转移）：唯一合法来源 = agent_settled 副作用
 * （session-state-projection.ts）+ abort 型 1（有回合被中止，message-dispatcher）+ abort
 * await 失败收尾（message-dispatcher——pi 已退出/流错误时 agent_settled 不会再到的必要复位）
 * + 异常兜底（handleIsolatedEventError 的 settling 兜底、runAgentSettledEffects 的 idle 兜底）
 * + handled 终局回落（session-delivery-registry settleDispatching——命令接管后输入已消费，
 * 无回合要跑，dispatching 态直接回落 idle 终态事实）。
 *
 * 导出仅供测试消费（generateTableTests 穷举 + 词表派发点审计，session-turn-machine.test.ts）。
 */
export const SESSION_TURN_MACHINE = defineStateMachine({
  name: 'session-turn',
  states: {
    idle: {},
    dispatching: {},
    generating: {},
    settling: {},
  },
  initial: 'idle',
  events: {
    dispatching: {},
    generating: {},
    settling: {},
    idle: {},
    'reject-other': {},
    'full-reset': {},
  },
  // 全组合合法表：每事件 × 每状态一行（数组 from = 定义期展开逐态行），目标值即事件语义
  // （绝对式幂等 patch：任何态收事件都写目标值）。
  transitions: [
    { from: ['idle', 'dispatching', 'generating', 'settling'], on: 'dispatching', to: 'dispatching' },
    { from: ['idle', 'dispatching', 'generating', 'settling'], on: 'generating', to: 'generating' },
    { from: ['idle', 'dispatching', 'generating', 'settling'], on: 'settling', to: 'settling' },
    { from: ['idle', 'dispatching', 'generating', 'settling'], on: 'idle', to: 'idle' },
    { from: ['idle', 'dispatching', 'generating', 'settling'], on: 'reject-other', to: 'idle' },
    { from: ['idle', 'dispatching', 'generating', 'settling'], on: 'full-reset', to: 'idle' },
  ],
  errorPolicy: 'throw',
})

/** turn 机器事件词表（原语层编排用：该事件归机器裁决还是布尔维 patch）。 */
const TURN_MACHINE_EVENTS: ReadonlySet<string> = new Set(SESSION_TURN_MACHINE.events)

/**
 * 正交布尔维事件的 patch 语义（「转移表即文档」的布尔维部分）：事件 → SessionOccupancy
 * 布尔维 patch。turn 维事件不在表内（归机器）。full-reset 的布尔维全复位也在此声明
 * （与机器行「任意态 → idle」配对，二者由原语编排为一次合并写）。
 */
const BOOLEAN_DIMENSION_PATCHES: Partial<Record<SessionOccupancyTransition, Partial<SessionOccupancy>>> = {
  'compacting-start': { compacting: true },
  'compacting-end': { compacting: false },
  'bash-start': { bash: true },
  'bash-end': { bash: false },
  'handingOff-start': { handingOff: true },
  'handingOff-end': { handingOff: false },
  'full-reset': { compacting: false, bash: false, handingOff: false },
}

/**
 * occupancy 幂等写（session-occupancy-send-closure D3 十一挂点的统一写原语）：
 * patch 合并 → 四维全等比较 → **值变化才**写回 session 记录 + 广播 session.occupancy 帧。
 *
 * - 幂等：每个挂点直写目标值（非增量状态机），乱序/重复事件不产生错误状态——settling 中
 *   再收 turn-end 仍写 settling，retry/followUp 续跑（settling→generating）天然覆盖。
 * - 去重：全等比较挡住无变化帧刷屏（abort 兜底与 agent-settled 撞出双 idle 等场景）。
 * - publish 为 null/undefined 时（bus 未注入 / 测试）静默跳过广播，状态照常写——与
 *   dispatcher 其他 publish 点的 null-safe 惯例一致。
 *
 * 唯一写入口：全部挂点（interpreter #2-#6 经 onOccupancyTransition 回调、dispatcher
 * #1/#7-#9/#11 与 forceQuit/compact 兜底、deliverText 置位、agent_end/agent_settled 副作用、
 * onSessionExit 全复位）均已改调 applySessionOccupancyTransition（u3b 迁移完成）；
 * 本函数降级为原语的内部机制（合并 + 去重 + state-topic 广播路径），不再被挂点直调。
 * OccupancyPublisher 取 IMessageBus 的结构化窄视图（只依赖 publish，test mock 友好）。
 */
/** session.occupancy 帧载荷（wire 形态单一来源：update 与 announce 两站点共用）。 */
function occupancyFramePayload(sessionId: string, occupancy: SessionOccupancy) {
  return {
    sessionId,
    turn: occupancy.turn,
    compacting: occupancy.compacting,
    bash: occupancy.bash,
    handingOff: occupancy.handingOff,
  }
}

export function updateSessionOccupancy(
  session: Pick<IManagedSessionView, 'id' | 'occupancy'>,
  publish: { publish(sessionId: string, msg: ServerMessage): void } | null | undefined,
  patch: Partial<SessionOccupancy>,
): void {
  const prev = session.occupancy ?? IDLE_SESSION_OCCUPANCY
  const next: SessionOccupancy = { ...prev, ...patch }
  if (
    prev.turn === next.turn
    && prev.compacting === next.compacting
    && prev.bash === next.bash
    && prev.handingOff === next.handingOff
  ) return
  session.occupancy = next
  publish?.publish(session.id, { type: 'session.occupancy', payload: occupancyFramePayload(session.id, next) })
  // [fix-chat-flow-stuck A-6] 占用快照随转移边沿刷进 runtime-checkpoint（best-effort 旁路，
  // hooks 内异常隔离 + 归并值翻转才落盘——否则「占用中 runtime 崩溃」的磁盘快照恒 idle，
  // reattach 的 occupied 豁免判据永不命中）。广播主链先行，旁路收尾。
  refreshCheckpointOnOccupancyEdge(session.id, prev, next)
}

/**
 * occupancy 宣告原语（chat-flow-consistency D1 定稿裁决：宣告事件不进机器——它是
 * 「强制广播当前值」的宣告语义（registerSession 宣告帧收编，Gate B V6b④），全等去重短路
 * 时的必达补发，归写回/广播层保留为原语特例）：合并/转移均为 no-op，跳过全等去重强制广播
 * 当前派生视图——对象初值即 idle 时全等去重会短路广播，而宣告帧职责恰恰是「宣告」（重订阅
 * 回放必达），不是「转移」。走 state-topic 通路双路径。
 */
export function announceSessionOccupancy(
  session: SessionOccupancyStateStore,
  publish: { publish(sessionId: string, msg: ServerMessage): void } | null | undefined,
): void {
  const current = session.occupancy ?? IDLE_SESSION_OCCUPANCY
  publish?.publish(session.id, { type: 'session.occupancy', payload: occupancyFramePayload(session.id, current) })
}

/**
 * 单一转移写原语（session-dead-structural-fixes D2；chat-flow-consistency D1 迁移为
 * 机器声明 + transition 唯一入口）：封闭转移枚举的唯一入口，内部原子完成「turn 维机器
 * transition（SESSION_TURN_MACHINE 全组合合法表裁决）+ 布尔维 patch 合并 → 幂等比较 →
 * 广播」。
 *
 * - 通路归属：广播走既有 state-topic 通路（bus.publish = 实时广播 + 快照写入/重订阅回放
 *   双路径，见 MessageBus topicOf 分流），禁止绕过 state topic 裸 publish。
 * - 跨维事件编排拆解（D1 §3.4）：机器只管 turn 维度；compacting/bash/handingOff 布尔维
 *   由原语直接 patch——full-reset 同时动 turn 与三布尔，拆为「机器 transition + 布尔维
 *   patch」一次合并写。
 * - 机器 errorPolicy 'throw'：词表外事件在枚举类型层已拦；运行时兜底（as 绕过类型）由
 *   defineStateMachine 定义期自检 + 表外抛错承接。
 *
 * u3b 挂点迁移完成后本原语是唯一写入口；绕开原语的直写在编译期红（约束 C-data-19）。
 */
export function applySessionOccupancyTransition(
  session: SessionOccupancyStateStore,
  publish: { publish(sessionId: string, msg: ServerMessage): void } | null | undefined,
  transition: SessionOccupancyTransition,
): void {
  if (TURN_MACHINE_EVENTS.has(transition)) {
    const prev = session.occupancy ?? IDLE_SESSION_OCCUPANCY
    // 枚举成员判定收窄：transition 经 Set.has 判定后仍是宽枚举类型（含布尔维事件），
    // 机器 events 词表是 turn 事件子集——此处收窄为机器事件类型（词表成员运行时恒真）。
    const machineEvent = transition as keyof typeof SESSION_TURN_MACHINE.definition.events
    const result = SESSION_TURN_MACHINE.transition(prev.turn, machineEvent)
    // full-reset 同属两表（机器行「任意态 → idle」+ 布尔维全 false patch），合并为一次写；
    // 其余纯 turn 事件无布尔维声明，展开为 no-op。
    const booleanPatch = BOOLEAN_DIMENSION_PATCHES[transition]
    updateSessionOccupancy(session, publish, { turn: result.state as SessionTurnPhase, ...booleanPatch })
    return
  }
  const patch = BOOLEAN_DIMENSION_PATCHES[transition]
  if (patch !== undefined) {
    updateSessionOccupancy(session, publish, patch)
    return
  }
  // 枚举封闭 + 机器/布尔维两表覆盖全词表，此分支运行时不可达；防御性兜底保持 fail-fast。
  throw new Error(`[event-interpreter] unknown occupancy transition: ${String(transition)}`)
}

// ── userStopped 标记门面（ADR-0122 事件顺序契约）──

// [历史形态] 原 D4 收敛环（3s 静默观察窗 + pendingSettled 代数上限）已随 ADR-0122
// 事实驱动清查删除：窗满清标记 = 用时间猜「补发路径流完」，属补偿猜测。

/**
 * userStopped 门面。
 *
 * 为什么放本文件：标记宿主 Map 按规格必须在 session-service.ts（模块级、独立于
 * ManagedSession 生命周期），而 session-service 值导入本文件——子模块反向 import 会成环。
 * 本门面是子模块（dispatcher/lifecycle/interpreter 挂点）与宿主 Map 之间唯一的无环通路：
 * SessionService 构造时经 configure 注入宿主存取 + abort 能力，挂点/调用方用模块级单例。
 *
 * 事件顺序契约（ADR-0122 判定层）：标记存活期 = 旁路 turn 拦截存续期；标记清除只由
 * 显式意图事件驱动——用户显式投递（consumeForExplicitDelivery）、会话删除
 * （disposeForDelete）、shutdown（disposeAll）。不做任何自动收敛：
   * 「settled 到达即清标记」会被同边沿的重投击穿——被掐 turn 的 settled 边沿正是文本
   * 文本投递路径对账器的重投触发点（对账器为现行旁路 turn 源之一；custom 通知旁路源 = port
   * session_start 差集重放），清标记后同边沿重投开的新 turn 不再被拦；「窗满清标记」=
   * 时间窗猜事实（原 D4，已删）。
 *
 * 存续期行为：restore 每次命中标记执行 restore-abort（对 idle pi 幂等 no-op——
 * pi@1.0.0 rpc-mode.js:327-329 abort 分支 → agent-session.js:1873-1884 abort() →
   * pi-agent-core agent.js:218-220 可选链单行体，语义登记 PS-74）；port session_start
   * 差集重放 / scheduler 旁路源起的 turn 被 noteAgentStart 拦截再 abort（被掐通知已
   * 注入上下文，回执关闭由投递日志 details-id 凭据承接，不重复投递）。
   */
export class UserStoppedGate {
  /** 宿主存取 + abort 能力（SessionService 构造时注入；未注入时全部 no-op——测试友好）。 */
  private deps: {
    marks: UserStoppedMarkStore
    abortSession: (sessionId: string) => Promise<void>
  } | null = null

  /** 组合根接线（SessionService 构造时调用；重复调用覆盖——测试多实例幂等）。 */
  configure(deps: {
    marks: UserStoppedMarkStore
    abortSession: (sessionId: string) => Promise<void>
  }): void {
    this.deps = deps
  }

  /**
   * 置标记（K1/K2 置位分型唯一入口，经 forceQuitSession 调用）。
   * 未 configure（测试直构 dispatcher/lifecycle，不经 SessionService 构造器接线）时降级
   * no-op——生产路径 SessionService 构造器恒 configure，不可能到达此分支。
   */
  markUserStopped(sessionId: string, source: ForceQuitSource): void {
    if (!this.deps) {
      console.warn(`[event-interpreter] userStoppedGate not configured, mark dropped (sessionId=${sessionId}, source=${source})`)
      return
    }
    this.deps.marks.markUserStopped(sessionId, source)
  }

  /** 标记是否存活（restoreSession 返回前检测）。 */
  hasUserStoppedMark(sessionId: string): boolean {
    return this.deps !== null && this.deps.marks.hasUserStoppedMark(sessionId)
  }

  /**
   * interpreter hook agent_start 挂点：标记存活期间的非显式投递 agent_start 一律再 abort。
   *
   * 「非显式投递」由时序构造性保证：显式投递（sendPrompt 等）先经 consumeForExplicitDelivery
   * 清标记，其 turn 的 agent_start 事件回流必然晚于清标记（清在 prompt RPC 发出之前），
   * 到达时标记已清 → 不拦截。标记存活期间到达的 agent_start 只能来自不经 runtime 的触发源
   * （notify replay / scheduler / auto-retry）。
   */
  noteAgentStart(sessionId: string): void {
    if (!this.hasUserStoppedMark(sessionId)) return
    console.warn(`[event-interpreter] userStopped: intercepting unattributed agent_start, re-aborting (sessionId=${sessionId})`)
    // 再中止经 dispatcher.abort（'convergence' 分型）协作式完成。.catch 只防异常逃逸成
    // unhandledRejection——收尾均由 dispatcher.abort 链内闭环，无需本层补通道。
    this.deps?.abortSession(sessionId).catch((e: unknown) => {
      console.warn(`[event-interpreter] userStopped: re-abort failed, mark kept (sessionId=${sessionId}):`, e)
    })
  }

  /**
   * 显式投递放行（sendPrompt 等经 runtime 的投递调用）：清标记。投递前调用——
   * 新意图不受任何门禁拦截。
   */
  consumeForExplicitDelivery(sessionId: string): void {
    if (!this.hasUserStoppedMark(sessionId)) return
    this.marks().clearUserStoppedMark(sessionId)
  }

  /** delete 等彻底清理路径：清标记。 */
  disposeForDelete(sessionId: string): void {
    if (this.hasUserStoppedMark(sessionId)) this.marks().clearUserStoppedMark(sessionId)
  }

  /** destroyAll：全量清理（清全部标记，shutdown 路径）。 */
  disposeAll(): void {
    this.deps?.marks.clearAllUserStoppedMarks()
  }

  /** 测试辅助：重置依赖注入（跨用例隔离；生产不调用）。 */
  resetForTest(): void {
    this.deps = null
  }

  private marks(): UserStoppedMarkStore {
    if (!this.deps) {
      throw new Error('[event-interpreter] UserStoppedGate not configured (SessionService constructor wires it)')
    }
    return this.deps.marks
  }
}

/** 模块级单例（生产挂点与调用方共用；SessionService 构造时 configure）。 */
export const userStoppedGate = new UserStoppedGate()

// [D3③ pi1-disposition-chat-flow] CP6 回落窗（OCCUPANCY_SETTLE_WINDOW_MS /
// OccupancySettleWindow / occupancySettleWindow）已整体退役：空闲发命令后 occupancy 的
// 回落改由 pi 权威事实驱动——handled 响应即回落（session-delivery-registry deliverOne）；
// started/queued 形态下回合事件按 pi 事件流推进，进程死亡由 onSessionExit 链
// full-reset 与断连失败上报收尾（ADR-0122——原 sweepInFlight 承接路径已随终局事件化退役）。
// 时间平抑类机制净减一（D3④ ADR 登记）。

/** plain object 判定（type-safety review：plugin hook 返回值是不可信边界——Worker/
 * sandbox 里的第三方代码可返回任意值，改写前必须做 shape 检查，畸形值丢弃改写保原值）。 */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** plugin hook 执行回调（组合根注入，封装 pluginService.executeHooks + sessionId 注入）。 */
export type ExecuteHookFn = (
  hookType: string,
  context: Record<string, unknown>,
) => Promise<{ blocked: boolean; transformedData?: unknown }>

/**
 * EventInterpreter 构造依赖（全部由组合根注入）。
 *
 * 设计权衡：callbacks 用单独函数而非注入整个 pluginService/sessionService/server——
 * 保持 interpreter 单一职责（只见它需要的窄接口），便于测试 mock。
 */
export interface EventInterpreterOptions {
  /** pi session 工作目录（git baseline diff 用）。缺省 → 跳过 file_changes。 */
  cwd?: string
  /** WS 帧发送。 */
  send: (msg: ServerMessage) => void
  /** user message_end 的 clientUuid 摘要队列；缺省用组合根共享实例。 */
  userKeys?: UserKeyRegistry
  /** 转发前钩子：message_end 在此完成尾读配对，其余帧用于在途观测。 */
  beforeForward?: (msg: ServerMessage) => ServerMessage
  /** 本拍翻译事件全部处理后的尾读触发点；同步执行，无定时器。 */
  afterChatTick?: () => void
  /** file_changes diff 引擎（port，组合根注入 infra 实现，采集经 GitStateService 异步）。 */
  fileChangeDiff?: IFileChangeDiff
  /** plugin hook 执行（onBeforeToolCall/onAfterToolResult/onPiEvent）。组合根注入 pluginService.executeHooks。 */
  executeHooks?: ExecuteHookFn
  /** context 事件失效（组合根注入 sessionService.applyContextUpdate——W12 起只做 usage 实例 markDirty）。 */
  onContextUpdate?: (sessionId: string, data: { inputTokens: number; totalTokens: number }) => void
  /**
   * 压缩事实点的上下文估算登记（组合根注入 sessionService.applyCompactionContextEstimate）。
   * 两路汇聚：① compaction_end 成功的 estimatedTokensAfter（CompactionNotifier）；
   * ② smart-context 落盘信号的 tokensAfter（handleCompactionPersistSignal，[M5]）。
   * 压缩后无新 turn 窗口内 context.update 服务该估算值而非无值占位帧（前端「已用 0」根因修复）。
   */
  onCompactionContextEstimate?: (sessionId: string, estimatedTokens: number) => void
  /**
   * pi turn_end 单 turn 用量到达后触发（组合根注入 sessionService.handleTurnUsageSideEffects，
   * 承载 project sidecar 兜底等 turn 级副作用；label 持久化 W1 起移交 pi set_session_name RPC）。
   */
  onTurnUsage?: (sessionId: string) => void
  /**
   * composer-gen-stats（D1/D2）：turn-usage 组装 GenStatsSample 后采样回调（组合根注入
   * GenStatsService.recordSample）。durationMs = llmWindowDurationMs——assistant
   * message_start → assistant message_end 的 LLM 请求窗口本地时钟差（不含工具执行时间，
   * genstats-speed-llm-window D1 口径）；真缺闭/缺起（pi 崩溃断连 / runtime 中途启动
   * 丢 message_start）→ durationMs=null，service 侧速度样本跳过、命中率样本照常（§3.5）。
   * 同步 fire-and-forget（service 内部完成落盘与扩展广播，不阻塞事件流）。
   */
  onGenStats?: (sessionId: string, sample: GenStatsSample) => void
  /**
   * pi agent_end 整循环结束时触发（组合根注入 sessionService.handleTurnEndSideEffects）。
   *
   * 承载副作用：occupancy 'settling' 转移 + project sidecar 兜底 + session_end 终态写入。
   * [chat-flow-consistency willRetry 分层] willRetry=true（pi 自动重试的中间失败，turn 未
   * 结束）时终态写入跳过（design-turn-statemachine 缺陷 1 方案 A）——settling 转移保留
   * （attempt 间隙的真实阶段就是 settling，retry 续跑 turn-start 会推回 generating）。
   */
  onTurnFinalize?: (sessionId: string, stopReason?: string, willRetry?: boolean) => void
  /**
   * session_info_changed 的内存态回写（组合根注入 sessionService.setLabelCache——
   * session.label 事件路径的唯一写方，toSummary/config.sessions 读它；session.renamed
   * 广播帧由 event-adapter 从事件 payload 直接转发，pi 是权威源）。
   * [HISTORICAL] label 的 ReplicatedState 实例及其 markDirty 失效接线已撤销（PR #185
   * MF1：实例 .get() 生产零消费，防抖重新拉取 get_state 属无效 RPC，事件直写即终态形态）。
   */
  onSessionRenamed?: (sessionId: string, name: string | undefined) => void
  /**
   * W7 data-source-governance：thinkingLevel ReplicatedState 实例的延迟解析器。
   *
   * thinking_level_changed 到达时调 thinkingLevelState()?.markDirty()——事件只做失效；
   * pi 同档位切换不发射事件，由 setThinkingLevel RPC 成功响应驱动的 markDirty 覆盖
   *（U6 删除了实例的 30s 周期兜底轮询，D9 附录 C.4）。延迟解析：interpreter 在 session 创建时构造，那时实例可能尚未
   * 注册（initializeManagedSession 先建 adapter 后注册实例）；session 已销毁时解析为
   * undefined（实例已 dispose，markDirty 本也是 no-op），安全跳过。
   */
  thinkingLevelState?: () => { markDirty: () => void } | undefined
  /** extension 交互式 UI 请求（注册前端超时 + 缓存 pending 请求）。组合根注入 server.registerExtensionTimeout。 */
  onExtensionUIRequest?: (requestId: string, sessionId: string, method: string, payload: Record<string, unknown>) => void
  /**
   * session-manager 请求（agent-managed session）。select 通道 + SESSION_MANAGER_MARKER。
   * fire-and-forget（不 await），由 SessionManagerHandler 异步处理并回写 response。
   * 组合根注入 server.handleSessionManagerRequest。
   */
  onSessionManagerRequest?: (requestId: string, sessionId: string, action: SessionManagerAction | '__malformed__', params: Record<string, unknown>) => void
  /**
   * canvas 请求（problem-solve-canvas U3）。select 通道 + CANVAS_MARKER。
   * fire-and-forget（不 await），由 CanvasMessageHandler 异步处理并回写 select value 应答。
   * 组合根注入 server.handleCanvasRequest。
   */
  onCanvasRequest?: (requestId: string, sessionId: string, action: CanvasMarkerAction | '__malformed__', params: Record<string, unknown>) => void
  /**
   * compaction 生命周期态切换（M4 事件驱动）—— interpreter 从 compaction_start/end 唯一触发
   * runtime 占用置位/复位。
   *
   * 组合根接线（index.ts）：(sid, v) => applySessionOccupancyTransition 'compacting-start' /
   * 'compacting-end' 原语行（occupancy.compacting 置位/复位 + 合并写 + state 帧广播原子完成；
   * 原 sessionService.getSession(sid).isCompacting 平行存储字段已随 chat-flow-consistency D1
   * 删除，读口 = occupancy.compacting 派生）。本通道是「与原语 compacting± 行幂等的冗余通道」
   * （u3c 裁决，勿新增使用——新挂点一律走 onOccupancyTransition 通道；sendPrompt busy 预检
   * 已随「排队取代拒绝」退役，sendBash 预检读 occupancy.compacting，bash-dispatcher.ts）。
   */
  onCompactingStateChange?: (sessionId: string, isCompacting: boolean) => void
  /**
   * occupancy 挂点回调（session-dead-structural-fixes D2 挂点迁移，u3b）—— interpreter 侧
   * 挂点（turn-start→'generating' / turn-end→'settling' / agent-settled→'idle' /
   * compaction-start→'compacting-start' / compaction-end→'compacting-end' / turn-end 处理
   * 异常兜底→'settling'）经本回调由组合根接线到 applySessionOccupancyTransition（封闭转移
   * 枚举唯一入口：合并 occupancy 四维 + 幂等比较 + 广播 state 帧）。
   *
   * 回调只传转移类型（封闭枚举值），合并/派生/去重在原语内——interpreter 是 per-session
   * 实例但不持有全量 occupancy（bash/handoff 等维度由 dispatcher/handoff 侧挂点写入），必须经
   * session 记录（权威聚合点）合并，否则会以 stale 维度广播错误的占用派生视图。
   * 未注入时（存量单测）no-op，不广播。
   */
  onOccupancyTransition?: (transition: SessionOccupancyTransition) => void
  /**
   * session-trace 增量路径补充拉取回调（design D4 / A33，组合根注入 sessionService.syncTraceEntries）。
   *
   * 触发源四类：trace-trigger（message_end / agent_settled / entry_appended 三类现存事件
   * 作触发信号——pi 无 append 级广播）+ compaction-end（compaction entry append 先于
   * compaction_end emit，时序已核实）。回调内部自查 traceLeafCache 基线（无则 no-op），
   * 同步失败不影响主事件流。异步执行（追赶式拉取不阻塞 interpret 批次）。
   */
  onTraceSync?: (sessionId: string, trigger: string) => void
  /**
   * [reload-closeout D2] 送达水位对账路径回调（agent_settled 触发，组合根注入
   * sessionService.reconcileRecordEntries——重跑 fetch→merge→publish 管线，发布门 =
   * 已发布快照水位，检查/发布门处曾丢的帧补发）。fire-and-forget（回调内部自带
   * inflight 合并与扫描域门），不阻塞 interpret 批次。
   */
  onRecordReconcile?: (sessionId: string) => void
  /**
   * [B11① 尾帧收敛边沿] workflow 域 journal 事件源核对回调：workflow-result 通知到达
   * 与 workflow 工具 tool-call-end 边沿触发（组合根注入 sessionService.reconcileWorkflowJournal）。
   *
   * 为什么需要：run 域事件源（workflow/runs/<runId>.jsonl）只经推送喂入/查询核对两路更新，
   * 而尾帧推送丢失（journal-reporter 半路断包）后投影可能停在缺尾帧的最近一致态——
   * workflow-result 通知（终局通知到前端）与 workflow 工具结束是「journal 已有新帧」的
   * 确定性事实边沿，此刻触发一次 reconcileEventSources() 双向对账即收敛（事件驱动拉取，
   * 非定时器非推送补偿——ADR-0122 白名单「事件驱动的对账」）。fire-and-forget：同步读盘
   * 在回调内完成，失败只 warn 不阻塞 interpret 批次。
   */
  onWorkflowJournalReconcile?: (sessionId: string) => void
  /**
   * 成功 compaction 后触发（归因降噪 2026-09-19；组合根注入 GenStatsService.markContextRewritten）。
   *
   * 语义：上下文被重写过（前缀整体变化）——命中率归因链路首个 0% 样本归为 context-rewrite。
   * 只在 compaction-end 且 `result` 真值（成功）时调用；failed / aborted 不调（上下文未变）。
   */
  onCompactionContextRewritten?: (sessionId: string) => void
  /**
   * W18（data-source-governance P3.1）：自描述 record entry 到达 → subagent/workflow/plan
   * 派生缓存失效。组合根注入 sessionService.invalidateRecordEntries——markDirty + 防抖
   * get_entries(since) 增量重新拉取。数据写路径唯一 = journal 派生视图重算（[W1 / D6] applyEntryBatch
   * 双源单点合并，session-records.ts 模块头「数据写路径唯一」同口径；派生 Map 是派生视图
   * 合并快照的镜像——syncCacheFromProjection），事件 payload 永不直写缓存
   * （ReplicatedState「事件只做失效」不变量；W12-W18 过渡态例外至此撤销）。
   * customType 失效信号转发行为不变；record 三族消费方 invalidateRecordEntries 内部
   * 早退门保留。
   *
   * customType 历史上是三字面量 union，已放宽为 string（D5「失效转发的三段链路」③）：
   * 任何 custom entry 均产出失效信号，「避免无关 entry 触发拉取」由派发层订阅者存在性
   * 守住；record 三族消费方 invalidateRecordEntries 内部早退门保留、行为不变。
   *
   * 触发源（全部降级为失效信号，W18 起事件直写退役）：
   * - entry_appended{customType: string}（主信号，adapter 对任意 custom entry 产出）
   * - subagent-bg-notify / subagent tool-call-end / workflow-result / workflow tool-call-end
   *   （兜底信号：extension 在同一状态迁移点既 append 自描述 entry 又发上述事件——主信号
   *   丢失（W22 混沌）时兜底触发重新拉取收敛）
   */
  onRecordEntriesInvalidated?: (sessionId: string, customType: string) => void
  /**
   * W1（fix-chat-flow-order 探针 ②）：pi agent_settled（run 级联结束）到达时触发。
   * 组合根注入 sessionService.flushPendingBashResults——dispatcher 把 streaming 期间
   * 压入的 per-session bash 待落列按序转 message.bashResult 帧发布。时序保证：pi 在
   * _runAgentPrompt finally 先 _flushPendingBashMessages（bash entry 落盘）再 emit
   * agent_settled（agent-session.js:744-756），故本回调触发时 pi 文件内 bash entry 已就位，
   * taiji flush 的 live 入流位置与落盘位置一致（级联末）。
   */
  onAgentSettled?: (sessionId: string) => void
}

/** 可能改文件的工具（baseline diff 触发判定，与原 event-adapter 一致）。 */
const FILE_MUTATING_TOOLS = new Set(['write', 'edit', 'bash'])

/**
 * [RT-4#9] PiTranslatedEvent.kind 编译期穷尽检查：五段处理（handle 结构 case +
 * handleConversationEvent / handleTurnLifecycleEvent / handleRoutingEvent / handleMetaEvent）
 * 的 case 并集必须 == kind 全集（当前 26 个）。types.ts 新增 kind 而五段未接线时，
 * 本登记表缺键 → `Record<PiTranslatedEvent['kind'], true>` 注解编译红（多键同理），
 * 接线遗漏在编译期显形（此前仅靠人工核对，新增 kind = 该类型事件永久静默丢弃）。
 * 运行时兜底 = handleMetaEvent default warn。
 *
 * 穷尽检查收敛在一处：五段结构使单段函数的 default 分支收窄不到 never（TS 不知道前序段
 * 已消费哪些 kind），故约束集中在本登记表——Record 注解对键集做全等检查，与全量
 * switch + never 收窄等价，且把 kind 清单从控制流降为纯数据。
 */
const HANDLED_EVENT_KINDS: Record<PiTranslatedEvent['kind'], true> = {
  'message': true,
  'noop': true,
  'turn-start': true,
  'tool-call-start': true,
  'tool-call-index': true,
  'block-end': true,
  'tool-call-end': true,
  'turn-end': true,
  'turn-usage': true,
  'llm-request-start': true,
  'llm-first-output': true,
  'extension-ui': true,
  'session-manager-ui': true,
  'canvas-ui': true,
  'thinking-level': true,
  'session-renamed': true,
  'hook': true,
  'subagent-stream': true,
  'record-entry-appended': true,
  'compaction-start': true,
  'agent-settled': true,
  'compaction-end': true,
  'trace-trigger': true,
  'record-reconcile-trigger': true,
}

function assertTranslatedEventHandled(ev: PiTranslatedEvent): void {
  // 运行时恒 no-op（登记表全键覆盖，属性读取无副作用；类型外 kind 的兜底 warn 在
  // handleMetaEvent default）。函数存在仅为激活登记表的 Record 键集穷尽检查。
  void HANDLED_EVENT_KINDS[ev.kind]
}

export class EventInterpreter {
  /** 当前 assistant message 的 id（message_start 设置，file_changes 挂载目标，跨事件保持） */
  private currentMessageId: string | undefined
  /** [chat-log filelog F-R3] 变更集卡的宿主锚 + 内容签名去重（状态与日志单源见协作对象）。 */
  private readonly fileChanges = new FileChangesEmissionState()
  /** 本 turn write 工具写入的 content（untracked 行数回退用，message_start 重置换新）。 */
  private writeContents: Map<string, string> = new Map()
  /**
   * [W18 帧序三件套，03 D3-3] per-session 串行 diff 链：file_changes 的 diff 计算按触发序
   * 串行执行，turn-end 的 ready 排链尾 → ready 恒为该回合最后一帧（by-construction）。
   * 链上每段 catch 兜底，diffChain 永不 reject（单帧失败不断链）。
   */
  private diffChain: Promise<void> = Promise.resolve()
  /** 回合代际检查：turn-start 自增；链上执行时 gen 不匹配 → 丢弃 accumulating（ready 绕过恒推，见 sendDiffFileChanges） */
  private turnGen = 0
  // ── 协作对象（T4 拆分：构造时装配，状态与逻辑见各自文件；本类只持委托挂点）──
  /** composer-gen-stats LLM 请求窗口状态机（genstats-speed-llm-window D1/D3，登记方向 ①）。 */
  private readonly llmWindows: LlmWindowSampler
  /** agent_settled V7 延迟注入 + disposed 销毁短路（登记方向 ②，缺陷 2 短路随迁）。 */
  private readonly settledDelayer: AgentSettledDelayer
  /** compaction 双事件编排（M4，纯同步无内部状态，评估低风险）。 */
  private readonly compaction: CompactionNotifier
  /** turn-end 压制标记：true 后到达的 accumulating 直接 no-op（同回合迟到 tool-call-end 不产生新帧） */
  private turnFinalizing = false
  /**
   * toolCall 产出顺序锚点缓存（toolCallId → contentIndex，pi toolcall_start 提供）。
   * tool-call-start（tool_execution_start）到达时取出附到 tool_call_start WS 帧，
   * 前端按 contentIndex 有序插入 contentBlocks（§11 检查点 3 两条路径顺序语义统一）。
   */
  private toolCallContentIndex: Map<string, number> = new Map()
  /**
   * [chat-log T-b1] 内容块 delta 累积与闭合查找（message.block_end 记录帧的全量体来源）；
   * 形态与零定时器约束见该模块头注释。turn-start 随 currentMessageId 换代。
   */
  private readonly blockTracker = new BlockTextTracker()

  /**
   * 会话销毁清理（组合根经 EventAdapter.detach 转调）：清在途 settling 延迟 timer + 置
   * disposed 短路标志。幂等。仅 V7 开关生效时存在真实 settling timer；
   * 未设开关时该 timer 恒 null（零开销）。
   *
   * settling 延迟 timer 与 disposed 短路标志在 settledDelayer（T4），本方法只做委托。
   */
  dispose(): void {
    this.settledDelayer.dispose()
  }

  constructor(
    private readonly sessionId: string,
    private readonly opts: EventInterpreterOptions,
  ) {
    this.llmWindows = new LlmWindowSampler(opts.onGenStats)
    this.settledDelayer = new AgentSettledDelayer(() => this.runAgentSettledEffects())
    this.compaction = new CompactionNotifier({
      sessionId,
      send: opts.send,
      onCompactingStateChange: opts.onCompactingStateChange,
      onOccupancyTransition: opts.onOccupancyTransition,
      onCompactionContextEstimate: opts.onCompactionContextEstimate,
      onTraceSync: opts.onTraceSync,
      onContextRewritten: () => opts.onCompactionContextRewritten?.(sessionId),
    })
  }

  private send(frame: ServerMessage): void {
    stampOutboundTimestamp(frame)
    this.opts.send(this.opts.beforeForward?.(frame) ?? frame)
  }

  /**
   * 消费一批翻译事件，逐个编排。
   *
   * 同步执行（不 await 单个 handle）：message/turn-* 等纯转发/回写事件同步送出，
   * 使 WS 帧在事件循环同一微任务内可见（前端/测试无需等 flush）。
   * 仅 tool-call-start/end 的 hook 改写是异步的 —— 由各自 handler 内部 await hook 后再 send，
   * 不阻塞本循环（同一 pi-event 不会同时产出 tool-call 与其他需保序的事件）。
   */
  interpret(events: PiTranslatedEvent[]): void {
    for (const ev of events) {
      // W1：per-event try-catch —— 对每个事件的编排（hook/diff/WS 转发）单独隔离。
      // 若第 N 个事件触发 handler 抛错（如 send 回调抛、某 details 形状异常），
      // 裸 for 循环会被中断，后续事件（含关键的 turn-end / agent_end）被吞掉，导致：
      //   - isGenerating 永不复位（onTurnFinalize 未触发）
      //   - message.complete 不送达前端（streaming 永远不停）
      // 故单事件失败仅记日志不中断批次（复用 event-adapter.logInterpretFailure 的隔离思路）。
      try {
        // 微项 4（wave:perf-w09）：高频 delta 帧快速路径——kind 路由（handle 的大 switch）
        // 与 subagent-bg-notify / workflow-result 的 payload 检查全部跳过，纯转发。
        // text_delta / thinking_delta 占 streaming 期事件量绝对大头，等价性依据：
        // 两者的 payload 是 { sessionId, delta, contentIndex? }（event-adapter :99-106），
        // 永不带 customType，跳过的两个检查函数（handleSubagentBgNotify / handleWorkflowResult
        // 首行 customType 检查）对它们恒 early-return，行为与走 handle 完全一致。
        // 运行时护栏（W09 review 补）：快速路径条件额外要求 payload 无 customType——
        // 未来若新增带 customType 的 delta 产出点，缺此护栏会静默绕过两个检查函数，
        // 此处强制其回落完整 handle 路径。
        // 仍在 W1 try 内：send 抛错不中断批次。
        if (ev.kind === 'message') {
          const t = ev.message.type
          if ((t === 'message.text_delta' || t === 'message.thinking_delta')
            && !('customType' in (ev.message.payload ?? {}))) {
            // [chat-log T-b1] 块 delta 累积（message.block_end 记录帧的全量体来源）必须落在
            // 快速路径上——否则高频 delta 绕过 handle，块闭合时拿不到全量体。
            // [chat-log perf-batch] 累积的返回值是该 delta 的块内绝对偏移锚（key + from），
            // 写进帧 payload：legacy 逐条帧由此获得偏移锚（F-2026-11-30-1），批帧的 from
            // 也由同一簿记推导（bus 侧 toPendingDelta 直读）。
            const anchor = this.blockTracker.accumulate(
              t === 'message.text_delta' ? 'text' : 'thinking',
              (ev.message.payload as { contentIndex?: unknown }).contentIndex as number | undefined,
              (ev.message.payload as { delta?: unknown }).delta as string,
            )
            if (anchor !== undefined) {
              // 窄化到协议登记的 delta 帧 payload（含 key / from / bytes 三附加字段）——
              // 字段名写错或未登记即 tsc 报错，不再用 Record<string, unknown> 绕开契约。
              const payload = ev.message.payload as ServerMessageMap['message.thinking_delta']
              payload.key = anchor.key
              payload.from = anchor.from
              // 累计字节数（thinking-liveness）：批帧 progress 条目的 bytes 累计口径来源，与 from 同源同拍。
              payload.bytes = anchor.bytes
            }
            this.send(ev.message)
            continue
          }
        }
        this.handle(ev)
      } catch (err: unknown) {
        this.handleIsolatedEventError(ev, err)
      }
    }
    this.opts.afterChatTick?.()
  }

  /**
   * W1 单事件隔离的 catch 路径（原 interpret catch 内联体逐字迁移）：终态事件自身
   * handler 抛错时的兜底副作用（防 isGenerating / occupancy 永久滞留）+ 统一错误
   * 日志。只搬运不改执行顺序与日志文案。
   */
  private handleIsolatedEventError(ev: PiTranslatedEvent, err: unknown): void {
    // B2（PR#86 review）：终态事件（turn-end）自身 handler 抛错时，onTurnFinalize 未执行 →
    // isGenerating 永不复位（session 永久 busy，违反 AGENTS.md 规则 #3）。
    // 兜底强制执行。onTurnFinalize 幂等（finalizeSession 幂等，见 chat.ts），重复调用无副作用。
    if (ev.kind === 'turn-end') {
      try {
        // S4：传 ev.stopReason 而非 undefined——对齐正常路径（handleTurnEnd）。
        // handleTurnEndSideEffects 在 stopReason undefined 时 outcome 走 'done' 分支，
        // 对「handler 抛错」场景写 'done' 是错的；turn-end 事件本身携带 stopReason（types.ts L120）。
        // willRetry 同源透传（与正常路径 handleTurnEnd 一致——中间失败 handler 抛错同样
        // 不写终态，terminal-frame failure recovery（D4）由前端权威空闲信号接管）。
        const willRetry =
          (ev.message.payload as { willRetry?: unknown } | undefined)?.willRetry === true
        this.opts.onTurnFinalize?.(this.sessionId, ev.stopReason, willRetry)
      } catch (finalizeErr) {
        // best-effort: onTurnFinalize 本身就是 handle(ev) 抛错后的兜底，此处失败无更上层可传播，静默降级
        console.debug('[event-interpreter] onTurnFinalize fallback failed:', finalizeErr)
      }
      // occupancy #3 兜底：handleTurnEnd 早段（send 帧 / onContextUpdate）抛错时
      // settling 写入未达——与 onTurnFinalize 兜底同构，防 turn 卡 generating
      // （session 永久占用派生视图，renderer 永走 steer/defer 路由）。
      try {
        this.opts.onOccupancyTransition?.('settling')
      } catch (occErr) {
        // best-effort：同上方 onTurnFinalize 兜底语义——已是 handle(ev) 抛错后的兜底，
        // 失败无更上层可传播，落 debug 供诊断
        console.debug('[event-interpreter] occupancy settling fallback failed:', occErr)
      }
    } else if (ev.kind === 'agent-settled') {
      // [RT-4#2①] settled 处理链抛错逃逸（delayer 直通路径异常绕过 runAgentSettledEffects
      // 内层 catch 的残余形态）→ 终态兜底：settling→idle 唯一边沿补写，防 occupancy 永久
      // settling（幂等写，与 runAgentSettledEffects 的补写不冲突）。
      try {
        this.opts.onOccupancyTransition?.('idle')
      } catch (occErr) {
        // best-effort：同上方 turn-end 兜底语义——已是 handle(ev) 抛错后的兜底，
        // 失败无更上层可传播，落 debug 供诊断
        console.debug('[event-interpreter] occupancy idle fallback failed:', occErr)
      }
    }
    console.error(
      `[event-interpreter] handle event error (isolated; batch continues) sid=${this.sessionId} kind=${ev.kind}:`,
      err,
    )
  }

  /**
   * 单事件编排入口。复杂度债务偿还时按处理阶段拆为五段 switch（行为保持提取）：
   * - 本函数：结构编排 case（tool-call 异步 handler / compaction 终态）+ 余量分流；
   * - handleConversationEvent：对话内容流帧（message / subagent-stream / record 失效）；
   * - handleTurnLifecycleEvent：turn 生命周期（turn-start/end/usage + settled + trace）；
   * - handleRoutingEvent：server 路由回调（extension/session-manager）；
   * - handleMetaEvent：元数据与观测 hook 回调（thinking/renamed/hook）。
   * 五段合计覆盖与原单一 switch 的 case 集合逐一对应，命中语义与分发顺序不变。
   */
  private handle(ev: PiTranslatedEvent): void {
    // [RT-4#9] 编译期穷尽检查（纯类型检查激活点，全 case 覆盖时运行时恒 no-op）。
    assertTranslatedEventHandled(ev)
    switch (ev.kind) {
      case 'tool-call-start':
        // hook 改写是异步的：handler 内部 await 后 send（不阻塞本循环）
        void this.handleToolCallStart(ev)
        return
      case 'tool-call-index':
        // 缓存 toolCall 产出顺序锚点（pi toolcall_start），tool-call-start 到达时附到 WS 帧
        this.toolCallContentIndex.set(ev.toolCallId, ev.contentIndex)
        return
      case 'block-end':
        this.handleBlockEnd(ev)
        return
      case 'tool-call-end':
        void this.handleToolCallEnd(ev)
        return
      case 'compaction-start':
        this.compaction.onCompactionStart(ev.reason)
        return
      case 'compaction-end':
        this.compaction.onCompactionEnd(ev)
        return
    }
    if (this.handleConversationEvent(ev)) return
    if (this.handleTurnLifecycleEvent(ev)) return
    if (this.handleRoutingEvent(ev)) return
    // 分发检查（composer-genstats-ttft 设计 §3.5 + [RT-4#9]）：未注册 case 的 kind 此前是
    // 静默失败（五段分发无 default warn）——新 kind 漏分发会静默丢采样锚点等，显形 warn
    // 不再静默丢弃（该类型事件永久静默丢失 = 分叉形态）；编译期穷尽检查 HANDLED_EVENT_KINDS
    // 因测试/绕过路径漏红时本运行时兜底仍可达。
    if (this.handleMetaEvent(ev)) return
    console.warn(
      `[event-interpreter] unhandled PiTranslatedEvent kind=${String((ev as { kind?: string }).kind)} dropped, sid=${this.sessionId}`,
    )
  }

  // [chat-flow-consistency D3 定位升级] assistant 帧附加 messageId——必须在 send 之前
  // 改写 payload（后写则帧已发出、前端收不到锚点）。翻译层同步附加：message 帧无 hook
  // 延迟、捕获时机无竞态；currentMessageId = message_start 翻译产物（assistantTurnStart
  // 的 a-uuid），与前端 live 气泡 id 同一 id 空间——前端定稿重建 / textFinalized 定位
  // 升级为「id 锚定优先、位置兜底」。user/toolResult/custom 帧不带。
  private annotateMessageEndPayload(message: ServerMessage): void {
    const anchorPayload = message.payload as { entry?: unknown; messageId?: string; key?: string }
    const anchorEntry = anchorPayload?.entry as { message?: { role?: unknown; content?: unknown } } | undefined
    if (anchorEntry?.message?.role === 'user') {
      attachLiveUserKey(this.sessionId, anchorPayload, anchorEntry.message.content, this.opts.userKeys ?? userKeyRegistry)
    }
    if (anchorEntry?.message?.role !== 'assistant' || this.currentMessageId === undefined) return
    anchorPayload.messageId = this.currentMessageId
    // [chat-log] `key` 契约复位（api.md「协议帧」表 message.message_end 行）：key 恒为
    // **live key**（runtime 分配的 a-uuid，与 message_start 记录同键）。翻译层若把其它
    // 身份塞进 key 会让尾读器配对簿记（openStartOrder 与 InflightTracker）看不到该
    // 消息闭合 → 每张落成后的快照都多物化一条 streaming 占位 + inflight 恒非空。
    // 本行按契约把 key 改回 live key。
    if (typeof anchorPayload.key === 'string' && anchorPayload.key !== this.currentMessageId) {
      anchorPayload.key = this.currentMessageId
    }
  }

  private notifyMessageEndHook(message: ServerMessage): void {
    const endPayload = message.payload as { entry?: unknown } | undefined
    this.opts.executeHooks?.('onPiEvent', { event: 'message_end', entry: endPayload?.entry }).catch(() => {})
  }

  /**
   * [M5] smart-context 落盘信号分诊（第二路上下文估算登记）：customType === smart-context 且
   * details.source = compaction-entry-appended 时读 tokensAfter（> 0 才登记，缺省/0/NaN 不
   * 登记——扩展读不到投影时 runtime 维持无值占位帧语义）。与 CompactionNotifier 的
   * compaction_end estimatedTokensAfter 两路汇聚（组合根 onCompactionContextEstimate 单点）。
   * 只登记估算、不做会话条目查询、不合成展示帧、不复活专任帧（ADR-0209 ④）。
   */
  private handleCompactionPersistSignal(message: ServerMessage): void {
    if (message.type !== 'message.message_end') return
    // payload 形态收窄（ServerMessageMap 联合不合本形态——防 any 红线走 unknown 检查链）
    const payload: unknown = message.payload
    if (!isPlainRecord(payload)) return
    const entry: unknown = payload['entry']
    if (!isPlainRecord(entry)) return
    const entryMessage: unknown = entry['message']
    if (!isPlainRecord(entryMessage)) return
    if (entryMessage['customType'] !== SMART_CONTEXT_NOTICE_CUSTOM_TYPE) return
    const signal = parseCompactionPersistSignal(entryMessage['details'])
    if (signal === null || signal.tokensAfter === undefined || !(signal.tokensAfter > 0)) return
    this.opts.onCompactionContextEstimate?.(this.sessionId, signal.tokensAfter)
  }

  /** 对话内容流事件的编排（原 handle 同名 case 逐字迁移）。命中返回 true。 */
  private handleConversationEvent(ev: PiTranslatedEvent): boolean {
    switch (ev.kind) {
      case 'noop':
        return true
      case 'message':
        if (ev.message.type === 'message.message_end') this.annotateMessageEndPayload(ev.message)
        this.send(ev.message)
        // [M5] smart-context 落盘信号的第二路上下文估算登记（退役提交 4af342e16 连带删除的
        // 恢复；扩展仍发信号——extensions/universal/smart-context onPersisted → sendCompactionPersistSignal）
        this.handleCompactionPersistSignal(ev.message)
        // pi1-disposition-chat-flow U4⑤（D7③ stdout 单一通路）：message_end 的 onPiEvent
        // 观测登记点——bridge 转发链退役后插件事件感知唯一通路 = 本 stdout 触发点族
        //（agent_start/tool_execution_*/agent_end 既有 + 本次补 message_end/turn_end）。
        // message_end 是同形剔除词（pi-protocol PiEventNameHomoglyphExempt），字面量直写不违规
        //（U4 同文件协调声明口径）；载荷 = 帧携带的 entry（持久化锚定载体，与 reload 同构）。
        if (ev.message.type === 'message.message_end') this.notifyMessageEndHook(ev.message)
        // composer-gen-stats（genstats-speed-llm-window D1/D2）：assistant message_end 帧 =
        // LLM 请求窗口关闭点（先于工具执行到达，pi 语义 P1）→ 结算窗口时长（role 检查与
        // payload 防御提取在协作对象内）。委托原样保留转发后的调用位置——关闭时点语义不变。
        this.llmWindows.settleOnMessageEnd(ev.message)
        // subagent bg-notify：更新内存态终态 → 广播 session.subagents
        this.handleSubagentBgNotify(ev.message)
        // workflow-result（run 完成）：广播 session.workflows 增量信号
        this.handleWorkflowResult(ev.message)
        return true
      case 'subagent-stream':
        // 路径 A-1：subagent 逐字 streaming → subagent.stream_delta WS 帧
        // （[B4 wire recordId→subagentId 过渡] subagentId 新键 + recordId 旧键同写同值）
        this.send({
          type: 'subagent.stream_delta' as ServerMessageType,
          payload: { sessionId: ev.sessionId, subagentId: ev.recordId, recordId: ev.recordId, lines: ev.lines },
        })
        return true
      case 'record-entry-appended':
        // W18：自描述 record entry 到达 → 派生缓存失效（sessionService 防抖增量重新拉取）。
        // 事件 payload 不进数据缓存——数据写路径唯一 = journal 派生视图重算（[W1 / D6]，
        // 上方 onRecordEntriesInvalidated JSDoc 同口径）。
        this.opts.onRecordEntriesInvalidated?.(this.sessionId, ev.customType)
        return true
      default:
        return false
    }
  }

  /**
   * [chat-log T-b1] 内容块闭合 → message.block_end 记录帧（api.md「协议帧」表：块闭合
   * 全量体，W 定义里的权威记录之一）。全量体取自本回合 delta 累积；无归属消息 / 无累积
   * 文本时丢弃该记录帧（不产空块闭合——消费方按块长度门控，空闭合无信息量）。
   */
  private handleBlockEnd(ev: PiTranslatedEvent & { kind: 'block-end' }): void {
    const closed = this.blockTracker.close(ev.blockType, ev.contentIndex)
    if (closed === null) return
    this.send({
      type: 'message.block_end',
      payload: {
        sessionId: this.sessionId,
        key: this.blockTracker.owner,
        contentIndex: closed.contentIndex,
        type: ev.blockType,
        text: closed.text,
      },
    })
  }

  /** turn 生命周期事件的编排（原 handle 同名 case 逐字迁移）。命中返回 true。 */
  private handleTurnLifecycleEvent(ev: PiTranslatedEvent): boolean {
    switch (ev.kind) {
      case 'turn-start':
        // 记 messageId（file_changes 挂载目标）+ 推进回合代际（W18 帧序三件套）。
        // [R-09 简化] 原 turn-start 同步采 baseline 快照已删除——diffSnapshots 的 baseline
        // 参数是死参数（[HISTORICAL] dirty 漏报修复后输出只依赖 current），turn-start 采集
        // 是每 turn 一次的纯浪费（W18 前为 execSync 同步阻塞）。
        this.currentMessageId = ev.messageId
        // [thinking-time-fix] 恢复 blockTracker 换代登记（T-b1 原行为，commit 7f85627a9 引入的
        // reset 调用在历史 merge 中丢失）：messageId 未登记时 blockTracker.accumulate/close 恒
        // 空转，message.block_end 记录帧（思考块闭合全量体，core live endTime 的唯一来源）在
        // 生产从未产出。随 currentMessageId 同源换代。
        this.blockTracker.reset(ev.messageId)
        this.turnGen += 1
        this.turnFinalizing = false
        // composer-gen-stats：LLM 请求窗口重锚起算 + 重锚清除不变量（注释详见 LlmWindowSampler.onTurnStart）。
        this.llmWindows.onTurnStart()
        // occupancy #2（D2 迁移）：turn-start → 'generating'。dispatching（prompt 已发）到本
        // 事件的边界；幂等写直写目标值，retry/followUp 续跑（settling 中再收 turn-start）同样
        // 落 generating。三布尔派生（isGenerating=true）在原语内原子完成。
        this.opts.onOccupancyTransition?.('generating')
        // 保留累积（parity 循环修复：原「替换新 Map」在 faux 秒回/用户连发场景下会让 ready
        // 采集拿到空 Map——untracked 行数回退失效，变更集比例条与 +/− 消失）。untracked 文件
        // 在 git status 里持续在场（直到 commit/删除），行数回退按 path 累积覆盖是正确语义：
        // 文件离开 changes 全集时 mergeFileChanges 自然不再消费其行数；同 path 重写由捕获侧
        // set 覆盖。防泄漏边界 = 会话销毁时 interpreter 整体释放。
        return true
      case 'turn-end':
        this.handleTurnEnd(ev)
        return true
      case 'turn-usage':
        this.handleTurnUsage(ev)
        return true
      case 'llm-request-start':
        // composer-genstats-ttft（设计 §3.2）：pi turn_start 到达 → TTFT 请求锚点重锚
        //（记 requestStartedAt + 清 ttftMs/firstOutputAt 重锚清除不变量，无前端行为）。
        this.llmWindows.onRequestStart()
        return true
      case 'llm-first-output':
        // composer-genstats-ttft（设计 §3.2）：本请求窗口首个输出信号（adapter 对
        // text_start / thinking_start / toolcall_start 三子类型产出）→ 幂等 first-wins
        // 结算 ttftMs（无锚防御在协作对象内）。
        this.llmWindows.onFirstOutput()
        return true
      case 'agent-settled':
        // [V7] 延迟编排入口：dev-only 开关生效时整体延迟处理（注入点在 settling→idle 转移
        // 处理之前）；未设开关 = 直通零开销。延迟 timer 与 disposed 短路在 AgentSettledDelayer。
        this.settledDelayer.handleSettled()
        return true
      case 'trace-trigger':
        // session-trace 增量路径（A33）：触发事件到达 → 追赶式 since 补充拉取（fire-and-forget，
        // 不阻塞本批次；拉到 delta 后由 syncTraceEntries 广播 session.traceEntryAppended）。
        this.opts.onTraceSync?.(this.sessionId, ev.trigger)
        return true
      case 'record-reconcile-trigger':
        // [reload-closeout D2] 送达水位对账路径（agent_settled，fire-and-forget——回调内部
        // 重跑 record 派生管线并按已发布快照水位补发，不阻塞本批次）
        this.opts.onRecordReconcile?.(this.sessionId)
        return true
      default:
        return false
    }
  }

  /**
   * turn-usage 的编排（原 handleTurnLifecycleEvent 同名 case 体逐字迁移）。命中返回 true。
   */
  private handleTurnUsage(ev: PiTranslatedEvent & { kind: 'turn-usage' }): boolean {
    // pi turn_end 的单 turn 用量：回写 context.update（用量在前），再触发 onTurnUsage
    //（turn 级副作用：project sidecar 兜底等）。
    // 不转发 message.complete（避免每 turn 触发 setStreaming 闪烁；
    // message.complete 仍由 turn-end/agent_end 独占）。
    this.opts.onContextUpdate?.(ev.sessionId, { inputTokens: ev.inputTokens, totalTokens: ev.totalTokens })
    // pi1-disposition-chat-flow U4⑤（D7③ stdout 单一通路）：turn_end 的 onPiEvent 观测
    // 登记点（同上方 message_end 登记）。挂本 case 的语义边界：无 usage 的 turn_end 在
    // event-adapter 既有 gate（handleTurnEndPi totalTokens 缺失 return []）处不可达——
    // stdout 通路既有形态，按需登记原则下接受，非本次重构引入。载荷 = turn-usage 事件
    // 已提取的用量字段平铺（无值编码 null 缺省不落键，与帧载荷同纪律）。
    this.opts.executeHooks?.('onPiEvent', {
      event: PI_EVENT.turnEnd,
      totalTokens: ev.totalTokens,
      ...(ev.outputTokens !== null ? { outputTokens: ev.outputTokens } : {}),
      ...(ev.cacheRead !== null ? { cacheRead: ev.cacheRead } : {}),
      ...(ev.cacheWrite !== null ? { cacheWrite: ev.cacheWrite } : {}),
    }).catch(() => {})
    this.opts.onTurnUsage?.(ev.sessionId)
    // composer-gen-stats（D1/D2）：组装生成指标样本采样（fire-and-forget 同步，不阻塞事件流）。
    // durationMs 取 llmWindowDurationMs（assistant message_start → message_end 的 LLM 请求
    // 窗口，不含工具执行时间）；真缺闭/缺起 → null；一次性消费语义、未注入 onGenStats 时
    // 整块跳过——组装与状态清理由 LlmWindowSampler.consume 承载（注释详见该处）。
    this.llmWindows.consume(ev.sessionId, ev)
    return true
  }

  /**
   * agent_settled 副作用的兜底编排入口（[RT-4#2]，delayer 的 apply 回调）。
   *
   * 终态必达：applyAgentSettledEffects 任一副作用抛错（onAgentSettled 的 bash flush
   * publish / 收敛环回调等）时补写 'idle'——settling→idle 是唯一正常边沿，副作用抛错
   * 不补写 = occupancy 永久 settling、终态不可达（消息恒入 defer 队列；abort/full-reset
   * 复位属特定边沿，正常链不可依赖）。
   */
  private runAgentSettledEffects(): void {
    try {
      this.applyAgentSettledEffects()
    } catch (err: unknown) {
      console.error(
        `[event-interpreter] agent-settled effects failed, forcing occupancy idle (sid=${this.sessionId}):`,
        err,
      )
      try {
        this.opts.onOccupancyTransition?.('idle')
      } catch (occErr: unknown) {
        // best-effort：副作用已失败后的兜底，无更上层可传播，落 debug 供诊断
        console.debug('[event-interpreter] occupancy idle fallback failed:', occErr)
      }
    }
  }

  /**
   * agent_settled 的三件副作用（原 applyAgentSettled 迁移，经 settledDelayer 的 apply 回调
   * 进入——V7 延迟编排与 disposed 销毁短路在 AgentSettledDelayer.handleSettled/run 承担，
   * 兜底编排（终态补写 + ping 停止）在 runAgentSettledEffects）。
   */
  private applyAgentSettledEffects(): void {
    // W1（fix-chat-flow-order）：run 级联结束（晚于 pi finally 的 bash 落盘 flush）→
    // dispatcher 按序发布 per-session bash 待落列（见 opts.onAgentSettled 注释）。
    this.opts.onAgentSettled?.(this.sessionId)
    // occupancy #4（D2 迁移）：agent_settled → 'idle'（settling 终点，pi post-run 收尾完成）。
    // pi 卡死/异常退出时本事件不会发出——失败路径复位由 #9 abort 兜底与 #10 session.exited 承担。
    // onTurnFinalize 侧（handleTurnEndSideEffects）已先以 'settling' 原子写，此处幂等去重。
    this.opts.onOccupancyTransition?.('idle')
  }

  /** server 路由回调事件的编排（原 handle 同名 case 逐字迁移）。命中返回 true。 */
  private handleRoutingEvent(ev: PiTranslatedEvent): boolean {
    switch (ev.kind) {
      case 'session-manager-ui':
        // fire-and-forget（不 await），由 SessionManagerHandler 异步处理并回写 response，
        // 不走前端 UI 超时流程。
        this.opts.onSessionManagerRequest?.(ev.requestId, ev.sessionId, ev.action, ev.params)
        return true
      case 'canvas-ui':
        // fire-and-forget（不 await），由 CanvasMessageHandler 异步处理并回写 select value
        // 应答（内部服务类 marker：不经前端、无降级，session-manager 同款纪律）。
        this.opts.onCanvasRequest?.(ev.requestId, ev.sessionId, ev.action, ev.params)
        return true
      case 'extension-ui':
        this.opts.onExtensionUIRequest?.(ev.requestId, ev.sessionId, ev.method, ev.payload)
        return true
      default:
        return false
    }
  }

  /** 元数据与观测 hook 回调事件的编排（原 handle 同名 case 逐字迁移）。命中返回 true。 */
  private handleMetaEvent(ev: PiTranslatedEvent): boolean {
    switch (ev.kind) {
      case 'thinking-level':
        // W7/W9 数据源治理：thinking_level_changed 只做失效——markDirty 置 dirty + 防抖重新拉取
        // get_state（唯一写路径），事件 payload 不再是 thinkingLevel 的数据源（session.thinkingLevelSet
        // WS 帧由 event-adapter 翻译直发，前端即时更新不依赖任何缓存回写）。
        this.opts.thinkingLevelState?.()?.markDirty()
        return true
      case 'session-renamed':
        // PR #185 MF1：session_info_changed 的唯一编排动作 = onSessionRenamed 内存态回写
        //（组合根接 sessionService.setLabelCache，session.label 事件路径唯一写方）。
        // session.renamed 广播帧由 event-adapter 从事件 payload 直接转发（pi 权威源），
        // label 的 ReplicatedState 实例及 markDirty 失效接线已撤销（终态 = 事件直写）。
        this.opts.onSessionRenamed?.(this.sessionId, ev.name)
        return true
      case 'hook':
        // userStopped 挂点：标记存活期间，非显式投递引发的 agent_start 一律
        // 再 abort（掐 notify replay 补发路径 / scheduler / auto-retry 开的 turn）。
        // 标记不在时 no-op——正常会话（含显式投递开 turn）零额外开销（单次 Set 查询）。
        if (ev.eventType === PI_EVENT.agentStart) {
          userStoppedGate.noteAgentStart(this.sessionId)
        }
        // agent_start 等纯观测事件（无 WS 帧产出）
        this.opts.executeHooks?.('onPiEvent', { event: ev.eventType, ...ev.data }).catch(() => {})
        return true
      default:
        return false
    }
  }

  /** tool-call-start：跑 onBeforeToolCall hook（可阻断/改写 input）后产出 tool_call_start WS 帧 + onPiEvent hook。 */
  /**
   * write content 捕获（untracked 文件行数回退的数据源——numstat 不报告 untracked，
   * computeLineCounts 从本 Map 按 filePath 取行数）。入口同步捕获：await 前落位，
   * 锚点捕获同判例。仅 write 且 path/content 均为 string 时登记（同文件重写覆盖旧值；
   * Map 累积保留语义见 turn-start 处注释——untracked 文件持续在场直至 commit）。
   */
  private captureWriteContent(toolName: string, input: unknown): void {
    if (toolName !== 'write' || !input || typeof input !== 'object') return
    const args = input as Record<string, unknown>
    if (typeof args.path === 'string' && typeof args.content === 'string' && args.content !== '') {
      this.writeContents.set(args.path, args.content)
    }
  }

  private async handleToolCallStart(ev: PiTranslatedEvent & { kind: 'tool-call-start' }): Promise<void> {
    const { toolCallId, toolName } = ev
    let input = ev.input
    this.captureWriteContent(toolName, input)
    // [chat-flow-consistency C1] 锚点捕获前移：在任何 await 之前同步读 currentMessageId。
    // hook 是异步的——迟到形态下（帧后置于下一回合 message_start）await 期间 turn-start
    // 可能已把 currentMessageId 改写为新回合 id，await 后再读会把迟到帧错锚到新回合；
    // 事件到达时刻的归属事实必须在此刻捕获（前端三级定位的 ② 级精确锚点依赖此保证）。
    const messageIdAtEvent = this.currentMessageId

    let blocked = false
    if (this.opts.executeHooks) {
      try {
        const hookResult = await this.opts.executeHooks('onBeforeToolCall', { toolName, input })
        if (hookResult.blocked === true) {
          blocked = true
        } else if (hookResult.transformedData !== undefined) {
          if (isPlainRecord(hookResult.transformedData)) {
            input = hookResult.transformedData
          } else {
            // hook 返回畸形改写值（非 plain object）→ 丢弃改写保原始 input（type-safety：
            // entry.arguments 契约是 Record，畸形值不得以谎报类型进 wire 帧）
            console.warn(
              `[event-interpreter] onBeforeToolCall hook returned non-object transformedData for ${toolName} (${toolCallId}), discarding rewrite`,
            )
          }
        }
      } catch (e) {
        // 插件 hook 失败不影响主流程（best-effort 数据改写），降级到 debug 日志
        console.debug(`[event-interpreter] hook tool_execution_start error: ${toErrorMessage(e)}`)
      }
    }
    if (blocked) {
      // 阻断：不产出 tool_call_start，但仍触发 onPiEvent hook（带 blocked 标记，供观测插件）。
      // 移到 try-catch 外：与 tool_execution_end 的 fire-and-forget 模式一致——
      // onBeforeToolCall hook 失败（catch 分支）时仍触发 onPiEvent（不因 hook 失败丢观测事件）。
      // contentIndex 锚点不再被消费，同步清理（防 Map 残留）。
      this.toolCallContentIndex.delete(toolCallId)
      this.opts.executeHooks?.('onPiEvent', { event: PI_EVENT.toolExecutionStart, toolCallId, toolName, input, blocked: true }).catch(() => {})
      return
    }

    // 观测 hook（tool_execution_start）
    this.opts.executeHooks?.('onPiEvent', { event: PI_EVENT.toolExecutionStart, toolCallId, toolName, input }).catch(() => {})

    // [W21] hook 改写同步回 entry（WS 帧只发 entry——实时 feed 权威载体与 hook 语义一致）；
    // contentIndex 锚点（§11 检查点 3：pi toolcall_start 提供，模型输出 tool_use 时——无此锚点
    // 时同 turn 内 text 在 tool 之后 contentBlocks 顺序会错位）与 messageId 挂载目标从
    // interpreter 缓存补进 entry。锚点缺失（旧 pi/异常）时字段缺省，前端退化为 append 尾部。
    // arguments 经 isPlainRecord 检查（hook 改写已检查；未改写路径的 ev.input 若为 pi 契约外
    // 畸形值同样归一为 {}，不进 wire 帧）
    ev.entry.arguments = isPlainRecord(input) ? input : {}
    const contentIndex = this.toolCallContentIndex.get(toolCallId)
    if (contentIndex !== undefined) ev.entry.contentIndex = contentIndex
    if (messageIdAtEvent !== undefined) ev.entry.messageId = messageIdAtEvent

    this.send({
      type: 'message.tool_call_start',
      payload: {
        sessionId: this.sessionId,
        entry: ev.entry,
        // [chat-log T-b1] 工具记录帧的 key / hostKey（api.md「协议帧」表）：key = pi
        // toolCallId（tool_call_start / end 同 key，按 toolCallId 幂等 upsert），
        // hostKey = 所属 assistant 的 live key。
        key: toolCallId,
        ...(messageIdAtEvent !== undefined ? { hostKey: messageIdAtEvent } : {}),
      },
    })
    // 锚点已消费，清除缓存（防 Map 无限增长；同 id 重复 start 无意义）
    this.toolCallContentIndex.delete(toolCallId)
  }

  /** tool-call-end：跑 onAfterToolResult hook（改写 output）+ 触发 file_changes diff + 产出 tool_call_end WS 帧 + onPiEvent hook。 */
  private async handleToolCallEnd(ev: PiTranslatedEvent & { kind: 'tool-call-end' }): Promise<void> {
    const { toolCallId, toolName, isError } = ev
    let output = ev.output
    // [chat-flow-consistency C1] 锚点捕获前移：hook 与 diff 链都是异步的，迟到形态下
    // （帧后置于下一回合 message_start）await 期间 currentMessageId 会被改写；hostKey 必须
    // 取事件到达时刻的归属 assistant live key。
    const messageIdAtEvent = this.currentMessageId
    const { details, images } = ev

    if (this.opts.executeHooks) {
      try {
        const hookResult = await this.opts.executeHooks('onAfterToolResult', { toolCallId, output })
        if (typeof hookResult.transformedData === 'string') {
          output = hookResult.transformedData
          // [W21] 仅 hook 实际改写时同步回 entry.message.content（WS 帧只发 entry）——
          // 包成 text block 数组保持 pi 持久化形态（live≡reload 同构）；无改写时保持
          // adapter 归一后的原数组。
          ev.entry.message.content = [{ type: 'text', text: output }]
        } else if (hookResult.transformedData !== undefined) {
          // hook 返回畸形改写值（非 string）→ 丢弃改写保原始 output（type-safety：content
          // text block 契约是 string，畸形值不得以谎报类型进 wire 帧 / 持久化 entry）
          console.warn(
            `[event-interpreter] onAfterToolResult hook returned non-string transformedData for ${toolName} (${toolCallId}), discarding rewrite`,
          )
        }
      } catch (e) {
        // 插件 hook 失败不影响主流程（best-effort 数据改写），降级到 debug 日志
        console.debug(`[event-interpreter] hook tool_execution_end error: ${toErrorMessage(e)}`)
      }
    }

    // 观测 hook（tool_execution_end）
    this.opts.executeHooks?.('onPiEvent', { event: PI_EVENT.toolExecutionEnd, toolCallId, output, details, images }).catch(() => {})

    // ADR-0024 D5：失败的调用不触发 diff（避免噪声）；实时 diff
    if (!isError) {
      // [已知限制] ev.writeContent 恒为 undefined（pi tool_execution_end 从不发 args，见
      // event-adapter handleToolExecutionEnd 注释），writeContents 累积逻辑保护的是当前无数据
      // 流经的路径——后续 pi 若透出 writeContent 则自动激活（untracked 行数回退）。
      if (FILE_MUTATING_TOOLS.has(toolName)) {
        // await 保持「file_changes(accumulating) 先于 tool_call_end」帧序（W18 前为同步实现
        // 天然满足；异步化后显式 await——本 handler 本就是 fire-and-forget 异步路径，
        // await 不阻塞 interpret 循环）。等待的是整个 diff 链尾 = 前序链段 + 自身（每段最坏
        // = status + numstat 两个采集超时之和，各 5000ms）；fire-and-forget 语义下不阻塞
        // 事件循环，仅延迟 tool_call_end 相对时序。
        await this.sendDiffFileChanges('accumulating')
      }
    }

    this.send({
      type: 'message.tool_call_end',
      payload: {
        sessionId: this.sessionId,
        // [W21] entry：toolResult message entry 形态（hook 改写时 content 已同步，
        // 见上方 hook 分支注释），前端直接喂 applyEntry 回填。
        entry: ev.entry,
        // [chat-log T-b1] key / hostKey（api.md「协议帧」表）：key = pi toolCallId，
        // hostKey = 所属 assistant 的 live key（tool_call_start 同值）。
        key: toolCallId,
        ...(messageIdAtEvent !== undefined ? { hostKey: messageIdAtEvent } : {}),
      },
    })

    // W18：subagent/workflow tool-call-end 事件直写退役为兜底失效信号——extension 在
    // record 状态迁移点（register / run flush）已 append 自描述 entry（entry_appended
    // 主信号先于本事件到达），此处失效用于主信号丢失时的双保险收敛。
    if (SUBAGENT_TOOL_NAMES.has(toolName)) {
      this.opts.onRecordEntriesInvalidated?.(this.sessionId, SUBAGENT_RECORD_CUSTOM_TYPE)
    }
    if (WORKFLOW_TOOL_NAMES.has(toolName)) {
      // [B11① 尾帧收敛边沿] workflow 工具结束（发起/status/abort/resume 回执）= journal
      // 可能有新帧的事实边沿——核对一次事件源（同 handleWorkflowResult 收敛语义）。
      // （workflow-record 条目失效信号已随 E28 读臂拆除退役——workflow2 不写主会话条目。）
      try {
        this.opts.onWorkflowJournalReconcile?.(this.sessionId)
      } catch (err) {
        // best-effort 收敛边沿：单次核对失败不阻断事件主链（下一条边沿/拉取面照常收敛）
        console.warn(`[event-interpreter] workflow journal reconcile failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  /** turn-end（agent_end）：转发 message.complete + context.update 回写 + onTurnFinalize（副作用）+ 观测 hook + file_changes ready diff + 清空态。 */
  private handleTurnEnd(ev: PiTranslatedEvent & { kind: 'turn-end' }): void {
    this.send(ev.message)

    // [chat-log T-b2] message.turn_complete 记录帧双发（托管定稿：message.complete 的真正
    // 退役归后续枝，本段在 agent_end 翻译点同时发既有帧与新记录帧——同 seq 段、记录帧入日志）。
    // 构造单点在 event-interpreter-turn-complete.ts（reason 映射 + turnKey 取用）。
    this.send(buildTurnCompleteFrame(this.sessionId, this.currentMessageId, ev.message.payload))

    // context.update 回写（inputTokens > 0 时）
    if (ev.inputTokens) {
      this.opts.onContextUpdate?.(this.sessionId, { inputTokens: ev.inputTokens, totalTokens: ev.totalTokens ?? 0 })
    }

    // 副作用：occupancy 'settling' 转移 + project sidecar 兜底 + session_end 终态写入（W4）。
    // [chat-flow-consistency willRetry 分层] willRetry 从 message.complete 帧载荷读取
    // （event-adapter handleAgentEnd 恒透传 pi agent_end 的 willRetry；turn-end 事件对象的
    // message 字段即该帧——读取点与帧同源，无需翻译层加字段）。willRetry=true = pi 自动
    // 重试的中间失败、turn 未结束 → onTurnFinalize 内跳过终态 sidecar 写入，settling 转移保留。
    const willRetry =
      (ev.message.payload as { willRetry?: unknown } | undefined)?.willRetry === true
    this.opts.onTurnFinalize?.(this.sessionId, ev.stopReason, willRetry)

    // occupancy #3（D2 迁移）：turn-end（agent_end）→ 'settling'。pi post-run 收尾期从「空闲」中
    // 显式分离。onTurnFinalize（handleTurnEndSideEffects）已先以 'settling' 原子完成
    // 「isGenerating=false + turn=settling」双写（D2：同点双写合一），此处幂等去重——保留
    // 调用作防御性冗余（onTurnFinalize 未注入的存量测试形态）。
    this.opts.onOccupancyTransition?.('settling')

    // 观测 hook（agent_end）
    this.opts.executeHooks?.('onPiEvent', { event: PI_EVENT.agentEnd, stopReason: ev.stopReason, usage: ev.usage }).catch(() => {})

    // ADR-0024 D5：agent_end 推 ready 全集（diff 最终结果）。
    // W18 帧序三件套：turn-end 置 turnFinalizing（其后迟到的 accumulating no-op）；
    // ready 排 diff 链尾（fire-and-forget，禁止 await——await 会阻塞 turn-end 处理链），
    // 天然晚于所有在途 accumulating → ready 恒为链尾；message.complete 已在上方同步先发。
    this.turnFinalizing = true
    void this.sendDiffFileChanges('ready')
    // 替换新 Map（非原地 clear）：ready 排链后本 handler 立即返回，链上计算闭包持有旧引用
    // 做 untracked 行数回退，原地清空会拿不到 content。
    this.writeContents = new Map()
  }

  /**
   * 推送 diff 结果的 file_changes 帧（W18 异步化 + 帧序三件套，03 D3-3）。
   *
   * 机制：采集当前 git status（异步，经 GitStateService 单飞）→ diff → 行数填充 → 推帧。
   * isFullSet=true（每次全量结果，前端全集替换）。非 git 仓库 / cwd 缺省 → 跳过。
   *
   * 帧序不变量（by-construction）：
   * 1. 单飞串行链——diff 计算入 per-session promise 链按触发序串行，turn-end 的 ready
   *    排链尾 → 恒晚于所有在途 accumulating；
   * 2. 回合代际检查（仅 accumulating）——捕获排链时的 turnGen，链上执行时（含 await 窗口后
   *    send 前）不匹配即丢弃，上回合迟到 accumulating 不落新回合。ready 绕过检查恒推
   *    （03 §3.1「ready 恒推」；W18 review）：pi followUp 续跑（triggerTurn）会立即开新 turn
   *    （turnGen++），若 ready 也按代际丢弃，本回合变更集卡永久停在 accumulating——前端无
   *    恢复路径（markChangeSetsSuperseded 仅 git.commit 触发、hydrate 不写 changeSetStatus）。
   *    迟到的 ready 挂排链时捕获的旧 messageId，前端按 messageId 分区 + 单向检查幂等；
   * 3. turnFinalizing 压制——turn-end 后到达的 accumulating 直接 no-op。
   *
   * 返回链尾 promise：handleToolCallEnd await 它以保持「accumulating 先于 tool_call_end」；
   * handleTurnEnd 不 await（禁止阻塞 turn-end 处理链）。
   */
  private sendDiffFileChanges(changeSetStatus: 'accumulating' | 'ready'): Promise<void> {
    if (this.fileChanges.suppressLateAccumulating(changeSetStatus, this.turnFinalizing, this.sessionId)) {
      return Promise.resolve()
    }
    const messageId = this.fileChanges.resolveMessageId(changeSetStatus, this.currentMessageId)
    if (!messageId) return Promise.resolve()
    const { cwd, fileChangeDiff } = this.opts
    if (!cwd || !fileChangeDiff) return Promise.resolve()
    const gen = this.turnGen
    // writeContents 捕获引用快照：turn-end / turn-start 排链后替换新 Map，链上计算仍持旧引用
    const writeContents = this.writeContents
    const run = async (): Promise<void> => {
      // 回合代际检查（仅 accumulating，见上方 JSDoc 第 2 条）：排链到执行之间可能已跨 turn
      if (this.fileChanges.staleTurn(changeSetStatus, gen, this.turnGen, 'pre', this.sessionId)) return
      const current = await fileChangeDiff.snapshotGitStatus(cwd)
      if (!current) return
      const changes: FileChange[] = fileChangeDiff.diffSnapshots(current)
      if (changes.length === 0) return
      // [chat-log filelog F-R3] 内容签名去重：全集语义下同一事实不产第二条记录。
      if (this.fileChanges.isDuplicate(changes, changeSetStatus)) return
      const numstatMap = await fileChangeDiff.numstat(cwd)
      // 二次 gen 校验（仅 accumulating）：采集 await 窗口内跨 turn 的迟到帧不发出（检查覆盖整个链上生命周期）
      if (this.fileChanges.staleTurn(changeSetStatus, gen, this.turnGen, 'post', this.sessionId)) return
      // 行数：numstat（已跟踪）+ writeContents 回退（untracked）
      fileChangeDiff.computeLineCounts(changes, numstatMap, writeContents)
      this.send({        type: 'message.file_changes',
        payload: {
          sessionId: this.sessionId,
          // [dmg-r1-2] 记录键：filelog 折叠以该键 upsert 变更集记录（core handleHintFileChanges
          // 读 key，缺省回退 messageId）。messageId 是宿主消息 live key（message_start 的
          // a-uuid），即记录身份与卡片挂载宿主的同一 id；快照侧 tail-reader-records 同读
          // key ?? messageId，live 与快照两条通路键一致。
          key: messageId,
          messageId,
          fileChanges: changes,
          changeSetStatus,
          isFullSet: true,
        },
      })
      this.fileChanges.remember(changes, changeSetStatus, messageId)
    }
    // 单段失败不断链：catch 后 diffChain 保持 resolved，后续帧照常排队。
    // warn（非 debug）：链段失败 = 一帧 file_changes 静默丢失，prod info 级日志下应可见
    const next = this.diffChain.then(run).catch((e: unknown) => {
      console.warn(`[event-interpreter] file_changes diff failed (frame dropped): ${toErrorMessage(e)}`)
    })
    this.diffChain = next
    return next
  }

  // ── composer-gen-stats 窗口结算已迁 LlmWindowSampler（event-interpreter-gen-stats.ts，T4）──

  // ── subagent / workflow record 失效信号（W18：事件直写退役）──

  /**
   * subagent bg-notify（custom_message）→ 派生缓存失效（W18）。
   *
   * W12-W18 过渡期本方法曾直写 SubagentsState 包装实例（applyNotify 合并终态 + 广播），
   * W18 起事件直写退役：extension 在 record 状态迁移点已 append 自描述 subagent-record
   * entry（entry_appended 主信号），本事件降级为兜底失效信号——主信号丢失（广播被拦截 /
   * 事件流损坏）时仍触发 get_entries 重新拉取收敛（equivalence 混沌用例场景 5）。
   *
   * details 不再解析（customType 判定即失效条件）；customStart WS 帧由上方 'message'
   * 分支照常转发前端（BgNotifyCard 渲染不受影响）。
   */
  private handleSubagentBgNotify(msg: ServerMessage): void {
    const payload = msg.payload as { customType?: string } | undefined
    if (payload?.customType !== SUBAGENT_BG_NOTIFY_CUSTOM_TYPE) return
    this.opts.onRecordEntriesInvalidated?.(this.sessionId, SUBAGENT_RECORD_CUSTOM_TYPE)
  }

  /**
   * workflow-result customStart（run 完成通知）→ 派生缓存失效（W18，同 handleSubagentBgNotify
   * 的退役语义）。customStart WS 帧照常转发前端（完成 turn 注入渲染不受影响）。
   */
  private handleWorkflowResult(msg: ServerMessage): void {
    const payload = msg.payload as { customType?: string } | undefined
    if (payload?.customType !== WORKFLOW_RESULT_CUSTOM_TYPE) return
    // [B11① 尾帧收敛边沿] 终局通知到达 = journal 已有终局帧的确定性事实——核对一次
    // 事件源（推送尾帧丢失时由此收敛，不等下一轮查询）。
    try {
      this.opts.onWorkflowJournalReconcile?.(this.sessionId)
    } catch (err) {
      // best-effort 收敛边沿：单次核对失败不阻断事件主链（下一条边沿/拉取面照常收敛）
      console.warn(`[event-interpreter] workflow journal reconcile failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }


  // ── compaction 生命周期编排已迁 CompactionNotifier（event-interpreter-compaction.ts，T4）──

  // handle() 的 compaction-start/end case 直调协作对象（纯同步、无内部状态，不牵动主循环时序）。
}
