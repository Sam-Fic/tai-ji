import type { FileChangeRecord, NoticeRecord, ServerMessage } from '@taiji/shared'
import { isRecord } from './tail-reader-file.js'

export function noticeRecordFromFrame(frame: ServerMessage, afterOrdinal: number): NoticeRecord | undefined {
  const payload = (isRecord(frame.payload) ? frame.payload : {}) as Record<string, unknown>
  const key = typeof payload['key'] === 'string' ? payload['key'] : ''
  const kind = typeof payload['kind'] === 'string' ? payload['kind'] : undefined
  if (key === '' || kind === undefined) return undefined
  return {
    key,
    kind,
    ...(typeof payload['text'] === 'string' ? { text: payload['text'] } : {}),
    ...(typeof payload['variant'] === 'string' ? { variant: payload['variant'] } : {}),
    ...(isRecord(payload['details']) ? { details: payload['details'] } : {}),
    afterOrdinal: typeof payload['afterOrdinal'] === 'number' ? payload['afterOrdinal'] : afterOrdinal,
  }
}

/**
 * file_changes 帧 → 快照携带的变更集记录。
 *
 * [dmg-r1-2] 记录键 = `key ?? messageId`（生产帧历史形态只带 messageId）——**不得退化为
 * sessionId**：session 级兜底键会经 core fileChangePayloadOf 回放成 messageId=sessionId
 * 的幽灵记录，匹配不到任何消息、也不 supersede 既有卡片。缺键即跳过（返回 undefined）。
 *
 * `message.changeSetInvalidated` 不是记录：它是 git commit 后的 session 级失效信号（帧
 * 只有 {sessionId, reason}，hostKey 不可达），core applyFileLogHint 直接派发
 * markChangeSetsSuperseded（会话内非 resolved 卡片全推 superseded）。此前把它记成
 * sessionId 键的 superseded 记录只产生幽灵，不承担任何重组后语义。
 */
export function fileChangeRecordFromFrame(frame: ServerMessage, afterOrdinal: number): FileChangeRecord | undefined {
  if (frame.type === 'message.changeSetInvalidated') return undefined
  const payload = (isRecord(frame.payload) ? frame.payload : {}) as Record<string, unknown>
  const key = typeof payload['key'] === 'string' && payload['key'] !== '' ? payload['key'] : undefined
  const messageId = typeof payload['messageId'] === 'string' && payload['messageId'] !== '' ? payload['messageId'] : undefined
  const recordKey = key ?? messageId
  if (recordKey === undefined) return undefined
  return {
    key: recordKey,
    status: (payload['changeSetStatus'] as FileChangeRecord['status'] | undefined) ?? 'accumulating',
    ...(messageId !== undefined ? { messageId } : {}),
    ...(Array.isArray(payload['fileChanges']) ? { fileChanges: payload['fileChanges'] as FileChangeRecord['fileChanges'] } : {}),
    isFullSet: payload['isFullSet'] === true,
    afterOrdinal,
  }
}
