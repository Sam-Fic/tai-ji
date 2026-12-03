import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, watch, type WriteStream } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { PI_VERSION } from '@taiji/shared'
import { getDataDir, getPiRuntimeCacheDir } from '@taiji/shared/paths'
import { getIpcEndpoint } from '../../../../packages/runtime/src/infra/subagent-control/endpoint/index.js'
import type { EnterFerry } from './protocol.js'
import { buildOutboundChildEnv } from '@taiji/shared'
import { readMainLogMaxBytes, mainLogger } from '../logs/main-logger.js'
import { disposeHolderAtStartup, type HolderConnection } from './startup-disposition.js'

export { disposeHolderAtStartup, writeFerryAck } from './startup-disposition.js'
export type { HolderConnection, StartupDispositionDeps } from './startup-disposition.js'

export interface HolderSupervisorOptions { // oe-exempt:20261201:framework:holder 协议/组合根契约，单实现是当前进程本体形态
  dataDir?: string
  packaged?: boolean
  execPath?: string
  resourcesPath?: string
  appVersion?: string
  piBinarySha256?: string
  spawn?: typeof spawn
  notifyRejected?: (reason: string) => void
}

export class HolderSupervisor {
  readonly socketPath: string
  readonly pidFilePath: string
  readonly ackFifo: string
  private child: ChildProcessWithoutNullStreams | null = null
  private sink: WriteStream | null = null
  private sinkBytes = 0
  private started = false
  private ferryEntered = false
  private adoptedConnection: HolderConnection | null = null
  private readonly dataDir: string
  private readonly packaged: boolean

  constructor(private readonly options: HolderSupervisorOptions) {
    this.dataDir = options.dataDir ?? getDataDir()
    this.packaged = options.packaged ?? app.isPackaged
    this.socketPath = getIpcEndpoint().addressFor(this.dataDir, 'pi-holder')
    this.pidFilePath = path.join(this.dataDir, 'run', 'pi-holder.json')
    this.ackFifo = path.join(this.dataDir, 'update', 'pi-holder-ferry.fifo')
    getIpcEndpoint().assertAddressLength(this.socketPath)
  }

  get enabled(): boolean { return this.packaged || process.env.TAIJI_PI_HOLDER_SOCKET !== undefined }
  get isRunning(): boolean { return this.child !== null && this.child.exitCode === null && this.child.signalCode === null }
  get stdinFd(): number | undefined {
    const handle = (this.child?.stdin as unknown as { _handle?: { fd?: number } } | undefined)?._handle
    return handle?.fd
  }

  get ferry(): boolean { return this.ferryEntered }

  async attachIfNeeded(): Promise<void> {
    if (!this.enabled || this.started) return
    this.started = true
    const disposition = await disposeHolderAtStartup({
      pidFilePath: this.pidFilePath,
      socketPath: this.socketPath,
      appVersion: this.options.appVersion ?? app.getVersion(),
      piBinarySha256: this.options.piBinarySha256 ?? currentPiBinarySha256(this.dataDir),
      updateResultPath: path.join(this.dataDir, 'update', 'update-result.json'),
      ackFifo: this.ackFifo,
      connect: connectHolder,
      onRejected: reason => console.error(`[main] COMPAT_FERRY_REJECTED:${reason}`),
      onAttached: connection => { this.adoptedConnection = connection },
      notifyRejected: reason => this.options.notifyRejected?.(reason),
    })
    console.log(`[main] holder startup disposition: ${disposition}`)
    if (disposition !== 'attached') {
      rmSync(this.pidFilePath, { force: true })
      await this.start()
    }
  }

