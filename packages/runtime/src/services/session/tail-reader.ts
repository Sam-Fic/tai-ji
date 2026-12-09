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

const UNMATCHED_LINE_LIMIT = 256
const SAMPLE_PRECISION = 3
/** 同一坏行的有界跳过阈值（filelog F-03）：连续两拍仍在同一序号位 → 跳过该行越过。 */
const MALFORMED_SKIP_STRIKES = 2

/** 首行身份读的成功形态（readTailFileIdentityInfo 的 ok 分支）。 */
type OkTailIdentity = { status: 'ok'; id?: string; bytesRead: number }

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
  /**
   * [prune B5-3] 已处置过的活跃路径断链签名（entryId->parentId）：同一断链状态只 warn +
   * 递增一次 pathVersion，防持久断链随每张快照把 n 逐请求推高。文件恢复连续（装配无
   * chainBreak，[prune RV-6] 清签名）或断点换位（签名变化）后重新处置。
   */
  private handledChainBreak: string | undefined
  /**
   * [prune A2-4 / RV2-5 / RV2-6] 提示 / 变更集记录回收的判定状态（两条件版）：
   * ① 已文件确认 = afterOrdinal ≤ 确认前沿（配对 / 直通确认推进）——确认前沿推进本身
   * 不触发回收（旧实现切回快照不再携带提示/变更集记录，破 api.md 对账表「同 runtime
   * 生命周期可得」与 F-R3）；② ordinal 低于「core 同路径快照保留前缀的下界」
   * （retainedLowerBoundOrdinal）——core 对同 pathVersion 快照把窗口下界之前的既有消息
   * 整段保留为前缀（提示行不早于锚点消息消失），回收界对齐 core 实际保留窗口，不再用
   * runtime 默认窗口下界（RV2-6）。旧三条件版的「已被至少一张快照携带」与登记同调用
   * 先后执行、评估点恒真（RV2-5 死条件，已删除）。
   */
  private confirmedFrontierOrdinal = -1
  /**
   * [prune RV2-6] 当前 pathVersion 上已随快照交付给 core 的最小 windowStartOrdinal：core
   * 在同路径上保留低于窗口下界的已交付消息（直到 pathVersion 变更整体重建才清空），因此
   * afterOrdinal ≥ 该下界的记录其锚点消息仍在消费方视图里，不可回收；undefined = 本
   * pathVersion 尚未交付过任何快照（锚点从未进过任何视图，满足①即可回收）。pathVersion
   * 递增（文件重启 / 断链）时 core 前缀整体清空，本界随之重置。
   */
  private retainedLowerBoundOrdinal: number | undefined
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
    // pathVersion 递增 = core 侧 pathChanged（前缀整体清空重建）：保留前缀下界随之重置
    // （[prune RV2-6] 本界的 pathVersion 作用域）。
    this.retainedLowerBoundOrdinal = undefined
  }

  private resetForFileRestart(): void {
    this.notices.clear()
    this.fileChanges.clear()
    this.confirmedFrontierOrdinal = -1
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
    this.handledChainBreak = undefined
    this.lastLineEntryId = undefined
    this.lastPiEntryId = undefined
  }

  get lastConfirmedPiEntryId(): string | undefined {
    return this.lastPiEntryId
  }

  notePiEntryId(entryId: string): void { this.lastPiEntryId = entryId }

  /** [prune A3-2] 文件链上 entryId 的 parentId（未知 entryId = undefined）；叶子核对回退沿它向上找 pi 认识的锚。 */
  fileChainParentOf(entryId: string): string | undefined {
    return this.fileIndex.parentOf(entryId)
  }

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
    if (this.observeMessageEndFrame(frame)) return
    const payload: Record<string, unknown> = isRecord(frame.payload) ? frame.payload : {}
    const key = typeof payload['key'] === 'string' ? payload['key'] : ''
    switch (frame.type) {
      case 'message.message_start':
        this.observeMessageStartFrame(key, payload)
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
      case 'message.notice':
        this.observeNoticeFrame(frame)
        break
      case 'message.file_changes':
        this.observeFileChangesFrame(frame)
        break
      // [dmg-r1-2] message.changeSetInvalidated 是 session 级失效信号（帧无记录键，
      // hostKey 不可达），不进快照记录段——快照不承载该形态（此前按 sessionId 兜底记成
      // 幽灵 superseded 记录，core 回放时刻永远匹配不到消息）。live 消费 = core
      // applyFileLogHint 直接 markChangeSetsSuperseded。
      case 'message.changeSetInvalidated':
        break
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

  private observeMessageEndFrame(frame: ServerMessage): boolean {
    if (frame.type !== 'message.message_end') return false
    const roleAndDigest = frameRoleAndDigest(frame)
    if (roleAndDigest === undefined) return true
    const payload: Record<string, unknown> = isRecord(frame.payload) ? frame.payload : {}
    const key = frameKey(frame, roleAndDigest.role)
    if (key === '') return true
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
    return true
  }

  private observeMessageStartFrame(key: string, payload: Record<string, unknown>): void {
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
  }

  private observeNoticeFrame(frame: ServerMessage): void {
    const record = noticeRecordFromFrame(frame, this.tailOrdinal)
    if (record !== undefined) this.notices.set(record.key, record)
  }

  private observeFileChangesFrame(frame: ServerMessage): void {
    const record = fileChangeRecordFromFrame(frame, this.tailOrdinal)
    if (record !== undefined) this.fileChanges.set(record.key, record)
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
    // [PRUNE6-2-GUARD] 采样行只记「实际执行了文件侧工作」的拍：初始化未成立 / 文件未建 /
    // stat 失败的零工作拍不落采样行——这些拍带着 pending 的身份核对旗标快照（identityRequested
    // = true）却没做任何读，落行会让采样流的「空闲拍 identityRequested=false」不变量被污染
    // （F-N1 实测定时：首 prompt 前的 history/subscribe 在会话文件尚未建立时置旗标，随后
    // 的零工作事件拍采样 identityRequested=true，验收断言转红）。旗标本体不清（B5-4/S3：
    // 「能核对才裁决」的延迟语义保留，首个可核对的拍消费它）。
    let measured = false // PRUNE6-2-GUARD
    try {
      const file = this.prepareTickFile()
      if (file === undefined) return
      measured = true
      statMs = file.statMs
      const identity = this.refreshTickIdentity(file.filePath, file.size, identityRequested)
      identityMs = identity.identityMs
      identityBytesRead = identity.identityBytesRead
      if (!identity.ok) return
      const size = identity.size
      statMs += identity.statMs
      this.lastStatSize = size
      const scan = this.scanTickChunk(file.filePath, size)
      if (scan === undefined) return
      bytesRead = scan.bytesRead
      oversize = scan.oversize
      readMs = scan.readMs
      parseMs = scan.parseMs
      this.fileIndex.markCompleteIfScanned(this.cursor, size)
      this.drainTickResults(scan.lines, scan.chainChangedLines, prepared)
    } finally {
      const initMs = this.initializationMs
      // 首次全量扫描只发生一次，单列 initMs；事件拍 p99 的 ms 不包含初始化。
      this.initializationMs = 0
      // PRUNE6-2-GUARD（零工作拍不落采样行，见上方声明处注）
      if (measured) {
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
  }

  private prepareTickFile(): { filePath: string; size: number; statMs: number } | undefined {
    if (!this.initializeFromDisk()) return undefined
    const filePath = this.deps.resolveFile(this.sessionId)
    if (filePath === undefined) return undefined
    const statStarted = performance.now()
    try {
      const size = statSync(filePath).size
      return { filePath, size, statMs: performance.now() - statStarted }
    } catch (error) {
      this.recordStatFailure(error, 'stat failed')
      return undefined
    }
  }

  private recordStatFailure(error: unknown, label: string): void {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    console.warn(`[tail-reader] ${label} sid=${this.sessionId}:`, error)
    this.readFailure = error instanceof Error ? error.message : String(error)
  }

  private shouldReadIdentity(pathChanged: boolean, size: number, identityRequested: boolean): boolean {
    return pathChanged || size < this.lastStatSize || identityRequested
  }

  private identityMismatchDetected(identity: OkTailIdentity | undefined): boolean {
    return identity !== undefined && this.logIdentity !== undefined
      && identity.id !== undefined && identity.id !== this.logIdentity
  }

  private adoptIdentity(identity: OkTailIdentity | undefined): void {
    // header 可解析才刷新已建立的身份；不可解析（截断/BOM 外形态）保留原值——身份核对
    // 语义是「能核对才裁决」，不因单次读不出 header 丢掉已确立的身份（B5-4/S3）。
    if (identity !== undefined && identity.id !== undefined) this.logIdentity = identity.id
  }

  private restartAndRestat(filePath: string, identityId: string | undefined): { size: number; statMs: number } | undefined {
    this.restartFromDisk(filePath, identityId)
    const restatStarted = performance.now()
    try {
      return { size: statSync(filePath).size, statMs: performance.now() - restatStarted }
    } catch (error) {
      this.recordStatFailure(error, 'restat failed')
      return undefined
    }
  }

  private refreshTickIdentity(
    filePath: string,
    size: number,
    identityRequested: boolean,
  ): { size: number; statMs: number; identityMs: number; identityBytesRead: number; ok: boolean } {
    const pathChanged = filePath !== this.logFilePath
    const identityStarted = performance.now()
    const identityChanged = this.shouldReadIdentity(pathChanged, size, identityRequested)
      ? readTailFileIdentityInfo(filePath)
      : undefined
    const identityMs = identityChanged === undefined ? 0 : performance.now() - identityStarted
    const identityBytesRead = identityChanged?.bytesRead ?? 0
    // [prune B5-2/C7-1] 读错误与「文件身份变化」严格分流：EACCES / EISDIR / EBUSY /
    // 非常规文件占位等瞬时读失败走单一降级出口——保留上一良好状态、游标不前进、
    // 不递增 pathVersion、不推快照、不清提示/别名/待确认；只有 status:'ok' 的读数
    // 才允许参与身份变化判定（id 缺省 = header 不可解析，不重启、不逐拍递增）。
    if (identityChanged?.status === 'error') {
      this.readFailure = identityChanged.reason // PRUNE-C7-1-HOLD-SIGNAL
      return { size, statMs: 0, identityMs, identityBytesRead, ok: false }
    }
    const okIdentity = identityChanged?.status === 'ok' ? identityChanged : undefined
    this.identityCheckRequested = false
    if (pathChanged || size < this.cursor || this.identityMismatchDetected(okIdentity)) {
      const restat = this.restartAndRestat(filePath, okIdentity?.id)
      return restat === undefined
        ? { size, statMs: 0, identityMs, identityBytesRead, ok: false }
        : { size: restat.size, statMs: restat.statMs, identityMs, identityBytesRead, ok: true }
    }
    this.adoptIdentity(okIdentity)
    return { size, statMs: 0, identityMs, identityBytesRead, ok: true }
  }

  private scanTickChunk(
    filePath: string,
    size: number,
  ): { lines: TailLine[]; chainChangedLines: Set<TailLine>; bytesRead: number; oversize: boolean; readMs: number; parseMs: number } | undefined {
    const lines: TailLine[] = []
    const chainChangedLines = new Set<TailLine>()
    if (size <= this.cursor) {
      return { lines, chainChangedLines, bytesRead: 0, oversize: false, readMs: 0, parseMs: 0 }
    }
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
      return undefined
    }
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
        // [prune B5-3] tick 侧与装配侧共用断链签名簿：本拍已 bump 的断链，装配侧按签名去重不再递增。
        this.handledChainBreak = `${line.entryId}->${line.parentId}`
        this.bumpPathVersion()
        chainChangedLines.add(line)
      }
      if (line.entryId !== '') {
        this.tailEntryId = line.entryId
        this.lastLineEntryId = line.entryId
      }
      lines.push(line)
    }
    this.updateMalformedStrikes(scan)
    this.reportSkippedMalformed(scan)
    return {
      lines,
      chainChangedLines,
      bytesRead: scan.bytesRead,
      oversize: scan.oversize,
      readMs: scan.readMs,
      parseMs: scan.parseMs,
    }
  }

  private updateMalformedStrikes(scan: ReturnType<typeof scanTailFileChunk>): void {
    if (scan.malformed !== undefined) {
      this.malformedStrikes = scan.malformed.ordinal === this.malformedStrikes.ordinal
        ? { ordinal: scan.malformed.ordinal, count: this.malformedStrikes.count + 1 }
        : { ordinal: scan.malformed.ordinal, count: 1 }
      console.warn(`[tail-reader] malformed JSON sid=${this.sessionId} ordinal=${scan.malformed.ordinal}; cursor held before line`)
      return
    }
    this.malformedStrikes = { ordinal: -1, count: 0 }
  }

  private reportSkippedMalformed(scan: ReturnType<typeof scanTailFileChunk>): void {
    if (scan.skippedMalformed === undefined || scan.skippedMalformed.length === 0) return
    for (const bad of scan.skippedMalformed) {
      if (this.skippedMalformedOrdinals.has(bad.ordinal)) continue
      this.skippedMalformedOrdinals.add(bad.ordinal)
      console.warn(`[tail-reader] malformed JSON skipped after ${MALFORMED_SKIP_STRIKES} ticks sid=${this.sessionId} ordinal=${bad.ordinal}`)
    }
    // 跳过/恢复后推一次快照：消费方从文件重建，缺口的坏行序号位不产生确认帧
    this.pushCurrentSnapshot()
  }

  private drainTickResults(lines: TailLine[], chainChangedLines: Set<TailLine>, prepared?: PendingConfirm): void {
    for (const line of lines) {
      if (chainChangedLines.has(line)) this.pushCurrentSnapshot()
      this.processLine(line, prepared)
    }
    this.matchLines(this.unmatchedLines, prepared)
    if (this.pendingConfirm.length > 0) this.matchLines(this.recentLines, prepared, true)
    this.enforceUnmatchedBudget()
    this.flushAfterTurnComplete()
    this.forwardHeadPending(prepared)
    this.flushLeftoverPending(prepared)
    this.warnIfPairingIncomplete()
  }

  private enforceUnmatchedBudget(): void {
    if (this.unmatchedLines.length <= UNMATCHED_LINE_LIMIT) return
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
  // 确认帧先出站（core 落持久层），随后的待确认补发由 core 侧身份收口（[filelog M2] 按键
  // 守卫 + [filelog m3] 规则 3 写入前身份守卫——不做内容匹配）。
  private flushAfterTurnComplete(): void {
    if (!this.observedTurnComplete) return
    for (const line of this.unmatchedLines.splice(0)) {
      if (line.confirmed === true) continue
      this.emitConfirmation(line)
    }
  }

  private forwardHeadPending(prepared?: PendingConfirm): void {
    const head = this.pendingConfirm[0]
    if (head === undefined || this.unmatchedLines.length > 0 || head.forwarded) return
    head.forwarded = true
    const frame = { ...head.frame, payload: withoutLegacyFields(isRecord(head.frame.payload) ? head.frame.payload : {}) }
    if (head === prepared) this.preparedResult = frame
    else this.deps.send(this.sessionId, frame)
  }

  // [chat-log filelog R16/F-01] 回合终态后仍滞留的待确认项：补发无序号帧（消费方进待确认
  // 层可见），随后清队——防幽灵 pending 无界增长、永不清理。其文件行晚到时由下一拍
  // unmatched 缓冲与快照整体替换收口。
  private flushLeftoverPending(prepared?: PendingConfirm): void {
    if (!this.observedTurnComplete || this.pendingConfirm.length === 0) return
    for (const pending of this.pendingConfirm.splice(0)) {
      if (pending.forwarded) continue
      const frame = { ...pending.frame, payload: withoutLegacyFields(isRecord(pending.frame.payload) ? pending.frame.payload : {}) }
      if (pending === prepared) this.preparedResult = frame
      else this.deps.send(this.sessionId, frame)
    }
  }

  private warnIfPairingIncomplete(): void {
    const pairingIncomplete = this.observedTurnComplete
      ? this.pendingConfirm.length > 0 || this.unmatchedLines.length > 0
      : this.pendingConfirm.length > 0 && this.unmatchedLines.length > 0
    if (!pairingIncomplete || this.pairingFailureNotified) return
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
      // [m5] pi 1.8.0 工具集变更 system 消息逐条发 message_start/message_end
      // （pi-agent-core agent-loop runAgentLoop 对 declareToolChanges 产物逐条 emit——
      // event-adapter MESSAGE_END_ALLOWED_ROLES 含 system 同依据）→ 先按角色+摘要与待确认
      // 队列配对，命中走带 key 的确认（帧序与四 role 一致）；未命中才是真静默追加面
      // （系统提示词等），立即确认（既有语义保留，不进未配对缓冲）。
      const pendingIndex = this.pendingConfirm.findIndex((item) => lineMatchesPending(line, item))
      if (pendingIndex >= 0) {
        const [pending] = this.pendingConfirm.splice(pendingIndex, 1)
        if (pending === prepared) this.preparedResult = this.buildPairedFrame(pending!, line)
        else this.pair(pending!, line)
        return
      }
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
        // 文件领先 + 后到 message_end 的两份风险由 core 侧身份收口（[filelog M2] appendUser
        // 按键守卫 + [filelog m3] 规则 3 写入前身份守卫），runtime 不缓冲超阈值行。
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
        // [m5] 已确认行命中待确认项（行先落地立即确认、message_end 后到的倒序形态）→
        // 改发带 key 的幂等确认并消费该项（core 规则 2「持久层已有该序号仍按 key 移除」
        // 幂等收口待确认层）；行保持 confirmed，不再走配对改写。
        const pendingIndex = this.pendingConfirm.findIndex((item) => lineMatchesPending(line, item))
        if (pendingIndex >= 0) {
          const [pending] = this.pendingConfirm.splice(pendingIndex, 1)
          if (pending === prepared) this.preparedResult = this.buildPairedFrame(pending!, line)
          else this.pair(pending!, line)
        }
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
    // [prune A3-2] 处理链上持续登记「最后一个 pi 已确认 entry id」：配对成功证明该文件行
    // 由 pi 写出（正文与 live message_end 摘要命中）——叶子核对 Entry not found 时沿它重试，
    // 不再依赖「此前某次核对恰好返回非空 entries」才在册。
    this.lastPiEntryId = line.entryId // PRUNE2-A3-2-CHAIN-REGISTER
    if (line.ordinal > this.confirmedFrontierOrdinal) this.confirmedFrontierOrdinal = line.ordinal // PRUNE2-A2-4-RECLAIM（回收条件①：确认前沿）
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
    if (line.ordinal > this.confirmedFrontierOrdinal) this.confirmedFrontierOrdinal = line.ordinal // PRUNE2-A2-4-RECLAIM（回收条件①：确认前沿）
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

  /**
   * [prune A2-4 / RV2-5 / RV2-6][PRUNE6-1-GUARD] 提示 / 变更集记录回收（两条件版 + 未锚定
   * 不回收，仅在默认窗口装配出口评估——见 snapshotInternal 的 reclaimEligible 门）：记录只
   * 有在 ① 已文件确认（afterOrdinal ≥ 0 且 ≤ 确认前沿——记录挂载的文件区间已被确认帧覆盖；
   * afterOrdinal < 0 = 发布时尾读器尚未读到任何文件行，记录只有 live 帧一次投递、没有快照
   * 会再携带它，回收即让重连/切回快照永久丢行，破对账表「同 runtime 生命周期可得」与验收
   * case F-T1/F-R3——首 prompt 的 notice 恒在此形态）× ② ordinal 已低于「core 同路径快照
   * 保留前缀的下界」（retainedLowerBoundOrdinal 参数——core 在同 pathVersion 上保留该下界
   * 之前的全部已交付消息，提示行不得早于锚点消息消失，RV2-6）两条件同时成立才可回收。
   * 确认前沿推进本身不触发回收——旧实现（下一条文件行确认即删）让切回/重连快照不再携带
   * 记录；旧三条件版的「已被至少一张快照携带」与登记同调用先后执行、评估点恒真（RV2-5
   * 死条件，已删除）。Map 插入序 = afterOrdinal 升序（单调不减），全表线性扫描仅发生在
   * 快照装配出口（低频），确认热路径零开销。
   */
  private reclaimDeliveredRecords(retainedLowerBound: number | undefined): void {
    for (const [key, record] of this.notices) {
      if (record.afterOrdinal < 0 || record.afterOrdinal > this.confirmedFrontierOrdinal) continue // ① 已文件确认（未锚定不回收）PRUNE6-1-GUARD
      if (retainedLowerBound === undefined || record.afterOrdinal >= retainedLowerBound) continue // ② 低于 core 保留前缀下界 PRUNE5-RV2-6-RECLAIM-BOUND
      this.notices.delete(key)
    }
    for (const [key, record] of this.fileChanges) {
      const after = record.afterOrdinal ?? -1
      if (after < 0 || after > this.confirmedFrontierOrdinal) continue // ① 已文件确认（未锚定不回收）PRUNE6-1-GUARD
      if (retainedLowerBound === undefined || after >= retainedLowerBound) continue // ② 低于 core 保留前缀下界 PRUNE5-RV2-6-RECLAIM-BOUND
      this.fileChanges.delete(key)
    }
  }

  snapshot(query?: TailReaderSnapshotQuery): TailReaderSnapshot {
    this.identityCheckRequested = query?.checkIdentity === true
    this.tick(undefined, this.identityCheckRequested ? 'snapshot-identity' : 'snapshot')
    return this.snapshotInternal(query)
  }

  private assembleSnapshot(query?: TailReaderSnapshotQuery): { snapshot: TailReaderSnapshot; chainBreak?: { entryId: string; parentId: string } } {
    const sidecar = readSegmentsSidecarSync(this.sessionId)
    const diag: { chainBreak?: { entryId: string; parentId: string } } = {}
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
    }, query, diag)
    if (snapshot.readFailed !== undefined) this.readFailure = snapshot.readFailed
    return { snapshot, chainBreak: diag.chainBreak }
  }

  private snapshotInternal(query?: TailReaderSnapshotQuery): TailReaderSnapshot {
    const { assembled, sawChainBreak } = this.assembleWithChainBreakHandling(query)
    const snapshot = this.maybeReclaimRecords(query, sawChainBreak, assembled.snapshot)
    // [prune B5-2/C7-1] 拍内任一读失败（初始化 / stat / 身份读 / 增量读 / 全量读）都让本次
    // 装配带上失败信号——显式请求回错误形态而非静默回上一良好快照（fail-visible，
    // 消费方不得把「上一良好状态」误当当前真值）。
    if (this.readFailure !== undefined) {
      return snapshot.readFailed !== undefined ? snapshot : { ...snapshot, readFailed: this.readFailure }
    }
    return snapshot
  }

  private assembleWithChainBreakHandling(
    query?: TailReaderSnapshotQuery,
  ): { assembled: { snapshot: TailReaderSnapshot; chainBreak?: { entryId: string; parentId: string } }; sawChainBreak: boolean } {
    let assembled = this.assembleSnapshot(query)
    const sawChainBreak = assembled.chainBreak !== undefined
    // [prune B5-3] 活跃路径回溯遇断链（parentId 指向缺失 entry）不静默：warn + pathVersion
    // 递增（文件身份变化语义——旧前缀页由消费方按导航处置丢弃），随后按新 pathVersion 重装配。
    // 同一断链状态（签名相同）只处置一次，防持久断链把 n 逐请求推高。
    if (assembled.chainBreak !== undefined) {
      const signature = `${assembled.chainBreak.entryId}->${assembled.chainBreak.parentId}`
      if (this.handledChainBreak !== signature) {
        this.handledChainBreak = signature
        console.warn(`[tail-reader] active-path chain break sid=${this.sessionId} entry=${assembled.chainBreak.entryId} parent=${assembled.chainBreak.parentId}; bumping path version`) // PRUNE2-B5-3-CHAIN-BREAK-SIGNAL
        this.bumpPathVersion()
        assembled = this.assembleSnapshot(query)
      }
    } else if (this.shouldClearChainBreakSignature(query, assembled.snapshot)) {
      // [prune RV-6][RV2-8 收窄] 链恢复检测只在「文件状态真实恢复」时清签名簿：默认窗口
      // 装配（无导航覆盖）全程连续（无 chainBreak）且本次装配无读失败 = 此前登记的断链
      // 签名已失效——清签名簿，同一断点再次断裂时重新 warn + pathVersion 递增。导航到
      // 完好分支的装配（leafEntryId 覆盖，其路径无断链不代表默认叶已恢复）与瞬时读失败
      // 的装配（读失败装配不产 chainBreak，但文件真实状态未知）都**不**清——否则默认叶
      // 仍断链的会话在下一张默认快照把同一断点重新处置（重复 warn + 双 pathVersion bump，
      // 消费方随之丢弃已加载前缀页），B5-3 同签名去重失效（RV2-8 复现的两类误清）。
      // 文件身份重启路径由 resetForFileRestart 清槽，不依赖本分支。
      this.handledChainBreak = undefined // PRUNE4-RV6-CHAIN-RECOVERY-CLEAR
    }
    return { assembled, sawChainBreak }
  }

  private shouldClearChainBreakSignature(query: TailReaderSnapshotQuery | undefined, snapshot: TailReaderSnapshot): boolean {
    return this.handledChainBreak !== undefined
      && query?.leafEntryId === undefined // PRUNE5-RV2-8-NAV-KEEP-SIGNED
      && snapshot.readFailed === undefined
      && this.readFailure === undefined
  }

  // [prune A2-4 / RV2-5 / RV2-6] 成功形态装配更新「core 保留前缀下界」（core 会把本张
  // 快照窗口下界之前的既有消息保留为前缀，且本张窗口消息交付后也终将成为前缀——下界只
  // 降不升）；回收只在**默认窗口装配**上评估——断链（活跃路径坍缩）/ 导航覆盖（leafEntryId）
  // / 显式窗口参数（limitTurns / maxBytes）的装配出口不代表默认重连快照的真值，据此回收
  // 会在恢复或导航回退后丢记录（破 F-R3「同 runtime 生命周期可得」）。回收发生时同步
  // 裁剪本张快照的记录段（装配在回收评估之前完成，被回收记录不得再出现在同一张快照里）。
  private maybeReclaimRecords(
    query: TailReaderSnapshotQuery | undefined,
    sawChainBreak: boolean,
    snapshot: TailReaderSnapshot,
  ): TailReaderSnapshot {
    if (snapshot.readFailed !== undefined) return snapshot
    if (this.retainedLowerBoundOrdinal === undefined || snapshot.windowStartOrdinal < this.retainedLowerBoundOrdinal) {
      this.retainedLowerBoundOrdinal = snapshot.windowStartOrdinal // PRUNE5-RV2-5-BOUND-TRACK
    }
    const reclaimEligible = !sawChainBreak && query?.leafEntryId === undefined
      && query?.limitTurns === undefined && query?.maxBytes === undefined
    if (!reclaimEligible) return snapshot
    const recordsBefore = this.notices.size + this.fileChanges.size
    this.reclaimDeliveredRecords(this.retainedLowerBoundOrdinal) // PRUNE2-A2-4-RECLAIM PRUNE4-RV2-RECLAIM-BOUND-GATE
    if (this.notices.size + this.fileChanges.size === recordsBefore) return snapshot
    return {
      ...snapshot,
      notices: snapshot.notices.filter((record) => this.notices.has(record.key)),
      fileChanges: snapshot.fileChanges.filter((record) => this.fileChanges.has(record.key)),
    }
  }

  private pushCurrentSnapshot(): void {
    if (this.deps.pushSnapshot === undefined) return
    const snapshot = this.snapshotInternal({ includeOversizeBodies: false, checkIdentity: false })
    // [prune B5-2/C7-1] 读失败不推快照：绝不推空快照，消费方保留上一良好状态，
    // 恢复可读后的下一拍由正常的配对/断链路径推快照收敛。
    if (snapshot.readFailed !== undefined) return
    // [prune C7-4] runtime 主动推快照入口的重同步诊断行（api.md「重同步诊断记录」全称覆盖）：
    // 断链 / 配对失败 / 未配对超限 / 坏行跳过 / 文件改写重启的推送在出口单点落一条结构化
    // 日志，字段对齐 session.history / session.subscribe 两请求入口；不记正文。
    console.info('[chat-log] resync session.snapshot', { // PRUNE2-C7-4-PUSH-DIAG
      sessionId: this.sessionId,
      watermark: snapshot.watermark,
      pathVersion: snapshot.pathVersion,
      leafEntryId: snapshot.leafEntryId,
      windowStartOrdinal: snapshot.windowStartOrdinal,
      messages: snapshot.messages.length,
      confirms: snapshot.watermark + 1,
      pending: snapshot.pending.length,
      notices: snapshot.notices.length,
      fileChanges: snapshot.fileChanges.length,
      inflight: snapshot.inflight.blocks.length + snapshot.inflight.tools.length,
      inflightBlocks: snapshot.inflight.blocks.length,
      inflightTools: snapshot.inflight.tools.length,
    })
    this.deps.pushSnapshot(this.sessionId, snapshot)
  }

  entryOrdinals(): ReadonlyMap<string, number> { return this.fileIndex.readOrdinals(this.deps.resolveFile(this.sessionId), this.alias) }

  entriesSince(fromOrdinal: number): ConfirmedEntry[] {
    return readTailReaderEntriesSince(this.deps.resolveFile(this.sessionId), this.cursor, this.alias, fromOrdinal).entries
  }

  confirms(sinceOrdinal = -1, activeOnly = true): ConfirmedEntry[] {
    return readTailReaderEntriesSince(this.deps.resolveFile(this.sessionId), this.cursor, this.alias, sinceOrdinal, activeOnly).entries
  }

  dump(sinceOrdinal?: number): TailReaderDump {
    this.tick(undefined, 'dump')
    // [prune RV-9] 诊断导出不得把读失败折叠成「空确认序列」：readFailed 在场 = 本次导出
    // 期间文件读失败，confirms 缺席语义（空数组）不可当真值——transport 回错误形态
    // （session_log_unreadable，对齐 history / subscribe 入口）。
    const confirmRead = readTailReaderEntriesSince(this.deps.resolveFile(this.sessionId), this.cursor, this.alias, sinceOrdinal ?? -1, false) // PRUNE4-RV9-DUMP-READFAILED
    return {
      cursor: this.cursor,
      watermark: this.tailOrdinal,
      pathVersion: this.pathVersion,
      leafEntryId: this.tailEntryId ?? null,
      confirms: confirmRead.entries,
      ...(confirmRead.readFailed !== undefined ? { readFailed: confirmRead.readFailed } : {}), // PRUNE4-RV9-DUMP-READFAILED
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
