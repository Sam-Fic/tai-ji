import { execFileSync } from 'node:child_process'
import * as constants from 'node:constants'
import { openSync, readFileSync, writeSync, closeSync } from 'node:fs'
import type net from 'node:net'
import type { FerryRejectionReason } from './protocol.js'
import { buildOutboundChildEnv } from '@taiji/shared'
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
  kill?: (pid: number) => void
  onRejected?: (reason: string) => void
  notifyRejected?: (reason: string) => void
  onAttached?: (connection: HolderConnection) => void
}

export async function disposeHolderAtStartup(deps: StartupDispositionDeps): Promise<'fresh' | 'attached' | 'stale-killed'> {
  let pidFile: HolderPidFile
  try { pidFile = JSON.parse(readFileSync(deps.pidFilePath, 'utf8')) as HolderPidFile } catch { return 'fresh' }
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
  const identity = (deps.processIdentity ?? processIdentity)(Number(hello.holderPid))
  if (!identity.includes('pi-holder/index.cjs')) throw new Error(`holder identity gate failed pid=${String(hello.holderPid)}`)
  const closed = new Promise<void>(resolve => connection.socket.once('close', () => resolve()))
  const kill = deps.kill ?? (pid => process.kill(pid, 'SIGKILL'))
  for (const instance of Array.isArray(pidFile.instances) ? pidFile.instances : []) kill(Number(instance.pid))
  kill(Number(hello.holderPid))
  await closed
}

function readUpdateCredential(file: string, version: string): boolean {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { status?: unknown; version?: unknown }
    return value.status === 'done' && value.version === version
  } catch { return false }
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

