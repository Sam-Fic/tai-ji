import type { ConfirmedEntry, FileChangeRecord, InflightSnapshot, Message, NoticeRecord, PathVersion } from '@taiji/shared'
import { applyEntry, createInitialChatViewState, replayEntries } from '../../../../core/src/domain/chat/apply-entry.js'
import type { InflightTracker } from './event-interpreter-inflight-tracker.js'
import { countUserTurns, readTailFileEntries, selectActiveEntries, selectActiveEntriesFromLeaf, selectWindowEntries } from './tail-reader-file.js'
import type { PendingConfirm } from './tail-reader-frame.js'
import type { TailReaderSnapshot, TailReaderSnapshotQuery } from './tail-reader-types.js'

export interface TailReaderSnapshotSource { // oe-exempt:20261202:framework:快照纯装配输入契约，单实现常态
  filePath: string | undefined
  cursor: number
  tailOrdinal: number
  tailEntryId: string | undefined
  pathVersion: PathVersion
  alias: ReadonlyMap<string, string>
  tracker: InflightTracker
  observedMessageStart: boolean
  observedTurnComplete: boolean
  active: boolean | undefined
  pendingConfirm: readonly PendingConfirm[]
  notices: ReadonlyMap<string, NoticeRecord>
  fileChanges: ReadonlyMap<string, FileChangeRecord>
  fileCache: TailReaderFileSnapshotCache
}

type TailReaderFileSnapshot = Pick<TailReaderSnapshot,
  'messages' | 'truncated' | 'loadedTurns' | 'totalTurnsEstimate' | 'leafEntryId' | 'windowStartOrdinal'
>

/** 只缓存文件派生视图，不保存第二份 entry 日志；游标、路径或别名变化即失效。 */
export class TailReaderFileSnapshotCache {
  private key: string | undefined
  private value: TailReaderFileSnapshot | undefined

  clear(): void {
    this.key = undefined
    this.value = undefined
  }

  read(source: TailReaderSnapshotSource, query?: TailReaderSnapshotQuery): TailReaderFileSnapshot {
    const key = JSON.stringify([
      source.filePath,
      source.cursor,
      source.tailOrdinal,
      source.tailEntryId,
      source.pathVersion.instance,
      source.pathVersion.n,
      source.alias.size,
      query?.limitTurns,
      query?.maxBytes,
      query?.leafEntryId === undefined ? 'absent' : query.leafEntryId,
    ])
    if (key === this.key && this.value !== undefined) return this.value
    const leafEntryId = query?.leafEntryId === undefined ? source.tailEntryId ?? null : query.leafEntryId
    const active = selectActiveEntriesFromLeaf(readTailFileEntries(source.filePath, source.cursor), leafEntryId)
    const window = selectWindowEntries(active, query)
    const ordinalByEntryId = new Map<string, number>()
    for (const item of window) {
      if (typeof item.entry['id'] === 'string') ordinalByEntryId.set(item.entry['id'], item.ordinal)
    }
    const messages = replayEntries(window.map((item) => item.entry as unknown as NonNullable<ConfirmedEntry['entry']>)).messages.map((message) => {
      const ordinal = message.piEntryId === undefined ? undefined : ordinalByEntryId.get(message.piEntryId)
      const alias = message.piEntryId === undefined ? undefined : source.alias.get(message.piEntryId)
      return {
        ...message,
        ...(alias !== undefined ? { id: alias } : {}),
        ...(ordinal !== undefined ? { ordinal } : {}),
      }
    })
    this.key = key
    this.value = {
      messages,
      truncated: window.length < active.length,
      loadedTurns: countUserTurns(window),
      totalTurnsEstimate: countUserTurns(active),
      leafEntryId,
      windowStartOrdinal: window[0]?.ordinal ?? 0,
    }
    return this.value
  }
}

export function tailReaderPendingMessages(pendingConfirm: readonly PendingConfirm[]): Message[] {
  const messages: Message[] = []
  for (const pending of pendingConfirm) {
    const payload = pending.frame.payload
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue
    const entry = (payload as Record<string, unknown>)['entry']
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const derived = applyEntry(
      createInitialChatViewState(),
      entry as unknown as NonNullable<ConfirmedEntry['entry']>,
    ).messages[0]
    if (derived === undefined) continue
    messages.push({ ...derived, id: pending.key, status: 'complete' })
  }
  return messages
}

export function buildTailReaderSnapshot(
  sessionId: string,
  source: TailReaderSnapshotSource,
  query?: TailReaderSnapshotQuery,
): TailReaderSnapshot {
  const file = source.fileCache.read(source, query)
  const tracked = source.tracker.snapshot()
  const inflight: InflightSnapshot = tracked.state === 'known-present'
    ? tracked
    : {
      ...tracked,
      state: source.observedMessageStart || source.observedTurnComplete
        ? 'known-empty'
        : source.active === true
          ? 'unknown'
          : 'known-empty',
    }
  return {
    sessionId,
    ...file,
    watermark: source.tailOrdinal,
    pathVersion: source.pathVersion,
    inflight,
    pending: tailReaderPendingMessages(source.pendingConfirm),
    notices: [...source.notices.values()].sort((a, b) => a.afterOrdinal - b.afterOrdinal),
    fileChanges: [...source.fileChanges.values()].sort((a, b) => (a.afterOrdinal ?? -1) - (b.afterOrdinal ?? -1)),
  }
}

export function readTailReaderEntriesSince(
  filePath: string | undefined,
  cursor: number,
  alias: ReadonlyMap<string, string>,
  fromOrdinal: number,
): ConfirmedEntry[] {
  return selectActiveEntries(readTailFileEntries(filePath, cursor))
    .filter((item) => item.ordinal > fromOrdinal)
    .map((item) => {
      const entryId = typeof item.entry['id'] === 'string' ? item.entry['id'] : ''
      const key = alias.get(entryId)
      return {
        ordinal: item.ordinal,
        entryId,
        ...(key !== undefined ? { key } : {}),
        entry: item.entry as unknown as NonNullable<ConfirmedEntry['entry']>,
        type: typeof item.entry['type'] === 'string' ? item.entry['type'] : undefined,
      }
    })
}
