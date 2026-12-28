import { describe, expect, it, vi } from 'vitest'
import {
  BRIDGE_ERROR_CODES,
  ChannelRpcError,
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  HOST_BRIDGE_METHODS,
  HOST_BRIDGE_METHOD_POLICIES,
  HOST_BRIDGE_PROTOCOL_VERSION,
  HOST_DIALOG_METHODS,
  callHostBridgeOrFallback,
  canCallHostBridge,
  createNdjsonDecoder,
  decodeBootstrapArg,
  decodeBridgeFrame,
  encodeBootstrapArg,
  encodeBridgeFrame,
  getHostBridgeChannel,
  isHostDialogMethod,
  isBridgeFrame,
  redactBridgeSensitive,
  setHostBridgeChannel,
  type HostBridgeChannel,
} from '../index'

describe('host-bridge frames', () => {
  it('encodes and decodes every frame type, rejects version drift', () => {
    const frames = [
      { v: 1, type: 'hello', connectionId: 'c', runtimeEpoch: 'e', processInstanceId: 'p', ticket: 't' },
      { v: 1, type: 'hello_ok', connectionId: 'c', features: ['artifact'] },
      { v: 1, type: 'call', id: 'i', method: 'artifact.register', params: { a: 1 }, idempotencyKey: 'k' },
      { v: 1, type: 'result', id: 'i', ok: true, value: { x: 1 } },
      { v: 1, type: 'result', id: 'i', ok: false, error: { code: 'not_authorized', message: 'no' } },
      { v: 1, type: 'cancel', id: 'i', reason: 'aborted' },
      { v: 1, type: 'event', stream: 'host.lifecycle', seq: 2, payload: { type: 'handlers_ready' } },
    ] as const
    for (const f of frames) {
      const line = encodeBridgeFrame(f as never)
      expect(decodeBridgeFrame(line)).toEqual(f)
    }
    expect(decodeBridgeFrame(JSON.stringify({ v: 99, type: 'hello_ok', connectionId: 'c', features: [] }))).toBeNull()
    expect(decodeBridgeFrame(JSON.stringify({ v: 1, type: 'call', id: 1, method: 'x' }))).toBeNull()
    expect(decodeBridgeFrame('not json')).toBeNull()
    expect(isBridgeFrame({ v: 1, type: 'result', id: 'i', ok: false, error: { message: 'no' } })).toBe(false)
  })

  it('NDJSON decoder handles split multi-byte UTF-8 and multiple frames per chunk', () => {
    const dec = createNdjsonDecoder()
    const text = `${JSON.stringify({ v: 1, type: 'event', stream: 's', payload: { t: '中文🙂' } })}\n${JSON.stringify({ v: 1, type: 'cancel', id: 'x' })}\n`
    const bytes = Buffer.from(text, 'utf8')
    const out: string[] = []
    for (let i = 0; i < bytes.length; i += 3) out.push(...dec.push(bytes.subarray(i, i + 3)))
    out.push(...dec.flush())
    expect(out).toHaveLength(2)
    expect(JSON.parse(out[0]).payload.t).toBe('中文🙂')
    expect(dec.push('partial').length).toBe(0)
    expect(dec.flush()).toEqual(['partial'])
  })
})

describe('ChannelRpcError', () => {
  it('keeps outcome separate from payload and defaults message', () => {
    const err = new ChannelRpcError({ code: 'transport_closed', message: 'closed', method: 'session.send', requestId: 'r1', outcome: 'unknown', hint: 'retry by idempotency key' })
    expect(err.outcome).toBe('unknown')
    expect(err.toPayload()).toEqual({ code: 'transport_closed', message: 'closed', hint: 'retry by idempotency key' })
    expect(BRIDGE_ERROR_CODES).toContain('delivery_persist_failed')
  })
})

