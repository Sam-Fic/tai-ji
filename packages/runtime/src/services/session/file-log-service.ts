/**
 * 文件即日志门面（docs/chat-log-filelog/api.md「存储」节）：尾读器状态的单一装配点，
 * 对外只暴露 SessionChatLogPort（transport 经 SessionService 消费）。
 *
 * runtime 不保存日志副本（design.md G2）：快照恒从文件与尾读状态生成；未装配尾读器时
 * `snapshot()` 返回 undefined，history 走文件直读。无种子、无纪元、无锚——游标从文件长度
 * 重新得到，消费方重连后取快照整体替换。
 *
 * 原子性：cutWatermark 与 fold 在同一同步段内完成（无 await 插入），调用方
 * （handler）保证自身也处于最后一个 await 之后的同步段。
 */
import { CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES, type ServerMessage } from '@taiji/shared'
import { CHAT_LOG_SNAPSHOT_FILE_CHANGES_BUDGET_BYTES } from './chat-log-budgets.js'
import type { SessionChatLogPort, ChatLogSnapshotView, ChatLogDumpView, ChatLogSnapshotQuery } from '../ports/session-chat-log.js'
import { verifySessionLeafAfterReply } from './session-leaf-verify.js'
import type { TailReaderSnapshot } from './tail-reader.js'
import type { TailReaderRegistry } from './tail-reader-registry.js'

/**
 * 快照记录段按逐条累计字节裁剪（notice 段与 fileChanges 段共用口径，[prune A2-4] 后者补齐）。
 * 单条即超预算时整条省略，绝不静默截断正文；被省略的记录仍保留在尾读器内存中（确认前沿
 * 之前的记录由确认路径回收），后续独立记录帧可送达，诊断字段显式报告本次损失。
 */
function selectSnapshotRecords<T>(
  records: readonly T[],
  budgetBytes: number,
): { notices: T[]; droppedCount: number; droppedBytes: number; budgetBytes: number } {
  const notices: T[] = []
  let usedBytes = 0
  let droppedCount = 0
  let droppedBytes = 0
  for (const record of records) {
    const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8')
    if (usedBytes + bytes > budgetBytes) {
      droppedCount += 1
      droppedBytes += bytes
      continue
    }
    notices.push(record)
    usedBytes += bytes
  }
  return { notices, droppedCount, droppedBytes, budgetBytes }
}

/** 尾读器快照 → 端口视图（session.history / session.subscribe / session.snapshot 三入口共用）。 */
export function buildFileLogSnapshotView(cut: TailReaderSnapshot): ChatLogSnapshotView {
  const selectedNotices = selectSnapshotRecords(cut.notices, CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES)
  // [prune A2-4] fileChanges 快照段补齐字节预算（对齐 notices 段形态）：reply 体积不再随
  // 会话龄线性增长；被裁掉的记录保留在尾读器内存，确认回收前沿之外的后续快照仍可送达。
  const selectedFileChanges = selectSnapshotRecords(cut.fileChanges, CHAT_LOG_SNAPSHOT_FILE_CHANGES_BUDGET_BYTES)
  return {
    ...cut,
    notices: selectedNotices.notices,
    noticeDiagnostics: {
      droppedCount: selectedNotices.droppedCount,
      droppedBytes: selectedNotices.droppedBytes,
      budgetBytes: selectedNotices.budgetBytes,
    },
    fileChanges: selectedFileChanges.notices, // PRUNE2-A2-4-FC-BUDGET
  }
}

/** [prune C7-6] 本文件装配契约，不对外导出。 */
interface FileLogServiceDeps { // oe-exempt:20261202:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 文件即日志尾读器注册表（快照与回放的唯一事实源）。 */
  tailReaders: TailReaderRegistry
  /** 活跃路径核对的 pi 叶子读（ChatLogBindingDeps 同名字段透传；缺省 = 核对 no-op）。 */
  getPiEntries?: (sessionId: string, since?: string) => Promise<{ entries: unknown[]; leafId: string | null } | undefined>
  /** 核对判定为导航时重建快照的广播出口（ChatLogBindingDeps 同名字段透传）。 */
  publish?: (sessionId: string, frame: ServerMessage) => void
  /** 核对门：会话仍有活跃 pi client（ChatLogBindingDeps 同名字段透传）。 */
  isActiveSession?: (sessionId: string) => boolean
}

