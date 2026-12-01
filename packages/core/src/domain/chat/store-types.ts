/**
 * chat store 共享类型（从 chat.ts 提取，供 chunk-processor 等模块引用，避免循环依赖）。
 */
import type { FileChangeRecord, InflightSnapshot, Message, NoticeRecord, PathVersion, ServerMessage, SessionLogRecord } from '@taiji/shared'

/**
 * [chat-log T-a1] session.history 快照的折叠元数据（docs/chat-log/api.md「命令」节；全部可选
 * 以兼容旧 runtime reply——缺省按 epoch 0 文件直读快照处理：整体替换、不推进水位）。
 */
export interface SnapshotMeta {
  /** 日志纪元：0/缺省 = 文件直读快照（无水位语义）；≥1 = runtime 日志切出的快照 */
  epoch?: number
  /** 快照水位 W（文件序号；旧 runtime 为 bus seq） */
  watermark?: number
  /** 文件即日志路径版本；存在即走六条规则，缺省走旧 runtime 兼容。 */
  pathVersion?: PathVersion
  leafEntryId?: string | null
  windowStartOrdinal?: number
  /** 待确认层全量体（无序号 message_end） */
  pending?: Message[]
  /** 快照首条消息的文件侧身份（锚，piEntryId）；null = 无锚。消费方锚点拼接用 */
  anchorEntryId?: string | null
  /** W 时刻在飞块全量体 + 运行中工具输出尾窗 */
  inflight?: InflightSnapshot
  /**
   * notice 记录段（chat-log T-f F7）：`seq ≤ W` 的 notice 记录（按 seq 升序）。notice 不产
   * entry（fold 只折叠 entry 体），快照整体替换会抹掉投影里的提示行——applySnapshot 在
   * 替换后按序应用这些记录（复用 effects/notice-record 单源投影，seq 计入已应用基线，
   * 随后的 records 回放不二次投影）。
   */
  notices?: Array<NoticeRecord | SessionLogRecord>
  /**
   * file_changes 记录段（chat-log T-i R3）：`seq ≤ W` 的 file_changes 记录（按 seq 升序）。
   * 变更集卡是该记录的派生态（按 messageId/hostKey 挂到 assistant 消息），快照整体替换会
   * 抹掉挂载且 records 回放被 fromSeq 门挡下——applySnapshot 在替换后按序应用这些记录
   * （复用 effects file_changes 单点，seq 计入已应用基线）。
   */
  fileChanges?: Array<FileChangeRecord | SessionLogRecord>
  /** true = messages 是 cursor 之前的一页（前缀段，不进 seq 空间；水位语义不动） */
  prepend?: boolean
}

/** applySnapshot 的快照入参（meta + messages）。 */
export interface HistorySnapshot extends SnapshotMeta {
  messages: Message[]
}

/**
 * [chat-log T-a1] per-session 会话日志折叠状态（消费方状态 = 快照 + 水位 + 记录，
 * docs/chat-log/design.md 契约要点 2/4）。
 *
 * - epoch/watermark：当前日志纪元与快照水位 W（epoch 0 = 未建立水位语义）。
 * - appliedSeq：已按序应用的记录最高 seq（顺序门控基线；快照应用后 ≥ W）。
 * - anchorEntryId：最近一次快照的锚（文件侧身份）。
 * - records：已应用且 seq > W 的保留记录（规则⑤「快照替换后按序重放」的重放源）。
 *
 * [chat-log T-c] 原「pendingRecords 待缺缓冲」已删除：记录 seq 与 bus 全序计数器同一空间
 * （state / stream 帧同样占号），记录 seq 之间天然有号段断档，「seq > appliedSeq+1 即缺段」
 * 的判据不成立——按它缓冲会把断档后全部记录永久滞留（真机回归见 chat-log-record-gate.test
 * 「epoch 0 快照后的首条带 epoch 记录建立基线」组）。去重由 appliedSeq 门承担，丢帧恢复走
 * seq-gap 回拉（回拉段 seq 同样 > appliedSeq，到达即应用）。
 */
export interface SessionFoldState {
  epoch: number
  watermark: number
  appliedSeq: number
  anchorEntryId: string | null
  inflight: InflightSnapshot | undefined
  records: Map<number, ServerMessage>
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
