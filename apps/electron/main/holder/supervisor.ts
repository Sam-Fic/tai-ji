import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, watch } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { PI_VERSION } from '@taiji/shared'
import { getDataDir, getPiRuntimeCacheDir } from '@taiji/shared/paths'
// IPC 地址公式是跨进程契约（main / pi-holder / runtime 三方），单源在 shared 子路径；
// 禁止回到 4 级深相对路径直引 runtime infra 源码（rootDir 违例 + 双事实源劈叉）。
import { getIpcEndpoint } from '@taiji/shared/ipc-endpoint'
import { getHolderFerryAckFlagPath, getUpdaterLogPath } from '../update/constants.js'
import { type EnterFerry } from './protocol.js'
import { openHolderStderrFile } from './stderr-file.js'
import { armAdoptedLost, armSpawnedLost, type HolderLostForm } from './holder-lost.js'
import { buildOutboundChildEnv } from '@taiji/shared'
import { mainLogger } from '../logs/main-logger.js'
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
  /** holder 已死事件（E8）：main 接线摘 `TAIJI_PI_HOLDER_SOCKET`（E9），缺省只记日志。 */
  onHolderLost?: () => void
}

/** enterFerry 分诊信号（dmg-r2-3）：ok=false 的 reason 是升级链降级支的判别依据。 */
export type EnterFerryOutcome =
  | { ok: true }
  | { ok: false; reason: 'not-stdin-commandable' | 'stdin-unwritable' }

export class HolderSupervisor {
  readonly socketPath: string
  readonly pidFilePath: string
  private child: ChildProcessWithoutNullStreams | null = null
  private started = false
  private ferryEntered = false
  private adoptedConnection: HolderConnection | null = null
  /** 死亡监听句柄（E7）：adopted / spawned 两形态共用一个在册位，disarm 后置空。 */
  private lostWatch: { disarm(): void } | null = null
  private readonly dataDir: string
  private readonly packaged: boolean

  constructor(private readonly options: HolderSupervisorOptions) {
    this.dataDir = options.dataDir ?? getDataDir()
    this.packaged = options.packaged ?? app.isPackaged
    this.socketPath = getIpcEndpoint().addressFor(this.dataDir, 'pi-holder')
    this.pidFilePath = path.join(this.dataDir, 'run', 'pi-holder.json')
    getIpcEndpoint().assertAddressLength(this.socketPath)
  }

  get enabled(): boolean { return this.packaged || process.env.TAIJI_PI_HOLDER_SOCKET !== undefined }
  /** spawned 形态专有存活事实（child 在场且未退出）；接管形态恒 false，跨形态存活判定用 isAlive。 */
  get isSpawnedRunning(): boolean { return this.child !== null && this.child.exitCode === null && this.child.signalCode === null }
  /**
   * holder 活着（跨形态存活事实，P7）：spawned 态 = isSpawnedRunning；接管态 =
   * adoptedConnection 在场（child 恒 null，isSpawnedRunning 恒 false——P1 的 env 守卫若
   * 用 spawned 专属谓词会把 attach 成功形态也拦掉）。handleHolderLost 清对应引用后本谓词
   * 翻 false——env 写入侧以它为准。
   */
  get isAlive(): boolean { return this.isSpawnedRunning || this.adoptedConnection !== null }
  get stdinFd(): number | undefined {
    const handle = (this.child?.stdin as unknown as { _handle?: { fd?: number } } | undefined)?._handle
    return handle?.fd
  }

  get ferry(): boolean { return this.ferryEntered }

  /**
   * 渡口 stdin 命令形态实时判定（能力查询消费，dmg-r2-3）：child 在场且 stdin 可写
   * 才可经 stdin 走渡口；attach 接管形态（adoptedConnection 在场、child 恒 null）
   * 没有可写的控制行，渡口不可行走——keepsPiAlive 必须如实降级，不承诺做不到的保活。
   */
  get stdinCommandable(): boolean {
    const stdin = this.child?.stdin
    return this.isSpawnedRunning && stdin !== undefined && !stdin.destroyed && !stdin.writableEnded
  }

