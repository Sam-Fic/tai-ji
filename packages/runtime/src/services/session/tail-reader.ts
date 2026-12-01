import { readFileSync, statSync, openSync, closeSync, readSync } from 'node:fs'
import type {
  ConfirmedEntry,
  FileChangeRecord,
  InflightSnapshot,
  Message,
  NoticeRecord,
  PathVersion,
  ServerMessage,
} from '@taiji/shared'
import { applyEntry, createInitialChatViewState, replayEntries } from '../../../../core/src/domain/chat/apply-entry.js'
import { InflightTracker, MESSAGE_START_KIND } from './event-interpreter-inflight-tracker.js'
import { countUserTurns, isRecord, readTailFileEntries, rememberRecentLine, selectActiveEntries, selectWindowEntries } from './tail-reader-file.js'
import { confirmedLine, digestOf, frameKey, frameRoleAndDigest, lineMatchesPending, messageRole, withoutLegacyFields, type PendingConfirm } from './tail-reader-frame.js'

const NEWLINE_BYTE = 0x0a

export interface TailReaderSnapshot { // oe-exempt:20261201:framework:快照装配端口契约，单实现常态
  sessionId: string
  messages: Message[]
  truncated: boolean
  loadedTurns: number
  totalTurnsEstimate: number
  watermark: number
  pathVersion: PathVersion
  leafEntryId: string | null
  windowStartOrdinal: number
  inflight: InflightSnapshot
  pending: Message[]
  notices: NoticeRecord[]
  fileChanges: FileChangeRecord[]
}

export interface TailReaderDump { // oe-exempt:20261201:framework:诊断导出端口契约，单实现常态
  cursor: number
  watermark: number
  pathVersion: PathVersion
  leafEntryId: string | null
  confirms: ConfirmedEntry[]
  pending: Message[]
  aliases: Array<{ entryId: string; key: string }>
  notices: NoticeRecord[]
  fileChanges: FileChangeRecord[]
}

export interface TailReaderDeps { // oe-exempt:20261201:framework:组合根注入契约，单实现常态
  resolveFile(sessionId: string): string | undefined
  send(sessionId: string, frame: ServerMessage): void
  instance: string
  isActive?(sessionId: string): boolean
}

/** per-session 文件尾读器；只保存游标、待确认、未配对行、别名、在途状态与提示/变更记录。 */
export class TailReader {
  private cursor = 0
  private tailOrdinal = -1
  private tailEntryId: string | undefined
  private initialized = false
  private observedMessageStart = false
  private observedTurnComplete = false
  private preparedResult: ServerMessage | undefined
  private readonly pendingConfirm: PendingConfirm[] = []
  private readonly unmatchedLines: ConfirmedEntry[] = []
  private readonly recentLines: ConfirmedEntry[] = []
  private readonly alias = new Map<string, string>()
  private readonly notices = new Map<string, NoticeRecord>()
  private readonly fileChanges = new Map<string, FileChangeRecord>()
  private readonly tracker = new InflightTracker()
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

  get watermark(): number {
    return this.tailOrdinal
  }

  hasTailState(): boolean {
    return this.initialized
  }

  bumpPathVersion(): void {
    this.pathVersionValue = { ...this.pathVersionValue, n: this.pathVersionValue.n + 1 }
    this.notices.clear()
    this.fileChanges.clear()
  }

  private filePath(): string | undefined {
    return this.deps.resolveFile(this.sessionId)
  }

