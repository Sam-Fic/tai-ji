export * from '../chat-log/_lib.mts'
import type { Message, PiEntry, ServerMessage } from '@taiji/shared'
import { foldSnapshotMessages, type ProbeInflightBlock } from '../chat-log/_lib.mts'

/** 给文件侧消息附序号；探针 fixture 的 entry 与 Message 一一对应。 */
export function snapshotMessages(
  entries: readonly PiEntry[],
  inflight: readonly ProbeInflightBlock[] = [],
  startOrdinal = 0,
): Message[] {
  const ordinalByEntryId = new Map<string, number>()
  entries.forEach((entry, index) => {
    if (entry.id !== undefined) ordinalByEntryId.set(entry.id, startOrdinal + index)
  })
  return foldSnapshotMessages(entries, inflight).map((message) => {
    const ordinal = message.piEntryId === undefined ? undefined : ordinalByEntryId.get(message.piEntryId)
    return ordinal === undefined ? message : { ...message, ordinal }
  })
}

export function confirmation(
  sid: string,
  ordinal: number,
  entryId: string,
  key: string | undefined,
  entry: PiEntry,
): ServerMessage {
  return {
    type: 'message.entry_appended',
    payload: { sessionId: sid, ordinal, entryId, ...(key !== undefined ? { key } : {}), entry },
  } as ServerMessage
}

export function endWithOrdinal(
  sid: string,
  ordinal: number,
  entryId: string,
  key: string,
  entry: PiEntry,
): ServerMessage {
  return {
    type: 'message.message_end',
    payload: { sessionId: sid, ordinal, entryId, key, entry },
  } as ServerMessage
}
