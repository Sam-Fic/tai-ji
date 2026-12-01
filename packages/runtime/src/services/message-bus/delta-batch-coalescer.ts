/**
 * delta 同拍合并器（chat-log perf-batch / conflation-ack）。
 *
 * 同拍边界 = 同步段结束的 queueMicrotask checkpoint，不是时间窗。任何非 delta 帧发布前先
 * flush，保证 delta 不晚于其后同拍发布的 record / hint。批不占 seq、不入 ring，权威体仍由
 * block_end / message_end 承载。
 *
 * ack 滞后合并按连接隔离：每个连接独立持有 ack 水位、上一条批 seq 锚、held 与纪元。A 的
 * ack 只释放 A；B 未 ack 不得阻塞 A，A 的 held 也不会被 B 的 ack 放行。生产连接从未 ack =
 * 无滞后证据，直接发送；只有实际 client.ack 之后才按水位判滞后。零定时器、零时间阈值。
 *
 * body.subscribe 的出站过滤按目标连接计算；该 session 没有任何 body 订阅时，所有连接
 * 都接收完整 frame（含 thinking）。生产路径恒按连接定向发送；只有无 client 的 legacy
 * 调用使用 session 级广播语义。
 */
import type { Delta, Progress, ServerMessage } from '@taiji/shared'

/** 批内单个 delta 的中间形态（帧类型决定 blockKind，payload 提供余下字段）。 */
export interface PendingDelta { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  key: string
  contentIndex: number
  type: 'text' | 'thinking'
  from: number
  text: string
}

/** 内层键带 blockKind；thinking 与 text 即使 contentIndex 相同也不可混。 */
interface BatchAccumulator {
  blocks: Map<string, Map<string, { type: 'text' | 'thinking'; entries: Array<{ from: number; text: string }> }>>
  progress: Map<string, { key: string; contentIndex: number; bytes: number; chars: number }>
  epoch: number
}

/** 同拍待发批；seqAt 在首条 delta offer 时取，拍尾后发的记录不该算进本批。 */
interface PendingBatch extends BatchAccumulator { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  seqAt: number
  scheduled: boolean
}

/** 扣留批保留逐条 delta 条目，合并粒度是帧；seqAt 是折入批的最新记录位置。 */
interface HeldBatch extends BatchAccumulator {
  seqAt: number
  entryCount: number
  bytes: number
}

/** 扣留提示的硬上限；超限丢最老块，权威记录仍负责最终收敛。 */
const HELD_MAX_ENTRIES = 4096
const HELD_MAX_BYTES = 1_000_000

/**
 * 单连接的传输簿记，非事实源。held 可丢弃，收敛由权威记录保证。
 * lastBatchSeqAt 也按连接保存：健康连接不能被另一连接的上一条批拖住。
 */
interface ConflationState {
  ackedWatermark: number
  everAcked: boolean
  lastBatchSeqAt: number
  held: HeldBatch | undefined
  /** 该连接已回收的权威体 id；权威记录表由 session 共享，回收结果按连接记。 */
  reclaimed: Set<string>
}

/** 合并器宿主能力：定向出站 + 广播兼容 + 在飞观测 + 纪元 / 订阅者 / seq 查询。 */
export interface DeltaBatchHost { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 只向指定连接发送一帧；生产 per-client 路径不得退回全量广播。 */
  sendTo(sessionId: string, client: object, frame: ServerMessage): void
  /** 无 client 的 legacy 调用全量广播。 */
  broadcast(sessionId: string, frame: ServerMessage): void
  /** legacy 路径的 body 订阅分化。 */
  broadcastSelective(sessionId: string, pick: (client: object) => ServerMessage): void
  observe(sessionId: string, frame: ServerMessage): void
  epochOf(sessionId: string): number
  subscribersOf(sessionId: string): Iterable<object>
  seqOf(sessionId: string): number
}

export class DeltaBatchCoalescer {
  private readonly pending = new Map<string, PendingBatch>()
  /** body 订阅表：连接 → session → key → contentIndex 集合，与订阅连接同生命周期。 */
  private readonly bodySubs = new WeakMap<object, Map<string, Map<string, Set<number>>>>()
  /** session → connection → 独立背压簿记。 */
  private readonly conflation = new Map<string, Map<object, ConflationState>>()
  /** 无连接调用方的兼容形态；生产 client.ack 恒传 ws。 */
  private readonly sessionAcks = new Map<string, ConflationState>()
  /** 已发布的权威体 seq；每个连接仅按自己的 ack 水位回收。 */
  private readonly authoritative = new Map<string, Map<string, { seq: number; key: string; slot?: string }>>()

