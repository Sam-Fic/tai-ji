import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type net from 'node:net'
import type { FerryRejectionReason } from './protocol.js'
import { isHolderAdoptable } from './adoptable-version.js'
import { buildOutboundChildEnv } from '@taiji/shared'
import { readRegularFileText } from '../utils/read-regular-file.js'
import type { HolderPidFile } from './pid-file.js'

export interface HolderConnection { // oe-exempt:20261201:framework:holder 协议/组合根契约，单实现是当前进程本体形态
  socket: net.Socket
  hello(): Promise<Record<string, unknown>>
  attach(appVersion: string, piBinarySha256: string): Promise<Record<string, unknown>>
  close(): void
}

export interface StartupDispositionDeps { // oe-exempt:20261201:framework:holder 协议/组合根契约，单实现是当前进程本体形态
  pidFilePath: string
  socketPath: string
  appVersion: string
  piBinarySha256: string
  updateResultPath: string
  /** 「attach 完成」持久化标志文件（mac 升级脚本 S5b 轮读；替代 FIFO 单发）。 */
  ackFlagPath: string
  /** ack 写失败留痕目标（updater.log；缺省落 stderr，单测注入免留盘）。 */
  updaterLogPath?: string
  connect: (socketPath: string) => Promise<HolderConnection>
  processIdentity?: (pid: number) => string
  /** 进程父 pid（归属校验用；缺省走 ps）。 */
  parentPidOf?: (pid: number) => number
  kill?: (pid: number) => void
  onRejected?: (reason: string) => void
  notifyRejected?: (reason: string) => void
  onAttached?: (connection: HolderConnection) => void
  onIdentityRejected?: (detail: string) => void
}

export async function disposeHolderAtStartup(deps: StartupDispositionDeps): Promise<'fresh' | 'attached' | 'stale-killed'> {
  const pidFileText = readRegularFileText(deps.pidFilePath, { label: 'pid-file' })
  if (pidFileText === undefined) return 'fresh'
  let pidFile: HolderPidFile
  try { pidFile = JSON.parse(pidFileText) as HolderPidFile } catch { return 'fresh' }
  let connection: HolderConnection
  try { connection = await deps.connect(deps.socketPath) } catch { return 'fresh' }
  let attached = false
  try {
    const hello = await connection.hello()
    // 版本门（E14，G5 过渡窗）：hello 之后、attach 之前——旧 holder（无守卫 A 与文件
    // stderr）接管后必崩，不达标不接管。拒绝走既有 killStaleHolder 链（身份门 + 归属
    // 门 + SIGKILL + 等 socket close），零新 kill 路径；ack 标志不写（attach 未发生）。
    if (!isHolderAdoptable(hello.holderAppVersion)) {
      return await rejectAndKill(deps, connection, pidFile, hello, 'holder-version-unsupported')
    }
    const credential = readUpdateCredential(deps.updateResultPath, deps.appVersion)
    if (hello.state === 'ferry' && credential) {
      const reply = await connection.attach(deps.appVersion, deps.piBinarySha256)
      if (reply.type === 'attach-ok') {
        attached = true
        deps.onAttached?.(connection)
        writeFerryAck(deps.ackFlagPath, deps.updaterLogPath)
        return 'attached'
      }
      const reason = String(reply.reason ?? 'holder-state') as FerryRejectionReason
      return await rejectAndKill(deps, connection, pidFile, hello, reason)
    }
    const reason = hello.state === 'ferry' ? 'no-update-credential' : 'holder-state'
    return await rejectAndKill(deps, connection, pidFile, hello, reason)
  } finally { if (!attached) connection.close() }
}

/** 拒绝接管：先上报原因，再走既有 killStaleHolder 链（身份门 + 归属门 + SIGKILL + 等 socket close）。 */
async function rejectAndKill(
  deps: StartupDispositionDeps,
  connection: HolderConnection,
  pidFile: HolderPidFile,
  hello: Record<string, unknown>,
  reason: string,
): Promise<'stale-killed'> {
  deps.onRejected?.(reason)
  deps.notifyRejected?.(reason)
  await killStaleHolder(deps, connection, pidFile, hello)
  return 'stale-killed'
}

