import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { PI_HOLDER_SOCKET_ENV } from '@taiji/shared'
import { HolderSocket, holderFatal, type HolderInstanceInfo } from './holder-socket.js'

export interface HolderSpawnRequest { // oe-exempt:20261201:framework:holder 协议/组合根契约，单实现是当前进程本体形态
  sessionId: string
  cmd: string
  args: string[]
  cwd: string
  env: Record<string, string>
  sessionLogPath: string
}

export type { HolderInstanceInfo } from './holder-socket.js'
export { listHolderInstances } from './holder-socket.js'

/** ChildProcess 兼容端口：holder 拥有真实 pi，runtime 只持 socket 与本地流。 */
export class HolderChildProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  pid: number
  exitCode: number | null = null
  signalCode: string | null = null
  killed = false
  private pendingLine = ''
  private fatalNotified = false

  constructor(
    private readonly holder: HolderSocket,
    readonly instanceId: number,
    pid: number,
    private readonly onStdin: (data: string) => void,
    private readonly onEnd: () => void,
  ) {
    super()
    this.pid = pid
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        try { this.onStdin(chunk.toString()); callback() } catch (error) { callback(error as Error) }
      },
      final: callback => {
        try { this.onEnd(); callback() } catch (error) { callback(error as Error) }
      },
    })
    holder.onFrame = frame => {
      if ('instanceId' in frame && frame.instanceId !== instanceId) return
      switch (frame.type) {
        case 'frames': {
          // checkpoint 必须落在本批最后一个完整 LF 边界（E1 契约「checkpoint 是 pi 事件
          // 边界」）：partial 批的 frame.to 是背压/单批上限的行中切片点，直接回它会让
          // discardThrough 回收半行字节，ferry 接管重放从半行开始 JSON.parse 失败丢弃。
          const boundary = this.writeStdout(frame.lines, frame.to)
          holder.send({ type: 'ack', instanceId, offset: frame.to })
          if (boundary !== undefined) holder.send({ type: 'checkpoint', instanceId, offset: boundary })
          break
        }
        case 'stderr': this.writeStderr(frame.text); break
        case 'exit':
          this.exitCode = frame.code
          this.signalCode = frame.signal
          this.endStreams(frame.stderrTail)
          this.emit('exit', frame.code, frame.signal)
          holder.close()
          break
        case 'paused': this.emit('holder-paused', frame); break
        case 'resumed': this.emit('holder-resumed', frame); break
        case 'error':
          // 实例级 error 帧无 waiter 时经 onFrame 到此（resume 的 waiter 已随会话删除取消）：
          // 记日志不升级——不是本连接的故障，不能让 runtime 整体关机
          console.warn(`[holder] orphan instance error frame instanceId=${frame.instanceId ?? instanceId} code=${frame.code}: ${frame.message}`)
          break
      }
    }
    holder.onFatal = error => this.fatal(error)
  }

  /**
   * 重组切片批（S3「不丢字节」的结构契约），并返回本批最后一个完整 LF 边界的绝对字节
   * 偏移（checkpoint 安全续读点）；批内无完整行时返回 undefined（checkpoint 延迟到
   * 完整帧再落）。
   *
   * holder 在背压暂停或单批超限时会把未完成行切开；`lines` 是切片后的按 LF 拆分结果，
   * 末条可能只是半行。这里按「是否以 LF 结束」重建：上一批留下的尾巴与这一批首段拼回
   * 同一条记录，拼不齐就留在 pending，不补 LF——补 LF 会在消费侧制造伪记录（多条
   * JSON.parse 失败被丢弃）。
   */
  private writeStdout(lines: string[], batchTo: number): number | undefined {
    // lines 是批内原始字节按 LF 拆分的结果，join 回去即原字节：以 LF 结尾的批末条是空串，
    // join 保留行尾 LF；partial 批末条是半行。补任何东西都会在消费侧造出伪记录行。
    const batch = lines.join('\n')
    const text = `${this.pendingLine}${batch}`
    const cut = text.lastIndexOf('\n')
    if (cut < 0) {
      this.pendingLine = text
      return undefined
    }
    this.pendingLine = text.slice(cut + 1)
    try { this.stdout.write(text.slice(0, cut + 1)) } catch (error) { this.reportStreamFailure('stdout write', error) }
    // 边界绝对偏移 = 批尾偏移 − 边界之后的尾段字节数。offset 是 pi stdout 的字节水位而
    // lines 是字符串（多字节 UTF-8 下 char 数 ≠ 字节数），必须按字节长度回扣。尾段整段
    // 属于本批（pendingLine 按构造不含 LF，最后一个 LF 恒在批内）。
    return batchTo - Buffer.byteLength(this.pendingLine, 'utf8')
  }

  private writeStderr(text: string): void {
    try { this.stderr.write(text) } catch (error) { this.reportStreamFailure('stderr write', error) }
  }

  private endStreams(stderrTail: string): void {
    try { this.stdout.end() } catch (error) { this.reportStreamFailure('stdout end', error) }
    try { this.stderr.end(stderrTail) } catch (error) { this.reportStreamFailure('stderr end', error) }
  }

  private reportStreamFailure(operation: string, error: unknown): void {
    console.error(`[holder-process] ${operation} failed: ${String(error)}`)
  }

  kill(signal?: number | NodeJS.Signals): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false
    try {
      this.holder.send({ type: 'kill', instanceId: this.instanceId })
      this.killed = signal === undefined || signal === 'SIGKILL'
      return true
    } catch { return false }
  }

  resume(): void { this.holder.send({ type: 'resume', instanceId: this.instanceId }) }
  /** create 路径 tempId → pi 真实 session id：holder 实例键同步改，重启才能按真实 id 接管；
   *  sessionLogPath 在场时 holder 同步迁移 tee 树（tempId 树 → 真实 id 树，卡死证据不滞留孤儿树）。 */
  relabel(sessionId: string, sessionLogPath?: string): void { this.holder.send({ type: 'relabel', instanceId: this.instanceId, sessionId, sessionLogPath }) }
  disconnect(): void { this.holder.close() }

  private fatal(error: Error): void {
    if (this.fatalNotified) return
    this.fatalNotified = true
    this.emit('error', error)
    holderFatal(error)
  }
}

