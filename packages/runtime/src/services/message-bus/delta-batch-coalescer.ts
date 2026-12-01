/**
 * delta 同拍合并器（chat-log perf-batch 枝，design.md 契约要点 5 / api.md「协议帧」表
 * `message.delta_batch` 行；streaming-perf-design §3.2）。
 *
 * ## 机制：同拍合并（same-tick coalescing），不是时间窗
 *
 * 批的边界 = **事件循环同一拍内同步可读的全部 delta**，flush 用 `queueMicrotask` 一次性调度：
 * 调度发生在该拍的首条 delta 入队时，执行发生在该拍的同步段结束、微任务队列排空之际。
 * 于是「同一拍内先后到达的 N 条 delta」合成一帧，「下一拍到达的 delta」进下一帧。
 *
 * 与 ADR-0190 禁令的「毫秒级 timer / 稳定窗 / 退避」的区别是结构性的，不是程度上的：
 * - 时间窗的边界由**墙钟**裁决——「等 N 毫秒看还有没有更多」，N 是猜的，且等待本身让延迟
 *   与数据到达节奏脱钩（等不够漏批、等久了白等）；
 * - 同拍合并的边界由**执行次序**裁决——不等待任何时钟，调度点是确定的（同步段结束即 flush），
 *   批大小完全由上游产出节奏决定（快模型一拍几十条、慢模型一拍一条，自然自适应）。
 *
 * 代码里没有任何 `setTimeout` / `setInterval` / 等待 N 时间的判据；本模块新增的唯一调度原语
 * 是 `queueMicrotask`（微任务 checkpoint），它是 JS 执行模型的一部分，不是计时器。
 *
 * ## 顺序保证
 *
 * delta 帧被延迟到拍尾，而同拍内发布的**任何其他帧**（record / hint / 生命周期帧）必须先
 * 冲刷待发批再走原路径——否则「delta 之后同拍到达的 block_end」会越过 delta 先到消费方，
 * 权威体反超增量（投影仍收敛，但流式显示会跳字）。冲刷由 `flushBefore` 提供，bus 的 publish
 * 在非 delta 路径上调它。
 *
 * ## 按需订阅（P4 思考链点开才推正文）
 *
 * `subscribeBody` 登记的连接在后续批帧里收到该块的 thinking delta；未订阅的连接只收 text
 * delta + progress（进度 chip）。两侧都安全：核心投影对未订阅的块本就不展示正文，多收只会
 * 让消费方多攒一段不渲染的内存——订阅是带宽优化，不是正确性前提（正文的权威来源恒为
 * `block_end` / `message_end` 记录）。
 *
 * ## transient 语义不变
 *
 * 批帧不占 seq、不入 ring、不进日志（chat-log-frames.ts 已登记 `message.delta_batch` 为
 * transient）；在飞块观测（SessionLog 的 InflightTracker）按**未过滤**的整批喂——runtime
 * 内存恒持全文，与「谁订阅了正文」无关。
 *
 * ## ack 滞后合并（conflation-ack 枝 K1）：判据是 ack 事实，不是时间
 *
 * 同拍合并之上再加一层：消费方还没确认上一条批（回水位没追平上一条批产生时的记录位置）时，
 * 新批不出站，折入 per-session 扣留批；追平后放行成**一帧**（帧内各条 delta 逐条保留，见
 * HeldBatch 的「合并粒度」注）。ack 及时（无积压）时逐批发送，与合并前逐字等价。
 *
 * 为什么这不是 ADR-0190 禁令的时间窗（与同拍合并同构，区别在裁决事实）：
 * - 时间窗的边界由墙钟裁决（「等 N 毫秒看还有没有更多」），N 是猜的；
 * - 本层的边界由**消费方回报的事实**裁决——「上一条批是否已被 ack」是二值判定，不等待任何
 *   时钟：触发只有两个事件（新批产生 / ack 到达），合并的发起与解除都由它们驱动。
 *
 * 安全性：扣留的只是提示（transient），权威体恒由 `block_end` / `message_end` 记录承载且不受
 * 合并影响（记录类帧顺序不变、不参与合并）。消费方侧按 `from` 偏移门控落地，合并后的帧与逐批
 * 帧在投影上逐字等价；迟到的帧由块闭合门丢弃，不丢字也不重复。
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

/**
 * 批累加器（同拍待发批与 ack 扣留批共用的中间形态）。
 *
 * 内层键带 blockKind：delta 的身份三元组是 (key, blockKind, contentIndex)（api.md），两族
 * 各成一个槽——thinking 与 text 即使 contentIndex 相同也不可混。
 */
