import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { HolderSocket, holderFatal, type HolderInstanceInfo } from './holder-socket.js'
import { isPackaged } from '../../utils/runtime-env.js'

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
        case 'frames':
          this.writeStdout(frame.lines)
          holder.send({ type: 'ack', instanceId, offset: frame.to })
          holder.send({ type: 'checkpoint', instanceId, offset: frame.to })
          break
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
      }
    }
    holder.onFatal = error => this.fatal(error)
  }

  private writeStdout(lines: string[]): void {
    try { for (const line of lines) this.stdout.write(`${line}\n`) } catch (error) { this.reportStreamFailure('stdout write', error) }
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
  /** create 路径 tempId → pi 真实 session id：holder 实例键同步改，重启才能按真实 id 接管。 */
  relabel(sessionId: string): void { this.holder.send({ type: 'relabel', instanceId: this.instanceId, sessionId }) }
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

export function holderMode(): 'holder' | 'direct' {
  return isPackaged() || process.env.TAIJI_PI_HOLDER_SOCKET ? 'holder' : 'direct'
}

export function findHolderInstance(instances: HolderInstanceInfo[], sessionId: string): HolderInstanceInfo | undefined {
  return instances.find(instance => instance.sessionId === sessionId && !instance.attached)
}