  /**
   * pi-only 升级链重开（update-handlers restartPi 唯一消费方）：close() 收尾后重置
   * started 再走完整 attach/start 链。started 只在 restart 里复位——attachIfNeeded 的
   * started 早退语义保持（close 后误调不会重复 spawn）；新 runtime 继承的
   * TAIJI_PI_HOLDER_SOCKET 指向同一 socket 路径，必须由此重新有活监听者，否则新
   * runtime 首次 holder 接触 holderFatal → shutdown（ADR-0190 禁自动重启，应用不可用
   * 直到整个 app 重启）。
   */
  async restart(): Promise<void> {
    await this.close()
    this.started = false
    await this.attachIfNeeded()
  }

  async attachIfNeeded(): Promise<void> {
    if (!this.enabled || this.started) return
    this.started = true
    const disposition = await disposeHolderAtStartup({
      pidFilePath: this.pidFilePath,
      socketPath: this.socketPath,
      appVersion: this.options.appVersion ?? app.getVersion(),
      piBinarySha256: this.options.piBinarySha256 ?? currentPiBinarySha256(this.dataDir),
      updateResultPath: path.join(this.dataDir, 'update', 'update-result.json'),
      // 「attach 完成」标志文件：mac 升级脚本 S5b 轮读的路径 SSOT 就是它（detached 脚本
      // 侧同经 getHolderFerryAckFlagPath 推导），写失败留痕 updater.log——信令必须有写者，
      // 否则升级收尾永久轮等。
      ackFlagPath: getHolderFerryAckFlagPath(),
      updaterLogPath: getUpdaterLogPath(),
      connect: connectHolder,
      onRejected: reason => console.error(`[main] COMPAT_FERRY_REJECTED:${reason}`),
      onAttached: connection => {
        this.adoptedConnection = connection
        // 接管完成即挂死亡监听（api.md 挂点表）：生命线 socket close = holder 死亡。
        this.lostWatch = armAdoptedLost(connection.socket, () => this.handleHolderLost('adopted'))
      },
      notifyRejected: reason => this.options.notifyRejected?.(reason),
    })
    console.log(`[main] holder startup disposition: ${disposition}`)
    if (disposition !== 'attached') {
      rmSync(this.pidFilePath, { force: true })
      await this.start()
    }
  }

  /** holder bundle 绝对路径解析 + 存在性门禁（packaged = asar.unpacked staged 产物；dev = 仓库 dist）。 */
  private resolveHolderBundle(): string {
    const resourcesPath = this.options.resourcesPath ?? process.resourcesPath
    const bundle = this.packaged
      ? path.join(resourcesPath, 'app.asar.unpacked', 'dist', 'pi-holder', 'index.cjs')
      : path.join(app.getAppPath(), 'dist', 'pi-holder', 'index.cjs')
    if (!existsSync(bundle)) throw new Error(`holder bundle not found at ${bundle}`)
    return bundle
  }

  /** holder 子进程 env（buildOutboundChildEnv 出站契约 + holder 角色注入）。 */
  private buildHolderEnv(): NodeJS.ProcessEnv {
    return buildOutboundChildEnv({
      parentEnv: process.env,
      extras: {
        // holder 是 Electron 二进制派生的 Node 角色子进程（dev 与打包同形态：spawn 目标
        // 都是 process.execPath），不设 RUN_AS_NODE 时 holder bundle 以完整 GUI app 启动
        //（二次 GUI 实例 / dock 图标 / Chromium helper），与 runtime 派生机制不一致。
        ELECTRON_RUN_AS_NODE: '1',
        TAIJI_APP_VERSION: this.options.appVersion ?? app.getVersion(),
        TAIJI_PI_BINARY_SHA256: this.options.piBinarySha256 ?? currentPiBinarySha256(this.dataDir),
        TAIJI_MAIN_PID: String(process.pid),
        TAIJI_AGENT_DATA_DIR: this.dataDir,
      },
    })
  }

