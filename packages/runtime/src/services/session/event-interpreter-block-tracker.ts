/**
 * 内容块 delta 累积与闭合查找（chat-log T-b1；从 event-interpreter.ts 抽取——解释器保持
 * 「帧编排」职责，块级全量体簿记是本自包含协作者）。
 *
 * 存在理由：`message.block_end` 记录帧的权威全量体（api.md「协议帧」表）在 runtime 侧没有
 * 现成来源——pi 只发 delta 与 `text_end` / `thinking_end` 边界，正文累积在消费方。本类在
 * runtime 侧按回合累积，闭合时点取出全量体交解释器合成记录帧。
 *
 * 形态约束（与 writeContents 同款）：turn-start 换新 Map（非原地 clear）——上一回合排在
 * diff 链上的闭包仍持旧引用；本类只持本回合数据，`reset` 由解释器在 turn-start 调用。
 * 零 IO、零定时器、纯内存（ADR-0190）。
 */
export class BlockTextTracker {
  /** `<messageId>:<contentIndex>` → 累积文本。 */
  private blocks = new Map<string, string>()
  /** 同 key → 累积 UTF-8 字节数（与 blocks 同生命周期；增量累加，避免每条 delta 对全文重算 byteLength）。 */
  private blockBytes = new Map<string, number>()
  /** 本回合思考块的开启顺序（contentIndex FIFO）：pi `thinking_end` 不带 contentIndex。 */
  private openThinking: number[] = []
  /** 当前归属的 assistant live key（message_start 时点；undefined = 无归属消息）。 */
  private messageId: string | undefined

  /** 回合换代（解释器 turn-start 调用；换新 Map 而非原地清空）。 */
  reset(messageId: string | undefined): void {
    this.blocks = new Map()
    this.blockBytes = new Map()
    this.openThinking = []
    this.messageId = messageId
  }

  /** 当前归属消息的 live key（无 = 块累积丢弃）。 */
  get owner(): string | undefined {
    return this.messageId
  }

  /**
   * delta 累积（高频路径：text_delta / thinking_delta 每帧一次 Map 查改）。
   *
   * [chat-log perf-batch] 返回值 = 该 delta 在块内的**绝对偏移锚** `{ key, from, bytes }`：调用方
   * （解释器快速路径）把它写进帧 payload，legacy 逐条帧因此也带上偏移锚——F-2026-11-30-1
   * 「legacy delta 无偏移锚 → 陈旧 delta 瞬态错落到末位 assistant」的根治点。`both` 双发期
   * 与批帧携带同一串 (from, text)，消费方按 `block.len === from` 门控，同一条 delta 恒只
   * 落地一次（无需额外去重状态）。`bytes` = 该 delta 落座后块的累计 UTF-8 字节数（进度 chip
   * 的累计口径来源，thinking-liveness：progress 条目的 chars / bytes 均为块内累计值而非本批增量）。
   *
   * @returns undefined = 无归属消息（message_start 未到）——调用方按缺省形态发帧，不写锚点。
   */
  accumulate(blockType: 'text' | 'thinking', contentIndex: number | undefined, delta: string): { key: string; from: number; bytes: number } | undefined {
    const messageId = this.messageId
    if (messageId === undefined) return undefined
    const slot = contentIndex ?? 0
    const key = `${messageId}:${slot}`
    const prev = this.blocks.get(key)
    const deltaBytes = Buffer.byteLength(delta, 'utf8')
    if (prev === undefined) {
      this.blocks.set(key, delta)
      this.blockBytes.set(key, deltaBytes)
      if (blockType === 'thinking') this.openThinking.push(slot)
      return { key: messageId, from: 0, bytes: deltaBytes }
    }
    this.blocks.set(key, prev + delta)
    const bytes = (this.blockBytes.get(key) ?? 0) + deltaBytes
    this.blockBytes.set(key, bytes)
    return { key: messageId, from: prev.length, bytes }
  }

  /**
   * 块闭合全量体查找（闭合即消费：取出后从累积表移除，防同一块二次闭合产出重复记录帧）。
   * `contentIndex === undefined` 仅 thinking 合法（pi thinking_end 无锚点）——按 FIFO 取
   * 本回合最早未闭合的思考块。
   *
   * @returns null = 无累积文本（该块从未有 delta，或已闭合）——调用方丢弃该记录帧。
   */
  close(blockType: 'text' | 'thinking', contentIndex: number | undefined): { contentIndex: number; text: string } | null {
    const messageId = this.messageId
    if (messageId === undefined) return null
    let slot = contentIndex
    if (slot === undefined) {
      if (blockType !== 'thinking') return null
      slot = this.openThinking.shift()
      if (slot === undefined) return null
    }
    const key = `${messageId}:${slot}`
    const text = this.blocks.get(key)
    if (text === undefined) return null
    this.blocks.delete(key)
    this.blockBytes.delete(key)
    if (blockType === 'thinking') {
      const idx = this.openThinking.indexOf(slot)
      if (idx !== -1) this.openThinking.splice(idx, 1)
    }
    return { contentIndex: slot, text }
  }
}
