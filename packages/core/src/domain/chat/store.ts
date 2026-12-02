/**
 * chat store factory（IF1）—— chat 域状态管理 SSOT（state + actions）。
 * 设计决策叙事（归位历史 / factory 模式 / 状态撕裂修复 / 响应式策略 / 流式块类型 /
 * FileChanges 通道 / 收尾出口设计 / 子域控制器委托）见 ./README.md。
 * 本文件仅保留与代码行为直接绑定的短契约注释。
 */
import { ref, shallowRef, type ShallowRef } from 'vue'
import { commitMessages, truncateMessagesFrom, prependHistory as prependHistoryMut, createAssistantErrorMessage } from './mutations'
import { truncateToolOutputBatch, truncateToolOutputBatchCached } from './truncate-tool-output'
import { dispatchMessageEvent, clearNaturalTurnEndSeen } from './effects/registry'
import { applyThinkingBodySnapshot } from './effects/delta-batch'
import { clearBindRecordState } from './effects/bind-record'
import { noticeMessageFromRecord, shouldProjectTurnStopped } from './effects/notice-record'
import {
  applyEntry,
  createChatViewStateBuffer,
  createInitialChatViewState,
  type ChatViewState,
  type ChatViewStateBuffer,
} from './apply-entry'
import { createStreamingStateMachine, type SubagentStreamStateSnapshot } from './streaming-state-machine'
import {
  touchLru as lruTouch,
  evictIfNeeded as lruEvictIfNeeded,
  evictSessionWithVirtual as lruEvictSession,
  makeLruEvictDeps,
  disposeLruEntry,
} from './lru'
import { findLastAssistantIndex } from './chunk-processor'
import { markBashError, clearExecutingBash } from './bash-effects'
import { createChangeSetController } from './changeset'
import { createTruncatedWindowController, type HistoryWindow } from './truncated-window'
import type {
  Delta,
  FileChangeRecord,
  InflightSnapshot,
  Message,
  NoticeRecord,
  PiEntry,
  PiMessageEntry,
  PiToolCallEntryForm,
  Segment,
  ServerMessage,
  ServerMessageMap,
  ServerMessageType,
  SessionLogRecord,
  SubagentDirectiveData,
  ToolCall,
} from '@taiji/shared'
import { SUBAGENT_DIRECTIVE_CUSTOM_TYPE, PI_RESPAWN_NOTICE_CUSTOM_TYPE, isActiveTurnPhase, noticeRecordFrame, fileChangeRecordFrame, joinBlockChunks } from '@taiji/shared'
import type { PiRespawnNoticeVariant } from '@taiji/shared'
import type { RetryState, FinalizeReason } from './store-types'
import type { HistorySnapshot, SessionFoldState, SnapshotMeta } from './store-types'
import { isDevMode } from '../../platform/dev-mode'
import { randomUuid } from '../../utils/random-uuid'
// [btw-question D5/AU1] 查看态豁免源：drawer 域公开 barrel（AC10 包名单层放行；drawer
// 域不回指 chat，无域间环）。装配进 LruEvictDeps.viewedVids——evictIfNeeded 入口对
// viewed 中非虚拟成员（正在查看的 btw 线）刷新 recency，查看中不落阈值驱逐。
import { getViewedVids } from '@taiji/core/domain/drawer'

/**
 * [session-occupancy u5b / D1+D3] occupancy 的 renderer 派生视图三维（wire 契约提取，shared
 * protocol 是唯一权威）。runtime occupancy 状态机（D3 十一挂点幂等写）经 session.occupancy
 * state topic 广播，useChat ensureStreamSubscription handler 消费（live 帧 + subscribeSession
 * 的 stateSnapshot 回放同路径——重连/切回自动恢复，G4）写入本派生视图。
 * sessionPhase（P4 ActivityStrip / 发送位四态的单一数据源）从这里派生。
 */
export type SessionOccupancyState = Omit<ServerMessageMap['session.occupancy'], 'sessionId'>

/**
 * [E-4] toolCall overlay 形态挂载到分区最后一条 assistant（subagent entry 帧消费，§6.1）。
 *
 * 模块级纯函数（输入输出均不可变构造）：与主对话流 message.tool_call_start effect 同语义，
 * 但目标分区无 message_start/delta overlay 链——挂载目标是 reducer 基线映射后的末位 assistant
 * （pi 事件序保证 tool_execution_* 晚于所属 assistant 的 message_end 定稿，基线已含该消息的
 * toolCalls 提取版 status:'completed'——overlay 改 running 是对「重放视角终态假设」的 live 修正）。
 * 幂等：同 toolCallId 已存在且已有终态（toolResult 已回填 output / error）→ no-op，防同帧
 * [toolCall form, toolResult] 交错下把回填终态倒退回 running。
 */