  private async start(): Promise<void> {
    mkdirSync(path.dirname(this.pidFilePath), { recursive: true })
    const execPath = this.options.execPath ?? process.execPath
    const resourcesPath = this.options.resourcesPath ?? process.resourcesPath
    const bundle = this.packaged
      ? path.join(resourcesPath, 'app.asar.unpacked', 'dist', 'pi-holder', 'index.cjs')
      : path.join(app.getAppPath(), 'dist', 'pi-holder', 'index.cjs')
    if (!existsSync(bundle)) throw new Error(`holder bundle not found at ${bundle}`)
    const env = buildOutboundChildEnv({
      parentEnv: process.env,
      extras: {
        ELECTRON_RUN_AS_NODE: this.packaged ? '1' : undefined,
        TAIJI_APP_VERSION: this.options.appVersion ?? app.getVersion(),
        TAIJI_PI_BINARY_SHA256: this.options.piBinarySha256 ?? currentPiBinarySha256(this.dataDir),
        TAIJI_MAIN_PID: String(process.pid),
        TAIJI_AGENT_DATA_DIR: this.dataDir,
      },
    })
    const child = (this.options.spawn ?? spawn)(this.packaged ? execPath : process.execPath,
      this.packaged ? [bundle, '--socket', this.socketPath, '--pid-file', this.pidFilePath, '--data-dir', this.dataDir]
        : [bundle, '--socket', this.socketPath, '--pid-file', this.pidFilePath, '--data-dir', this.dataDir],
      { cwd: this.packaged ? resourcesPath : app.getAppPath(), env, stdio: ['pipe', 'ignore', 'pipe'] })
    this.child = child as unknown as ChildProcessWithoutNullStreams
    this.openSink()
    child.stderr.on('data', (chunk: Buffer) => this.writeStderr(chunk))
    child.once('error', error => console.error(`[main] holder spawn error: ${error.message}`))
    child.once('exit', code => console.log(`[main] holder exited with code ${code}`))
    await waitForHolderReady(child as unknown as ChildProcessWithoutNullStreams, this.pidFilePath)
  }

  async enterFerry(context: { toVersion: string; piBinarySha256?: string }): Promise<boolean> {
    if (!this.isRunning || this.ferryEntered) return false
    const frame: EnterFerry = {
      type: 'enter-ferry',
      appVersion: this.options.appVersion ?? app.getVersion(),
      expected: { toAppVersion: context.toVersion, piBinarySha256: context.piBinarySha256 ?? currentPiBinarySha256(this.dataDir) },
      ackFifo: this.ackFifo,
    }
    // 写成功才置位：write 返回 false 只表示内核缓冲已满（仍会投递），但同步 throw /
    // 流已销毁表示这一帧根本没出去。此时若把 ferryEntered 置 true，before-quit 会
    // 跳过 holder 收尾——holder 没进渡口却按渡口处理，pi 成了没人管的孤儿（card-01
    // 在途窗口：开关/marker 已亮而动作未完成）。
    const stdin = this.child!.stdin
    if (stdin.destroyed || stdin.writableEnded) return false
    try {
      stdin.write(`${JSON.stringify(frame)}\n`)
    } catch (error) {
      mainLogger.warn(`[main] enter-ferry write failed: ${String(error)}`)
      return false
    }
    this.ferryEntered = true
    return true
  }

  async close(): Promise<void> {
    if (this.adoptedConnection) {
      const socket = this.adoptedConnection.socket
      this.adoptedConnection = null
      if (!socket.destroyed) {
        const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
        socket.destroy()
        await closed
      }
      await waitForFileRemoval(this.pidFilePath)
      return
    }
    if (!this.isRunning) {
      // holder 已被外部整群信号先杀死：此刻 pid 文件是死进程遗物，仍须清掉。
      rmSync(this.pidFilePath, { force: true })
      return
    }
    const child = this.child!
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
    child.stdin!.end()
    await exited
    // holder 自退前应自行删除 pid 文件；这里再兜底删除一次的是「holder 已退出」之后的残留，
    // 不是用时间补偿生者状态：退出事实已由 child 'exit' 确认，残留文件只是死进程的遗物。
    // 触发场景 = 外部对进程组发 SIGTERM 时 holder 可能先于 main 被 SIGKILL（handler 来不及跑）。
    rmSync(this.pidFilePath, { force: true })
    await this.closeSink()
  }

