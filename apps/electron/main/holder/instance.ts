import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { buildOutboundChildEnv } from '@taiji/shared'
import type { ProcessTreeOps } from '../supervisor/process-tree/index.js'
import { ByteRingBuffer, ByteTailBuffer } from './buffer.js'
import { STDERR_TAIL_MAX_BYTES, type FrameSink, type InstanceSnapshot, type SpawnRequest } from './protocol.js'

const FILE_MODE = 0o600
const RESUME_THRESHOLD_DIVISOR = 2

/**
 * relabel（tempId → 真实 id）时迁移 tee 树（dmg-r1-2）：logs 域全部条目迁往真实 id 树
 * （含 `.1`/`.1.gz` 归档代与其它日期段 tee 文件——logs 域整树归属该会话，ADR-0141），
 * 兄弟域（attachments 等）不触碰；tempId 树因迁移腾空则回收空壳（不残留成 ext-sessions
 * 孤儿），未迁空则保留（整树回收归会话删除链，不越权）。
 *
 * best-effort，永不抛出：tee fd 开着 POSIX rename 安全（fd 跟 inode 走，迁移后 tee
 * 继续落新树）；同名冲突不覆盖（真实 id 树已有同名 = 对侧已有更新的证据，旧文件留旧树）。
 * 迁移失败写 [holder] stderr 留痕，不阻断 relabel 主路径（实例键改写）。
 */
export function relocateSessionLogTree(oldLogPath: string, newLogPath: string): void {
  const oldLogsDir = dirname(oldLogPath)
  const newLogsDir = dirname(newLogPath)
  if (oldLogsDir === newLogsDir) return
  let entries: string[]
  try { entries = readdirSync(oldLogsDir) } catch { return } // 旧树无 logs/（tee 未产生）：no-op，不建空壳新树
  const movable = entries.filter(name => !existsSync(join(newLogsDir, name)))
  if (movable.length === 0) return // 同名冲突占满：对侧文件不覆盖，冲突文件留旧树、父目录保留
  try { mkdirSync(newLogsDir, { recursive: true }) } catch (error) {
    process.stderr.write(`[holder] session log relocate skipped (mkdir failed): ${String(error)}\n`)
    return
  }
  for (const name of movable) {
    try { renameSync(join(oldLogsDir, name), join(newLogsDir, name)) }
    catch (error) { process.stderr.write(`[holder] session log relocate failed for ${name}: ${String(error)}\n`) }
  }
  // 未迁空（冲突文件/兄弟日志残留）时 rmdir 抛错：旧树保留，后续兄弟域分支同样提前收束。
  try { rmdirSync(oldLogsDir) } catch { return } // 未迁空（冲突文件/兄弟日志残留）：旧树保留
  try { rmdirSync(dirname(oldLogsDir)) } catch { return } // 兄弟域在场：tempId 树保留，函数收束
}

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
    try { chmodSync(options.request.sessionLogPath, FILE_MODE) } catch (error) {
      process.stderr.write(`[holder] session log chmod failed (may be replaced): ${String(error)}\n`)
    }
    this.child = spawn(options.request.cmd, options.request.args, {
      cwd: options.request.cwd,
      env: buildOutboundChildEnv({ parentEnv: {}, prefixes: [], extras: options.request.env }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    // 边界行在 spawn 之后补写（dmg-r1-17）：此刻才有真实 child.pid（此前写入会把 pi
    // 二进制路径串填进 pid 字段——键值语义错位）；spawn() 同步返回、stdout 'data' 异步
    // 投递，边界行仍先于首个 tee chunk 落盘，行序不失真。spawn 失败时 pid 缺省（undefined
    // 字段被 stringify 略去），随后的 error 行承载失败事实。
    appendFileSync(this.sessionLogFd, `${JSON.stringify({ type: '_spawn_boundary', runtimeId: options.request.runtimeId ?? 'unknown', pid: this.child.pid, cmd: options.request.cmd, spawnedAt: this.spawnedAt })}\n`)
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
   *
   * sessionLogPath 在场（runtime 按 SSOT 推导的真实 id 树新 tee 落点）时同步迁移 tee 树：
   * 缺这步 = pi 卡死诊断证据永久滞留 tempId 树（dmg-r1-2）。迁移 best-effort 不抛
   * （relocateSessionLogTree 内留痕），不阻断实例键改写主路径；缺省形态（旧 runtime 帧
   * 不带该字段）沿用原 tee 路径，fd 与 inode 不变。
   */
  relabel(sessionId: string, sessionLogPath?: string): void {
    if (sessionId !== this.sessionIdValue) this.sessionAliases.add(this.sessionIdValue)
    this.sessionIdValue = sessionId
    if (sessionLogPath) relocateSessionLogTree(this.options.request.sessionLogPath, sessionLogPath)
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
