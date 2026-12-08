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
  inflightMessages: Map<string, Message>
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