  private initializeFromDisk(): boolean {
    if (this.initialized) return true
    const filePath = this.filePath()
    if (filePath === undefined) return false
    try {
      const buffer = readFileSync(filePath)
      const completeEnd = buffer.lastIndexOf(NEWLINE_BYTE) + 1
      const lines = buffer.subarray(0, completeEnd).toString('utf8').split('\n').filter((line) => line.trim() !== '')
      const hasPending = this.pendingConfirm.length > 0
      this.cursor = hasPending ? 0 : completeEnd
      this.tailOrdinal = hasPending ? -1 : lines.length - 1
      if (!hasPending) {
        for (let ordinal = 0; ordinal < lines.length; ordinal += 1) {
          let entry: unknown
          try {
            entry = JSON.parse(lines[ordinal]!)
          } catch {
            break
          }
          if (!isRecord(entry)) continue
          rememberRecentLine(this.recentLines, confirmedLine(entry, ordinal))
          if (entry['type'] !== 'session' && typeof entry['id'] === 'string') this.tailEntryId = entry['id']
        }
      }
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
      frame,
      forwarded: false,
    }
    this.pendingConfirm.push(pending)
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
    for (const pending of this.pendingConfirm) {
      console.warn('[tail-reader] pending after turn complete', {
        sessionId: this.sessionId,
        role: pending.role,
        key: pending.key,
        watermark: this.tailOrdinal,
        cursor: this.cursor,
      })
    }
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
    if (!this.initializeFromDisk()) return
    const filePath = this.filePath()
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
    if (size < this.cursor) {
      console.warn(`[tail-reader] file shrank sid=${this.sessionId}; full rewrite handling belongs to filelog-runtime`)
      return
    }
    if (size > this.cursor) {
      const length = size - this.cursor
      const buffer = Buffer.alloc(length)
      let bytesRead = 0
      try {
        const fd = openSync(filePath, 'r')
        try {
          bytesRead = readSync(fd, buffer, 0, length, this.cursor)
        } finally {
          closeSync(fd)
        }
      } catch (error) {
        console.warn(`[tail-reader] read failed sid=${this.sessionId}:`, error)
        return
      }
      const chunk = buffer.subarray(0, bytesRead)
      const lastNewline = chunk.lastIndexOf(NEWLINE_BYTE)
      if (lastNewline < 0) return
      const complete = chunk.subarray(0, lastNewline + 1)
      const lines = complete.toString('utf8').split('\n')
      lines.pop()
      let nextCursor = this.cursor
      for (const line of lines) {
        const lineStart = nextCursor
        nextCursor += Buffer.byteLength(line, 'utf8') + 1
        let entry: unknown
        try {
          entry = JSON.parse(line)
        } catch (error) {
          this.cursor = lineStart
          console.warn(`[tail-reader] malformed JSON sid=${this.sessionId} ordinal=${this.tailOrdinal + 1}; cursor held before line:`, error)
          return
        }
        if (!isRecord(entry)) continue
        const ordinal = this.tailOrdinal + 1
        this.tailOrdinal = ordinal
        this.cursor = nextCursor
        rememberRecentLine(this.recentLines, confirmedLine(entry, ordinal))
        if (entry['type'] === 'session') continue
        if (typeof entry['id'] === 'string') this.tailEntryId = entry['id']
        this.processLine(entry, ordinal, prepared)
      }
    }
    this.matchBufferedLines(prepared)
    if (this.pendingConfirm.length > 0) this.matchRecentLines(prepared)
    const head = this.pendingConfirm[0]
    if (head !== undefined && this.unmatchedLines.length === 0 && !head.forwarded) {
      head.forwarded = true
      const frame = { ...head.frame, payload: withoutLegacyFields(isRecord(head.frame.payload) ? head.frame.payload : {}) }
      if (head === prepared) this.preparedResult = frame
      else this.sendFrame(frame)
    }
  }

