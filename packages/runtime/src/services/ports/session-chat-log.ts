/**
 * chat-log 端口（services 定义、infra 无关；transport 经 SessionService 门面消费）。
 *
 * 存在理由：transport 层对 services 的依赖以接口与窄端口（type-only）为主路径——无业务判定
 * 的纯投影装配单点属已登记的值导入例外（runtime-layering §2 依赖表），本端口不在例外内。
 * 尾读器的快照 / 回放 / 导出能力与 reply 后的活跃路径核对接线以窄端口形态经 SessionService
 * 门面暴露，与 backgroundTasks / getPlanState 等同族可选成员一致。
 *
 * 文件即日志（docs/chat-log-filelog/api.md）：runtime 只持游标、待确认、键别名、在途状态、
 * 提示记录——端口面即这些能力的读侧，无种子、无纪元、无锚。
 */
import type { ChatLogNoticeDiagnostics, ConfirmedEntry, FileChangeRecord, InflightSnapshot, Message, NoticeRecord, PathVersion } from '@taiji/shared'

export interface ChatLogSnapshotQuery { // oe-exempt:20261202:framework:快照查询端口契约，单实现常态
  limitTurns?: number
  maxBytes?: number
  leafEntryId?: string | null
  includeOversizeBodies?: boolean
  /** 仅显式 history/subscribe 请求核对文件头身份；事件拍与推送快照默认不读。 */
  checkIdentity?: boolean
}

/** 快照切 W 的视图（session.history / session.subscribe reply 的全部日志侧字段源）。 */
export interface ChatLogSnapshotView {
  /** W = 文件尾序号。 */
  watermark: number
  pathVersion?: PathVersion
  leafEntryId?: string | null
  windowStartOrdinal?: number
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
  /** 活跃路径窗口折叠 + 在途物化后的消息页 */
  messages: Message[]
  /** [chat-flow-v2 M3] 窗口前最近一条 model_change 的生效模型（模型切换行 reducer 基线；缺省 = 无）。 */
  lastModel?: { provider: string; modelId: string }
  inflight: InflightSnapshot
  pending?: Message[]
  /** 提示记录段（快照整体替换后按序重投影，core notice-record 单点应用）。 */
  notices: NoticeRecord[]
  /** notice 累计字节预算裁剪诊断（droppedCount > 0 表示快照显式省略了记录）。 */
  noticeDiagnostics: ChatLogNoticeDiagnostics
  /** 变更集记录段（快照整体替换后按序重投影，core file_changes effect 单点应用）。 */
  fileChanges: FileChangeRecord[]
  /**
   * [prune B5-2/C7-1] 文件读失败信号（在场 = 本次装配期间读失败）：transport 必须回
   * 错误形态（sendError）而非成功快照 reply；字段不进任何成功 reply / 推送（reply 装配
   * 逐字段拣选不携带它），消费方上一良好状态原样保留。
   */
  readFailed?: string
}

/** session.logDump reply 的尾读器状态字段（docs/chat-log-filelog/api.md「命令」节）。 */
export interface ChatLogDumpView {
  sessionId: string
  watermark: number
  pathVersion?: PathVersion
  leafEntryId?: string | null
  cursor?: number
  confirms?: ConfirmedEntry[]
  /**
   * [prune RV-9] 导出期间的文件读失败信号（在场 = 读失败）：transport 必须回错误形态
   * （session_log_unreadable），不得把空 confirms 当成功形态下发。
   */
  readFailed?: string
  pending?: Message[]
  aliases?: Array<{ entryId: string; key: string }>
  notices?: NoticeRecord[]
  fileChanges?: FileChangeRecord[]
}

export interface SessionChatLogPort { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 快照装配（同步段产出，W 捕获与折叠同段完成）。 */
  snapshot(sessionId: string, query?: ChatLogSnapshotQuery): ChatLogSnapshotView
  /** 文件序号回放；未装配尾读器 = 空。 */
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
  /** [prune A3-2] 文件链 parentId：entryId 的上一跳（未知 entryId = undefined）。叶子核对回退用。 */
  fileParentEntryId?(sessionId: string, entryId: string): string | undefined
  /**
   * 同步 reply 之后的异步活跃路径核对（filelog F-12）：祖先链核对 / 导航 vs 良性竞争
   * 判定 / pathVersion 递增 / 重建快照广播的领域判定归 services 层
   * （`services/session/session-leaf-verify.ts`），transport 只交请求快照与窗口参数
   * （runtime-layering §2「transport 不做业务决策」）。可选成员：缺省仅出现在测试最小
   * mock / 未接线形态中，调用侧可选链跳过。
   */
  verifyLeafAfterReply?(sessionId: string, cut: ChatLogSnapshotView, window?: { limitTurns?: number; maxBytes?: number }): void
  /** 只读导出（session.logDump）。 */
  dump(sessionId: string, sinceOrdinal?: number): ChatLogDumpView
  /**
   * [chat-log perf-batch P4] 按需拉取某块正文（`body.subscribe` 的读侧）。
   *
   * 返回 undefined = 无尾读状态 / 块不在场（消息已定稿清理）——调用方按 `closed` 语义回。
   */
  blockText?(sessionId: string, key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined
  /** 尾读状态建立（惰性；已建立 = no-op）。getHistory 兜底入口消费。 */
  ensure(sessionId: string): void
  /** 会话销毁清理（entry-removal 编排挂点）。 */
  dispose(sessionId: string): void
}