function attachRunningToolCall(prev: Message[], form: PiToolCallEntryForm): Message[] {
  const idx = findLastAssistantIndex(prev)
  if (idx < 0) return prev
  const host = prev[idx]!
  const callId = typeof form.toolCallId === 'string' ? form.toolCallId : `tc-${randomUuid()}`
  const existing = host.toolCalls?.find((t) => t.id === callId)
  if (existing && (existing.output !== undefined || existing.status === 'error')) return prev
  const toolCalls = existing
    ? host.toolCalls!.map((t) => (t === existing ? { ...t, status: 'running' as const } : t))
    : [
      ...(host.toolCalls ?? []),
        {
          id: callId,
          toolName: typeof form.toolName === 'string' ? form.toolName : 'tool',
          input: form.arguments ?? {},
          status: 'running',
          startTime: Date.now(),
        } satisfies ToolCall,
    ]
  const next = [...prev]
  next[idx] = { ...host, toolCalls }
  return next
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 消息的文件侧身份（piEntryId 优先，缺省回退消息 id）——快照锚点拼接（applySnapshot 规则④）
 * 与头部前置 tick 判定的共同读法。
 */
function fileSideId(m: Message): string {
  return m.piEntryId ?? m.id
}

/**
 * [chat-log T-a1] 快照锚点解析（applySnapshot 规则④）：reply.anchorEntryId 是唯一锚源。
 *
 * [HISTORICAL] 过渡期的「无 anchorEntryId 回退窗口首条身份」与「整体替换时保留 liveOnly
 * system 消息」两条规则已随 T-b2 删除：runtime 快照恒携带 anchorEntryId（log-runtime 枝），
 * taiji 自产提示行改为 runtime `notice` 记录随 records 回放承载（不再需要 liveOnly 保留）。
 */
function snapshotAnchor(snapshot: HistorySnapshot): string | null | undefined {
  return snapshot.anchorEntryId
}

/**
 * [chat-log T-a1] 顺序门控豁免类帧类型（design.md 契约要点 4）：tool 记录（tool_call_start /
 * tool_call_end / file_changes / changeSetInvalidated）与 bind 的 seq 是 runtime 发布序——
 * 在 hook / diff 链 await 之后分配，可晚于其后 pi 事件的记录到达——不参与「appliedSeq+1」
 * 顺序门控：按 key 幂等 upsert（应用走现有 effects 的 id / toolCallId 锚定幂等路径）、不进
 * 待缺缓冲、不推进 appliedSeq。message.bind 帧类型随 identity-bind 枝登记协议帧，本集合
 * 收窄为 ServerMessageType 正式成员（T-a1 遗留的过渡期字面量集合）。
 */
const SEQ_GATE_EXEMPT_TYPES: ReadonlySet<ServerMessageType> = new Set<ServerMessageType>([
  'message.tool_call_start',
  'message.tool_call_end',
  'message.file_changes',
  'message.changeSetInvalidated',
  'message.bind',
])

/**
 * [chat-log filelog F-06] file-log 模式下放行到 legacy effects 的非对话投影帧：重试横幅
 * （auto_retry_* → retryStates）与 bash 执行态（bashStart/bashAborted → ephemeral executingBash）。
 * 这些 effect 只写旁路状态、不产消息项，路由不会与文件确认路径的投影重复；也不触碰 turnInFlight
 * （回合在途唯一复位点仍是 turn_complete）。customStart / modelSwitch / compactionSummary /
 * branchSummary / bashResult 等 live 专任帧按设计退役出对话投影（design.md §7），不进本集合。
 */
const FILE_LOG_EFFECT_PASSTHROUGH_TYPES: ReadonlySet<ServerMessageType> = new Set<ServerMessageType>([
  'message.auto_retry_start',
  'message.auto_retry_end',
  'message.bashStart',
  'message.bashAborted',
])

/** 待确认副本与持久层的同内容比较窗口（尾部条数）——限定比较范围防历史同内容误伤。 */
const PENDING_DEDUPE_TAIL_SIZE = 4

/**
 * 构造 chat 域全部 state + actions。factory 模式与归位历史见 ./README.md。
 * 调用方需在 effectScope 上下文内执行本 factory。
 *
 * [B9 agentcall LRU 联动] options.agentCallEvictionsOf：主 session 或 btw 分区 LRU 驱逐时
 * 查询应联动释放的 agentcall 虚拟分区（豁免已由实现侧应用；形参 = 被驱逐 sid 原形态——
 * 主会话 mainSid / btw 线 session id，D9③/M2-c 两形态共用同一回调）。renderer 装配点
 * （stores/chat.ts → composables/features/chat/agentcall-lru-linkage.ts）注入 workflow
 * store 映射 ∖ viewedVids 组合查询；缺省不联动（core 单测 / 无装配环境保持旧行为）。
 * 依赖方向：core 不 import renderer store，回调经参数注入（对齐 LruEvictDeps 模式）。
 */
export interface ChatStoreOptions {
  /** 表外序号缺口等不可自行修复的事实触发历史刷新；由壳层注入 RPC 编排。 */
  onNeedsHistoryRefresh?: (sessionId: string) => void
  /** [B9] 查询被驱逐 sid（mainSid / btw 线 session id）名下应联动释放的 agentcall virtualId（豁免已应用）；见 LruEvictDeps.agentCallEvictionsOf */
  agentCallEvictionsOf?: (mainSid: string) => string[]
  /**
   * [B2 subagent-stream-chunk §4.3] subagent 流状态拉取执行器（core 不直接发 RPC，
   * renderer 层注入——对齐 agentCallEvictionsOf 回调注入模式）。失步 / 接入拉取经此
   * 执行 session.getSubagentStreamState；renderer 侧实现按 extractMainSessionId(virtualId)
   * 解析主 session（shared 单一实现）后调 api.session.getSubagentStreamState。
   * 缺省 = chunk 失步拉取 no-op（缓冲保留，见 streaming-state-machine.ts 契约注释）。
   */
  subagentStreamPull?: (virtualId: string, recordId: string) => Promise<SubagentStreamStateSnapshot>
}

export function createChatStore(options: ChatStoreOptions = {}) {
  /** 按 sessionId 分区的消息表（UC-2 隔离） */
  // W10 D-1 容器范式：`ShallowRef<Map<string, ShallowRef<Message[]>>>`——外层 Map 恒等稳定
  // （只在增删 sid key 时替换），每 sid 持有独立内层 ShallowRef。同 sid commit 只替换该分区
  // 的内层 ref（commitMessages existing.value = next），A session 更新不触发依赖 B session
  // 分区的 watcher/computed 重算。写入全部走 commitMessages（见 mutations.ts）。
  // 浅代理边界对齐 ADR-0039：浅到「外层 Map + 每 sid 数组」两层，Message 对象不代理。
  const messages = shallowRef(new Map<string, ShallowRef<Message[]>>())
  /** 已 hydrate 的 session（避免切换时重复注入历史） */
  const hydrated = ref<Set<string>>(new Set())
  /**
   * 预期态：ack→message_start 空窗期的「用户已发起未确认」session 集合。
   * 取代 dispatchingSessionId（单值）。跨 session 顺序发送需要 Set（跨 panel 切换）。
   * 与 isGenerating 正交：add 在 send 前，delete 在 message_start（正常）/ finalizeSession（异常）。
   */
  const pendingSend = ref<Set<string>>(new Set())
  /**
   * [chat-log T-a2] 回合级在途分区（session id Set）：本回合首个 message_start 记录之后
   * 尚无 turn_complete 记录 = 在途。设计依据：docs/chat-log/design.md「回合级在途派生点
   * 改源」表——isGenerating 族今天以「∃ assistant.status==='streaming'」为源，消息级
   * complete 后的工具执行窗口内会翻 false；改源后 isGenerating = 本 Set 成员判定，工具
   * 执行窗口（所有 mid-turn 气泡已 complete）内保持 true。
   *
   * 写点：message_start 置位（effects/registry 经 ctx.setTurnInFlight）/ finalizeSession
   * 复位（旧 message.complete 帧过渡期兼容收尾同点生效）/ message.epoch 翻转与快照整体
   * 替换时按快照重算（无定时器）/ disposeSession 与 LRU 驱逐同点清理（生命周期随分区销毁）。
   * Map（非 Set）+ 就地 set/delete（不做不可变整体替换）：读方 isGenerating(sid) 以
   * `.get(sid)` 建立单 key 响应式依赖——A session 的置位/复位不触发 B session 的派生重算
   * （旧 sessionStreamingFlags per-session computed 的失效收敛语义在此保持，见 D-3 R2）。
   *
   * // @data-owner #99 —— per-session 回合级在途标记（chat-log T-a2；登记表 #99）
   */
  const turnInFlight = ref<Map<string, boolean>>(new Map())
  /**
   * [session-occupancy u5b / D1] occupancy 派生视图分区（session.occupancy state topic 驱动，
   * per-session 三维 {turn, compacting, bash}）。occupancy 权威在 runtime（D3 状态机），本
   * Map 是表现派生视图：isCompacting 由 compacting 维度派生（单一来源，[HISTORICAL] compactingSessions
   * Set 双轨退役——u3 前 renderer 从 session.compacting/compacted 事件拼装，P3 双轨收敛）。
   * 无记录 = 全 idle（getOccupancy 返回缺省值，路由 direct）。
   * 断连收尾（clearIndependentTransient）删分区——重连后 resubscribeAll 的 stateSnapshot
   * 回放恢复真实值（G4）。
   */
  const occupancies = ref<Map<string, SessionOccupancyState>>(new Map())
  /** compacting reason 平行表（M4：session.compacting{reason} 驱动，浮层文案源保留）。
   *  区分手动（'manual'）/自动（'threshold'|'overflow'），驱动 MessageStream compacting 浮层文案。
   *  [u5b] membership 已切 occupancy 派生，本 Map 只承载文案源：session.compacting 写入 /
   *  session.compacted 清除 / 断连收尾随 occupancy 分区一并清（reason 只在 isCompacting 时被读，
   *  孤立残留无害）。 */
  const compactingReasons = ref<Map<string, string>>(new Map())
  /**
   * [crash-resilience T4 回流修复] pi 意外退出后的「引擎恢复中」过渡态分区（session id Set）。
   *
   * 背景：pi 意外死亡 → runtime 5s 自动 respawn（D7）。此前 renderer 收到 session.exited
   * 即 markDead → panel 进终态错误页（composer 卸载），恢复成功也无法自动解除——
   * session.restored 帧两条通路都不可达（根因与修法见 useMessageEffects.handleSessionExited
   * 注释），用户只能手动「重新打开」。
   *
   * 本分区是过渡态的单一数据源：exited（非用户强制）时写入 → panel 派生用 isRespawnPending
   * 抑制 dead 终态页（derivePanelView isSessionRespawning 输入），对话流 + composer 保持可用
   * （恢复窗口发消息经 runtime ensureActive join 等恢复完成后送达，T4 语义）；restored /
   * restoreFailed 熔断 / 恢复超时任一到达即清除。会话 store 的 status 仍置 dead（侧栏置灰
   * 准确反映进程已死），仅 panel 主区渲染被本分区接管。
   *
   * Set 形态（布尔语义无载荷）对齐 failedHistory/hydrated；disposeSession 同点清理。
   */
  const respawnPending = ref<Set<string>>(new Set())
  /** [chat-flow-consistency §6 裁决表「状态机｜交接在途状态归属」行] handingOff 瞬时态子域控制器已退役：membership 改读
   *  occupancy 派生视图第四维（isHandingOff 读 occupancies，与 isCompacting 同型对称），
   *  原 handingOffSessions Set / setHandingOff 平行存储删除。 */
  /** 按 sessionId 分区的自动重试态（W06-B，auto_retry_start/end） */
  const retryStates = ref<Map<string, RetryState>>(new Map())
  // [u5a 退役] `queueStates` 分区 + `getQueueState` / `clearQueueState` 已删除：唯一写方
  // （message.queue_update handler）随投递所有权内核 u3b 退役（内核排队取代 pi 快照），队列区
  // 展示数据源改为 session.delivery 状态帧单一来源（u3c：useQueueRows 读内核派生视图）——本分区
  // 恒空、读侧恒 undefined、clearQueueState 恒 no-op（u3b/u3c 已把「分区与 API 收尾」记为待处理 u5）。
  // [B1 退役] `pendingBuffer` 分区 + `pushPending` / `drainN` / `reconcilePending` /
  // `abortPending` 已删除：计数路径被设计 §3.1 删除范围明列退役（投递所有权内核 u3b 后零生产
  // 消费方，队列区数据源 = session.delivery 状态帧；提交侧统一 submit 直发，无暂存形态）。
  // 历史见 git（steer-followup-user-bubble-display D2 / W14 D6）。
  /**
   * [steer-bubble u0 / D2]
   * per-session inflight 投递确认计数（Map 分区，对齐 retryStates 惯例，不可变写保证响应式）。
   *
   * 语义 = **已记为待确认的投递数**（投递所有权内核 u3b 后）：统一提交（统一 submit）的
   * 每条乐观气泡在提交点 +1，其确认帧 message_end(user) 到达时 −1。不变式 inflight ≥ 0
   * （decrementInflight 钳制，配额漂移不产生负值）；正常路径逐投递归零。
   *
   * 维护点两处：
   * 1. 统一提交记账：appendUser 乐观插入 +1 / RPC 失败 catch 回滚 −1（挂 useChat
   *    submitNewMessage 调用点，不在 appendUser 内防双计）。
   * 2. 标记回执回收：message_end(user) 帧命中内核裸标记（送达回执主分支）即 −1；
   *    ② 纯计数兜底（帧无标记/标记不命中派生视图时 inflight > 0）服务 direct 投递路径等
   *    无回执命中形态，同一 −1 语义。
   *
   * 清零挂点（D4 生命周期完成）：abort（message.complete{stopReason:'aborted'}）与
   * disposeSession——pi 队列确定性作废后确认基线一并作废，防残留吞掉后续投递的确认
   * 配额。LRU 驱逐与断连收尾**刻意不清**（D4 豁免，见 lruEvictDeps 处声明注释）。
   */
  const inflightCounts = ref<Map<string, number>>(new Map())
  /**
   * [chat-flow-consistency F1] per-session 提交序号（Map 分区，对齐 inflightCounts 惯例，
   * 不可变写保证响应式）。
   *
   * 语义 = 「本 session 已受理的用户提交」事实计数器：submitNewMessage 编排单点（send /
   * followUp / editAndResend 三通路共同上提点）在受理确认 + 气泡上屏后 +1。它是「用户主动
   * 发送」事实的产生处标记（事实在产生处带上标记直接传递），对话流滚动跟随的 force 回底
   * 判据从「数据变化推断」（尾部新增 user 消息 watch）改为消费本序号递增——morph 回执重建、
   * 外来直发（画布回推等运行时注入）复用 user 消息身份尾插但不动本序号，不再误触发强拉回底。
   *
   * 只递增不复位（单调计数，无配额语义）；无记录 = 0。清理挂点：disposeSession 分区整体
   * 销毁（会话已删除，序号无后续消费方）。LRU 驱逐不清理（驱逐重进后序号延续，避免
   * 「回退 → 误判递增」的假触发面）。
   */
  const submitSeqs = ref<Map<string, number>>(new Map())
  /**
   * [W21] per-session reducer state（实时 feed 喂入 reducer 的累积态，buffer 活容器形态）。
   *
   * 实时路径（message_end / tool_call_end 重构 entry）与文件重放（get_entries →
   * replayEntries，hydrate 链）喂同一个 reducer——本 Map 是实时侧的累积 state，
   * 「live ≡ reload」从构造上成立（同 reducer 同输入序列必得同 state，等价性断言见
   * runtime src/__tests__/equivalence/live-reload.test.ts）。
   *
   * 值 = ChatViewStateBuffer（跨帧 mutable 累积缓冲）：实时每帧一条 entry 的记账从
   * copy-on-write 整表拷贝（10k 消息会话每帧 O(n) 分配）变为 O(1) 原地累积——buffer
   * 与 applyEntry / replayEntries 共享同一派生段与 dispatch 骨架，产物 deep-equal
   * （apply-entry-buffer-equivalence.test.ts 检查）。**buffer.state 是活容器**：消费点
   * 只允许同步读（如 applySubagentEntries 基线派生视图紧随 feed 之后），不得跨帧持有其
   * 数组 / Set 引用并假设内容不变。
   *
   * 非 Vue ref（[ADR-0049 例外]：factory 单例 Map，存的是纯派生视图数据非响应式业务状态）：
   * 渲染不走它——实时渲染走 messages ref 的 overlay 路径
   * （message_start/delta/complete，streaming 语义）；本 state 是权威累积，供 W22
   * broadcast≡get_state 对账与后续 ref 收敛消费。disposeSession / LRU 驱逐同点清理。
   */
  const entryStates = new Map<string, ChatViewStateBuffer>()
  /** FileChanges 子域控制器（W10，ADR-0024 D5），委托 chat-changeset.ts。messages 由本 store 注入，设计见 ./README.md + chat-changeset.ts。 */
  const changeset = createChangeSetController(messages)
  const { changeSetStatuses, getChangeSetStatus, setChangeSetStatus, applyFileChanges, markChangeSetsSuperseded } = changeset
  /** getHistory 加载失败的 session（#2 AC-2.6：landing 重试出口，不永久卡住） */
  const failedHistory = ref<Set<string>>(new Set())
  /**
   * [session-cold-switch-perf §3.3-3 滚动位置保持] per-session 基线前置替换事件计数
   * （refill 信号，消费方 = renderer useLoadMoreHistory watch 跳变 → 置 isPrepend 一拍 →
   * `<Virtualizer :shift>` 保位）。
   *
   * 为什么需要：reconcileHistory 基线替换分支（truncated=false 的整体合并）可能相对
   * 当前窗口在分区**头部**插入更早历史——virtua 仅在 shift=true 时对该形态做滚动补偿
   * （virtua store ACTION_ITEMS_LENGTH_CHANGE 的 applyJump 仅 shift 路径；shift=false 时
   * scrollTop 不变 + 前方插入 = 视口内容前移跳变）。:shift 由 isPrepend 驱动，而 isPrepend
   * 此前的唯一写方是手动翻页（useLoadMoreHistory.handleLoadMore）——基线替换路径不经过它。
   * 贴底（stickToBottom）场景由 follow 机制承载不受影响；本信号只兜「用户已上滑阅读中段
   * 时基线替换到达」的形态。tick 计数而非 Set：事件性语义（每次替换都是新事件，消费方 watch
   * 数值跳变），Set 的一次性 add 对第二次替换不触发响应。disposeSession / LRU 驱逐同点清理。
   */
  const baselinePrependTicks = ref<Map<string, number>>(new Map())
  /**
   * [u4d-truncated-ui] per-session 历史预算截断窗口状态（crash-resilience §3.3 D4）。
   *
   * // @data-owner #7 —— 权威源 = u4b session.history 响应（truncated/loadedTurns/totalTurnsEstimate，
   * shared protocol SSOT）。唯一写方 = hydrate / reconcileHistory（随响应整体覆盖）+
   * setHistoryWindow（loadMoreHistory 全量通路收敛 truncated 位）；唯一读方 = hasMoreHistory
   * 派生（useChat）与 MessageStream 顶部条（getHistoryWindow）。disposeSession / LRU 驱逐
   * 同点清理（随 hydrated 标记同生共死——驱逐重进后由重 hydrate 重建）。设计叙事见
   * ./truncated-window.ts。
   */
  const { historyWindows, setHistoryWindow, getHistoryWindow, clearHistoryWindow } = createTruncatedWindowController()

  // ── streaming 状态机深模块（B6：3 个原模块级状态机编排函数 + 2 个新提取的瞬态清理 helper 内聚为 factory，本 store 仅委托；
  //    [B2 subagent-stream-chunk §4.3] 增量 chunk 消费状态机同体，拉取执行器经 options 注入）──
  const streamingStateMachine = createStreamingStateMachine({
    messages,
    occupancies,
    retryStates,
    pendingSend,
    clearOccupancy,
    subagentStreamPull: options.subagentStreamPull,
  })

  // ── 派生态 ──

  // [chat-log T-a2] 旧 per-session streaming flag 惰性派生缓存（D-3，SSOT = 消息数组扫
  // status==='streaming'）随回合级在途改源整体退役：消息级 status 不再保持 streaming 到
  // 回合末尾（message_end 应用即 complete，规则 2 退役），消息数组不再是回合级在途的事实源。

  /**
   * [chat-log T-a2] turnInFlight Set 写入（不可变替换，与 pendingSend 同范式）。写点：
   * - 置位：message.message_start 记录（回合首气泡占位，effects/registry 经 ctx）。
   * - 复位：finalizeSession（turn_complete / 旧 message.complete 过渡期兼容收尾统一出口）
   *   / message.epoch 翻转 / 快照整体替换（按快照重算）/ disposeSession + LRU 驱逐清理。
   */
  function setTurnInFlight(sessionId: string, inFlight: boolean): void {
    // 就地 set/delete（响应式 Map 单 key 依赖，见分区声明）；同值 no-op 防无谓触发
    if ((turnInFlight.value.get(sessionId) ?? false) === inFlight) return
    if (inFlight) turnInFlight.value.set(sessionId, true)
    else turnInFlight.value.delete(sessionId)
  }

  /**
   * 指定 session 是否有回合在途（[chat-log T-a2] 改源：回合级在途派生点 SSOT）。
   * 不变式：`isGenerating(sid) ≡ turnInFlight.has(sid)` —— 首个 message_start 记录置位、
   * turn_complete 记录（或旧 message.complete 帧过渡期兼容收尾）复位；工具执行窗口
   * （所有 mid-turn 气泡已 complete、turn_complete 未到）内保持 true。occupancy.turn
   * （dispatching/generating/settling）是交叉校验源，不是主源。
   * bash 消息（role:'system'）不计入（B1 语义随改源自然保留——bashStart 不置位本 Set）。
   */
  function isGenerating(sessionId: string): boolean {
    return turnInFlight.value.get(sessionId) === true
  }

  /** 活跃（派生）：`isActive(sid) ≡ isGenerating(sid) ∨ pendingSend.has(sid)`。现仅作乐观窗并集成分（停止按钮判定已迁 composer-shell effectivePhase——occupancy 投影 ∨ isActive 并集）；另驱动 steer guard / B 策略路由。 */
  function isActive(sessionId: string): boolean {
    return isGenerating(sessionId) || pendingSend.value.has(sessionId)
  }

  /** 取指定 session 的消息数组（空时返回空数组，不写入 Map）。D-1 后读内层 ref 的 .value（接口形状不变，消费方零改动） */
  function getMessages(sessionId: string): Message[] {
    return messages.value.get(sessionId)?.value ?? []
  }

  /** 文件序号水位；旧日志模式不暴露该值，订阅方据此选择 ordinal 通道。 */
  function getFileLogWatermark(sessionId: string): number | undefined {
    const st = foldStates.get(sessionId)
    return st?.fileLogMode === true || st?.pathVersion !== undefined ? st.watermark : undefined
  }

  /** 提示记录只读视图；依赖 messages ref，使快照替换后消费方重算（skill 记录本身不改消息）。 */
  function getNotices(sessionId: string): readonly NoticeRecord[] {
    void messages.value
    return [...(foldStates.get(sessionId)?.notices.values() ?? [])]
  }

  /** W3 H3：session 是否在 LRU 豁免集（streaming/pending/compacting/handoff 不驱逐，AC-9）。
   *  handingOff 并入（对称 compacting）：交接中 session 被 LRU 驱逐会清 messages，导致 UI
   *  显示「正在交接…」但对话内容消失（reviewer M3 对称性缺口）。 */
  const isLruExempt = (sid: string) => isGenerating(sid) || pendingSend.value.has(sid) || isCompacting(sid) || isHandingOff(sid)
  /** W3 H3：LRU recency 更新（AC-1 真 LRU），直接透传 lruTouch */
  const touchLru = lruTouch
  /**
   * 删除该 sid 的 changeSetStatuses 前缀条目（W19 review Fix-2 从 disposeSession 提取）。
   * key 格式 `${sessionId}:${messageId}`，按前缀过滤删除；两个消费点共用一份逻辑防 drift：
   * disposeSession（deleteSession 编排）+ LRU 驱逐（makeLruEvictDeps 注入，驱逐重进后
   * 历史 messageId 与残留 status key 异源，残留条目行为上碰巧 no-op 但 map 泄漏）。
   */
  function deleteChangeSetStatusesFor(sessionId: string): void {
    if (changeSetStatuses.value.size === 0) return
    const prefix = `${sessionId}:`
    let changed = false
    const next = new Map(changeSetStatuses.value)
    for (const key of next.keys()) {
      if (key.startsWith(prefix)) {
        next.delete(key)
        changed = true
      }
    }
    if (changed) changeSetStatuses.value = next
  }
  /** LRU 驱逐依赖（setup 时构造一次复用，闭包经 getter 延迟读取无快照陈旧，详见 ./README.md）。
   *  D-3：deleteStreamingFlag 注入——deleteMessageKey 删 key 时同步清 streaming 派生状态
   *  （[chat-log T-a2] 改源后该回调清 turnInFlight 分区——回合在途标记随分区销毁，残留
   *  即该 session 永久 LRU 豁免 + 永久 generating 呈现）。
   *  W19 review Fix-2：deleteChangeSetStatusesFor 注入——删 messages 分区时同步清该 sid 的
   *  changeSetStatuses 前缀条目（此前仅 disposeSession 清理，LRU 驱逐不清 → map 泄漏）。
   *  W21：同回调内联清 entryStates 分区（reducer 累积态随 messages 分区同生共死——驱逐重进后
   *  由 hydrate 全量重放重建，残留旧累积会造成 W22 对账基线陈旧）。
   *  [steer-bubble D4 豁免声明] 本驱逐回调刻意**不**清 inflightCounts——与「disposeSession
   *  同点全清」的既有清理惯例不一致是有意为之（steer-bubble D4「刻意保留」）：
   *  inflight 确认基线是不可重建状态（仅存在于前端，清了即永久丢失/漂移），
   *  且驱逐重进后标记回执回收仍依赖它；entryStates/anchors/hydrated 是重建型（hydrate 重放可
   *  恢复）才随驱逐清理。断连收尾（clearIndependentTransient）同理豁免 inflight，见该处注释。
   *  后续维护勿按惯例顺手补清。 */
  const lruEvictDeps = makeLruEvictDeps(
    messages,
    hydrated,
    isLruExempt,
    (sid) => setTurnInFlight(sid, false),
    (sid) => {
      deleteChangeSetStatusesFor(sid)
      entryStates.delete(sid)
      // [chat-log T-a1] 折叠状态同点清理（重建型簿记，驱逐重进后由新快照重建）
      foldStates.delete(sid)
      // [chat-log identity-bind] bind 待缺索引同点清理（重建型簿记，同上）
      clearBindRecordState(sid)
      // [u4d] 截断窗口状态同点清理（重建型，驱逐重进后重 hydrate 重建）
      clearHistoryWindow(sid)
      // [session-cold-switch-perf §3.3-3] 基线前置 tick 分区同点清理（重建型事件计数，
      // 驱逐重进后由 reconcileHistory 头部插入判定重新计数；has 门控防无谓新 Map 触发
      // 响应式——同段 messages 清理范式）
      if (baselinePrependTicks.value.has(sid)) {
        const nextTicks = new Map(baselinePrependTicks.value)
        nextTicks.delete(sid)
        baselinePrependTicks.value = nextTicks
      }
    },
    // [B9] agentcall 联动驱逐查询（renderer 装配注入；缺省空数组 = 不联动）
    options.agentCallEvictionsOf,
    // [D5/AU1] 查看态豁免源（drawer control getViewedVids）：evictIfNeeded 入口对
    // viewed 中非虚拟成员（正在查看的 btw 线）刷新 recency → 查看中不落阈值驱逐
    getViewedVids,
  )
  /** W3 H3：LRU 驱逐（阈值触发）/ 显式驱逐（带虚拟 key）/ [M7] 单虚拟 key 删除 */
  function evictIfNeeded(): void { lruEvictIfNeeded(lruEvictDeps) }
  function evictSessionWithVirtual(sessionId: string): void {
    lruEvictSession(sessionId, lruEvictDeps)
    // [B2 subagent-stream-chunk §4.3] subagent chunk 分区状态机随主 session 驱逐清除
    // （按 mainSid 归属匹配，覆盖该 sid 名下全部 subagent 虚拟键——驱逐重进后由接入
    // 拉取 + chunk 重建，可重建型簿记）。
    streamingStateMachine.clearSubagentChunkStateForSession(sessionId)
  }
  function evictVirtualKey(virtualId: string): void {
    lruEvictDeps.deleteMessageKey(virtualId)
    // [B2 subagent-stream-chunk §4.3] record/分区级：虚拟分区删除时该键名下全部 record
    // 分区一并清（§4.3「record 级随虚拟分区删除清除」挂点；agentcall / btw 键非三段式
    // 结构，clearSubagentChunkState 对无分区键幂等 no-op）。
    streamingStateMachine.clearSubagentChunkState(virtualId)
  }

  /** 取指定 session 的自动重试态（无则 undefined） */
  function getRetryState(sessionId: string): RetryState | undefined {
    return retryStates.value.get(sessionId)
  }

  // [u5a 退役] 前身 getQueueState / clearQueueState（queueStates 分区的读侧与写侧）已删除——
  // 分区已无生产写方（见上方 queueStates 退役注记），两方法分别为恒 undefined 读与恒 no-op 写。
  // forceQuit 编排（renderer useSidebarSessionActions）不再调用 clearQueueState：steer 队列快照
  // 展示态本身已不存在，pi 槽位的真实回收由 delivery.drain 承担（u3c）。

  /** 是否已加载历史（用于决定是否调 api.chat.getHistory） */
  function isHydrated(sessionId: string): boolean {
    return hydrated.value.has(sessionId)
  }

  /** 标记某 session 的历史加载失败（landing 显重试出口，AC-2.6） */
  function markHistoryFailed(sessionId: string): void {
    failedHistory.value = new Set(failedHistory.value).add(sessionId)
  }

  /** 清除某 session 的历史加载失败态（重试成功后） */
  function clearHistoryError(sessionId: string): void {
    const next = new Set(failedHistory.value)
    next.delete(sessionId)
    failedHistory.value = next
  }

  /**
   * [session-cold-switch-perf §3.3-3 滚动位置保持] 基线前置替换事件计数读口
   * （renderer useLoadMoreHistory watch 数值跳变 → isPrepend 一拍 → virtua :shift 保位；
   * 无记录 = 0 = 从未发生，跳变判定不受「从未有 tick」与「tick=0」区分干扰）。
   */
  function getBaselinePrependTick(sessionId: string): number {
    return baselinePrependTicks.value.get(sessionId) ?? 0
  }

  // ── 会话日志折叠（[chat-log T-a1] 快照 + 水位 + 记录，唯一投影来源）──

  /**
   * // @data-owner #98 —— per-session 会话日志折叠状态（消费方状态 = {epoch, watermark,
   * appliedSeq, anchorEntryId, records}，docs/chat-log/design.md 契约要点 2/4；T-c 起
   * pendingRecords 待缺缓冲已删，理由见 store-types.ts 该字段注释）。
   * 权威源 = runtime 会话日志（session.history 快照元数据 + 记录帧 seq），本 Map 是消费方
   * 折叠基线：唯一写方 = applySnapshotTo（快照五规则）/ applyRecord（记录门控）；唯一读方 =
   * 两者自身 + 测试逃生舱。非 Vue ref（[ADR-0049 例外]：factory 单例 Map，存纯折叠簿记
   * 非响应式业务状态——投影响应式由 messages 分区承载）。disposeSession / LRU 驱逐同点清理。
   */
  const foldStates = new Map<string, SessionFoldState>()

  /** 取（惰性建）指定 session 的折叠状态分区。 */
  function getFoldState(sessionId: string): SessionFoldState {
    let st = foldStates.get(sessionId)
    if (st === undefined) {
      st = {
        epoch: 0,
        watermark: 0,
        appliedSeq: 0,
        anchorEntryId: null,
        inflight: undefined,
        records: new Map(),
        persistent: new Map(),
        windowStartOrdinal: 0,
        pending: new Map(),
        inflightMessages: new Map(),
        notices: new Map(),
        fileChanges: new Map(),
        aliases: new Map(),
        closedBlocks: new Set(),
        closedTools: new Set(),
        prefixOrdinals: [],
      }
      foldStates.set(sessionId, st)
    }
    return st
  }

  function noticeRecordOf(record: NoticeRecord | SessionLogRecord, fallbackOrdinal: number): NoticeRecord {
    if ('afterOrdinal' in record) return record
    const payload = record.payload as Record<string, unknown>
    return {
      key: record.key,
      kind: typeof payload['kind'] === 'string' ? payload['kind'] : record.kind,
      text: typeof payload['text'] === 'string' ? payload['text'] : undefined,
      variant: typeof payload['variant'] === 'string' ? payload['variant'] : undefined,
      details: payload['details'] as Record<string, unknown> | undefined,
      afterOrdinal: fallbackOrdinal,
    }
  }

  function fileChangeRecordOf(record: FileChangeRecord | SessionLogRecord, fallbackOrdinal: number): FileChangeRecord {
    if ('status' in record) return record
    const payload = record.payload as Record<string, unknown>
    return {
      key: record.key,
      status: (payload['changeSetStatus'] as FileChangeRecord['status'] | undefined) ?? 'accumulating',
      messageId: typeof payload['messageId'] === 'string' ? payload['messageId'] : undefined,
      fileChanges: payload['fileChanges'] as FileChangeRecord['fileChanges'],
      isFullSet: payload['isFullSet'] === true,
      afterOrdinal: fallbackOrdinal,
    }
  }

  function noticePayloadOf(record: NoticeRecord): Record<string, unknown> {
    return {
      key: record.key,
      kind: record.kind,
      ...(record.text !== undefined ? { text: record.text } : {}),
      ...(record.variant !== undefined ? { variant: record.variant } : {}),
      ...(record.details !== undefined ? { details: record.details } : {}),
      afterOrdinal: record.afterOrdinal,
    }
  }

  function fileChangePayloadOf(record: FileChangeRecord): Record<string, unknown> {
    return {
      key: record.key,
      messageId: record.messageId ?? record.key,
      changeSetStatus: record.status,
      isFullSet: record.isFullSet ?? true,
      ...(record.fileChanges !== undefined ? { fileChanges: record.fileChanges } : {}),
    }
  }

  function persistentMessagesOf(st: SessionFoldState): Message[] {
    return [...st.persistent.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, message]) => message)
  }

  function lastAssistantWithToolCallsIndex(messages: readonly Message[]): number {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if ((messages[index]!.toolCalls?.length ?? 0) > 0) return index
    }
    return -1
  }

  function rebuildFileLogProjection(sessionId: string, st: SessionFoldState): void {
    const next = [
      ...persistentMessagesOf(st),
      ...st.pending.values(),
      ...st.inflightMessages.values(),
    ]
    const notices = [...st.notices.entries()]
      .sort((a, b) => a[1].afterOrdinal - b[1].afterOrdinal)
    for (const [, notice] of notices) {
      if (next.some((message) => message.id === notice.key)) continue
      if (notice.kind === 'turn-stopped' && !shouldProjectTurnStopped(sessionId, next)) continue
      const message = noticeMessageFromRecord(notice.kind, notice.key, noticePayloadOf(notice))
      if (message === undefined) continue
      let insertAt = 0
      for (let index = 0; index < next.length; index += 1) {
        const ordinal = next[index]!.ordinal
        if (ordinal !== undefined && ordinal <= notice.afterOrdinal) insertAt = index + 1
      }
      next.splice(insertAt, 0, message)
    }
    commitMessages(messages, sessionId, truncateToolOutputBatch(next.map((message) => ({ ...message }))))
    for (const record of st.fileChanges.values()) {
      dispatchMessageEventTo(sessionId, {
        type: 'message.file_changes',
        payload: { sessionId, ...fileChangePayloadOf(record) },
      })
    }
  }

  /**
   * 消息内容签名（role + content 的稳定串）：待确认/在途副本与持久层的同消息判定键。
   * content 可能是 string 或 Segment[]，同一进程内 JSON.stringify 稳定可比。
   */
  function messageContentSignature(message: Message): string {
    return `${message.role}:${JSON.stringify(message.content ?? '')}`
  }

  function persistentTailMessages(st: SessionFoldState, limit: number): Message[] {
    const all = persistentMessagesOf(st)
    return all.slice(Math.max(0, all.length - limit))
  }

  /**
   * [chat-log filelog F01 配套] 清除与持久层内容重复的**待确认**副本（快照 persistent ×
   * 待确认层互斥）。场景：文件行已确认（确认帧可能无 key 可删——超阈值行 / turn_complete
   * 后 flush 的无 key 确认）而同一条消息仍以 live key 滞留待确认层 → 两份并存。
   * 判定 = 定稿副本与持久层尾部同 role 同内容逐字相同（定稿对定稿，无前缀猜测）。
   * 比较范围限定持久层尾部，防「历史同内容消息」误伤合法的重复消息（其确认到达后自然落持久层）。
   *
   * 在途层不做内容前缀去重：流式正文与任何同 role 消息的前缀重合是合法形态
   * （重复内容的连续两条 assistant——midturn fixture 的 'xxx…' 即此类），前缀匹配会误删
   * 活气泡。known-present 快照的文件行 × 在途层互斥由 runtime 快照装配精确承担
   * （未确认行 × 开启中 tracker 消息的摘要级排除，见 tail-reader-snapshot
   * computePendingExclusions）；unknown 保留本地在途层是 D-24 契约（重启窗口内
   * 本地在飞消息不丢），重叠由该消息的确认到达后收口。
   */
  function pruneTransientDuplicatesOfPersistent(st: SessionFoldState): void {
    const tail = persistentTailMessages(st, PENDING_DEDUPE_TAIL_SIZE)
    if (tail.length === 0) return
    const signatures = new Set(tail.map(messageContentSignature))
    for (const [key, message] of [...st.pending]) {
      if (signatures.has(messageContentSignature(message))) st.pending.delete(key)
    }
  }

  /**
   * [chat-log filelog F04] 快照在途工具尾窗并入持久层宿主：assistant 已 message_end（openMessages
   * 已闭合）而工具仍在运行时，inflight.tools 的 hostKey 只命中持久层消息——此前该段被整体丢弃，
   * 持久层工具停留在 running 且无 outputTail，切回后运行中工具的输出尾窗丢失、后续 update 被吞。
   * 合并 = 该 toolCall 置回 running + 写入 outputTail，并从 closedTools 撤销（种子判定在合并前跑，
   * outputTail 会命中「有 output 即闭合」的保守种子）。
   */
  function mergeInflightToolsIntoPersistent(st: SessionFoldState, inflight: InflightSnapshot): void {
    for (const tool of inflight.tools) {
      if (tool.hostKey === undefined) continue
      for (const [ordinal, message] of st.persistent) {
        if (message.id !== tool.hostKey && message.piEntryId !== tool.hostKey) continue
        const calls = message.toolCalls
        if (calls === undefined) continue
        const index = calls.findIndex((call) => call.id === tool.toolCallId)
        if (index < 0) continue
        const call = calls[index]!
        if (call.output !== undefined && tool.outputTail === '' || call.status === 'error') continue
        const next = [...calls]
        next[index] = {
          ...call,
          status: 'running' as const,
          ...(tool.outputTail !== '' ? { output: tool.outputTail } : {}),
        }
        st.persistent.set(ordinal, { ...message, toolCalls: next })
        st.closedTools.delete(tool.toolCallId)
      }
    }
  }

  function materializeInflightSnapshot(inflight: InflightSnapshot): Map<string, Message> {
    const result = new Map<string, Message>()
    const keys = new Set<string>(inflight.openMessages?.map((message) => message.key) ?? [])
    for (const block of inflight.blocks) keys.add(block.key)
    const toolsByHost = new Map<string, InflightSnapshot['tools']>()
    for (const tool of inflight.tools) {
      if (tool.hostKey === undefined) continue
      const list = toolsByHost.get(tool.hostKey) ?? []
      list.push(tool)
      toolsByHost.set(tool.hostKey, list)
    }
    for (const key of keys) {
      const blocks = inflight.blocks
        .filter((block) => block.key === key)
        .sort((a, b) => a.contentIndex - b.contentIndex)
      const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('')
      const thinking = blocks
        .filter((block) => block.type === 'thinking')
        .map((block) => ({
          id: `th-${key}-${block.contentIndex}`,
          content: block.text,
          collapsed: false,
          startTime: Date.now(),
          contentIndex: block.contentIndex,
          ...(block.text === '' ? {} : { chunks: { chunks: [block.text], len: block.text.length } }),
        }))
      const inflightTools = (toolsByHost.get(key) ?? []).map((tool) => ({
        id: tool.toolCallId,
        toolName: 'tool',
        input: {},
        status: 'running' as const,
        startTime: Date.now(),
        ...(tool.outputTail === '' ? {} : { output: tool.outputTail }),
      }))
      result.set(key, {
        id: key,
        role: 'assistant',
        content: text,
        status: 'streaming',
        timestamp: Date.now(),
        ...(text === '' ? {} : { textChunks: { chunks: [text], len: text.length } }),
        ...(thinking.length > 0 ? { thinking } : {}),
        ...(inflightTools.length > 0 ? { toolCalls: inflightTools } : {}),
      })
    }
    return result
  }

  function applyFileLogPrepend(sessionId: string, st: SessionFoldState, snapshot: HistorySnapshot, window?: HistoryWindow): void {
    const incoming = snapshot.pathVersion
    if (incoming === undefined) {
      console.warn('[chat] file-log prepend missing pathVersion', { sessionId })
      return
    }
    if (st.pathVersion !== undefined && (st.pathVersion.instance !== incoming.instance || st.pathVersion.n !== incoming.n)) {
      console.warn('[chat] stale file-log prepend rejected', { sessionId, pathVersion: incoming })
      return
    }
    const windowStart = st.pathVersion === undefined ? snapshot.windowStartOrdinal ?? 0 : st.windowStartOrdinal
    const additions = new Map<number, Message>()
    for (const message of snapshot.messages) {
      if (message.ordinal === undefined) {
        console.warn('[chat] file-log prepend message missing ordinal', { sessionId, id: message.id })
        continue
      }
      if (message.ordinal >= windowStart || st.persistent.has(message.ordinal)) continue
      additions.set(message.ordinal, { ...message })
    }
    for (const [ordinal, message] of additions) st.persistent.set(ordinal, message)
    st.prefixOrdinals = [...st.persistent.keys()].filter((ordinal) => ordinal < windowStart).sort((a, b) => a - b)
    // filelog F15：prepend 先于首个快照到达时也建立 pathVersion/fileLogMode 基线——不落盘会让
    // 后续 hint 帧回退 legacy 分支、且下一次同 pathVersion 全量快照被误判 pathChanged 丢掉已前插页。
    st.pathVersion = incoming
    st.fileLogMode = true
    st.windowStartOrdinal = windowStart
    rebuildFileLogProjection(sessionId, st)
    if (window) setHistoryWindow(sessionId, window)
    lruTouch(sessionId)
  }

  function applyFileLogSnapshot(sessionId: string, snapshot: HistorySnapshot, window?: HistoryWindow): void {
    const st = getFoldState(sessionId)
    if (snapshot.prepend === true) {
      applyFileLogPrepend(sessionId, st, snapshot, window)
      return
    }
    const incoming = snapshot.pathVersion!
    const watermark = snapshot.watermark ?? 0
    const local = st.pathVersion
    const samePath = local?.instance === incoming.instance && local.n === incoming.n
    if (local !== undefined && samePath && watermark < st.watermark) {
      console.warn(
        `[chat] applySnapshot rejected stale snapshot sid=${sessionId} ` +
          `watermark=${watermark}<local=${st.watermark}`,
      )
      return
    }
    if (local !== undefined && incoming.instance === local.instance && incoming.n < local.n) {
      console.warn(`[chat] applySnapshot rejected older path version sid=${sessionId}`)
      return
    }
    const pathChanged = local === undefined || incoming.instance !== local.instance || incoming.n > local.n
    if (pathChanged) st.prefixOrdinals = []
    if (local !== undefined && incoming.instance !== local.instance) {
      st.aliases.clear()
      st.closedBlocks.clear()
    }
    if (pathChanged) st.closedTools.clear()
    let minOrdinal: number | undefined
    for (const message of snapshot.messages) {
      if (message.ordinal !== undefined && (minOrdinal === undefined || message.ordinal < minOrdinal)) {
        minOrdinal = message.ordinal
      }
    }
    const windowStartOrdinal = snapshot.windowStartOrdinal ?? minOrdinal ?? (pathChanged ? 0 : st.windowStartOrdinal)
    const persistent = new Map<number, Message>()
    if (!pathChanged) {
      for (const [ordinal, message] of st.persistent) {
        if (ordinal < windowStartOrdinal) persistent.set(ordinal, message)
      }
    }
    for (const message of snapshot.messages) {
      if (message.ordinal === undefined) {
        const error = new Error(`[chat] snapshot persistent message missing ordinal sid=${sessionId} id=${message.id}`)
        if (isDevMode()) throw error
        console.warn(error.message)
        continue
      }
      if (persistent.has(message.ordinal)) {
        const error = new Error(`[chat] duplicate snapshot ordinal sid=${sessionId} ordinal=${message.ordinal}`)
        if (isDevMode()) throw error
        console.warn(error.message)
        continue
      }
      persistent.set(message.ordinal, { ...message })
      if (message.piEntryId !== undefined && message.id !== message.piEntryId) {
        st.aliases.set(message.piEntryId, message.id)
      }
    }
    for (const ordinal of persistent.keys()) {
      if (ordinal <= watermark) continue
      const error = new Error(`[chat] snapshot ordinal beyond watermark sid=${sessionId} ordinal=${ordinal}>${watermark}`)
      if (isDevMode()) throw error
      console.warn(error.message)
      persistent.delete(ordinal)
    }
    // closedTools 种子（filelog F04 修正）：只有「有 output」或「error」才足以证明工具已闭合。
    // 文件重放对未执行完的 toolCall 默认给 status:'completed'（无 output）——按旧判定会把
    // 切回时仍在运行的工具误标闭合，后续 tool_call_update 全被丢弃。
    for (const message of persistent.values()) {
      for (const tool of message.toolCalls ?? []) {
        if (tool.output !== undefined || tool.status === 'error') st.closedTools.add(tool.id)
      }
    }
    st.windowStartOrdinal = windowStartOrdinal
    st.prefixOrdinals = pathChanged ? [] : [...persistent.keys()].filter((ordinal) => ordinal < windowStartOrdinal).sort((a, b) => a - b)
    st.persistent = persistent
    st.pending = new Map((snapshot.pending ?? []).map((message) => [message.id, { ...message }]))
    const inflight = snapshot.inflight ?? { state: 'known-empty', openMessages: [], blocks: [], tools: [] }
    const state = inflight.state
      ?? ((inflight.blocks.length > 0 || inflight.tools.length > 0) ? 'known-present' : 'known-empty')
    if (state === 'known-empty') st.inflightMessages.clear()
    else if (state === 'known-present') st.inflightMessages = materializeInflightSnapshot(inflight)
    else {
      // unknown：新 runtime 未见 message_start，本地在途层原样保留，turnInFlight 不复位。
    }
    // 在途工具尾窗并入持久层宿主（须在 closedTools 种子之后：种子按 output 保守闭合，
    // 合并时对运行中 callId 撤销闭合）
    mergeInflightToolsIntoPersistent(st, inflight)
    // 快照 persistent × 临时层互斥防线（filelog F01/F02）：文件领先/重启窗口内同一条消息
    // 可能同时在持久层与待确认/在途层——整体替换后按内容前缀清一份，投影恒单份。
    pruneTransientDuplicatesOfPersistent(st)
    st.inflight = inflight
    st.pathVersion = incoming
    st.fileLogMode = true
    st.watermark = watermark
    st.epoch = 0
    st.appliedSeq = 0
    st.records.clear()
    st.notices = new Map((snapshot.notices ?? []).map((record) => {
      const normalized = noticeRecordOf(record, st.watermark)
      return [normalized.key, normalized]
    }))
    st.fileChanges = new Map((snapshot.fileChanges ?? []).map((record) => {
      const normalized = fileChangeRecordOf(record, st.watermark)
      return [normalized.key, normalized]
    }))
    if (state === 'known-present') setTurnInFlight(sessionId, true)
    else if (state === 'known-empty') {
      // [chat-log filelog F-04] known-empty 只表达「runtime 已观察到 turn 终态（或从未见过
      // 回合开始）」——残留 pending 是待配对副本而非回合在途的事实。旧读法
      // `pending.size > 0` 会把幽灵 pending 翻成 isGenerating=true 且没有任何复位点
      // （确认帧不复位 turnInFlight，唯一复位点是下一个 turn_complete），切回一次即卡死。
      setTurnInFlight(sessionId, false)
    }
    rebuildFileLogProjection(sessionId, st)
    if (window) setHistoryWindow(sessionId, window)
    lruTouch(sessionId)
  }

  function removePendingAndInflight(st: SessionFoldState, key: string | undefined, entryId: string | undefined): void {
    if (key !== undefined) {
      st.pending.delete(key)
      st.inflightMessages.delete(key)
    }
    if (entryId !== undefined) {
      const alias = st.aliases.get(entryId)
      if (alias !== undefined) {
        st.pending.delete(alias)
        st.inflightMessages.delete(alias)
      }
      for (const [pendingKey, message] of st.pending) {
        if (message.piEntryId === entryId) st.pending.delete(pendingKey)
      }
      for (const [inflightKey, message] of st.inflightMessages) {
        if (message.piEntryId === entryId) st.inflightMessages.delete(inflightKey)
      }
    }
  }

  function applyFileLogConfirmation(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    const ordinal = payload['ordinal']
    const entryId = payload['entryId']
    if (typeof ordinal !== 'number' || !Number.isInteger(ordinal) || ordinal < 0 || typeof entryId !== 'string') return
    const key = typeof payload['key'] === 'string' ? payload['key'] : undefined
    const type = typeof payload['type'] === 'string' ? payload['type'] : undefined
    const rawEntry = payload['entry']
    if (isRecord(rawEntry) && isRecord(rawEntry['message']) && rawEntry['message']['role'] === 'toolResult'
      && typeof rawEntry['message']['toolCallId'] === 'string') {
      st.closedTools.add(rawEntry['message']['toolCallId'])
    }
    // 超阈值确认帧省略 entry（filelog F03/R3）：配对/确认先删临时层，随后无正文可落持久层，
    // 正文在下次快照前从投影消失。删层前捕获临时层正文，无 entry 时提升为持久层（保留 key、
    // 补 piEntryId/ordinal），正文不再凭空消失。
    const aliasKeyBefore = st.aliases.get(entryId)
    const promotedBody = (key !== undefined
      ? st.pending.get(key) ?? st.inflightMessages.get(key)
      : undefined)
      ?? (aliasKeyBefore !== undefined ? st.pending.get(aliasKeyBefore) ?? st.inflightMessages.get(aliasKeyBefore) : undefined)
    removePendingAndInflight(st, key, entryId)
    // 键别名登记先于幂等早退（filelog F08）：序号已在持久层的重复确认也要登记 alias，
    // 否则后续快照改用 runtime alias 时同一 runtime 生命周期内消息 id 漂移。
    if (key !== undefined) st.aliases.set(entryId, key)
    if (st.persistent.has(ordinal)) {
      pruneTransientDuplicatesOfPersistent(st)
      rebuildFileLogProjection(sessionId, st)
      return
    }
    if (ordinal < st.windowStartOrdinal) {
      console.warn('[chat] late-lower-ordinal outside-window dropped', {
        sessionId,
        ordinal,
        entryId,
        type,
        windowStartOrdinal: st.windowStartOrdinal,
        watermark: st.watermark,
      })
      pruneTransientDuplicatesOfPersistent(st)
      rebuildFileLogProjection(sessionId, st)
      return
    }
    if (ordinal <= st.watermark) {
      console.debug('[chat] late-lower-ordinal backfill', {
        sessionId,
        ordinal,
        entryId,
        type,
        windowStartOrdinal: st.windowStartOrdinal,
        watermark: st.watermark,
      })
    }
    const entry = payload['entry']
    if (entry !== undefined) {
      const previous = persistentMessagesOf(st)
      const state: ChatViewState = {
        messages: previous,
        orphanToolResults: [],
        deliveredToolResultIds: new Set(previous.flatMap((message) =>
          (message.toolCalls ?? []).filter((tool) => tool.status !== 'running' && tool.output !== undefined).map((tool) => tool.id))),
        lastAssistantWithToolCalls: lastAssistantWithToolCallsIndex(previous),
      }
      const derived = applyEntry(state, entry as PiEntry).messages.map((message) => ({
        ...message,
        ...(message.toolCalls === undefined ? {} : {
          toolCalls: message.toolCalls.map((tool) => st.closedTools.has(tool.id) && tool.status === 'running'
            ? { ...tool, status: 'completed' as const }
            : tool),
        }),
      }))
      const previousByKey = new Map(previous.map((message) => [message.piEntryId ?? message.id, message]))
      const assignedOrdinals = new Set<number>()
      for (const message of derived) {
        const old = previousByKey.get(message.piEntryId ?? message.id)
        if (old !== undefined) {
          st.persistent.set(old.ordinal!, { ...message, ordinal: old.ordinal })
          continue
        }
        if (assignedOrdinals.has(ordinal)) {
          console.warn('[chat] confirmation produced duplicate ordinal', { sessionId, ordinal, entryId, type })
          continue
        }
        st.persistent.set(ordinal, { ...message, id: key ?? message.id, ordinal })
        assignedOrdinals.add(ordinal)
      }
    } else if (promotedBody !== undefined) {
      // 超阈值行正文提升（filelog F03/R3）：确认帧无 entry 时以删层前捕获的临时层正文落持久层
      st.persistent.set(ordinal, {
        ...promotedBody,
        id: key ?? promotedBody.id,
        piEntryId: entryId,
        ordinal,
        status: 'complete',
      })
    }
    st.watermark = Math.max(st.watermark, ordinal)
    pruneTransientDuplicatesOfPersistent(st)
    rebuildFileLogProjection(sessionId, st)
  }

  function messageFromEntry(entry: PiEntry, key: string): Message | undefined {
    const message = applyEntry(createInitialChatViewState(), entry).messages[0]
    return message === undefined ? undefined : { ...message, id: key, status: 'complete' }
  }

  function applyFileLogPendingEnd(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    const entry = payload['entry']
    if (entry === undefined) return
    const key = typeof payload['key'] === 'string'
      ? payload['key']
      : typeof payload['messageId'] === 'string'
        ? payload['messageId']
        : undefined
    if (key === undefined) return
    st.inflightMessages.delete(key)
    const message = messageFromEntry(entry as PiEntry, key)
    if (message === undefined) return
    st.pending.set(key, message)
    // 待确认副本与持久层互斥（filelog F-01 配套）：文件行已先确认（同内容已在持久层）时
    // 不留第二份待确认副本（其确认帧可能无 key 可删）
    pruneTransientDuplicatesOfPersistent(st)
    rebuildFileLogProjection(sessionId, st)
  }

  function applyDeltaToInflight(message: Message, delta: Delta): Message | undefined {
    if (delta.type === 'text') {
      const block = message.textChunks ?? {
        chunks: message.content === '' ? [] : [message.content as string],
        len: typeof message.content === 'string' ? message.content.length : 0,
      }
      if (block.len !== delta.from) return undefined
      const textChunks = { chunks: [...block.chunks, delta.text], len: block.len + delta.text.length }
      return { ...message, content: joinBlockChunks(textChunks), textChunks }
    }
    const thinking = [...(message.thinking ?? [])]
    const index = thinking.findIndex((block) => block.contentIndex === delta.contentIndex)
    if (index < 0) {
      thinking.push({
        id: `th-${message.id}-${delta.contentIndex}`,
        content: delta.text,
        collapsed: false,
        startTime: Date.now(),
        contentIndex: delta.contentIndex,
        chunks: { chunks: [delta.text], len: delta.text.length },
      })
      return { ...message, thinking }
    }
    const block = thinking[index]!
    const chunks = block.chunks ?? { chunks: block.content === '' ? [] : [block.content], len: block.content.length }
    if (chunks.len !== delta.from) return undefined
    const nextChunks = { chunks: [...chunks.chunks, delta.text], len: chunks.len + delta.text.length }
    thinking[index] = { ...block, content: joinBlockChunks(nextChunks), chunks: nextChunks }
    return { ...message, thinking }
  }

  function applyProgressToInflight(message: Message, progress: { contentIndex: number; bytes: number; chars: number }): Message {
    const thinking = [...(message.thinking ?? [])]
    const index = thinking.findIndex((block) => block.contentIndex === progress.contentIndex)
    if (index < 0) {
      thinking.push({
        id: `th-${message.id}-${progress.contentIndex}`,
        content: '',
        collapsed: false,
        startTime: Date.now(),
        contentIndex: progress.contentIndex,
        progress: { bytes: progress.bytes, chars: progress.chars },
      })
      return { ...message, thinking }
    }
    thinking[index] = { ...thinking[index]!, progress: { bytes: progress.bytes, chars: progress.chars } }
    return { ...message, thinking }
  }

  function updateToolCall(
    st: SessionFoldState,
    hostKey: string | undefined,
    callId: string,
    update: (call: ToolCall) => ToolCall,
  ): boolean {
    if (hostKey !== undefined) {
      const inflight = st.inflightMessages.get(hostKey)
      if (inflight !== undefined) {
        const index = inflight.toolCalls?.findIndex((call) => call.id === callId) ?? -1
        if (index >= 0) {
          const toolCalls = [...inflight.toolCalls!]
          toolCalls[index] = update(toolCalls[index]!)
          st.inflightMessages.set(hostKey, { ...inflight, toolCalls })
          return true
        }
      }
    } else {
      for (const [inflightKey, inflight] of st.inflightMessages) {
        const index = inflight.toolCalls?.findIndex((call) => call.id === callId) ?? -1
        if (index < 0) continue
        const toolCalls = [...inflight.toolCalls!]
        toolCalls[index] = update(toolCalls[index]!)
        st.inflightMessages.set(inflightKey, { ...inflight, toolCalls })
        return true
      }
    }
    for (const [ordinal, message] of st.persistent) {
      if (hostKey !== undefined && message.id !== hostKey && message.piEntryId !== hostKey) continue
      const index = message.toolCalls?.findIndex((call) => call.id === callId) ?? -1
      if (index < 0) continue
      const toolCalls = [...message.toolCalls!]
      toolCalls[index] = update(toolCalls[index]!)
      st.persistent.set(ordinal, { ...message, toolCalls })
      return true
    }
    // 待确认层宿主（filelog F07）：无序号 message_end 已把宿主移入 pending 时，工具提示
    // 不能因「只查 inflight/persistent」而全部丢失。
    for (const [pendingKey, message] of st.pending) {
      if (hostKey !== undefined && message.id !== hostKey && message.piEntryId !== hostKey) continue
      const index = message.toolCalls?.findIndex((call) => call.id === callId) ?? -1
      if (index < 0) continue
      const toolCalls = [...message.toolCalls!]
      toolCalls[index] = update(toolCalls[index]!)
      st.pending.set(pendingKey, { ...message, toolCalls })
      return true
    }
    return false
  }

  function applyFileLogHint(sessionId: string, st: SessionFoldState, frame: ServerMessage): void {
    const payload = frame.payload as Record<string, unknown>
    const key = typeof payload['key'] === 'string' ? payload['key'] : undefined
    switch (frame.type) {
      case 'message.message_start': {
        // filelog F-06：message_start 的 pendingSend 清理与 legacy effect 同语义——file-log
        // 模式下该帧只落到本分支，漏清会让 isPendingSend 整回合滞留 true。
        clearPendingSend(sessionId)
        if (key === undefined) return
        if (st.pending.has(key) || [...st.persistent.values()].some((message) => message.id === key)) return
        if (!st.inflightMessages.has(key)) {
          st.inflightMessages.set(key, {
            id: key,
            role: 'assistant',
            content: '',
            status: 'streaming',
            timestamp: Date.now(),
            contentBlocks: [],
          })
        }
        setTurnInFlight(sessionId, true)
        rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.delta_batch': {
        const deltas = Array.isArray(payload['deltas']) ? payload['deltas'] as Delta[] : []
        const progress = Array.isArray(payload['progress']) ? payload['progress'] as Array<{
          key?: unknown
          contentIndex?: unknown
          bytes?: unknown
          chars?: unknown
        }> : []
        for (const item of progress) {
          if (typeof item.key !== 'string' || typeof item.contentIndex !== 'number'
            || typeof item.bytes !== 'number' || typeof item.chars !== 'number') continue
          const message = st.inflightMessages.get(item.key)
          if (message === undefined) continue
          st.inflightMessages.set(item.key, applyProgressToInflight(message, {
            contentIndex: item.contentIndex,
            bytes: item.bytes,
            chars: item.chars,
          }))
        }
        for (const delta of deltas) {
          if (st.closedBlocks.has(`${delta.key}:${delta.contentIndex}`)) continue
          const message = st.inflightMessages.get(delta.key)
          if (message === undefined) continue
          const updated = applyDeltaToInflight(message, delta)
          if (updated !== undefined) st.inflightMessages.set(delta.key, updated)
        }
        rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.text_delta':
      case 'message.thinking_delta': {
        if (key === undefined) return
        const contentIndex = typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0
        if (st.closedBlocks.has(`${key}:${contentIndex}`)) return
        const message = st.inflightMessages.get(key)
        if (message === undefined) return
        const updated = applyDeltaToInflight(message, {
          key,
          contentIndex,
          type: frame.type === 'message.text_delta' ? 'text' : 'thinking',
          from: typeof payload['from'] === 'number' ? payload['from'] : 0,
          text: typeof payload['delta'] === 'string' ? payload['delta'] : '',
        })
        if (updated !== undefined) st.inflightMessages.set(key, updated)
        rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.block_end': {
        if (key === undefined) return
        const message = st.inflightMessages.get(key)
        if (message === undefined) return
        const contentIndex = typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0
        const text = typeof payload['text'] === 'string' ? payload['text'] : ''
        if (payload['type'] === 'thinking') {
          const thinking = (message.thinking ?? []).map((block) => block.contentIndex === contentIndex
            ? { ...block, content: text, chunks: { chunks: [text], len: text.length } }
            : block)
          st.inflightMessages.set(key, { ...message, thinking })
        } else {
          st.inflightMessages.set(key, {
            ...message,
            content: text,
            textChunks: { chunks: [text], len: text.length },
          })
        }
        st.closedBlocks.add(`${key}:${contentIndex}`)
        rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.tool_call_start': {
        const entry = payload['entry'] as PiToolCallEntryForm | undefined
        if (entry === undefined || typeof entry.toolCallId !== 'string') return
        const hostKey = typeof payload['hostKey'] === 'string' ? payload['hostKey'] : entry.messageId
        const callId = entry.toolCallId
        if (st.closedTools.has(callId)) return
        const inflight = hostKey === undefined ? undefined : st.inflightMessages.get(hostKey)
        let hostOrdinal: number | undefined
        const persistent = inflight === undefined && hostKey !== undefined
          ? [...st.persistent.entries()].find(([, message]) => message.id === hostKey || message.piEntryId === hostKey)
          : undefined
        // 待确认层宿主（filelog F07）：宿主已随无序号 message_end 移入 pending 时工具照常挂载
        const pendingHost = inflight === undefined && persistent === undefined && hostKey !== undefined
          ? [...st.pending.entries()].find(([, message]) => message.id === hostKey || message.piEntryId === hostKey)
          : undefined
        if (inflight === undefined && persistent === undefined && pendingHost === undefined) return
        const host = inflight ?? persistent![1] ?? pendingHost![1]
        const existing = host.toolCalls?.find((call) => call.id === callId)
        if (existing !== undefined && (existing.output !== undefined || existing.status === 'error')) return
        const toolCalls = existing === undefined
          ? [...(host.toolCalls ?? []), {
            id: callId,
            toolName: entry.toolName,
            input: entry.arguments,
            status: 'running' as const,
            startTime: Date.now(),
          }]
          : host.toolCalls!.map((call) => call.id === callId
            ? { ...call, toolName: entry.toolName, input: entry.arguments, status: 'running' as const }
            : call)
        if (inflight !== undefined) st.inflightMessages.set(inflight.id, { ...inflight, toolCalls })
        else if (persistent !== undefined) {
          hostOrdinal = persistent![0]
          st.persistent.set(hostOrdinal, { ...persistent![1], toolCalls })
        } else {
          st.pending.set(pendingHost![0], { ...pendingHost![1], toolCalls })
        }
        setTurnInFlight(sessionId, true)
        rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.tool_call_update': {
        const callId = payload['toolCallId']
        if (typeof callId !== 'string' || st.closedTools.has(callId)) return
        const hostKey = typeof payload['hostKey'] === 'string' ? payload['hostKey'] : undefined
        // 运行判据与 closedTools 种子对称（filelog F04）：completed 且无 output 不足以证明
        // 已闭合（文件重放默认给 completed），仍接受运行中更新
        const updated = updateToolCall(st, hostKey, callId, (call) => call.status === 'running'
          || (call.status === 'completed' && call.output === undefined)
          ? {
            ...call,
            ...(typeof payload['detail'] === 'string' ? { detail: payload['detail'] } : {}),
            ...(typeof payload['output'] === 'string' ? { output: payload['output'] } : {}),
            ...(typeof payload['outputRaw'] === 'string' ? { outputRaw: payload['outputRaw'] } : {}),
          }
          : call)
        if (updated) rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.tool_call_end': {
        const entry = payload['entry'] as PiMessageEntry | undefined
        const callId = entry?.message.toolCallId
        if (typeof callId !== 'string' || st.closedTools.has(callId)) return
        const hostKey = typeof payload['hostKey'] === 'string' ? payload['hostKey'] : undefined
        const content = entry?.message.content
        const output = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.filter((part) => isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string').map((part) => (part as { text: string }).text).join('\n')
            : undefined
        const updated = updateToolCall(st, hostKey, callId, (call) => ({
          ...call,
          status: entry?.message.isError === true ? 'error' as const : 'completed' as const,
          ...(output !== undefined ? { output } : {}),
          endTime: Date.now(),
        }))
        if (updated) {
          st.closedTools.add(callId)
          rebuildFileLogProjection(sessionId, st)
        }
        return
      }
      case 'message.turn_complete': {
        // [chat-flow-consistency willRetry 分层] willRetry=true 是 pi 自动重试的 attempt 级
        // 中间失败，回合仍在途——只清本 attempt 的在途气泡归属，回合级标记与在途层保持，
        // 与 legacy finalizeTurnEffect 的 willRetry 早退同判据（filelog F-07）。
        if (payload['willRetry'] === true) {
          rebuildFileLogProjection(sessionId, st)
          return
        }
        st.inflightMessages.clear()
        st.closedBlocks.clear()
        setTurnInFlight(sessionId, false)
        rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.notice': {
        const noticeKey = typeof payload['key'] === 'string' ? payload['key'] : undefined
        const kind = typeof payload['kind'] === 'string' ? payload['kind'] : undefined
        if (noticeKey === undefined || kind === undefined) return
        st.notices.set(noticeKey, {
          key: noticeKey,
          kind,
          text: typeof payload['text'] === 'string' ? payload['text'] : undefined,
          variant: typeof payload['variant'] === 'string' ? payload['variant'] : undefined,
          details: payload['details'] as Record<string, unknown> | undefined,
          afterOrdinal: typeof payload['afterOrdinal'] === 'number' ? payload['afterOrdinal'] : st.watermark,
        })
        rebuildFileLogProjection(sessionId, st)
        return
      }
      case 'message.file_changes':
      case 'message.changeSetInvalidated': {
        const recordKey = typeof payload['key'] === 'string' ? payload['key'] : undefined
        if (recordKey === undefined) return
        st.fileChanges.set(recordKey, {
          key: recordKey,
          status: (payload['changeSetStatus'] as FileChangeRecord['status'] | undefined) ?? 'accumulating',
          messageId: typeof payload['messageId'] === 'string' ? payload['messageId'] : recordKey,
          fileChanges: payload['fileChanges'] as FileChangeRecord['fileChanges'],
          isFullSet: payload['isFullSet'] === true,
        })
        rebuildFileLogProjection(sessionId, st)
        return
      }
      default:
        return
    }
  }

  function applyFileLogRecord(sessionId: string, frame: ServerMessage): void {
    const st = getFoldState(sessionId)
    const payload = frame.payload as Record<string, unknown>
    if (frame.type === 'message.entry_appended') {
      applyFileLogConfirmation(sessionId, st, payload)
      return
    }
    if (frame.type === 'message.message_end') {
      if (typeof payload['ordinal'] === 'number') applyFileLogConfirmation(sessionId, st, payload)
      else applyFileLogPendingEnd(sessionId, st, payload)
      return
    }
    // filelog F-06：非对话投影的提示帧放行到 legacy effects——重试横幅（auto_retry_* 写
    // retryStates）与 bash 执行态（bashStart/bashAborted 写 ephemeral executingBash）都不产
    // 消息项，路由给 effects 注册表不会与文件确认路径的投影重复。其余帧（customStart /
    // modelSwitch / compactionSummary 等 live 专任帧）按设计退役出对话投影，维持 default no-op。
    if (FILE_LOG_EFFECT_PASSTHROUGH_TYPES.has(frame.type)) {
      dispatchMessageEventTo(sessionId, frame)
      return
    }
    applyFileLogHint(sessionId, st, frame)
  }

  /**
   * [chat-log T-a1] applySnapshot：快照应用（锚点拼接，不是合并）——对话流投影的唯一快照
   * 入口（design.md 契约要点 3，五规则）：
   *
   * ① reply.epoch 缺省或为 0 → 整体替换（文件直读快照，不推进 W、不建立水位语义）；
   * ② reply.epoch !== local.epoch → 整体替换并置 epoch（旧 epoch 记录缓冲作废）；
   * ③ reply.watermark < local.watermark → 拒绝（warn 一条，不记正文；投影与状态不变）；
   * ④ reply.anchorEntryId 在本地分区命中 → 锚前缀（文件侧身份严格早于锚的已加载页）保留、
   *    锚后整体替换；未命中 → 整体替换；
   * ⑤ 替换后把本地 seq > W 的保留记录按 seq 升序重放（它们是日志的一部分）。
   *
   * [chat-log T-f F7] notice 记录段（reply.notices）：整体替换后、规则⑤重放前按 seq 升序
   * 应用（复用 effects/notice-record 单源投影，不新增折叠入口 / 不复制投影实现）——notice
   * 不产 entry，fold 出的 messages 不含提示行，无本段则任何快照替换都抹掉它（T2 段 5「崩溃
   * 恢复横幅同进程重连后仍在」断言红的根因）。seq 计入 appliedSeq 基线：随后的 records
   * 回放里 seq ≤ W 的 notice 记录被 no-op 门挡下，不二次投影。
   */
  function applySnapshotTo(sessionId: string, snapshot: HistorySnapshot, window?: HistoryWindow): void {
    if (snapshot.pathVersion !== undefined) {
      applyFileLogSnapshot(sessionId, snapshot, window)
      return
    }
    applyLegacySnapshotTo(sessionId, snapshot, window)
  }

  function applyLegacySnapshotTo(sessionId: string, snapshot: HistorySnapshot, window?: HistoryWindow): void {
    const st = getFoldState(sessionId)
    const cur = messages.value.get(sessionId)?.value ?? []
    // prepend 页（cursor 前缀段，不进 seq 空间）：前插去重，水位语义不动（「加载更早」通路
    // 在 useChat.loadMoreHistory，不经本入口；本分支承接直接带 prepend 的快照调用）
    if (snapshot.prepend === true) {
      prependHistoryMut(messages, sessionId, truncateToolOutputBatch(snapshot.messages.map((m) => ({ ...m }))))
      if (window) setHistoryWindow(sessionId, window)
      lruTouch(sessionId)
      return
    }
    // 规则③ 水位回退拒绝（同纪元且两侧水位已建立才可比；epoch 0 无水位语义不参与）。
    // 拒绝 = 整张快照丢弃（warn 一条，不记正文），投影与状态不变，本地 seq > W 记录不丢。
    const replyEpoch = typeof snapshot.epoch === 'number' && Number.isFinite(snapshot.epoch) && snapshot.epoch > 0 ? Math.floor(snapshot.epoch) : 0
    if (
      replyEpoch !== 0 && st.epoch !== 0 && replyEpoch === st.epoch &&
      typeof snapshot.watermark === 'number' && Number.isFinite(snapshot.watermark) && snapshot.watermark < st.watermark
    ) {
      console.warn(
        `[chat] applySnapshot rejected stale snapshot sid=${sessionId} epoch=${replyEpoch} ` +
          `watermark=${snapshot.watermark}<local=${st.watermark}`,
      )
      return
    }
    // 规则② 纪元翻转：本地保留记录与待缺缓冲全部作废（旧 epoch 帧不跨纪元重放）；
    // 回合在途标记一并复位（翻转后的重算源 = 随后的新纪元快照 inflight，整体替换时重算）
    const epochChanged = replyEpoch !== 0 && replyEpoch !== st.epoch
    if (epochChanged) {
      st.records.clear()
      setTurnInFlight(sessionId, false)
    }
    // 规则④ 锚点拼接：锚命中 → 锚前缀保留（同引用，已加载页不动）、锚后整体替换；未命中 → 整体替换
    const anchor = snapshotAnchor(snapshot)
    const anchorIdx = anchor ? cur.findIndex((m) => fileSideId(m) === anchor) : -1
    const splice = anchorIdx > 0
    const fresh = truncateToolOutputBatch(snapshot.messages.map((m) => ({ ...m })))
    const prefix = splice ? cur.slice(0, anchorIdx) : []
    const next = [...prefix, ...fresh]
    commitMessages(messages, sessionId, next)
    // 状态簿记（规则①：epoch 0 = 文件直读快照，不推进 W、不建立水位语义）
    if (replyEpoch !== 0) {
      st.epoch = replyEpoch
      st.watermark = typeof snapshot.watermark === 'number' && Number.isFinite(snapshot.watermark) ? snapshot.watermark : 0
      st.appliedSeq = epochChanged ? st.watermark : Math.max(st.appliedSeq, st.watermark)
      st.anchorEntryId = anchor ?? null
    }
    st.inflight = snapshot.inflight
    // [chat-log T-a2] 回合在途按快照重算（无定时器；整体替换时重算，设计契约要点 2）：
    // 快照 inflight 非空（在飞块 / 运行中工具尾窗）或本地保留记录（seq > W）中存在
    // 「其后尚无 turn_complete 的 message_start」→ true；否则 false（离线快照 / 已收尾窗口）。
    setTurnInFlight(sessionId, snapshotSaysTurnInFlight(snapshot, st))
    // [chat-log T-i R3] file_changes 记录段应用：整体替换后按 seq 升序过 file_changes effect
    // （单源：经 dispatchMessageEventTo 走 effects 注册表，与 live / records 回放同一投影）——
    // 先于 notices 段：变更集卡挂到 assistant 消息上，提示行是独立 static 项，两者互不依赖，
    // 但记录段统一按 seq 升序应用（file_changes 的 seq 恒 ≤ W，同 notice）。
    if (snapshot.fileChanges !== undefined && snapshot.fileChanges.length > 0) {
      applySnapshotFileChanges(sessionId, st, snapshot.fileChanges)
    }
    // [chat-log T-f F7] notice 记录段应用：整体替换后按 seq 升序过 notice-record 投影
    // （单源：经 dispatchMessageEventTo 走 effects 注册表，与 live / records 回放同一投影）。
    // 先于规则⑤重放——notice 的 seq 恒 ≤ W（权威全量体种类），重放段是 seq > W 的记录，
    // 次序上提示行在前；key 幂等由投影自身承担（锚前缀保留段已含同 key 行 → no-op）。
    if (snapshot.notices !== undefined && snapshot.notices.length > 0) {
      applySnapshotNotices(sessionId, st, snapshot.notices)
    }
    // 规则⑤ 重放本地 seq > W 的保留记录（按 seq 升序；appliedSeq 随重放推进）
    if (replyEpoch !== 0) {
      for (const seq of [...st.records.keys()]) {
        if (seq <= st.watermark) st.records.delete(seq)
      }
      const replay = [...st.records.entries()].sort((a, b) => a[0] - b[0])
      for (const [seq, rec] of replay) {
        dispatchMessageEventTo(sessionId, rec)
        st.appliedSeq = Math.max(st.appliedSeq, seq)
      }
    }
    if (window) setHistoryWindow(sessionId, window)
    lruTouch(sessionId)
  }

  /** applySnapshot 公共入口（重同步快照直送；窗口状态随响应编排时经 reconcileHistory / hydrate）。 */
  function applySnapshot(sessionId: string, snapshot: HistorySnapshot): void {
    applySnapshotTo(sessionId, snapshot)
  }

  /**
   * [chat-log perf-batch P4] 应用 `body.subscribe` 的 reply（按需拉取的块正文，from:0 全量体）。
   *
   * 落点与 delta_batch 的 thinking 推入同一套簿记（分块链表 + 单点 join），使随后到达的
   * 增量能按 `from` 偏移无缝续写。定位：key（live key）锚定优先，缺省回退末位 assistant
   * （与 block-close 的永久防御同口径）。
   *
   * 为什么不经 effects 注册表：本帧是 RPC **reply**（按 msg.id 路由），不是 push 帧——没有
   * seq、不经 route-inbound。store 方法是它在投影侧的唯一入口。
   */
  function applyBodySnapshot(sessionId: string, key: string, contentIndex: number, text: string): void {
    const prev = messages.value.get(sessionId)?.value ?? []
    const idx = key === '' ? -1 : prev.findIndex((m) => m.id === key && m.role === 'assistant')
    const at = idx >= 0 ? idx : findLastAssistantIndex(prev)
    if (at < 0) return
    const updated = applyThinkingBodySnapshot(prev[at]!, contentIndex, text)
    if (updated === prev[at]) return
    const next = [...prev]
    next[at] = updated
    commitMessages(messages, sessionId, next)
  }

  /**
   * [chat-log T-f F7] 快照 notice 记录段应用（applySnapshot 整体替换后调用）。
   *
   * 按 seq 升序逐条经 dispatchMessageEventTo 过 effects 注册表——notice 记录的投影单点
   * （effects/notice-record.ts）与 live / records 回放同一实现，不在本处复制第二套。帧重建
   * 用 shared noticeRecordFrame（生产侧 buildNoticeFrame 与 runtime recordToFrame 的同一
   * 映射单点）。
   *
   * seq 计入 appliedSeq 基线（任务书 F7 契约）：notice 是权威全量体种类、seq 恒 ≤ W，而
   * 快照簿记已把 appliedSeq 推到 ≥ W——此处取 max 是显式契约（含 epoch 0 文件直读快照
   * 携带 notices 的兼容形态：簿记不推进 W 时由本行兜底），随后的 records 回放与 live
   * 记录都被 no-op 门挡下，不二次投影。
   */
  /**
   * [chat-log T-i R3] 快照 file_changes 记录段应用（applySnapshot 整体替换后、notices 段之前
   * 调用）：按 seq 升序逐条经 dispatchMessageEventTo 过 effects 注册表——file_changes 记录的
   * 投影单点（effects/registry 的 message.file_changes handler）与 live / records 回放同一实现。
   * 帧重建用 shared fileChangeRecordFrame（runtime recordToFrame 通用映射的同形态单点）。
   * seq 计入 appliedSeq 基线：同 notices 契约（file_changes 是权威全量体种类、seq 恒 ≤ W），
   * 随后的 records 回放里 seq ≤ W 的同类记录被 no-op 门挡下，不二次投影；effect 侧另有
   * messageId/hostKey 幂等 upsert 双保险。
   */
  function applySnapshotFileChanges(sessionId: string, st: SessionFoldState, records: readonly (SessionLogRecord | FileChangeRecord)[]): void {
    const ordered = [...records].sort((a, b) =>
      ('seq' in a ? a.seq : a.afterOrdinal ?? 0) - ('seq' in b ? b.seq : b.afterOrdinal ?? 0))
    for (const record of ordered) {
      if ('seq' in record) {
        dispatchMessageEventTo(sessionId, fileChangeRecordFrame(record))
        st.appliedSeq = Math.max(st.appliedSeq, record.seq)
      } else {
        dispatchMessageEventTo(sessionId, { type: 'message.file_changes', payload: { sessionId, ...fileChangePayloadOf(record) } })
      }
    }
  }

  function applySnapshotNotices(sessionId: string, st: SessionFoldState, notices: readonly (SessionLogRecord | NoticeRecord)[]): void {
    const ordered = [...notices].sort((a, b) =>
      ('seq' in a ? a.seq : a.afterOrdinal) - ('seq' in b ? b.seq : b.afterOrdinal))
    for (const record of ordered) {
      if ('seq' in record) {
        dispatchMessageEventTo(sessionId, noticeRecordFrame(record))
        st.appliedSeq = Math.max(st.appliedSeq, record.seq)
      } else {
        dispatchMessageEventTo(sessionId, { type: 'message.notice', payload: { sessionId, ...noticePayloadOf(record) } })
      }
    }
  }

  /**
   * [chat-log T-a2] 快照侧回合在途重算（纯读取）：inflight 非空（blocks/tools 任一非空）
   * 或本地保留记录（seq > W）中存在其后尚无 turn_complete 的 message_start → true。
   * epoch 0 快照（文件直读）无 inflight、保留记录不参与（水位语义未建立）→ false。
   */
  function snapshotSaysTurnInFlight(snapshot: HistorySnapshot, st: SessionFoldState): boolean {
    const inflight = snapshot.inflight
    if (inflight && ((inflight.blocks?.length ?? 0) > 0 || (inflight.tools?.length ?? 0) > 0)) return true
    if (st.epoch === 0) return false
    let open = false
    for (const seq of [...st.records.keys()].sort((a, b) => a - b)) {
      if (seq <= st.watermark) continue
      const type = st.records.get(seq)?.type
      if (type === 'message.message_start') open = true
      else if (type === 'message.turn_complete') open = false
    }
    return open
  }

  /**
   * [chat-log T-a1] applyRecord：记录应用（顺序门控，design.md 契约要点 4）：
   * - 无 seq 帧（旧 runtime / 非 record 形态）→ 兼容路径，直接按现有 effects 应用，不建水位；
   * - 旧 epoch 帧（payload.epoch ≠ 本地 epoch）→ 一律忽略；
   * - message.epoch → 翻转（丢弃记录缓冲与待缺缓冲；投影以随后的快照整体替换）；
   * - 顺序门控豁免类（tool 记录 / file_changes / bind）→ 按 key 幂等 upsert，不缓冲、不推进
   *   appliedSeq；seq > W 时保留进 records（快照替换后按序重放）；
   * - seq ≤ W 或 seq ≤ appliedSeq → no-op；
   * - seq > appliedSeq + 1 → 进 per-session 待缺缓冲（Map<seq, frame>，无定时器；缺段补齐
   *   即依序应用；下一张快照替换时释放）；
   * - 否则依序应用并推进 appliedSeq，随后排空缓冲中已连续的段。
   *
   * 记录应用复用现有 apply-entry reducer（message_end 的 entry 载荷）与现有 effects（单一
   * 派生实现，不复制第二套）。
   */
  function applyRecord(sessionId: string, frame: ServerMessage): void {
    const existing = foldStates.get(sessionId)
    if (existing?.fileLogMode === true || existing?.pathVersion !== undefined || frame.type === 'message.entry_appended'
      || (frame.type === 'message.message_end' && typeof (frame.payload as { ordinal?: unknown }).ordinal === 'number')) {
      const st = existing ?? getFoldState(sessionId)
      st.fileLogMode = true
      applyFileLogRecord(sessionId, frame)
      return
    }
    applyLegacyRecord(sessionId, frame)
  }

  function applyLegacyRecord(sessionId: string, frame: ServerMessage): void {
    const payload = frame.payload as Record<string, unknown>
    const seq = typeof frame.seq === 'number'
      ? frame.seq
      : typeof payload['seq'] === 'number'
        ? payload['seq']
        : undefined
    if (typeof seq !== 'number' || !Number.isFinite(seq)) {
      dispatchMessageEventTo(sessionId, frame)
      return
    }
    const st = getFoldState(sessionId)
    const frameEpoch = typeof payload['epoch'] === 'number' ? payload['epoch'] : undefined
    // message.epoch 翻转：丢弃本地记录缓冲与待缺缓冲（随后的快照按规则②整体替换）。
    // 本判定先于旧 epoch 忽略——epoch 帧自身就是纪元权威（携带新 epoch，不属「旧 epoch 帧」）。
    if (frame.type === 'message.epoch') {
      st.epoch = frameEpoch ?? st.epoch + 1
      st.records.clear()
      // [chat-log T-a2] 回合在途复位（重算源 = 随后的新纪元快照 inflight，整体替换时重算）
      setTurnInFlight(sessionId, false)
      // [chat-log identity-bind] 待缺 bind 索引同点作废（旧纪元帧不跨纪元重放；新纪元的
      // bind 由重种子后的 live 帧重新到达）
      clearBindRecordState(sessionId)
      return
    }
    // 旧 epoch 帧一律忽略（纪元已翻转）
    if (frameEpoch !== undefined && st.epoch !== 0 && frameEpoch !== st.epoch) return
    // 顺序门控豁免类：恒即时应用（按 key 幂等 upsert，不缓冲）；恰好落在连续位
    // （seq = appliedSeq+1）时同占序位推进 appliedSeq 并排空缓冲——豁免记录已应用即连续
    // 前缀的一部分，不推进会卡住后续非豁免记录；缺口到达（发布序晚于其后 pi 事件，
    // C#10）不推进——非豁免记录的连续性不被跳空破坏。
    if (SEQ_GATE_EXEMPT_TYPES.has(frame.type)) {
      dispatchMessageEventTo(sessionId, frame)
      if (seq > st.watermark) st.records.set(seq, frame)
      // 恰好落在下一序位时同占序位推进基线（豁免记录已应用即连续前缀的一部分，不推进会
      // 让后续非豁免记录的基线判断滞后）；跳空不推进——C#10：其 seq 是 hook / diff 链
      // await 之后的发布序，可晚于其后 pi 事件的记录，推进会把后者误判为「已应用」。
      if (seq === st.appliedSeq + 1) st.appliedSeq = seq
      return
    }
    // [chat-log T-c] 本地水位语义未建立（epoch 0 = 文件直读快照）时的基线建立：
    // 切入链步 9′ 与 switchSession 并行发出，冷会话的 history 常先于日志种子完成而落
    // 文件直读分支（epoch 0 = 按普通 hydrate 处理、不推进 W）；若不建基线，本条及其后
    // 全部记录都会因 appliedSeq=0 被判「缺段」永久滞留待缺缓冲——真机形态 = 豁免类 tool
    // 记录照常上屏、用户消息与 assistant 正文不动（「工具在动、正文不动」的撕裂）。
    // 首条非豁免的带 epoch 记录即新纪元的连续序起点：采用其 epoch、基线设到它前一位。
    // 置于豁免分支之后：豁免记录（tool 发布序）可能先于基线到达且 seq 更大，若由它建
    // 基线会把其后到达的低 seq 记录误判为「已应用」而丢弃。
    if (st.epoch === 0 && frameEpoch !== undefined && frameEpoch > 0) {
      st.epoch = frameEpoch
      st.appliedSeq = seq - 1
    }
    // no-op 门：快照已承载（seq ≤ W）或已按序应用（seq ≤ appliedSeq）
    if (seq <= st.watermark || seq <= st.appliedSeq) return
    // [chat-log T-c] 记录 seq 与 bus 全序计数器同一空间（api.md「出站约束」节：state /
    // stream 类帧同样占号，只是 record 类才入日志），故日志记录的 seq 之间天然存在号段
    // 断档——断档号属于别的 topic、永远不会被 seq-gap 回拉补齐。以「seq > appliedSeq+1
    // 即缺段」作缓冲判据会把断档后的全部记录永久滞留待缺缓冲（真机形态：用户消息与
    // assistant 正文不上屏，而豁免类 tool 记录照常上屏——「工具在动、正文不动」）。
    // WS 有序投递 + runtime 单线程发布保证记录按 seq 升序到达，去重由上一行门承担；
    // 真正丢帧的恢复走 seq-gap 回拉（回拉段 seq 同样 > appliedSeq，到达即应用）。
    applyRecordAt(sessionId, st, seq, frame)
  }

  /** 应用一条已过门的记录：派发 + 保留 + 推进 appliedSeq。 */
  function applyRecordAt(sessionId: string, st: SessionFoldState, seq: number, frame: ServerMessage): void {
    dispatchMessageEventTo(sessionId, frame)
    st.records.set(seq, frame)
    st.appliedSeq = seq
  }

  /** message.* 帧单一出口：经 dispatchMessageEvent 查 effects/registry 执行全部副作用。 */
  function dispatchMessageEventTo(sessionId: string, msg: ServerMessage): void {
    dispatchMessageEvent(
      {
        messages,
        retryStates,
        applyFileChanges,
        markChangeSetsSuperseded,
        finalizeSession,
        clearPendingSend,
        sealStreamingAssistants,
        appendUser,
        applyEntryFrame,
        getLastModel,
        getInflight,
        decrementInflight,
        clearInflight,
        // [chat-log T-a2] 回合级在途置位（message_start）——复位统一走 finalizeSession
        setTurnInFlight,
      },
      sessionId,
      msg,
    )
  }

  /**
   * 注入历史（首入 session）——applySnapshot 薄壳（[chat-log T-a1]：合并启发式退役，首入 =
   * 快照五规则，分区为空时与旧整量替换行为逐字等价）。一次性守卫保留（重复 hydrate no-op）。
   *
   * [u4d] window（u4b session.history 窗口契约，可选）随注入写入截断窗口状态；meta（chat-log
   * 快照元数据，可选）透传 applySnapshotTo——旧 runtime reply 缺省 = epoch 0 文件直读快照
   * 语义（整体替换、不推进 W）。
   */
  function hydrate(sessionId: string, history: Message[], window?: HistoryWindow, meta?: SnapshotMeta): void {
    if (hydrated.value.has(sessionId)) return
    applySnapshotTo(sessionId, { messages: history, ...meta }, window)
    if (window) setHistoryWindow(sessionId, window)
    hydrated.value = new Set(hydrated.value).add(sessionId)
    lruTouch(sessionId) // W3: LRU recency
  }

  /**
   * [session-cold-switch-perf §3.3-3 滚动位置保持] 基线在分区头部插入更早历史（快照替换的
   * 头部前置形态：当前窗口首条被更早首条替换）→ tick +1 通知 renderer 喂 virtua :shift 保位。
   * 判定 = 分区非空 + 变长 + 首条文件侧身份变化：锚点拼接路径头部原样保留天然不触发；
   * 首次填充（分区空）与等长刷新（重连对账）不触发。
   */
  function bumpBaselinePrependTickIfNeeded(sessionId: string, cur: Message[], next: Message[]): void {
    if (
      cur.length > 0 &&
      next.length > cur.length &&
      fileSideId(next[0]!) !== fileSideId(cur[0]!)
    ) {
      baselinePrependTicks.value = new Map(baselinePrependTicks.value).set(
        sessionId,
        (baselinePrependTicks.value.get(sessionId) ?? 0) + 1,
      )
    }
  }

  /**
   * 切入 reconcile / 重连对账 / 撤回后刷新——applySnapshot 薄壳（[chat-log T-a1]：合并启发式
   * 整体退役，历史刷新入口只剩「按水位替换」一条路径，锚点拼接语义见 applySnapshotTo 规则④）。
   *
   * - 未 hydrate → 等价 hydrate（快照注入 + 标记 + [u4d] 窗口状态）
   * - 已 hydrate → 快照五规则（锚点拼接 / 整体替换 / 水位回退拒绝）+ 头部前置 tick 判定
   *
   * [u4d] window（可选）随刷新覆盖窗口状态；meta（chat-log 快照元数据，可选）透传。
   */
  function reconcileHistory(sessionId: string, history: Message[], window?: HistoryWindow, meta?: SnapshotMeta): void {
    if (!hydrated.value.has(sessionId)) {
      hydrate(sessionId, history, window, meta)
      return
    }
    const cur = messages.value.get(sessionId)?.value ?? []
    applySnapshotTo(sessionId, { messages: history, ...meta }, window)
    if (window) setHistoryWindow(sessionId, window)
    lruTouch(sessionId) // W3: LRU recency（切入刷新视同活跃访问）
    bumpBaselinePrependTickIfNeeded(sessionId, cur, messages.value.get(sessionId)?.value ?? [])
  }

  /** 直接覆盖某 session 的消息（subagent 虚拟 session 用，不受 hydrated 检查；回流路径截断 AC-10/D9）。 */
  function setMessages(sessionId: string, history: Message[]): void {
    const cloned = truncateToolOutputBatch(history.map((m) => ({ ...m })))
    commitMessages(messages, sessionId, cloned)
  }

  /** W4 H4：全量历史去重合并到头部（加载更多）。文件即日志模式只接受带 ordinal 的前缀页。 */
  function prependHistory(sessionId: string, fullHistory: Message[], meta?: SnapshotMeta): void {
    const st = foldStates.get(sessionId)
    if (st?.fileLogMode === true || st?.pathVersion !== undefined || meta?.pathVersion !== undefined) {
      if (meta?.pathVersion === undefined) {
        console.warn('[chat] file-log prepend missing pathVersion', { sessionId })
        return
      }
      applyFileLogPrepend(sessionId, st ?? getFoldState(sessionId), { messages: fullHistory, ...meta, prepend: true })
      return
    }
    prependHistoryMut(messages, sessionId, truncateToolOutputBatch(fullHistory.map((m) => ({ ...m }))))
  }

  /**
   * 追加 user 消息（Segment[]，ADR-0043）。返回 id：useChat 用作 clientUuid 建立重开回填映射
   * （prompt 标记 `<!--taiji:msg:u-<uuid>-->` + segments sidecar 主键——extension TAG 正则锚定
   * `u-[0-9a-fA-F-]{36}` 形态，@zhushanwen/pi-host-internals msg-id-mapper 模块）。
   *
   * [W2 fix-chat-flow-order D6 → 后修 overlay-only] 消息形态从 user message entry 派生（形态
   * 对照 apply-entry user 分支——segments 原样放 message.content，applyEntry 空态派生），但
   * **不喂 reducer**：reducer 的 user entry 唯一来源 = 真实 message_end(user) 帧（见实现内
   * 注释——乐观 entry 也喂会双计，W22 等价性测试捕获）。调用方两处（统一提交的乐观气泡 +
   * 送达回执的 ② 纯文本降级入流），返回值保持 `u-<uuid>` 形态（clientUuid 映射链不断）。
   *
   * overlay content 覆写回原 segments：entry 反解 content 是纯文本窄化
   *（skill/file/mention/image badge 不可从 entry 重放推导——重开侧由 segments sidecar +
   * clientUuidMap 回填，textToSegments 已知限制），live 渲染层必须保留原始 segments；
   * 引用原样透传（morph 暂存段经送达回执取出的原引用直接进消息流）。
   * piEntryId 同点剥除（见实现内注释：客户端 entry id 非真实 pi entry id，防 fork 误定位）。
   *
   * [消息撤回 U8] 可选 id：送达回执入流重建时传提交 clientUuid 保留原 id（气泡 id 与内核
   * 条目 id / morph 前乐观气泡 id 对齐——live 窗口撤回定位的锚，见 effect-types
   * appendUser 注释）；缺省自生成（乐观插入现行为）。id 任意形态照用（外来条目可能为
   * 内核裸 uuid），无 u- 前缀校验——保留原 id 语义优先于形态约束。
   */
  function appendUser(sessionId: string, segments: Segment[], id?: string): string {
    const entry: PiMessageEntry = {
      type: 'message',
      id: id ?? `u-${randomUuid()}`,
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: segments, timestamp: Date.now() },
    }
    // [W2 后修] overlay-only：不喂 reducer（applyEntryFrame）。reducer 的 user entry 唯一来源 =
    // 真实 message_end(user) 帧（权威、无客户端 id → 位置派生，与重放天然同构——live≡reload
    // 对 user 类型经权威帧成立）。乐观 entry 若也喂 reducer，同一条 user 消息双计（W22 等
    // 价性测试捕获；steer 场景 pi 展开文本与乐观 segments 内容失配，内容/替换式去重均不可靠）。
    // ref 消息形态仍从 entry 派生（与 replay 产物同构的构造保证），id = entry.id 派生的
    // u-<uuid>（clientUuid 契约不变）。
    // piEntryId 剥除：reducer 会把 entry.id 回填为 piEntryId，但乐观 entry 的 id 是客户端
    // 生成（u-<uuid>）非真实 pi entry id——带着假值会改变 fork 截断行为（useForkActions
    // 按 piEntryId 精确定位，原直插路径无此字段走 timestamp+role JSONL 匹配兜底）。
    const derived = applyEntry(createInitialChatViewState(), entry)
    const { piEntryId: _clientEntryId, ...derivedMsg } = derived.messages[derived.messages.length - 1]!
    const foldState = foldStates.get(sessionId)
    if (foldState?.pathVersion !== undefined) {
      foldState.pending.set(derivedMsg.id, { ...derivedMsg, content: segments })
      rebuildFileLogProjection(sessionId, foldState)
      return derivedMsg.id
    }
    const prev = messages.value.get(sessionId)?.value ?? []
    commitMessages(messages, sessionId, [...prev, { ...derivedMsg, content: segments }])
    return derivedMsg.id
  }

  // ── inflight 记账/回收（[steer-bubble u0/D2] 契约层：state 见上，调用方接线归 u1/u2）──

  /** 读 per-session inflight 计数。无记录 = 0（归零即删条目，正常路径 Map 多数时间无该 sid）。 */
  function getInflight(sessionId: string): number {
    return inflightCounts.value.get(sessionId) ?? 0
  }

  /**
   * inflight += n（默认 1）。统一提交乐观记账 +1（useChat submitNewMessage 调用点）。
   * n ≤ 0 no-op。
   */
  function incrementInflight(sessionId: string, n = 1): void {
    if (n <= 0) return
    inflightCounts.value = new Map(inflightCounts.value).set(sessionId, getInflight(sessionId) + n)
  }

  /**
   * inflight -= n（默认 1）。message_end(user) 确认 −1（u1）/ send 失败回滚 −1（u2）。
   * 钳制到 0（不变式 ≥ 0）：负值在「inflight > 0」判定上行为与 0 等同，钳制保证值域
   * 始终符合语义声明。归零即删条目（Map 不积累零值）。
   */
  function decrementInflight(sessionId: string, n = 1): void {
    if (n <= 0) return
    const next = Math.max(0, getInflight(sessionId) - n)
    if (next === 0) clearInflight(sessionId)
    else inflightCounts.value = new Map(inflightCounts.value).set(sessionId, next)
  }

  /**
   * inflight 清零（abort / disposeSession 挂点，D4：abort 后已显示未确认条目不会再有
   * message_end → 确认基线作废；disposeSession 分区整体销毁）。幂等。
   */
  function clearInflight(sessionId: string): void {
    if (!inflightCounts.value.has(sessionId)) return
    const next = new Map(inflightCounts.value)
    next.delete(sessionId)
    inflightCounts.value = next
  }

  // ── 提交序号（[chat-flow-consistency F1]，语义见 submitSeqs 声明处）──

  /** 提交序号 +1（submitNewMessage 受理确认后调用，全部用户提交路径的单点）。 */
  function bumpSubmitSeq(sessionId: string): void {
    submitSeqs.value = new Map(submitSeqs.value).set(sessionId, getSubmitSeq(sessionId) + 1)
  }

  /** 读 per-session 提交序号（watch 源；无记录 = 0）。 */
  function getSubmitSeq(sessionId: string): number {
    return submitSeqs.value.get(sessionId) ?? 0
  }

  /**
   * [W21] 重构 entry 喂 per-session reducer state（buffer.feed）——实时 feed 与文件重放
   * （hydrate 链的 replayEntries）喂同一个 reducer。
   *
   * 本语义：纯累积（权威镜像），不直接映射出 messages ref——实时渲染走 overlay 路径
   * （message_start/delta/complete + tool_call_start/end 的 effect，streaming 态语义
   * reducer 无法表达：running toolCall / delta 累积；例外——user 消息 [W2] 已 entry 化，
   * appendUser 构造 user entry 经本方法喂入 + overlay 映射，乐观 user 插入自此落入
   * reducer 可表达域）。ref 与 reducer state 的收敛（对账派生视图）归 W22 broadcast≡get_state
   * 全量化。同 entry 序列必得同 state——「live ≡ reload」在构造上成立（buffer 与
   * applyEntry 共享派生段 + dispatch 骨架，产物 deep-equal 见 apply-entry.ts 文件头）。
   */
  function applyEntryFrame(sessionId: string, entry: PiEntry): void {
    let buf = entryStates.get(sessionId)
    if (buf === undefined) {
      buf = createChatViewStateBuffer()
      entryStates.set(sessionId, buf)
    }
    buf.feed(entry)
  }

  /**
   * 读 per-session reducer state 的模型基线（最近一条生效 model_change；无记录 = undefined）。
   * 消费点 = message.modelSwitch 的 effect：切换行的派生依赖前置 state（上一生效模型），
   * handler 经本方法取到与权威 state 相同的基线，再派生本条消息进 overlay。
   * 返回的基线对象按替换更新（reducer setLastModel），读方不就地改写。
   */
  function getLastModel(sessionId: string): { provider: string; modelId: string } | undefined {
    return entryStates.get(sessionId)?.state.lastModel
  }

  /**
   * [E-4] subagent entry 帧消费（subagent-realtime-channel §6.1/§6.2）：虚拟分区喂
   * applyEntry + 基线派生视图 + toolCall overlay。
   *
   * 输入 = session.subagentEntriesAppended 帧的 entries（PiEntry 与 PiToolCallEntryForm
   * 混合，形态与主对话流 message.message_end / tool_call_* 帧的 entry 同构）。三步：
   * 1. PiEntry 逐条喂 reducer（applyEntryFrame，toolResult 的 deliveredToolResultIds
   *    幂等去重继承；与 reload 路径（getSubagentHistory）喂同一 reducer——live ≡ reload
   *    构造性成立的 SubagentTee 侧锚点，等价性断言见 runtime __tests__/equivalence/subagent-live-reload.test.ts）。
   * 2. 基线派生视图：reducer state.messages 整体替换分区 ref（copy + truncate，对齐 setMessages
   *    形态）。定稿是权威：stream_delta 打字机中间态（applySubagentStreamDelta 建的 sa-*
   *    streaming 实体）被定稿取代（§6.2 覆盖语义）。已知限制：基线只含本连接存续期间的
   *    live entry——丢帧后经 fetchAndInject 快照补齐的头部会被下一次派生视图替换掉，靠重开
   *    drawer 重新快照自愈（与 W22 对账收敛前的主对话流 ref/reducer 分离同等程度的临时态）。
   * 3. toolCall overlay：running toolCall 挂末位 assistant（attachRunningToolCall，帧内
   *    toolResult 先处理时幂等跳过）。
   *
   * store 不互 import 铁律：本方法经 routeInbound InboundEffects 回调链消费
   * （renderer useMessageEffects 注入），subagent 虚拟分区 id 由调用方经 shared 工厂构造。
   */
  /**
   * [E-4] subagent 基线派生视图的产物缓存（truncateToolOutputBatchCached 的短路表：
   * 输入消息引用 → 上次派生视图产物）。
   *
   * per-factory 簿记（对齐 entryStates 判据，[ADR-0049 例外]）：派生视图是纯变换，同引用必得
   * 同结果（ADR-0039 引用恒等 ⇒ 内容恒等），随 factory 实例隔离只为测试隔离。弱引用：
   * 消息对象随分区销毁 / LRU 驱逐 GC 后条目自动回收，disposeSession / 驱逐**无需清理挂点**
   * （重进分区 reducer 重建新对象，不命中即照常截断判定，无陈旧复用风险）。
   */
  const subagentProjectedCache = new WeakMap<Message, Message>()

  function applySubagentEntries(virtualId: string, entries: Array<PiEntry | PiToolCallEntryForm>): void {
    // PiEntry 先喂 reducer（fold 顺序敏感：assistant 定稿 → toolResult 的窗口配对回填依赖顺序）
    for (const entry of entries) {
      if (entry.type !== 'toolCall') applyEntryFrame(virtualId, entry)
    }
    // 基线派生视图（无 PiEntry 的纯 toolCall 帧不触发派生视图——分区保持，overlay 直接操作 ref）。
    // 已生成过派生视图的消息引用直接复用上次产物（reducer 不截断、历史 toolCall 原文 MB 级时
    // 每帧全量重编码是派生视图热开销），输出形态与 truncateToolOutputBatch(map 浅拷贝) 逐值一致。
    // buffer.state 活容器在此同步消费（紧随上方 feed，不跨帧持有数组引用）；
    // truncateToolOutputBatchCached 恒返回新数组，活数组不出本表达式
    const buf = entryStates.get(virtualId)
    if (buf) {
      commitMessages(messages, virtualId, truncateToolOutputBatchCached(buf.state.messages, subagentProjectedCache))
    }
    // toolCall overlay 后置：基于派生视图后分区操作，保证挂载目标是基线末位 assistant
    for (const form of entries) {
      if (form.type !== 'toolCall') continue
      const prev = messages.value.get(virtualId)?.value ?? []
      commitMessages(messages, virtualId, attachRunningToolCall(prev, form))
    }
  }

  /**
   * message.* 事件单一入口（F2 消除 double-dispatch）：经 dispatchMessageEvent 查 effects/registry.ts 执行全部副作用。非 message.* / 未注册 type no-op。重构等价性见 ./README.md。
   */
  function applyMessageEvent(sessionId: string, msg: ServerMessage): void {
    if (msg.type === 'session.snapshot') {
      applySnapshot(sessionId, msg.payload as unknown as HistorySnapshot)
      return
    }
    // [chat-log T-a1] 统一经 applyRecord（记录门控）：无 seq 帧走兼容路径行为不变，
    // 带 seq 记录帧统一过顺序门控——live push 与订阅回放同一入口（F2 单一入口不变）。
    applyRecord(sessionId, msg)
  }

  // ── 收尾出口（唯一，D-007 真收尾非翻 flag）──

  /**
   * session 级统一收尾：streaming 实体推终态 + 清 pendingSend。幂等（D-010 sealed）。
   * @param reason 决定 message.status + toolCall.status 终态映射（见 FinalizeReason）
   */
  function finalizeSession(sessionId: string, reason: FinalizeReason, errorText?: string): void {
    streamingStateMachine.finalizeMessages(sessionId, reason, errorText)
    // 清 pendingSend（bash 消息不经此收尾：finalizeMessages 跳过 bash，
    // 其生命周期由 bashResultEffect/markBashError 独立管理，不应被 assistant 收尾误清）。
    clearPendingSend(sessionId)
    // [chat-log T-a2] 回合在途复位（单一出口）：turn_complete 记录与 message.complete 帧
    // 共用本出口（双发期兼容：T-b2 起 runtime 在 agent_end 翻译点同时发两帧，二者语义同源，
    // finalizeSession 幂等——turnInFlight 已 false 时 no-op）；message.complete 的真正退役
    // （mock / route-inbound / 全部消费方迁移）归后续枝。willRetry=true 的 attempt 级终态
    // 不经本函数（registry 提前分支），回合在途保持 true。
    setTurnInFlight(sessionId, false)
    // 收尾日志（D5）：异常 reason 维持 dev 门（dev 留痕）；normal/aborted 正常路径不打
    //（去长对话噪音）。（原 reason === 'timeout' 常驻 warn 分支随 pendingSend 30s 空窗
    // timer 退役——ADR-0122 时间平抑红线，收尾全事件驱动。）
    if (isDevMode() && reason !== 'normal' && reason !== 'aborted') {
      console.warn(`[chat] finalizeSession sid=${sessionId} reason=${reason}`)
    }
  }

  /**
   * [steer-turn-seal] user 消息边界封口（委托 streamingStateMachine.sealStreamingAssistants）：
   * message_end(user) 帧到达时把流内 streaming assistant 推 complete——steer 注入生效 /
   * followUp / direct / 外来直发共用该边界，旧 turn 随送达事实即时收尾（修复双工作态）。
   * 不清 pendingSend（语义边界见状态机方法注释）。
   */
  function sealStreamingAssistants(sessionId: string): void {
    streamingStateMachine.sealStreamingAssistants(sessionId)
  }

  /**
   * 多 session 统一收尾（断连 / runtime 重启兜底）：遍历瞬态 session，逐个调 resetTransientStates。
   * 遍历范围是 messages.keys() ∪ occupancy 分区中 turn 非 idle / compacting / handingOff 的 sid ∪ retryStates ∪ pendingSend 并集
   *（不能只遍历 messages——occupancy turn/compacting/handingOff/retry/pendingSend 可独立于消息存在）。详见 ./README.md。
   */
  function finalizeAllStreaming(reason: FinalizeReason): void {
    const candidateSids = streamingStateMachine.collectFinalizeCandidates()
    for (const sid of candidateSids) {
      // [fix-chat-flow-stuck A-3] 守卫补 occupancy turn 维（isActiveTurnPhase 单一判定源）：
      // settling 残留（turn-end 后断连、实体已定稿）此前五条件全不命中，occupancy 分区不清
      // → 发送位/停止按钮形态永久卡「进行中」。occupancy 是重建型状态（重连 stateSnapshot
      // 回放即恢复，与 compacting/handingOff 同语义，见 clearIndependentTransient 注释），清分区无损。
      if (
        isGenerating(sid)
        || isActiveTurnPhase(sessionPhase(sid).turn)
        || isCompacting(sid)
        || isHandingOff(sid)
        || retryStates.value.has(sid)
        || pendingSend.value.has(sid)
      ) {
        resetTransientStates(sid, reason)
      }
    }
  }

  /**
   * 统一瞬态状态收尾 helper（W3）：finalizeSession（消息流收尾）+ 额外清 compacting / retry / queue
   * 瞬态（断连后无事件驱动清理）。与 finalizeSession 的边界详见 ./README.md。
   * @param reason 透传给 finalizeSession 决定 message.status 终态映射（见 FinalizeReason）
   */
  function resetTransientStates(sessionId: string, reason: FinalizeReason = 'disconnect'): void {
    // 先走 finalizeSession 收尾 streaming 实体 + 清 pendingSend + 清 timer（保留其幂等语义）
    finalizeSession(sessionId, reason)
    // 再清 session 级独立瞬态（断连兜底：这些态在断连后无事件驱动清理）
    streamingStateMachine.clearIndependentTransient(sessionId)
    // [u5b] compacting reason 文案源随断连收尾清理（原 setCompacting(false) 单点写的语义拆分：
    // occupancy 分区由 clearOccupancy 删，reason 由本点清——重连快照恢复 occupancy 后浮层
    // 文案从 session.compacting 事件重新取得，不残留旧 reason）
    setCompactingReason(sessionId, undefined)
  }

  // ── pendingSend 生命周期（useChat/effects 经 ctx/port 调）──
  // [ADR-0122 时间平抑红线] 原 pendingSend 30s 空窗 timer（PENDING_SEND_TIMEOUT_MS +
  // pendingSendTimers + disarmPendingSendTimer 命令豁免）已整体退役：pendingSend 的收尾
  // 全事件驱动——message_start（正常）/ finalizeSession（complete/error/disconnect 等）/
  // session.deliveryHandled（命令终局 U2①）/ session.delivery morph / occupancy 三维全
  // idle 帧 / abort 乐观清 / 断连 resetTransientStates。

  /** send 前置位（填空窗）。不可变 Set add（保证响应式）。 */
  function addPendingSend(sessionId: string): void {
    pendingSend.value = new Set(pendingSend.value).add(sessionId)
  }

  /** message_start（正常）/ finalizeSession（异常）/ abort（乐观）/ deliveryHandled（命令终局）调。幂等。 */
  function clearPendingSend(sessionId: string): void {
    if (pendingSend.value.has(sessionId)) {
      const next = new Set(pendingSend.value)
      next.delete(sessionId)
      pendingSend.value = next
    }
  }

  /** [D3] pendingSend 派生视图查询（「正在提交直发」瞬时态——send/editAndResend 置、message_start
   *  清）。语义窄于 isActive（= isGenerating ∨ pendingSend）：UserBubble submitEdit 双发锁
   *  消费（与 Composer isSending 对齐的「正在提交」信号），不含「生成中」（编辑入口本身
   *  仅非活跃态可见，锁的目的是防提交在途并发覆盖 pendingDirectSends）。 */
  function isPendingSend(sessionId: string): boolean {
    return pendingSend.value.has(sessionId)
  }

  /**
   * session 级错误统一入口：追加 error assistant 消息 + finalizeSession。
   * 用于 session.exited（进程退出）/ error envelope（有 sessionId 时）/ restore 失败等场景。
   */
  function markSessionError(sessionId: string, errorText: string): void {
    const prev = messages.value.get(sessionId)?.value ?? []
    const idx = findLastAssistantIndex(prev)
    if (idx >= 0 && prev[idx].status === 'streaming') {
      finalizeSession(sessionId, 'error', errorText)
      return
    }
    // 无 streaming entity → 直接追加 error 消息（条目构造单源 createAssistantErrorMessage）。
    commitMessages(messages, sessionId, [...prev, createAssistantErrorMessage(errorText)])
    clearPendingSend(sessionId)
  }

  /**
   * 指定 session 是否正在压缩上下文（#6）。
   * [u5b / D1] occupancy 派生（compacting 维度）——单一来源（session.occupancy 帧驱动，
   * [HISTORICAL] setCompacting 双轨通路退役：u3 前 session.compacting/compacted 事件直写
   * membership Set，P3 双轨收敛后由 occupancy state topic 承担 membership + session.compacting
   * 事件只承载浮层 reason 文案源）。
   */
  function isCompacting(sessionId: string): boolean {
    return occupancies.value.get(sessionId)?.compacting === true
  }

  /**
   * [chat-flow-consistency §6 裁决表「状态机｜交接在途状态归属」行] handingOff 派生读口（occupancy 第四维，与 isCompacting
   * 同型对称）——原 createHandoffController/handingOffSessions Set 平行存储已退役，membership
   * 唯一来源 = session.occupancy 帧（handoff-service 经转移原语置位/复位）。
   */
  function isHandingOff(sessionId: string): boolean {
    return occupancies.value.get(sessionId)?.handingOff === true
  }

  /**
   * [u5b / D1] 写入 occupancy 派生视图（session.occupancy 帧驱动；useChat ensureStreamSubscription
   * handler 消费 live 广播与 stateSnapshot 回放同一入口——重连/切回自动恢复，G4）。
   * 整体替换该 sid 分区（帧是全量四维快照 turn/compacting/bash/handingOff，非 patch）。
   */
  function setOccupancy(sessionId: string, occupancy: SessionOccupancyState): void {
    occupancies.value = new Map(occupancies.value).set(sessionId, occupancy)
  }

  /** [u5b / D1] 删除 occupancy 分区（断连收尾 clearIndependentTransient / disposeSession）。
   *  删除后派生回落全 idle；重连后 stateSnapshot 回放恢复真实值。 */
  function clearOccupancy(sessionId: string): void {
    if (!occupancies.value.has(sessionId)) return
    const next = new Map(occupancies.value)
    next.delete(sessionId)
    occupancies.value = next
  }

  /**
   * [u5b / D1] sessionPhase —— occupancy 派生视图读口（P4 ActivityStrip / 发送位形态与
   * 角标 / Alt+⏎ 分流的单一数据源；语义命名面向消费方）。无记录（未收到任何帧 /
   * 已断连收尾）= 全 idle 缺省。原 getOccupancy 读口已删（生产外部消费 0，同值双读口收敛本口）。
   */
  function sessionPhase(sessionId: string): SessionOccupancyState {
    return occupancies.value.get(sessionId) ?? { turn: 'idle', compacting: false, bash: false }
  }

  /** 设置/清除 compacting reason 文案源（session.compacting{reason} 写 / session.compacted 清）。
   *  [u5b] setCompacting 退役后 reason 的独立入口——浮层文案（getCompactingReason 消费方
   *  ActivityStrip.vue；行高常量族见 message-stream-layout.ts，原 useMessageStreamNotices.ts
   *  于 2026-09-11 改名）不受 membership 通路切换影响。 */
  function setCompactingReason(sessionId: string, reason: string | undefined): void {
    const nextMap = new Map(compactingReasons.value)
    if (reason === undefined) nextMap.delete(sessionId)
    else nextMap.set(sessionId, reason)
    compactingReasons.value = nextMap
  }

  /** 读取 compacting reason（手动 'manual' / 自动 'threshold'|'overflow'），未在压缩时返回 undefined。
   *  MessageStream 据此切文案：手动→compressing / 自动→autoCompressing。 */
  function getCompactingReason(sessionId: string): string | undefined {
    return compactingReasons.value.get(sessionId)
  }

  // isHandingOff 读 occupancy 派生（见 isCompacting 旁定义；setHandingOff 已随
  // handingOffSessions Set 退役删除——[chat-flow-consistency §6 裁决表「状态机｜交接在途状态归属」行]）。

  /** 追加 system 提示行（与规则 #3「错误作为消息插入聊天流」一致：不用顶部 banner）。 */
  const appendSystemNotice = (sessionId: string, text: string): void => {
    const prev = messages.value.get(sessionId)?.value ?? []
    commitMessages(messages, sessionId, [
      ...prev,
      {
        id: `sys-${randomUuid()}`,
        role: 'system',
        content: text,
        status: 'complete',
        timestamp: Date.now(),
      },
    ])
  }

  /**
   * [u8] 追加 pi 崩溃恢复提示条（crash-resilience D7，session.restored / session.restoreFailed
   * 消费写入点）。customType = PI_RESPAWN_NOTICE_CUSTOM_TYPE（ui SystemNotice 按形态分支渲染；
   * restored = T4 恢复文案，restoreFailed = 失败态 + 重试按钮），variant 入 details（渲染方
   * 经 parseRespawnNoticeVariant 解析），liveOnly:true——runtime 生成的一次性通知，pi session
   * JSONL 无对应 entry，重开 session 后不出现（与 stream_warn 同语义类）。
   * content = 降级兜底文本（customType 分支渲染失败时按普通 system 行显示，不静默丢失）。
   */
  const appendRespawnNotice = (sessionId: string, variant: PiRespawnNoticeVariant, fallbackText: string): void => {
    const prev = messages.value.get(sessionId)?.value ?? []
    commitMessages(messages, sessionId, [
      ...prev,
      {
        id: `sys-${randomUuid()}`,
        role: 'system',
        customType: PI_RESPAWN_NOTICE_CUSTOM_TYPE,
        content: fallbackText,
        details: { variant },
        display: true,
        liveOnly: true,
        status: 'complete',
        timestamp: Date.now(),
      },
    ])
  }

  /**
   * [crash-resilience T4 回流修复] 进入/退出「引擎恢复中」过渡态（respawnPending 分区唯一写口）。
   * mark 幂等（已 pending 不重复写——恢复窗口单语义，重复 exited 不重置任何计时）；
   * clear 对未 pending session no-op。读写口分离：写归 ops 面（effects 编排），
   * 读（isRespawnPending）归 readers 面（usePanelView 派生收集）。
   */
  const markRespawnPending = (sessionId: string): void => {
    if (respawnPending.value.has(sessionId)) return
    respawnPending.value = new Set(respawnPending.value).add(sessionId)
  }
  const clearRespawnPending = (sessionId: string): void => {
    if (!respawnPending.value.has(sessionId)) return
    const next = new Set(respawnPending.value)
    next.delete(sessionId)
    respawnPending.value = next
  }
  const isRespawnPending = (sessionId: string): boolean => respawnPending.value.has(sessionId)

  /**
   * 追加 subagent 定向消息气泡（`@` 定向对话 live 链路，composer-symbol-system §3.3.3a）。
   *
   * 消息形态与 reload 链路逐字段对齐（live ≡ reload，关键规则 9）：reload 侧由
   * mapSessionEntries 对 subagent-directive custom_message 覆写 display:true →
   * applyCustomMessageEntry 映射出同字段 Message（role:'system' + customType + content +
   * details + display:true）。live 侧消费 subagent.directive 广播时经本方法构造——
   * id 用 `cm-<uuid>`（对齐 message.customStart effect 的客户端 id 先例；reload 侧为 pi
   * 持久化 entry id，id 值异源属 W21 已裁决的 live/reload 差异类），timestamp 客户端时钟。
   *
   * 为什么不走 applyEntryFrame：同一 custom entry 的 display:false 形态已经
   * message.customStart → applyEntryFrame 喂过 reducer（U2c 契约：generic 通路不可见），
   * 再喂会重复 append；可见气泡是消费侧覆写产物，overlay 插入（与 appendSystemNotice
   * 同款）不污染 reducer 累积态。
   */
  const appendSubagentDirective = (sessionId: string, data: SubagentDirectiveData): void => {
    const prev = messages.value.get(sessionId)?.value ?? []
    commitMessages(messages, sessionId, [
      ...prev,
      {
        id: `cm-${randomUuid()}`,
        role: 'system',
        customType: SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
        content: data.text,
        details: { subagentId: data.subagentId, slug: data.slug, direction: data.direction },
        display: true,
        status: 'complete',
        timestamp: Date.now(),
      },
    ])
  }

  /** 截断 session 消息到 messageId（编辑重发用）。委托 chat-mutations.truncateMessagesFrom。 */
  const truncateFrom = (sessionId: string, messageId: string, inclusive: boolean): void => truncateMessagesFrom(messages, sessionId, messageId, inclusive)

  /** 清理指定 session 的全部 per-session 状态（deleteSession 调用，S3）：Map 分区
   * messages/retryStates/inflightCounts/compactingReasons/occupancies/historyWindows/submitSeqs + Set
   * 分区 hydrated/pendingSend/failedHistory/respawnPending +
   * changeSetStatuses（前缀过滤）/ entryStates / executingBash / streaming flag 惰性缓存 /
   * subagent chunk 分区状态机 + LRU 时序记录。背景见 ./README.md。 */
  function disposeSession(sessionId: string): void {
    // Map ref：不可变写保证响应式（new Map + delete + 赋值新 Map）。
    // D-1 后 messages 的 Map entry 是 per-session ShallowRef 分区——本循环删的是 Map entry
    // （该 sid 分区连同其内层 ref 整体移除），减 key 属外层 Map 合法替换情形（07 §3.3.2）。
    // retryStates 是深 ref，此写法同样正确触发。统一用"构造新 Map → delete → 赋值"范式。
    // 显式结构类型（对齐原 disposeSession 编排参数）：数组元素统一为 Map<string, unknown>，
    // 避免 TS 将不同 Map 元素推断为具体联合类型导致 new Map(ref.value) 不兼容。
    // inflightCounts（[steer-bubble D4]）：disposeSession 同步清 inflight——确认基线随分区
    // 销毁作废（与 LRU 驱逐的刻意豁免不同，见 lruEvictDeps 处声明注释）。
    const mapRefs: { value: Map<string, unknown> }[] = [messages, retryStates, inflightCounts, compactingReasons, occupancies, historyWindows, submitSeqs, baselinePrependTicks, turnInFlight]
    const setRefs: { value: Set<string> }[] = [hydrated, pendingSend, failedHistory, respawnPending]
    for (const ref of mapRefs) {
      if (ref.value.has(sessionId)) {
        const next = new Map(ref.value)
        next.delete(sessionId)
        ref.value = next
      }
    }
    // Set ref：不可变写保证响应式
    for (const ref of setRefs) {
      if (ref.value.has(sessionId)) {
        const next = new Set(ref.value)
        next.delete(sessionId)
        ref.value = next
      }
    }
    // changeSetStatuses：key 格式 `${sessionId}:${messageId}`，前缀过滤删除
    // （W19 review Fix-2 提取为 deleteChangeSetStatusesFor，与 LRU 驱逐共用一份逻辑）
    deleteChangeSetStatusesFor(sessionId)
    // [W21] reducer 累积态分区同点清理（与 LRU 驱逐的 deleteMessageKey 内联清理同语义）
    entryStates.delete(sessionId)
    // [chat-log T-a1] 会话日志折叠状态同点清理（快照/记录簿记随分区销毁；重进由新快照重建）
    foldStates.delete(sessionId)
    // [chat-log identity-bind] bind 待缺索引与 warn 去重簿记同点清理（随分区销毁，重进由
    // 新快照与 live 帧重建）
    clearBindRecordState(sessionId)
    // [D3 closure] executingBash ephemeral 分区同点清理（bash-effects 模块级 Map 挂接本
    // 编排——session 删除无残留；形态定案理由见 bash-effects.ts 文件头注释）
    clearExecutingBash(sessionId)
    // [fix-chat-flow-stuck C-3] 回合终态竞态标记同点清理（effects/registry 模块级 Set，
    // 与 executingBash 同编排清理范式）
    clearNaturalTurnEndSeen(sessionId)
    // [chat-log T-a2] turnInFlight 随 setRefs 分区销毁（回合在途标记随会话删除同点清理，
    // 旧 sessionStreamingFlags D-3 同语义；回合重建由快照/记录重放恢复）
    // [B2 subagent-stream-chunk §4.3] subagent chunk 分区状态机随 session 销毁清除——本方法
    // 是双壳删除编排链成员（useSidebar.deleteSession / app-runtime.deleteSession →
    // triggerSessionCleanups → hooks.disposeChat → useChat.disposeSession → 此处），session
    // 级挂点按 mainSid 归属匹配清全部 subagent 虚拟键的 chunk 分区（ADR-0049 生命周期范式）。
    streamingStateMachine.clearSubagentChunkStateForSession(sessionId)
    disposeLruEntry(sessionId) // R5: 清理 LRU 时序记录，防止内存泄漏
  }

  return {
    messages,
    pendingSend,
    occupancies,
    retryStates,
    inflightCounts,
    // [chat-flow-consistency F1] 提交序号分区 ref（readers 面；watch 源值载体）
    submitSeqs,
    changeSetStatuses,
    failedHistory,
    // [session-cold-switch-perf §3.3-3 滚动位置保持] 基线前置替换事件计数（readers 面；
    // 消费方 renderer useLoadMoreHistory watch 跳变，读口 getBaselinePrependTick）
    baselinePrependTicks,
    hydrated,
    getMessages,
    getFileLogWatermark,
    getNotices,
    getRetryState,
    getChangeSetStatus, setChangeSetStatus,
    markChangeSetsSuperseded,
    isHydrated, markHistoryFailed, clearHistoryError,
    getBaselinePrependTick,
    hydrate, setMessages, reconcileHistory,
    // [chat-log T-a1] 会话日志折叠入口（快照五规则 + 记录顺序门控；applyMessageEvent 已内部
    // 委托 applyRecord，两入口并存供调用方按语义显式选择）
    applySnapshot, applyRecord,
    // [chat-log perf-batch P4] body.subscribe reply 的投影入口（按需拉取的块正文）
    applyBodySnapshot,
    // [u4d] 历史预算截断窗口状态（ref + 读/写/清，SSOT 见 truncated-window.ts）
    historyWindows, getHistoryWindow, setHistoryWindow, clearHistoryWindow,
    prependHistory,
    applySubagentStreamDelta: (virtualId: string, lines: string[]) => streamingStateMachine.applySubagentStreamDelta(virtualId, lines),
    finalizeSubagentStream: (virtualId: string) => streamingStateMachine.finalizeSubagentStream(virtualId),
    // [B2 subagent-stream-chunk §4.3] 增量 chunk 消费状态机入口（契约见 streaming-state-machine.ts；
    // 消费方 = renderer subagent store 分派改造（u-renderer）：chunk / 拉取 / 清除三路接线）
    applySubagentStreamChunk: (virtualId: string, recordId: string, msgSeq: number, deltaSeq: number, delta: string) =>
      streamingStateMachine.applySubagentStreamChunk(virtualId, recordId, msgSeq, deltaSeq, delta),
    applySubagentStreamState: (virtualId: string, recordId: string, response: SubagentStreamStateSnapshot) =>
      streamingStateMachine.applySubagentStreamState(virtualId, recordId, response),
    requestSubagentStreamState: (virtualId: string, recordId: string) => streamingStateMachine.requestSubagentStreamState(virtualId, recordId),
    sealSubagentStream: (virtualId: string, recordId: string, msgSeq: number) => streamingStateMachine.sealSubagentStream(virtualId, recordId, msgSeq),
    markSubagentStreamDegraded: (virtualId: string, recordId: string) => streamingStateMachine.markSubagentStreamDegraded(virtualId, recordId),
    isSubagentStreamDegraded: (virtualId: string, recordId: string) => streamingStateMachine.isSubagentStreamDegraded(virtualId, recordId),
    clearSubagentChunkState: (virtualId: string, recordId?: string) => streamingStateMachine.clearSubagentChunkState(virtualId, recordId),
    clearSubagentChunkStateForSession: (sessionId: string) => streamingStateMachine.clearSubagentChunkStateForSession(sessionId),
    applySubagentEntries,
    appendUser,
    getInflight,
    incrementInflight,
    decrementInflight,
    clearInflight,
    // [chat-flow-consistency F1] 提交序号（bump 归 ops 面，get/submitSeqs ref 归 readers 面）
    bumpSubmitSeq,
    getSubmitSeq,
    applyMessageEvent,
    isGenerating,
    isActive,
    isLruExempt,
    finalizeSession,
    sealStreamingAssistants,
    finalizeAllStreaming,
    resetTransientStates,
    addPendingSend,
    clearPendingSend,
    isPendingSend,
    markSessionError,
    isCompacting,
    setOccupancy,
    clearOccupancy,
    sessionPhase,
    setCompactingReason,
    getCompactingReason,
    isHandingOff,
    appendSystemNotice,
    appendRespawnNotice,
    markRespawnPending,
    clearRespawnPending,
    isRespawnPending,
    appendSubagentDirective,
    truncateFrom,
    applyFileChanges,
    disposeSession,
    // w5 chat-use-chat：abortBash RPC 失败兼底（找最后 streaming bash 消息标 error 态）。
    // store 持有自己的 messages ref，useChat 经此方法调用不碰 ref（解耦 pinia Store/factory
    // 产物的 messages 类型鸿沟：pinia Store.messages 被解包为 Map，factory 产物为 ShallowRef）。
    markStreamingBashError: (sessionId: string, errorText: string) =>
      markBashError(messages, sessionId, errorText),
    // W3 H3 LRU
    touchLru,
    evictIfNeeded,
    evictSessionWithVirtual,
    evictVirtualKey,
    /**
     * [D6①/u6.1] 测试逃生舱命名空间：状态逃生舱并入此处，顶层导出删除（renderer-deepening D6）。
     * 生产代码（组件/composable/effects）禁读——taste-lint 规则 no-chat-ops-in-components
     * 将 testInternals 归入 ops 面拦截组件访问。
     */
    testInternals: {
      /** [chat-log T-a2] turnInFlight 分区（回合级在途标记；断言置位/复位/清理语义用，生产代码勿读）。 */
      _turnInFlightForTest: turnInFlight,
      /** [W21] per-session reducer 累积态（buffer 活容器，断言 applyEntryFrame 喂入/清理语义用，生产代码勿读；读值形态经 `.state` 访问）。 */
      _entryStatesForTest: entryStates,
      /** [chat-log T-a1] per-session 折叠状态（快照/门控簿记断言用，生产代码勿读）。 */
      _foldStatesForTest: foldStates,
    },
  }
}

