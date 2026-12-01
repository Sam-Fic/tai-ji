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

export function fileChangeRecordFromFrame(frame: ServerMessage, afterOrdinal: number, sessionId: string): FileChangeRecord | undefined {
  const payload = (isRecord(frame.payload) ? frame.payload : {}) as Record<string, unknown>
  const key = typeof payload['key'] === 'string' ? payload['key'] : ''
  const messageId = typeof payload['messageId'] === 'string' ? payload['messageId'] : undefined
  const recordKey = key !== '' ? key : messageId ?? sessionId
  const invalidated = frame.type === 'message.changeSetInvalidated'
  return {
    key: recordKey,
    status: invalidated
      ? 'superseded'
      : (payload['changeSetStatus'] as FileChangeRecord['status'] | undefined) ?? 'accumulating',
    ...(messageId !== undefined ? { messageId } : {}),
    ...(Array.isArray(payload['fileChanges']) ? { fileChanges: payload['fileChanges'] as FileChangeRecord['fileChanges'] } : {}),
    isFullSet: invalidated ? false : payload['isFullSet'] === true,
    afterOrdinal,
  }
}
