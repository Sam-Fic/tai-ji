/**
 * Host Bridge bootstrap payload 编解码与 sensitive redaction。
 *
 * bootstrap 只经 stdin 内部命令下发（主 pi 由 runtime sendSystemCommand、孙 pi 由
 * pi-subagent-cli 在 spawn 后写入），票据只保存在进程内存：
 * - 不写环境变量 / argv / session JSONL / 普通日志 / renderer WS；
 * - 命令参数与 payload 标记 sensitive，禁止进入日志与错误正文。
 */
import { BRIDGE_SENSITIVE_FIELDS } from './constants'

export type BridgeBootstrapPayload = {
  address: string
  runtimeEpoch: string
  processInstanceId: string
  ticket: string
  /** 主体类型（主 pi = main；孙 pi = subagent） */
  kind: 'main' | 'subagent'
  /** 孙 pi 的 rootSessionId（主 pi 无此字段） */
  rootSessionId?: string
  subagentId?: string
  runId?: string
  depth?: number
}

function isBootstrapRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 必带字符串字段：四键全为字符串。 */
function hasBootstrapRequiredStrings(r: Record<string, unknown>): boolean {
  return (
    typeof r.address === 'string' &&
    typeof r.runtimeEpoch === 'string' &&
    typeof r.processInstanceId === 'string' &&
    typeof r.ticket === 'string'
  )
}

/** kind 主体类型：封闭二值。 */
function hasValidBootstrapKind(r: Record<string, unknown>): boolean {
  return r.kind === 'main' || r.kind === 'subagent'
}

/** 可选字符串字段：undefined 或字符串（rootSessionId / subagentId / runId）。 */
function hasOptionalBootstrapStrings(r: Record<string, unknown>): boolean {
  return (
    (r.rootSessionId === undefined || typeof r.rootSessionId === 'string') &&
    (r.subagentId === undefined || typeof r.subagentId === 'string') &&
    (r.runId === undefined || typeof r.runId === 'string')
  )
}

export function isBridgeBootstrapPayload(v: unknown): v is BridgeBootstrapPayload {
  if (!isBootstrapRecord(v)) return false
  return (
    hasBootstrapRequiredStrings(v) &&
    hasValidBootstrapKind(v) &&
    hasOptionalBootstrapStrings(v) &&
    (v.depth === undefined || typeof v.depth === 'number')
  )
}

/** 编码为内部命令参数：base64(JSON(payload)) 单参（防换行/空白破坏命令 args 解析）。 */
export function encodeBootstrapArg(payload: BridgeBootstrapPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

/** 解码内部命令参数；非法即 throw（bootstrap handler fail-fast）。 */
export function decodeBootstrapArg(arg: string): BridgeBootstrapPayload {
  const encoded = arg.trim()
  if (encoded.length === 0) throw new Error('host bridge bootstrap requires a base64(JSON) argument')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  } catch (error) {
    throw new Error(`host bridge bootstrap payload must be base64(JSON): ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isBridgeBootstrapPayload(parsed)) throw new Error('host bridge bootstrap payload shape invalid')
  return parsed
}

/** 按 key 闭集剥除 sensitive 字段（日志/错误正文/诊断快照前调用）。 */
export function redactBridgeSensitive<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map((v) => redactBridgeSensitive(v)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = (BRIDGE_SENSITIVE_FIELDS as readonly string[]).includes(k) ? '[redacted]' : redactBridgeSensitive(v)
  }
  return out as T
}
