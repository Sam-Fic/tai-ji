import { readFileSync, statSync, openSync, closeSync, readSync } from 'node:fs'
import type {
  ConfirmedEntry,
  FileChangeRecord,
  NoticeRecord,
  PathVersion,
  ServerMessage,
} from '@taiji/shared'
import { InflightTracker, MESSAGE_START_KIND } from './event-interpreter-inflight-tracker.js'
import { isRecord, readTailFileIdentity, rememberRecentLine, scanTailLine, type TailLine } from './tail-reader-file.js'
import { frameKey, frameRoleAndDigest, lineMatchesPending, tailLineRole, withoutLegacyFields, type PendingConfirm } from './tail-reader-frame.js'
import { buildTailReaderSnapshot, readTailReaderEntriesSince, TailReaderFileSnapshotCache, tailReaderPendingMessages } from './tail-reader-snapshot.js'
import type { TailReaderDeps, TailReaderDump, TailReaderSnapshot, TailReaderSnapshotQuery } from './tail-reader-types.js'

export type { TailReaderDeps, TailReaderDump, TailReaderSnapshot, TailReaderSnapshotQuery } from './tail-reader-types.js'
export { TailReaderRegistry } from './tail-reader-registry.js'

const NEWLINE_BYTE = 0x0a
const UNMATCHED_LINE_LIMIT = 256
const SAMPLE_PRECISION = 3

/** per-session 文件尾读器；只保存游标、待确认、未配对行、别名、在途状态与提示/变更记录。 */
export class TailReader {
  private cursor = 0
  private tailOrdinal = -1
  private tailEntryId: string | undefined
  private lastLineEntryId: string | undefined
  private lastPiEntryId: string | undefined
  private logIdentity: string | undefined
  private logFilePath: string | undefined
  private initialized = false
  private pathChangedThisTick = false
  private pairingFailureNotified = false
  private observedMessageStart = false
  private observedTurnComplete = false
  private preparedResult: ServerMessage | undefined
  private readonly pendingConfirm: PendingConfirm[] = []
  private readonly unmatchedLines: TailLine[] = []
  private readonly recentLines: TailLine[] = []
  private readonly alias = new Map<string, string>()
  private readonly notices = new Map<string, NoticeRecord>()
  private readonly fileChanges = new Map<string, FileChangeRecord>()
  private readonly tracker = new InflightTracker()
  private readonly fileSnapshotCache = new TailReaderFileSnapshotCache()
  private pathVersionValue: PathVersion

  constructor(
    readonly sessionId: string,
    private readonly deps: TailReaderDeps,
  ) {
    this.pathVersionValue = { instance: deps.instance, n: 0 }
  }

  get pathVersion(): PathVersion {
    return { ...this.pathVersionValue }
  }

  hasTailState(): boolean { return this.initialized }

  bumpPathVersion(): void {
    this.pathVersionValue = { ...this.pathVersionValue, n: this.pathVersionValue.n + 1 }
    this.notices.clear()
    this.fileChanges.clear()
    this.pendingConfirm.length = 0
    this.unmatchedLines.length = 0
    this.recentLines.length = 0
    this.alias.clear()
    this.tracker.reset()
    this.fileSnapshotCache.clear()
    this.lastLineEntryId = undefined
    this.lastPiEntryId = undefined
  }

  get lastConfirmedPiEntryId(): string | undefined {
    return this.lastPiEntryId
  }

  notePiEntryId(entryId: string): void { this.lastPiEntryId = entryId }

