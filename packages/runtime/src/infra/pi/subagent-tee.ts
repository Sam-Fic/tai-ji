import type { ServerMessage, ServerMessageMap } from '@taiji/shared'
import { subagentVirtualId } from '@taiji/shared'
import type { PiEntry, PiMessageEntry, PiToolCallEntryForm } from '@taiji/shared'
import type { SubagentRawStdoutPayload } from '@zhushanwen/extension-protocol'
import { createPiSubagentLog, logger } from '../logger.js'
import { toErrorMessage } from '../../utils/errors.js'
import { translate } from './event-adapter.js'
import type { PiEvent } from './pi-protocol.js'
import type { PiTranslatedEvent } from '../../services/session/types.js'
import type { SubagentTeeStreamState } from '../../services/ports/subagent-stream.js'

export type { SubagentTeeStreamState }

export const TEE_MAX_CONSECUTIVE_FAILURES = 50

const TEE_LOG_TAIL_BYTES = 200

export type SubagentTeePublish = (sessionId: string, msg: ServerMessage) => void

export type SubagentTeeOptions = {
  mainSessionId: string
  subagentId: string
  publish: SubagentTeePublish
  /**
   * 兜底 model 事实源（payload.model 未携带时的 fallback）：payload.model 来自发送侧
   * get_state / set_model 回读确认的生效模型 stamp，优先于本回调。
   */
  getModel?: () => string | undefined
  /** 跨 tee 重建接续的 msgSeq 起点（防同 subagent 新 tee 序号回退被前端当旧帧丢弃）。 */
  initialMsgSeq?: number
  /** 重建前已降级：恢复后首 delta 制造一次受控 deltaSeq 缺口驱动前端拉快照清 degraded。 */
  initialResyncDelta?: boolean
}

type TeeFrameState = {
  currentMessageId: string | undefined
  toolCallContentIndex: Map<string, number>
  textAccumulated: string
  msgSeq: number
  deltaSeq: number
  inFlight: boolean
}

function freshFrameState(msgSeq: number): TeeFrameState {
  return {
    currentMessageId: undefined,
    toolCallContentIndex: new Map(),
    textAccumulated: '',
    msgSeq,
    deltaSeq: 0,
    inFlight: false,
  }
}

export class SubagentTee {
  private state: TeeFrameState | null
  private consecutiveFailures = 0
  private _abandoned = false
  private _degraded = false
  private resyncNextDelta = false
  private lastKnownMsgSeq: number
  private lastModel: string | undefined
  private readonly virtualId: string

  constructor(private readonly opts: SubagentTeeOptions) {
    this.virtualId = subagentVirtualId(opts.mainSessionId, opts.subagentId)
    this.lastKnownMsgSeq = opts.initialMsgSeq ?? 0
    this.state = freshFrameState(this.lastKnownMsgSeq)
    this.resyncNextDelta = opts.initialResyncDelta ?? false
  }

  get abandoned(): boolean {
    return this._abandoned
  }

  get degraded(): boolean {
    return this._degraded
  }

  get msgSeq(): number {
    return this.state?.msgSeq ?? this.lastKnownMsgSeq
  }

  /**
   * 上游（pi 宿主侧 relay 发送链）告知本子代理 live 流已丢批：幂等置 degraded。
   * 同时复位本地帧态并清 inFlight——降级期间 getStreamState 恒回 found:false，
   * 不把缺口半截缓冲当完整快照回放给前端。
   */
  markUpstreamDegraded(): void {
    this.enterDegraded()
  }

  private enterDegraded(): void {
    const prevMsgSeq = this.state?.msgSeq ?? this.lastKnownMsgSeq
    this.lastKnownMsgSeq = prevMsgSeq
    this.state = freshFrameState(prevMsgSeq)
    if (this._degraded) return
    this._degraded = true
    this.opts.publish(this.opts.mainSessionId, {
      type: 'session.subagentStreamDegraded',
      payload: { sessionId: this.opts.mainSessionId, subagentId: this.opts.subagentId },
    })
  }

  /** 新 run 的 session 头行（json/print 形态）：复位帧态并保留 msgSeq 水位。 */
  private beginNewRun(): void {
    const wasDegraded = this._degraded || this._abandoned
    const prevMsgSeq = this.state?.msgSeq ?? this.lastKnownMsgSeq
    this._degraded = false
    this._abandoned = false
    this.consecutiveFailures = 0
    this.lastKnownMsgSeq = prevMsgSeq
    if (wasDegraded) this.resyncNextDelta = true
    this.state = freshFrameState(prevMsgSeq)
  }

