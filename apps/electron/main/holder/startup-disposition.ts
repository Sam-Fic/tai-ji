import { execFileSync } from 'node:child_process'
import * as constants from 'node:constants'
import { closeSync, openSync, writeSync } from 'node:fs'
import type net from 'node:net'
import type { FerryRejectionReason } from './protocol.js'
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
  ackFifo: string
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
    const credential = readUpdateCredential(deps.updateResultPath, deps.appVersion)
    if (hello.state === 'ferry' && credential) {
      const reply = await connection.attach(deps.appVersion, deps.piBinarySha256)
      if (reply.type === 'attach-ok') {
        attached = true
        deps.onAttached?.(connection)
        writeFerryAck(deps.ackFifo)
        return 'attached'
      }
      const reason = String(reply.reason ?? 'holder-state') as FerryRejectionReason
      deps.onRejected?.(reason)
      deps.notifyRejected?.(reason)
    } else {
      const reason = hello.state === 'ferry' ? 'no-update-credential' : 'holder-state'
      deps.onRejected?.(reason)
      deps.notifyRejected?.(reason)
    }
    await killStaleHolder(deps, connection, pidFile, hello)
    return 'stale-killed'
  } finally { if (!attached) connection.close() }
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

export function writeFerryAck(fifo: string): void {
  let fd: number
  try { fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENXIO' || (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try { writeSync(fd, 'attached\n') } finally { closeSync(fd) }
}
