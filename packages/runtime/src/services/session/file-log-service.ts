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
import { CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES, type NoticeRecord } from '@taiji/shared'
import type { SessionChatLogPort, ChatLogSnapshotView, ChatLogDumpView, ChatLogSnapshotQuery } from '../ports/session-chat-log.js'
import type { TailReaderSnapshot } from './tail-reader.js'
import type { TailReaderRegistry } from './tail-reader-registry.js'

/**
 * notice 快照段按逐条累计字节裁剪。单条即超预算时整条省略，绝不静默截断正文；
 * 被省略的记录仍保留在尾读器内存中，后续独立记录帧可送达，诊断字段显式报告本次损失。
 */
export function selectSnapshotNotices<T extends NoticeRecord>(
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
  const selectedNotices = selectSnapshotNotices(cut.notices, CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES)
  return {
    ...cut,
    notices: selectedNotices.notices,
    noticeDiagnostics: {
      droppedCount: selectedNotices.droppedCount,
      droppedBytes: selectedNotices.droppedBytes,
      budgetBytes: selectedNotices.budgetBytes,
    },
    fileChanges: cut.fileChanges,
  }
}

export interface FileLogServiceDeps { // oe-exempt:20261202:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 文件即日志尾读器注册表（快照与回放的唯一事实源）。 */
  tailReaders: TailReaderRegistry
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