  /**
   * 降级/放弃后的 run 内恢复边界（RPC mode 无 session 头行）：跳到下一个 assistant
   * message_start——半截消息与工具索引在降级时已清空，此处从干净消息起点恢复，
   * msgSeq 在既有水位上递增保持连续。由随后对同一行的 handleLine 完成 message_start 消费。
   */
  private resumeAtMessageBoundary(): void {
    this.beginNewRun()
  }

  feed(payload: SubagentRawStdoutPayload): void {
    if (payload.model !== undefined) this.lastModel = payload.model
    if (this.state === null) return
    for (const line of payload.lines) {
      if (line.trim().length === 0) continue
      if (this._degraded || this._abandoned) {
        if (isRunBoundaryLine(line)) {
          this.beginNewRun()
          continue
        }
        if (isAssistantMessageStartLine(line)) {
          this.resumeAtMessageBoundary()
          this.handleLine(line)
        }
        // 其余行 = 缺口旧消息残帧，忽略至下一个 assistant message_start 边界
        continue
      }
      this.handleLine(line)
    }
  }

  dispose(): void {
    this.state = null
  }

  getStreamState(): SubagentTeeStreamState {
    const state = this.state
    if (state === null || !state.inFlight || this._degraded) {
      return this._degraded
        ? { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true }
        : { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }
    }
    return {
      found: true,
      msgSeq: state.msgSeq,
      lastDeltaSeq: state.deltaSeq - 1,
      lines: state.textAccumulated.split('\n'),
    }
  }

  private handleLine(line: string): void {
    try {
      const event = JSON.parse(line) as PiEvent
      if (typeof event !== 'object' || event === null || typeof event.type !== 'string') {
        throw new Error(`not a pi event object (type=${String((event as { type?: unknown }).type)})`)
      }
      const eventType = (event as unknown as { type: string }).type
      if (eventType === 'session') {
        this.beginNewRun()
        return
      }
      if (this.state === null) return
      const state = this.state
      const entries: Array<PiEntry | PiToolCallEntryForm> = []
      const translated = translate(event, this.virtualId)
      for (const ev of translated) {
        this.consumeEvent(ev, state, entries)
      }
      if (entries.length > 0) {
        const model = this.lastModel ?? this.opts.getModel?.()
        this.opts.publish(this.opts.mainSessionId, {
          type: 'session.subagentEntriesAppended',
          payload: {
            sessionId: this.opts.mainSessionId,
            subagentId: this.opts.subagentId,
            entries,
            ...(model !== undefined ? { model } : {}),
          },
        })
      }
      this.consecutiveFailures = 0
    } catch (err: unknown) {
      this.consecutiveFailures += 1

      const tail = line.length > TEE_LOG_TAIL_BYTES ? `${line.slice(0, TEE_LOG_TAIL_BYTES)}…` : line
      logger.warn(
        `[subagent-tee] event dropped (isolated) subagentId=${this.opts.subagentId} consecutive=${this.consecutiveFailures} tail=${tail} ${toErrorMessage(err)}`,
      )
      if (this.consecutiveFailures >= TEE_MAX_CONSECUTIVE_FAILURES) {
        this._abandoned = true
        logger.warn(
          `[subagent-tee] abandoned after ${this.consecutiveFailures} consecutive failures subagentId=${this.opts.subagentId} — resume on next assistant message_start, drawer reloads`,
        )
        // 保留非 null state 供 run 内 message_start 恢复；enterDegraded 已复位帧态清 inFlight。
        this.enterDegraded()
      }
    }
  }

  private consumeEvent(ev: PiTranslatedEvent, state: TeeFrameState, entries: Array<PiEntry | PiToolCallEntryForm>): void {
    switch (ev.kind) {
      case 'message':
        this.consumeMessageEvent(ev, state, entries)
        return
      case 'tool-call-index':
        state.toolCallContentIndex.set(ev.toolCallId, ev.contentIndex)
        return
      case 'tool-call-start':
        this.consumeToolCallStart(ev, state, entries)
        return
      case 'tool-call-end':
        entries.push(ev.entry)
        return
      default:
        return
    }
  }