  /**
   * stderr sink 决议（读者连续性 F1/E3，G2）：packaged 形态 stdio 第三项直写 holder 自持
   * 日志文件（openHolderStderrFile：上一代改名 .1 → openSync 'w' 0600），读者唯一归 holder：
   * 升级渡口交接后旧 main 死亡不再能杀死 stderr，EPIPE 结构性不可能。dev 形态 'inherit'
   * 直通终端（与旧「dev 不开 sink 直通」语义等价且更前置）。文件级写失败（ENOSPC/EIO/EBADF）
   * 由守卫 A（holder/index.ts installStdioErrorGuard）兼底；日志文件打不开（EACCES 等）
   * 降级 'ignore' 并留痕，不拖垮 holder 启动（dmg-r1-4）。
   */
  private resolveStderrSink(logsDir: string): { fd: number | undefined; fallback: 'ignore' | 'inherit' } {
    const stderrOpen = this.packaged ? openHolderStderrFile(logsDir) : null
    if (stderrOpen?.kind === 'degraded') {
      // 日志通道不可用不得拖垮 holder 核心能力（dmg-r1-4）：降级 stdio ignore，留痕
      // logsDir + errno，holder 继续启动（否则 attach 链硬失败 → runtime 直连，丢跨升级保活）。
      mainLogger.warn(`[main] holder stderr log unavailable, degrading stdio to ignore: logsDir=${logsDir} errno=${stderrOpen.errno} (${stderrOpen.message})`)
    }
    return {
      fd: stderrOpen?.kind === 'fd' ? stderrOpen.fd : undefined,
      fallback: this.packaged ? 'ignore' : 'inherit',
    }
  }

  /** spawn 参数装配（packaged/dev 两形态；args 两端同形——差异只在 execPath 与 cwd）。 */
  private holderSpawnSpec(bundle: string): { execPath: string; args: string[]; cwd: string } {
    return {
      execPath: this.packaged ? (this.options.execPath ?? process.execPath) : process.execPath,
      args: [bundle, '--socket', this.socketPath, '--pid-file', this.pidFilePath, '--data-dir', this.dataDir],
      cwd: this.packaged ? (this.options.resourcesPath ?? process.resourcesPath) : app.getAppPath(),
    }
  }

  private async start(): Promise<void> {
    mkdirSync(path.dirname(this.pidFilePath), { recursive: true })
    const bundle = this.resolveHolderBundle()
    const env = this.buildHolderEnv()
    const logsDir = path.join(this.dataDir, 'logs')
    const sink = this.resolveStderrSink(logsDir)
    // spawn 同步 throw（参数校验等）时 fd 副本关闭不可达 → main 泄漏无主 fd：spawn 与
    // closeSync 收进同一 try/finally（P6，card-05/3 第三调用点失败注入）。
    let child: ReturnType<typeof spawn>
    try {
      const spec = this.holderSpawnSpec(bundle)
      child = (this.options.spawn ?? spawn)(spec.execPath, spec.args, { cwd: spec.cwd, env, stdio: ['pipe', 'ignore', sink.fd ?? sink.fallback] })
    } finally {
      // spawn 已同步复制 fd 进子进程（成功时）：main 的副本立即关闭（读者唯一性，E3），
      // main 不再持有任何 stderr 读端或 sink。
      if (sink.fd !== undefined) closeSync(sink.fd)
    }
    this.child = child as unknown as ChildProcessWithoutNullStreams
    child.once('error', error => console.error(`[main] holder spawn error: ${error.message}`))
    child.once('exit', code => console.log(`[main] holder exited with code ${code}`))
    await waitForHolderReady(child as unknown as ChildProcessWithoutNullStreams, this.pidFilePath)
    // 就绪后才挂死亡监听（api.md 挂点表）：就绪前退出走 waitForHolderReady 的 reject
    // 路径（不误报 holder lost）。
    this.lostWatch = armSpawnedLost(this.child!, () => this.handleHolderLost('spawned'))
  }

  /**
   * holder 已死事件（E8，G3）：两形态统一入口——接管态 = 生命线 socket close，
   * spawned 态 = child exit。反应 = main 日志一行（F6）+ 清引用 + 调 onHolderLost
   * （main 接线摘 TAIJI_PI_HOLDER_SOCKET，E9；runtime 重试时按 env 直连）。不删
   * pid 文件（交 close() 既有 !isSpawnedRunning 分支的 rmSync 通道）；不自动重启 holder、
   * 不自动重启 runtime（ADR-0190）。
   */
  private handleHolderLost(form: HolderLostForm): void {
    if (this.lostWatch) { this.lostWatch.disarm(); this.lostWatch = null }
    if (form === 'adopted') {
      this.adoptedConnection = null
      mainLogger.error('[main] holder lost form=adopted')
    } else {
      const child = this.child
      this.child = null
      mainLogger.error(`[main] holder lost form=spawned exitCode=${child?.exitCode ?? 'unknown'} signal=${child?.signalCode ?? 'unknown'}`)
    }
    this.options.onHolderLost?.()
  }

