/** @real-impl src/infra/host-bridge/wiring.ts */
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  HOST_BRIDGE_PROTOCOL_VERSION,
  createNdjsonDecoder,
  decodeBootstrapArg,
  decodeBridgeFrame,
  encodeBridgeFrame,
  type BridgeFrame,
} from '@zhushanwen/extension-protocol/host-bridge'
import { createHostBridgeRuntime, type BootstrapTarget, type HostBridgeRuntime } from '../wiring'
import { callPiOrLegacy, setHostBridgeRuntime } from '../dispatch'

type Raw = {
  socket: net.Socket
  frames: BridgeFrame[]
  send(frame: BridgeFrame): void
  next(): Promise<BridgeFrame>
  close(): void
}

function connectRaw(address: string): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: address })
    const dec = createNdjsonDecoder()
    const frames: BridgeFrame[] = []
    const waiters: Array<(f: BridgeFrame) => void> = []
    socket.on('data', (chunk: Buffer) => {
      for (const line of dec.push(chunk)) {
        const f = decodeBridgeFrame(line)
        if (f === null) continue
        const w = waiters.shift()
        if (w !== undefined) w(f)
        else frames.push(f)
      }
    })
    socket.once('connect', () => {
      resolve({
        socket,
        frames,
        send: (frame) => socket.write(encodeBridgeFrame(frame) + '\n'),
        next: () =>
          frames.length > 0
            ? Promise.resolve(frames.shift() as BridgeFrame)
            : new Promise<BridgeFrame>((res) => waiters.push(res)),
        close: () => socket.destroy(),
      })
    })
    socket.once('error', reject)
  })
}