  private processLine(entry: Record<string, unknown>, ordinal: number, prepared?: PendingConfirm): void {
    const entryId = typeof entry['id'] === 'string' ? entry['id'] : ''
    const type = typeof entry['type'] === 'string' ? entry['type'] : ''
    const role = messageRole(entry)
    if (role === 'system') {
      this.emitConfirmation({ ordinal, entryId, entry: entry as unknown as NonNullable<ConfirmedEntry['entry']>, type })
      return
    }
    if (role !== undefined) {
      const digest = digestOf(entry, role)
      const pendingIndex = this.pendingConfirm.findIndex((item) => item.role === role && item.digest === digest)
      if (pendingIndex >= 0) {
        const [pending] = this.pendingConfirm.splice(pendingIndex, 1)
        if (pending === prepared) this.preparedResult = this.buildPairedFrame(pending!, entry, ordinal, entryId)
        else this.pair(pending!, entry, ordinal, entryId)
        return
      }
      if (role === 'custom') {
        this.emitConfirmation({ ordinal, entryId, entry: entry as unknown as NonNullable<ConfirmedEntry['entry']>, type })
        return
      }
      this.unmatchedLines.push({ ordinal, entryId, entry: entry as unknown as NonNullable<ConfirmedEntry['entry']>, type })
      return
    }
    this.emitConfirmation({ ordinal, entryId, entry: entry as unknown as NonNullable<ConfirmedEntry['entry']>, type })
  }

  private matchBufferedLines(prepared?: PendingConfirm): void {
    this.matchLines(this.unmatchedLines, prepared)
  }

  private matchRecentLines(prepared?: PendingConfirm): void {
    this.matchLines(this.recentLines, prepared)
  }

  private matchLines(lines: ConfirmedEntry[], prepared?: PendingConfirm): void {
    for (let index = 0; index < lines.length;) {
      const line = lines[index]!
      const pendingIndex = this.pendingConfirm.findIndex((item) => lineMatchesPending(line, item))
      if (pendingIndex < 0) {
        index += 1
        continue
      }
      const [pending] = this.pendingConfirm.splice(pendingIndex, 1)
      lines.splice(index, 1)
      if (pending === prepared) this.preparedResult = this.buildPairedFrame(pending!, line.entry as unknown as Record<string, unknown>, line.ordinal, line.entryId)
      else this.pair(pending!, line.entry as unknown as Record<string, unknown>, line.ordinal, line.entryId)
    }
  }

  private buildPairedFrame(pending: PendingConfirm, entry: Record<string, unknown>, ordinal: number, entryId: string): ServerMessage {
    this.alias.set(entryId, pending.key)
    const payload: Record<string, unknown> = withoutLegacyFields(isRecord(pending.frame.payload) ? pending.frame.payload : {})
    payload['key'] = pending.key
    payload['ordinal'] = ordinal
    payload['entryId'] = entryId
    payload['entry'] = entry
    return { ...pending.frame, payload }
  }

  private pair(pending: PendingConfirm, entry: Record<string, unknown>, ordinal: number, entryId: string): void {
    this.sendFrame(this.buildPairedFrame(pending, entry, ordinal, entryId))
  }

  private emitConfirmation(confirmation: ConfirmedEntry): void {
    this.sendFrame({
      type: 'message.entry_appended',
      payload: { sessionId: this.sessionId, ...confirmation },
    })
  }

  private sendFrame(frame: ServerMessage): void {
    this.deps.send(this.sessionId, frame)
  }

  private pendingMessages(): Message[] {
    const messages: Message[] = []
    for (const pending of this.pendingConfirm) {
      const payload: Record<string, unknown> = isRecord(pending.frame.payload) ? pending.frame.payload : {}
      const entry = payload['entry']
      if (!isRecord(entry)) continue
      const derived = applyEntry(createInitialChatViewState(), entry as unknown as NonNullable<ConfirmedEntry['entry']>).messages[0]
      if (derived === undefined) continue
      messages.push({ ...derived, id: pending.key, status: 'complete' })
    }
    return messages
  }

