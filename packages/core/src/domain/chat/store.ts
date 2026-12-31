/**
 * chat store factory（IF1）—— chat 域状态管理 SSOT（state + actions）。
 * 设计决策叙事（归位历史 / factory 模式 / 状态撕裂修复 / 响应式策略 / 流式块类型 /
 * FileChanges 通道 / 收尾出口设计 / 子域控制器委托）见 ./README.md。
 * 本文件仅保留与代码行为直接绑定的短契约注释。
 */
import { ref, shallowRef, type ShallowRef } from 'vue'
import { commitMessages, truncateMessagesFrom, prependHistory as prependHistoryMut, createAssistantErrorMessage } from './mutations'
import { truncateToolOutputCached, truncateToolOutputBatchCached } from './truncate-tool-output'
import { dispatchMessageEvent, clearNaturalTurnEndSeen } from './effects/registry'
import { markLastAssistantInterrupted, resetNaturalTurnEnd } from './effects/complete-streaming'
import { applyThinkingBodySnapshot } from './effects/delta-batch'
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
  evictVirtualPartitionsIfNeeded as lruEvictVirtualPartitions,
  makeLruEvictDeps,
  disposeLruEntry,
  getLruTrackedCount,
  isVirtualKey,
  clearEvictedVirtualKey,
  clearEvictedVirtualKeysOf,
} from './lru'
import { createKeyedShallowMap, type KeyedShallowMap } from '../../foundation/keyed-shallow-map'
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
  PathVersion,
  PiEntry,
  PiMessageEntry,
  PiToolCallEntryForm,
  Segment,
  ServerMessage,
  ServerMessageMap,
  ServerMessageType,
  SubagentDirectiveData,
  ToolCall,
} from '@taiji/shared'
import { SUBAGENT_DIRECTIVE_CUSTOM_TYPE, PI_RESPAWN_NOTICE_CUSTOM_TYPE, isActiveTurnPhase, joinBlockChunks, overrideSubagentDirectiveDisplay } from '@taiji/shared'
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
 * [W3 单键隔离迁移] 扁平记录值浅比较（keyedMapCompatRef 的 diff 写判定）。
 * RetryState / SessionOccupancyState 均为扁平字面量对象（值全 primitive），逐字段
 * Object.is 即等价判定；同值写跳过 = 单键槽位零冗余触发。
 */
function shallowRecordEqual<V>(a: V | undefined, b: V): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const ra = a as Record<string, unknown>
  const rb = b as Record<string, unknown>
  const keysA = Object.keys(ra)
  if (keysA.length !== Object.keys(rb).length) return false
  return keysA.every((key) => Object.is(ra[key], rb[key]))
}

/**
 * [W3 单键隔离迁移] KeyedShallowMap 的 `{ value: Map }` 兼容视图（禁改文件注入专用）。
 *
 * 迁移后 retryStates/occupancies 的内部存储 = 单键隔离 KeyedShallowMap（A 会话写只推进
 * A 槽位），但消费方 effects/registry 与 streaming-state-machine（本轮禁改文件）的读写
 * 形态是 `{ value: Map }` + 「整 Map 替换表达单键写」。本视图双向适配：
 * - getter 固化当前快照（非响应式读——消费点全在事件 handler / 收尾遍历，不在 computed 内）;
 * - setter diff 写回 keyed map：消失键 delete、值同（浅比较）跳过、值异 set——整 Map
 *   替换在 keyed 侧仍落地为单键写，单键隔离语义不破坏。
 *
 * **禁在响应式上下文（computed/watch getter）中读本视图**——固化读会 track 键集版本号，
 * 任何键写都触发。响应式读永远走 keyed map 本体（store 方法读口）。
 */
function keyedMapCompatRef<V>(source: KeyedShallowMap<V>): { value: Map<string, V> } {
  return {
    get value(): Map<string, V> {
      const out = new Map<string, V>()
      for (const key of source.keys()) {
        const value = source.get(key)
        if (value !== undefined) out.set(key, value)
      }
      return out
    },
    set value(next: Map<string, V>) {
      for (const key of source.keys()) {
        if (!next.has(key)) source.delete(key)
      }
      for (const [key, value] of next) {
        if (!shallowRecordEqual(source.get(key), value)) source.set(key, value)
      }
    },
  }
}

/**
 * 消息的文件侧身份（piEntryId 优先，缺省回退消息 id）——头部前置 tick 判定的读法。
 */
function fileSideId(m: Message): string {
  return m.piEntryId ?? m.id
}

/**
 * [chat-log filelog F-06] file-log 模式下放行到 legacy effects 的非对话投影帧：重试横幅
 * （auto_retry_* → retryStates）、bash 执行态（bashStart/bashAborted → ephemeral
 * executingBash）与错误气泡（message.error → finalizeSession + 错误气泡，见 dmg-r1-1）。
 * 这些 effect 只写旁路状态、不产文件侧承载的消息项（message.error 产的错误气泡是 runtime
 * 侧事实，pi 文件无对应 entry，不会与文件确认路径双计；该气泡只进渲染 ref，fold 重投影后
 * 不再保留——错误本身在 runtime 日志 / RPC envelope 留痕，记录化属后续枝）；message.error 经 finalizeSession
 * 复位 turnInFlight 与 pendingSend，这正是「发送被 BeforeSend 否决 / hook 异常」时用户
 * 唯一的可见反馈（useChat 对 message_blocked 抑制 toast 的前提是 runtime 已广播错误气泡）。
 * customStart / modelSwitch / compactionSummary / branchSummary / bashResult 等 live 专任帧
 * 按设计退役出对话投影（design.md §7），不进本集合——**bashResult 尤其不得入集**：
 * bashResultEffect 会构造 bashExecution message entry 并 commit（bash-effects.ts），与文件
 * 确认的同一 bashExecution entry 重复；executingBash 的 filelog 清除点改在
 * applyFileLogConfirmation 收到 bashExecution 确认时（见该函数）。
 */
const FILE_LOG_EFFECT_PASSTHROUGH_TYPES: ReadonlySet<ServerMessageType> = new Set<ServerMessageType>([
  'message.auto_retry_start',
  'message.auto_retry_end',
  'message.bashStart',
  'message.bashAborted',
  'message.error',
])

/** 待确认副本与持久层的同内容比较窗口（尾部条数）——限定比较范围防历史同内容误伤。 */
const PENDING_DEDUPE_TAIL_SIZE = 4

/**
 * 构造 chat 域全部 state + actions。factory 模式与归位历史见 ./README.md。
 * 调用方需在 effectScope 上下文内执行本 factory。
 *
 * 依赖方向：core 不 import renderer，回调经参数注入（对齐 LruEvictDeps 模式）。
 */
export interface ChatStoreOptions {
  /**
   * [B2 subagent-stream-chunk §4.3] subagent 流状态拉取执行器（core 不直接发 RPC，
   * renderer 层注入）。失步 / 接入拉取经此
   * 执行 session.getSubagentStreamState；renderer 侧实现按 extractMainSessionId(virtualId)
   * 解析主 session（shared 单一实现）后调 api.session.getSubagentStreamState。
   * 缺省 = chunk 失步拉取 no-op（缓冲保留，见 streaming-state-machine.ts 契约注释）。
   */
  subagentStreamPull?: (virtualId: string, subagentId: string) => Promise<SubagentStreamStateSnapshot>
  /**
   * [subagent-live-stream-resync] subagent 历史重拉执行器（core 不直接发 RPC，renderer 层
   * 注入）。session.subagentStreamResync 帧到达时经此拉全量子代理历史（fetchAndInject →
   * seedSubagentHistory，按 message id 去重合并）。缺省 = resync 只清 chunk 中间态不重拉
   * （见 streaming-state-machine.ts resyncSubagentStream 契约注释）。
   */
  subagentHistoryResync?: (virtualId: string, subagentId: string) => Promise<unknown>
}

/** [H1 批内单次 join] 批内 delta 累积态（applyDeltaBatchToInflight 族私有累加器）。 */
interface DeltaBatchAccumulator {
  textChunks: { chunks: string[]; len: number } | undefined
  textTouched: boolean
  thinking: NonNullable<Message['thinking']> | undefined
  thinkingAcc: Map<number, { index: number; chunks: string[]; len: number }>
  thinkingTouched: boolean
}

