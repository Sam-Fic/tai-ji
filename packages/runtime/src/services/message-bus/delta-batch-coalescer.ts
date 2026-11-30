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

/** 单个 session 的待发批（同拍内累积分块链表）。 */
interface PendingBatch { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  /**
   * 分块累加器：`<key>` → `<blockKind>:<contentIndex>` → 该块在本拍内的 delta 序列。
   *
   * 两个设计决定：
   * ① 内层键带 blockKind：delta 的身份三元组是 (key, blockKind, contentIndex)（api.md），两族
   *    各成一个槽——thinking 与 text 即使 contentIndex 相同也不可混。
   * ② **一拍内不合并同块的多条 delta**（保留逐条条目、各带自己的 from）：帧级合批是 perf-batch
   *    的事，「同块 ≥2 条未发即 concat 成一条」是 conflation-ack 枝（K1）按 ack 滞后做的进一步
   *    优化。提前合并会让「每百条 delta 的 ref 赋值次数」这个指标失去分母（P1 判读需要），
   *    也绕过 K1 的 ack 驱动判据。
   */
  blocks: Map<string, Map<string, { type: 'text' | 'thinking'; entries: Array<{ from: number; text: string }> }>>
  /** 进度提示（thinking 块的 bytes / chars；同 (key, contentIndex) 后者覆盖前者）。 */
  progress: Map<string, { key: string; contentIndex: number; bytes: number; chars: number }>
  /** 纪元（首条 delta 到达时的 log.epoch；一个批恒属同一纪元）。 */
  epoch: number
  /** 已调度一次性 flush（同一拍重复 offer 不重复调度）。 */
  scheduled: boolean
}

/** 合并器宿主能力（bus 提供：广播段 + 在飞观测 + 纪元 / 订阅者查询）。 */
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
  private readonly bodySubs = new WeakMap<object, Map<string, Set<number>>>()

  constructor(private readonly host: DeltaBatchHost) {}

  /** 登记一条 body 订阅（`body.subscribe` RPC）：该连接的后续批帧携带该块 delta。 */
  subscribeBody(sessionId: string, client: object, contentIndex: number): void {
    let perSession = this.bodySubs.get(client)
    if (perSession === undefined) {
      perSession = new Map()
      this.bodySubs.set(client, perSession)
    }
    let indexes = perSession.get(sessionId)
    if (indexes === undefined) {
      indexes = new Set()
      perSession.set(sessionId, indexes)
    }
    indexes.add(contentIndex)
  }

  /** 注销一条 body 订阅（思考卡收起；幂等）。 */
  unsubscribeBody(sessionId: string, client: object, contentIndex: number): void {
    const perSession = this.bodySubs.get(client)
    const indexes = perSession?.get(sessionId)
    if (indexes === undefined) return
    indexes.delete(contentIndex)
    if (indexes.size === 0) perSession!.delete(sessionId)
  }

  /** 该连接是否订阅了该 session 的任一思考正文。 */
  private hasBodySubscription(client: object, sessionId: string): boolean {
    return (this.bodySubs.get(client)?.get(sessionId)?.size ?? 0) > 0
  }

  /** 该 session 是否有任何连接订阅了思考正文（决定批帧是否需按连接分化）。 */
  private anyBodySubscription(sessionId: string): boolean {
    for (const client of this.host.subscribersOf(sessionId)) {
      if (this.hasBodySubscription(client, sessionId)) return true
    }
    return false
  }

  /** 取（或建）该 session 的待发批并确保拍尾 flush 已调度。 */
  private ensureBatch(sessionId: string): PendingBatch {
    let batch = this.pending.get(sessionId)
    if (batch === undefined) {
      batch = { blocks: new Map(), progress: new Map(), epoch: this.host.epochOf(sessionId), scheduled: false }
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

  /** 累计一条进度提示（思考链进度 chip；不进正文）。 */
  offerProgress(sessionId: string, progress: Progress): void {
    const batch = this.ensureBatch(sessionId)
    batch.progress.set(`${progress.key}:${progress.contentIndex}`, {
      key: progress.key,
      contentIndex: progress.contentIndex,
      bytes: progress.bytes,
      chars: progress.chars,
    })
  }

  /**
   * 冲刷该 session 的待发批（拍尾 / 其他帧发布前的顺序保证，两条路径共用）。
   *
   * 产物：单条 `message.delta_batch` 帧。有连接订阅思考正文时按连接分化 payload（未订阅者
   * 的 thinking delta 换成进度 chip）——序列化至多两次，且只在存在订阅时发生。
   */
  flush(sessionId: string): void {
    const batch = this.pending.get(sessionId)
    if (batch === undefined) return
    this.pending.delete(sessionId)
    const deltas: Delta[] = []
    const progress: Progress[] = [...batch.progress.values()].map((p) => ({ ...p }))
    for (const [key, perKey] of batch.blocks) {
      for (const [slotId, slot] of perKey) {
        // slotId = `<blockKind>:<contentIndex>`（offer 的构造规则）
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
    if (deltas.length === 0 && progress.length === 0) return
    const full = buildBatchFrame(sessionId, batch.epoch, deltas, progress)
    // 在飞观测喂未过滤整批（runtime 恒持全文，与订阅无关）
    this.host.observe(sessionId, full)
    if (!this.anyBodySubscription(sessionId)) {
      this.host.broadcast(sessionId, full)
      return
    }
    // 未订阅的连接：thinking 正文换成进度 chip（progress 段照发）——「点开才推正文」的
    // 出站侧形态。订阅者拿全量。
    const reduced = buildBatchFrame(
      sessionId,
      batch.epoch,
      deltas.filter((d) => d.type === 'text'),
      progress,
    )
    this.host.broadcastSelective(sessionId, (client) =>
      this.hasBodySubscription(client, sessionId) ? full : reduced,
    )
  }

  /**
   * 顺序保证：任何非 delta 帧发布前调用——待发批先走，保证 delta 不晚于其后同拍发布的
   * record / hint 跨过消费方。幂等（无待发批即 no-op）。
   */
  flushBefore(sessionId: string): void {
    if (this.pending.has(sessionId)) this.flush(sessionId)
  }

  /** session 清场（销毁 / 纪元翻转）：丢弃待发批（提示可丢，事实记录不受影响）。 */
  dispose(sessionId: string): void {
    this.pending.delete(sessionId)
  }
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
