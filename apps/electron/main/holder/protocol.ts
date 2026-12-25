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
  /** [HISTORICAL] 退役字段：ack 通道已改标志文件（getHolderFerryAckFlagPath，新 main
   *  attach-ok 后自写，不需要 holder 告知路径），新 main 不再发送本字段；保留为可选
   *  兼容旧式帧/旧测试字面量，holder 侧忽略其值。 */
  ackFifo?: string
}

export type ClientFrame =
  | { type: 'hello'; runtimeId: string }
  | ({ type: 'spawn' } & SpawnRequest)
  | { type: 'resume'; instanceId: number }
  | { type: 'relabel'; instanceId: number; sessionId: string;
     /** relabel 后 tee 的新落点（runtime 按 SSOT 推导；缺省 = 旧实例沿用原 tee 路径——
      *  旧 runtime → 新 holder 的版本窗口内字段缺席，holder 跳过迁移，行为同旧版）。 */
     sessionLogPath?: string }
  | { type: 'ack'; instanceId: number; offset: number }
  | { type: 'checkpoint'; instanceId: number; offset: number }
  | { type: 'stdin'; instanceId: number; data?: string; end?: boolean }
  | { type: 'kill'; instanceId: number }
  | { type: 'attach'; appVersion: string; piBinarySha256: string; mainPid?: number }

export type ServerFrame =
  | { type: 'hello-ok'; holderPid: number; state: HolderState; instances: InstanceSnapshot[];
     /** holder 自报宿主版本（TAIJI_APP_VERSION，活进程事实）：main 侧版本门（
      *  isHolderAdoptable）的事实源。旧 holder 无此字段 = 不可接管（E10/E11）。 */
     holderAppVersion?: string }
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

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string')
}

function isSpawnRequest(value: Record<string, unknown>): value is SpawnRequest & Record<string, unknown> {
  return typeof value.sessionId === 'string'
    && typeof value.cmd === 'string'
    && isStringArray(value.args)
    && typeof value.cwd === 'string'
    && isStringRecord(value.env)
    && typeof value.sessionLogPath === 'string'
    && (value.runtimeId === undefined || typeof value.runtimeId === 'string')
}

function helloFrame(value: Record<string, unknown>): ClientFrame | null {
  const runtimeId = value.runtimeId
  if (typeof runtimeId !== 'string') return null
  return { type: 'hello', runtimeId }
}

function spawnFrame(value: Record<string, unknown>): ClientFrame | null {
  if (!isSpawnRequest(value)) return null
  return { type: 'spawn', sessionId: value.sessionId, cmd: value.cmd, args: value.args,
    cwd: value.cwd, env: value.env, sessionLogPath: value.sessionLogPath, runtimeId: value.runtimeId }
}

function relabelFrame(value: Record<string, unknown>): ClientFrame | null {
  const instanceId = value.instanceId
  const sessionId = value.sessionId
  if (typeof instanceId !== 'number' || typeof sessionId !== 'string') return null
  if (value.sessionLogPath !== undefined && typeof value.sessionLogPath !== 'string') return null
  return { type: 'relabel', instanceId, sessionId, sessionLogPath: value.sessionLogPath as string | undefined }
}

// resume / kill（同形：仅 instanceId）；ack / checkpoint（instanceId + offset）按帧类型
// 参数化生成同构 guard，帧 type 字段取表键（与原 if 分支的 t === 键值逐一对应）。
function instanceIdFrame(type: 'resume' | 'kill') {
  return (value: Record<string, unknown>): ClientFrame | null => {
    const instanceId = value.instanceId
    if (typeof instanceId !== 'number') return null
    return { type, instanceId }
  }
}

function offsetFrame(type: 'ack' | 'checkpoint') {
  return (value: Record<string, unknown>): ClientFrame | null => {
    const instanceId = value.instanceId
    const offset = value.offset
    if (typeof instanceId !== 'number' || typeof offset !== 'number') return null
    return { type, instanceId, offset }
  }
}

function stdinFrame(value: Record<string, unknown>): ClientFrame | null {
  const instanceId = value.instanceId
  if (typeof instanceId !== 'number') return null
  if (value.data !== undefined && typeof value.data !== 'string') return null
  if (value.end !== undefined && typeof value.end !== 'boolean') return null
  return { type: 'stdin', instanceId, data: value.data as string | undefined, end: value.end as boolean | undefined }
}

function attachFrame(value: Record<string, unknown>): ClientFrame | null {
  const appVersion = value.appVersion
  const piBinarySha256 = value.piBinarySha256
  if (typeof appVersion !== 'string' || typeof piBinarySha256 !== 'string') return null
  if (value.mainPid !== undefined && typeof value.mainPid !== 'number') return null
  return { type: 'attach', appVersion, piBinarySha256, mainPid: value.mainPid as number | undefined }
}

// 表驱动分发：键即帧 type，guard 负责该类型的字段校验与构造（Map 防原型键越权）。
const clientFrameGuards = new Map<string, (value: Record<string, unknown>) => ClientFrame | null>([
  ['hello', helloFrame],
  ['spawn', spawnFrame],
  ['resume', instanceIdFrame('resume')],
  ['kill', instanceIdFrame('kill')],
  ['relabel', relabelFrame],
  ['ack', offsetFrame('ack')],
  ['checkpoint', offsetFrame('checkpoint')],
  ['stdin', stdinFrame],
  ['attach', attachFrame],
])

export function parseClientFrame(line: string): ClientFrame | null {
  let value: unknown
  try { value = JSON.parse(line) } catch { return null }
  if (!isRecord(value) || typeof value.type !== 'string') return null
  const guard = clientFrameGuards.get(value.type)
  return guard === undefined ? null : guard(value)
}

export function parseEnterFerry(line: string): EnterFerry | null {
  let value: unknown
  try { value = JSON.parse(line) } catch { return null }
  if (!isRecord(value) || value.type !== 'enter-ferry' || typeof value.appVersion !== 'string'
    || !isFerryExpected(value.expected)) return null
  // ackFifo 是退役字段（见 EnterFerry 注）：在场与否、值形态均不参与校验，不回传。
  return { type: 'enter-ferry', appVersion: value.appVersion, expected: value.expected }
}
