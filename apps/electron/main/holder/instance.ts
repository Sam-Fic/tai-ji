import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { buildOutboundChildEnv } from '@taiji/shared'
import type { ProcessTreeOps } from '../supervisor/process-tree/index.js'
import { ByteRingBuffer, ByteTailBuffer } from './buffer.js'
import { STDERR_TAIL_MAX_BYTES, type FrameSink, type InstanceSnapshot, type SpawnRequest } from './protocol.js'

const FILE_MODE = 0o600
const RESUME_THRESHOLD_DIVISOR = 2

export interface HolderInstanceOptions { // oe-exempt:20261201:framework:holder 实例装配契约，单实现为当前 pi 子进程
  instanceId: number
  request: SpawnRequest
  maxBufferedBytes: number
  tree: ProcessTreeOps
  ownPid: number
  onExit: (instance: HolderInstance) => void
  onOutput: (instance: HolderInstance) => void
  onPause: (instance: HolderInstance) => void
  onResume: (instance: HolderInstance) => void
  onStderr: (instance: HolderInstance, text: string) => void
}

export class HolderInstance {
  readonly buffer: ByteRingBuffer
  readonly child: ChildProcessWithoutNullStreams
  readonly stderrTail = new ByteTailBuffer(STDERR_TAIL_MAX_BYTES)
  readonly spawnedAt = Date.now()
  attachedTo: FrameSink | undefined
  paused = false
  exited = false

  private readonly sessionLogFd: number
  private readonly descendants: number[]
  private shuttingDown = false
  private sessionIdValue: string
  private readonly sessionAliases = new Set<string>()

  constructor(readonly options: HolderInstanceOptions) {
    this.buffer = new ByteRingBuffer()
    this.sessionIdValue = options.request.sessionId
    mkdirSync(dirname(options.request.sessionLogPath), { recursive: true })
    this.sessionLogFd = openSync(options.request.sessionLogPath, 'a', FILE_MODE)
    // O_CREAT 的 mode 只在新建时生效：上一轮遗留的同名文件可能更宽（G3-C9-1）。
    // tee 含 pi 全量原文，权限必须恒为仅属主可读写，不依赖文件旧状态。
    try { chmodSync(options.request.sessionLogPath, FILE_MODE) } catch { /* 文件可能已被外部替换 */ }
    appendFileSync(this.sessionLogFd, `${JSON.stringify({ type: '_spawn_boundary', runtimeId: options.request.runtimeId ?? 'unknown', pid: options.request.cmd, spawnedAt: this.spawnedAt })}\n`)
    this.child = spawn(options.request.cmd, options.request.args, {
      cwd: options.request.cwd,
      env: buildOutboundChildEnv({ parentEnv: {}, prefixes: [], extras: options.request.env }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.descendants = options.tree.enumerateDescendants(this.child.pid!)
    this.child.stdout.on('data', (chunk: Buffer) => {
      appendFileSync(this.sessionLogFd, chunk)
      this.buffer.append(chunk)
      this.enforceBackpressure()
      this.options.onOutput(this)
    })
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail.append(chunk)
      this.options.onStderr(this, chunk.toString('utf8'))
    })
    this.child.once('error', error => {
      process.stderr.write(`[holder] pi spawn error: ${error.message}\n`)
      this.buffer.append(Buffer.from(`${JSON.stringify({ type: 'error', message: error.message })}\n`))
      this.options.onOutput(this)
    })
    this.child.once('exit', () => {
      this.exited = true
      try { closeSync(this.sessionLogFd) } catch (error) { process.stderr.write(`[holder] session log close failed: ${String(error)}\n`) }
      if (this.shuttingDown || this.descendants.length > 0) {
        for (const pid of this.descendants) {
          try { process.kill(pid, 'SIGKILL') } catch (error) { process.stderr.write(`[holder] descendant cleanup failed pid=${pid}: ${String(error)}\n`) }
        }
      }
      this.options.onExit(this)
    })
  }

  get instanceId(): number { return this.options.instanceId }
  get sessionId(): string { return this.sessionIdValue }

  /**
   * create 路径先拿临时 id 起 pi，读到真实 session id 后由 runtime relabel；
   * holder 的实例键必须跟着改，否则 runtime 重启按真实 id 找不到可接管的 pi。
   *
   * 历史 id 保留为别名：relabel 帧发出到 holder 落盘之间有一个窗口（帧在途 / 落盘失败），
   * 窗口内新 runtime 若按真实 id 查询会 miss 并重复 spawn 同一个 pi（G3-C8-3）。
   * 快照带上 aliases，接回查找对 aliases 也命中。
   */
  relabel(sessionId: string): void {
    if (sessionId !== this.sessionIdValue) this.sessionAliases.add(this.sessionIdValue)
    this.sessionIdValue = sessionId
  }
  get aliases(): string[] { return [...this.sessionAliases] }
  get pid(): number { return this.child.pid! }
  get head(): number { return this.buffer.head }
  get checkpointOffset(): number { return this.buffer.checkpoint }

  snapshot(): InstanceSnapshot {
    return { instanceId: this.instanceId, sessionId: this.sessionId, aliases: this.aliases, pid: this.pid,
      spawnedAt: this.spawnedAt, checkpoint: this.checkpointOffset, head: this.head,
      paused: this.paused, attached: this.attachedTo !== undefined }
  }

  private enforceBackpressure(): void {
    if (this.paused || this.buffer.size <= this.options.maxBufferedBytes) return
    this.paused = true
    this.buffer.paused = true
    this.child.stdout.pause()
    this.options.onPause(this)
  }

  writeStdin(data: string): void {
    if (this.child.stdin.destroyed) throw new Error('pi stdin is closed')
    this.child.stdin.write(data)
  }

  endStdin(): void { this.child.stdin.end() }

  resume(consumer: FrameSink): void {
    if (this.attachedTo) throw new Error('instance already attached')
    this.attachedTo = consumer
    this.sendStderr()
    this.buffer.resumeFromCheckpoint()
    this.options.onOutput(this)
  }

  detach(): void {
    this.attachedTo = undefined
    this.buffer.resetDelivery()
  }

  acknowledge(offset: number): void {
    this.buffer.acknowledge(offset)
    this.options.onOutput(this)
  }

  checkpoint(offset: number): boolean {
    if (!Number.isInteger(offset) || offset < this.buffer.checkpoint || offset > this.buffer.acked) {
      throw new Error(`checkpoint ${offset} exceeds acknowledged offset ${this.buffer.acked}`)
    }
    this.buffer.discardThrough(offset)
    if (this.paused && this.buffer.size < this.options.maxBufferedBytes / RESUME_THRESHOLD_DIVISOR) {
      this.paused = false
      this.buffer.paused = false
      this.child.stdout.resume()
      this.options.onResume(this)
    }
    this.options.onOutput(this)
    return true
  }

  sendStderr(): void {
    const text = this.stderrTail.toString()
    if (text.length > 0) this.attachedTo?.send({ type: 'stderr', instanceId: this.instanceId, text, truncated: this.stderrTail.truncated })
  }

  kill(): void {
    this.options.tree.killTree(this.pid, [...this.descendants])
  }

  shutdown(): void {
    if (this.shuttingDown) return
    this.shuttingDown = true
    if (this.options.tree.gracefulSignalAvailable) {
      try { this.child.kill('SIGTERM') } catch { this.kill() }
    } else {
      this.kill()
    }
  }
}