/** 确认删层前的临时层捕获产物（applyFileLogConfirmation 族私有返回值）。 */
interface ConfirmationLayerCapture {
  temporaryToolTimes: Map<string, { startTime?: number; endTime?: number }>
  promotedBody: Message | undefined
  removedTemporary: boolean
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
   * 复位 / 快照整体替换时按快照重算（无定时器）/ disposeSession 与 LRU 驱逐同点清理
   *（生命周期随分区销毁）。
   * Map（非 Set）+ 就地 set/delete（不做不可变整体替换）：读方 isGenerating(sid) 以
   * `.get(sid)` 建立单 key 响应式依赖——A session 的置位/复位不触发 B session 的派生重算
   * （旧 sessionStreamingFlags per-session computed 的失效收敛语义在此保持，见 D-3 R2）。
   *
   * // @data-owner #106 —— per-session 回合级在途标记（chat-log T-a2；登记表 #106）
   */
  const turnInFlight = ref<Map<string, boolean>>(new Map())
  /**
   * [session-occupancy u5b / D1] occupancy 派生视图分区（session.occupancy state topic 驱动，
   * per-session 三维 {turn, compacting, bash}）。occupancy 权威在 runtime（D3 状态机），本
   * 表是表现派生视图：isCompacting 由 compacting 维度派生（单一来源，[HISTORICAL] compactingSessions
   * Set 双轨退役——u3 前 renderer 从 session.compacting/compacted 事件拼装，P3 双轨收敛）。
   * 无记录 = 全 idle（sessionPhase 返回缺省值，路由 direct）。
   * 断连收尾（clearIndependentTransient）删分区——重连后 resubscribeAll 的 stateSnapshot
   * 回放恢复真实值（G4）。
   *
   * [W3 单键隔离迁移] 内部存储 = KeyedShallowMap：sessionPhase/isCompacting/isHandingOff
   * 读口单键 track，A 会话 occupancy 帧零触发 B 会话派生（读口形态未变，消费方零改动）。
   * stream-state-machine deps 经 keyedMapCompatRef 适配（其消费点全在事件 handler，
   * 非响应式路径）。响应式读永远走 store 方法，禁读本表建依赖。
   */
  const occupanciesStore = createKeyedShallowMap<SessionOccupancyState>()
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
  /** 按 sessionId 分区的自动重试态（W06-B，auto_retry_start/end）。
   *
   * [W3 单键隔离迁移] 内部存储 = KeyedShallowMap（对齐 occupanciesStore）：getRetryState
   * 读口单键 track，A 会话 auto_retry 帧零触发 B 会话派生。写路径两处（effects/registry
   * ctx 与 stream-state-machine deps）经 keyedMapCompatRef 适配（消费点全在事件 handler，
   * 非响应式路径）。 */
  const retryStatesStore = createKeyedShallowMap<RetryState>()
  // [u5a 退役] `queueStates` 分区 + `getQueueState` / `clearQueueState` 已删除：唯一写方
  // （message.queue_update handler）随投递所有权内核 u3b 退役（内核排队取代 pi 快照），队列区
  // 展示数据源改为 session.delivery 状态帧单一来源（u3c：useQueueRows 读内核派生视图）——本分区
  // 恒空、读侧恒 undefined、clearQueueState 恒 no-op（u3b/u3c 已把「分区与 API 收尾」记为待处理 u5）。
  // [B1 退役] `pendingBuffer` 分区 + `pushPending` / `drainN` / `reconcilePending` /
  // `abortPending` 已删除：计数路径被设计 §3.1 删除范围明列退役（投递所有权内核 u3b 后零生产
  // 消费方，队列区数据源 = session.delivery 状态帧；提交侧统一 submit 直发，无暂存形态）。
  // 历史见 git（steer-followup-user-bubble-display D2 / W14 D6）。
  // [消息域重构 core-fold 退役] 投递确认计数分区与计数族（读/增/减/清零四方法）已删：
  // runtime 受理生成 messageId（乐观气泡直接以 messageId 建），message_end 即 delivered
  // （filelog 确认走按键收口），无「待确认投递数」可记——确认收口 = store 键层
  // （pending/localUser）与投影条目状态，无计数通道。
  /**
   * [chat-flow-consistency F1] per-session 提交序号（Map 分区，对齐 retryStates 惯例，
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
    // [W3] keyed 两表的兼容视图（消费点全在事件 handler / 收尾遍历，非响应式路径）
    occupancies: keyedMapCompatRef(occupanciesStore),
    retryStates: keyedMapCompatRef(retryStatesStore),
    pendingSend,
    clearOccupancy,
    subagentStreamPull: options.subagentStreamPull,
    subagentHistoryResync: options.subagentHistoryResync,
  })

  // ── 派生态 ──

  // [chat-log T-a2] 旧 per-session streaming flag 惰性派生缓存（D-3，SSOT = 消息数组扫
  // status==='streaming'）随回合级在途改源整体退役：消息级 status 不再保持 streaming 到
  // 回合末尾（message_end 应用即 complete，规则 2 退役），消息数组不再是回合级在途的事实源。

  /**
   * [chat-log T-a2] turnInFlight Set 写入（不可变替换，与 pendingSend 同范式）。写点：
   * - 置位：message.message_start 记录（回合首气泡占位，effects/registry 经 ctx）。
   * - 复位：finalizeSession（turn_complete / 旧 message.complete 过渡期兼容收尾统一出口）
   *   / 快照整体替换（按快照重算）/ disposeSession + LRU 驱逐清理。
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
    // [W3] changeSetStatuses 已迁 KeyedShallowMap：前缀命中逐键 delete（每键独立触发，
    // 其他 sid 的订阅者零失效）；空表时 keys() 空迭代零成本，无需 size 早退。
    const prefix = `${sessionId}:`
    for (const key of changeSetStatuses.keys()) {
      if (key.startsWith(prefix)) changeSetStatuses.delete(key)
    }
  }
  /** LRU 驱逐依赖（setup 时构造一次复用，闭包经 getter 延迟读取无快照陈旧，详见 ./README.md）。
   *  D-3：deleteStreamingFlag 注入——deleteMessageKey 删 key 时同步清 streaming 派生状态
   *  （[chat-log T-a2] 改源后该回调清 turnInFlight 分区——回合在途标记随分区销毁，残留
   *  即该 session 永久 LRU 豁免 + 永久 generating 呈现）。
   *  W19 review Fix-2：deleteChangeSetStatusesFor 注入——删 messages 分区时同步清该 sid 的
   *  changeSetStatuses 前缀条目（此前仅 disposeSession 清理，LRU 驱逐不清 → map 泄漏）。
   *  W21：同回调内联清 entryStates 分区（reducer 累积态随 messages 分区同生共死——驱逐重进后
   *  由 hydrate 全量重放重建，残留旧累积会造成 W22 对账基线陈旧）。
   *  [消息域重构] 投递确认计数分区已随投递计数族退役（无残留可清）；其余豁免叙事见历史提交。 */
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
      // [thinking-time-fix F4] thinking_start 登记戳同点清理（重建型簿记，同 foldStates 生命周期）
      thinkingStartStamps.delete(sid)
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
    // [D5/AU1] 查看态豁免源（drawer control getViewedVids）：evictIfNeeded 入口对
    // viewed 中非虚拟成员（正在查看的 btw 线）刷新 recency → 查看中不落阈值驱逐
    getViewedVids,
    // [prune-adversarial P-01-3] 虚拟分区独立上限驱逐路径同步清该 vid 名下 chunk 分区
    // 状态机（buffer/pendingTextChunks 随分区一并释放，E6 上限闭合）——与 evictVirtualKey
    // 单键路径 / evictSessionWithVirtual 主会话路径（clearSubagentChunkStateForSession）
    // 对齐；缺该清理时驱动逐后 chunk 分区簿记驻留 + 下一条 chunk 以空数组复活分区（P-02-2）
    (vid) => streamingStateMachine.clearSubagentChunkState(vid),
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
    // [B2 subagent-stream-chunk §4.3] 子代理/分区级：虚拟分区删除时该键名下全部子代理
    // 分区一并清（§4.3「子代理级随虚拟分区删除清除」挂点；非三段式键
    // clearSubagentChunkState 对无分区键幂等 no-op）。
    streamingStateMachine.clearSubagentChunkState(virtualId)
  }

  /**
   * [缺陷 B/E6 frontend-incremental] 虚拟分区（subagent:* 前缀键）写入后的 LRU
   * recency 刷新 + 独立上限驱逐触发。虚拟分区此前无独立驻留上限，随主会话活动无界
   * 堆积（12-10 事故实测 p=159）；写入点逐次触发 evictVirtualPartitionsIfNeeded——
   * 超过 LRU_MAX_VIRTUAL_PARTITIONS 按 sessionLastAccessed 升序驱逐最旧（viewed /
   * 豁免分区不动）。统计 O(P)（分区数 < 50）纯指针遍历，chunk 频率下成本可忽略。
   */
  function touchVirtualPartitionForLru(virtualId: string): void {
    if (!isVirtualKey(virtualId)) return
    touchLru(virtualId)
    lruEvictVirtualPartitions(lruEvictDeps)
  }

  /** 取指定 session 的自动重试态（无则 undefined）。[W3] 单键读：只 track 该 sid 槽位。 */
  function getRetryState(sessionId: string): RetryState | undefined {
    return retryStatesStore.get(sessionId)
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
   * // @data-owner #111 —— per-session 文件即日志折叠状态（消费方状态 = {watermark,
   * pathVersion, persistent, pending, inflight, notices, fileChanges}，docs/chat-log-filelog/
   * design.md §4 六条规则）。
   * 权威源 = pi 会话文件（session.history 快照 + 确认帧 ordinal），本 Map 是消费方
   * 折叠基线：唯一写方 = applySnapshotTo（规则 1 快照整体替换）/ applyRecord（确认与提示）；
   * 唯一读方 = 两者自身 + 测试逃生舱。非 Vue ref（[ADR-0049 例外]：factory 单例 Map，存纯
   * 折叠簿记非响应式业务状态——投影响应式由 messages 分区承载）。disposeSession / LRU 驱逐
   * 同点清理。
   */
  const foldStates = new Map<string, SessionFoldState>()

  /**
   * [E2 frontend-incremental] 主会话投影截断缓存（factory 级，与 subagentProjectedCache
   * 同构）：rebuildFileLogProjection 分层投影与 C1 冷路径共用的短路表——同引用必得同产物
   * （ADR-0039 不可变替换 + truncateToolOutput 纯函数），历史 toolOutput 不变的消息 100%
   * 复用原引用，每帧零重复 encode。随 factory 实例隔离（测试隔离），弱引用免清理挂点。
   */
  const mainProjectedCache = new WeakMap<Message, Message>()

  /**
   * // @data-owner #111 —— per-session thinking_start 登记戳（登记表 #111 行；thinking-time-fix F4）。
   * [thinking-time-fix F4] thinking_start 帧登记的思考块起点（filelog 分区）。runtime
   * 出站盖章 timestamp 按 (sessionId, contentIndex) 登记，首个 thinking delta / progress
   * 建块时取用（比 delta_batch 拍尾 flush 时刻更早的块起点）；无登记回落建块帧 timestamp。
   * thinking_start 帧不带消息 key（协议契约只登记 sessionId/contentIndex），同会话同时刻
   * 只有一条在飞 assistant 流，contentIndex 即块身份。生命周期：block_end(thinking) 删单
   * 条目、turn_complete 清全会话、disposeSession 与 LRU 驱逐随 foldStates 同点清理。
   *
   * [PF-card01-1 边界登记] 本表无「回合在飞 / 消息归属」门禁：turn_complete 之后到达的
   * 迟到 thinking_start 仍会写登记（关闭后的可观察副作用），且若下一回合同 contentIndex
   * 的块由 progress/delta 先建，会经 takeThinkingStartStamp 取到陈旧起点。当前 pi 事件序
   * 下不可达——同块 thinking_start 恒先于首个 delta；下一回合的 thinking_start 覆写同
   * contentIndex 条目，陈旧值不会存活到取用点。防御性登记，不引入时间判活门禁（ADR-0190
   * 白名单外禁时间决策）：不可达形态若成为现实，修法是登记带消息 key 或在 message_start /
   * applySnapshot 时清登记（事件驱动），而非按时刻丢弃。
   */
  const thinkingStartStamps = new Map<string, Map<number, number>>()

  /** 登记 thinking_start 出站盖章（applyFileLogHint thinking_start case 唯一写方）。 */
  function recordThinkingStartStamp(sessionId: string, contentIndex: number, stamp: number): void {
    let byContent = thinkingStartStamps.get(sessionId)
    if (byContent === undefined) {
      byContent = new Map()
      thinkingStartStamps.set(sessionId, byContent)
    }
    byContent.set(contentIndex, stamp)
  }

  /**
   * [thinking-time-fix F4] 建块起点取用序：thinking_start 登记戳 → 建块帧戳 → 接收时刻。
   * 末级是兼容回退，非主路径（仅旧 runtime / mock 帧缺出站盖章时触发）；新 runtime 恒盖章，
   * 回退不触发。快照/重建路径无此回退（禁伪造，缺值留缺省）。
   */
  function takeThinkingStartStamp(sessionId: string, contentIndex: number, frameStamp: number | undefined): number {
    const registered = thinkingStartStamps.get(sessionId)?.get(contentIndex)
    if (registered !== undefined) return registered
    if (frameStamp !== undefined) return frameStamp
    return Date.now()
  }

  /** 取（惰性建）指定 session 的折叠状态分区。分层投影切片同步初始化（完整干净）。 */
  function getFoldState(sessionId: string): SessionFoldState {
    let st = foldStates.get(sessionId)
    if (st === undefined) {
      st = {
        watermark: 0,
        inflight: undefined,
        persistent: new Map(),
        windowStartOrdinal: 0,
        pending: new Map(),
        localUser: new Map(),
        inflightMessages: new Map(),
        finalizedThinkingTimes: new Map(),
        notices: new Map(),
        fileChanges: new Map(),
        dirtyFileChangeKeys: new Set(),
        aliases: new Map(),
        closedBlocks: new Set(),
        closedTools: new Set(),
        prefixOrdinals: [],
        // [E1 分层增量重建] 投影切片（空基线，首次重建由脏位驱动）
        projectedBase: [],
        baseDirty: true,
        sortedOrdinals: [],
        persistentIds: new Map(),
        projectedPending: [],
        pendingDirty: true,
        projectedNotices: new Map(),
        deliveredToolResultIds: new Set(),
        lastAssistantWithToolCalls: -1,
      }
      foldStates.set(sessionId, st)
    }
    return st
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

  /**
   * [E1 分层增量重建] 持久层升序消息视图：直接消费维护的 sortedOrdinals（O(N) 指针读，
   * 零排序）——全排序版 persistentMessagesOf 仅保留给冷路径诊断用途。
   * **前置条件**：sortedOrdinals 与 st.persistent 键集同步（写点纪律见 rebuildSortedOrdinals /
   * insertOrdinalSorted）。
   */
  function orderedPersistentMessages(st: SessionFoldState): Message[] {
    return st.sortedOrdinals.map((ordinal) => st.persistent.get(ordinal)!)
  }

  /** [E1] sortedOrdinals 全量重建（快照整体替换 / prepend 基线两个冷路径）。 */
  function rebuildSortedOrdinals(st: SessionFoldState): void {
    st.sortedOrdinals = [...st.persistent.keys()].sort((a, b) => a - b)
  }

  /** [E1] sortedOrdinals 增量插入（确认路径新增 ordinal，通常尾部追加）；已存在时幂等跳过。 */
  function insertOrdinalSorted(st: SessionFoldState, ordinal: number): void {
    const arr = st.sortedOrdinals
    let lo = 0
    let hi = arr.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (arr[mid]! < ordinal) lo = mid + 1
      else hi = mid
    }
    if (arr[lo] === ordinal) return
    arr.splice(lo, 0, ordinal)
  }

  /**
   * [W1/E12 确认路径增量] reducer 累积态全量重算（快照整体替换 / prepend 基线两个
   * 冷路径调用：persistent 换新表后下标空间与 delivered 集全部失效，逐条确认的增量
   * 回写通道不适用）。确认路径的正常增量由 applyConfirmedEntry 消费 applyEntry 产物
   * 回写，不经本函数。
   */
  function rescanDerivedToolState(st: SessionFoldState): void {
    st.deliveredToolResultIds = new Set()
    for (const message of orderedPersistentMessages(st)) {
      for (const tool of message.toolCalls ?? []) {
        if (tool.status !== 'running' && tool.output !== undefined) st.deliveredToolResultIds.add(tool.id)
      }
    }
    st.lastAssistantWithToolCalls = lastAssistantWithToolCallsIndex(orderedPersistentMessages(st))
  }

  /** 逐项引用比较（0 变更早退判定；引用相等 = 内容相等，ADR-0039）。 */
  function sameMessageRefs(a: readonly Message[], b: readonly Message[]): boolean {
    if (a.length !== b.length) return false
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false
    }
    return true
  }

  /** 投影后的 fileChanges 记录派发（full 全量 / incremental 脏键，PRUNE2-A2-5 单点提取）。 */
  function dispatchFileChangeRecords(sessionId: string, st: SessionFoldState, mode: 'full' | 'incremental'): void {
    if (mode === 'full') {
      st.dirtyFileChangeKeys.clear()
      for (const record of st.fileChanges.values()) {
        dispatchMessageEventTo(sessionId, {
          type: 'message.file_changes',
          payload: { sessionId, ...fileChangePayloadOf(record) },
        })
      }
      return
    }
    for (const key of st.dirtyFileChangeKeys) {
      const record = st.fileChanges.get(key)
      if (record === undefined) continue
      dispatchMessageEventTo(sessionId, {
        type: 'message.file_changes',
        payload: { sessionId, ...fileChangePayloadOf(record) },
      })
    }
    st.dirtyFileChangeKeys.clear()
  }

  function lastAssistantWithToolCallsIndex(messages: readonly Message[]): number {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if ((messages[index]!.toolCalls?.length ?? 0) > 0) return index
    }
    return -1
  }

  /**
   * [prune A2-5] fileChanges 派发分流：incremental（默认）只派发 dirtyFileChangeKeys 里的
   * 脏记录——记录 upsert 时登记、派发后清空，每条确认的重建不再对全部历史记录逐条重派
   * `message.file_changes`（记录数 N 随会话龄只增，N×K 次派发全部落在渲染主线程）；
   * full 仅限整表重建入口（规则 1 快照整体替换，st.fileChanges 换新表后消费方需要全量
   * 重投影）。F-R3 保真：每条记录的每次内容变化恰好派发一次（full 或 dirty）。
   */
  /** base 层投影（脏位驱动）：sortedOrdinals 升序展开，每条经截断缓存（命中零 encode）。 */
  function projectBaseLayer(st: SessionFoldState): void {
    if (!st.baseDirty) return
    st.projectedBase = st.sortedOrdinals.map((ordinal) =>
      truncateToolOutputCached(st.persistent.get(ordinal)!, mainProjectedCache))
    st.baseDirty = false
  }

  /** pending 层投影（脏位驱动）。[filelog M1] masked 本地项不出投影（正文留待确认层供超阈值正文提升 capturePromotedBody） */
  function projectPendingLayer(st: SessionFoldState): void {
    if (!st.pendingDirty) return
    st.projectedPending = [...st.pending]
      .filter(([key]) => st.localUser.get(key)?.masked !== true)
      .map(([, message]) => truncateToolOutputCached(message, mainProjectedCache))
    st.pendingDirty = false
  }

  function appendInflightLayer(st: SessionFoldState, next: Message[]): void {
    for (const message of st.inflightMessages.values()) {
      next.push(truncateToolOutputCached(message, mainProjectedCache))
    }
  }

  /** notices 插入位：扫描全表取末个 ordinal <= afterOrdinal 的位后一槽（无命中 0）。 */
  function noticeInsertionIndex(next: Message[], afterOrdinal: number): number {
    let insertAt = 0
    for (let index = 0; index < next.length; index += 1) {
      const ordinal = next[index]!.ordinal
      if (ordinal !== undefined && ordinal <= afterOrdinal) insertAt = index + 1
    }
    return insertAt
  }

  /** notices 段：按 afterOrdinal 升序逐条并入投影（子代理引用复用缓存 + 位置插入）。 */
  function mergeNoticeProjections(sessionId: string, st: SessionFoldState, next: Message[]): void {
    const notices = [...st.notices.entries()]
      .sort((a, b) => a[1].afterOrdinal - b[1].afterOrdinal)
    for (const [key, notice] of notices) {
      if (next.some((message) => message.id === key)) continue
      if (notice.kind === 'turn-stopped' && !shouldProjectTurnStopped(sessionId, next)) continue
      const cached = st.projectedNotices.get(key)
      const message = cached !== undefined && cached.record === notice
        ? cached.message
        : noticeMessageFromRecord(notice.kind, key, noticePayloadOf(notice))
      if (message === undefined) {
        st.projectedNotices.delete(key)
        continue
      }
      if (cached === undefined || cached.record !== notice) {
        st.projectedNotices.set(key, { record: notice, message })
      }
      next.splice(noticeInsertionIndex(next, notice.afterOrdinal), 0, message)
    }
  }

  /**
   * [frontend-incremental H1/E1 档位 1 分层增量重建] 文件即日志投影重建（唯一投影来源）。
   *
   * 三层分拆 + 脏位驱动：
   * - base（持久层）：仅 baseDirty 重算——sortedOrdinals 升序展开，每条经
   *   truncateToolOutputCached（WeakMap 命中零 encode，无截断历史 100% 原引用 ===）；
   * - pending（待确认层）：仅 pendingDirty 重算（masked 过滤 + 截断缓存同款）；
   * - inflight + notices：每帧直接消费（inflight 体量小；notices 按 NoticeRecord 引用
   *   复用投影 Message，子代理每次内容变化都换新对象——引用即失效信号）。
   *
   * 拼装后与当前分区逐项引用比较：全部相同（重复确认幂等 / 无变化 hint 帧等）零
   * commitMessages 早退（缺口⑥的收敛点）；有变化才提交新数组（未变消息引用恒等）。
   * 对外数据结构与 commitMessages 签名零改动。
   */
  function rebuildFileLogProjection(sessionId: string, st: SessionFoldState, mode: 'full' | 'incremental' = 'incremental'): void {
    projectBaseLayer(st)
    projectPendingLayer(st)
    const next = [...st.projectedBase, ...st.projectedPending]
    appendInflightLayer(st, next)
    mergeNoticeProjections(sessionId, st, next)
    // [0 变更早退] 与当前分区逐项引用比较——全同（重复确认 / 无变化帧）零 commitMessages。
    const prev = messages.value.get(sessionId)?.value
    if (prev !== undefined && sameMessageRefs(prev, next)) {
      dispatchFileChangeRecords(sessionId, st, mode)
      return
    }
    commitMessages(messages, sessionId, next)
    dispatchFileChangeRecords(sessionId, st, mode)
  }

  function persistentTailMessages(st: SessionFoldState, limit: number): Message[] {
    const all = persistentMessagesOf(st)
    return all.slice(Math.max(0, all.length - limit))
  }

  /**
   * [filelog m3] 规则 3 写入前身份守卫（原内容签名去重 pruneTransientDuplicatesOfPersistent
   * 退役——内容签名谓词等价于「用户文本多重集」，DESIGN §4 已点名不存在）：无 key 确认先到
   *（同 entry 已在持久层尾部窗口 / 别名已指向该 key）时不再写第二份待确认副本。
   * 内容相同的独立消息（连发两次「继续」）不再有任何扫描删除面——各占一位。
   * 快照 persistent × 临时层互斥由 runtime 快照装配精确承担（computePendingExclusions）；
   * 残余形态 = runtime 重启丢登记表后的残留气泡，靠快照整体替换清除。
   */
  function pendingEndDuplicateByIdentity(st: SessionFoldState, key: string, message: Message): boolean {
    const entryId = message.piEntryId
    if (entryId === undefined) return false
    if (st.aliases.get(entryId) === key) return true
    return persistentTailMessages(st, PENDING_DEDUPE_TAIL_SIZE).some((m) => m.piEntryId === entryId)
  }

  /**
   * [chat-log filelog F04] 快照在途工具尾窗并入持久层宿主：assistant 已 message_end（openMessages
   * 已闭合）而工具仍在运行时，inflight.tools 的 hostKey 只命中持久层消息——此前该段被整体丢弃，
   * 持久层工具停留在 running 且无 outputTail，切回后运行中工具的输出尾窗丢失、后续 update 被吞。
   * 合并 = 该 toolCall 置回 running + 写入 outputTail + 起点采快照携带的 tool_call_start
   * 帧戳（[thinking-time-fix MF-B] 持久层起点派生自 assistant timestamp 偏早），并从
   * closedTools 撤销（种子判定在合并前跑，outputTail 会命中「有 output 即闭合」的保守种子）。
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
          // [thinking-time-fix MF-B] 运行中工具起点优先采快照携带的 tool_call_start 帧戳；
          // 快照无戳（旧 runtime）维持现值，不伪造。
          ...(tool.startTime !== undefined ? { startTime: tool.startTime } : {}),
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
    // [thinking-time-fix F1/E6] 快照在飞消息起点（message_start 帧出站盖章），随重建搬运；
    // 旧 runtime 快照缺该字段时以 0 承载「未知」（Message.timestamp 类型必填）——turn 元信息
    // 对 0 起点已有省略守卫（useTurnElapsed start===0 → '0s'、TurnMeta startedAt>0 才显时刻），
    // 不回退当前时刻。
    const timestampsByKey = new Map<string, number | undefined>(inflight.openMessages?.map((message) => [message.key, message.timestamp] as const))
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
      // [thinking-time-fix F1/E13] 起止只从快照搬运（runtime 帧出站盖章的唯一事实源），
      // 不再 Date.now() 伪造；缺值省略（不产 0、不判进行中由「有 start 无 end」判定承载）。
      const thinking = blocks
        .filter((block) => block.type === 'thinking')
        .map((block) => ({
          id: `th-${key}-${block.contentIndex}`,
          content: block.text,
          collapsed: false,
          ...(block.startTime !== undefined ? { startTime: block.startTime } : {}),
          ...(block.endTime !== undefined ? { endTime: block.endTime } : {}),
          contentIndex: block.contentIndex,
          ...(block.text === '' ? {} : { chunks: { chunks: [block.text], len: block.text.length } }),
        }))
      const inflightTools = (toolsByHost.get(key) ?? []).map((tool) => ({
        id: tool.toolCallId,
        toolName: 'tool',
        input: {},
        status: 'running' as const,
        // [thinking-time-fix F1/E13] 起点只从快照搬运（runtime 帧出站盖章的唯一事实源）；
        // [MF-C] ToolCall.startTime 已可选（桌面消费者守卫已齐，本注释原「可选化归 B3、
        // 补齐守卫后改真省略」的退役条件已满足）：旧 runtime 快照缺值 → 真省略——缺值省略
        // 口径禁产 0 假时间戳（0 会让无守卫下游算出 now−0 巨值计时）。
        ...(tool.startTime !== undefined ? { startTime: tool.startTime } : {}),
        ...(tool.outputTail === '' ? {} : { output: tool.outputTail }),
      }))
      result.set(key, {
        id: key,
        role: 'assistant',
        content: text,
        status: 'streaming',
        timestamp: timestampsByKey.get(key) ?? 0,
        ...(text === '' ? {} : { textChunks: { chunks: [text], len: text.length } }),
        ...(thinking.length > 0 ? { thinking } : {}),
        ...(inflightTools.length > 0 ? { toolCalls: inflightTools } : {}),
      })
    }
    return result
  }

  /**
   * [i2] filelog 模式进入收口（三进入点共用：快照整体替换 / prepend 基线 / 记录帧门控）：
   * 置位 fileLogMode——filelog 的确认路径走规则 2/3 按键收口，不派发 legacy effects。
   */
  function enterFileLogMode(_sessionId: string, st: SessionFoldState): void {
    st.fileLogMode = true
  }

  /**
   * 前插页消息收集：ordinal 缺失告警丢弃；case A（已有基线）按 windowStart 边界排除越界/迟到页，
   * case B（无基线）页只覆盖最旧确认之前的更早历史，只按已持有判重（case A/B 语义见
   * applyFileLogPrepend 注释）。
   */
  function collectPrependAdditions(
    sessionId: string,
    st: SessionFoldState,
    snapshot: HistorySnapshot,
    hasBaseline: boolean,
    windowStart: number,
  ): Map<number, Message> {
    const additions = new Map<number, Message>()
    for (const message of snapshot.messages) {
      if (message.ordinal === undefined) {
        console.warn('[chat] file-log prepend message missing ordinal', { sessionId, id: message.id })
        continue
      }
      if ((hasBaseline && message.ordinal >= windowStart) || st.persistent.has(message.ordinal)) continue
      additions.set(message.ordinal, { ...message })
    }
    return additions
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
    // case A（已有 pathVersion 基线）：windowStart = 既有窗口首序号，页消息必然更低，
    // ordinal 边界排除挡住越界/迟到页；case B（fileLogMode 已置位、尚无快照基线）：页只
    // 覆盖最旧确认之前的更早历史，与确认层 ordinal 空间不相交，页首 ordinal == 页自带
    // windowStartOrdinal——按边界排除会把整页丢弃，只按已持有判重。
    const hasBaseline = st.pathVersion !== undefined
    const windowStart = hasBaseline ? st.windowStartOrdinal : snapshot.windowStartOrdinal ?? 0
    const additions = collectPrependAdditions(sessionId, st, snapshot, hasBaseline, windowStart)
    for (const [ordinal, message] of additions) st.persistent.set(ordinal, message)
    // [E1 分层增量] 持久层键集/累积态随前插重建（冷路径全量，投影重算由脏位驱动）
    for (const message of additions.values()) st.persistentIds.set(message.piEntryId ?? message.id, message.ordinal!)
    rebuildSortedOrdinals(st)
    st.baseDirty = true
    rescanDerivedToolState(st)
    st.prefixOrdinals = [...st.persistent.keys()].filter((ordinal) => ordinal < windowStart).sort((a, b) => a - b)
    // filelog F15：prepend 先于首个快照到达时也建立 pathVersion/fileLogMode 基线——不落盘会让
    // 后续 hint 帧回退 legacy 分支、且下一次同 pathVersion 全量快照被误判 pathChanged 丢掉已前插页。
    st.pathVersion = incoming
    enterFileLogMode(sessionId, st) // [i2] 模式进入收口（F15 prepend 基线同点）
    st.windowStartOrdinal = windowStart
    rebuildFileLogProjection(sessionId, st)
    if (window) setHistoryWindow(sessionId, window)
    lruTouch(sessionId)
  }

  function reportSnapshotInconsistency(message: string): void {
    const error = new Error(message)
    if (isDevMode()) throw error
    console.warn(error.message)
  }

  function rejectStaleFileLogSnapshot(
    sessionId: string,
    st: SessionFoldState,
    incoming: PathVersion,
    watermark: number,
  ): boolean {
    const local = st.pathVersion
    if (local === undefined) return false
    if (incoming.instance === local.instance && incoming.n === local.n && watermark < st.watermark) {
      console.warn(
        `[chat] applySnapshot rejected stale snapshot sid=${sessionId} ` +
          `watermark=${watermark}<local=${st.watermark}`,
      )
      return true
    }
    if (incoming.instance === local.instance && incoming.n < local.n) {
      console.warn(`[chat] applySnapshot rejected older path version sid=${sessionId}`)
      return true
    }
    return false
  }

  function isSnapshotPathChanged(st: SessionFoldState, incoming: PathVersion): boolean {
    const local = st.pathVersion
    return local === undefined || incoming.instance !== local.instance || incoming.n > local.n
  }

  function minSnapshotOrdinal(messages: readonly Message[]): number | undefined {
    let minOrdinal: number | undefined
    for (const message of messages) {
      if (message.ordinal === undefined) continue
      if (minOrdinal === undefined || message.ordinal < minOrdinal) minOrdinal = message.ordinal
    }
    return minOrdinal
  }

  function resetSnapshotPathScopedState(st: SessionFoldState, incoming: PathVersion, pathChanged: boolean): void {
    if (pathChanged) st.prefixOrdinals = []
    if (st.pathVersion !== undefined && incoming.instance !== st.pathVersion.instance) {
      st.aliases.clear()
      st.closedBlocks.clear()
    }
    if (pathChanged) st.closedTools.clear()
  }

  function buildSnapshotPersistentMap(
    sessionId: string,
    st: SessionFoldState,
    snapshot: HistorySnapshot,
    pathChanged: boolean,
    windowStartOrdinal: number,
    watermark: number,
  ): Map<number, Message> {
    const persistent = new Map<number, Message>()
    if (!pathChanged) {
      for (const [ordinal, message] of st.persistent) {
        if (ordinal < windowStartOrdinal) persistent.set(ordinal, message)
      }
    }
    for (const message of snapshot.messages) {
      if (message.ordinal === undefined) {
        reportSnapshotInconsistency(`[chat] snapshot persistent message missing ordinal sid=${sessionId} id=${message.id}`)
        continue
      }
      if (persistent.has(message.ordinal)) {
        reportSnapshotInconsistency(`[chat] duplicate snapshot ordinal sid=${sessionId} ordinal=${message.ordinal}`)
        continue
      }
      // [thinking-time-fix F11/E21] 切回快照重建：runtime 文件重放产物无思考起止，按
      // piEntryId（回退 id）查本进程定稿记录并入（序位对齐）；无记录留缺省不伪造。
      const stored = joinFinalizedThinkingTimes({ ...message }, st.finalizedThinkingTimes.get(message.piEntryId ?? message.id))
      persistent.set(message.ordinal, stored)
      if (message.piEntryId !== undefined && message.id !== message.piEntryId) {
        st.aliases.set(message.piEntryId, message.id)
      }
    }
    for (const ordinal of persistent.keys()) {
      if (ordinal <= watermark) continue
      reportSnapshotInconsistency(`[chat] snapshot ordinal beyond watermark sid=${sessionId} ordinal=${ordinal}>${watermark}`)
      persistent.delete(ordinal)
    }
    return persistent
  }

  // closedTools 种子（filelog F04 修正）：只有「有 output」或「error」才足以证明工具已闭合。
  // 文件重放对未执行完的 toolCall 默认给 status:'completed'（无 output）——按旧判定会把
  // 切回时仍在运行的工具误标闭合，后续 tool_call_update 全被丢弃。
  function seedClosedToolsFromMessages(st: SessionFoldState, persistent: Map<number, Message>): void {
    for (const message of persistent.values()) {
      for (const tool of message.toolCalls ?? []) {
        if (tool.output !== undefined || tool.status === 'error') st.closedTools.add(tool.id)
      }
    }
  }

  function resolveSnapshotInflightState(inflight: InflightSnapshot): 'known-empty' | 'known-present' | 'unknown' {
    return inflight.state
      ?? ((inflight.blocks.length > 0 || inflight.tools.length > 0) ? 'known-present' : 'known-empty')
  }

  function applySnapshotInflightMessages(
    st: SessionFoldState,
    inflight: InflightSnapshot,
    state: 'known-empty' | 'known-present' | 'unknown',
  ): void {
    if (state === 'known-empty') st.inflightMessages.clear()
    else if (state === 'known-present') st.inflightMessages = materializeInflightSnapshot(inflight)
    // unknown：新 runtime 未见 message_start，本地在途层原样保留，turnInFlight 不复位。
  }

  function applySnapshotTurnInFlight(
    sessionId: string,
    state: 'known-empty' | 'known-present' | 'unknown',
  ): void {
    if (state === 'known-present') setTurnInFlight(sessionId, true)
    else if (state === 'known-empty') {
      // [chat-log filelog F-04] known-empty 只表达「runtime 已观察到 turn 终态（或从未见过
      // 回合开始）」——残留 pending 是待配对副本而非回合在途的事实。旧读法
      // `pending.size > 0` 会把幽灵 pending 翻成 isGenerating=true 且没有任何复位点
      // （确认帧不复位 turnInFlight，唯一复位点是下一个 turn_complete），切回一次即卡死。
      setTurnInFlight(sessionId, false)
    }
  }

  /** [filelog M2 规则 1 修订] 整体替换服务端已知的待确认层；本地乐观气泡按身份保留——
   *  已登记、未隐藏、未出现在新持久层 id 集 / 别名值集 / 新待确认层的旧气泡放回（消息体
   *  仍在旧待确认层）。编辑重发 / 排队气泡不再被重拉快照抹掉，直到其确认（规则 2 清登记）
   *  或同 key 定稿（规则 3 解除隐藏）到达。instance 变化（runtime 重启）清空登记。 */
  function applySnapshotPendingWithLocalBubbles(
    st: SessionFoldState,
    snapshot: HistorySnapshot,
    persistent: Map<number, Message>,
    instanceChanged: boolean,
  ): void {
    const oldPending = st.pending
    st.pending = new Map((snapshot.pending ?? []).map((message) => [message.id, { ...message }]))
    // [thinking-time-fix F11/PF-card02-1] 待确认层整体替换并入定稿记录（第 4 个重建点，
    // 与持久层重建 buildSnapshotPersistentMap 同机制）：message_end 已到（pendingEnd 已登记）
    // 而文件行确认帧未到的窗口内切走切回，快照 pending 段是文件重放产物（无思考起止），
    // 不 join 会丢待确认消息的思考时长。键双查：piEntryId（确认路径已迁移）→ id（live key，
    // pendingEnd 场景记录只有 live key 键）。无记录留缺省不伪造。
    for (const [pendingKey, message] of st.pending) {
      const times = st.finalizedThinkingTimes.get(message.piEntryId ?? message.id)
        ?? st.finalizedThinkingTimes.get(message.id)
      if (times === undefined) continue
      st.pending.set(pendingKey, joinFinalizedThinkingTimes(message, times))
    }
    st.pendingDirty = true // [E1] 待确认层整体替换 → 投影层标脏
    if (instanceChanged) {
      st.localUser.clear()
      st.pendingDirty = true
      return
    }
    const persistentIds = new Set([...persistent.values()].map((message) => message.id))
    const aliasValues = new Set(st.aliases.values())
    for (const [key, entry] of [...st.localUser]) {
      if (entry.masked) continue
      if (persistentIds.has(key) || aliasValues.has(key) || st.pending.has(key)) continue
      const body = oldPending.get(key)
      if (body === undefined) {
        st.localUser.delete(key) // 无体可放回：登记残留（理论不可达，防御清理）
        continue
      }
      st.pending.set(key, body)
    }
  }

  function applyFileLogSnapshot(sessionId: string, snapshot: HistorySnapshot, window?: HistoryWindow): void {
    const st = getFoldState(sessionId)
    if (snapshot.prepend === true) {
      applyFileLogPrepend(sessionId, st, snapshot, window)
      return
    }
    const incoming = snapshot.pathVersion
    if (incoming === undefined) {
      // 运行时契约（docs/chat-log-filelog/api.md）：快照恒携带 pathVersion。缺省 = 违约帧，
      // 整体拒绝（零状态变化，warn 可观测），不猜 instance。
      console.warn(`[chat] file-log snapshot missing pathVersion sid=${sessionId}`)
      return
    }
    const watermark = snapshot.watermark ?? 0
    if (rejectStaleFileLogSnapshot(sessionId, st, incoming, watermark)) return
    const pathChanged = isSnapshotPathChanged(st, incoming)
    // [filelog M2 规则 1 修订] instance 变化（runtime 重启）清空本地乐观气泡登记；同 instance
    // （允许 n 递增——活跃路径变更 / 断链）按登记放回未确认气泡。须在 reset 前 capture。
    const instanceChanged = st.pathVersion !== undefined && incoming.instance !== st.pathVersion.instance
    resetSnapshotPathScopedState(st, incoming, pathChanged)
    const windowStartOrdinal = snapshot.windowStartOrdinal
      ?? minSnapshotOrdinal(snapshot.messages)
      ?? (pathChanged ? 0 : st.windowStartOrdinal)
    const persistent = buildSnapshotPersistentMap(sessionId, st, snapshot, pathChanged, windowStartOrdinal, watermark)
    seedClosedToolsFromMessages(st, persistent)
    st.windowStartOrdinal = windowStartOrdinal
    st.prefixOrdinals = pathChanged ? [] : [...persistent.keys()].filter((ordinal) => ordinal < windowStartOrdinal).sort((a, b) => a - b)
    st.persistent = persistent
    // [E1 分层增量] 持久层整体替换：键集索引 / 累积态全量重建（冷路径），投影重算由脏位驱动
    st.persistentIds = new Map([...persistent].map(([ordinal, message]) => [message.piEntryId ?? message.id, ordinal]))
    rebuildSortedOrdinals(st)
    st.baseDirty = true
    applySnapshotPendingWithLocalBubbles(st, snapshot, persistent, instanceChanged)
    const inflight = snapshot.inflight ?? { state: 'known-empty', openMessages: [], blocks: [], tools: [] }
    const state = resolveSnapshotInflightState(inflight)
    applySnapshotInflightMessages(st, inflight, state)
    // 在途工具尾窗并入持久层宿主（须在 closedTools 种子之后：种子按 output 保守闭合，
    // 合并时对运行中 callId 撤销闭合）
    mergeInflightToolsIntoPersistent(st, inflight)
    // [E1] merge 改写了持久层消息的 toolCall 终态（output 尾窗/running 回置）——
    // 累积态按合并后持久层重算（mergeInflight 在种子之后、本点之前，顺序已保证）
    rescanDerivedToolState(st)
    // [filelog m3] 快照 persistent × 临时层互斥不再做内容扫描：文件行 × 待确认层互斥由
    // runtime 快照装配精确承担（tail-reader-snapshot computePendingExclusions）；快照
    // pending 段整体信任（规则 1），残余靠下一次快照整体替换清除。
    st.inflight = inflight
    st.pathVersion = incoming
    enterFileLogMode(sessionId, st) // [i2] 模式进入收口
    st.watermark = watermark
    // [chat-flow-v2 M3] 快照权威置入模型切换行基线（确认路径出行判据的初始值）
    st.lastModel = snapshot.lastModel
    st.notices = new Map((snapshot.notices ?? []).map((record) => [record.key, record]))
    st.fileChanges = new Map((snapshot.fileChanges ?? []).map((record) => [record.key, record]))
    applySnapshotTurnInFlight(sessionId, state)
    // [prune A2-5] 规则 1 整体替换后唯一的全量派发点（fileChanges 段换新表，消费方需要
    // 全量重投影）；其余重建一律走增量派发。
    rebuildFileLogProjection(sessionId, st, 'full') // PRUNE2-A2-5-INCREMENTAL-DISPATCH
    if (window) setHistoryWindow(sessionId, window)
    lruTouch(sessionId)
  }

  function removePendingAndInflight(st: SessionFoldState, key: string | undefined, entryId: string | undefined): boolean {
    // [E1/缺口⑤⑥] 返回是否真的删过临时层（幂等确认的零分配 no-op 判定基线）；删除
    // 发生即标 pendingDirty（投影残余清理依赖重建）。
    let changed = false
    if (key !== undefined) {
      if (st.pending.delete(key)) changed = true
      if (st.inflightMessages.delete(key)) changed = true
      // [filelog M2] 确认收口本地乐观气泡登记（幂等：重复确认走同一路径，登记不残留）
      if (st.localUser.delete(key)) changed = true
    }
    if (entryId !== undefined) {
      const alias = st.aliases.get(entryId)
      if (alias !== undefined) {
        if (st.pending.delete(alias)) changed = true
        if (st.inflightMessages.delete(alias)) changed = true
        if (st.localUser.delete(alias)) changed = true
      }
      for (const [pendingKey, message] of st.pending) {
        if (message.piEntryId === entryId) {
          st.pending.delete(pendingKey)
          st.localUser.delete(pendingKey)
          changed = true
        }
      }
      for (const [inflightKey, message] of st.inflightMessages) {
        if (message.piEntryId === entryId) {
          st.inflightMessages.delete(inflightKey)
          changed = true
        }
      }
    }
    if (changed) st.pendingDirty = true
    return changed
  }

  function readConfirmationIdentity(
    payload: Record<string, unknown>,
  ): { ordinal: number; entryId: string } | undefined {
    const ordinal = payload['ordinal']
    const entryId = payload['entryId']
    if (typeof ordinal !== 'number' || !Number.isInteger(ordinal) || ordinal < 0 || typeof entryId !== 'string') {
      return undefined
    }
    return { ordinal, entryId }
  }

  // [prune wave2 防御] 畸形确认帧形状守卫（波次 1 报告遗留第 1 条）：message 类 entry 在场
  // 但 message 缺失 / role 非字符串时，投影派生（applyEntry 读 message.role）会抛 TypeError
  // 并炸掉整条 route-inbound 链——显式丢弃 + warn（fail-visible），不进投影。非 message 类
  // entry（custom / bashExecution / model_change 等自有形状）不经此判定，照常投影。
  function hasMalformedMessageShape(rawEntry: unknown): boolean {
    if (!isRecord(rawEntry)) return false
    if (rawEntry['type'] !== 'message' && rawEntry['type'] !== undefined) return false
    return !isRecord(rawEntry['message']) || typeof rawEntry['message']['role'] !== 'string'
  }

  function recordClosedToolResult(st: SessionFoldState, rawEntry: unknown): void {
    if (!isRecord(rawEntry)) return
    const message = rawEntry['message']
    if (!isRecord(message)) return
    if (message['role'] !== 'toolResult' || typeof message['toolCallId'] !== 'string') return
    st.closedTools.add(message['toolCallId'])
  }

  /** bashExecution message entry 判定（role 判别单点；filelog executingBash 的清除锚，见 dmg-r1-1）。 */
  function isBashExecutionEntry(rawEntry: unknown): boolean {
    if (!isRecord(rawEntry)) return false
    const message = rawEntry['message']
    return isRecord(message) && message['role'] === 'bashExecution'
  }

  // 超阈值确认帧省略 entry（filelog F03/R3）：配对/确认先删临时层，随后无正文可落持久层，
  // 正文在下次快照前从投影消失。删层前捕获临时层正文，无 entry 时提升为持久层（保留 key、
  // 补 piEntryId/ordinal），正文不再凭空消失。
  function capturePromotedBody(
    st: SessionFoldState,
    key: string | undefined,
    aliasKeyBefore: string | undefined,
  ): Message | undefined {
    if (key !== undefined) {
      const body = st.pending.get(key) ?? st.inflightMessages.get(key)
      if (body !== undefined) return body
    }
    if (aliasKeyBefore === undefined) return undefined
    return st.pending.get(aliasKeyBefore) ?? st.inflightMessages.get(aliasKeyBefore)
  }

  function settleConfirmation(sessionId: string, st: SessionFoldState): void {
    rebuildFileLogProjection(sessionId, st)
  }

  function applyConfirmedEntry(
    sessionId: string,
    st: SessionFoldState,
    entry: unknown,
    key: string | undefined,
    ordinal: number,
    entryId: string,
    type: string | undefined,
    temporaryToolTimes: Map<string, { startTime?: number; endTime?: number }>,
  ): void {
    // [W1/E12 确认路径增量] 基线从 sortedOrdinals 直接展开（免全排序）；累积态跨确认
    // 增量维护（applyEntry copy-on-write 不 mutate 传入容器，record/mark 均产新引用）。
    const previous = orderedPersistentMessages(st)
    const state: ChatViewState = {
      messages: previous,
      orphanToolResults: [],
      deliveredToolResultIds: st.deliveredToolResultIds,
      lastAssistantWithToolCalls: st.lastAssistantWithToolCalls,
      // [chat-flow-v2 M3] 基线传入（首个 model_change 确认与基线比较出行）……
      ...(st.lastModel !== undefined && { lastModel: st.lastModel }),
    }
    const nextViewState = applyEntry(state, entry as PiEntry)
    // ……应用后回写（真实切换更新基线；首条只写基线不出行语义保持）
    st.lastModel = nextViewState.lastModel
    st.deliveredToolResultIds = nextViewState.deliveredToolResultIds
    st.lastAssistantWithToolCalls = nextViewState.lastAssistantWithToolCalls
    // [m1] 定向子代理气泡通道覆写 + closedTools 修正——条件展开保留未变消息原引用
    //（override 幂等原引用 + 无修正时零克隆，为下方 diff 写提供引用恒等信号）
    const derived = nextViewState.messages.map((message) => {
      const overridden = overrideSubagentDirectiveDisplay(message)
      if (overridden.toolCalls === undefined) return overridden
      let callsChanged = false
      const nextCalls = overridden.toolCalls.map((tool) => {
        if (st.closedTools.has(tool.id) && tool.status === 'running') {
          callsChanged = true
          return { ...tool, status: 'completed' as const }
        }
        return tool
      })
      return callsChanged ? { ...overridden, toolCalls: nextCalls } : overridden
    })
    // [thinking-time-fix F11/E21] 确认落持久层：applyEntry 重建的助手消息无思考起止，按
    // entryId / live key 查本进程定稿记录并入（序位对齐）。无记录时 join 返回原引用，
    // 下方 diff 写的引用恒等零写信号不受影响。
    const finalizedTimes = st.finalizedThinkingTimes.get(entryId)
      ?? (key !== undefined ? st.finalizedThinkingTimes.get(key) : undefined)
    const derivedWithTimes = finalizedTimes === undefined
      ? derived
      : derived.map((message) => message.piEntryId === entryId || (key !== undefined && message.id === key)
        ? joinFinalizedThinkingTimes(message, finalizedTimes)
        : message)
    // [thinking-time-fix F11/PF-card03-1] 工具帧戳起止回填：applyEntry 重建的 toolCall 起点
    // = assistant body.timestamp（更旧更粗），删层前捕获的帧戳（tool_call_start/end 盖章）
    // 是更新的事实，按 callId 并入（帧戳优先）。无捕获时零分配返回原引用，diff 写零写信号
    // 不受影响。
    const derivedWithAllTimes = joinTemporaryToolCallTimes(derivedWithTimes, temporaryToolTimes)
    // [W1/E12] diff 只写变化项：applyEntry copy-on-write 已保证未变消息保留原引用，
    // 引用相同即零写零克隆；只有真实变化的槽位才落 st.persistent（baseDirty 驱动投影
    // 局部重算）。替代旧「全表 flatMap 累积态 + 全表克隆覆写」。旧条目定位走持久层 id
    // 索引（persistentIds：diff 键 → ordinal）——不再每次确认建 O(N) 哈希（card-03/4）。
    const assignedOrdinals = new Set<number>()
    for (const message of derivedWithAllTimes) {
      const oldOrdinal = st.persistentIds.get(message.piEntryId ?? message.id)
      const old = oldOrdinal === undefined ? undefined : st.persistent.get(oldOrdinal)
      if (old !== undefined) {
        if (message !== old) {
          st.persistent.set(old.ordinal!, message.ordinal === old.ordinal ? message : { ...message, ordinal: old.ordinal })
          st.baseDirty = true
        }
        continue
      }
      if (assignedOrdinals.has(ordinal)) {
        console.warn('[chat] confirmation produced duplicate ordinal', { sessionId, ordinal, entryId, type })
        continue
      }
      const stored = { ...message, id: key ?? message.id, ordinal }
      st.persistent.set(ordinal, stored)
      st.persistentIds.set(stored.piEntryId ?? stored.id, ordinal)
      insertOrdinalSorted(st, ordinal)
      st.baseDirty = true
      assignedOrdinals.add(ordinal)
    }
  }

  /**
   * 确认帧删层前簿记（早退路径也必须完成，故先于幂等/窗口判定）：
   * live 思考起止登记 → 临时层工具帧戳捕获 → 超阈值正文捕获 → 删层 → 键别名登记 →
   * 定稿记录键迁移（live key → entryId）。
   */
  function prepareConfirmationLayers(
    st: SessionFoldState,
    entryId: string,
    key: string | undefined,
    aliasKeyBefore: string | undefined,
  ): ConfirmationLayerCapture {
    // [thinking-time-fix F11] 直接确认形态（配对 message_end 带 ordinal，未经待确认层）登记：
    // 在飞层随确认删除前登记 live 思考块起止——与 pendingEnd 登记同一事实的更晚到达点
    //（尾读器配对赢落盘竞速时 message_end 直接带 ordinal，pendingEnd 不执行）。幂等：
    // pendingEnd 已登记时同值覆写。
    if (key !== undefined) recordFinalizedThinkingTimes(st, key, st.inflightMessages.get(key))
    // [thinking-time-fix F11/PF-card03-1] 删层前捕获临时层工具帧戳起止（同 capturePromotedBody
    // 时点：删层后重建值会覆写，帧戳事实必须先离场）。
    const temporaryToolTimes = captureTemporaryToolCallTimes(st, entryId, key, aliasKeyBefore)
    const promotedBody = capturePromotedBody(st, key, aliasKeyBefore)
    const removedTemporary = removePendingAndInflight(st, key, entryId)
    // 键别名登记先于幂等早退（filelog F08）：序号已在持久层的重复确认也要登记 alias，
    // 否则后续快照改用 runtime alias 时同一 runtime 生命周期内消息 id 漂移。
    if (key !== undefined) st.aliases.set(entryId, key)
    // [thinking-time-fix F11] 定稿记录键迁移：live key 记录对确认 entryId 别名可见（快照
    // 重建按 piEntryId 查找）。同一数组引用，双键等价；无记录（直接确认）无操作。
    const liveTimesRecord = key !== undefined ? st.finalizedThinkingTimes.get(key) : undefined
    if (liveTimesRecord !== undefined && !st.finalizedThinkingTimes.has(entryId)) st.finalizedThinkingTimes.set(entryId, liveTimesRecord)
    return { temporaryToolTimes, promotedBody, removedTemporary }
  }

  /** 超阈值行正文提升（filelog F03/R3）：确认帧无 entry 时以删层前捕获的临时层正文落持久层。 */
  function persistPromotedBody(
    st: SessionFoldState,
    promotedBody: Message,
    key: string | undefined,
    entryId: string,
    ordinal: number,
  ): void {
    const promoted = {
      ...promotedBody,
      id: key ?? promotedBody.id,
      piEntryId: entryId,
      ordinal,
      status: 'complete' as const,
    }
    st.persistent.set(ordinal, promoted)
    // [E1] 持久层键集新增：索引/身份集同步 + 投影标脏
    st.persistentIds.set(promoted.piEntryId ?? promoted.id, ordinal)
    insertOrdinalSorted(st, ordinal)
    st.baseDirty = true
  }

  function applyFileLogConfirmation(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    const identity = readConfirmationIdentity(payload)
    if (identity === undefined) return
    const { ordinal, entryId } = identity
    const key = typeof payload['key'] === 'string' ? payload['key'] : undefined
    // key 契约（消息域重构）= runtime event-interpreter 从 user entry 尾部 marker 提取的
    // messageId（共享 extractMessageId 单源；assistant 帧沿用 interpreter live key）——与
    // appendUser 乐观气泡 id / 待确认层键 / segments sidecar 主键同源同值，命中即收口。
    const type = typeof payload['type'] === 'string' ? payload['type'] : undefined
    const rawEntry = payload['entry']
    if (hasMalformedMessageShape(rawEntry)) {
      console.warn('[chat] entry_appended with malformed message shape dropped', { sessionId, entryId, ordinal }) // PRUNE2-A2-5-SHAPE-GUARD
      return
    }
    recordClosedToolResult(st, rawEntry)
    const aliasKeyBefore = st.aliases.get(entryId)
    const { temporaryToolTimes, promotedBody, removedTemporary } = prepareConfirmationLayers(st, entryId, key, aliasKeyBefore)
    if (st.persistent.has(ordinal)) {
      // [缺口⑥] 重复确认幂等命中：仅当确实移除了临时层（投影残余需要清理）才重投影；
      // 否则零分配 no-op（removePendingAndInflight 未删任何项 = 状态零变化）。
      if (removedTemporary) settleConfirmation(sessionId, st)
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
      // 同缺口⑥：窗口外行只清待确认态——确实删过临时层才提交投影清理
      if (removedTemporary) settleConfirmation(sessionId, st)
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
    if (rawEntry !== undefined) {
      // [dmg-r1-1] filelog 的 bash 执行态清除点：bashExecution entry 的确认即终态落地。
      // 该帧（message.bashResult）在本分区不派发 legacy effects（其 effect 会构造同一
      // bashExecution entry 与文件确认双计，见 FILE_LOG_EFFECT_PASSTHROUGH_TYPES 注释），
      // 故 executingBash 的成对清点改挂确认路径；重复确认 / 窗口外行在上方已早退，重放
      // 历史确认不会误清正在执行的 spinner。
      if (isBashExecutionEntry(rawEntry)) clearExecutingBash(sessionId)
      applyConfirmedEntry(sessionId, st, rawEntry, key, ordinal, entryId, type, temporaryToolTimes)
    } else if (promotedBody !== undefined) {
      persistPromotedBody(st, promotedBody, key, entryId, ordinal)
    }
    st.watermark = Math.max(st.watermark, ordinal)
    settleConfirmation(sessionId, st)
  }

  function messageFromEntry(entry: PiEntry, key: string): Message | undefined {
    const message = applyEntry(createInitialChatViewState(), entry).messages[0]
    return message === undefined ? undefined : { ...message, id: key, status: 'complete' }
  }

  /**
   * [thinking-time-fix F11/PF-card03-1] 确认删层前捕获临时层副本的工具帧戳起止：pi 顺序
   * message_end → tool_execution_start/end 时（实装锚点 node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:352/385/418），tool_call_start/end 帧经 updatePendingToolCall
   * 落在待确认宿主上，文件行确认（entry_appended）从 entry 重建宿主时这些帧戳不在 entry
   * 里（assistant body 只带 timestamp）——不捕获即被重建值覆写（起点回退 assistant
   * timestamp、终点丢失），「旧值覆盖新值」。捕获与 capturePromotedBody 同宿主序（key 层
   * → alias 层），加 piEntryId 全表扫兜底（与 removePendingAndInflight 删层口径同构）。
   * 只收至少一个时刻有值的 call（纯缺值副本无回填价值）。
   */
  function captureTemporaryToolCallTimes(
    st: SessionFoldState,
    entryId: string,
    key: string | undefined,
    aliasKeyBefore: string | undefined,
  ): Map<string, { startTime?: number; endTime?: number }> {
    const times = new Map<string, { startTime?: number; endTime?: number }>()
    const collect = (message: Message | undefined): void => {
      if (message?.toolCalls === undefined) return
      for (const call of message.toolCalls) {
        if (call.startTime === undefined && call.endTime === undefined) continue
        times.set(call.id, {
          ...(call.startTime !== undefined ? { startTime: call.startTime } : {}),
          ...(call.endTime !== undefined ? { endTime: call.endTime } : {}),
        })
      }
    }
    if (key !== undefined) {
      collect(st.pending.get(key))
      collect(st.inflightMessages.get(key))
    }
    if (aliasKeyBefore !== undefined) {
      collect(st.pending.get(aliasKeyBefore))
      collect(st.inflightMessages.get(aliasKeyBefore))
    }
    for (const message of st.pending.values()) {
      if (message.piEntryId === entryId) collect(message)
    }
    for (const message of st.inflightMessages.values()) {
      if (message.piEntryId === entryId) collect(message)
    }
    return times
  }

  /** [thinking-time-fix F11/E21] 定稿记录登记：live 在飞消息的思考块起止按序位登记（任一块
   *  带时刻才登记——空记录无 join 价值，不占表）。 */
  function recordFinalizedThinkingTimes(st: SessionFoldState, key: string, liveMessage: Message | undefined): void {
    if (liveMessage?.thinking === undefined) return
    const times = liveMessage.thinking.map((block) => ({
      ...(block.startTime !== undefined ? { startTime: block.startTime } : {}),
      ...(block.endTime !== undefined ? { endTime: block.endTime } : {}),
    }))
    if (!times.some((t) => t.startTime !== undefined || t.endTime !== undefined)) return
    st.finalizedThinkingTimes.set(key, times)
  }

  /**
   * [thinking-time-fix F11/E21] 思考块起止 join（序位对齐，对齐 legacy finalized-rebuild 的
   * join 语义）：重建路径产出的思考块无时间字段（pi ThinkingContent 无时间——实装锚点
   * node_modules/@earendil-works/pi-ai/dist/types.d.ts:275-282），按序位并入
   * 本进程 live 期已盖章的起止；无记录 / 块数不齐时逐位缺省，不伪造。只并入思考块。
   * 无记录或无变化时返回原引用——确认路径的 diff 写以引用恒等为零写信号，不得破坏。
   */
  function joinFinalizedThinkingTimes(message: Message, times: Array<{ startTime?: number; endTime?: number }> | undefined): Message {
    if (times === undefined || message.thinking === undefined) return message
    let changed = false
    const thinking = message.thinking.map((block, index) => {
      const recorded = times[index]
      if (recorded === undefined) return block
      const startTime = block.startTime ?? recorded.startTime
      const endTime = block.endTime ?? recorded.endTime
      if (startTime === block.startTime && endTime === block.endTime) return block
      changed = true
      return {
        ...block,
        ...(startTime !== undefined ? { startTime } : {}),
        ...(endTime !== undefined ? { endTime } : {}),
      }
    })
    return changed ? { ...message, thinking } : message
  }

  /**
   * [thinking-time-fix F11/PF-card03-1] 工具帧戳起止 join（确认重建产物 ← 临时层捕获）：
   * 工具起止事实优先级单点声明见 packages/shared/src/pi-entry.ts durationMs 注释（帧戳 >
   * durationMs 回推 > assistant timestamp 估算）——本 join 即该优先级的「帧戳覆盖回推」
   * 一步：assistant entry 重算的 toolCall.startTime = body.timestamp（LLM 请求开始时刻，
   * 比真实执行起点早整段请求），帧戳是更准的事实，「旧值覆盖新值」的方向只能帧戳 → 重建；
   * 重建缺省（endTime 恒无）时补缺。toolResult 文件行确认的 durationMs 回推经
   * fillHostToolCall/deriveToolResultTimes 在本 join 之前已写入重建产物，本 join 以捕获
   * 帧戳覆盖；无捕获时回推值即最终值。无捕获 / 无变化返回原数组引用——确认路径 diff 写以
   * 引用恒等为零写信号，不得破坏。
   */
  function joinTemporaryToolCallTimes(
    messages: Message[],
    times: Map<string, { startTime?: number; endTime?: number }>,
  ): Message[] {
    if (times.size === 0) return messages
    let changed = false
    const next = messages.map((message) => {
      if (message.toolCalls === undefined) return message
      let callsChanged = false
      const toolCalls = message.toolCalls.map((call) => {
        const recorded = times.get(call.id)
        if (recorded === undefined) return call
        const startTime = recorded.startTime ?? call.startTime
        const endTime = recorded.endTime ?? call.endTime
        if (startTime === call.startTime && endTime === call.endTime) return call
        callsChanged = true
        return {
          ...call,
          ...(startTime !== undefined ? { startTime } : {}),
          ...(endTime !== undefined ? { endTime } : {}),
        }
      })
      if (!callsChanged) return message
      changed = true
      return { ...message, toolCalls }
    })
    return changed ? next : messages
  }

  /**
   * [thinking-time-fix MF-A] 文件行先确认（无 key entry_appended 先落持久层、无思考起止）
   * → 后到的 message_end 在身份守卫处早退。早退前补齐定稿三件事，否则该形态 F11 join
   * 整体失效：定稿瞬间起止消失，切回快照按 piEntryId 查记录也落空——
   * ① 别名登记（与确认路径同语义：身份守卫命中 = 同一 entry 的 live key 已知，filelog F08）；
   * ② 定稿记录键迁移（live key → piEntryId，切回快照按 piEntryId 查找可达）；
   * ③ join 持久层同 entryId 消息（定稿瞬间起止即时可见，E1 引用恒等零写信号不破坏）。
   * 无 live 记录（他进程产出 / 无思考块）时②③自然 no-op——不伪造，维持缺值省略。
   * 返回是否改写了持久层（供调用方决定投影提交）。
   */
  function joinPersistentFinalizedThinkingTimes(st: SessionFoldState, key: string, message: Message): boolean {
    const entryId = message.piEntryId
    if (entryId === undefined) return false
    if (st.aliases.get(entryId) !== key) st.aliases.set(entryId, key)
    const record = st.finalizedThinkingTimes.get(key)
    if (record === undefined) return false
    if (!st.finalizedThinkingTimes.has(entryId)) st.finalizedThinkingTimes.set(entryId, record)
    let joinedPersistent = false
    for (const [ordinal, persistentMessage] of st.persistent) {
      if (persistentMessage.piEntryId !== entryId) continue
      const joined = joinFinalizedThinkingTimes(persistentMessage, record)
      if (joined === persistentMessage) continue
      st.persistent.set(ordinal, joined)
      st.baseDirty = true // [E1] 持久层消息变更 → 投影标脏
      joinedPersistent = true
    }
    return joinedPersistent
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
    // [thinking-time-fix F11] 删层前登记 live 思考块起止（定稿瞬间不再丢失）；无 live 层
    //（直接定稿 / 他进程产出）无记录，后续重建留缺省。
    recordFinalizedThinkingTimes(st, key, st.inflightMessages.get(key))
    const removedInflight = st.inflightMessages.delete(key)
    const message = messageFromEntry(entry as PiEntry, key)
    if (message === undefined) {
      // [缺口⑤] 删过 inflight 但无正文可落：投影也必须提交清理残余在途气泡
      if (removedInflight) rebuildFileLogProjection(sessionId, st)
      return
    }
    // [thinking-time-fix F11] 定稿体并入 live 起止（序位对齐）：待确认层消息不再丢时刻。
    const joinedMessage = joinFinalizedThinkingTimes(message, st.finalizedThinkingTimes.get(key))
    // [filelog M1] 规则 3 同 key 到达 = 该消息的权威定稿体已至，解除本地乐观气泡 masked
    //（morph 后排队投递的送达定稿经本路径重新可见）
    // [filelog m3] 写入前身份守卫：无 key 确认先到（同 entry 已在持久层尾部窗口 / 别名已
    // 指向该 key）→ 不写第二份待确认副本（其确认帧可能无 key 可删）
    // [缺口⑤] 去重早退不吞投影提交：本帧已删过 inflight（规则 3 交接原子性——在途层
    // 残余必须随本帧清理），即使待确认副本因身份守卫不写，投影仍要随删层更新。
    if (pendingEndDuplicateByIdentity(st, key, joinedMessage)) {
      // [thinking-time-fix MF-A] 早退前补齐定稿三件事（别名登记 / 记录键迁移 / 持久层 join）
      // 抽到 joinPersistentFinalizedThinkingTimes，判据注释同该函数头。
      const joinedPersistent = joinPersistentFinalizedThinkingTimes(st, key, joinedMessage)
      if (removedInflight || joinedPersistent) rebuildFileLogProjection(sessionId, st)
      return
    }
    const localEntry = st.localUser.get(key)
    if (localEntry !== undefined) {
      localEntry.masked = false
      st.pendingDirty = true // masked 翻转影响投影过滤
    }
    st.pending.set(key, joinedMessage)
    st.pendingDirty = true
    rebuildFileLogProjection(sessionId, st)
  }

  function applyDeltaToInflight(sessionId: string, message: Message, delta: Delta, frameStamp: number | undefined): Message | undefined {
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
      // [缺口③] 新建 thinking 块首帧必须 from === 0（与 text 分支偏移门对称）：乱序
      // 首帧（from > 0）落地会产生无头截断正文，拒绝等权威全文（block_end/message_end）。
      if (delta.from !== 0) return undefined
      thinking.push({
        id: `th-${message.id}-${delta.contentIndex}`,
        content: delta.text,
        collapsed: false,
        // [thinking-time-fix F4] 起点取用序见 takeThinkingStartStamp（登记戳 → 帧戳 → 接收时刻）
        startTime: takeThinkingStartStamp(sessionId, delta.contentIndex, frameStamp),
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

  function applyProgressToInflight(sessionId: string, message: Message, progress: { contentIndex: number; bytes: number; chars: number }, frameStamp: number | undefined): Message {
    const thinking = [...(message.thinking ?? [])]
    const index = thinking.findIndex((block) => block.contentIndex === progress.contentIndex)
    if (index < 0) {
      thinking.push({
        id: `th-${message.id}-${progress.contentIndex}`,
        content: '',
        collapsed: false,
        // [thinking-time-fix F4] 起点取用序见 takeThinkingStartStamp（登记戳 → 帧戳 → 接收时刻）
        startTime: takeThinkingStartStamp(sessionId, progress.contentIndex, frameStamp),
        contentIndex: progress.contentIndex,
        progress: { bytes: progress.bytes, chars: progress.chars },
      })
      return { ...message, thinking }
    }
    thinking[index] = { ...thinking[index]!, progress: { bytes: progress.bytes, chars: progress.chars } }
    return { ...message, thinking }
  }

  function updateToolCallInMessage(
    message: Message,
    callId: string,
    update: (call: ToolCall) => ToolCall,
  ): Message | undefined {
    const index = message.toolCalls?.findIndex((call) => call.id === callId) ?? -1
    if (index < 0) return undefined
    const toolCalls = [...message.toolCalls!]
    toolCalls[index] = update(toolCalls[index]!)
    return { ...message, toolCalls }
  }

  function updateInflightToolCall(
    st: SessionFoldState,
    hostKey: string | undefined,
    callId: string,
    update: (call: ToolCall) => ToolCall,
  ): boolean {
    if (hostKey !== undefined) {
      const inflight = st.inflightMessages.get(hostKey)
      if (inflight === undefined) return false
      const next = updateToolCallInMessage(inflight, callId, update)
      if (next === undefined) return false
      st.inflightMessages.set(hostKey, next)
      return true
    }
    for (const [inflightKey, inflight] of st.inflightMessages) {
      const next = updateToolCallInMessage(inflight, callId, update)
      if (next === undefined) continue
      st.inflightMessages.set(inflightKey, next)
      return true
    }
    return false
  }

  function isToolHost(hostKey: string | undefined, message: Message): boolean {
    return hostKey === undefined || message.id === hostKey || message.piEntryId === hostKey
  }

  function updatePersistentToolCall(
    st: SessionFoldState,
    hostKey: string | undefined,
    callId: string,
    update: (call: ToolCall) => ToolCall,
  ): boolean {
    for (const [ordinal, message] of st.persistent) {
      if (!isToolHost(hostKey, message)) continue
      const next = updateToolCallInMessage(message, callId, update)
      if (next === undefined) continue
      st.persistent.set(ordinal, next)
      st.baseDirty = true // [E1] 持久层消息变更 → 投影标脏
      // hint 通道可能把 toolCall 推到终态（output 写入 / error）——同步已送达累积态，
      // 防下一条同 id toolResult 确认被 orphan 判定误追加（delivered 基线滞后）。
      for (const tool of next.toolCalls ?? []) {
        if (tool.status !== 'running' && tool.output !== undefined) st.deliveredToolResultIds.add(tool.id)
      }
      return true
    }
    return false
  }

  // 待确认层宿主（filelog F07）：无序号 message_end 已把宿主移入 pending 时，工具提示
  // 不能因「只查 inflight/persistent」而全部丢失。
  function updatePendingToolCall(
    st: SessionFoldState,
    hostKey: string | undefined,
    callId: string,
    update: (call: ToolCall) => ToolCall,
  ): boolean {
    for (const [pendingKey, message] of st.pending) {
      if (!isToolHost(hostKey, message)) continue
      const next = updateToolCallInMessage(message, callId, update)
      if (next === undefined) continue
      st.pending.set(pendingKey, next)
      st.pendingDirty = true // [E1] 待确认层消息变更 → 投影标脏
      return true
    }
    return false
  }

  function updateToolCall(
    st: SessionFoldState,
    hostKey: string | undefined,
    callId: string,
    update: (call: ToolCall) => ToolCall,
  ): boolean {
    return updateInflightToolCall(st, hostKey, callId, update)
      || updatePersistentToolCall(st, hostKey, callId, update)
      || updatePendingToolCall(st, hostKey, callId, update)
  }

  // key = live key（新契约）；messageId = 旧字段名（兼容期保留——runtime 双发或旧单发，
  // 两者读序不敏感，与 legacy effect 的读序一致）。
  function fileLogHintKey(payload: Record<string, unknown>): string | undefined {
    if (typeof payload['key'] === 'string' && payload['key'] !== '') return payload['key']
    if (typeof payload['messageId'] === 'string' && payload['messageId'] !== '') return payload['messageId']
    return undefined
  }

  function handleHintMessageStart(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>, key: string | undefined): void {
    // filelog F-06：message_start 的旁路状态清理与 legacy effect 同语义——file-log 模式
    // 下该帧只落到本分支，漏清会让 isPendingSend 整回合滞留 true、重试横幅挂满新流
    // 输出期（auto_retry_end 在 assistant message_end 才发）、自然终态守卫不复位。
    clearPendingSend(sessionId)
    resetNaturalTurnEnd(sessionId)
    retryStatesStore.delete(sessionId)
    if (key === undefined) return
    if (st.pending.has(key) || [...st.persistent.values()].some((message) => message.id === key)) return
    if (!st.inflightMessages.has(key)) {
      st.inflightMessages.set(key, {
        id: key,
        role: 'assistant',
        content: '',
        status: 'streaming',
        // [thinking-time-fix F4] 在飞气泡 timestamp 读帧出站盖章；缺戳回退接收时刻
        //（兼容回退，非主路径）——turn 耗时起点与行尾时钟同源于此值
        timestamp: typeof payload['timestamp'] === 'number' ? payload['timestamp'] : Date.now(),
        contentBlocks: [],
      })
    }
    setTurnInFlight(sessionId, true)
    rebuildFileLogProjection(sessionId, st)
  }

  function applyHintProgress(
    sessionId: string,
    st: SessionFoldState,
    progress: Array<{ key?: unknown; contentIndex?: unknown; bytes?: unknown; chars?: unknown }>,
    frameStamp: number | undefined,
  ): boolean {
    let changed = false
    for (const item of progress) {
      if (typeof item.key !== 'string' || typeof item.contentIndex !== 'number'
        || typeof item.bytes !== 'number' || typeof item.chars !== 'number') continue
      const message = st.inflightMessages.get(item.key)
      if (message === undefined) continue
      st.inflightMessages.set(item.key, applyProgressToInflight(sessionId, message, {
        contentIndex: item.contentIndex,
        bytes: item.bytes,
        chars: item.chars,
      }, frameStamp))
      changed = true
    }
    return changed
  }

  /** [H1 批内单次 join] text delta 追加：块链表首次展开 + 偏移门；偏移不匹配该条丢弃（与单条版同语义）。 */
  function appendBatchTextDelta(message: Message, delta: Delta, batch: DeltaBatchAccumulator): void {
    if (batch.textChunks === undefined) {
      batch.textChunks = message.textChunks ?? {
        chunks: message.content === '' ? [] : [message.content as string],
        len: typeof message.content === 'string' ? message.content.length : 0,
      }
    }
    if (batch.textChunks.len !== delta.from) return
    batch.textChunks = { chunks: [...batch.textChunks.chunks, delta.text], len: batch.textChunks.len + delta.text.length }
    batch.textTouched = true
  }

  /** [H1 批内单次 join] thinking delta 追加：同 contentIndex 续写累积态 / 新建块（from 门）/ 定位后首帧记入累积。 */
  function appendBatchThinkingDelta(
    sessionId: string,
    message: Message,
    delta: Delta,
    frameStamp: number | undefined,
    batch: DeltaBatchAccumulator,
  ): void {
    const acc = batch.thinkingAcc.get(delta.contentIndex)
    if (acc !== undefined) {
      if (acc.len !== delta.from) return
      acc.chunks.push(delta.text)
      acc.len += delta.text.length
      return
    }
    if (batch.thinking === undefined) batch.thinking = [...(message.thinking ?? [])]
    const thinking = batch.thinking
    const index = thinking.findIndex((block) => block.contentIndex === delta.contentIndex)
    if (index < 0) {
      // [缺口③] 新建 thinking 块首帧 from === 0 门（与 text 分支对称）
      if (delta.from !== 0) return
      const block = {
        id: `th-${message.id}-${delta.contentIndex}`,
        content: delta.text,
        collapsed: false,
        // [thinking-time-fix F4] 起点取用序见 takeThinkingStartStamp（登记戳 → 帧戳 → 接收时刻）
        startTime: takeThinkingStartStamp(sessionId, delta.contentIndex, frameStamp),
        contentIndex: delta.contentIndex,
        chunks: { chunks: [delta.text], len: delta.text.length },
      }
      thinking.push(block)
      batch.thinkingAcc.set(delta.contentIndex, { index: thinking.length - 1, chunks: [delta.text], len: delta.text.length })
      batch.thinkingTouched = true
      return
    }
    const block = thinking[index]!
    const chunks = block.chunks ?? { chunks: block.content === '' ? [] : [block.content], len: block.content.length }
    if (chunks.len !== delta.from) return
    batch.thinkingAcc.set(delta.contentIndex, { index, chunks: [...chunks.chunks, delta.text], len: chunks.len + delta.text.length })
    batch.thinkingTouched = true
  }

  /** 批尾单次合并：受影响 text / thinking 块各经 joinBlockChunks 重建 content；全 no-op 返回 undefined。 */
  function materializeDeltaBatch(message: Message, batch: DeltaBatchAccumulator): Message | undefined {
    if (!batch.textTouched && !batch.thinkingTouched) return undefined
    let result = message
    if (batch.textTouched) {
      // 批尾单次合并：joinBlockChunks 一次重建 content
      result = { ...result, content: joinBlockChunks(batch.textChunks!), textChunks: batch.textChunks! }
    }
    if (batch.thinkingTouched) {
      const arr = batch.thinking!
      for (const acc of batch.thinkingAcc.values()) {
        const blockChunks = { chunks: acc.chunks, len: acc.len }
        arr[acc.index] = { ...arr[acc.index]!, content: joinBlockChunks(blockChunks), chunks: blockChunks }
      }
      result = { ...result, thinking: arr }
    }
    return result
  }

  /**
   * [H1 批内单次 join] 批内多条 delta 累积：偏移门逐条判定（语义与单条版
   * applyDeltaToInflight 逐条一致），chunks 只追加不合并，批尾对受影响块单次
   * joinBlockChunks 重建 content。全 no-op（偏移不匹配 / 已闭合 / 新建块 from > 0）
   * 返回 undefined（调用方零 commitMessages 早退）。
   */
  function applyDeltaBatchToInflight(sessionId: string, message: Message, deltas: Delta[], frameStamp: number | undefined): Message | undefined {
    const batch: DeltaBatchAccumulator = {
      textChunks: undefined,
      textTouched: false,
      thinking: undefined,
      thinkingAcc: new Map(),
      thinkingTouched: false,
    }
    for (const delta of deltas) {
      if (delta.type === 'text') appendBatchTextDelta(message, delta, batch)
      else appendBatchThinkingDelta(sessionId, message, delta, frameStamp, batch)
    }
    return materializeDeltaBatch(message, batch)
  }

  function handleHintDeltaBatch(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    const deltas = Array.isArray(payload['deltas']) ? payload['deltas'] as Delta[] : []
    const progress = Array.isArray(payload['progress']) ? payload['progress'] as Array<{
      key?: unknown
      contentIndex?: unknown
      bytes?: unknown
      chars?: unknown
    }> : []
    // [thinking-time-fix F4] 合并帧出站盖章（拍尾 flush 时刻）：批内建块起点源
    const frameStamp = typeof payload['timestamp'] === 'number' ? payload['timestamp'] : undefined
    let changed = applyHintProgress(sessionId, st, progress, frameStamp)
    // [H1 批内单次 join] 批内 delta 按 key 聚合（保持顺序），逐消息单次累积合并；
    // [缺口④] closedBlocks 键含 type 维度（runtime 合并器已声明 thinking 与 text 即使
    // contentIndex 相同也不可混）。
    const deltasByKey = new Map<string, Delta[]>()
    for (const delta of deltas) {
      if (st.closedBlocks.has(`${delta.key}:${delta.type}:${delta.contentIndex}`)) continue
      if (!st.inflightMessages.has(delta.key)) continue
      const list = deltasByKey.get(delta.key)
      if (list !== undefined) list.push(delta)
      else deltasByKey.set(delta.key, [delta])
    }
    for (const [key, list] of deltasByKey) {
      const message = st.inflightMessages.get(key)
      if (message === undefined) continue
      const updated = applyDeltaBatchToInflight(sessionId, message, list, frameStamp)
      if (updated !== undefined) {
        st.inflightMessages.set(key, updated)
        changed = true
      }
    }
    // [H1] 批内全部 no-op（偏移不匹配 / 已闭合 / 空 deltas）时直接早退零 commitMessages
    if (!changed) return
    rebuildFileLogProjection(sessionId, st)
  }

  function handleHintTextDelta(
    sessionId: string,
    st: SessionFoldState,
    payload: Record<string, unknown>,
    key: string | undefined,
    type: 'text' | 'thinking',
  ): void {
    if (key === undefined) return
    const contentIndex = typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0
    // [缺口④] closedBlocks 键含 type 维度（thinking 与 text 同 contentIndex 互不串槽）
    if (st.closedBlocks.has(`${key}:${type}:${contentIndex}`)) return
    const message = st.inflightMessages.get(key)
    if (message === undefined) return
    const updated = applyDeltaToInflight(sessionId, message, {
      key,
      contentIndex,
      type,
      from: typeof payload['from'] === 'number' ? payload['from'] : 0,
      text: typeof payload['delta'] === 'string' ? payload['delta'] : '',
    }, typeof payload['timestamp'] === 'number' ? payload['timestamp'] : undefined)
    if (updated !== undefined) st.inflightMessages.set(key, updated)
    rebuildFileLogProjection(sessionId, st)
  }

  function handleHintBlockEnd(
    sessionId: string,
    st: SessionFoldState,
    payload: Record<string, unknown>,
    key: string | undefined,
  ): void {
    if (key === undefined) return
    const message = st.inflightMessages.get(key)
    if (message === undefined) return
    const contentIndex = typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0
    const text = typeof payload['text'] === 'string' ? payload['text'] : ''
    if (payload['type'] === 'thinking') {
      // [thinking-time-fix F1] 思考块 endTime = block_end 帧的出站盖章 timestamp（生产路径
      // 唯一 live 写点：thinking_end 帧在 filelog 分区被丢弃，闭合以本帧为准）。帧缺
      // timestamp（旧 runtime）留缺省，不回退当前时刻；已有 endTime 不覆写。
      const endTime = typeof payload['timestamp'] === 'number' ? payload['timestamp'] : undefined
      const thinking = (message.thinking ?? []).map((block) => block.contentIndex === contentIndex
        ? {
          ...block,
          content: text,
          chunks: { chunks: [text], len: text.length },
          ...(endTime !== undefined && block.endTime === undefined ? { endTime } : {}),
        }
        : block)
      st.inflightMessages.set(key, { ...message, thinking })
      // [thinking-time-fix F4] 块已闭合：起点登记条目随闭合删除（同 contentIndex 复用防陈旧）
      thinkingStartStamps.get(sessionId)?.delete(contentIndex)
    } else {
      st.inflightMessages.set(key, {
        ...message,
        content: text,
        textChunks: { chunks: [text], len: text.length },
      })
    }
    // [缺口④] closedBlocks 键含 type 维度（与 delta 通道同键法——块闭合记录与后续
    // 滞后 delta 的丢弃判定同维度，text/thinking 同 contentIndex 互不遮蔽）
    st.closedBlocks.add(`${key}:${payload['type'] === 'thinking' ? 'thinking' : 'text'}:${contentIndex}`)
    rebuildFileLogProjection(sessionId, st)
  }

  type ToolHintHost =
    | { layer: 'inflight'; message: Message }
    | { layer: 'persistent'; ordinal: number; message: Message }
    | { layer: 'pending'; key: string; message: Message }

  function findMessageEntryByHost<T>(entries: Iterable<[T, Message]>, hostKey: string): [T, Message] | undefined {
    for (const entry of entries) {
      if (entry[1].id === hostKey || entry[1].piEntryId === hostKey) return entry
    }
    return undefined
  }

  // 宿主查找顺序：inflight → persistent → pending（待确认层，filelog F07：宿主已随无序号
  // message_end 移入 pending 时工具照常挂载）
  function resolveToolHintHost(st: SessionFoldState, hostKey: string | undefined): ToolHintHost | undefined {
    if (hostKey === undefined) return undefined
    const inflight = st.inflightMessages.get(hostKey)
    if (inflight !== undefined) return { layer: 'inflight', message: inflight }
    const persistent = findMessageEntryByHost(st.persistent, hostKey)
    if (persistent !== undefined) return { layer: 'persistent', ordinal: persistent[0], message: persistent[1] }
    const pending = findMessageEntryByHost(st.pending, hostKey)
    return pending === undefined ? undefined : { layer: 'pending', key: pending[0], message: pending[1] }
  }

  function writeToolHintHost(st: SessionFoldState, host: ToolHintHost, toolCalls: ToolCall[]): void {
    if (host.layer === 'inflight') st.inflightMessages.set(host.message.id, { ...host.message, toolCalls })
    else if (host.layer === 'persistent') {
      st.persistent.set(host.ordinal, { ...host.message, toolCalls })
      st.baseDirty = true // [E1] 持久层消息变更 → 投影标脏
    } else {
      st.pending.set(host.key, { ...host.message, toolCalls })
      st.pendingDirty = true // [E1] 待确认层消息变更 → 投影标脏
    }
  }

  function handleHintToolCallStart(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    const entry = payload['entry'] as PiToolCallEntryForm | undefined
    if (entry === undefined || typeof entry.toolCallId !== 'string') return
    const hostKey = typeof payload['hostKey'] === 'string' ? payload['hostKey'] : entry.messageId
    const callId = entry.toolCallId
    if (st.closedTools.has(callId)) return
    const host = resolveToolHintHost(st, hostKey)
    if (host === undefined) return
    const existing = host.message.toolCalls?.find((call) => call.id === callId)
    if (existing !== undefined && (existing.output !== undefined || existing.status === 'error')) return
    const toolCalls = existing === undefined
      ? [...(host.message.toolCalls ?? []), {
        id: callId,
        toolName: entry.toolName,
        input: entry.arguments,
        status: 'running' as const,
        // [thinking-time-fix F4] 起点读帧出站盖章；缺戳回退接收时刻（兼容回退，非主路径）
        startTime: typeof payload['timestamp'] === 'number' ? payload['timestamp'] : Date.now(),
      }]
      : host.message.toolCalls!.map((call) => call.id === callId
        ? {
          ...call,
          toolName: entry.toolName,
          input: entry.arguments,
          status: 'running' as const,
          // [thinking-time-fix MF-B] pi 顺序 message_end → tool_execution_start（实装锚点
          // node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:352/385/418）：宿主已随定稿
          // 移入 pending / 持久层，toolCall.startTime = assistant body.timestamp（请求开始时刻，
          // 比真实执行起点早数秒）——此前只改 status 不写起点，运行中耗时含整段 LLM 请求。
          // 帧戳可用时覆写为 tool_call_start 帧戳（与新建分支同源）；缺戳保持现值不伪造。
          // 已闭合工具（有 output / error）在上方守卫早退，tool_call_end 之后行为不变。
          ...(typeof payload['timestamp'] === 'number' ? { startTime: payload['timestamp'] } : {}),
        }
        : call)
    writeToolHintHost(st, host, toolCalls)
    setTurnInFlight(sessionId, true)
    rebuildFileLogProjection(sessionId, st)
  }

  function handleHintToolCallUpdate(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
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
  }

  function toolCallOutputText(content: unknown): string | undefined {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return undefined
    return content
      .filter((part) => isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string')
      .map((part) => (part as { text: string }).text)
      .join('\n')
  }

  function handleHintToolCallEnd(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    const entry = payload['entry'] as PiMessageEntry | undefined
    const callId = entry?.message.toolCallId
    if (typeof callId !== 'string' || st.closedTools.has(callId)) return
    const hostKey = typeof payload['hostKey'] === 'string' ? payload['hostKey'] : undefined
    const output = toolCallOutputText(entry?.message.content)
    const updated = updateToolCall(st, hostKey, callId, (call) => ({
      ...call,
      status: entry?.message.isError === true ? 'error' as const : 'completed' as const,
      ...(output !== undefined ? { output } : {}),
      // [thinking-time-fix F4] 终点读帧出站盖章；缺戳回退接收时刻（兼容回退，非主路径）
      endTime: typeof payload['timestamp'] === 'number' ? payload['timestamp'] : Date.now(),
    }))
    if (!updated) return
    st.closedTools.add(callId)
    rebuildFileLogProjection(sessionId, st)
  }

  function handleHintTurnComplete(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    // [chat-flow-consistency willRetry 分层] willRetry=true 是 pi 自动重试的 attempt 级
    // 中间失败，回合仍在途——只清本 attempt 的在途气泡归属，回合级标记与在途层保持，
    // 与 legacy finalizeTurnEffect 的 willRetry 早退同判据（filelog F-07）。
    if (payload['willRetry'] === true) {
      rebuildFileLogProjection(sessionId, st)
      return
    }
    st.inflightMessages.clear()
    st.closedBlocks.clear()
    // [thinking-time-fix F4] 思考块起点登记随回合清空（残留条目会被下一回合同 contentIndex
    // 建块误取为陈旧起点）
    thinkingStartStamps.delete(sessionId)
    setTurnInFlight(sessionId, false)
    rebuildFileLogProjection(sessionId, st)
    // [dmg-r1-3] reason=aborted 派生 isInterrupted（design.md:90 契约），与 legacy
    // turnCompleteEffect（complete-streaming.ts:243）同判据；willRetry 早退分支不标记
    //（attempt 级终态回合仍在途）。挂末位 assistant、幂等；先重建后标记——重建按折叠
    // 簿记整体重排投影，先标记会被本函数出口的 commit 覆写。
    if (payload['reason'] === 'aborted') markLastAssistantInterrupted(messages, sessionId)
  }

  function handleHintNotice(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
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
  }

  function handleHintFileChanges(sessionId: string, st: SessionFoldState, payload: Record<string, unknown>): void {
    // 记录键取 key ?? messageId（fileLogHintKey）：生产帧历史形态只带 messageId
    //（event-interpreter sendDiffFileChanges），而记录身份与卡片挂载宿主同源，可互替。
    const recordKey = fileLogHintKey(payload)
    if (recordKey === undefined) return
    st.fileChanges.set(recordKey, {
      key: recordKey,
      status: (payload['changeSetStatus'] as FileChangeRecord['status'] | undefined) ?? 'accumulating',
      messageId: typeof payload['messageId'] === 'string' ? payload['messageId'] : recordKey,
      fileChanges: payload['fileChanges'] as FileChangeRecord['fileChanges'],
      isFullSet: payload['isFullSet'] === true,
    })
    st.dirtyFileChangeKeys.add(recordKey) // PRUNE2-A2-5-INCREMENTAL-DISPATCH
    rebuildFileLogProjection(sessionId, st)
  }

  function handleHintThinkingStart(sessionId: string, payload: Record<string, unknown>): void {
    // [thinking-time-fix F4] 登记思考块起点（runtime 出站盖章）：首个 delta / progress
    // 建块时经 takeThinkingStartStamp 取用，无登记回落建块帧 timestamp。帧缺戳（旧
    // runtime）不登记——缺省时不伪造起点。thinking_end 维持丢弃（闭合以 block_end 为准）。
    const stamp = typeof payload['timestamp'] === 'number' ? payload['timestamp'] : undefined
    if (stamp !== undefined) {
      recordThinkingStartStamp(sessionId, typeof payload['contentIndex'] === 'number' ? payload['contentIndex'] : 0, stamp)
    }
  }

  function applyFileLogHint(sessionId: string, st: SessionFoldState, frame: ServerMessage): void {
    const payload = frame.payload as Record<string, unknown>
    const key = fileLogHintKey(payload)
    switch (frame.type) {
      case 'message.message_start': return handleHintMessageStart(sessionId, st, payload, key)
      case 'message.delta_batch': return handleHintDeltaBatch(sessionId, st, payload)
      case 'message.text_delta': return handleHintTextDelta(sessionId, st, payload, key, 'text')
      case 'message.thinking_delta': return handleHintTextDelta(sessionId, st, payload, key, 'thinking')
      case 'message.thinking_start': return handleHintThinkingStart(sessionId, payload)
      case 'message.block_end': return handleHintBlockEnd(sessionId, st, payload, key)
      case 'message.tool_call_start': return handleHintToolCallStart(sessionId, st, payload)
      case 'message.tool_call_update': return handleHintToolCallUpdate(sessionId, st, payload)
      case 'message.tool_call_end': return handleHintToolCallEnd(sessionId, st, payload)
      case 'message.turn_complete': return handleHintTurnComplete(sessionId, st, payload)
      case 'message.notice': return handleHintNotice(sessionId, st, payload)
      case 'message.file_changes': return handleHintFileChanges(sessionId, st, payload)
      // [dmg-r1-2] changeSetInvalidated 是 session 级失效信号（git commit 后工作区 diff
      // 重置），不是单记录变更集：生产帧只有 {sessionId, reason}，hostKey 不可达
      //（git handler 发帧时无宿主消息上下文）。按记录 upsert 会退化成 messageId=sessionId
      // 的幽灵记录，既有卡片永不 superseded——直接走 changeset 控制器的 session 级失效。
      case 'message.changeSetInvalidated': return markChangeSetsSuperseded(sessionId)
      default: return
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
    // retryStates）、bash 执行态（bashStart/bashAborted 写 ephemeral executingBash）与错误
    // 气泡（message.error：finalizeSession + 无 streaming 实体时追加错误消息）都不产文件侧
    // 承载的消息项，路由给 effects 注册表不会与文件确认路径的投影重复。其余 live 专任帧
    //（customStart / bashResult 等，设计 §7）不产消息项或已由确认承载，维持 default no-op。
    if (FILE_LOG_EFFECT_PASSTHROUGH_TYPES.has(frame.type)) {
      dispatchMessageEventTo(sessionId, frame)
      return
    }
    applyFileLogHint(sessionId, st, frame)
  }

  /**
   * applySnapshotTo：快照应用入口，按分区模式分派：
   * - 带 pathVersion（filelog 契约，runtime 恒带）→ applyFileLogSnapshot（规则 1 整体替换，
   *   拒绝条件在函数内判定；notices / fileChanges 记录段随整体替换按序重投影）。
   * - 无 pathVersion（mock 传输 / 纯投影消费方的 plain 快照）→ 投影整体替换，不进折叠簿记
   *   （[HISTORICAL] 旧「epoch 0 文件直读快照」的 plain 语义——mock 模式与纯投影装配依赖它）。
   *   已在 filelog 模式的分区收到 plain 快照 = 运行时违约，拒绝（防两模式状态互踩）。
   */
  function applySnapshotTo(sessionId: string, snapshot: HistorySnapshot, window?: HistoryWindow): void {
    if (snapshot.pathVersion !== undefined) {
      applyFileLogSnapshot(sessionId, snapshot, window)
      return
    }
    if (foldStates.get(sessionId)?.fileLogMode === true || foldStates.get(sessionId)?.pathVersion !== undefined) {
      console.warn(`[chat] plain snapshot into file-log session rejected sid=${sessionId}`)
      return
    }
    // [filelog M2-c plain 对应物] 本地乐观气泡按身份保留（与 filelog 规则 1 修订同一语义）：
    // appendUser 登记的乐观提交（服务端未知的本地事实）不被基线拉取抹掉。按 messageId（气泡
    // id）精确身份放回（非内容匹配、无启发式合并——旧合并启发式语义不复活）。
    const prev = messages.value.get(sessionId)?.value ?? []
    const localRegistry = foldStates.get(sessionId)?.localUser
    const localBubbles = localRegistry === undefined
      ? []
      : [...localRegistry]
        .filter(([key, entry]) => !entry.masked && !snapshot.messages.some((m) => m.id === key))
        .map(([key]) => prev.find((m) => m.id === key))
        .filter((m): m is Message => m !== undefined)
    // [C1] 截断走缓存版（无 toolCalls 消息原引用透传，mock/纯投影分区的历史引用恒等）
    commitMessages(messages, sessionId, truncateToolOutputBatchCached([...snapshot.messages, ...localBubbles], mainProjectedCache))
    if (window) setHistoryWindow(sessionId, window)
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
   * [filelog M6] filelog 分支：目标优先在途层（st.inflightMessages.get(key)，key 空取在途层
   * 最后一条 assistant）——点开思考链前折叠状态块长 0，正文全量落成首个分块（len = 其长度），
   * 下一拍 runtime tracker 绝对偏移增量 from === len 自然续接；随后 rebuildFileLogProjection
   * 让重建不再覆盖刚拉的正文（旧实现只写投影数组，下一拍 handleHintDeltaBatch 用空折叠层
   * 重建即闪失）。不命中（块已 closedBlocks、宿主已进待确认层/持久层）忽略——确认 entry 与
   * block_end 是权威体，对持久层就地改正文违反 DESIGN §4「不允许对持久层消息任何就地修改」。
   *
   * 为什么不经 effects 注册表：本帧是 RPC **reply**（按 msg.id 路由），不是 push 帧——没有
   * seq、不经 route-inbound。store 方法是它在投影侧的唯一入口。
   */
  function applyBodySnapshot(sessionId: string, key: string, contentIndex: number, text: string): void {
    const st = foldStates.get(sessionId)
    if (st !== undefined && (st.fileLogMode === true || st.pathVersion !== undefined)) {
      const target = (key !== '' ? st.inflightMessages.get(key) : undefined)
        ?? [...st.inflightMessages.values()].reverse().find((m) => m.role === 'assistant')
      if (target === undefined) return
      const updated = applyThinkingBodySnapshot(target, contentIndex, text)
      if (updated === target) return
      st.inflightMessages.set(target.id, updated)
      rebuildFileLogProjection(sessionId, st)
      return
    }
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
   * applyRecord：帧应用唯一入口（文件即日志六条规则，docs/chat-log-filelog/design.md §4）。
   * 确认（entry_appended / 带 ordinal 的 message_end）进持久层；提示帧进在途层；
   * 提示帧白名单（auto_retry / bash 执行态）放行 legacy effects。旧记录门控机已随纪元
   * 退役——对话事实不再有缺口判定（文件只增），seq 只属传输簿记（client.ack）。
   */
  function applyRecord(sessionId: string, frame: ServerMessage): void {
    // [auto-retry-aggregate] legacy 转发帧（无 ordinal）：event-adapter 对 pi entry_appended
    // 的 entry 直通（pi 1.8.0 auto-retry 对 context_edit entry 发射事件），无文件序号概念——
    // 不得切 filelog 模式（filelog 折叠器只服务带 pathVersion 的分区），经 legacy effects
    // 消费（registry handler 只处理 context_edit 省略回填）。
    if (
      frame.type === 'message.entry_appended'
      && typeof (frame.payload as { ordinal?: unknown }).ordinal !== 'number'
      && foldStates.get(sessionId)?.fileLogMode !== true
    ) {
      dispatchMessageEventTo(sessionId, frame)
      return
    }
    const existing = foldStates.get(sessionId)
    if (existing?.fileLogMode === true || existing?.pathVersion !== undefined || frame.type === 'message.entry_appended'
      || (frame.type === 'message.message_end' && typeof (frame.payload as { ordinal?: unknown }).ordinal === 'number')) {
      const st = existing ?? getFoldState(sessionId)
      enterFileLogMode(sessionId, st) // [i2] 模式进入收口（记录帧门控进入点）
      applyFileLogRecord(sessionId, frame)
      return
    }
    // 非 filelog 分区（mock 传输 / 纯投影消费方）：帧照 legacy effects 直派发——
    // filelog 折叠器只服务带 pathVersion 的分区，模式不混跑。
    dispatchMessageEventTo(sessionId, frame)
  }

  /** message.* 帧单一出口：经 dispatchMessageEvent 查 effects/registry 执行全部副作用。 */
  function dispatchMessageEventTo(sessionId: string, msg: ServerMessage): void {
    dispatchMessageEvent(
      {
        messages,
        // [W3] retryStates 已迁 KeyedShallowMap，registry（禁改文件）消费形态 { value: Map }
        // 经兼容视图适配（其读写点全在事件 handler，非响应式路径）
        retryStates: keyedMapCompatRef(retryStatesStore),
        applyFileChanges,
        markChangeSetsSuperseded,
        finalizeSession,
        clearPendingSend,
        sealStreamingAssistants,
        appendUser,
        applyEntryFrame,
        // [消息域重构] 投递计数族已退役：ctx 无 inflight 读写口（registry 确认单分支不再计数）
        // [chat-log T-a2] 回合级在途置位（message_start）——复位统一走 finalizeSession
        setTurnInFlight,
      },
      sessionId,
      msg,
    )
  }

  /**
   * 注入历史（首入 session）——applySnapshot 薄壳（[chat-log T-a1]：合并启发式退役，首入 =
   * 规则 1 快照整体替换，分区为空时与旧整量替换行为逐字等价）。一次性守卫保留（重复 hydrate no-op）。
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
   * 判定 = 分区非空 + 变长 + 首条文件侧身份变化；首次填充（分区空）与等长刷新（重连对账）不触发。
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
   * 整体退役，历史刷新入口只剩「按水位替换」一条路径）。
   *
   * - 未 hydrate → 等价 hydrate（快照注入 + 标记 + [u4d] 窗口状态）
   * - 已 hydrate → 规则 1 快照整体替换（含水位回退拒绝）+ 头部前置 tick 判定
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

  /** 直接覆盖某 session 的消息（subagent 虚拟 session 用，不受 hydrated 检查；回流路径截断 AC-10/D9）。
   *  [C1] 截断走缓存版（无需截断的消息原引用透传——分区与调用方历史引用恒等）。 */
  function setMessages(sessionId: string, history: Message[]): void {
    // [prune-adversarial P-02-2] 分区重建写入口即重开灌流事实：解除 LRU 驱逐登记，
    // 后续 chunk 恢复正常写入（非虚拟键 / 未登记键 delete 幂等 no-op）
    clearEvictedVirtualKey(sessionId)
    commitMessages(messages, sessionId, truncateToolOutputBatchCached(history, mainProjectedCache))
  }

  /**
   * [subagent 历史注入] fetchAndInject 的 subagent 虚拟分区写入口：覆盖分区消息，并在
   * 该分区尚无 live reducer 累积态时把历史作为 reducer 初始态种入 entryStates。
   *
   * 为什么必须种进 reducer 缓冲：live entry 帧到达时 applySubagentEntries 以
   * `buf.state.messages`（reducer 派生视图）整体替换分区——若历史只经 setMessages 写
   * 进 messages 分区而 entryStates 无缓冲，下一条 live entry 会从空缓冲派生并整体覆盖
   * 已 fetch 的历史（「先 fetch 历史 → 再到达 live entry」丢历史缺陷）。种入后 live
   * entry 在历史基线上继续累积（toolResult 回填也经 lastAssistantWithToolCalls 配对
   * 命中历史中的末位带 toolCalls 消息）。
   *
   * 已存在非空 reducer 缓冲（live entry 先于 fetch 到达）时把历史基线并到缓冲头部
   * （历史为前、既有 live 消息按 id 去重追加），否则下一条 live entry 仍会用只有
   * 帧内消息的缓冲整体替换分区、丢掉刚 fetch 的历史。
   */
  /**
   * [subagent-live-stream-resync] 子代理消息稳定身份签名（review DG-1）：live entry 无 id
   *（reducer 派生 e<N>，apply-entry.ts deriveBaseId）与 reload 历史 id（pi uuid）不交集，
   * 按 message id 去重恒 miss → 重拉合并/迟到 live entry 会重复插入同一条消息。签名 =
   * role + 文本归一 + toolCall id 序，供 seedSubagentHistory 合并与 live entry 判重共用。
   */
  function subagentMessageSignature(message: Message): string {
    const content = message.content as unknown
    let text: string
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      text = content
        .map((b) =>
          b !== null && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
            ? (b as { text: string }).text
            : JSON.stringify(b),
        )
        .join('')
    } else if (content !== null && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
      text = (content as { text: string }).text
    } else {
      text = JSON.stringify(content ?? '')
    }
    const toolIds = (message.toolCalls ?? []).map((tc) => tc.id).join(',')
    return `${message.role}|${text}|${toolIds}`
  }

  function seedSubagentHistory(sessionId: string, history: Message[]): void {
    clearEvictedVirtualKey(sessionId)
    const prev = messages.value.get(sessionId)?.value ?? []
    const historyIds = new Set(history.map((m) => m.id))
    const historySigs = new Set(history.map((m) => subagentMessageSignature(m)))
    // [resync merge] 历史快照不含未定稿消息：在途 streaming 实体（chunk delta 累积，只活在
    // messages 分区、不在 entryStates 缓冲）整表回写时必须保留，否则正在流的正文被抹掉、
    // 下一条 delta 从尾字符重新起头（review BL-1）。
    const streamingTail = prev.filter(
      (m) =>
        m.role === 'assistant' &&
        m.status === 'streaming' &&
        !historyIds.has(m.id) &&
        !historySigs.has(subagentMessageSignature(m)),
    )
    const merged = streamingTail.length > 0 ? [...history, ...streamingTail] : history
    commitMessages(messages, sessionId, truncateToolOutputBatchCached(merged, mainProjectedCache))
    const existing = entryStates.get(sessionId)
    if (existing === undefined || existing.state.messages.length === 0) {
      entryStates.set(sessionId, createChatViewStateBuffer(historySeedState(history)))
      return
    }
    const seeded = historySeedState(history)
    const seen = new Set(seeded.messages.map((message) => message.id))
    const seenSigs = new Set(seeded.messages.map((message) => subagentMessageSignature(message)))
    for (const message of existing.state.messages) {
      if (seen.has(message.id)) continue
      const sig = subagentMessageSignature(message)
      // live entry 无 id（派生 e<N>）与历史 uuid 不交集：按内容签名判重（review DG-1）。
      if (seenSigs.has(sig)) continue
      seen.add(message.id)
      seenSigs.add(sig)
      seeded.messages.push(message)
    }
    for (const toolCallId of existing.state.deliveredToolResultIds) {
      seeded.deliveredToolResultIds.add(toolCallId)
    }
    seeded.lastAssistantWithToolCalls = lastAssistantWithToolCallsIndex(seeded.messages)
    if (existing.state.lastModel !== undefined) seeded.lastModel = existing.state.lastModel
    entryStates.set(sessionId, createChatViewStateBuffer(seeded))
  }

  /** 历史消息 → reducer 初始态（seedSubagentHistory 用）：只回填 reducer 派生需要的
   * 簿记（已投递 toolResult / 末位带 toolCalls 消息下标 / 末次生效模型基线）。 */
  function historySeedState(history: Message[]): ChatViewState {
    const deliveredToolResultIds = new Set<string>()
    let lastAssistantWithToolCalls = -1
    let lastModel: ChatViewState['lastModel']
    for (let index = 0; index < history.length; index++) {
      const message = history[index]!
      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        lastAssistantWithToolCalls = index
        for (const toolCall of message.toolCalls) {
          // 已有输出的 toolCall 记为已投递（重复 toolResult 帧幂等 no-op）；无输出
          // （fetch 时刻仍在执行的工具）不记，让后续 live toolResult 能回填。
          if (toolCall.output !== undefined) deliveredToolResultIds.add(toolCall.id)
        }
      }
      if (message.modelSwitch !== undefined) {
        lastModel = {
          provider: message.modelSwitch.provider ?? '',
          modelId: message.modelSwitch.modelId,
        }
      }
    }
    return {
      messages: [...history],
      orphanToolResults: [],
      deliveredToolResultIds,
      lastAssistantWithToolCalls,
      ...(lastModel !== undefined ? { lastModel } : {}),
    }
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
    prependHistoryMut(messages, sessionId, truncateToolOutputBatchCached(fullHistory, mainProjectedCache))
  }

  /**
   * 追加 user 消息（Segment[]，ADR-0043）。id 必填 = runtime 受理回执的 messageId（消息域
   * 重构后领域 id 单一源 = runtime，客户端不再发号）——气泡 id、待确认层键、segments sidecar
   * 主键与 filelog 确认 key（message_end 的 marker 提取值）四者同源同值，确认收口与撤回
   * 定位靠同 id 精确匹配。
   *
   * [W2 fix-chat-flow-order D6 → 后修 overlay-only] 消息形态从 user message entry 派生（形态
   * 对照 apply-entry user 分支——segments 原样放 message.content，applyEntry 空态派生），但
   * **不喂 reducer**：reducer 的 user entry 唯一来源 = 真实 message_end(user) 帧（乐观
   * entry 也喂会双计，W22 等价性测试捕获）。调用方：统一提交的乐观气泡（受理回执后）与
   * 确认链「无气泡则 append」臂（effects/user-delivery confirmDeliveryOnMessageEnd）。
   *
   * overlay content 覆写回原 segments：entry 反解 content 是纯文本窄化
   *（skill/file/mention/image badge 不可从 entry 重放推导——重开侧由 segments sidecar
   * 按 messageId 回填，textToSegments 已知限制），live 渲染层必须保留原始 segments；
   * 引用原样透传。
   * piEntryId 同点剥除（见实现内注释：客户端 entry id 非真实 pi entry id，防 fork 误定位）。
   */
  function appendUser(sessionId: string, segments: Segment[], id: string): string {
    const entry: PiMessageEntry = {
      type: 'message',
      id,
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: segments, timestamp: Date.now() },
    }
    // [W2 后修] overlay-only：不喂 reducer（applyEntryFrame）。reducer 的 user entry 唯一来源 =
    // 真实 message_end(user) 帧（权威、marker 提取 messageId 派生 id，与重放天然同构——live≡reload
    // 对 user 类型经权威帧成立）。乐观 entry 若也喂 reducer，同一条 user 消息双计（W22 等
    // 价性测试捕获）。
    // ref 消息形态仍从 entry 派生（与 replay 产物同构的构造保证），id = 入参 messageId。
    // piEntryId 剥除：reducer 会把 entry.id 回填为 piEntryId，但乐观 entry 的 id 是 runtime
    // messageId 非真实 pi entry id——带着假值会改变 fork 截断行为（useForkActions
    // 按 piEntryId 精确定位，原直插路径无此字段走 timestamp+role JSONL 匹配兜底）。
    const derived = applyEntry(createInitialChatViewState(), entry)
    const { piEntryId: _clientEntryId, ...derivedMsg } = derived.messages[derived.messages.length - 1]!
    const foldState = foldStates.get(sessionId)
    if (foldState?.pathVersion !== undefined) {
      // [filelog M2-d 按键守卫] key 已在持久层 id 集 / 别名值集 / 待确认层 = 该消息已被服务端
      // 事实覆盖（「受理回执晚于确认」形态）——不加气泡不登记，投影不动。
      if (!isLocalUserKeyKnown(foldState, derivedMsg.id)) {
        foldState.pending.set(derivedMsg.id, { ...derivedMsg, content: segments })
        foldState.localUser.set(derivedMsg.id, { masked: false })
        foldState.pendingDirty = true // [E1] 乐观气泡入待确认层 → 投影标脏
        rebuildFileLogProjection(sessionId, foldState)
      }
      return derivedMsg.id
    }
    const prev = messages.value.get(sessionId)?.value ?? []
    commitMessages(messages, sessionId, [...prev, { ...derivedMsg, content: segments }])
    // [filelog M2-c plain 对应物] plain 分支同样登记（foldState 惰性建；fileLogMode/pathVersion
    // 不置位，分区模式判定不受影响）——基线拉取按身份保留该乐观气泡（见 applySnapshotTo）。
    const plainFold = getFoldState(sessionId)
    plainFold.localUser.set(derivedMsg.id, { masked: false })
    return derivedMsg.id
  }

  /**
   * [filelog M2-d] 本地乐观按键守卫谓词：key 与文件侧事实（持久层 id / 别名登记 / 待确认层）
   * 任一命中即「服务端已知该消息」，乐观气泡不再重复呈现。
   */
  function isLocalUserKeyKnown(st: SessionFoldState, key: string): boolean {
    if (st.pending.has(key)) return true
    for (const message of st.persistent.values()) {
      if (message.id === key) return true
    }
    for (const aliasKey of st.aliases.values()) {
      if (aliasKey === key) return true
    }
    return false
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

  /**
   * [review DG-1] 无 id 的 live entry 是否已以另一 id 空间（history uuid）存在于缓冲区：
   * 用 applyEntry 在空态派生候选消息，再与 buffer 现有消息按 subagentMessageSignature
   * 判重。命中 = 同一逻辑消息已在（重拉种子），跳过 feed 防重复。
   */
  function isDuplicateLiveSubagentEntry(virtualId: string, entry: PiEntry): boolean {
    const buf = entryStates.get(virtualId)
    if (buf === undefined || buf.state.messages.length === 0) return false
    const derived = applyEntry(createInitialChatViewState(), entry).messages
    const candidate = derived[derived.length - 1]
    if (candidate === undefined) return false
    const sig = subagentMessageSignature(candidate)
    return buf.state.messages.some((m) => subagentMessageSignature(m) === sig)
  }

  function applySubagentEntries(virtualId: string, entries: Array<PiEntry | PiToolCallEntryForm>): void {
    // [prune-adversarial P-02-2] 重开灌流（access 拉取回填）即解除 LRU 驱逐登记：被驱逐
    // 分区重新驻留，后续 chunk 恢复正常写入（未登记键 delete 幂等 no-op）
    clearEvictedVirtualKey(virtualId)
    // PiEntry 先喂 reducer（fold 顺序敏感：assistant 定稿 → toolResult 的窗口配对回填依赖顺序）
    for (const entry of entries) {
      if (entry.type === 'toolCall') continue
      // [review DG-1] 无 id 的 live entry 与历史 uuid 消息按内容签名判重，防 resync
      // 重拉与迟到 live entry 叠加产生重复 assistant 消息。
      if (entry.type === 'message' && entry.id === undefined && isDuplicateLiveSubagentEntry(virtualId, entry)) continue
      applyEntryFrame(virtualId, entry)
    }
    // 基线派生视图（无 PiEntry 的纯 toolCall 帧不触发派生视图——分区保持，overlay 直接操作 ref）。
    // 已生成过派生视图的消息引用直接复用上次产物（reducer 不截断、历史 toolCall 原文 MB 级时
    // 每帧全量重编码是派生视图热开销），无需截断的消息原引用透传（E17 修订后无浅拷贝）。
    // buffer.state 活容器在此同步消费（紧随上方 feed，不跨帧持有数组引用）；
    // truncateToolOutputBatchCached 恒返回新数组，活数组不出本表达式
    const buf = entryStates.get(virtualId)
    if (buf) {
      commitMessages(messages, virtualId, truncateToolOutputBatchCached(buf.state.messages, subagentProjectedCache))
      touchVirtualPartitionForLru(virtualId)
    }
    // toolCall overlay 后置：基于派生视图后分区操作，保证挂载目标是基线末位 assistant
    for (const form of entries) {
      if (form.type !== 'toolCall') continue
      const prev = messages.value.get(virtualId)?.value ?? []
      commitMessages(messages, virtualId, attachRunningToolCall(prev, form))
      touchVirtualPartitionForLru(virtualId)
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
        || retryStatesStore.has(sid)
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
    // [dmg-r1-3] 回合中段（assistant 已 message_end、工具执行 / 消息间隙）命中本分支时
    // 没有 streaming 实体可走 finalizeSession，但回合级在途标记仍为 true——进程退出 /
    // error envelope 后必须在本分支同样复位，否则 isGenerating 永久 true（LRU 豁免 +
    // 停止按钮错误态）直到下一张 known-empty 快照。setTurnInFlight 幂等，legacy 路径
    // （非 filelog）的 finalizeSession 已有同一复位点，重复调用 no-op。
    setTurnInFlight(sessionId, false)
  }

  /**
   * 指定 session 是否正在压缩上下文（#6）。
   * [u5b / D1] occupancy 派生（compacting 维度）——单一来源（session.occupancy 帧驱动，
   * [HISTORICAL] setCompacting 双轨通路退役：u3 前 session.compacting/compacted 事件直写
   * membership Set，P3 双轨收敛后由 occupancy state topic 承担 membership + session.compacting
   * 事件只承载浮层 reason 文案源）。
   */
  function isCompacting(sessionId: string): boolean {
    return occupanciesStore.get(sessionId)?.compacting === true
  }

  /**
   * [chat-flow-consistency §6 裁决表「状态机｜交接在途状态归属」行] handingOff 派生读口（occupancy 第四维，与 isCompacting
   * 同型对称）——原 createHandoffController/handingOffSessions Set 平行存储已退役，membership
   * 唯一来源 = session.occupancy 帧（handoff-service 经转移原语置位/复位）。
   */
  function isHandingOff(sessionId: string): boolean {
    return occupanciesStore.get(sessionId)?.handingOff === true
  }

  /**
   * [u5b / D1] 写入 occupancy 派生视图（session.occupancy 帧驱动；useChat ensureStreamSubscription
   * handler 消费 live 广播与 stateSnapshot 回放同一入口——重连/切回自动恢复，G4）。
   * 整体替换该 sid 分区（帧是全量四维快照 turn/compacting/bash/handingOff，非 patch）。
   */
  function setOccupancy(sessionId: string, occupancy: SessionOccupancyState): void {
    occupanciesStore.set(sessionId, occupancy)
  }

  /** [u5b / D1] 删除 occupancy 分区（断连收尾 clearIndependentTransient / disposeSession）。
   *  删除后派生回落全 idle；重连后 stateSnapshot 回放恢复真实值。 */
  function clearOccupancy(sessionId: string): void {
    occupanciesStore.delete(sessionId)
  }

  /**
   * [u5b / D1] sessionPhase —— occupancy 派生视图读口（P4 ActivityStrip / 发送位形态与
   * 角标 / Alt+⏎ 分流的单一数据源；语义命名面向消费方）。无记录（未收到任何帧 /
   * 已断连收尾）= 全 idle 缺省。原 getOccupancy 读口已删（生产外部消费 0，同值双读口收敛本口）。
   * [W3] 单键读：只 track 该 sid 槽位，A 会话 occupancy 帧零触发 B 会话派生。
   */
  function sessionPhase(sessionId: string): SessionOccupancyState {
    return occupanciesStore.get(sessionId) ?? { turn: 'idle', compacting: false, bash: false }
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
    // [m1] filelog 分区停用 overlay：确认路径已派生可见行（overrideSubagentDirectiveDisplay
    // 单点），overlay 只写投影会被折叠重建抹掉（本函数在此前正是 m1 的根因载体）。
    // legacy/mock 分区保留 overlay 载体（U2c 契约不动——live 通道派生仍隐藏）。
    const st = foldStates.get(sessionId)
    if (st !== undefined && (st.fileLogMode === true || st.pathVersion !== undefined)) return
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

  /**
   * [filelog M1] 本地乐观气泡移除（truncateFrom 的 filelog 分区语义载体；取消臂 delete 形态）：
   * - filelog 分区：命中本地乐观气泡（localUser 登记）→ mode='mask'（缺省）置 masked：正文
   *   留待确认层，供超阈值正文提升（capturePromotedBody）与规则 3 同 key 到达解除；
   *   mode='delete' 真删（含登记与待确认层正文）——撤回取消臂用。待确认层或在途层按 id /
   *   piEntryId 命中的非本地项删除；持久层零改动（规则 1：持久层只由快照改写）；有变化才
   *   重建投影（幂等：不命中 no-op）。
   * - plain 分区（mock 传输 / 纯投影消费方）：气泡住投影数组——按 id 移除该条 + 清本地登记
   *   （无折叠簿记，不做折叠重建——plain 投影不含折叠层，误重建会清空分区）。
   */
  /** 按 id / piEntryId 双身份命中即从层中删除（返回是否有变化）。待确认层与在途层共用
   *  同一命中语义（removeLocalUserMessage 的两层扫描单点）。 */
  function deleteByIdentityFrom(layer: Map<string, Message>, messageId: string): boolean {
    let changed = false
    for (const [key, message] of [...layer]) {
      if (message.id === messageId || (message.piEntryId !== undefined && message.piEntryId === messageId)) {
        layer.delete(key)
        changed = true
      }
    }
    return changed
  }

  function removeLocalUserMessage(sessionId: string, messageId: string, mode: 'mask' | 'delete' = 'mask'): void {
    const st = foldStates.get(sessionId)
    const filelog = st !== undefined && (st.fileLogMode === true || st.pathVersion !== undefined)
    if (!filelog) {
      const prev = messages.value.get(sessionId)?.value ?? []
      const idx = prev.findIndex((m) => m.id === messageId)
      if (idx >= 0) commitMessages(messages, sessionId, prev.filter((_, i) => i !== idx))
      if (st !== undefined) st.localUser.delete(messageId)
      return
    }
    let localRemoved = false
    const localEntry = st.localUser.get(messageId)
    if (localEntry !== undefined) {
      if (mode === 'mask') {
        localEntry.masked = true
        st.pendingDirty = true // [E1] masked 翻转影响投影过滤
      } else {
        st.localUser.delete(messageId)
        st.pending.delete(messageId)
        st.pendingDirty = true // [E1] 待确认层删除 → 投影标脏
      }
      localRemoved = true
    }
    const removedPending = deleteByIdentityFrom(st.pending, messageId)
    const removedInflight = deleteByIdentityFrom(st.inflightMessages, messageId)
    if (removedPending) st.pendingDirty = true
    if (localRemoved || removedPending || removedInflight) rebuildFileLogProjection(sessionId, st)
  }

  /** 截断 session 消息到 messageId（编辑重发用）。filelog 分区转调本地乐观气泡移除
   *  （[filelog M1]：只作用待确认/在途层，持久层零改动，调用方签名不变）；其余分区委托
   *  chat-mutations.truncateMessagesFrom（按投影下标含尾截断，legacy 语义不变）。 */
  const truncateFrom = (sessionId: string, messageId: string, inclusive: boolean): void => {
    const st = foldStates.get(sessionId)
    if (st?.fileLogMode === true || st?.pathVersion !== undefined) {
      removeLocalUserMessage(sessionId, messageId)
      return
    }
    truncateMessagesFrom(messages, sessionId, messageId, inclusive)
  }

  /** 清理指定 session 的全部 per-session 状态（deleteSession 调用，S3）：Map 分区
   * messages/retryStates/compactingReasons/occupancies/historyWindows/submitSeqs + Set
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
    const mapRefs: { value: Map<string, unknown> }[] = [messages, compactingReasons, historyWindows, submitSeqs, baselinePrependTicks, turnInFlight]
    const setRefs: { value: Set<string> }[] = [hydrated, pendingSend, failedHistory, respawnPending]
    for (const ref of mapRefs) {
      if (ref.value.has(sessionId)) {
        const next = new Map(ref.value)
        next.delete(sessionId)
        ref.value = next
      }
    }
    // [W3] occupancies / retryStates 已迁 KeyedShallowMap（非 Map ref 形态）——单键 delete
    // 摘分区（无记录时幂等 no-op，不推进键集）。
    occupanciesStore.delete(sessionId)
    retryStatesStore.delete(sessionId)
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
    // [thinking-time-fix F4] thinking_start 登记戳同点清理（与 foldStates 同生命周期）
    thinkingStartStamps.delete(sessionId)
    // [D3 closure] executingBash ephemeral 分区同点清理（bash-effects 模块级 Map 挂接本
    // 编排——session 删除无残留；形态定案理由见 bash-effects.ts 文件头注释）
    clearExecutingBash(sessionId)
    // [fix-chat-flow-stuck C-3] 回合终态竞态标记同点清理（effects/registry 模块级 Set，
    // 与 executingBash 同编排清理范式）
    clearNaturalTurnEndSeen(sessionId)
    // [prune-review R6] 虚拟分区驱逐登记随会话删除同点清理：登记是模块级（跨 store 实例），
    // 不清则同 id 重建会话的首条 chunk 被「已驱逐」守卫吞掉（分区永不重建）。本键自身 +
    // 名下 subagent:<sid>:* 虚拟键一并清。
    clearEvictedVirtualKey(sessionId)
    clearEvictedVirtualKeysOf(sessionId)
    // [chat-log T-a2] turnInFlight 随 setRefs 分区销毁（回合在途标记随会话删除同点清理，
    // 旧 sessionStreamingFlags D-3 同语义；回合重建由快照/记录重放恢复）
    // [B2 subagent-stream-chunk §4.3] subagent chunk 分区状态机随 session 销毁清除——本方法
    // 是双壳删除编排链成员（useSidebar.deleteSession / app-runtime.deleteSession →
    // triggerSessionCleanups → hooks.disposeChat → useChat.disposeSession → 此处），session
    // 级挂点按 mainSid 归属匹配清全部 subagent 虚拟键的 chunk 分区（ADR-0049 生命周期范式）。
    streamingStateMachine.clearSubagentChunkStateForSession(sessionId)
    disposeLruEntry(sessionId) // R5: 清理 LRU 时序记录，防止内存泄漏
  }

  /**
   * [frontend-incremental F11 诊断计数口] 分区细分计数（内存诊断导出消费；只读，无副作用）。
   * mainPartitionCount / virtualPartitionCount / totalMessages 读 messages 分区表，
   * foldStateCount / entryStateCount 读 factory 级簿记表，lruTrackedCount 读 LRU 时序表。
   */
  function getDiagnosticsCounts(): ChatStoreDiagnosticsCounts {
    let mainPartitionCount = 0
    let virtualPartitionCount = 0
    let totalMessages = 0
    for (const [sid, partition] of messages.value) {
      if (isVirtualKey(sid)) virtualPartitionCount += 1
      else mainPartitionCount += 1
      totalMessages += partition.value.length
    }
    return {
      mainPartitionCount,
      virtualPartitionCount,
      foldStateCount: foldStates.size,
      entryStateCount: entryStates.size,
      lruTrackedCount: getLruTrackedCount(),
      totalMessages,
    }
  }

  return {
    messages,
    pendingSend,
    // [W3 单键隔离迁移] occupancy 派生视图分区（KeyedShallowMap；读口 sessionPhase /
    // isCompacting / isHandingOff 单键 track，写口 setOccupancy / clearOccupancy 单键写）
    occupancies: occupanciesStore,
    // [W3 单键隔离迁移] 自动重试态分区（KeyedShallowMap；读口 getRetryState 单键 track）
    retryStates: retryStatesStore,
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
    hydrate, setMessages, seedSubagentHistory, reconcileHistory,
    // [chat-log T-a1] 确认/提示帧应用入口（文件即日志六条规则；applyMessageEvent 已内部
    // 委托 applyRecord，两入口并存供调用方按语义显式选择）
    applySnapshot, applyRecord,
    // [chat-log perf-batch P4] body.subscribe reply 的投影入口（按需拉取的块正文）
    applyBodySnapshot,
    // [u4d] 历史预算截断窗口状态（ref + 读/写/清，SSOT 见 truncated-window.ts）
    historyWindows, getHistoryWindow, setHistoryWindow, clearHistoryWindow,
    prependHistory,
    applySubagentStreamDelta: (virtualId: string, lines: string[]) => {
      streamingStateMachine.applySubagentStreamDelta(virtualId, lines)
      touchVirtualPartitionForLru(virtualId) // [缺陷 B/E6] 虚拟分区写入后 touch + 上限驱逐
    },
    finalizeSubagentStream: (virtualId: string) => {
      streamingStateMachine.finalizeSubagentStream(virtualId)
      touchVirtualPartitionForLru(virtualId) // [缺陷 B/E6]
    },
    // [B2 subagent-stream-chunk §4.3] 增量 chunk 消费状态机入口（契约见 streaming-state-machine.ts；
    // 消费方 = renderer subagent store 分派改造（u-renderer）：chunk / 拉取 / 清除三路接线）
    applySubagentStreamChunk: (virtualId: string, subagentId: string, msgSeq: number, deltaSeq: number, delta: string) => {
      streamingStateMachine.applySubagentStreamChunk(virtualId, subagentId, msgSeq, deltaSeq, delta)
      touchVirtualPartitionForLru(virtualId) // [缺陷 B/E6] 虚拟分区写入后 touch + 上限驱逐
    },
    applySubagentStreamState: (virtualId: string, subagentId: string, response: SubagentStreamStateSnapshot) => {
      streamingStateMachine.applySubagentStreamState(virtualId, subagentId, response)
      touchVirtualPartitionForLru(virtualId) // [缺陷 B/E6]
    },
    requestSubagentStreamState: (virtualId: string, subagentId: string) => streamingStateMachine.requestSubagentStreamState(virtualId, subagentId),
    sealSubagentStream: (virtualId: string, subagentId: string, msgSeq: number) => {
      streamingStateMachine.sealSubagentStream(virtualId, subagentId, msgSeq)
      touchVirtualPartitionForLru(virtualId) // [缺陷 B/E6]
    },
    resyncSubagentStream: (virtualId: string, subagentId: string) => streamingStateMachine.resyncSubagentStream(virtualId, subagentId),
    clearSubagentChunkState: (virtualId: string, subagentId?: string) => streamingStateMachine.clearSubagentChunkState(virtualId, subagentId),
    clearSubagentChunkStateForSession: (sessionId: string) => streamingStateMachine.clearSubagentChunkStateForSession(sessionId),
    applySubagentEntries,
    appendUser,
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
    // [filelog M1] 本地乐观气泡移除（取消臂真删形态；mask 形态经 truncateFrom 分区转调）
    removeLocalUserMessage,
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
    // [frontend-incremental F11] 分区细分诊断计数口（内存诊断导出消费）
    getDiagnosticsCounts,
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
      /** [prune-adversarial P-01-3] subagent chunk 分区表只读引用（驱逐清理/复活拦截断言用，生产代码勿读）。 */
      _chunkPartitionsForTest: streamingStateMachine._chunkPartitionsForTest,
    },
  }
}

/** chat store factory 产物类型（renderer defineStore 包装 + core 单测共用，避免手写大 interface 漂移） */
export type ChatStoreInstance = ReturnType<typeof createChatStore>

/**
 * [frontend-incremental F11] 分区细分诊断计数（getDiagnosticsCounts 产物）。
 */
export interface ChatStoreDiagnosticsCounts {
  /** 非虚拟主会话分区数 */
  mainPartitionCount: number
  /** subagent:* 虚拟分区数 */
  virtualPartitionCount: number
  /** 文件即日志折叠状态分区数 */
  foldStateCount: number
  /** reducer 累积态分区数 */
  entryStateCount: number
  /** LRU 时序表条目数（getLruTrackedCount） */
  lruTrackedCount: number
  /** 全部分区消息总数 */
  totalMessages: number
}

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
  | 'failedHistory' | 'hydrated'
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
  | 'getSubmitSeq'
  | 'getHistoryWindow'
  | 'getDiagnosticsCounts'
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
  | 'clearHistoryError' | 'hydrate' | 'setMessages' | 'seedSubagentHistory' | 'reconcileHistory'
  | 'applySnapshot' | 'applyRecord'
  // [chat-log perf-batch P4] body.subscribe reply 的投影入口（按需拉取的块正文）
  | 'applyBodySnapshot'
  | 'prependHistory' | 'applySubagentStreamDelta' | 'finalizeSubagentStream'
  | 'applySubagentStreamChunk' | 'applySubagentStreamState' | 'requestSubagentStreamState'
  | 'sealSubagentStream' | 'resyncSubagentStream' | 'clearSubagentChunkState' | 'clearSubagentChunkStateForSession'
  | 'applySubagentEntries' | 'appendUser'
  | 'applyMessageEvent' | 'finalizeSession'
  | 'sealStreamingAssistants'
  | 'finalizeAllStreaming' | 'resetTransientStates' | 'addPendingSend'
  | 'clearPendingSend' | 'markSessionError'
  | 'setOccupancy' | 'clearOccupancy' | 'setCompactingReason'
  | 'appendSystemNotice' | 'appendRespawnNotice' | 'appendSubagentDirective' | 'truncateFrom'
  | 'removeLocalUserMessage'
  | 'markRespawnPending' | 'clearRespawnPending'
  | 'applyFileChanges' | 'disposeSession' | 'markStreamingBashError'
  | 'touchLru' | 'evictIfNeeded' | 'evictSessionWithVirtual' | 'evictVirtualKey'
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
