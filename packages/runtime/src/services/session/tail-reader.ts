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
import { frameKey, frameRoleAndDigest, lineMatchesPending, shortDigest, tailLineRole, withoutLegacyFields, type PendingConfirm } from './tail-reader-frame.js'
import { buildTailReaderSnapshot, readSegmentsSidecarSync, readTailReaderEntriesSince, TailReaderFileSnapshotCache, tailReaderPendingMessages } from './tail-reader-snapshot.js'
import { TailReaderFileIndex } from './tail-reader-file-index.js'
import type { TailReaderDeps, TailReaderDump, TailReaderSnapshot, TailReaderSnapshotQuery, TailReaderTickTrigger } from './tail-reader-types.js'

export type { TailReaderDeps, TailReaderDump, TailReaderSnapshot, TailReaderSnapshotQuery } from './tail-reader-types.js'
export { TailReaderRegistry } from './tail-reader-registry.js'

const UNMATCHED_LINE_LIMIT = 256
const SAMPLE_PRECISION = 3
/** 同一坏行的有界跳过阈值（filelog F-03）：连续两拍仍在同一序号位 → 跳过该行越过。 */
const MALFORMED_SKIP_STRIKES = 2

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
  private malformedStrikes = { ordinal: -1, count: 0 }
  /**
   * [prune B5-2/C7-1] 本拍/本次快照装配期间的读失败信号：在场时显式快照回错误形态、
   * 推送跳过——读错误绝不折叠成「文件身份变化」或空快照。每拍 tick 开始时复位。
   */
  private readFailure: string | undefined
  /** [prune A1-2/B4-3] tracker 开启时刻的水位：ordinal ≤ 该值的行免疫快照前缀排除。 */
  private trackerFloorOrdinal: number | undefined
  private readonly skippedMalformedOrdinals = new Set<number>()
  private readonly pendingConfirm: PendingConfirm[] = []
  private readonly unmatchedLines: TailLine[] = []
  private readonly recentLines: TailLine[] = []
  private readonly alias = new Map<string, string>()
  private aliasRevision = 0
  /** 已向消费方发出确认（配对或直通）的 entryId 集合：快照装配排除待配对行的判据。 */
  private readonly confirmedEntryIds = new Set<string>()
  private confirmationsRevisionValue = 0
  private initializationMs = 0
  private readonly notices = new Map<string, NoticeRecord>()
  private readonly fileChanges = new Map<string, FileChangeRecord>()
  private readonly tracker = new InflightTracker()
  private readonly fileSnapshotCache = new TailReaderFileSnapshotCache()
  private readonly fileIndex = new TailReaderFileIndex()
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
    this.confirmedEntryIds.clear()
    this.confirmationsRevisionValue = 0
    this.skippedMalformedOrdinals.clear()
    this.malformedStrikes = { ordinal: -1, count: 0 }
    this.fileIndex.reset()
    this.tracker.reset()
    this.trackerFloorOrdinal = undefined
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
      const state = initializeTailFile(filePath, this.recentLines)
      this.cursor = state.cursor
      this.tailOrdinal = state.tailOrdinal
      this.tailEntryId = state.tailEntryId
      this.lastLineEntryId = state.lastLineEntryId
      this.logIdentity = state.logIdentity
      this.logFilePath = filePath
      this.lastStatSize = statSync(filePath).size
      this.fileIndex.initialize(state)
      this.initialized = true
      this.initializationMs = performance.now() - initStarted
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[tail-reader] initialize failed sid=${this.sessionId}:`, error)
        // 读失败 ≠ 空会话（B5-2）：显式请求必须回错误形态而非成功空快照。
        this.readFailure = error instanceof Error ? error.message : String(error)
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
      digestKey: shortDigest(roleAndDigest.digest),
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
        digestKey: shortDigest(roleAndDigest.digest),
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
        // 新回合开始：回合终态标志复位（filelog F-01 turn_complete flush 的前提——否则
        // 下一回合的文件领先行会被误判「无 live 对应」提前确认，后到的 message_end 永不配对）
        this.observedTurnComplete = false
        this.pairingFailureNotified = false
        // [prune A1-2/B4-3] tracker 空转非空（新回合开启）时刻的水位：ordinal ≤ 该值的
        // 窗口行是历史事实行，快照前缀排除对它们免疫。
        if ((this.tracker.snapshot().openMessages?.length ?? 0) === 0) {
          this.trackerFloorOrdinal = this.tailOrdinal
        }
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
    this.readFailure = undefined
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
          this.readFailure = error instanceof Error ? error.message : String(error)
        }
        return
      }
      const pathChanged = filePath !== this.logFilePath
      const identityStarted = performance.now()
      const identityChanged = pathChanged || size < this.lastStatSize || identityRequested
        ? readTailFileIdentityInfo(filePath)
        : undefined
      identityMs = identityChanged === undefined ? 0 : performance.now() - identityStarted
      if (identityChanged !== undefined) {
        identityBytesRead = identityChanged.bytesRead
        // [prune B5-2/C7-1] 读错误与「文件身份变化」严格分流：EACCES / EISDIR / EBUSY /
        // 非常规文件占位等瞬时读失败走单一降级出口——保留上一良好状态、游标不前进、
        // 不递增 pathVersion、不推快照、不清提示/别名/待确认；只有 status:'ok' 的读数
        // 才允许参与身份变化判定（id 缺省 = header 不可解析，不重启、不逐拍递增）。
        if (identityChanged.status === 'error') {
          this.readFailure = identityChanged.reason // PRUNE-C7-1-HOLD-SIGNAL
          return
        }
      }
      this.identityCheckRequested = false
      const identityMismatch = identityChanged !== undefined && this.logIdentity !== undefined
        && identityChanged.id !== undefined && identityChanged.id !== this.logIdentity
      if (pathChanged || size < this.cursor || identityMismatch) {
        this.restartFromDisk(filePath, identityChanged?.id)
        const restatStarted = performance.now()
        try {
          size = statSync(filePath).size
          statMs += performance.now() - restatStarted
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.warn(`[tail-reader] restat failed sid=${this.sessionId}:`, error)
            this.readFailure = error instanceof Error ? error.message : String(error)
          }
          return
        }
      } else if (identityChanged !== undefined && identityChanged.id !== undefined) {
        // header 可解析才刷新已建立的身份；不可解析（截断/BOM 外形态）保留原值——身份核对
        // 语义是「能核对才裁决」，不因单次读不出 header 丢掉已确立的身份（B5-4/S3）。
        this.logIdentity = identityChanged.id
      }
      this.lastStatSize = size
      const scannedLines: TailLine[] = []
      const chainChangedLines = new Set<TailLine>()
      if (size > this.cursor) {
        let scan: ReturnType<typeof scanTailFileChunk>
        try {
          // filelog F-03：同一坏行连续 MALFORMED_SKIP_STRIKES 拍（游标仍停在它之前）→
          // 有界跳过（坏行占序号位后越过），防持久坏行把尾读永久卡死；其余情况游标停坏行前重试
          const skip = this.malformedStrikes.ordinal === this.tailOrdinal + 1
            && this.malformedStrikes.count >= MALFORMED_SKIP_STRIKES
          scan = scanTailFileChunk(filePath, this.cursor, this.tailOrdinal, size, skip ? { malformedAction: 'skip' } : undefined)
        } catch (error) {
          console.warn(`[tail-reader] read failed sid=${this.sessionId}:`, error)
          this.readFailure = error instanceof Error ? error.message : String(error)
          return
        }
        bytesRead = scan.bytesRead
        oversize = scan.oversize
        readMs = scan.readMs
        parseMs = scan.parseMs
        this.cursor = scan.cursor
        this.tailOrdinal = scan.tailOrdinal
        // 坏行**之前**的同拍有效行按正常路径处理（filelog F-03：旧实现在处理 scan.lines 之前
        // 就因 malformed 提前返回，坏行前的合法行被整体跳过且永不补读）
        for (const line of scan.lines) {
          rememberRecentLine(this.recentLines, line)
          if (line.type === 'session') continue
          this.fileIndex.note(line)
          if (!this.pathChangedThisTick && this.lastLineEntryId !== undefined && line.parentId !== this.lastLineEntryId) {
            this.pathChangedThisTick = true
            this.bumpPathVersion()
            chainChangedLines.add(line)
          }
          if (line.entryId !== '') {
            this.tailEntryId = line.entryId
            this.lastLineEntryId = line.entryId
          }
          scannedLines.push(line)
        }
        if (scan.malformed !== undefined) {
          this.malformedStrikes = scan.malformed.ordinal === this.malformedStrikes.ordinal
            ? { ordinal: scan.malformed.ordinal, count: this.malformedStrikes.count + 1 }
            : { ordinal: scan.malformed.ordinal, count: 1 }
          console.warn(`[tail-reader] malformed JSON sid=${this.sessionId} ordinal=${scan.malformed.ordinal}; cursor held before line`)
        } else {
          this.malformedStrikes = { ordinal: -1, count: 0 }
        }
        if (scan.skippedMalformed !== undefined && scan.skippedMalformed.length > 0) {
          for (const bad of scan.skippedMalformed) {
            if (this.skippedMalformedOrdinals.has(bad.ordinal)) continue
            this.skippedMalformedOrdinals.add(bad.ordinal)
            console.warn(`[tail-reader] malformed JSON skipped after ${MALFORMED_SKIP_STRIKES} ticks sid=${this.sessionId} ordinal=${bad.ordinal}`)
          }
          // 跳过/恢复后推一次快照：消费方从文件重建，缺口的坏行序号位不产生确认帧
          this.pushCurrentSnapshot()
        }
      }
      this.fileIndex.markCompleteIfScanned(this.cursor, size)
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
      // [chat-log filelog F-01/R2/R4] 回合终态后的统一放行：本回合全部 message_end 已入队，
      // 仍未配对的文件领先行（custom_message / 超阈值行 / 四 role 滞留行）不再有 live 对应——
      // 按设计在 turn_complete / 缓冲预算处统一确认为 entry_appended（一事实一帧），不再立即确认。
      // 确认帧先出站（core 落持久层），随后的待确认补发在 core 侧按内容去重。
      if (this.observedTurnComplete) {
        for (const line of this.unmatchedLines.splice(0)) {
          if (line.confirmed === true) continue
          this.emitConfirmation(line)
        }
      }
      const head = this.pendingConfirm[0]
      if (head !== undefined && this.unmatchedLines.length === 0 && !head.forwarded) {
        head.forwarded = true
        const frame = { ...head.frame, payload: withoutLegacyFields(isRecord(head.frame.payload) ? head.frame.payload : {}) }
        if (head === prepared) this.preparedResult = frame
        else this.deps.send(this.sessionId, frame)
      }
      // [chat-log filelog R16/F-01] 回合终态后仍滞留的待确认项：补发无序号帧（消费方进待确认
      // 层可见），随后清队——防幽灵 pending 无界增长、永不清理。其文件行晚到时由下一拍
      // unmatched 缓冲与快照整体替换收口。
      if (this.observedTurnComplete && this.pendingConfirm.length > 0) {
        const leftovers = this.pendingConfirm.splice(0)
        for (const pending of leftovers) {
          if (pending.forwarded) continue
          const frame = { ...pending.frame, payload: withoutLegacyFields(isRecord(pending.frame.payload) ? pending.frame.payload : {}) }
          if (pending === prepared) this.preparedResult = frame
          else this.deps.send(this.sessionId, frame)
        }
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
    const identityRead = identityId !== undefined ? undefined : readTailFileIdentityInfo(filePath)
    const identity = identityId ?? (identityRead !== undefined && identityRead.status === 'ok' ? identityRead.id : undefined)
    this.logIdentity = identity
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
      // system 消息 pi 静默追加、无 live message_end（设计「静默追加」面）→ 立即确认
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
      if (line.oversize) {
        // [chat-log filelog R2 裁决] 超阈值行免摘要配对（正文不读）：无待确认匹配时立即确认
        // 放行 {ordinal, entryId, type}——这是设计步骤 3 + D-17 的契约（F-C5 ⑧/⑨ 断言确认帧
        // 存在且无 entry；「不匹配不告警、不触发整体快照」由未配对计数不含超阈值行承担）。
        // 文件领先 + 后到 message_end 的两份风险由 core 侧待确认层内容去重收口
        // （store.pruneTransientDuplicatesOfPersistent），runtime 不缓冲超阈值行。
        this.emitConfirmation(line)
        return
      }
      // [chat-log filelog F-01/R4] 四 role + custom_message 文件领先 → 未配对缓冲等待配对，
      // 不发帧不告警（设计步骤 3）。旧实现对 custom 立即确认：pi 的 _appendCustomMessage
      // 先落盘再发事件，后到的 live message_end 因行已 confirmed 永不配对，产生持久+待确认
      // 双份与幽灵 pending（turn 结束后 isGenerating 卡死）。
      this.unmatchedLines.push(line)
      return
    }
    // bashExecution / 非消息类行：无 live 对应，立即确认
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
    this.confirmedEntryIds.add(line.entryId)
    this.confirmationsRevisionValue += 1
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
    if (line.entryId !== '') this.confirmedEntryIds.add(line.entryId)
    this.confirmationsRevisionValue += 1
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
    const sidecar = readSegmentsSidecarSync(this.sessionId)
    const snapshot = buildTailReaderSnapshot(this.sessionId, {
      filePath: this.deps.resolveFile(this.sessionId),
      cursor: this.cursor,
      tailOrdinal: this.tailOrdinal,
      tailEntryId: this.tailEntryId,
      pathVersion: this.pathVersion,
      alias: this.alias,
      aliasRevision: this.aliasRevision,
      clientUuidMap: this.fileIndex.clientUuids(),
      clientUuidRevision: this.fileIndex.clientUuidRevision,
      confirmedEntryIds: this.confirmedEntryIds,
      confirmationsRevision: this.confirmationsRevisionValue,
      tracker: this.tracker,
      observedMessageStart: this.observedMessageStart,
      observedTurnComplete: this.observedTurnComplete,
      active: this.deps.isActive?.(this.sessionId),
      pendingConfirm: this.pendingConfirm,
      notices: this.notices,
      fileChanges: this.fileChanges,
      fileCache: this.fileSnapshotCache,
      segmentsMetadata: sidecar.metadata,
      segmentsMetadataMtime: sidecar.mtime,
      trackerFloorOrdinal: this.trackerFloorOrdinal,
    }, query)
    if (snapshot.readFailed !== undefined) this.readFailure = snapshot.readFailed
    // [prune B5-2/C7-1] 拍内任一读失败（初始化 / stat / 身份读 / 增量读 / 全量读）都让本次
    // 装配带上失败信号——显式请求回错误形态而非静默回上一良好快照（fail-visible，
    // 消费方不得把「上一良好状态」误当当前真值）。
    if (this.readFailure !== undefined) {
      return snapshot.readFailed !== undefined ? snapshot : { ...snapshot, readFailed: this.readFailure }
    }
    return snapshot
  }

  private pushCurrentSnapshot(): void {
    if (this.deps.pushSnapshot === undefined) return
    const snapshot = this.snapshotInternal({ includeOversizeBodies: false, checkIdentity: false })
    // [prune B5-2/C7-1] 读失败不推快照：绝不推空快照，消费方保留上一良好状态，
    // 恢复可读后的下一拍由正常的配对/断链路径推快照收敛。
    if (snapshot.readFailed !== undefined) return
    this.deps.pushSnapshot(this.sessionId, snapshot)
  }

  entryOrdinals(): ReadonlyMap<string, number> { return this.fileIndex.readOrdinals(this.deps.resolveFile(this.sessionId), this.alias) }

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