  constructor(private readonly host: DeltaBatchHost) {}

  /** subscribe reply 已携带边界前记录；只初始化水位基线，不代表连接已发送 client.ack。 */
  registerSubscriber(sessionId: string, client: object, watermark: number): void {
    const state = this.clientState(sessionId, client)
    if (watermark > state.ackedWatermark) state.ackedWatermark = watermark
    this.pruneStaleHeld(sessionId, state)
    this.reclaimAcknowledged(sessionId, state)
    this.releaseIfAcknowledged(sessionId, client, state)
  }

  /** 退订/断连只删除对应连接；其余连接的 held 与水位原样保留。 */
  subscribersChanged(sessionId: string, removedClient?: object): void {
    if (removedClient !== undefined) this.forgetClient(sessionId, removedClient)
    const states = this.conflation.get(sessionId)
    if (states !== undefined) {
      const active = new Set(this.host.subscribersOf(sessionId))
      for (const client of states.keys()) {
        if (!active.has(client)) this.forgetClient(sessionId, client)
      }
    }
    const legacy = this.sessionAcks.get(sessionId)
    if (legacy !== undefined) {
      this.pruneStaleHeld(sessionId, legacy)
      this.reclaimAcknowledged(sessionId, legacy)
      this.releaseIfAcknowledged(sessionId, undefined, legacy)
    }
    this.pruneAuthoritativeRecords(sessionId)
  }

  subscribeBody(sessionId: string, client: object, key: string, contentIndex: number): void {
    let perSession = this.bodySubs.get(client)
    if (perSession === undefined) {
      perSession = new Map()
      this.bodySubs.set(client, perSession)
    }
    let perKey = perSession.get(sessionId)
    if (perKey === undefined) {
      perKey = new Map()
      perSession.set(sessionId, perKey)
    }
    let indexes = perKey.get(key)
    if (indexes === undefined) {
      indexes = new Set()
      perKey.set(key, indexes)
    }
    indexes.add(contentIndex)
  }

  private forgetClient(sessionId: string, client: object): void {
    const states = this.conflation.get(sessionId)
    states?.delete(client)
    if (states?.size === 0) this.conflation.delete(sessionId)
    const perSession = this.bodySubs.get(client)
    perSession?.delete(sessionId)
    if (perSession?.size === 0) this.bodySubs.delete(client)
  }

  private ensureBatch(sessionId: string): PendingBatch {
    let batch = this.pending.get(sessionId)
    if (batch === undefined) {
      batch = {
        blocks: new Map(),
        progress: new Map(),
        epoch: this.host.epochOf(sessionId),
        seqAt: this.host.seqOf(sessionId),
        scheduled: false,
      }
      this.pending.set(sessionId, batch)
    }
    if (!batch.scheduled) {
      batch.scheduled = true
      queueMicrotask(() => { this.flush(sessionId) })
    }
    return batch
  }

  offer(sessionId: string, delta: PendingDelta): void {
    const batch = this.ensureBatch(sessionId)
    let perKey = batch.blocks.get(delta.key)
    if (perKey === undefined) {
      perKey = new Map()
      batch.blocks.set(delta.key, perKey)
    }
    const slotId = `${delta.type}:${delta.contentIndex}`
    let slot = perKey.get(slotId)
    if (slot === undefined) {
      slot = { type: delta.type, entries: [] }
      perKey.set(slotId, slot)
    }
    slot.entries.push({ from: delta.from, text: delta.text })
  }

  /** 拍尾物化一次，再按各连接自己的上一条批 / ack 事实决定发送或扣留。 */
  flush(sessionId: string): void {
    const batch = this.pending.get(sessionId)
    if (batch === undefined) return
    this.pending.delete(sessionId)
    const materialized = materializeBatch(batch)
    if (materialized.deltas.length === 0 && materialized.progress.length === 0) return
    const full = buildBatchFrame(sessionId, batch.epoch, materialized.deltas, materialized.progress)
    this.host.observe(sessionId, full)

    const legacy = this.sessionAcks.get(sessionId)
    if (legacy !== undefined) {
      this.flushForState(sessionId, undefined, legacy, batch.seqAt, batch.epoch, materialized)
      return
    }
    let states = this.conflation.get(sessionId)
    if (states === undefined) {
      states = new Map()
      this.conflation.set(sessionId, states)
    }
    for (const client of this.host.subscribersOf(sessionId)) this.clientState(sessionId, client)
    if (states.size === 0) {
      this.conflation.delete(sessionId)
      this.host.broadcast(sessionId, full)
      return
    }
    for (const [client, state] of states) {
      this.pruneStaleHeld(sessionId, state)
      this.flushForState(sessionId, client, state, batch.seqAt, batch.epoch, materialized)
    }
  }

