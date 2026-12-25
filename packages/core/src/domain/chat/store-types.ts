/**
 * chat store 共享类型（从 chat.ts 提取，供 chunk-processor 等模块引用，避免循环依赖）。
 */
import type { FileChangeRecord, InflightSnapshot, Message, NoticeRecord, PathVersion } from '@taiji/shared'

/**
 * session.history 快照的折叠元数据（docs/chat-log-filelog/api.md「命令」节；文件即日志）。
 */
export interface SnapshotMeta {
  /** 快照水位 W（文件尾序号） */
  watermark?: number
  /** 文件即日志路径版本。 */
  pathVersion?: PathVersion
  leafEntryId?: string | null
  windowStartOrdinal?: number
  /** 待确认层全量体（无序号 message_end） */
  pending?: Message[]
  /** W 时刻在飞块全量体 + 运行中工具输出尾窗 */
  inflight?: InflightSnapshot
  /** 提示记录段（按 afterOrdinal 升序；替换后按序重投影，core notice-record 单点）。 */
  notices?: NoticeRecord[]
  /** 变更集记录段（按 afterOrdinal 升序；替换后按序重投影，core file_changes 单点）。 */
  fileChanges?: FileChangeRecord[]
  /** true = messages 是 cursor 之前的一页（前缀段，不进序号空间；水位语义不动） */
  prepend?: boolean
  /**
   * [chat-flow-v2 M3] 窗口前最近一条 model_change 的生效模型（模型切换行的 reducer 基线）。
   * applyFileLogSnapshot 置 st.lastModel，确认路径（applyConfirmedEntry）作初始基线并在
   * 应用后回写——窗口内首个 model_change 与基线比较出行，实时与重载两路一致。
   */
  lastModel?: { provider: string; modelId: string }
}

/** applySnapshot 的快照入参（meta + messages）。 */
export interface HistorySnapshot extends SnapshotMeta {
  messages: Message[]
}

/**
 * per-session 文件即日志折叠状态（消费方状态 = 六条规则的四层，
 * docs/chat-log-filelog/design.md §4）。
 *
 * - watermark：已接纳的文件前缀最后一个序号（W）。
 * - persistent：持久层 Map<ordinal, Message>；pending：待确认层；inflightMessages：在途层；
 *   notices / fileChanges：提示记录层。
 */
