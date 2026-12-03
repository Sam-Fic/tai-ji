const BYTES_PER_KIB = 1024
const DEFAULT_BUFFER_MIB = 64
export const HOLDER_BUFFER_MAX_BYTES = DEFAULT_BUFFER_MIB * BYTES_PER_KIB * BYTES_PER_KIB
export const HOLDER_BATCH_MAX_BYTES = BYTES_PER_KIB * BYTES_PER_KIB
export const STDERR_TAIL_MAX_BYTES = 1_000_000

export type HolderState = 'normal' | 'ferry' | 'shutting-down'
export type FerryRejectionReason = 'version-mismatch' | 'sha-mismatch' | 'holder-state'

export interface InstanceSnapshot { // oe-exempt:20261201:framework:holder 协议数据契约，单实现是当前进程本体形态
  instanceId: number
  sessionId: string
  /** relabel 前的历史 sessionId（create 路径 tempId → 真实 id 的窗口内仍可命中）。 */
  aliases?: string[]
  pid: number
  spawnedAt: number
  checkpoint: number
  head: number
  paused: boolean
  attached: boolean
}

export interface SpawnRequest { // oe-exempt:20261201:framework:holder 协议数据契约，单实现是当前进程本体形态
  sessionId: string
  cmd: string
  args: string[]
  cwd: string
  env: Record<string, string>
  sessionLogPath: string
  runtimeId?: string
}

export interface FerryExpected { // oe-exempt:20261201:framework:holder 协议数据契约，单实现是当前进程本体形态
  toAppVersion: string
  piBinarySha256: string
}

export interface EnterFerry { // oe-exempt:20261201:framework:holder 协议数据契约，单实现是当前进程本体形态
  type: 'enter-ferry'
  appVersion: string
  expected: FerryExpected
  ackFifo: string
}

export type ClientFrame =
  | { type: 'hello'; runtimeId: string }
  | ({ type: 'spawn' } & SpawnRequest)
  | { type: 'resume'; instanceId: number }
  | { type: 'relabel'; instanceId: number; sessionId: string }
  | { type: 'ack'; instanceId: number; offset: number }
  | { type: 'checkpoint'; instanceId: number; offset: number }
  | { type: 'stdin'; instanceId: number; data?: string; end?: boolean }
  | { type: 'kill'; instanceId: number }
  | { type: 'attach'; appVersion: string; piBinarySha256: string; mainPid?: number }

export type ServerFrame =
  | { type: 'hello-ok'; holderPid: number; state: HolderState; instances: InstanceSnapshot[] }
  | { type: 'spawned'; instanceId: number; sessionId: string; pid: number }
  | { type: 'frames'; instanceId: number; from: number; to: number; lines: string[]; partial?: boolean }
  | { type: 'paused'; instanceId: number; bufferedBytes: number }
  | { type: 'resumed'; instanceId: number }
  | { type: 'detached'; instanceId: number }
  | { type: 'stderr'; instanceId: number; text: string; truncated: boolean }
  | { type: 'exit'; instanceId: number; code: number | null; signal: NodeJS.Signals | null; stderrTail: string }
  | { type: 'error'; code: string; message: string; instanceId?: number }
  | { type: 'attach-ok'; instances: InstanceSnapshot[] }
  | { type: 'attach-rejected'; reason: FerryRejectionReason }

export interface FrameSink { // oe-exempt:20261201:framework:holder 输出端口，真实实现为 socket 连接
  send(frame: ServerFrame): void
}

export interface RuntimeConnection extends FrameSink { // oe-exempt:20261201:framework:holder 连接端口，真实实现为 socket 连接
  runtimeId?: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isFerryExpected(value: unknown): value is FerryExpected {
  return isRecord(value)
    && typeof value.toAppVersion === 'string'
    && typeof value.piBinarySha256 === 'string'
    && /^[a-f0-9]{64}$/.test(value.piBinarySha256)
}

export function parseClientFrame(line: string): ClientFrame | null {
  let value: unknown
  try { value = JSON.parse(line) } catch { return null }
  if (!isRecord(value) || typeof value.type !== 'string') return null
  const t = value.type
  if (t === 'hello' && typeof value.runtimeId === 'string') return { type: t, runtimeId: value.runtimeId }
  if (t === 'spawn' && typeof value.sessionId === 'string' && typeof value.cmd === 'string'
    && Array.isArray(value.args) && value.args.every(a => typeof a === 'string')
    && typeof value.cwd === 'string' && isRecord(value.env)
    && Object.values(value.env).every(v => typeof v === 'string')
    && typeof value.sessionLogPath === 'string'
    && (value.runtimeId === undefined || typeof value.runtimeId === 'string')) {
    return { type: t, sessionId: value.sessionId, cmd: value.cmd, args: value.args,
      cwd: value.cwd, env: value.env as Record<string, string>, sessionLogPath: value.sessionLogPath,
      runtimeId: value.runtimeId as string | undefined }
  }
  if ((t === 'resume' || t === 'kill') && typeof value.instanceId === 'number') return { type: t, instanceId: value.instanceId }
  if (t === 'relabel' && typeof value.instanceId === 'number' && typeof value.sessionId === 'string') {
    return { type: t, instanceId: value.instanceId, sessionId: value.sessionId }
  }
  if ((t === 'ack' || t === 'checkpoint') && typeof value.instanceId === 'number' && typeof value.offset === 'number') {
    return { type: t, instanceId: value.instanceId, offset: value.offset }
  }
  if (t === 'stdin' && typeof value.instanceId === 'number'
    && (value.data === undefined || typeof value.data === 'string')
    && (value.end === undefined || typeof value.end === 'boolean')) {
    return { type: t, instanceId: value.instanceId, data: value.data as string | undefined, end: value.end as boolean | undefined }
  }
  if (t === 'attach' && typeof value.appVersion === 'string' && typeof value.piBinarySha256 === 'string'
    && (value.mainPid === undefined || typeof value.mainPid === 'number')) {
    return { type: t, appVersion: value.appVersion, piBinarySha256: value.piBinarySha256, mainPid: value.mainPid as number | undefined }
  }
  return null
}

export function parseEnterFerry(line: string): EnterFerry | null {
  let value: unknown
  try { value = JSON.parse(line) } catch { return null }
  if (!isRecord(value) || value.type !== 'enter-ferry' || typeof value.appVersion !== 'string'
    || !isFerryExpected(value.expected) || typeof value.ackFifo !== 'string') return null
  return { type: 'enter-ferry', appVersion: value.appVersion, expected: value.expected, ackFifo: value.ackFifo }
}