describe('Host Bridge wiring (bootstrap + child bootstrap)', () => {
  let dataDir: string
  let runtime: HostBridgeRuntime
  const sockets: net.Socket[] = []

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taiji-hbw-'))
    runtime = createHostBridgeRuntime({
      dataDir,
      resolveSessionIdOf: () => 'main-session-1',
    })
  })

  afterEach(async () => {
    for (const s of sockets) s.destroy()
    sockets.length = 0
    await runtime.stop()
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function fakeMain(onPrompt: (text: string) => void): BootstrapTarget {
    return {
      getCommands: async () => [{ name: HOST_BRIDGE_BOOTSTRAP_COMMAND }],
      prompt: async (text: string) => {
        onPrompt(text)
        return { ok: true }
      },
    }
  }

  it('skips bootstrap when the internal command is not registered', async () => {
    const target: BootstrapTarget = {
      getCommands: async () => [{ name: 'other' }],
      prompt: async () => {
        throw new Error('prompt must not be called')
      },
    }
    const pid = runtime.attachMain(target)
    expect(pid).not.toBe('')
    await Promise.resolve()
    expect(runtime.processInstanceIdOf(target)).toBe(pid)
  })

  it('issues child bootstrap to the authenticated parent and emits child.ready on hello', async () => {
    await runtime.start()
    let bootstrapArg = ''
    let markPrompted: () => void = () => {}
    const prompted = new Promise<void>((res) => {
      markPrompted = res
    })
    const main = fakeMain((text) => {
      bootstrapArg = text.slice(text.indexOf(' ') + 1)
      markPrompted()
    })
    runtime.attachMain(main)
    await prompted
    expect(bootstrapArg).not.toBe('')

    const payload = decodeBootstrapArg(bootstrapArg)
    const mainSocket = await connectRaw(payload.address)
    sockets.push(mainSocket.socket)
    mainSocket.send({
      v: HOST_BRIDGE_PROTOCOL_VERSION,
      type: 'hello',
      connectionId: 'c-main',
      runtimeEpoch: payload.runtimeEpoch,
      processInstanceId: payload.processInstanceId,
      ticket: payload.ticket,
    })
    const helloOk = await mainSocket.next()
    expect(helloOk.type).toBe('hello_ok')

    // 参数缺失 → invalid_params（业务错误码透传）
    mainSocket.send({
      v: HOST_BRIDGE_PROTOCOL_VERSION,
      type: 'call',
      id: 'req-1',
      method: 'host.issue_child_bootstrap',
      params: {},
    })
    const bad = await mainSocket.next()
    expect(bad.type).toBe('result')
    if (bad.type === 'result') expect(bad.ok).toBe(false)

    mainSocket.send({
      v: HOST_BRIDGE_PROTOCOL_VERSION,
      type: 'call',
      id: 'req-2',
      method: 'host.issue_child_bootstrap',
      params: { subagentId: 'sa-1', runId: 'run-1' },
    })
    const grantFrame = await mainSocket.next()
    expect(grantFrame.type).toBe('result')
    if (grantFrame.type !== 'result' || !grantFrame.ok) throw new Error('grant failed')
    const grant = grantFrame.value as { address: string; runtimeEpoch: string; processInstanceId: string; ticket: string }
    expect(grant.address).toBe(payload.address)

    // 孙 pi 用独立票据 connect + hello → 父连接收到 child.ready 事件
    const childSocket = await connectRaw(grant.address)
    sockets.push(childSocket.socket)
    childSocket.send({
      v: HOST_BRIDGE_PROTOCOL_VERSION,
      type: 'hello',
      connectionId: 'c-child',
      runtimeEpoch: grant.runtimeEpoch,
      processInstanceId: grant.processInstanceId,
      ticket: grant.ticket,
    })
    const childHelloOk = await childSocket.next()
    expect(childHelloOk.type).toBe('hello_ok')

    const event = await mainSocket.next()
    expect(event.type).toBe('event')
    if (event.type === 'event') {
      expect(event.stream).toBe('host.lifecycle')
      expect(event.payload).toEqual({ type: 'child.ready', childProcessInstanceId: grant.processInstanceId })
    }
  })

  it('falls back to legacy until handlers_ready, then calls pi methods over the bridge without double-send', async () => {
    await runtime.start()
    setHostBridgeRuntime(runtime)
    let bootstrapArg = ''
    let markPrompted: () => void = () => {}
    const prompted = new Promise<void>((res) => {
      markPrompted = res
    })
    const main = fakeMain((text) => {
      bootstrapArg = text.slice(text.indexOf(' ') + 1)
      markPrompted()
    })
    runtime.attachMain(main)
    await prompted
    const payload = decodeBootstrapArg(bootstrapArg)
    const mainSocket = await connectRaw(payload.address)
    sockets.push(mainSocket.socket)
    mainSocket.send({
      v: HOST_BRIDGE_PROTOCOL_VERSION,
      type: 'hello',
      connectionId: 'c-main-2',
      runtimeEpoch: payload.runtimeEpoch,
      processInstanceId: payload.processInstanceId,
      ticket: payload.ticket,
    })
    await mainSocket.next()

    let legacyCalls = 0
    const before = await callPiOrLegacy('main-session-1', 'models.refresh', {}, async () => {
      legacyCalls += 1
      return { legacy: true }
    })
    expect(before).toEqual({ legacy: true })
    expect(legacyCalls).toBe(1)

    mainSocket.send({
      v: HOST_BRIDGE_PROTOCOL_VERSION,
      type: 'event',
      stream: 'host.lifecycle',
      payload: { type: 'handlers_ready', sessionId: 'main-session-1', generation: 1 },
    })
    await vi.waitFor(() => expect(runtime.isMainReady('main-session-1')).toBe(true), { interval: 1 })
    const pendingCall = callPiOrLegacy('main-session-1', 'models.refresh', {}, async () => {
      legacyCalls += 1
      return { legacy: true }
    })
    const frame = await mainSocket.next()
    expect(frame.type).toBe('call')
    if (frame.type !== 'call') throw new Error('expected call frame')
    expect(frame.method).toBe('models.refresh')
    mainSocket.send({
      v: HOST_BRIDGE_PROTOCOL_VERSION,
      type: 'result',
      id: frame.id,
      ok: true,
      value: { refreshed: true },
    })
    await expect(pendingCall).resolves.toEqual({ refreshed: true })
    expect(legacyCalls).toBe(1)
    setHostBridgeRuntime(undefined)
  })
})
