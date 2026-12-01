/**
 * chat-log 端口（services 定义、infra 无关；transport 经 SessionService 门面消费）。
 *
 * 存在理由：transport 层不许 value import services 实现（runtime-layering §2「transport =
 * 纯路由」），会话日志的切源 / 回放 / 导出能力以窄端口形态经 SessionService 门面暴露，
 * 与 backgroundTasks / getPlanState 等同族可选成员一致。
 */
import type { ChatLogNoticeDiagnostics, ConfirmedEntry, FileChangeRecord, InflightSnapshot, Message, NoticeRecord, PathVersion, ServerMessage, SessionLogRecord } from '@taiji/shared'
import type { SessionLogEpochReason } from '../session-log/session-log.js'

export interface ChatLogSnapshotQuery { // oe-exempt:20261202:framework:快照查询端口契约，单实现常态
  limitTurns?: number
  maxBytes?: number
  leafEntryId?: string | null
  includeOversizeBodies?: boolean
  /** 仅显式 history/subscribe 请求核对文件头身份；事件拍与推送快照默认不读。 */
  checkIdentity?: boolean
}

/** 快照切 W 的视图（session.history / session.subscribe reply 的全部日志侧字段源）。 */
export interface ChatLogSnapshotView { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  epoch?: number
  /** W = 文件尾序号（新协议）；旧日志快照为 bus seq。 */
  watermark: number
  pathVersion?: PathVersion
  leafEntryId?: string | null
  windowStartOrdinal?: number
  anchorEntryId: string | null
  anchorSeq: number
  /** 种子窗翻页语义（reply 的 truncated / loadedTurns / totalTurnsEstimate） */
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
  /** fold(records[anchor..W]) ⊕ inflight 物化后的消息页 */
  messages: Message[]
  inflight: InflightSnapshot
  pending?: Message[]
  /**
   * notice 记录段（T-f F7，api.md「命令」节）：驻留窗内 `seq ≤ W` 的 notice 记录，按 seq
   * 升序。notice 不产 entry（foldLogRecords 只折叠 entry 体），快照整体替换会抹掉投影里的
   * 提示行——本段让消费方在替换后按序重投影（core applySnapshot 复用 notice-record 单源
   * 投影，seq 计入已应用基线，随后的 records 回放不二次投影）。
   */
  notices: Array<NoticeRecord | SessionLogRecord>
  /** notice 累计字节预算裁剪诊断（ droppedCount > 0 表示快照显式省略了记录）。 */
  noticeDiagnostics: ChatLogNoticeDiagnostics
  /**
   * file_changes 记录段（T-i R3，api.md「命令」节）：驻留窗内 `seq ≤ W` 的 file_changes
   * 记录，按 seq 升序。变更集卡是该记录的派生态（按 messageId/hostKey 挂到 assistant 消息），
   * 快照整体替换抹掉挂载、records 回放又被 fromSeq 门挡下（重连后 fromSeq ≥ W → 恒空）——
   * 本段让消费方在替换后按序重放（core applySnapshot → file_changes effect 单点）。
   */
  fileChanges: Array<FileChangeRecord | SessionLogRecord>
}

/** session.logDump reply 的日志侧字段（records = 驻留记录原样，含 key / seq / kind）。 */
export interface ChatLogDumpView {
  sessionId: string
  watermark: number
  pathVersion?: PathVersion
  leafEntryId?: string | null
  cursor?: number
  confirms?: ConfirmedEntry[]
  pending?: Message[]
  aliases?: Array<{ entryId: string; key: string }>
  notices?: Array<NoticeRecord | SessionLogRecord>
  fileChanges?: Array<FileChangeRecord | SessionLogRecord>
  epoch?: number
  anchorEntryId?: string | null
  anchorSeq?: number
  records?: SessionLogRecord[]
}

export interface SessionChatLogPort { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /**
   * 快照切 W。undefined = 该 session 未种子化（未激活 / 种子未就绪）——调用方走
   * 文件直读、reply `epoch: 0`（api.md「命令」节）。
   */
  snapshot(sessionId: string, query?: ChatLogSnapshotQuery): ChatLogSnapshotView | undefined
  /** 文件序号回放（新协议）；未装配尾读器 = 空。 */
  entriesSince?(sessionId: string, fromOrdinal: number): ConfirmedEntry[]
  /** entryId → 文件物理行号；cursor 前缀页据此标注 Message.ordinal。 */
  entryOrdinals?(sessionId: string): ReadonlyMap<string, number>
  hasTailState?(sessionId: string): boolean
  pathVersion?(sessionId: string): PathVersion | undefined
  /** 当前文件尾序号；cursor 前缀页只读携带，不推进水位。 */
  watermark?(sessionId: string): number | undefined
  bumpPathVersion?(sessionId: string): void
  lastPiEntryId?(sessionId: string): string | undefined
  notePiEntryId?(sessionId: string, entryId: string): void
  /** 回放帧：日志中 seq > fromSeq 的记录帧（恒 seq 升序；未种子化 = 空）。 */
  recordsSince(sessionId: string, fromSeq: number): ServerMessage[]
  /** 只读导出（session.logDump；未种子化 = epoch 0 空记录）。 */
  dump(sessionId: string, sinceOrdinal?: number): ChatLogDumpView
  /**
   * [chat-log perf-batch P4] 按需拉取某块正文（`body.subscribe` 的读侧）。
   *
   * 返回 undefined = 无日志 / 块不在场（消息已定稿清理）——调用方按 `closed` 语义回。
   */
  blockText?(sessionId: string, key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined
  /** 种子（已种子化则 no-op 返 true）；失败 / 序号空间被并发推进返 false。 */
  seed(sessionId: string): Promise<boolean>
  /**
   * 纪元翻转 + 重种子（T-b2，api.md 挂点「epoch 翻转」）：旧日志整体废弃、epoch+1、
   * 广播 `message.epoch` 记录帧。未种子化的 session 退化为普通首种子。
   */
  seed(sessionId: string, flip?: SessionLogEpochReason): Promise<boolean>
  /** 会话销毁清理（entry-removal 编排挂点，与 bus.clearSession 同点）。 */
  dispose(sessionId: string): void
}