async function connectHolder(
  request: HolderSpawnRequest,
  runtimeId: string,
): Promise<{ holder: HolderSocket; instanceId: number; pid: number }> {
  const holder = new HolderSocket(HolderSocket.requiredAddress(), () => {}, holderFatal)
  await holder.connect(runtimeId)
  holder.send({ type: 'spawn', ...request })
  const spawned = await holder.next(frame => frame.type === 'spawned' || frame.type === 'error')
  if (spawned.type === 'error') {
    holder.close()
    throw new Error(`${spawned.code}: ${spawned.message}`)
  }
  if (spawned.type !== 'spawned') throw new Error(`unexpected holder reply: ${spawned.type}`)
  return { holder, instanceId: spawned.instanceId, pid: spawned.pid }
}

export async function spawnViaHolder(request: HolderSpawnRequest, runtimeId: string): Promise<HolderChildProcess> {
  const { holder, instanceId, pid } = await connectHolder(request, runtimeId)
  return new HolderChildProcess(holder, instanceId, pid,
    data => holder.send({ type: 'stdin', instanceId, data }),
    () => holder.send({ type: 'stdin', instanceId, end: true }))
}

export async function resumeViaHolder(instanceId: number, runtimeId: string): Promise<HolderChildProcess> {
  const holder = new HolderSocket(HolderSocket.requiredAddress(), () => {}, holderFatal)
  const hello = await holder.connect(runtimeId)
  const info = hello.instances.find(instance => instance.instanceId === instanceId)
  if (!info) {
    holder.close()
    throw new Error(`HOLDER_INSTANCE_NOT_FOUND: ${instanceId}`)
  }
  holder.send({ type: 'resume', instanceId })
  return new HolderChildProcess(holder, instanceId, info.pid,
    data => holder.send({ type: 'stdin', instanceId, data }),
    () => holder.send({ type: 'stdin', instanceId, end: true }))
}

/** holder 模式唯一判据 = main 注入的 holder socket env 在场（单一事实源，打包态不兜底）。
 *  main attach 成功才写 env、attach 失败显式删 env（main.ts bootstrap），env 缺席即直连
 *  可达（pi 由 runtime 持有）。打包态曾以 isPackaged() 兜底判 holder（dmg-r1-5）：
 *  attach 失败后 spawnViaHolder 对缺地址 throw HOLDER_SOCKET_UNAVAILABLE → holderFatal
 *  → 首个 createSession 杀掉整个 runtime，直连降级构造性不可达。stdin EOF 生命线等
 *  同一事实的判定一律消费本函数，禁再按裸 env 分叉。 */
export function holderMode(): 'holder' | 'direct' {
  return process.env[PI_HOLDER_SOCKET_ENV] ? 'holder' : 'direct'
}

export function findHolderInstance(instances: HolderInstanceInfo[], sessionId: string): HolderInstanceInfo | undefined {
  // aliases 覆盖 relabel 窗口：create 路径 tempId 起 pi、读到真实 id 后才 relabel，
  // 窗口内按任一 id 查询都必须命中同一实例，否则会重复 spawn（G3-C8-3）。
  return instances.find(instance => (instance.sessionId === sessionId || instance.aliases?.includes(sessionId)) && !instance.attached)
}