interface BatchAccumulator {
  blocks: Map<string, Map<string, { type: 'text' | 'thinking'; entries: Array<{ from: number; text: string }> }>>
  /** 进度提示（thinking 块的 bytes / chars；同 (key, contentIndex) 后者覆盖前者）。 */
  progress: Map<string, { key: string; contentIndex: number; bytes: number; chars: number }>
  /** 纪元（首条 delta 到达时的 log.epoch；一个批恒属同一纪元）。 */
  epoch: number
}

/** 单个 session 的待发批（同拍内累积分块链表）。 */
interface PendingBatch extends BatchAccumulator { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /**
   * 本拍首条 delta 入队时的 record seq 位置（ack 事实锚）。
   *
   * [为什么在 offer 时取而不是 flush 时取] flush 发生在拍尾，而拍内后续发布的 record
   * （block_end / message_end / occupancy…）也会推进 seqCounter——拍尾取到的值包含「delta
   * 之后才发布的记录」，消费方不可能已经 ack 它，于是每一拍都被判滞后、整回合合成一两条
   * （P1 真机实测：seqAt=20/21 而 acked=13，1662 条 delta 合 6 条）。offer 时取到的值是
   * 「该 delta 产生时已存在的全部记录」的位置，才是消费方「本该已经应用过」的那一条。
   */
  seqAt: number
  /** 已调度一次性 flush（同一拍重复 offer 不重复调度）。 */
  scheduled: boolean
}

/**
 * 扣留批（ack 滞后时待发批的合并累积；conflation-ack 枝 K1）。
 *
 * `seqAt` = 折入本批的**最新**一条待发批产生时的 record seq 位置（ack 事实锚）：消费方回水位
 * ≥ seqAt 才放行——即「折进来的每一批都已被 ack」才发，严格遵循「上一条批尚未被 ack → 合并」
 * 的判据，不引入任何时间量。
 *
 * [合并的粒度 = 帧，不是条目] 折入的各拍 delta **保留逐条条目**（各带自己的 from/text），放行
 * 时成一帧。这与「同块多条 concat 成一条」的差别是刻意的：条目数正是 P1 指标
 * 「每百条 delta 的分区 ref 赋值次数 = 帧数 / delta 条数 ×100」的分母（ADR-0205 ④：「提前合并
 * 会让该指标失去分母」）——把条目也合掉，分母随合并塌缩，指标从 1.4 劣化到 28（P1 真机实测：
 * 消费方饱和时整回合 delta 合 2 条 entry）。帧级合并不动分母，拿到的正是该指标要测的收益
 * （一次 ref 赋值承载更多 delta）。
 */
interface HeldBatch extends BatchAccumulator {
  seqAt: number
  entryCount: number
  bytes: number
}

/** 扣留提示的硬上限；超限丢最老块，权威记录仍负责最终收敛。 */
const HELD_MAX_ENTRIES = 4096
const HELD_MAX_BYTES = 1_000_000

/**
 * per-session 的 ack 驱动合并簿记（conflation-ack 枝 K1）。
 *
 * 传输簿记非事实源：扣留批可整批丢弃（提示可丢，收敛由 block_end / message_end 记录保证）；
 * `ackedWatermark` 只是消费方上一次的回报值，丢失的最坏后果是「多扣留一批」。
 */