describe('bootstrap codec + redaction', () => {
  it('round-trips payload and redacts ticket', () => {
    const payload = { address: '/tmp/x.sock', runtimeEpoch: 'e', processInstanceId: 'p', ticket: 'secret', kind: 'subagent' as const, rootSessionId: 's', subagentId: 'sa-1', runId: 'r', depth: 1 }
    const arg = encodeBootstrapArg(payload)
    expect(decodeBootstrapArg(arg)).toEqual(payload)
    expect(() => decodeBootstrapArg('')).toThrow()
    expect(() => decodeBootstrapArg(Buffer.from('{"kind":"main"}').toString('base64'))).toThrow()
    const redacted = redactBridgeSensitive({ nested: { ticket: 'secret', keep: 1 }, ticket: 'secret' }) as { nested: { ticket: string; keep: number }; ticket: string }
    expect(redacted.ticket).toBe('[redacted]')
    expect(redacted.nested).toEqual({ ticket: '[redacted]', keep: 1 })
  })
})

describe('method contract map', () => {
  it('covers every method name with a policy and keeps dialog set to true dialogs only', () => {
    for (const m of HOST_BRIDGE_METHODS) {
      expect(HOST_BRIDGE_METHOD_POLICIES[m], m).toBeDefined()
    }
    expect(Object.keys(HOST_BRIDGE_METHOD_POLICIES).sort()).toEqual([...HOST_BRIDGE_METHODS].sort())
    expect(HOST_DIALOG_METHODS).toContain('plan.review')
    expect(HOST_DIALOG_METHODS).toContain('permission.approval')
    expect(HOST_DIALOG_METHODS).toContain('scheduler.create')
    expect(isHostDialogMethod('ui.notify')).toBe(false)
    expect(isHostDialogMethod('gui.widget_set')).toBe(false)
    expect(isHostDialogMethod('canvas.call')).toBe(false)
    expect(isHostDialogMethod('artifact.register')).toBe(false)
    expect(HOST_BRIDGE_METHOD_POLICIES['session.delete'].idempotency).toBe('required')
    expect(HOST_BRIDGE_METHOD_POLICIES['session.list'].allow).toBe('main')
  })
})

describe('channel slot + call-time fallback', () => {
  it('falls back only before any direct frame is sent', async () => {
    delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
    expect(getHostBridgeChannel()).toBeUndefined()
    expect(canCallHostBridge('artifact')).toBe(false)
    const fallback = vi.fn(async () => 'legacy')
    await expect(callHostBridgeOrFallback('artifact', 'artifact.register', {}, fallback)).resolves.toBe('legacy')
    expect(fallback).toHaveBeenCalledTimes(1)

    const call = vi.fn(async () => 'direct')
    const channel: HostBridgeChannel = {
      state: 'ready',
      features: () => ['artifact'],
      call,
      on: () => () => {},
      registerMethod: () => () => {},
    }
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel })
    await expect(callHostBridgeOrFallback('artifact', 'artifact.register', {}, fallback)).resolves.toBe('direct')
    expect(fallback).toHaveBeenCalledTimes(1)
    // 已直发后失败不再回退（禁止双发）
    call.mockRejectedValueOnce(new ChannelRpcError({ code: 'method_not_found', message: 'x', method: 'artifact.register', requestId: '1', outcome: 'answered' }))
    await expect(callHostBridgeOrFallback('artifact', 'artifact.register', {}, fallback)).rejects.toBeInstanceOf(ChannelRpcError)
    expect(fallback).toHaveBeenCalledTimes(1)
    // feature 未声明 → 回退
    await expect(callHostBridgeOrFallback('canvas', 'canvas.call', {}, fallback)).resolves.toBe('legacy')
    expect(fallback).toHaveBeenCalledTimes(2)
    delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
  })

  it('slot version mismatch is ignored (no cross-version sharing)', () => {
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION + 1, channel: { state: 'ready', features: () => [], call: async () => null, on: () => () => {}, registerMethod: () => () => {} } })
    expect(getHostBridgeChannel()).toBeUndefined()
    delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
    expect(HOST_BRIDGE_PROTOCOL_VERSION).toBe(1)
  })
})