  snapshot(query?: { limitTurns?: number; maxBytes?: number }): TailReaderSnapshot {
    this.tick()
    const active = selectActiveEntries(readTailFileEntries(this.filePath(), this.cursor))
    const window = selectWindowEntries(active, query)
    const ordinalByEntryId = new Map<string, number>()
    for (const item of window) {
      if (typeof item.entry['id'] === 'string') ordinalByEntryId.set(item.entry['id'], item.ordinal)
    }
    const replayed = replayEntries(window.map((item) => item.entry as unknown as NonNullable<ConfirmedEntry['entry']>)).messages.map((message) => {
      const ordinal = message.piEntryId === undefined ? undefined : ordinalByEntryId.get(message.piEntryId)
      const key = message.piEntryId === undefined ? undefined : this.alias.get(message.piEntryId)
      return {
        ...message,
        ...(key !== undefined ? { id: key } : {}),
        ...(ordinal !== undefined ? { ordinal } : {}),
      }
    })
    const tracked = this.tracker.snapshot()
    const inflight: InflightSnapshot = tracked.state === 'known-present'
      ? tracked
      : {
        ...tracked,
        state: this.observedMessageStart || this.observedTurnComplete
          ? 'known-empty'
          : this.deps.isActive?.(this.sessionId) === true
            ? 'unknown'
            : 'known-empty',
      }
    const messages = replayed
    const totalTurns = countUserTurns(active)
    return {
      sessionId: this.sessionId,
      messages,
      truncated: window.length < active.length,
      loadedTurns: countUserTurns(window),
      totalTurnsEstimate: totalTurns,
      watermark: this.tailOrdinal,
      pathVersion: this.pathVersion,
      leafEntryId: this.tailEntryId ?? null,
      windowStartOrdinal: window[0]?.ordinal ?? 0,
      inflight,
      pending: this.pendingMessages(),
      notices: [...this.notices.values()].sort((a, b) => a.afterOrdinal - b.afterOrdinal),
      fileChanges: [...this.fileChanges.values()].sort((a, b) => (a.afterOrdinal ?? -1) - (b.afterOrdinal ?? -1)),
    }
  }

  entriesSince(fromOrdinal: number): ConfirmedEntry[] {
    const entries = selectActiveEntries(readTailFileEntries(this.filePath(), this.cursor))
    return entries
      .filter((item) => item.ordinal > fromOrdinal)
      .map((item) => {
        const entryId = typeof item.entry['id'] === 'string' ? item.entry['id'] : ''
        const key = this.alias.get(entryId)
        return {
          ordinal: item.ordinal,
          entryId,
          ...(key !== undefined ? { key } : {}),
          entry: item.entry as unknown as NonNullable<ConfirmedEntry['entry']>,
          type: typeof item.entry['type'] === 'string' ? item.entry['type'] : undefined,
        }
      })
  }

  confirms(): ConfirmedEntry[] {
    return this.entriesSince(-1)
  }

  aliases(): Array<{ entryId: string; key: string }> {
    return [...this.alias.entries()].map(([entryId, key]) => ({ entryId, key }))
  }

  dump(): TailReaderDump {
    this.tick()
    return {
      cursor: this.cursor,
      watermark: this.tailOrdinal,
      pathVersion: this.pathVersion,
      leafEntryId: this.tailEntryId ?? null,
      confirms: this.confirms(),
      pending: this.pendingMessages(),
      aliases: this.aliases(),
      notices: [...this.notices.values()].sort((a, b) => a.afterOrdinal - b.afterOrdinal),
      fileChanges: [...this.fileChanges.values()].sort((a, b) => (a.afterOrdinal ?? -1) - (b.afterOrdinal ?? -1)),
    }
  }

  blockText(key: string, contentIndex: number): { type: 'text' | 'thinking'; text: string; closed: boolean } | undefined {
    return this.tracker.blockText(key, contentIndex)
  }
}

export class TailReaderRegistry {
  private readonly readers = new Map<string, TailReader>()

  constructor(private readonly deps: TailReaderDeps) {}

  ensure(sessionId: string): TailReader {
    let reader = this.readers.get(sessionId)
    if (reader === undefined) {
      reader = new TailReader(sessionId, this.deps)
      this.readers.set(sessionId, reader)
    }
    return reader
  }

  get(sessionId: string): TailReader | undefined {
    return this.readers.get(sessionId)
  }

  has(sessionId: string): boolean {
    return this.readers.has(sessionId)
  }

  bumpPathVersion(sessionId: string): void {
    this.ensure(sessionId).bumpPathVersion()
  }

  dispose(sessionId: string): void {
    this.readers.delete(sessionId)
  }
}
