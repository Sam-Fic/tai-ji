import type { ServerMessage, ServerMessageMap } from '@taiji/shared'
import { subagentVirtualId } from '@taiji/shared'
import type { PiEntry, PiMessageEntry, PiToolCallEntryForm } from '@taiji/shared'
import type { SubagentRawStdoutPayload } from '@zhushanwen/extension-protocol'
import { createPiSubagentLog, logger } from '../../../infra/logger.js'
import { toErrorMessage } from '../../../utils/errors.js'
import { translate } from '../../../infra/pi/event-adapter.js'
import type { PiEvent } from '../../../infra/pi/pi-protocol.js'
import type { PiTranslatedEvent } from '../types.js'




export const TEE_MAX_CONSECUTIVE_FAILURES = 50




const TEE_LOG_TAIL_BYTES = 200


export type SubagentTeePublish = (sessionId: string, msg: ServerMessage) => void

export type SubagentTeeOptions = {
  mainSessionId: string

  subagentId: string

  publish: SubagentTeePublish

  /**
   * 该子代理当前 canonical model（`provider/model`）。每次发布 entry 帧时求值；
   * 取不到时不带字段（消费侧 quota-call-monitor 对 undefined 自然跳过，不编造）。
   * 事实源 = 子代理自身 record（SubagentCreatedEvent.model），不是主会话 model。
   */
  getModel?: () => string | undefined

  /** 跨 RecordStream 重建接续的 msgSeq 起点（防同 subagent 新 tee 序号回退被前端当旧帧丢弃）。 */
  initialMsgSeq?: number
  /** 重建前已处于降级时置 true：首个 text_delta 制造一次序号缺口驱动前端拉 getSubagentStreamState 清降级。 */
  initialResyncDelta?: boolean
}


export type SubagentTeeStreamState = {
  found: boolean

  msgSeq: number

  lastDeltaSeq: number

  lines: string[]

  degraded?: boolean
}


type TeeFrameState = {
  currentMessageId: string | undefined

  toolCallContentIndex: Map<string, number>

  textAccumulated: string

  msgSeq: number

  deltaSeq: number

  inFlight: boolean
}

export class SubagentTee {
  private state: TeeFrameState | null = {
    currentMessageId: undefined,
    toolCallContentIndex: new Map(),
    textAccumulated: '',
    msgSeq: 0,
    deltaSeq: 0,
    inFlight: false,
  }
  private consecutiveFailures = 0
  private _abandoned = false
  private _degraded = false
  private resyncNextDelta = false
  private lastKnownMsgSeq = 0
  private readonly virtualId: string