interface ConflationState {
  /** 消费方已回水位（client.ack 的 watermark；0 = 未回过）。 */
  ackedWatermark: number
  /**
   * 是否收到过任何 ack。
   *
   * [为什么需要这个引导位] ack 是回路延迟信号：与记录**同拍**产生的批，必然在 ack 回路到达
   * 之前做出扣留判定——若判据只看 `ackedWatermark < seqAt`，健康消费方（只是还没轮到回报）
   * 的批也会被扣留，而下一拍又会被同样的理由扣留，整回合的 delta 全被合并成一两条（P1 真机
   * 实测：1662 条 delta 合 2 条，「每百条 delta 的 ref 赋值次数」从 1.4 劣化到 50）。
   * 引导位把「从未证明过自己在跟的消费方」与「已证明在跟、只是这一拍没来得及回报」分开：
   * 前者一律扣留（无证据即按滞后处理，代价 = 首条 ack 前的一拍延迟），后者按精确判据。
   */
  everAcked: boolean
}

/** 合并器宿主能力（bus 提供：广播段 + 在飞观测 + 纪元 / 订阅者 / seq 查询）。 */
export interface DeltaBatchHost { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /** 走既有出站批与广播段（序列化一次 + 逐订阅者 send）。 */
  broadcast(sessionId: string, frame: ServerMessage): void
  /** 按连接挑帧的广播（存在 body 订阅时才用；bus 侧对每种帧只序列化一次）。 */
  broadcastSelective(sessionId: string, pick: (client: object) => ServerMessage): void
  /** 在飞块观测（chatLogSink.recordize 的 transient 分支；喂未过滤的整批）。 */
  observe(sessionId: string, frame: ServerMessage): void
  /** 该 session 当前的 chat-log 纪元（未种子化 = 0）。 */
  epochOf(sessionId: string): number
  /** 该 session 的订阅连接集合（body 订阅的反查源）。 */
  subscribersOf(sessionId: string): Iterable<object>
  /**
   * 该 session 当前的 record seq 计数器（publish 对非 transient 帧分配的最高 seq）。
   *
   * ack 事实锚：待发批在**首条 delta offer 时**读它一次（见 PendingBatch.seqAt）——「该 delta
   * 产生时已存在的全部记录」的位置，即消费方本该已经应用到的位置。
   */
  seqOf(sessionId: string): number
}

export class DeltaBatchCoalescer {
  private readonly pending = new Map<string, PendingBatch>()
  /**
   * body 订阅表：连接 → session → 已订阅的 contentIndex 集合。
   *
   * 为什么记在 bus 而不在 SessionLog：订阅是**按连接**的（多窗口 / 多壳各自点开各自的思考
   * 卡），日志是 per-session 的共享事实源——把连接态塞进日志会让第二个窗口的订阅影响第一个
   * 窗口的收包。清理挂 bus 的退订 / 断连 / 清场路径（与 subscribers 同生命周期）。
   */
  private readonly bodySubs = new WeakMap<object, Map<string, Map<string, Set<number>>>>()
  /** 每个 session 的出站批簿记；ack 水位按连接隔离。 */
  private readonly conflation = new Map<string, { lastBatchSeqAt: number; held: HeldBatch | undefined }>()
  private readonly clientAcks = new WeakMap<object, Map<string, ConflationState>>()
  /** 无连接调用方的兼容形态；生产 client.ack 恒传 ws。 */
  private readonly sessionAcks = new Map<string, ConflationState>()
  /** 已发布的权威体 seq；消费方 ack 追平后才回收对应扣留提示。 */
  private readonly authoritative = new Map<string, Map<string, { seq: number; key: string; slot?: string }>>()

  constructor(private readonly host: DeltaBatchHost) {}

