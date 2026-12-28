import { afterEach, describe, expect, it } from 'vitest'
import {
  awaitChildBridgeReady,
  subscribeHostLifecycle,
  setHostBridgeChannel,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  type HostBridgeChannel,
  type HostBridgeFeature,
} from '../index'

type Listener = (payload: unknown) => void

function fakeChannel(): { channel: HostBridgeChannel; emit(stream: string, payload: unknown): void } {
  const listeners = new Map<string, Set<Listener>>()
  const channel: HostBridgeChannel = {
    state: 'ready',
    features: (): readonly HostBridgeFeature[] => ['child-bootstrap'],
    call: async () => {
      throw new Error('not used')
    },
    on: (stream, listener) => {
      const set = listeners.get(stream) ?? new Set<Listener>()
      set.add(listener)
      listeners.set(stream, set)
      return () => set.delete(listener)
    },
    registerMethod: () => () => {},
  }
  return {
    channel,
    emit: (stream, payload) => {
      for (const l of listeners.get(stream) ?? []) l(payload)
    },
  }
}

describe('awaitChildBridgeReady (event-driven, no timeout)', () => {
  afterEach(() => {
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeChannel().channel })
  })

  it('settles pending wait on child.ready event', async () => {
    const { channel, emit } = fakeChannel()
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel })
    let settled: unknown
    const pending = awaitChildBridgeReady('child-1').then((s) => {
      settled = s
      return s
    })
    expect(settled).toBeUndefined()
    emit('host.lifecycle', { type: 'child.ready', childProcessInstanceId: 'child-1' })
    await expect(pending).resolves.toEqual({ state: 'ready' })
  })

  it('fails pending wait on child.ready_failed event', async () => {
    const { channel, emit } = fakeChannel()
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel })
    const pending = awaitChildBridgeReady('child-2')
    emit('host.lifecycle', { type: 'child.ready_failed', childProcessInstanceId: 'child-2', reason: 'socket closed' })
    await expect(pending).resolves.toEqual({ state: 'failed', reason: 'socket closed' })
  })

  it('ignores events for other children', async () => {
    const { channel, emit } = fakeChannel()
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel })
    let settled = false
    void awaitChildBridgeReady('child-3').then(() => {
      settled = true
    })
    emit('host.lifecycle', { type: 'child.ready', childProcessInstanceId: 'other' })
    await Promise.resolve()
    expect(settled).toBe(false)
    emit('host.lifecycle', { type: 'child.ready', childProcessInstanceId: 'child-3' })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(true)
  })

  it('rejects not_connected when no channel is installed', async () => {
    ;(globalThis as Record<string | symbol, unknown>)[Symbol.for('taiji.pi-bridge.client')] = undefined
    await expect(awaitChildBridgeReady('child-x')).rejects.toMatchObject({ code: 'not_connected' })
  })
})

describe('child-ready 事实缓存（MF-4① 事件先到不丢）', () => {
  function uniqueId(prefix: string): string {
    return `${prefix}-${Math.random().toString(36).slice(2)}`
  }

  it('child.ready 先于 await 到达（早期订阅已装）→ settlements 命中直接结算', async () => {
    const { channel, emit } = fakeChannel()
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel })
    const id = uniqueId('early')
    // bootstrap connect 后早期订阅（生产 = subscribeHostLifecycle(client)）
    subscribeHostLifecycle(channel)
    emit('host.lifecycle', { type: 'child.ready', childProcessInstanceId: id })
    await expect(awaitChildBridgeReady(id)).resolves.toEqual({ state: 'ready' })
  })

  it('child.ready_failed 先到 → 后续 await 直接失败结算（不永挂）', async () => {
    const { channel, emit } = fakeChannel()
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel })
    const id = uniqueId('failed')
    subscribeHostLifecycle(channel)
    emit('host.lifecycle', { type: 'child.ready_failed', childProcessInstanceId: id, reason: 'replaced' })
    await expect(awaitChildBridgeReady(id)).resolves.toEqual({ state: 'failed', reason: 'replaced' })
  })
})
