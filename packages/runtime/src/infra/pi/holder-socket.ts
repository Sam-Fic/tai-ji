import { createConnection, type Socket } from 'node:net'
import { PI_HOLDER_SOCKET_ENV } from '@taiji/shared'

export interface HolderInstanceInfo { // oe-exempt:20261201:framework:holder 协议/组合根契约，单实现是当前进程本体形态
  instanceId: number
  sessionId: string
  /** relabel 前的历史 sessionId（create 路径 tempId → 真实 id 的窗口内仍可命中）。 */
  aliases?: string[]
  pid: number
  checkpoint: number
  head: number
  paused: boolean
  attached: boolean
}

export type HolderFrame =
  | { type: 'hello-ok'; holderPid: number; state: string; instances: HolderInstanceInfo[] }
  | { type: 'spawned'; instanceId: number; sessionId: string; pid: number }
  // partial=true 表示本批末条是半行（背压/单批上限切片）：消费侧必须与下一批按字节
  // 重组，不得按行补 LF（否则一条 pi 记录会被拆成多条伪记录）。
  | { type: 'frames'; instanceId: number; from: number; to: number; lines: string[]; partial?: boolean }
  | { type: 'exit'; instanceId: number; code: number | null; signal: string | null; stderrTail: string }
  | { type: 'stderr'; instanceId: number; text: string; truncated: boolean }
  | { type: 'error'; code: string; message: string; instanceId?: number }
  | { type: 'paused' | 'resumed' | 'detached'; instanceId: number; bufferedBytes?: number }

type Pending = {
  predicate: (frame: HolderFrame) => boolean
  resolve: (frame: HolderFrame) => void
  reject: (error: Error) => void
}

export class HolderSocket {
  private socket: Socket | null = null
  private intentionallyClosed = false
  private pending: Pending[] = []
  onFrame: (frame: HolderFrame) => void = () => {}
  onFatal: (error: Error) => void = () => {}
  private buffered = ''
  private frames: HolderFrame[] = []

  constructor(
    readonly address: string,
    onFrame: (frame: HolderFrame) => void,
    onFatal: (error: Error) => void,
  ) {
    this.onFrame = onFrame
    this.onFatal = onFatal
  }

  static requiredAddress(): string {
    const address = process.env[PI_HOLDER_SOCKET_ENV]
    if (!address) throw new Error(`HOLDER_SOCKET_UNAVAILABLE: ${PI_HOLDER_SOCKET_ENV} is not set`)
    return address
  }

  async connect(runtimeId: string): Promise<Extract<HolderFrame, { type: 'hello-ok' }>> {
    const socket = createConnection(this.address)
    this.socket = socket
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => this.consume(chunk))
    socket.on('error', (error) => this.fail(error))
    socket.on('close', () => {
      if (this.socket === socket && !this.intentionallyClosed) this.fail(new Error('HOLDER_SOCKET_UNAVAILABLE: holder socket closed'))
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    this.send({ type: 'hello', runtimeId })
    return await this.next(frame => frame.type === 'hello-ok') as Extract<HolderFrame, { type: 'hello-ok' }>
  }

  send(frame: Record<string, unknown>): void {
    if (!this.socket || this.socket.destroyed) throw new Error('HOLDER_SOCKET_UNAVAILABLE: holder socket is not connected')
    try { this.socket.write(`${JSON.stringify(frame)}\n`) } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      this.fail(failure)
      throw failure
    }
  }

  next(predicate: (frame: HolderFrame) => boolean): Promise<HolderFrame> {
    const index = this.frames.findIndex(predicate)
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0]!)
    return new Promise((resolve, reject) => this.pending.push({ predicate, resolve, reject }))
  }

  close(): void {
    this.intentionallyClosed = true
    const socket = this.socket
    this.socket = null
    socket?.destroy()
  }

  private consume(chunk: string): void {
    this.buffered += chunk
    let newline = this.buffered.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffered.slice(0, newline)
      this.buffered = this.buffered.slice(newline + 1)
      let frame: HolderFrame
      try { frame = JSON.parse(line) as HolderFrame } catch {
        this.fail(new Error('HOLDER_SOCKET_UNAVAILABLE: malformed holder frame'))
        return
      }
      const index = this.pending.findIndex(waiter => waiter.predicate(frame))
      if (index >= 0) this.pending.splice(index, 1)[0]!.resolve(frame)
      // 实例级 error（带 instanceId：HOLDER_INSTANCE_NOT_FOUND 等，controller 对单个子进程实例的
      // 应答）无 waiter 时不是连接级故障——它属于一个已结束/已回收的子进程连接（会话删除后
      // pi 子进程的 socket 上异步到达），交给 onFrame 由 HolderChildProcess 按 instanceId 路由
      // （无人持有则记日志丢弃）。只有无 instanceId 的协议级 error（HOLDER_INVALID_FRAME /
      // HOLDER_UNKNOWN_FRAME）才升级为 fatal。此前一律 fatal：删除有 pi 子进程的会话会让
      // runtime 整体 shutdown('holder-socket-closed')，其它会话全部断流
      // （docs/todo/holder-orphan-error-frame-runtime-suicide.md，2026-12-14 两次实测）。
      else if (frame.type === 'error' && frame.instanceId === undefined) this.fail(new Error(`${frame.code}: ${frame.message}`))
      else {
        this.frames.push(frame)
        this.onFrame(frame)
      }
      newline = this.buffered.indexOf('\n')
    }
  }

  private fail(error: Error): void {
    for (const waiter of this.pending.splice(0)) waiter.reject(error)
    this.onFatal(error)
  }
}

let fatalHandler: ((error: Error) => void) | undefined

export function setHolderFatalHandler(handler: ((error: Error) => void) | undefined): void {
  fatalHandler = handler
}

export function holderFatal(error: Error): void {
  fatalHandler?.(error)
}

export async function listHolderInstances(runtimeId: string): Promise<HolderInstanceInfo[]> {
  const holder = new HolderSocket(HolderSocket.requiredAddress(), () => {}, holderFatal)
  try {
    const hello = await holder.connect(runtimeId)
    return hello.instances
  } finally {
    holder.close()
  }
}