  /**
   * 订阅建立时登记连接的回水位基线。session.subscribe 的 reply 已携带该边界前的记录，
   * 因而连接从边界之后开始参与背压判定；不能把「尚未收到第一条 client.ack」当作滞后事实。
   */
  registerSubscriber(sessionId: string, client: object, watermark: number): void {
    const ack = this.ackState(sessionId, client)
    ack.everAcked = true
    if (watermark > ack.ackedWatermark) ack.ackedWatermark = watermark
    this.pruneStaleHeld(sessionId)
    this.reclaimAcknowledged(sessionId)
    this.releaseIfAcknowledged(sessionId)
  }

  /** 订阅成员变化后重算扣留批；慢连接退订后，剩余连接已追平即放行。 */
  subscribersChanged(sessionId: string): void {
    this.pruneStaleHeld(sessionId)
    this.reclaimAcknowledged(sessionId)
    this.releaseIfAcknowledged(sessionId)
  }

  /** 登记一条 body 订阅（`body.subscribe` RPC）：该连接的后续批帧携带该块 delta。 */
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

  /** 该 session 是否有任何连接订阅了思考正文（决定批帧是否需按连接分化）。 */
  private anyBodySubscription(sessionId: string): boolean {
    for (const client of this.host.subscribersOf(sessionId)) {
      for (const key of this.bodySubs.get(client)?.get(sessionId)?.keys() ?? []) {
        if ((this.bodySubs.get(client)?.get(sessionId)?.get(key)?.size ?? 0) > 0) return true
      }
    }
    return false
  }