/** chat store factory 产物类型（renderer defineStore 包装 + core 单测共用，避免手写大 interface 漂移） */
export type ChatStoreInstance = ReturnType<typeof createChatStore>

/**
 * [D6②/u6.1] chat store facet：readers 面——消费组件可碰的渲染读侧。
 *
 * 边界裁量（「组件渲染需要」vs「编排动作」，renderer-deepening §3.3 D6）：
 * - 状态 refs 全部入 readers：数据载体本身，组件读 ref 不破坏任何不变量
 *   （写路径全部在 ops 面；直接写 ref 的治理归 no-non-owner-store-mutation 管辖，不重复立法）；
 * - 纯读查询方法（getXxx/isXxx 族，无副作用）入 readers——新读方法默认进本面，
 *   组件读它结构上无害；
 * - testInternals（测试逃生舱）虽只读也归 ops 面：生产消费方为零是它的存在前提。
 *
 * 组件误用 ops 面字段由 taste-lint 规则 no-chat-ops-in-components 拦截（清单与本
 * facet 差集同步维护，规则文件内注明 SSOT 指向此处）。
 */
export type ChatStoreReaders = Pick<
  ChatStoreInstance,
  | 'messages' | 'pendingSend'
  | 'retryStates' | 'changeSetStatuses'
  | 'failedHistory' | 'hydrated' | 'inflightCounts'
  | 'occupancies'
  | 'historyWindows'
  | 'submitSeqs'
  | 'baselinePrependTicks'
  | 'getMessages' | 'getFileLogWatermark' | 'getNotices' | 'getRetryState' | 'getChangeSetStatus'
  | 'isHydrated' | 'isGenerating' | 'isActive' | 'isLruExempt'
  | 'isCompacting' | 'getCompactingReason' | 'isHandingOff'
  | 'sessionPhase' | 'isPendingSend'
  | 'isRespawnPending'
  | 'getBaselinePrependTick'
  | 'getInflight'
  | 'getSubmitSeq'
  | 'getHistoryWindow'
  | 'isSubagentStreamDegraded'
