import { HOLDER_BATCH_MAX_BYTES } from './protocol.js'

const LF_BYTE = 0x0a

export interface BufferedBatch { // oe-exempt:20261201:framework:holder 协议数据契约，单实现是当前进程本体形态
  from: number
  to: number
  lines: string[]
}

/** 字节真相只保留一份；offset 为 pi stdout 的绝对字节偏移。 */
export class ByteRingBuffer {
  private chunks: Array<{ start: number; bytes: Buffer }> = []
  private delivered = 0
  private inFlight: BufferedBatch | undefined
  /** 背压暂停态：只有 pause 后行才可能永远缺 LF，允许按批上限切片。 */
  paused = false

  constructor(
    public head = 0,
    public checkpoint = 0,
    public acked = 0,
  ) {}

  get size(): number { return this.head - this.checkpoint }

  append(bytes: Buffer): void {
    if (bytes.length === 0) return
    this.chunks.push({ start: this.head, bytes })
    this.head += bytes.length
  }

  /** checkpoint 之前的数据不再有消费者可请求，立即回收。 */
  discardThrough(offset: number): void {
    if (!Number.isInteger(offset) || offset < this.checkpoint || offset > this.acked) {
      throw new Error(`invalid checkpoint ${offset}`)
    }
    this.checkpoint = offset
    while (this.chunks.length > 0) {
      const first = this.chunks[0]!
      const end = first.start + first.bytes.length
      if (end > offset) break
      this.chunks.shift()
    }
    if (this.chunks.length > 0) {
      const first = this.chunks[0]!
      const trim = offset - first.start
      if (trim > 0) {
        this.chunks[0] = { start: offset, bytes: first.bytes.subarray(trim) }
      }
    }
  }

  resumeFromCheckpoint(): void {
    if (this.inFlight) throw new Error('cannot replay while a batch is in flight')
    this.delivered = this.checkpoint
  }

  private readSlice(from: number, length: number): Buffer {
    const parts: Buffer[] = []
    let remaining = length
    let cursor = from
    while (remaining > 0) {
      const chunk = this.chunks.find(c => cursor >= c.start && cursor < c.start + c.bytes.length)
      if (!chunk) throw new Error(`buffer gap at ${cursor}`)
      const offset = cursor - chunk.start
      const take = Math.min(remaining, chunk.bytes.length - offset)
      parts.push(chunk.bytes.subarray(offset, offset + take))
      cursor += take
      remaining -= take
    }
    return Buffer.concat(parts)
  }

  /** 整行优先：一条 pi RPC JSON 行可能远超 1MiB（系统提示词可过 M），切断会让 runtime
   * 解析半截 JSON。只有背压暂停时才允许切未完成行——此时 stdout 已停读，行不可能再补全，
   * 不切就永远等不到；正常流（未 pause）继续等 LF。 */
  nextBatch(): BufferedBatch | undefined {
    if (this.inFlight || this.delivered >= this.head) return undefined
    const available = this.readSlice(this.delivered, this.head - this.delivered)
    const newline = available.indexOf(LF_BYTE)
    if (newline < 0 && !this.paused) return undefined
    const end = newline >= 0 ? newline + 1 : Math.min(available.length, HOLDER_BATCH_MAX_BYTES)
    const raw = available.subarray(0, end)
    this.inFlight = { from: this.delivered, to: this.delivered + raw.length, lines: raw.toString('utf8').split('\n') }
    this.delivered = this.inFlight.to
    return this.inFlight
  }

  acknowledge(offset: number): BufferedBatch {
    if (!this.inFlight || offset !== this.inFlight.to) throw new Error(`unexpected ack ${offset}`)
    this.acked = Math.max(this.acked, offset)
    const completed = this.inFlight
    this.inFlight = undefined
    return completed
  }

  /** 重连后允许丢弃未确认的发送尝试，消费方会从 checkpoint 完整重放。 */
  resetDelivery(): void { this.inFlight = undefined; this.delivered = this.checkpoint }
}

/** 尾部环形保留 UTF-8 原字节，截断只发生在字节边界。 */
export class ByteTailBuffer {
  private chunks: Buffer[] = []
  private size = 0
  truncated = false
  constructor(private readonly maxBytes: number) {}

  append(bytes: Buffer): void {
    this.chunks.push(bytes)
    this.size += bytes.length
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      this.truncated = true
      const first = this.chunks[0]!
      const excess = this.size - this.maxBytes
      if (first.length <= excess) {
        this.chunks.shift()
        this.size -= first.length
      } else {
        this.chunks[0] = first.subarray(excess)
        this.size -= excess
      }
    }
  }

  toString(): string { return Buffer.concat(this.chunks).toString('utf8') }
}