  /** 取（或建）该 session 的待发批并确保拍尾 flush 已调度。 */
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
      queueMicrotask(() => {
        this.flush(sessionId)
      })
    }
    return batch
  }

  /** 累计一条 delta（bus 的 publish 在 batch / both 模式下把逐条帧折算进来）。 */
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


  /**
   * 冲刷该 session 的待发批（拍尾 / 其他帧发布前的顺序保证，两条路径共用）。
   *
   * 产物：单条 `message.delta_batch` 帧，或（消费方滞后时）折入扣留批。有连接订阅思考正文时
   * 按连接分化 payload（未订阅者的 thinking delta 换成进度 chip）——序列化至多两次，且只在
   * 存在订阅时发生。
   */
  flush(sessionId: string): void {
    const batch = this.pending.get(sessionId)
    if (batch === undefined) return
    this.pending.delete(sessionId)
    const materialized = materializeBatch(batch)
    if (materialized.deltas.length === 0 && materialized.progress.length === 0) return
    const full = buildBatchFrame(sessionId, batch.epoch, materialized.deltas, materialized.progress)
    // 在飞观测喂未过滤整批（runtime 恒持全文，与订阅无关、与是否扣留无关）
    this.host.observe(sessionId, full)
    this.pruneStaleHeld(sessionId)
    // ack 事实锚 = 本拍首条 delta 入队时的记录位置（拍尾读会把拍内后发的记录算进来，见 PendingBatch.seqAt）
    const seqAt = batch.seqAt
    // 「上一条批的 record 位置」先取后写：判据必须锚在上一条批上——ack 是回路延迟信号，
    // 用本条批的位置做判据会把「只是还没轮到回报」的健康消费方误判成滞后。
    const prevBatchSeqAt = this.conflation.get(sessionId)?.lastBatchSeqAt ?? 0
    this.noteBatchSeq(sessionId, seqAt)
    if (this.consumerLagging(sessionId, prevBatchSeqAt)) {
      this.hold(sessionId, seqAt, batch.epoch, materialized.deltas, materialized.progress)
      return
    }
    this.emit(sessionId, batch.epoch, materialized.deltas, materialized.progress)
  }

  /** 记下本批的 record seq 位置（下一条批的「上一条批是否已被 ack」判据的锚）。 */
  private noteBatchSeq(sessionId: string, seqAt: number): void {
    let state = this.conflation.get(sessionId)
    if (state === undefined) {
      state = { lastBatchSeqAt: 0, held: undefined }
      this.conflation.set(sessionId, state)
    }
    state.lastBatchSeqAt = seqAt
  }

  /**
   * [chat-log conflation-ack] 消费方是否滞后（ack 事实判据，零时间量）。
   *
   * 三条事实按序判定：
   * ① 无连接在听 → 不扣留（无人回报水位，扣留只会无限堆积；直接出站，广播自然空转）；
   * ② 从未收到过 ack → 扣留（无证据表明消费方在跟，按滞后处理；首条 ack 到达即放行）；
   * ③ `prevBatchSeqAt > ackedWatermark` → 扣留（上一条批尚未被 ack = 同
   *    `(sessionId, key, blockKind, contentIndex)` 的上一条批还没被确认，后续批 concat 进去）。
   *
   * 判据只读消费方回报的事实，不读任何时钟：触发事件只有「新批产生」与「ack 到达」。
   */
  private consumerLagging(sessionId: string, prevBatchSeqAt: number): boolean {
    const clients = [...this.host.subscribersOf(sessionId)]
    if (clients.length === 0) return false
    const legacy = this.sessionAcks.get(sessionId)
    if (legacy !== undefined) return !legacy.everAcked || prevBatchSeqAt > legacy.ackedWatermark
    return clients.some((client) => {
      const ack = this.ackState(sessionId, client)
      return !ack.everAcked || prevBatchSeqAt > ack.ackedWatermark
    })
  }

  private ackState(sessionId: string, client?: object): ConflationState {
    const scoped = client === undefined ? this.sessionAcks : this.clientAcks.get(client)
    let state = scoped?.get(sessionId)
    if (state === undefined) {
      state = { ackedWatermark: 0, everAcked: false }
      if (client === undefined) this.sessionAcks.set(sessionId, state)
      else {
        let perClient = this.clientAcks.get(client)
        if (perClient === undefined) { perClient = new Map(); this.clientAcks.set(client, perClient) }
        perClient.set(sessionId, state)
      }
    }
    return state
  }

  private allAcknowledged(sessionId: string, watermark: number): boolean {
    const clients = [...this.host.subscribersOf(sessionId)]
    if (clients.length === 0) return true
    const legacy = this.sessionAcks.get(sessionId)
    if (legacy !== undefined) return legacy.ackedWatermark >= watermark
    return clients.every((client) => {
      const ack = this.ackState(sessionId, client)
      return ack.everAcked && ack.ackedWatermark >= watermark
    })
  }

  /**
   * [chat-log conflation-ack] 折入扣留批：同块多条 delta 按发布序逐条入列（各带自己的 from，
   * 消费方按块内绝对偏移门控落地），进度同键覆盖。放行时与同拍批走同一物化，帧内条目逐条
   * 保留——合并的粒度是帧（见 HeldBatch 的「合并粒度」注）。
   *
   * `seqAt` 取折入各批里的最新值——放行条件是「折进来的每一批都已被 ack」。
   */
  private hold(sessionId: string, seqAt: number, epoch: number, deltas: readonly Delta[], progress: readonly Progress[]): void {
    let state = this.conflation.get(sessionId)
    if (state === undefined) {
      state = { lastBatchSeqAt: seqAt, held: undefined }
      this.conflation.set(sessionId, state)
    }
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
    for (const p of progress) {
      held.progress.set(`${p.key}:${p.contentIndex}`, { ...p })
    }
    held.epoch = epoch
    held.seqAt = Math.max(held.seqAt, seqAt)
    this.refreshHeldSize(held)
    this.trimHeld(sessionId, held)
    state.held = held.entryCount > 0 ? held : undefined
  }

  /** 登记已发布的权威体；仅当消费方 ack 追平其 seq 才回收对应提示。 */
  reclaimAuthoritative(sessionId: string, frame: ServerMessage): void {
    const seq = frame.seq
    if (typeof seq !== 'number') return
    const payload = frame.payload as Record<string, unknown> | undefined
    const key = payload?.['key']
    if (typeof key !== 'string') return
    let records = this.authoritative.get(sessionId)
    if (records === undefined) {
      records = new Map()
      this.authoritative.set(sessionId, records)
    }
    if (frame.type === 'message.message_end') {
      records.set(key, { seq, key })
    } else if (frame.type === 'message.block_end') {
      const slot = typeof payload?.['contentIndex'] === 'number' ? payload['contentIndex'] : 0
      const type = payload?.['type'] === 'thinking' ? 'thinking' : 'text'
      records.set(`${key}:${type}:${slot}`, { seq, key, slot: `${type}:${slot}` })
    } else {
      return
    }
    this.reclaimAcknowledged(sessionId)
  }

  private reclaimAcknowledged(sessionId: string): void {
    const state = this.conflation.get(sessionId)
    const held = state?.held
    const records = this.authoritative.get(sessionId)
    if (held === undefined || state === undefined || records === undefined) return
    for (const [id, record] of records) {
      if (!this.allAcknowledged(sessionId, record.seq)) continue
      if (record.slot === undefined) {
        held.blocks.delete(record.key)
      } else {
        const perKey = held.blocks.get(record.key)
        perKey?.delete(record.slot)
        if (perKey?.size === 0) held.blocks.delete(record.key)
      }
      records.delete(id)
    }
    this.refreshHeldSize(held)
    if (held.entryCount === 0) state.held = undefined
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

  private trimHeld(sessionId: string, held: HeldBatch): void {
    if (held.entryCount <= HELD_MAX_ENTRIES && held.bytes <= HELD_MAX_BYTES) return
    console.warn('[delta-batch] held hints exceeded budget — dropping oldest blocks', {
      sessionId,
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

  /**
   * [chat-log conflation-ack] 消费方回水位（`client.ack`，api.md「命令」节）：更新已 ack 水位
   * 并在追平扣留起点时放行——ack 及时（无积压）时逐批发送的形态即由这里恢复。
   */
  acknowledge(sessionId: string, watermark: number, client?: object): void {
    const ack = this.ackState(sessionId, client)
    ack.everAcked = true
    if (watermark > ack.ackedWatermark) ack.ackedWatermark = watermark
    this.pruneStaleHeld(sessionId)
    this.reclaimAcknowledged(sessionId)
    this.releaseIfAcknowledged(sessionId)
  }

  private releaseIfAcknowledged(sessionId: string): void {
    const state = this.conflation.get(sessionId)
    const held = state?.held
    if (held === undefined || state === undefined) return
    if (!this.allAcknowledged(sessionId, held.seqAt)) return
    state.held = undefined
    this.emitHeld(sessionId, held)
  }

  /**
   * 放行扣留批（走与同拍批完全相同的物化 + 出站分化路径，禁第二套发射逻辑）。
   *
   * [为什么没有「权威体超前就丢弃」的短路] 曾按「block_end 已在出站路上，同块扣留 delta 恒被
   * 消费方丢弃」加过该短路，P1 真机红：faux 不限速时整回合的 delta 与 block_end 同拍产生，
   * 短路在 ack 回路到达前就把批丢光——而 ack 到达时块还没被消费方应用（`ackedWatermark < 
   * block_end 的 seq`），delta 本该原样放行。结论：**放行只由 ack 驱动**，任何「提前丢」的判据
   * 都与放行判据不同步，会把健康消费方的一拍合并变成丢帧。迟到的 delta 由消费方的块闭合门
   * （`block.len === from` + closed）丢弃，不丢字也不重复。
   */
  private emitHeld(sessionId: string, held: HeldBatch): void {
    const materialized = materializeBatch(held)
    if (materialized.deltas.length === 0 && materialized.progress.length === 0) return
    this.emit(sessionId, held.epoch, materialized.deltas, materialized.progress)
  }

  /**
   * 纪元翻转后旧纪元的扣留批作废（投影被整体替换，旧纪元提示不再有意义）。
   * 纪元是 flush / ack 时读的当前值——不靠任何通知通道，翻转后的下一次事件自然收敛。
   */
  private pruneStaleHeld(sessionId: string): void {
    const state = this.conflation.get(sessionId)
    if (state?.held === undefined) return
    if (state.held.epoch === this.host.epochOf(sessionId)) return
    state.held = undefined
  }

  /**
   * 出站（单点：同拍批与放行的扣留批共用）。
   *
   * 有连接订阅思考正文时按连接分化 payload（未订阅者的 thinking delta 换成进度 chip）——
   * 序列化至多两次，且只在存在订阅时发生。
   */
  private emit(sessionId: string, epoch: number, deltas: readonly Delta[], progress: readonly Progress[]): void {
    if (!this.anyBodySubscription(sessionId)) {
      this.host.broadcast(sessionId, buildBatchFrame(sessionId, epoch, deltas, progress))
      return
    }
    this.host.broadcastSelective(sessionId, (client) => buildBatchFrame(sessionId, epoch, deltas.filter((d) =>
      d.type === 'text' || (this.bodySubs.get(client)?.get(sessionId)?.get(d.key)?.has(d.contentIndex) ?? false),
    ), progress))
  }

  /**
   * 顺序保证：任何非 delta 帧发布前调用——待发批先走（或折入扣留批），保证 delta 的出站决策
   * 不晚于其后同拍发布的 record / hint。幂等（无待发批即 no-op）。
   */
  flushBefore(sessionId: string): void {
    if (this.pending.has(sessionId)) this.flush(sessionId)
  }

  /** session 清场（销毁 / 纪元翻转）：丢弃待发批与扣留簿记（提示可丢，事实记录不受影响）。 */
  dispose(sessionId: string): void {
    this.pending.delete(sessionId)
    this.conflation.delete(sessionId)
    this.authoritative.delete(sessionId)
  }
}

/**
 * 批累加器 → wire 形态（单点：空 text 条目跳过 + thinking 块的进度 chip 派生）。
 *
 * 同拍待发批与放行的扣留批共用——两条路径的帧形态必须逐字一致（合并前后对照的前提）。
 */
function materializeBatch(batch: BatchAccumulator): { deltas: Delta[]; progress: Progress[] } {
  const deltas: Delta[] = []
  const progress: Progress[] = [...batch.progress.values()].map((p) => ({ ...p }))
  for (const [key, perKey] of batch.blocks) {
    for (const [slotId, slot] of perKey) {
      // slotId = `<blockKind>:<contentIndex>`（offer / hold 的构造规则）
      const contentIndex = Number(slotId.slice(slotId.indexOf(':') + 1))
      // 逐条发射（一拍内不合块）：帧数 = 分区 ref 赋值次数的驱动因子，delta 条数 = 分母。
      for (const entry of slot.entries) {
        if (entry.text === '') continue
        deltas.push({ key, contentIndex, type: slot.type, from: entry.from, text: entry.text })
      }
      // 思考块的进度 chip（streaming-perf-design §3.1）：与正文同批捎带，不额外起帧。
      // 只对 thinking 块产——text 块的 progress 会被消费方误建成 thinking 块。
      if (slot.type === 'thinking') {
        const text = slot.entries.map((e) => e.text).join('')
        if (text !== '') {
          progress.push({ key, contentIndex, bytes: Buffer.byteLength(text, 'utf8'), chars: text.length })
        }
      }
    }
  }
  return { deltas, progress }
}

/** 批帧构造（单点：字段缺省规则只此一处）。 */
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

/**
 * 逐条 delta 帧 → 待发批条目（bus.publish 的 batch / both 分支调用）。
 *
 * `from`（块内绝对偏移）由 runtime 的块簿记（BlockTextTracker.accumulate）写进 payload，本函数
 * 只做窄化。legacy 帧因此也带上偏移锚（F-2026-11-30-1 的根治点）；`both` 双发期与批帧携带
 * 同一串 (from, text)，消费方按 `block.len === from` 门控，同一条 delta 恒只落地一次。
 *
 * `key` 取 payload.key（解释器写的 live key），缺省回退 messageId（旧字段名）——两者同一空间
 * （interpreter currentMessageId / assistantTurnStart）。
 */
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
