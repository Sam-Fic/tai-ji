import type { NoticeRecord, SessionLogRecord } from '@taiji/shared'

/**
 * notice 快照段按逐条累计字节裁剪。单条即超预算时整条省略，绝不静默截断正文；
 * 被省略的记录仍保留在日志中，后续独立记录帧可送达，诊断字段显式报告本次损失。
 */
export function selectSnapshotNotices<T extends SessionLogRecord | NoticeRecord>(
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
