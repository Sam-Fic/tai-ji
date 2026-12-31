/**
 * Host Bridge 出站 FIFO：每连接一个有序写队列。
 *
 * 规则（设计 §9.1）：socket.write() === false 后等待 drain，已受理帧绝不重写；
 * result / event / cancel 使用同一有序写队列，控制帧不能绕过已有队列。
 * 无墙钟兜底（ADR-0190）——写失败由 socket close/error 事件结算。
 */
export type OutboundWriter = {
  write(chunk: string): boolean
  once(event: 'drain', listener: () => void): unknown
}

export class OutboundQueue {
  private queue: string[] = []
  private draining = false
  private closed = false

  constructor(
    private readonly writer: OutboundWriter,
    private readonly onWriteError: (err: unknown) => void = () => {},
  ) {}

  /** 入队一帧（调用方已补 '\n' 或由本方法补）。返回是否成功入队。 */
  enqueue(line: string): boolean {
    if (this.closed) return false
    this.queue.push(line.endsWith('\n') ? line : `${line}\n`)
    if (!this.draining) this.drain()
    return true
  }

  get pendingCount(): number {
    return this.queue.length
  }

  close(): void {
    this.closed = true
    this.queue = []
    this.draining = false
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const chunk = this.queue.shift() as string
      let ok: boolean
      try {
        ok = this.writer.write(chunk)
      } catch (err) {
        this.onWriteError(err)
        this.close()
        return
      }
      if (!ok) {
        this.draining = true
        this.writer.once('drain', () => {
          this.draining = false
          this.drain()
        })
        return
      }
    }
    this.draining = false
  }
}