  private consumeMessageEvent(
    ev: Extract<PiTranslatedEvent, { kind: 'message' }>,
    state: TeeFrameState,
    entries: Array<PiEntry | PiToolCallEntryForm>,
  ): void {
    const t = ev.message.type
    if (t === 'message.message_start') {
      const messageId = (ev.message.payload as { messageId?: unknown }).messageId
      state.currentMessageId = typeof messageId === 'string' ? messageId : undefined
      state.textAccumulated = ''
      state.msgSeq += 1
      this.lastKnownMsgSeq = state.msgSeq
      state.deltaSeq = 0
      state.inFlight = true
      return
    }
    if (t === 'message.text_delta') {
      const delta = (ev.message.payload as { delta?: unknown }).delta
      if (typeof delta !== 'string') return
      if (this.resyncNextDelta) {
        // 恢复后首 delta 从 deltaSeq=1 起制造一次受控缺口：前端既有失步分支自动发
        // getSubagentStreamState 拉取，响应 degraded=false 清降级位并按快照对齐缓冲。
        state.deltaSeq = Math.max(state.deltaSeq, 1)
        this.resyncNextDelta = false
      }
      this.opts.publish(this.opts.mainSessionId, {
        type: 'subagent.stream_chunk',
        payload: {
          sessionId: this.virtualId,
          subagentId: this.opts.subagentId,
          msgSeq: state.msgSeq,
          deltaSeq: state.deltaSeq,
          delta,
        },
      })
      state.textAccumulated += delta
      state.deltaSeq += 1
      return
    }
    if (t === 'message.message_end') {
      const entry = (ev.message.payload as { entry?: unknown }).entry as PiMessageEntry | undefined
      if (entry === undefined) return
      entries.push(entry)
      const role = entry.message?.role
      if (role === 'assistant') {
        state.inFlight = false
        const clearPayload: ServerMessageMap['subagent.stream_delta'] & { msgSeq: number } = {
          sessionId: this.virtualId,
          subagentId: this.opts.subagentId,
          lines: undefined,
          msgSeq: state.msgSeq,
        }
        this.opts.publish(this.opts.mainSessionId, {
          type: 'subagent.stream_delta',
          payload: clearPayload,
        })
        state.textAccumulated = ''
      }
      return
    }
  }

  private consumeToolCallStart(
    ev: Extract<PiTranslatedEvent, { kind: 'tool-call-start' }>,
    state: TeeFrameState,
    entries: Array<PiEntry | PiToolCallEntryForm>,
  ): void {
    const contentIndex = state.toolCallContentIndex.get(ev.toolCallId)
    if (contentIndex !== undefined) ev.entry.contentIndex = contentIndex
    if (state.currentMessageId !== undefined) ev.entry.messageId = state.currentMessageId
    state.toolCallContentIndex.delete(ev.toolCallId)
    entries.push(ev.entry)
  }
}

export type MirrorLogSink = {
  write(bytes: Buffer): void
  end(): void
}

export type SubagentStreamHubOptions = {
  publish?: SubagentTeePublish
  /** payload.model 未携带时的兜底 model 源（组合根注入 runtime record 投影）。 */
  resolveModel?: (mainSessionId: string, subagentId: string) => string | undefined
  createLog?: (subagentId: string) => MirrorLogSink
  warn?: (message: string) => void
}

type RecordStream = {
  mainSessionId: string
  subagentId: string
  tee: SubagentTee
  log: MirrorLogSink
}

function recordKey(mainSessionId: string, subagentId: string): string {
  return `${mainSessionId}\u0000${subagentId}`
}

const NEWLINE = '\n'

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function isRunBoundaryLine(line: string): boolean {
  return parseJsonLine(line)?.type === 'session'
}

/** RPC mode 下的 run 内恢复边界：type === 'message_start' 且 message.role === 'assistant'。 */
function isAssistantMessageStartLine(line: string): boolean {
  const parsed = parseJsonLine(line)
  if (parsed?.type !== 'message_start') return false
  const message = parsed.message
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { role?: unknown }).role === 'assistant'
  )
}

export class SubagentStreamHub {
  private readonly records = new Map<string, RecordStream>()
  private readonly resumeHints = new Map<string, { msgSeq: number; needsResync: boolean }>()
  /** producer（bridge processInstanceId）→ 实际喂入过的 record key 集合。 */
  private readonly producerKeys = new Map<string, Set<string>>()
  /** record key → 当前喂入过它的 producer 集合（跨 producer 引用计数，防误杀他人新 tee）。 */
  private readonly keyProducers = new Map<string, Set<string>>()
  private readonly publish: SubagentTeePublish
  private readonly resolveModel: ((mainSessionId: string, subagentId: string) => string | undefined) | undefined
  private readonly createLog: (subagentId: string) => MirrorLogSink
  private readonly warn: (message: string) => void

  constructor(opts: SubagentStreamHubOptions = {}) {
    this.publish = opts.publish ?? (() => {})
    this.resolveModel = opts.resolveModel
    this.createLog = opts.createLog ?? ((subagentId) => createPiSubagentLog(subagentId))
    this.warn = opts.warn ?? ((message) => logger.warn(message))
  }

