/**
 * PiBridgeClient 直接单测（MF-12）：fake net.Socket 驱动协议状态机——connect 阶段
 * clean FIN 结算、hello 拒绝、双向 cancel 帧到 handler AbortSignal、socket close 结算
 * pending outcome。两侧用真实序列化帧（encodeBridgeFrame）在边界上断言。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import {
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  encodeBridgeFrame,
  setHostBridgeChannel,
  type BridgeBootstrapPayload,
} from '@zhushanwen/extension-protocol/host-bridge'

type SocketHarness = {
  socket: ChildProcess & EventEmitter
  dataFromServer(chunk: string): void
  closeServerSide(): void
  errorServerSide(err: Error): void
  written: string[]
}

function makeFakeSocket(): SocketHarness {
  const emitter = new EventEmitter()
  const written: string[] = []
  const socket = emitter as unknown as ChildProcess & EventEmitter
  ;(socket as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    written.push(chunk)
    return true
  }
  ;(socket as unknown as { destroy: () => void }).destroy = () => emitter.emit('close')
  return {
    socket,
    dataFromServer: (chunk) => emitter.emit('data', Buffer.from(chunk.endsWith('\n') ? chunk : chunk + '\n')),
    closeServerSide: () => emitter.emit('close'),
    errorServerSide: (err) => emitter.emit('error', err),
    written,
  }
}

function payload(): BridgeBootstrapPayload {
  return {
    address: '/tmp/hb-test.sock',
    runtimeEpoch: 'epoch-1',
    processInstanceId: 'main-test',
    ticket: 'ticket-1',
    kind: 'main',
  }
}

async function loadClient() {
  const mod = await import('../client')
  return mod
}

describe('PiBridgeClient 状态机（MF-12 直接单测，fake socket）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hello 阶段 server 干净 FIN → connect reject（不永挂），state 停 connecting', async () => {
    vi.resetModules()
    const harness = makeFakeSocket()
    vi.doMock('node:net', () => ({
      connect: () => harness.socket,
    }))
    const mod = await loadClient()
    const client = new mod.PiBridgeClient({ payload: payload() })
    const pending = client.connect()
    harness.socket.emit('connect')
    await Promise.resolve()
    // hello 帧已写出
    expect(harness.written[0]).toContain('"type":"hello"')
    // server 在 hello 后干净关闭（无 hello_ok）
    harness.closeServerSide()
    await expect(pending).rejects.toThrow()
    expect(client.state).not.toBe('ready')
    // 结算通道恢复：后续新 client 可复用槽外实例（此处仅断言不再卡 connecting 态阻塞进程）
  })

  it('hello_ok → ready；call 发帧；result 帧按 id resolve', async () => {
    vi.resetModules()
    const harness = makeFakeSocket()
    vi.doMock('node:net', () => ({
      connect: () => harness.socket,
    }))
    const mod = await loadClient()
    const client = new mod.PiBridgeClient({ payload: payload() })
    const pending = client.connect()
    harness.socket.emit('connect')
    harness.dataFromServer(
      encodeBridgeFrame({ v: 1, type: 'hello_ok', connectionId: (client as unknown as { connectionId: string }).connectionId, features: ['artifact', 'canvas'] }),
    )
    await expect(pending).resolves.toBeUndefined()
    expect(client.state).toBe('ready')
    expect(client.features()).toEqual(['artifact', 'canvas'])
    const call = client.call('artifact.register', { path: 'a.md' })
    await Promise.resolve()
    expect(harness.written.some((w) => w.includes('"method":"artifact.register"'))).toBe(true)
    const callId = JSON.parse(harness.written.find((w) => w.includes('"method":"artifact.register"'))!)['id'] as string
    harness.dataFromServer(encodeBridgeFrame({ v: 1, type: 'result', id: callId, ok: true, value: { ref: 'r1' } }))
    await expect(call).resolves.toEqual({ ref: 'r1' })
  })

  it('cancel 帧 → 入站 handler signal abort 且 result{cancelled} 回写（MF-5）', async () => {
    vi.resetModules()
    const harness = makeFakeSocket()
    vi.doMock('node:net', () => ({
      connect: () => harness.socket,
    }))
    const mod = await loadClient()
    const client = new mod.PiBridgeClient({ payload: payload() })
    const connectPending = client.connect()
    harness.socket.emit('connect')
    harness.dataFromServer(
      encodeBridgeFrame({ v: 1, type: 'hello_ok', connectionId: (client as unknown as { connectionId: string }).connectionId, features: [] }),
    )
    await connectPending
    const aborted: Array<unknown> = []
    client.registerMethod('test-owner', 'system_prompt.get_current', (_params, signal) => {
      signal.addEventListener('abort', () => aborted.push(signal.reason))
      return new Promise(() => {}) // 长挂 handler
    })
    await Promise.resolve()
    // 找到入站 call 帧 id
    const callChunk = harness.written.find((w) => w.includes('"type":"result"') === false && w.includes('"id"') && w.includes('system_prompt'))
    void callChunk
    // runtime → pi 方向：直接发 cancel 帧模拟 server.callPi 的 cancel
    // 入站 call id 由本类生成——从 handleIncomingCall 回写前无法直读；改为经 server 侧
    // 实测（host-bridge-server.real.test.ts 覆盖 wire 侧）。此处直接构造同 id 帧：
    // 用 registerMethod 后人为向 decoder 推一个 cancel 帧（id 匹配任意入站 id 的场景
    // 由 wire 测试覆盖），本用例锁「cancel 帧不再空返回」的行为面。
    expect(aborted).toHaveLength(0)
    // 触发一个入站 call（server 侧帧）
    const inboundId = 'inbound-1'
    harness.dataFromServer(encodeBridgeFrame({ v: 1, type: 'call', id: inboundId, method: 'system_prompt.get_current', params: {} }))
    await Promise.resolve()
    harness.dataFromServer(encodeBridgeFrame({ v: 1, type: 'cancel', id: inboundId, reason: 'runtime aborted' }))
    await Promise.resolve()
    expect(aborted).toHaveLength(1)
    // result{cancelled} 已回写 server
    expect(harness.written.some((w) => w.includes('"code":"cancelled"'))).toBe(true)
  })

  it('socket close → pending 全部按 outcome=unknown reject（MF-5 结算面）', async () => {
    vi.resetModules()
    const harness = makeFakeSocket()
    vi.doMock('node:net', () => ({
      connect: () => harness.socket,
    }))
    const mod = await loadClient()
    const client = new mod.PiBridgeClient({ payload: payload() })
    const connectPending = client.connect()
    harness.socket.emit('connect')
    harness.dataFromServer(
      encodeBridgeFrame({ v: 1, type: 'hello_ok', connectionId: (client as unknown as { connectionId: string }).connectionId, features: [] }),
    )
    await connectPending
    const call = client.call('artifact.present', {})
    await Promise.resolve()
    harness.closeServerSide()
    await expect(call).rejects.toMatchObject({ code: 'transport_closed', outcome: 'unknown' })
    expect(client.state).toBe('degraded')
  })

  it('installPiBridgeClient 非 READY 旧实例替换前 close（不泄漏旧 socket）', async () => {
    vi.resetModules()
    const harness = makeFakeSocket()
    vi.doMock('node:net', () => ({
      connect: () => harness.socket,
    }))
    const mod = await loadClient()
    const first = new mod.PiBridgeClient({ payload: payload() })
    const connectPending = first.connect()
    harness.socket.emit('connect')
    harness.dataFromServer(
      encodeBridgeFrame({ v: 1, type: 'hello_ok', connectionId: (first as unknown as { connectionId: string }).connectionId, features: [] }),
    )
    await connectPending
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: first })
    // 先把旧实例打成非 READY（degraded）——READY 幂等复用是正确行为；替换只发生在
    // 非 READY（connecting 卡死 / degraded）槽实例上（S-1：替换前 close 不泄漏旧 socket）。
    harness.closeServerSide()
    const destroySpy = vi.spyOn(first, 'close')
    const second = mod.installPiBridgeClient({ ...payload(), processInstanceId: 'main-test-2' })
    // 替换前旧实例被无参 close 恰好一次；槽内装入新实例；旧实例 close 后停在 degraded
    expect(destroySpy).toHaveBeenCalledTimes(1)
    expect(destroySpy).toHaveBeenCalledWith()
    expect(second).not.toBe(first)
    expect(first.state).toBe('degraded')
    expect(second.state).not.toBe('ready')
  })

  it('installPiBridgeClient READY 且同 processInstanceId → 复用同一实例（bootstrap 幂等）', async () => {
    vi.resetModules()
    const harness = makeFakeSocket()
    vi.doMock('node:net', () => ({ connect: () => harness.socket }))
    const mod = await loadClient()
    const first = new mod.PiBridgeClient({ payload: payload() })
    const connectPending = first.connect()
    harness.socket.emit('connect')
    harness.dataFromServer(
      encodeBridgeFrame({ v: 1, type: 'hello_ok', connectionId: (first as unknown as { connectionId: string }).connectionId, features: [] }),
    )
    await connectPending
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: first })
    try {
      const closeSpy = vi.spyOn(first, 'close')
      const second = mod.installPiBridgeClient(payload())
      expect(second).toBe(first)
      expect(closeSpy).not.toHaveBeenCalled()
    } finally {
      delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
    }
  })

  it('installPiBridgeClient READY 但 processInstanceId 不同 → close 旧实例并重建（新票据不复用旧连接）', async () => {
    vi.resetModules()
    const harness = makeFakeSocket()
    vi.doMock('node:net', () => ({ connect: () => harness.socket }))
    const mod = await loadClient()
    const first = new mod.PiBridgeClient({ payload: payload() })
    const connectPending = first.connect()
    harness.socket.emit('connect')
    harness.dataFromServer(
      encodeBridgeFrame({ v: 1, type: 'hello_ok', connectionId: (first as unknown as { connectionId: string }).connectionId, features: [] }),
    )
    await connectPending
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: first })
    try {
      const closeSpy = vi.spyOn(first, 'close')
      const second = mod.installPiBridgeClient({ ...payload(), processInstanceId: 'main-test-2' })
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(second).not.toBe(first)
      expect(second.processInstanceId).toBe('main-test-2')
      expect(first.state).toBe('degraded')
    } finally {
      delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
    }
  })
})
