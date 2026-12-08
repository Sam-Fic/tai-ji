import type {
  ConfirmedEntry,
  FileChangeRecord,
  InflightSnapshot,
  Message,
  NoticeRecord,
  PathVersion,
  ServerMessage,
} from '@taiji/shared'

export type TailReaderTickTrigger = 'event' | 'message-end' | 'snapshot' | 'snapshot-identity' | 'dump'

export interface TailReaderSnapshotQuery { // oe-exempt:20261202:framework:快照查询契约，单实现常态
  limitTurns?: number
  maxBytes?: number
  leafEntryId?: string | null
  includeOversizeBodies?: boolean
  /** 仅显式 history/subscribe 请求核对文件头身份；事件拍与推送快照默认不读。 */
  checkIdentity?: boolean
}

export interface TailReaderSnapshot { // oe-exempt:20261202:framework:快照装配端口契约，单实现常态
  sessionId: string
  messages: Message[]
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
  watermark: number
  pathVersion: PathVersion
  leafEntryId: string | null
  windowStartOrdinal: number
  inflight: InflightSnapshot
  pending: Message[]
  notices: NoticeRecord[]
  fileChanges: FileChangeRecord[]
  /**
   * [prune B5-2/C7-1] 本次快照装配期间的文件读失败信号（在场 = 读失败）：显式请求必须
   * 回错误形态（sendError），推送必须跳过——绝不把该快照当成功形态消费；字段不进任何
   * 成功 reply（transport 消费后转错误回执），消费方上一良好状态原样保留。
   */
  readFailed?: string
}

export interface TailReaderDump { // oe-exempt:20261202:framework:诊断导出端口契约，单实现常态
  cursor: number
  watermark: number
  pathVersion: PathVersion
  leafEntryId: string | null
  confirms: ConfirmedEntry[]
  /**
   * [prune RV-9] 本次导出期间的文件读失败信号（在场 = 读失败）：confirms 不完整，调用方
   * 必须回错误形态（session_log_unreadable），不得把空 confirms 当「确认序列为空」。
   */
  readFailed?: string
  pending: Message[]
  aliases: Array<{ entryId: string; key: string }>
  notices: NoticeRecord[]
  fileChanges: FileChangeRecord[]
}

export interface TailReaderDeps { // oe-exempt:20261202:framework:组合根注入契约，单实现常态
  resolveFile(sessionId: string): string | undefined
  send(sessionId: string, frame: ServerMessage): void
  pushSnapshot?(sessionId: string, snapshot: TailReaderSnapshot): void
  instance: string
  isActive?(sessionId: string): boolean
}
