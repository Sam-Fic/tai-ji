import { statSync } from 'node:fs'
import type {
  ConfirmedEntry,
  FileChangeRecord,
  NoticeRecord,
  PathVersion,
  ServerMessage,
} from '@taiji/shared'
import { InflightTracker, MESSAGE_START_KIND } from './event-interpreter-inflight-tracker.js'
import { initializeTailFile, isRecord, readTailFileIdentityInfo, rememberRecentLine, type TailLine } from './tail-reader-file.js'
import { scanTailFileChunk } from './tail-reader-scan.js'
import { fileChangeRecordFromFrame, noticeRecordFromFrame } from './tail-reader-records.js'
import { frameKey, frameRoleAndDigest, lineMatchesPending, tailLineRole, withoutLegacyFields, type PendingConfirm } from './tail-reader-frame.js'
import { buildTailReaderSnapshot, readTailReaderEntriesSince, TailReaderFileSnapshotCache, tailReaderPendingMessages } from './tail-reader-snapshot.js'
import { TailReaderOrdinalIndex } from './tail-reader-ordinals.js'
import type { TailReaderDeps, TailReaderDump, TailReaderSnapshot, TailReaderSnapshotQuery, TailReaderTickTrigger } from './tail-reader-types.js'

export type { TailReaderDeps, TailReaderDump, TailReaderSnapshot, TailReaderSnapshotQuery } from './tail-reader-types.js'
export { TailReaderRegistry } from './tail-reader-registry.js'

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
  private lastStatSize = -1
  private identityCheckRequested = false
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
  private aliasRevision = 0
  private initializationMs = 0
  private readonly notices = new Map<string, NoticeRecord>()
  private readonly fileChanges = new Map<string, FileChangeRecord>()
  private readonly tracker = new InflightTracker()
  private readonly fileSnapshotCache = new TailReaderFileSnapshotCache()
  private readonly ordinalIndex = new TailReaderOrdinalIndex()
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

  get watermark(): number { return this.tailOrdinal }

  hasTailState(): boolean { return this.initialized }

  bumpPathVersion(): void {
    this.pathVersionValue = { ...this.pathVersionValue, n: this.pathVersionValue.n + 1 }
    this.fileSnapshotCache.clear()
  }

  private resetForFileRestart(): void {
    this.notices.clear()
    this.fileChanges.clear()
    this.pendingConfirm.length = 0
    this.unmatchedLines.length = 0
    this.recentLines.length = 0
    this.alias.clear()
    this.aliasRevision = 0
    this.ordinalIndex.reset()
    this.tracker.reset()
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
    const initStarted = performance.now()
    try {
      const state = initializeTailFile(filePath, this.pendingConfirm.length > 0, this.recentLines)
      this.cursor = state.cursor
      this.tailOrdinal = state.tailOrdinal
      this.tailEntryId = state.tailEntryId
      this.lastLineEntryId = state.lastLineEntryId
      this.logIdentity = state.logIdentity
      this.logFilePath = filePath
      this.lastStatSize = statSync(filePath).size
      this.ordinalIndex.initialize(state.ordinalByEntryId, state.ordinalMapComplete)
      this.initialized = true
      this.initializationMs = performance.now() - initStarted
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
    this.tick(pending, 'message-end')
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
        const record = noticeRecordFromFrame(frame, this.tailOrdinal)
        if (record !== undefined) this.notices.set(record.key, record)
        break
      }
      case 'message.file_changes':
      case 'message.changeSetInvalidated': {
        const record = fileChangeRecordFromFrame(frame, this.tailOrdinal, this.sessionId)
        if (record !== undefined) this.fileChanges.set(record.key, record)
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

  tick(prepared?: PendingConfirm, trigger: TailReaderTickTrigger = 'event'): void {
    let bytesRead = 0
    let identityBytesRead = 0
    let oversize = false
    let statMs = 0
    let identityMs = 0
    let readMs = 0
    let parseMs = 0
    const identityRequested = this.identityCheckRequested
    this.pathChangedThisTick = false
    try {
      if (!this.initializeFromDisk()) return
      const filePath = this.deps.resolveFile(this.sessionId)
      if (filePath === undefined) return
      let size: number
      const statStarted = performance.now()
      try {
        size = statSync(filePath).size
        statMs = performance.now() - statStarted
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[tail-reader] stat failed sid=${this.sessionId}:`, error)
        }
        return
      }
      const pathChanged = filePath !== this.logFilePath
      const sizeChanged = size !== this.lastStatSize
      const identityStarted = performance.now()
      const identityChanged = pathChanged || sizeChanged || identityRequested
        ? readTailFileIdentityInfo(filePath)
        : undefined
      identityMs = identityChanged === undefined ? 0 : performance.now() - identityStarted
      if (identityChanged !== undefined) identityBytesRead = identityChanged.bytesRead
      this.identityCheckRequested = false
      const identityMismatch = identityChanged !== undefined && this.logIdentity !== undefined
        && identityChanged.id !== undefined && identityChanged.id !== this.logIdentity
      const identityLost = identityChanged !== undefined && this.logIdentity !== undefined && identityChanged.id === undefined
      if (pathChanged || size < this.cursor || identityMismatch || identityLost) {
        this.restartFromDisk(filePath, identityChanged?.id)
        const restatStarted = performance.now()
        try {
          size = statSync(filePath).size
          statMs += performance.now() - restatStarted
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn(`[tail-reader] restat failed sid=${this.sessionId}:`, error)
          }
          return
        }
      } else if (identityChanged !== undefined) {
        this.logIdentity = identityChanged.id
        this.logFilePath = filePath
      }
      this.lastStatSize = size
      const scannedLines: TailLine[] = []
      const chainChangedLines = new Set<TailLine>()
      if (size > this.cursor) {
        let scan: ReturnType<typeof scanTailFileChunk>
        try {
          scan = scanTailFileChunk(filePath, this.cursor, this.tailOrdinal, size)
        } catch (error) {
          console.warn(`[tail-reader] read failed sid=${this.sessionId}:`, error)
          return
        }
        bytesRead = scan.bytesRead
        oversize = scan.oversize
        readMs = scan.readMs
        parseMs = scan.parseMs
        this.cursor = scan.cursor
        this.tailOrdinal = scan.tailOrdinal
        if (scan.malformed !== undefined) {
          console.warn(`[tail-reader] malformed JSON sid=${this.sessionId} ordinal=${scan.malformed.ordinal}; cursor held before line`)
          return
        }
        for (const line of scan.lines) {
          rememberRecentLine(this.recentLines, line)
          if (line.type === 'session') continue
          if (!this.pathChangedThisTick && this.lastLineEntryId !== undefined && line.parentId !== this.lastLineEntryId) {
            this.pathChangedThisTick = true
            this.bumpPathVersion()
            chainChangedLines.add(line)
          }
          if (line.entryId !== '') {
            this.tailEntryId = line.entryId
            this.lastLineEntryId = line.entryId
            this.ordinalIndex.note(line.entryId, line.ordinal)
          }
          scannedLines.push(line)
        }
      }
      this.ordinalIndex.markCompleteIfScanned(this.cursor, size)
      for (const line of scannedLines) {
        if (chainChangedLines.has(line)) this.pushCurrentSnapshot()
        this.processLine(line, prepared)
      }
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
      const initMs = this.initializationMs
      // 首次全量扫描只发生一次，单列 initMs；事件拍 p99 的 ms 不包含初始化。
      this.initializationMs = 0
      console.debug('[tail-reader] sample', JSON.stringify({
        sid: this.sessionId,
        trigger,
        identityRequested,
        ms: Number((statMs + identityMs + readMs + parseMs).toFixed(SAMPLE_PRECISION)),
        bytes: bytesRead + identityBytesRead,
        oversize,
        statMs: Number(statMs.toFixed(SAMPLE_PRECISION)),
        identityMs: Number(identityMs.toFixed(SAMPLE_PRECISION)),
        readMs: Number(readMs.toFixed(SAMPLE_PRECISION)),
        parseMs: Number(parseMs.toFixed(SAMPLE_PRECISION)),
        initMs: Number(initMs.toFixed(SAMPLE_PRECISION)),
      }))
    }
  }

  private restartFromDisk(filePath: string, identityId?: string): void {
    console.warn('[tail-reader] file identity changed; rebuilding snapshot', {
      sessionId: this.sessionId,
      pathVersion: this.pathVersionValue.n + 1,
    })
    this.bumpPathVersion()
    this.resetForFileRestart()
    this.cursor = 0
    this.tailOrdinal = -1
    this.tailEntryId = undefined
    this.logIdentity = identityId ?? readTailFileIdentityInfo(filePath).id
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
    this.aliasRevision += 1
    line.confirmed = true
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
    this.identityCheckRequested = query?.checkIdentity === true
    this.tick(undefined, this.identityCheckRequested ? 'snapshot-identity' : 'snapshot')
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
      aliasRevision: this.aliasRevision,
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
    this.deps.pushSnapshot(this.sessionId, this.snapshotInternal({ includeOversizeBodies: false, checkIdentity: false }))
  }

  entryOrdinals(): ReadonlyMap<string, number> { return this.ordinalIndex.read(this.deps.resolveFile(this.sessionId), this.alias) }

  entriesSince(fromOrdinal: number): ConfirmedEntry[] {
    return readTailReaderEntriesSince(this.deps.resolveFile(this.sessionId), this.cursor, this.alias, fromOrdinal)
  }

  confirms(sinceOrdinal = -1, activeOnly = true): ConfirmedEntry[] {
    return readTailReaderEntriesSince(this.deps.resolveFile(this.sessionId), this.cursor, this.alias, sinceOrdinal, activeOnly)
  }

  dump(sinceOrdinal?: number): TailReaderDump {
    this.tick(undefined, 'dump')
    return {
      cursor: this.cursor,
      watermark: this.tailOrdinal,
      pathVersion: this.pathVersion,
      leafEntryId: this.tailEntryId ?? null,
      confirms: this.confirms(sinceOrdinal, false),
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