  private openSink(): void {
    if (!this.packaged) return
    const logs = path.join(this.dataDir, 'logs')
    mkdirSync(logs, { recursive: true })
    this.sink = createWriteStream(path.join(logs, 'pi-holder-stderr.log'), { flags: 'a', mode: 0o600 })
    this.sink.on('error', error => console.error(`[main] holder stderr sink error: ${error.message}`))
  }

  private writeStderr(chunk: Buffer): void {
    if (!this.sink) { process.stderr.write(chunk); return }
    if (existsSync(path.join(this.dataDir, 'logs', 'pi-holder-stderr.log'))
      && this.sinkBytes + chunk.length > readMainLogMaxBytes()) {
      const old = this.sink
      this.sink = null
      old.end()
      old.destroy()
      try { renameSync(path.join(this.dataDir, 'logs', 'pi-holder-stderr.log'), path.join(this.dataDir, 'logs', 'pi-holder-stderr.log.1')) } catch (error) { mainLogger.warn(`[main] holder stderr rotation failed: ${String(error)}`) }
      this.sinkBytes = 0
      this.openSink()
    }
    this.sink?.write(chunk)
    this.sinkBytes += chunk.length
  }

  private async closeSink(): Promise<void> {
    const sink = this.sink
    this.sink = null
    if (!sink || sink.writableEnded) return
    await new Promise<void>(resolve => { sink.once('close', resolve); sink.end() })
  }
}

export function currentPiBinarySha256(dataDir = getDataDir()): string {
  const dir = getPiRuntimeCacheDir(dataDir, PI_VERSION)
  const binary = existsSync(dir) ? readdirSync(dir).find(name => /^pi-(darwin|linux|windows)-/.test(name)) : undefined
  if (!binary) return createHash('sha256').update('').digest('hex')
  return createHash('sha256').update(readFileSync(path.join(dir, binary))).digest('hex')
}

export async function connectHolder(socketPath: string): Promise<HolderConnection> {
  const socket = net.createConnection(socketPath)
  socket.setEncoding('utf8')
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  let buffer = ''
  const pending: Array<{ test: (frame: Record<string, unknown>) => boolean; resolve: (frame: Record<string, unknown>) => void }> = []
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const frame = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>
      buffer = buffer.slice(newline + 1)
      const index = pending.findIndex(waiter => waiter.test(frame))
      if (index >= 0) pending.splice(index, 1)[0]!.resolve(frame)
      newline = buffer.indexOf('\n')
    }
  })
  const request = (frame: Record<string, unknown>, type: string) => new Promise<Record<string, unknown>>(resolve => {
    pending.push({ test: reply => reply.type === type, resolve })
    socket.write(`${JSON.stringify(frame)}\n`)
  })
  return {
    socket,
    hello: () => request({ type: 'hello', runtimeId: `main-${process.pid}` }, 'hello-ok'),
    attach: (appVersion, piBinarySha256) => request({ type: 'attach', appVersion, piBinarySha256, mainPid: process.pid }, 'attach-ok'),
    close: () => socket.destroy(),
  }
}

function waitForFileRemoval(file: string): Promise<void> {
  if (!existsSync(file)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const watcher = watch(path.dirname(file), () => {
      if (existsSync(file)) return
      watcher.close()
      resolve()
    })
    watcher.on('error', reject)
  })
}

function waitForHolderReady(child: ChildProcessWithoutNullStreams, file: string): Promise<void> {
  if (existsSync(file)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const watcher = watch(path.dirname(file), () => {
      if (!existsSync(file)) return
      cleanup()
      resolve()
    })
    const onError = (error: Error) => { cleanup(); reject(error) }
    const onExit = (code: number | null) => { cleanup(); reject(new Error(`holder exited before ready: ${code}`)) }
    const cleanup = () => {
      watcher.close()
      child.off('error', onError)
      child.off('exit', onExit)
    }
    watcher.on('error', onError)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}