  private flushForState(
    sessionId: string,
    client: object | undefined,
    state: ConflationState,
    seqAt: number,
    epoch: number,
    materialized: { deltas: Delta[]; progress: Progress[] },
  ): void {
    const prevBatchSeqAt = state.lastBatchSeqAt
    state.lastBatchSeqAt = seqAt
    // 生产连接从未 ack = 无滞后证据；legacy 无 client 分支保留「从未回报即扣留」。
    const lagging = client === undefined
      ? !state.everAcked || prevBatchSeqAt > state.ackedWatermark
      : state.everAcked && prevBatchSeqAt > state.ackedWatermark
    if (lagging) {
      this.hold(state, seqAt, epoch, materialized.deltas, materialized.progress)
      return
    }
    if (client === undefined) this.emitLegacy(sessionId, epoch, materialized.deltas, materialized.progress)
    else this.emitTo(sessionId, client, epoch, materialized.deltas, materialized.progress)
  }

  private clientState(sessionId: string, client: object): ConflationState {
    let states = this.conflation.get(sessionId)
    if (states === undefined) {
      states = new Map()
      this.conflation.set(sessionId, states)
    }
    let state = states.get(client)
    if (state === undefined) {
      state = { ackedWatermark: 0, everAcked: false, lastBatchSeqAt: 0, held: undefined, reclaimed: new Set() }
      states.set(client, state)
    }
    return state
  }

  private legacyState(sessionId: string): ConflationState {
    let state = this.sessionAcks.get(sessionId)
    if (state === undefined) {
      state = { ackedWatermark: 0, everAcked: false, lastBatchSeqAt: 0, held: undefined, reclaimed: new Set() }
      this.sessionAcks.set(sessionId, state)
    }
    return state
  }

  private hold(state: ConflationState, seqAt: number, epoch: number, deltas: readonly Delta[], progress: readonly Progress[]): void {
    const held: HeldBatch = state.held ?? { blocks: new Map(), progress: new Map(), epoch, seqAt, entryCount: 0, bytes: 0 }
    for (const delta of deltas) {
      let perKey = held.blocks.get(delta.key)
      if (perKey === undefined) {
        perKey = new Map()
        held.blocks.set(delta.key, perKey)
      }
      const slotId = `${delta.type}:${delta.contentIndex}`
      let slot = perKey.get(slotId)
      if (slot === undefined) {
        slot = { type: delta.type, entries: [] }
        perKey.set(slotId, slot)
      }
      slot.entries.push({ from: delta.from, text: delta.text })
    }
    for (const p of progress) held.progress.set(`${p.key}:${p.contentIndex}`, { ...p })
    held.epoch = epoch
    held.seqAt = Math.max(held.seqAt, seqAt)
    this.refreshHeldSize(held)
    this.trimHeld(held)
    state.held = held.entryCount > 0 ? held : undefined
  }

  /** 登记权威体后，各连接分别按自己的水位判断可回收的块。 */
  reclaimAuthoritative(sessionId: string, frame: ServerMessage): void {
    const seq = frame.seq
    if (typeof seq !== 'number') return
    const payload = frame.payload as Record<string, unknown> | undefined
    const key = payload?.['key']
    if (typeof key !== 'string') return
    let id: string
    let slot: string | undefined
    if (frame.type === 'message.message_end') {
      id = key
    } else if (frame.type === 'message.block_end') {
      const contentIndex = typeof payload?.['contentIndex'] === 'number' ? payload['contentIndex'] : 0
      const type = payload?.['type'] === 'thinking' ? 'thinking' : 'text'
      slot = `${type}:${contentIndex}`
      id = `${key}:${slot}`
    } else {
      return
    }
    let records = this.authoritative.get(sessionId)
    if (records === undefined) {
      records = new Map()
      this.authoritative.set(sessionId, records)
    }
    records.set(id, { seq, key, slot })
    const legacy = this.sessionAcks.get(sessionId)
    if (legacy !== undefined) legacy.reclaimed.delete(id)
    for (const state of this.conflation.get(sessionId)?.values() ?? []) state.reclaimed.delete(id)
    if (legacy !== undefined) this.reclaimAcknowledged(sessionId, legacy)
    for (const state of this.conflation.get(sessionId)?.values() ?? []) {
      this.reclaimAcknowledged(sessionId, state)
    }
    this.pruneAuthoritativeRecords(sessionId)
  }