>


/**
 * [D6②/u6.1] chat store facet：ops 面——编排/composable 专用动作侧（写操作 + LRU + 订阅类 + 测试逃生舱）。
 *
 * 消费方边界：composables/stores/effects/tests 不受限；组件（src/components/** 的 .vue）
 * 禁访问——编排动作在组件内联是 facet 约束要拦的形态（下沉 composable 后经 props/事件对接）。
 */
export type ChatStoreOps = Pick<
  ChatStoreInstance,
  | 'setChangeSetStatus' | 'markChangeSetsSuperseded' | 'markHistoryFailed'
  | 'clearHistoryError' | 'hydrate' | 'setMessages' | 'reconcileHistory'
  | 'applySnapshot' | 'applyRecord'
  // [chat-log perf-batch P4] body.subscribe reply 的投影入口（按需拉取的块正文）
  | 'applyBodySnapshot'
  | 'prependHistory' | 'applySubagentStreamDelta' | 'finalizeSubagentStream'
  | 'applySubagentStreamChunk' | 'applySubagentStreamState' | 'requestSubagentStreamState'
  | 'sealSubagentStream' | 'markSubagentStreamDegraded' | 'clearSubagentChunkState' | 'clearSubagentChunkStateForSession'
  | 'applySubagentEntries' | 'appendUser'
  | 'applyMessageEvent' | 'finalizeSession'
  | 'sealStreamingAssistants'
  | 'finalizeAllStreaming' | 'resetTransientStates' | 'addPendingSend'
  | 'clearPendingSend' | 'markSessionError'
  | 'setOccupancy' | 'clearOccupancy' | 'setCompactingReason'
  | 'appendSystemNotice' | 'appendRespawnNotice' | 'appendSubagentDirective' | 'truncateFrom'
  | 'markRespawnPending' | 'clearRespawnPending'
  | 'applyFileChanges' | 'disposeSession' | 'markStreamingBashError'
  | 'touchLru' | 'evictIfNeeded' | 'evictSessionWithVirtual' | 'evictVirtualKey'
  | 'incrementInflight' | 'decrementInflight' | 'clearInflight'
  | 'bumpSubmitSeq'
  | 'setHistoryWindow' | 'clearHistoryWindow'
  | 'testInternals'
>

// ── 编译期 facet 漂移断言（零运行时产物）：return 面新增字段时漏登记进任一 facet
//    即在此显形，防止「64 项混装」回归。export 仅为止住 noUnusedLocals（renderer
//    tsconfig 开启）+ private_type_leaks（导出的 _Facet* 别名签名引用了它），非公共
//    API——domain/chat/index.ts 显式列举导出，不转出本域 ──

/** readers ∪ ops 必须恰好覆盖 return 面全部键（漏项 → 非 never → 约束报错） */
export type AssertNever<T extends never> = T
export type _FacetCoversAllKeys = AssertNever<
  Exclude<keyof ChatStoreInstance, keyof ChatStoreReaders | keyof ChatStoreOps>
>
/** readers ∩ ops 必须为空（同字段双面登记 → 约束报错） */
export type _FacetsDisjoint = AssertNever<Extract<keyof ChatStoreReaders, keyof ChatStoreOps>>