  constructor(private readonly opts: SubagentTeeOptions) {
    this.virtualId = subagentVirtualId(opts.mainSessionId, opts.subagentId)
    this.lastKnownMsgSeq = opts.initialMsgSeq ?? 0
    if (this.state !== null) this.state.msgSeq = this.lastKnownMsgSeq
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
   * 与本地连续解析失败置位同态（degraded 契约：drawer 回落 snapshot/reload，
   * 本地帧态不再消费后续 live 帧，磁盘镜像日志仍照常记录到达帧）。
   */
  markUpstreamDegraded(): void {
    this.enterDegraded()
  }

  private enterDegraded(): void {
    if (this._degraded) return
    this._degraded = true
    this.opts.publish(this.opts.mainSessionId, {
      type: 'session.subagentStreamDegraded',
      payload: { sessionId: this.opts.mainSessionId, subagentId: this.opts.subagentId },
    })
  }

  /** 每个新 task pi 进程 stdout 首行 session 头（type === 'session'）：确定性新 run 边界，非单条消息中途事件。 */
  private beginNewRun(): void {
    const wasDegraded = this._degraded || this._abandoned
    const prevMsgSeq = this.state?.msgSeq ?? this.lastKnownMsgSeq
    this._degraded = false
    this._abandoned = false
    this.consecutiveFailures = 0
    this.lastKnownMsgSeq = prevMsgSeq
    if (wasDegraded) this.resyncNextDelta = true
    this.state = {
      currentMessageId: undefined,
      toolCallContentIndex: new Map(),
      textAccumulated: '',
      msgSeq: prevMsgSeq,
      deltaSeq: 0,
      inFlight: false,
    }
  }





  feed(payload: SubagentRawStdoutPayload): void {
    for (const line of payload.lines) {
      if (line.trim().length === 0) continue
      if (this._degraded || this._abandoned || this.state === null) {
        // 降级/放弃期间忽略旧 run 残帧，但扫描新 run 的 session 头行以便事件驱动恢复。
        if (isRunBoundaryLine(line)) this.beginNewRun()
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
    if (state === null || !state.inFlight) {
      return this._degraded
        ? { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true }
        : { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }
    }
    const snapshot: SubagentTeeStreamState = {
      found: true,
      msgSeq: state.msgSeq,
      lastDeltaSeq: state.deltaSeq - 1,
      lines: state.textAccumulated.split('\n'),
    }
    if (this._degraded) snapshot.degraded = true
    return snapshot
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
        this.consecutiveFailures = 0
        return
      }
      const state = this.state!
      const entries: Array<PiEntry | PiToolCallEntryForm> = []
      const translated = translate(event, this.virtualId)
      for (const ev of translated) {
        this.consumeEvent(ev, state, entries)
      }
      if (entries.length > 0) {
        const model = this.opts.getModel?.()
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
          `[subagent-tee] abandoned after ${this.consecutiveFailures} consecutive failures subagentId=${this.opts.subagentId} — drawer degrades to snapshot/reload`,
        )
        this.dispose()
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

  /** message 族事件消费（message_start / text_delta / message_end 三型各自收敛）。 */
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
        // 恢复后制造一次受控 deltaSeq 缺口（前端期望 0 时首 delta 从 1 起）：前端既有缺口
        // 逻辑自动发 session.getSubagentStreamState 拉取，响应 degraded=false 清除降级旗标
        // 并回放/对齐当前缓冲文本。纯事件驱动，无需改前端或加定时器。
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

  /** tool-call-start 事件消费：回填 contentIndex / messageId 并清登记。 */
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

  /**
   * 按 (mainSessionId, subagentId) 解析子代理 canonical model 的单一事实源（runtime record 投影）。
   * hub 建记录时闭包捕获为 tee 的 getModel，逐帧求值以跟随 record 更新。
   */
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

function isRunBoundaryLine(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === 'session'
  } catch {
    return false
  }
}


export class SubagentStreamHub {
  private readonly records = new Map<string, RecordStream>()
  private readonly resumeHints = new Map<string, { msgSeq: number; needsResync: boolean }>()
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




  feed(mainSessionId: string, payload: SubagentRawStdoutPayload): void {
    const subagentId = payload.subagentId
    const key = recordKey(mainSessionId, subagentId)
    let rec = this.records.get(key)
    if (rec === undefined) {
      rec = {
        mainSessionId,
        subagentId,
        tee: new SubagentTee({
          mainSessionId,
          subagentId,
          publish: this.publish,
          getModel: () => this.resolveModel?.(mainSessionId, subagentId),
          ...(this.resumeHints.get(key) !== undefined
            ? {
                initialMsgSeq: this.resumeHints.get(key)?.msgSeq,
                initialResyncDelta: this.resumeHints.get(key)?.needsResync,
              }
            : {}),
        }),
        log: this.createLog(subagentId),
      }
      this.records.set(key, rec)
    }
    // 降级标记帧（lines 恒空）：先置 tee degraded 再走常规路径——tee 置位后忽略
    // 后续 live 帧（缺口流不以完整姿态播出），磁盘镜像日志仍照常记录到达帧。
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
  }


  getStreamStateByRecord(sessionId: string, subagentId: string): SubagentTeeStreamState | undefined {
    return this.records.get(recordKey(sessionId, subagentId))?.tee.getStreamState()
  }


  get recordCount(): number {
    return this.records.size
  }


  disposeRecord(mainSessionId: string, subagentId: string): void {
    const key = recordKey(mainSessionId, subagentId)
    const rec = this.records.get(key)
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
    for (const key of [...this.records.keys()]) {
      const [mainSessionId, subagentId] = key.split('\u0000')
      this.disposeRecord(mainSessionId ?? '', subagentId ?? '')
    }
    this.resumeHints.clear()
  }
}