export class FileLogService implements SessionChatLogPort {
  constructor(private readonly deps: FileLogServiceDeps) {}

  snapshot(sessionId: string, query?: ChatLogSnapshotQuery): ChatLogSnapshotView {
    return buildFileLogSnapshotView(this.deps.tailReaders.ensure(sessionId).snapshot(query))
  }

  entriesSince(sessionId: string, fromOrdinal: number) {
    return this.deps.tailReaders.get(sessionId)?.entriesSince(fromOrdinal) ?? []
  }

  entryOrdinals(sessionId: string): ReadonlyMap<string, number> {
    return this.deps.tailReaders.get(sessionId)?.entryOrdinals() ?? new Map<string, number>()
  }

  watermark(sessionId: string): number | undefined {
    return this.deps.tailReaders.get(sessionId)?.watermark
  }

  hasTailState(sessionId: string): boolean {
    return this.deps.tailReaders.get(sessionId)?.hasTailState() ?? false
  }

  pathVersion(sessionId: string) {
    return this.deps.tailReaders.get(sessionId)?.pathVersion
  }

  bumpPathVersion(sessionId: string): void {
    this.deps.tailReaders.bumpPathVersion(sessionId)
  }

  lastPiEntryId(sessionId: string): string | undefined {
    return this.deps.tailReaders.get(sessionId)?.lastConfirmedPiEntryId
  }

  notePiEntryId(sessionId: string, entryId: string): void {
    this.deps.tailReaders.get(sessionId)?.notePiEntryId(entryId)
  }

  /** [prune A3-2] 文件链 parentId（叶子核对 Entry not found 时沿文件链向上找 pi 认识的锚）。 */
  fileParentEntryId(sessionId: string, entryId: string): string | undefined {
    return this.deps.tailReaders.get(sessionId)?.fileChainParentOf(entryId)
  }

  /**
   * 同步 reply 之后的活跃路径核对接线（filelog F-12）：领域判定（祖先链 / 导航 vs 良性
   * 竞争 / pathVersion 递增 / 重建快照广播）在 services 层 `session-leaf-verify.ts`，
   * transport 经本端口只交请求快照与窗口参数（runtime-layering §2「transport 不做业务决策」）。
   * 门条件 = pi 叶子读与广播出口已注入且会话仍有活跃 pi client；fire-and-forget，
   * 读失败只 warn 保留同步快照。
   */
  verifyLeafAfterReply(sessionId: string, cut: ChatLogSnapshotView, window?: { limitTurns?: number; maxBytes?: number }): void {
    const { getPiEntries, publish, isActiveSession } = this.deps
    if (getPiEntries === undefined || publish === undefined || isActiveSession?.(sessionId) !== true) return
    void verifySessionLeafAfterReply(sessionId, cut, { window, chatLog: this, getPiEntries, publish })
  }

  /**
   * 按需拉取某块正文（chat-log perf-batch 枝 P4，api.md「命令」节 `body.subscribe`）。
   *
   * 读侧 = InflightTracker 的 W 时刻在飞块全量体（`message.text_delta` / `message.thinking_delta`
   * 观测的累积；`block_end` 记录落位后保留至 `message_end` 才清）。返回 undefined = 无尾读
   * 状态 / 块不在场（已闭合且消息已定稿）——调用方按 `closed` 语义回。
   */
  blockText(sessionId: string, key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined {
    return this.deps.tailReaders.get(sessionId)?.blockText(key, contentIndex)
  }

  dump(sessionId: string, sinceOrdinal?: number): ChatLogDumpView {
    return { sessionId, ...this.deps.tailReaders.ensure(sessionId).dump(sinceOrdinal) }
  }

  ensure(sessionId: string): void {
    this.deps.tailReaders.ensure(sessionId)
  }

  dispose(sessionId: string): void {
    this.deps.tailReaders.dispose(sessionId)
  }
}