  feed(mainSessionId: string, payload: SubagentRawStdoutPayload, producerProcessInstanceId?: string): void {
    const subagentId = payload.subagentId
    const key = recordKey(mainSessionId, subagentId)

    // 显式流结束标记（空行 end 帧）且本地无 record：只清该 producer 索引，不创建孤儿 tee/log。
    if (payload.end === true && payload.lines.length === 0 && !this.records.has(key)) {
      if (producerProcessInstanceId !== undefined) this.untrackFromProducer(key, producerProcessInstanceId)
      return
    }

    let rec = this.records.get(key)
    if (rec === undefined) {
      const hint = this.resumeHints.get(key)
      rec = {
        mainSessionId,
        subagentId,
        tee: new SubagentTee({
          mainSessionId,
          subagentId,
          publish: this.publish,
          getModel: () => this.resolveModel?.(mainSessionId, subagentId),
          ...(hint !== undefined
            ? { initialMsgSeq: hint.msgSeq, initialResyncDelta: hint.needsResync }
            : {}),
        }),
        log: this.createLog(subagentId),
      }
      this.records.set(key, rec)
    }
    if (producerProcessInstanceId !== undefined) this.trackProducer(key, producerProcessInstanceId)

    if (payload.degraded === true) rec.tee.markUpstreamDegraded()
    for (const line of payload.lines) {
      try {
        rec.log.write(Buffer.concat([Buffer.from(line, 'utf8'), Buffer.from(NEWLINE, 'utf8')]))
      } catch (err) {
        this.warn(
          `[subagent-stream] disk mirror write failed subagentId=${subagentId}: ${err instanceof Error ? err.message : String(err)}`,
        )
        break
      }
    }
    rec.tee.feed(payload)
    if (payload.end === true) this.disposeRecord(mainSessionId, subagentId)
  }

  getStreamStateByRecord(sessionId: string, subagentId: string): SubagentTeeStreamState | undefined {
    return this.records.get(recordKey(sessionId, subagentId))?.tee.getStreamState()
  }

  get recordCount(): number {
    return this.records.size
  }

  private trackProducer(key: string, producerId: string): void {
    let keys = this.producerKeys.get(producerId)
    if (keys === undefined) {
      keys = new Set()
      this.producerKeys.set(producerId, keys)
    }
    keys.add(key)
    let producers = this.keyProducers.get(key)
    if (producers === undefined) {
      producers = new Set()
      this.keyProducers.set(key, producers)
    }
    producers.add(producerId)
  }

  private untrackFromProducer(key: string, producerId: string): void {
    const keys = this.producerKeys.get(producerId)
    keys?.delete(key)
    if (keys !== undefined && keys.size === 0) this.producerKeys.delete(producerId)
    const producers = this.keyProducers.get(key)
    producers?.delete(producerId)
    if (producers !== undefined && producers.size === 0) this.keyProducers.delete(key)
  }

  private untrackFromAllProducers(key: string): void {
    const producers = this.keyProducers.get(key)
    if (producers !== undefined) {
      for (const producerId of [...producers]) this.untrackFromProducer(key, producerId)
    }
    this.keyProducers.delete(key)
  }

  /**
   * bridge 断连清理：释放该 processInstanceId 桥实际喂入过的 record（而非猜测
   * binding.subagentId）。仅当某 key 不再有其它 producer 喂入时才销毁 record。
   */
  disposeProducer(processInstanceId: string): void {
    const keys = this.producerKeys.get(processInstanceId)
    if (keys === undefined) return
    for (const key of [...keys]) {
      this.untrackFromProducer(key, processInstanceId)
      if (!this.keyProducers.has(key)) {
        const rec = this.records.get(key)
        if (rec !== undefined) this.disposeRecord(rec.mainSessionId, rec.subagentId)
      }
    }
    this.producerKeys.delete(processInstanceId)
  }

  disposeRecord(mainSessionId: string, subagentId: string): void {
    const key = recordKey(mainSessionId, subagentId)
    const rec = this.records.get(key)
    this.untrackFromAllProducers(key)
    if (rec === undefined) return
    this.resumeHints.set(key, { msgSeq: rec.tee.msgSeq, needsResync: rec.tee.degraded })
    rec.tee.dispose()
    try {
      rec.log.end()
    } catch (e) {
      logger.debug(`[subagent-stream] disk mirror close failed: ${toErrorMessage(e)}`)
    }
    this.records.delete(key)
  }

  disposeSession(mainSessionId: string): void {
    for (const rec of [...this.records.values()]) {
      if (rec.mainSessionId === mainSessionId) this.disposeRecord(rec.mainSessionId, rec.subagentId)
    }
    for (const key of [...this.resumeHints.keys()]) {
      if (key.startsWith(`${mainSessionId}\u0000`)) this.resumeHints.delete(key)
    }
  }

  disposeAll(): void {
    for (const rec of [...this.records.values()]) {
      this.disposeRecord(rec.mainSessionId, rec.subagentId)
    }
    this.resumeHints.clear()
    this.producerKeys.clear()
    this.keyProducers.clear()
  }
}