  /**
   * 渡口准入分诊（dmg-r2-3）：ok=false 按原因降级，调用方显式回落全量重启支，
   * 不得把降级信号当「执行层不可用」错误抛出阻断安装。'not-stdin-commandable'
   * 覆盖 attach 接管形态（child 恒 null）与 holder 缺位两种形态——stdin 是渡口
   * 唯一合法控制通道，没有 child 就没有可写的控制行。
   */
  async enterFerry(context: { toVersion: string; piBinarySha256?: string }): Promise<EnterFerryOutcome> {
    // 幂等（holder 侧同语义：同 expected 重复注入回 ok）：渡口帧已写出即认为已进渡口，
    // 重复触发回 ok=true 且不重写帧——回降级信号会让调用方误报 fallback=full-restart。
    if (this.ferryEntered) return { ok: true }
    if (!this.isSpawnedRunning) return { ok: false, reason: 'not-stdin-commandable' }
    const frame: EnterFerry = {
      type: 'enter-ferry',
      appVersion: this.options.appVersion ?? app.getVersion(),
      expected: { toAppVersion: context.toVersion, piBinarySha256: context.piBinarySha256 ?? currentPiBinarySha256(this.dataDir) },
    }
    // 写成功才置位：write 返回 false 只表示内核缓冲已满（仍会投递），但同步 throw /
    // 流已销毁表示这一帧根本没出去。此时若把 ferryEntered 置 true，before-quit 会
    // 跳过 holder 收尾——holder 没进渡口却按渡口处理，pi 成了没人管的孤儿（card-01
    // 在途窗口：开关/marker 已亮而动作未完成）。
    const stdin = this.child!.stdin
    if (stdin.destroyed || stdin.writableEnded) return { ok: false, reason: 'stdin-unwritable' }
    try {
      stdin.write(`${JSON.stringify(frame)}\n`)
    } catch (error) {
      mainLogger.warn(`[main] enter-ferry write failed: ${String(error)}`)
      return { ok: false, reason: 'stdin-unwritable' }
    }
    this.ferryEntered = true
    return { ok: true }
  }