  private reclaimAcknowledged(sessionId: string, state: ConflationState): void {
    const held = state.held
    const records = this.authoritative.get(sessionId)
    if (held === undefined || records === undefined) return
    for (const [id, record] of records) {
      if (state.reclaimed.has(id) || state.ackedWatermark < record.seq) continue
      if (record.slot === undefined) {
        held.blocks.delete(record.key)
      } else {
        const perKey = held.blocks.get(record.key)
        perKey?.delete(record.slot)
        if (perKey?.size === 0) held.blocks.delete(record.key)
      }
      state.reclaimed.add(id)
    }
    this.refreshHeldSize(held)
    if (held.entryCount === 0) state.held = undefined
  }

  private pruneAuthoritativeRecords(sessionId: string): void {
    const records = this.authoritative.get(sessionId)
    if (records === undefined) return
    const states = [...(this.conflation.get(sessionId)?.values() ?? [])]
    const legacy = this.sessionAcks.get(sessionId)
    if (legacy !== undefined) states.push(legacy)
    if (states.length === 0) {
      this.authoritative.delete(sessionId)
      return
    }
    for (const id of records.keys()) {
      if (states.every((state) => state.reclaimed.has(id))) {
        records.delete(id)
        for (const state of states) state.reclaimed.delete(id)
      }
    }
    if (records.size === 0) this.authoritative.delete(sessionId)
  }

  private refreshHeldSize(held: HeldBatch): void {
    held.entryCount = 0
    held.bytes = 0
    for (const perKey of held.blocks.values()) {
      for (const slot of perKey.values()) {
        for (const entry of slot.entries) {
          held.entryCount += 1
          held.bytes += Buffer.byteLength(entry.text, 'utf8')
        }
      }
    }
  }

  /** 每个连接各裁各的；A 的积压不得挤占 B 的预算。 */
  private trimHeld(held: HeldBatch): void {
    if (held.entryCount <= HELD_MAX_ENTRIES && held.bytes <= HELD_MAX_BYTES) return
    console.warn('[delta-batch] held hints exceeded budget — dropping oldest blocks', {
      entries: held.entryCount,
      bytes: held.bytes,
      maxEntries: HELD_MAX_ENTRIES,
      maxBytes: HELD_MAX_BYTES,
    })
    while (held.entryCount > HELD_MAX_ENTRIES || held.bytes > HELD_MAX_BYTES) {
      const oldest = held.blocks.keys().next().value as string | undefined
      if (oldest === undefined) break
      held.blocks.delete(oldest)
      this.refreshHeldSize(held)
    }
  }

  /** client.ack：带 client 时只更新该连接；无 client 是 legacy session 级调用。 */
  acknowledge(sessionId: string, watermark: number, client?: object): void {
    if (client !== undefined) {
      const state = this.clientState(sessionId, client)
      state.everAcked = true
      if (watermark > state.ackedWatermark) state.ackedWatermark = watermark
      this.pruneStaleHeld(sessionId, state)
      this.reclaimAcknowledged(sessionId, state)
      this.releaseIfAcknowledged(sessionId, client, state)
      this.pruneAuthoritativeRecords(sessionId)
      return
    }

    // legacy 兼容：无 client 调用是 session 级语义，也结算已按连接扣留的旧单测形态；
    // 生产 client.ack 恒带连接，不走该分支。
    const legacy = this.legacyState(sessionId)
    legacy.everAcked = true
    if (watermark > legacy.ackedWatermark) legacy.ackedWatermark = watermark
    for (const [ws, state] of this.conflation.get(sessionId) ?? []) {
      state.everAcked = true
      if (watermark > state.ackedWatermark) state.ackedWatermark = watermark
      this.pruneStaleHeld(sessionId, state)
      this.reclaimAcknowledged(sessionId, state)
      this.releaseIfAcknowledged(sessionId, ws, state)
    }
    this.pruneStaleHeld(sessionId, legacy)
    this.reclaimAcknowledged(sessionId, legacy)
    this.releaseIfAcknowledged(sessionId, undefined, legacy)
    this.pruneAuthoritativeRecords(sessionId)
  }

  private releaseIfAcknowledged(sessionId: string, client: object | undefined, state: ConflationState): void {
    const held = state.held
    if (held === undefined || state.ackedWatermark < held.seqAt) return
    state.held = undefined
    const materialized = materializeBatch(held)
    if (materialized.deltas.length === 0 && materialized.progress.length === 0) return
    if (client === undefined) this.emitLegacy(sessionId, held.epoch, materialized.deltas, materialized.progress)
    else this.emitTo(sessionId, client, held.epoch, materialized.deltas, materialized.progress)
  }