async function killStaleHolder(
  deps: StartupDispositionDeps,
  connection: HolderConnection,
  pidFile: HolderPidFile,
  hello: Record<string, unknown>,
): Promise<void> {
  const identityOf = deps.processIdentity ?? processIdentity
  const holderPid = Number(hello.holderPid)
  if (!identityOf(holderPid).includes('pi-holder/index.cjs')) throw new Error(`holder identity gate failed pid=${String(holderPid)}`)
  const closed = new Promise<void>(resolve => connection.socket.once('close', () => resolve()))
  const kill = deps.kill ?? (pid => process.kill(pid, 'SIGKILL'))
  for (const instance of Array.isArray(pidFile.instances) ? pidFile.instances : []) {
    // pid 文件只是连接提示，不是真值源：instances 里的 pid 可被同用户改写（P8）。
    // 逐个过身份门——只有确实是 pi 进程（`--mode rpc` 或 pi 二进制名）的目标才杀，
    // 否则记录拒绝并跳过，绝不把文件内容直接当 kill 目标。
    const pid = Number(instance.pid)
    if (!piIdentityHolds(identityOf, pid)) {
      deps.onIdentityRejected?.(`pid=${pid}`)
      process.stderr.write(`[holder] COMPAT_STALE_PID_IDENTITY_REJECTED pid=${pid}\n`)
      continue
    }
    // 归属门：pi 的父必须是这个 holder。`--mode rpc` 是 taiji spawn 的**所有** pi 的
    // 共同特征（G3-C8-2），只查 argv 会把别的 dataDir / 别的实例的 pi 当成本 holder 的
    // 子进程杀掉。pid 文件可伪造，但 fork 关系伪造不了。
    const parent = (deps.parentPidOf ?? parentPidOf)(pid)
    if (parent !== holderPid) {
      deps.onIdentityRejected?.(`pid=${pid}:parent=${parent}`)
      process.stderr.write(`[holder] COMPAT_STALE_PID_OWNERSHIP_REJECTED pid=${pid} parent=${parent} holder=${holderPid}\n`)
      continue
    }
    kill(pid)
  }
  kill(holderPid)
  await closed
}

/** pi 进程身份门：与 reap-orphan-pi 同判据族——argv 含 `--mode rpc` 或可执行名是 pi 二进制。 */
function piIdentityHolds(identityOf: (pid: number) => string, pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  let command: string
  try { command = identityOf(pid) } catch { return false }
  if (command.trim() === '') return false
  return command.includes('--mode rpc') || /(?:^|[/\\])(?:pi|pi-windows-x64\.exe)(?:$|['"\s])/.test(command)
}

function readUpdateCredential(file: string, version: string): boolean {
  const text = readRegularFileText(file, { label: 'update-result' })
  if (text === undefined) return false
  try {
    const value = JSON.parse(text) as { status?: unknown; version?: unknown }
    return value.status === 'done' && value.version === version
  } catch { return false }
}

function parentPidOf(pid: number): number {
  const value = execFileSync('ps', ['-p', String(pid), '-o', 'ppid='], { encoding: 'utf8', env: buildOutboundChildEnv({ parentEnv: process.env }) })
  return Number(value.trim())
}

function processIdentity(pid: number): string {
  return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', env: buildOutboundChildEnv({ parentEnv: process.env }) })
}

/**
 * 把「attach 完成」事实持久化为文件标志（tmp + rename 原子写）：mac 升级脚本 S5b 轮读该
 * 标志替代 FIFO 单发。FIFO 写有 ENXIO/ENOENT 竞态（脚本尚未 mkfifo / 尚未开读端时单发
 * 丢失且无重试，attach 已完成而脚本永远等下去）；标志文件晚到也能被轮询看到，没有
 * 「写早了」形态。写失败落 updater.log 留痕（脚本等不到 ack 时这是唯一排查证据），不静默。
 */
export function writeFerryAck(flagPath: string, logPath?: string): void {
  try {
    mkdirSync(dirname(flagPath), { recursive: true })
    const tmp = `${flagPath}.tmp-${process.pid}`
    writeFileSync(tmp, `${new Date().toISOString()} attached\n`, { mode: 0o600 })
    renameSync(tmp, flagPath)
  } catch (error) {
    const message = `[${new Date().toISOString()}] ferry-ack write failed: ${error instanceof Error ? error.message : String(error)}\n`
    if (logPath !== undefined) {
      try { appendFileSync(logPath, message) } catch { process.stderr.write(message) }
      return
    }
    process.stderr.write(message)
  }
}
