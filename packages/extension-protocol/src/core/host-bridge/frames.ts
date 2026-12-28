/**
 * Host Bridge NDJSON 帧协议：类型 + 运行时 guard + 流式解码器。
 *
 * 规则（设计 §9.1）：
 * - 双向都用 call/result；id 用 UUID 支持同连接多并发；
 * - cancel 在接收端映射到 AbortController；
 * - 无 ping/heartbeat/hello timeout/任务超时（ADR-0190）；
 * - UTF-8 跨 chunk 用 TextDecoder streaming 解码（不按字节切分）；
 * - 每连接一个出站 FIFO（见 outbound-queue），已受理帧绝不重写。
 */
import { HOST_BRIDGE_PROTOCOL_VERSION } from './constants'
import { isBridgeErrorPayload, type BridgeErrorPayload } from './errors'

export type BridgeHelloFrame = {
  v: number
  type: 'hello'
  connectionId: string
  runtimeEpoch: string
  processInstanceId: string
  ticket: string
}

export type BridgeHelloOkFrame = {
  v: number
  type: 'hello_ok'
  connectionId: string
  features: string[]
}

export type BridgeCallFrame = {
  v: number
  type: 'call'
  id: string
  method: string
  params: unknown
  idempotencyKey?: string
}

export type BridgeResultFrame =
  | { v: number; type: 'result'; id: string; ok: true; value: unknown }
  | { v: number; type: 'result'; id: string; ok: false; error: BridgeErrorPayload }

export type BridgeCancelFrame = {
  v: number
  type: 'cancel'
  id: string
  reason?: string
}

export type BridgeEventFrame = {
  v: number
  type: 'event'
  stream: string
  seq?: number
  payload: unknown
}

export type BridgeFrame =
  | BridgeHelloFrame
  | BridgeHelloOkFrame
  | BridgeCallFrame
  | BridgeResultFrame
  | BridgeCancelFrame
  | BridgeEventFrame

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string')
}

/** 运行时 guard：一帧是否合法（version 必须等于当前协议版本）。 */
export function isBridgeFrame(v: unknown): v is BridgeFrame {
  if (!isRecord(v)) return false
  if (v.v !== HOST_BRIDGE_PROTOCOL_VERSION) return false
  switch (v.type) {
    case 'hello':
      return (
        typeof v.connectionId === 'string' &&
        typeof v.runtimeEpoch === 'string' &&
        typeof v.processInstanceId === 'string' &&
        typeof v.ticket === 'string'
      )
    case 'hello_ok':
      return typeof v.connectionId === 'string' && isStringArray(v.features)
    case 'call':
      return (
        typeof v.id === 'string' &&
        typeof v.method === 'string' &&
        (v.idempotencyKey === undefined || typeof v.idempotencyKey === 'string')
      )
    case 'result':
      if (typeof v.id !== 'string' || typeof v.ok !== 'boolean') return false
      return v.ok === true ? 'value' in v : isBridgeErrorPayload(v.error)
    case 'cancel':
      return typeof v.id === 'string' && (v.reason === undefined || typeof v.reason === 'string')
    case 'event':
      return (
        typeof v.stream === 'string' &&
        (v.seq === undefined || typeof v.seq === 'number') &&
        'payload' in v
      )
    default:
      return false
  }
}

export function encodeBridgeFrame(frame: BridgeFrame): string {
  return JSON.stringify(frame)
}

/** 单行解码：非法 JSON / guard 不过返回 null（调用方留痕并忽略，不抛）。 */
export function decodeBridgeFrame(line: string): BridgeFrame | null {
  const trimmed = line.trim()
  if (trimmed.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  return isBridgeFrame(parsed) ? parsed : null
}

/**
 * NDJSON 流式解码器：喂入任意切分的 Buffer/string chunk，吐出完整行。
 * 使用 TextDecoder streaming 模式处理跨 chunk 多字节 UTF-8。
 */
export type NdjsonDecoder = {
  push(chunk: Uint8Array | string): string[]
  flush(): string[]
}

export function createNdjsonDecoder(): NdjsonDecoder {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  return {
    push(chunk: Uint8Array | string): string[] {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      return lines
    },
    flush(): string[] {
      buffer += decoder.decode()
      const rest = buffer
      buffer = ''
      return rest.length > 0 ? [rest] : []
    },
  }
}