  private pruneStaleHeld(sessionId: string, state: ConflationState): void {
    if (state.held?.epoch !== this.host.epochOf(sessionId)) state.held = undefined
  }

  private frameFor(sessionId: string, client: object, epoch: number, deltas: readonly Delta[], progress: readonly Progress[]): ServerMessage {
    // 旧语义：没有任何 body.subscribe 时完整发送；只有存在订阅时才按目标连接过滤。
    if (!this.anyBodySubscription(sessionId)) return buildBatchFrame(sessionId, epoch, deltas, progress)
    const filtered = deltas.filter((d) =>
      d.type === 'text' || (this.bodySubs.get(client)?.get(sessionId)?.get(d.key)?.has(d.contentIndex) ?? false),
    )
    return buildBatchFrame(sessionId, epoch, filtered, progress)
  }

  private emitTo(sessionId: string, client: object, epoch: number, deltas: readonly Delta[], progress: readonly Progress[]): void {
    this.host.sendTo(sessionId, client, this.frameFor(sessionId, client, epoch, deltas, progress))
  }

  private anyBodySubscription(sessionId: string): boolean {
    for (const client of this.host.subscribersOf(sessionId)) {
      for (const key of this.bodySubs.get(client)?.get(sessionId)?.keys() ?? []) {
        if ((this.bodySubs.get(client)?.get(sessionId)?.get(key)?.size ?? 0) > 0) return true
      }
    }
    return false
  }

  private emitLegacy(sessionId: string, epoch: number, deltas: readonly Delta[], progress: readonly Progress[]): void {
    if (!this.anyBodySubscription(sessionId)) {
      this.host.broadcast(sessionId, buildBatchFrame(sessionId, epoch, deltas, progress))
      return
    }
    this.host.broadcastSelective(sessionId, (client) => this.frameFor(sessionId, client, epoch, deltas, progress))
  }

  flushBefore(sessionId: string): void {
    if (this.pending.has(sessionId)) this.flush(sessionId)
  }

  /** session 清场：丢弃待发批、所有连接簿记与权威体回收登记。 */
  dispose(sessionId: string): void {
    this.pending.delete(sessionId)
    this.conflation.delete(sessionId)
    this.sessionAcks.delete(sessionId)
    this.authoritative.delete(sessionId)
  }
}

/** 批累加器 → wire 形态；空 text 跳过，thinking 派生 progress chip。 */
function materializeBatch(batch: BatchAccumulator): { deltas: Delta[]; progress: Progress[] } {
  const deltas: Delta[] = []
  const progress: Progress[] = [...batch.progress.values()].map((p) => ({ ...p }))
  for (const [key, perKey] of batch.blocks) {
    for (const [slotId, slot] of perKey) {
      const contentIndex = Number(slotId.slice(slotId.indexOf(':') + 1))
      for (const entry of slot.entries) {
        if (entry.text === '') continue
        deltas.push({ key, contentIndex, type: slot.type, from: entry.from, text: entry.text })
      }
      if (slot.type === 'thinking') {
        const text = slot.entries.map((e) => e.text).join('')
        if (text !== '') progress.push({ key, contentIndex, bytes: Buffer.byteLength(text, 'utf8'), chars: text.length })
      }
    }
  }
  return { deltas, progress }
}

function buildBatchFrame(sessionId: string, epoch: number, deltas: readonly Delta[], progress: readonly Progress[]): ServerMessage {
  return {
    type: 'message.delta_batch',
    payload: {
      sessionId,
      epoch,
      ...(deltas.length > 0 ? { deltas } : {}),
      ...(progress.length > 0 ? { progress } : {}),
    },
  } as ServerMessage
}

/** 逐条 delta 帧 → 待发批条目；from 为块内绝对偏移，legacy 缺省回退 0。 */
export function toPendingDelta(message: ServerMessage): PendingDelta {
  const payload = message.payload as {
    key?: unknown
    messageId?: unknown
    contentIndex?: unknown
    delta?: unknown
    from?: unknown
  }
  const keyField = typeof payload.key === 'string' && payload.key !== ''
    ? payload.key
    : typeof payload.messageId === 'string'
      ? payload.messageId
      : ''
  return {
    key: keyField,
    contentIndex: typeof payload.contentIndex === 'number' ? payload.contentIndex : 0,
    type: message.type === 'message.thinking_delta' ? 'thinking' : 'text',
    from: typeof payload.from === 'number' ? payload.from : 0,
    text: typeof payload.delta === 'string' ? payload.delta : '',
  }
}