export interface SessionFoldState {
  watermark: number
  inflight: InflightSnapshot | undefined
  /** 文件即日志状态；pathVersion 存在即启用。 */
  pathVersion?: PathVersion
  /** 首次见新协议帧后置位，防止同一 session 回退 legacy 分支。 */
  fileLogMode?: boolean
  persistent: Map<number, Message>
  /** 当前已加载持久层窗口的首个文件序号；窗口外晚到确认只清待确认态。 */
  windowStartOrdinal: number
  pending: Map<string, Message>
  /**
   * [filelog M2 规则 1 修订] 本地乐观气泡登记表（key = runtime 受理回执的 messageId，消息域
   * 重构后单一身份源；消息体仍住 pending）。身份守卫承担「本地乐观气泡跨快照保留 / 乐观移除
   * 不复活 / 按键守卫」三面：
   * - 规则 1 快照整体替换后同 instance（允许 n 递增）按登记放回未确认气泡；
   * - truncateFrom 命中本地项置 masked（正文留待确认层供超阈值正文提升），投影跳过 masked 项；
   * - 规则 2 确认（removePendingAndInflight）与规则 3 同 key 到达（解除 masked）收口登记。
   *   （字段名用 masked 不用 hidden——会话域 hidden 同名列已退场并受
   *   scripts/check-session-hidden-surface.mjs 门禁看管，同名复用即触红。）
   */
  localUser: Map<string, { masked: boolean }>
  inflightMessages: Map<string, Message>
  /**
   * [thinking-time-fix F11/E21] 本进程 live 期盖章的思考块起止记录（renderer 进程内
   * per-session，随 fold 状态销毁，不落盘；重启后为空）。键 = live key 与确认 entryId
   * 别名双登记（同一数组引用）；值 = 按思考块序位排列的起止（缺值 = live 期未观测到）。
   * 消费方 = 四个重建点 + 文件行先确认早退分支（applyFileLogPendingEnd 定稿 /
   * applyConfirmedEntry 确认落持久层 / applyFileLogSnapshot 切回快照重建 /
   * applySnapshotPendingWithLocalBubbles 待确认窗口切回快照；applyFileLogConfirmation 在
   * entry 已先确认的早退分支同样并入），按 piEntryId 或 key 查找、序位对齐并入；无记录
   * （重启后重载、他进程产出）留缺省不伪造。只记思考块——工具块起止另经确认删层前捕获的
   * 临时层帧戳 join（captureTemporaryToolCallTimes/joinTemporaryToolCallTimes）并入，
   * 不落本记录；缺 durationMs 时 live（帧戳）与 reload（assistant timestamp）异源。
   */
  finalizedThinkingTimes: Map<string, Array<{ startTime?: number; endTime?: number }>>
  notices: Map<string, NoticeRecord>
  fileChanges: Map<string, FileChangeRecord>
  /**
   * [prune A2-5] 尚未 dispatch 过的变更集记录 key（记录 upsert 时登记，dispatch 后清空）：
   * 重建投影只派发脏记录——每条确认对全部历史记录逐条重派 `message.file_changes` 的
   * O(记录数×确认数) 放大不再存在。快照整体替换（规则 1）走全量派发入口，不经过本集合。
   */
  dirtyFileChangeKeys: Set<string>
  aliases: Map<string, string>
  closedBlocks: Set<string>
  closedTools: Set<string>
  prefixOrdinals: number[]
  /**
   * [chat-flow-v2 M3] 模型切换行基线（快照携带置入，确认路径应用后回写）。
   * undefined = 本地无基线（窗口内首条 model_change 只写基线不出行——旧行为不变）。
   */
  lastModel?: { provider: string; modelId: string }
  // ── [frontend-incremental E1 档位 1 分层增量重建] 投影派生切片（仅 store.ts 读写，
  //    随 foldStates.delete(sid) 同步销毁；初始化完整干净见 getFoldState）──
  /** 持久层投影（已截断缓存，升序）：仅 baseDirty 时重算，未变消息引用恒等复用。 */
  projectedBase: Message[]
  /** 持久层脏位：st.persistent 任一写点置位，重建投影消费后清。 */
  baseDirty: boolean
  /** 持久层 ordinal 升序索引（与 st.persistent 键集同步；确认新增增量插入，快照全量重建）。 */
  sortedOrdinals: number[]
  /** 持久层 id 索引：diff 键（`piEntryId ?? id`，与确认路径 diff 段的键同构）→ ordinal。
   *  applyConfirmedEntry 的 diff 写判定基线——旧条目 O(1) 定位，替代每次确认建 O(N) 哈希；
   *  键集与 st.persistent 一一对应（写点：快照整体替换全量重建 / prepend 增量 / 确认新增 /
   *  正文提升）。按消息 id 判「是否已持久化」的消费方（pending 气泡守卫）仍用局部 id 集，
   *  不再读本索引（键不是裸 id）。 */
  persistentIds: Map<string, number>
  /** 待确认层投影（masked 过滤后）：仅 pendingDirty 时重算。 */
  projectedPending: Message[]
  /** 待确认层脏位：st.pending / localUser.masked 任一写点置位。 */
  pendingDirty: boolean
  /** 提示记录投影缓存：键 = notice key，子代理引用不变时复用 message（子代理每次内容
   *  变化都换新对象——引用即内容恒等的失效信号，无手工比对）。 */
  projectedNotices: Map<string, { record: NoticeRecord; message: Message }>
  /** 已送达 toolResult id 累积态（applyConfirmedEntry 增量回写，替代每条确认全表 flatMap）。 */
  deliveredToolResultIds: Set<string>
  /** 末位带 toolCalls 的 assistant 下标累积态（同上；快照/prepend 全量重算）。 */
  lastAssistantWithToolCalls: number
}

/**
 * 自动重试运行态（W06-B）。auto_retry_start 设置，auto_retry_end 清空。
 * 对应 event-adapter message.auto_retry_start payload（attempt/maxAttempts/delayMs/errorMessage）。
 */
export interface RetryState {
  attempt?: number
  maxAttempts?: number
  delayMs?: number
  errorMessage?: string
}

/**
 * finalizeSession 收尾原因（与 system-arch §5 reason 字段对齐）。
 *
 * reason → 终态映射（finalizeSession 内部不变式）：
 *   normal       → message:complete, toolCall:end_not_received（诚实态，迟到 tool_call_end 覆盖到 completed）
 *   aborted      → message:complete, toolCall:end_not_received（同上，D-008 message 保持 complete）
 *   stream_error → message:error,     toolCall:error
 *   error        → message:error,     toolCall:error
 *   disconnect   → message:error,     toolCall:end_not_received
 *   restart      → message:error,     toolCall:end_not_received
 * （原 'timeout' 成员随 pendingSend 30s 空窗 timer 退役——ADR-0122 时间平抑红线，
 * pendingSend/streaming 的收尾全事件驱动，无墙钟兜底生产者。）
 */
export type FinalizeReason =
  | 'normal'
  | 'aborted'
  | 'stream_error'
  | 'error'
  | 'disconnect'
  | 'restart'