  private initializeFromDisk(): boolean {
    if (this.initialized) return true
    const filePath = this.deps.resolveFile(this.sessionId)
    if (filePath === undefined) return false
    try {
      const buffer = readFileSync(filePath)
      const completeEnd = buffer.lastIndexOf(NEWLINE_BYTE) + 1
      const lines = buffer.subarray(0, completeEnd).toString('utf8').split('\n')
      if (lines.at(-1) === '') lines.pop()
      const hasPending = this.pendingConfirm.length > 0
      this.cursor = hasPending ? 0 : completeEnd
      this.tailOrdinal = hasPending ? -1 : lines.length - 1
      if (!hasPending) {
        for (let ordinal = 0; ordinal < lines.length; ordinal += 1) {
          const raw = lines[ordinal]!
          if (raw.trim() === '') continue
          const line = scanTailLine(raw, ordinal)
          if (line.malformed === true) continue
          rememberRecentLine(this.recentLines, line)
          if (line.type === 'session') {
            if (typeof line.entry?.['id'] === 'string') this.logIdentity = line.entry['id']
            continue
          }
          if (line.entryId !== '') {
            this.tailEntryId = line.entryId
            this.lastLineEntryId = line.entryId
          }
        }
      }
      this.logFilePath = filePath
      this.initialized = true
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[tail-reader] initialize failed sid=${this.sessionId}:`, error)
      }
      return false
    }
  }

  /** interpreter 写完 live key 后、send 前调用；同拍完成配对，返回唯一一帧。 */
  prepareMessageEnd(frame: ServerMessage): ServerMessage {
    const roleAndDigest = frameRoleAndDigest(frame)
    if (roleAndDigest === undefined) return frame
    const payload: Record<string, unknown> = isRecord(frame.payload) ? frame.payload : {}
    const key = frameKey(frame, roleAndDigest.role)
    if (key === '') {
      console.warn(`[tail-reader] assistant message_end without live key sid=${this.sessionId}; left unconfirmed`)
      return frame
    }
    payload['key'] = key
    const pending: PendingConfirm = {
      key,
      role: roleAndDigest.role,
      digest: roleAndDigest.digest,
      bytes: roleAndDigest.bytes,
      frame,
      forwarded: false,
    }
    this.pendingConfirm.push(pending)
    this.pairingFailureNotified = false
    this.tracker.onRecordAppended({ kind: 'message_end', key, payload })
    this.preparedResult = undefined
    this.tick(pending)
    const prepared = this.preparedResult
    this.preparedResult = undefined
    if (prepared !== undefined) return prepared
    pending.forwarded = true
    return { ...frame, payload: withoutLegacyFields(payload) }
  }

  drainPending(): void {
    this.tick()
  }

  observeFrame(frame: ServerMessage): void {
    if (frame.type === 'message.message_end') {
      const roleAndDigest = frameRoleAndDigest(frame)
      if (roleAndDigest === undefined) return
      const payload: Record<string, unknown> = isRecord(frame.payload) ? frame.payload : {}
      const key = frameKey(frame, roleAndDigest.role)
      if (key === '') return
      payload['key'] = key
      this.pendingConfirm.push({
        key,
        role: roleAndDigest.role,
        digest: roleAndDigest.digest,
        bytes: roleAndDigest.bytes,
        frame,
        forwarded: false,
      })
      this.tracker.onRecordAppended({ kind: 'message_end', key, payload })
      return
    }
    const payload: Record<string, unknown> = isRecord(frame.payload) ? frame.payload : {}
    const key = typeof payload['key'] === 'string' ? payload['key'] : ''
    switch (frame.type) {
      case 'message.message_start':
        this.observedMessageStart = true
        this.pairingFailureNotified = false
        this.tracker.onRecordAppended({ kind: MESSAGE_START_KIND, key, payload })
        break
      case 'message.block_end':
        this.tracker.onRecordAppended({ kind: 'block_end', key, payload })
        break
      case 'message.tool_call_start':
        this.tracker.onRecordAppended({ kind: 'tool_call_start', key, payload })
        break
      case 'message.tool_call_end':
        this.tracker.onRecordAppended({ kind: 'tool_call_end', key, payload })
        break
      case 'message.turn_complete':
        this.observedTurnComplete = true
        this.tracker.onRecordAppended({ kind: 'turn_complete', key, payload })
        this.drainPending()
        break
      case 'message.notice': {
        const kind = typeof payload['kind'] === 'string' ? payload['kind'] : undefined
        if (key === '' || kind === undefined) break
        this.notices.set(key, {
          key,
          kind,
          ...(typeof payload['text'] === 'string' ? { text: payload['text'] } : {}),
          ...(typeof payload['variant'] === 'string' ? { variant: payload['variant'] } : {}),
          ...(isRecord(payload['details']) ? { details: payload['details'] } : {}),
          afterOrdinal: typeof payload['afterOrdinal'] === 'number' ? payload['afterOrdinal'] : this.tailOrdinal,
        })
        break
      }
      case 'message.file_changes':
      case 'message.changeSetInvalidated': {
        const messageId = typeof payload['messageId'] === 'string' ? payload['messageId'] : undefined
        const recordKey = key !== '' ? key : messageId ?? this.sessionId
        const invalidated = frame.type === 'message.changeSetInvalidated'
        this.fileChanges.set(recordKey, {
          key: recordKey,
          status: invalidated
            ? 'superseded'
            : (payload['changeSetStatus'] as FileChangeRecord['status'] | undefined) ?? 'accumulating',
          ...(messageId !== undefined ? { messageId } : {}),
          ...(Array.isArray(payload['fileChanges']) ? { fileChanges: payload['fileChanges'] as FileChangeRecord['fileChanges'] } : {}),
          isFullSet: invalidated ? false : payload['isFullSet'] === true,
          afterOrdinal: this.tailOrdinal,
        })
        break
      }
      case 'message.bashStart':
      case 'message.bashAborted':
        this.tracker.onRecordAppended({ kind: frame.type.slice('message.'.length), key, payload })
        break
      case 'message.bashResult':
        // pi 的 bash_execution_update 先于终态落盘；RPC 响应后 bashResult 到达时文件才包含
        // bashExecution entry。此处补一次尾读，避免零翻译事件修复仍读在落盘之前。
        this.tick()
        break
      default:
        this.tracker.observe(frame)
    }
  }

  tick(prepared?: PendingConfirm): void {
    const started = performance.now()
    let bytesRead = 0
    let oversize = false
    let fileMs = 0
    this.pathChangedThisTick = false
    try {
      if (!this.initializeFromDisk()) return
      const filePath = this.deps.resolveFile(this.sessionId)
      if (filePath === undefined) return
      let size: number
      try {
        size = statSync(filePath).size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[tail-reader] stat failed sid=${this.sessionId}:`, error)
        }
        return
      }
      const identity = readTailFileIdentity(filePath)
      if (size < this.cursor || filePath !== this.logFilePath
        || (identity !== undefined && this.logIdentity !== undefined && identity !== this.logIdentity)) {
        this.restartFromDisk(filePath)
        try {
          size = statSync(filePath).size
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn(`[tail-reader] restat failed sid=${this.sessionId}:`, error)
          }
          return
        }
      } else if (identity !== undefined) {
        this.logIdentity = identity
      }
      fileMs = performance.now() - started
      if (size > this.cursor) {
        const length = size - this.cursor
        const buffer = Buffer.alloc(length)
        let read = 0
        try {
          const fd = openSync(filePath, 'r')
          try {
            read = readSync(fd, buffer, 0, length, this.cursor)
          } finally {
            closeSync(fd)
          }
        } catch (error) {
          console.warn(`[tail-reader] read failed sid=${this.sessionId}:`, error)
          return
        }
        bytesRead = read
        const chunk = buffer.subarray(0, read)
        const lastNewline = chunk.lastIndexOf(NEWLINE_BYTE)
        if (lastNewline < 0) return
        const complete = chunk.subarray(0, lastNewline + 1)
        const lines = complete.toString('utf8').split('\n')
        lines.pop()
        let nextCursor = this.cursor
        for (const raw of lines) {
          const lineStart = nextCursor
          nextCursor += Buffer.byteLength(raw, 'utf8') + 1
          const line = scanTailLine(raw, this.tailOrdinal + 1)
          if (line.malformed === true) {
            this.cursor = lineStart
            console.warn(`[tail-reader] malformed JSON sid=${this.sessionId} ordinal=${line.ordinal}; cursor held before line`)
            return
          }
          const ordinal = line.ordinal
          this.tailOrdinal = ordinal
          this.cursor = nextCursor
          oversize ||= line.oversize
          rememberRecentLine(this.recentLines, line)
          if (line.type === 'session') continue
          let chainChanged = false
          if (!this.pathChangedThisTick && this.lastLineEntryId !== undefined && line.parentId !== this.lastLineEntryId) {
            this.pathChangedThisTick = true
            chainChanged = true
            this.bumpPathVersion()
          }
          if (line.entryId !== '') {
            this.tailEntryId = line.entryId
            this.lastLineEntryId = line.entryId
          }
          if (chainChanged) {
            rememberRecentLine(this.recentLines, line)
            this.pushCurrentSnapshot()
          }
          this.processLine(line, prepared)
        }
      }
      fileMs = performance.now() - started
      this.matchLines(this.unmatchedLines, prepared)
      if (this.pendingConfirm.length > 0) this.matchLines(this.recentLines, prepared, true)
      if (this.unmatchedLines.length > UNMATCHED_LINE_LIMIT) {
        console.warn('[tail-reader] unmatched line budget exceeded', {
          sessionId: this.sessionId,
          count: this.unmatchedLines.length,
          limit: UNMATCHED_LINE_LIMIT,
        })
        this.unmatchedLines.length = 0
        this.pushCurrentSnapshot()
      }
      const head = this.pendingConfirm[0]
      if (head !== undefined && this.unmatchedLines.length === 0 && !head.forwarded) {
        head.forwarded = true
        const frame = { ...head.frame, payload: withoutLegacyFields(isRecord(head.frame.payload) ? head.frame.payload : {}) }
        if (head === prepared) this.preparedResult = frame
        else this.deps.send(this.sessionId, frame)
      }
      const pairingIncomplete = this.observedTurnComplete
        ? this.pendingConfirm.length > 0 || this.unmatchedLines.length > 0
        : this.pendingConfirm.length > 0 && this.unmatchedLines.length > 0
      if (pairingIncomplete && !this.pairingFailureNotified) {
        this.pairingFailureNotified = true
        console.warn(this.observedTurnComplete
          ? '[tail-reader] pending after turn complete'
          : '[tail-reader] confirmation pairing incomplete', {
          sessionId: this.sessionId,
          role: this.pendingConfirm[0]?.role,
          key: this.pendingConfirm[0]?.key,
          watermark: this.tailOrdinal,
          cursor: this.cursor,
          pending: this.pendingConfirm.length,
          unmatched: this.unmatchedLines.length,
        })
        this.pushCurrentSnapshot()
      }
    } finally {
      console.debug('[tail-reader] sample', JSON.stringify({
        sid: this.sessionId,
        ms: Number((fileMs || (performance.now() - started)).toFixed(SAMPLE_PRECISION)),
        bytes: bytesRead,
        oversize,
      }))
    }
  }

  private restartFromDisk(filePath: string): void {
    console.warn('[tail-reader] file identity changed; rebuilding snapshot', {
      sessionId: this.sessionId,
      pathVersion: this.pathVersionValue.n + 1,
    })
    this.bumpPathVersion()
    this.cursor = 0
    this.tailOrdinal = -1
    this.tailEntryId = undefined
    this.logIdentity = readTailFileIdentity(filePath)
    this.initialized = false
    this.observedMessageStart = false
    this.observedTurnComplete = false
    this.pairingFailureNotified = false
    this.initializeFromDisk()
    this.pushCurrentSnapshot()
  }

  private processLine(line: TailLine, prepared?: PendingConfirm): void {
    const role = tailLineRole(line)
    if (role === 'system') {
      this.emitConfirmation(line)
      return
    }
    if (role !== undefined) {
      const pendingIndex = this.pendingConfirm.findIndex((item) => lineMatchesPending(line, item))
      if (pendingIndex >= 0) {
        const [pending] = this.pendingConfirm.splice(pendingIndex, 1)
        if (pending === prepared) this.preparedResult = this.buildPairedFrame(pending!, line)
        else this.pair(pending!, line)
        return
      }
      if (role === 'custom') {
        this.emitConfirmation(line)
        return
      }
      if (line.oversize) {
        this.emitConfirmation(line)
        return
      }
      this.unmatchedLines.push(line)
      return
    }
    this.emitConfirmation(line)
  }

  private matchLines(lines: TailLine[], prepared?: PendingConfirm, fromRecent = false): void {
    for (let index = 0; index < lines.length;) {
      const line = lines[index]!
      if (line.confirmed === true) {
        index += 1
        continue
      }
      const pendingIndex = this.pendingConfirm.findIndex((item) => lineMatchesPending(line, item))
      if (pendingIndex < 0) {
        index += 1
        continue
      }
      const [pending] = this.pendingConfirm.splice(pendingIndex, 1)
      lines.splice(index, 1)
      if (fromRecent) {
        const unmatchedIndex = this.unmatchedLines.findIndex((item) => item.ordinal === line.ordinal)
        if (unmatchedIndex >= 0) this.unmatchedLines.splice(unmatchedIndex, 1)
      }
      if (pending === prepared) this.preparedResult = this.buildPairedFrame(pending!, line)
      else this.pair(pending!, line)
    }
  }

  private buildPairedFrame(pending: PendingConfirm, line: TailLine): ServerMessage {
    this.alias.set(line.entryId, pending.key)
    const payload: Record<string, unknown> = withoutLegacyFields(isRecord(pending.frame.payload) ? pending.frame.payload : {})
    payload['key'] = pending.key
    payload['ordinal'] = line.ordinal
    payload['entryId'] = line.entryId
    if (line.entry !== undefined) payload['entry'] = line.entry
    else delete payload['entry']
    return { ...pending.frame, payload }
  }

  private pair(pending: PendingConfirm, line: TailLine): void {
    this.deps.send(this.sessionId, this.buildPairedFrame(pending, line))
  }

  private emitConfirmation(line: TailLine): void {
    line.confirmed = true
    this.deps.send(this.sessionId, {
      type: 'message.entry_appended',
      payload: {
        sessionId: this.sessionId,
        ordinal: line.ordinal,
        entryId: line.entryId,
        ...(line.entry !== undefined ? { entry: line.entry } : {}),
        ...(line.type !== undefined ? { type: line.type } : {}),
      },
    })
  }

  snapshot(query?: TailReaderSnapshotQuery): TailReaderSnapshot {
    this.tick()
    return this.snapshotInternal(query)
  }

  private snapshotInternal(query?: TailReaderSnapshotQuery): TailReaderSnapshot {
    return buildTailReaderSnapshot(this.sessionId, {
      filePath: this.deps.resolveFile(this.sessionId),
      cursor: this.cursor,
      tailOrdinal: this.tailOrdinal,
      tailEntryId: this.tailEntryId,
      pathVersion: this.pathVersion,
      alias: this.alias,
      tracker: this.tracker,
      observedMessageStart: this.observedMessageStart,
      observedTurnComplete: this.observedTurnComplete,
      active: this.deps.isActive?.(this.sessionId),
      pendingConfirm: this.pendingConfirm,
      notices: this.notices,
      fileChanges: this.fileChanges,
      fileCache: this.fileSnapshotCache,
    }, query)
  }

  private pushCurrentSnapshot(): void {
    if (this.deps.pushSnapshot === undefined) return
    this.deps.pushSnapshot(this.sessionId, this.snapshotInternal())
  }

  entriesSince(fromOrdinal: number): ConfirmedEntry[] {
    return readTailReaderEntriesSince(this.deps.resolveFile(this.sessionId), this.cursor, this.alias, fromOrdinal)
  }

  confirms(sinceOrdinal = -1): ConfirmedEntry[] {
    return this.entriesSince(sinceOrdinal)
  }

  dump(sinceOrdinal?: number): TailReaderDump {
    this.tick()
    return {
      cursor: this.cursor,
      watermark: this.tailOrdinal,
      pathVersion: this.pathVersion,
      leafEntryId: this.tailEntryId ?? null,
      confirms: this.confirms(sinceOrdinal),
      pending: tailReaderPendingMessages(this.pendingConfirm),
      aliases: [...this.alias.entries()].map(([entryId, key]) => ({ entryId, key })),
      notices: [...this.notices.values()].sort((a, b) => a.afterOrdinal - b.afterOrdinal),
      fileChanges: [...this.fileChanges.values()].sort((a, b) => (a.afterOrdinal ?? -1) - (b.afterOrdinal ?? -1)),
    }
  }

  blockText(key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined {
    return this.tracker.blockText(key, contentIndex)
  }
}
