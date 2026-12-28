import { describe, expect, it, vi } from 'vitest'
import {
  BRIDGE_ERROR_CODES,
  ChannelRpcError,
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  HOST_BRIDGE_FEATURES,
  HOST_BRIDGE_METHODS,
  HOST_BRIDGE_METHOD_POLICIES,
  HOST_BRIDGE_PROTOCOL_VERSION,
  HOST_DIALOG_METHODS,
  PI_TO_RUNTIME_METHODS,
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
    expect(isHostDialogMethod('canvas.call')).toBe(false)
    expect(isHostDialogMethod('artifact.register')).toBe(false)
    expect(HOST_BRIDGE_METHOD_POLICIES['session.delete'].idempotency).toBe('required')
    expect(HOST_BRIDGE_METHOD_POLICIES['session.list'].allow).toBe('main')
  })

  // MF-9 宪法：方向维度闭集完整性 + 无实现无调用方的方法不入词表（收窄裁决 MF-8）。
  it('labels every method with a direction and keeps pi-to-runtime closed set consistent', () => {
    for (const m of HOST_BRIDGE_METHODS) {
      const policy = HOST_BRIDGE_METHOD_POLICIES[m]
      expect(['pi-to-runtime', 'runtime-to-pi'], m).toContain(policy.direction)
    }
    // pi-to-runtime 闭集 ⊆ 词表，且由 direction 过滤精确派生
    expect(PI_TO_RUNTIME_METHODS.every((m) => (HOST_BRIDGE_METHODS as readonly string[]).includes(m))).toBe(true)
    const runtimeToPi = HOST_BRIDGE_METHODS.filter((m) => HOST_BRIDGE_METHOD_POLICIES[m].direction === 'runtime-to-pi')
    expect([...PI_TO_RUNTIME_METHODS, ...runtimeToPi].sort()).toEqual([...HOST_BRIDGE_METHODS].sort())
    // 反向方法闭集（pi 侧注册面 = host-bridge registerMethod + deferred providers；
    // runtime 只发起调用，方向逐个核查过实际消费方）
    expect(runtimeToPi.sort()).toEqual([
      'background.reconcile',
      'context.compact',
      'models.refresh',
      'plan.abort',
      'session.inject_custom_message',
      'session.navigate_tree',
      'subagent.model_set',
      'system_prompt.get_current',
      'workflow.control',
    ])
    // 收窄裁决（MF-8）：零实现零调用方的方法不入词表（后续按需重进，须同批带实现与调用方）
    const narrowed = ['subagent.cancel', 'subagent.message', 'subagent.start', 'subagent_log.report', 'ui.notify', 'gui.widget_set']
    const policyKeys = Object.keys(HOST_BRIDGE_METHOD_POLICIES)
    for (const m of narrowed) {
      expect(policyKeys, m).not.toContain(m)
      expect(HOST_BRIDGE_METHODS as readonly string[], m).not.toContain(m)
    }
    // host.issue_child_bootstrap 是 pi → runtime（pi 调 runtime 签发子票据，runtime wiring 注册）
    expect(HOST_BRIDGE_METHOD_POLICIES['host.issue_child_bootstrap'].direction).toBe('pi-to-runtime')
  })

  it('exposes no feature without a method referencing it', () => {
    const referenced = new Set(HOST_BRIDGE_METHODS.map((m) => HOST_BRIDGE_METHOD_POLICIES[m].feature))
    for (const f of HOST_BRIDGE_FEATURES) {
      expect(referenced.has(f), `feature "${f}" has no referencing method`).toBe(true)
    }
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