  async close(): Promise<void> {
    // 顺序契约（E7，api.md 挂点表）：两分支首动作 disarm——main 自发关闭（restart /
    // before-quit）不得被误判为 holder 死亡。
    this.lostWatch?.disarm()
    this.lostWatch = null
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
    if (!this.isSpawnedRunning) {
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
  }
}

export function currentPiBinarySha256(dataDir = getDataDir()): string {
  const dir = getPiRuntimeCacheDir(dataDir, PI_VERSION)
  const binary = existsSync(dir) ? readdirSync(dir).find(name => /^pi-(darwin|linux|windows)-/.test(name)) : undefined
  if (!binary) return createHash('sha256').update('').digest('hex')
  return createHash('sha256').update(readFileSync(path.join(dir, binary))).digest('hex')
}

/**
 * 启动处置连接的应答帧型全集：hello 的应答（hello-ok）与 attach 的两型应答
 * （attach-ok / attach-rejected）。除此之外 holder 会推送到本连接的都是广播类帧
 * （frames / stderr / exit 等 per-instance 事件），不占请求应答位。
 */
const DISPOSITION_REPLY_TYPES = new Set(['hello-ok', 'attach-ok', 'attach-rejected'])

/**
 * holder socket 请求应答（启动处置专用：hello / attach）。
 *
 * 收口语义（dmg-r1-4）：等待者收任意一型应答帧即 settle，期待与拒绝的分诊交调用方
 * （startup-disposition 的 attach-ok / 拒绝分支）——若按「期待的那个 type」过滤，
 * attach-rejected 不匹配等待者被静默丢弃，await attach() 永不收口，新 main 启动链挂死。
 * 广播类帧丢弃不消费：否则一次 pi 输出广播会把在途 attach 误 settle 成非应答帧，被
 * 调用方误判为身份不符而杀掉健康 holder。socket close/error → 全部 pending 显式
 * reject（失败可见，不无限等待）。
 */
export async function connectHolder(socketPath: string): Promise<HolderConnection> {
  const socket = net.createConnection(socketPath)
  socket.setEncoding('utf8')
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  let buffer = ''
  const pending: Array<{ resolve: (frame: Record<string, unknown>) => void; reject: (error: Error) => void }> = []
  const failPending = (message: string) => {
    const waiters = pending.splice(0)
    for (const waiter of waiters) waiter.reject(new Error(message))
  }
  socket.once('close', () => failPending('holder socket closed'))
  // error 先于 close 到达（RST 形态）也收敛到同一口径：失败信息可操作且两种事件序下一致。
  socket.once('error', error => failPending(`holder socket closed: ${error.message}`))
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>
      } catch (error) {
        // 坏帧不逸出（dmg-r2-6）：JSON.parse 异常从 EventEmitter handler 逸出会成为
        // uncaughtException，当前 data 事件中断、在途 hello/attach 等待者永不 settle。
        // 消费帧边界后跳过坏帧并留痕；等待者仍由 close/error 的 failPending 兜底。
        mainLogger.warn(`[main] holder frame parse failed, skipped: ${String(error)}`)
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        continue
      }
      buffer = buffer.slice(newline + 1)
      if (typeof frame.type === 'string' && DISPOSITION_REPLY_TYPES.has(frame.type)) {
        pending.shift()?.resolve(frame)
      }
      newline = buffer.indexOf('\n')
    }
  })
  const request = (frame: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
    pending.push({ resolve, reject })
    socket.write(`${JSON.stringify(frame)}\n`)
  })
  return {
    socket,
    hello: () => request({ type: 'hello', runtimeId: `main-${process.pid}` }),
    attach: (appVersion, piBinarySha256) => request({ type: 'attach', appVersion, piBinarySha256, mainPid: process.pid }),
    close: () => socket.destroy(),
  }
}

/**
 * 等 pid 文件消失（watch-then-check）：先注册 watch，紧接着复查一次目标态，等待期间
 * 的判定只在每次 change 事件里做。check-then-watch（先查后 watch）会永久丢掉落在
 * 「existsSync 与 watch() 登记之间」同步段窗口内的删除事件（macOS FSEvents 异步起流
 * 窗内同理），Promise 永不 settle（挂死而非慢）；watch-then-check 让「登记前的删除」
 * 被注册后复查立即收口、「登记后的删除」走 change 事件。无任何时间兑底（ADR-0190：
 * 这是事件顺序契约，不是时间问题）。
 */
function waitForFileRemoval(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const settle = (error?: Error) => {
      if (settled) return
      settled = true
      watcher.close()
      if (error) { reject(error); return }
      resolve()
    }
    const watcher = watch(path.dirname(file), () => {
      if (existsSync(file)) return
      settle()
    })
    watcher.on('error', settle)
    // 注册后立即复查：删除落在登记前的同步段窗口内时，这里直接收口
    if (!existsSync(file)) settle()
  })
}

/**
 * 等 holder 就绪（pid 文件就位，watch-then-check）：形态与 waitForFileRemoval 同——
 * watch 注册后立即复查一次，等待期间的判定只在每次 change 事件里做；child error/exit
 * 是失败侧收口（holder 没写 pid 就死了，不能只等文件事件）。
 */
function waitForHolderReady(child: ChildProcessWithoutNullStreams, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const onError = (error: Error) => settle(() => reject(error))
    const onExit = (code: number | null) => settle(() => reject(new Error(`holder exited before ready: ${code}`)))
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      watcher.close()
      child.off('error', onError)
      child.off('exit', onExit)
      finish()
    }
    const watcher = watch(path.dirname(file), () => {
      if (!existsSync(file)) return
      settle(resolve)
    })
    watcher.on('error', onError)
    child.once('error', onError)
    child.once('exit', onExit)
    // 注册后立即复查：pid 落在登记前的同步段窗口内时，这里直接收口
    if (existsSync(file)) settle(resolve)
  })
}
