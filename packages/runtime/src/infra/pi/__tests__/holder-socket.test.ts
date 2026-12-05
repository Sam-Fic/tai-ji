/**
 * HolderSocket 单测（runtime ← holder 的 socket 客户端层）。
 *
 * 被测缺口：本文件整个 socket 层（connect 握手 / send 前置与写路径 / next 即时匹配与
 * pending 队列 / consume LF 分帧与畸形帧 / error 帧两路 / close 语义 / 意外断连 fatal /
 * requiredAddress / listHolderInstances / 模块级 fatal handler）此前零覆盖。
 *
 * 形态：同进程 fake holder server（helpers/fake-holder-server.ts，UDS 回环）+ 事件断言，
 * 无 sleep 盲等、无真实挂钟窗（waitFor 仅作帧到达的跨 tick 轮询）。
 *
 * 运行：cd packages/runtime && npx vitest run src/infra/pi/__tests__/holder-socket.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Socket } from 'node:net'
import {
  HolderSocket,
  holderFatal,
  listHolderInstances,
  setHolderFatalHandler,
  type HolderFrame,
} from '../holder-socket.js'
import { startFakeHolder, waitFor, type FakeHolderServer } from './helpers/fake-holder-server.js'

let server: FakeHolderServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
  vi.unstubAllEnvs()
  setHolderFatalHandler(undefined)
})

function makeSocket(onFrame: (frame: HolderFrame) => void = () => {}, onFatal: (error: Error) => void = () => {}): HolderSocket {
  if (!server) throw new Error('fake holder server not started')
  return new HolderSocket(server.socketPath, onFrame, onFatal)
}

describe('HolderSocket.requiredAddress', () => {
  it('env 缺失 → 抛 HOLDER_SOCKET_UNAVAILABLE（带恢复指引）；env 在场 → 返回地址', () => {
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
    expect(() => HolderSocket.requiredAddress()).toThrow('HOLDER_SOCKET_UNAVAILABLE: TAIJI_PI_HOLDER_SOCKET is not set')

    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '/tmp/holder.sock')
    expect(HolderSocket.requiredAddress()).toBe('/tmp/holder.sock')
  })
})

describe('HolderSocket connect/send/next（握手与帧收发）', () => {
  it('connect 完成 hello 握手：发 hello{runtimeId}，以 hello-ok 应答收尾', async () => {
    server = await startFakeHolder()
    const holder = makeSocket()
    const hello = await holder.connect('rt-1')
    expect(hello.type).toBe('hello-ok')
    expect(hello.holderPid).toBe(31337)
    expect(hello.state).toBe('normal')
    expect(hello.instances).toEqual([])
    expect(server.allFrames()[0]).toEqual({ type: 'hello', runtimeId: 'rt-1' })
    holder.close()
  })

  it('send 写帧到 holder；未连接 / close 后 send 抛 HOLDER_SOCKET_UNAVAILABLE', async () => {
    server = await startFakeHolder()
    // 未连接即 send：前置检查拦截
    const cold = makeSocket()
    expect(() => cold.send({ type: 'ack', instanceId: 1, offset: 0 })).toThrow('HOLDER_SOCKET_UNAVAILABLE: holder socket is not connected')

    const holder = makeSocket()
    await holder.connect('rt-2')
    holder.send({ type: 'ack', instanceId: 1, offset: 12 })
    await waitFor(() => server!.allFrames().some((f) => f.type === 'ack'))
    expect(server.allFrames().find((f) => f.type === 'ack')).toEqual({ type: 'ack', instanceId: 1, offset: 12 })

    // close（intentional）后 socket 已毁：send 走 destroyed 分支抛错，且 close 不触发 fatal
    const fatalSpy = vi.fn()
    holder.onFatal = fatalSpy
    holder.close()
    expect(() => holder.send({ type: 'ack', instanceId: 1, offset: 13 })).toThrow('HOLDER_SOCKET_UNAVAILABLE')
    expect(fatalSpy).not.toHaveBeenCalled()
  })

  it('next：非匹配帧入缓冲并回调 onFrame；匹配帧即时返回；后续到达帧唤醒 pending waiter', async () => {
    server = await startFakeHolder()
    const seenFrames: HolderFrame[] = []
    const holder = makeSocket((frame) => seenFrames.push(frame))
    await holder.connect('rt-3')

    // 非匹配帧（无 pending waiter）：入 frames 缓冲 + onFrame 回调
    server!.push(0, { type: 'paused', instanceId: 1, bufferedBytes: 7 })
    await waitFor(() => seenFrames.length > 0)
    expect(seenFrames[0]).toMatchObject({ type: 'paused', bufferedBytes: 7 })
    // 未命中缓冲的 waiter 进 pending 队列（本用例不满足条件，保持等待即可）
    holder.next(() => false)

    // 缓冲命中：next 即时返回已缓冲帧
    const buffered = await holder.next((f) => f.type === 'paused')
    expect(buffered).toMatchObject({ type: 'paused', bufferedBytes: 7 })

    // pending 唤醒：先挂 waiter，帧后到
    const pending = holder.next((f) => f.type === 'resumed')
    server!.push(0, { type: 'resumed', instanceId: 1 })
    expect(await pending).toMatchObject({ type: 'resumed' })
    holder.close()
  })

  it('帧被切在任意字节边界仍完整解析（consume 的 LF 分帧循环）', async () => {
    server = await startFakeHolder({ muteHello: true })
    const holder = makeSocket()
    const connecting = holder.connect('rt-4')
    // hello 帧发出后（pending waiter 已注册）再手工推 hello-ok：先推半帧，再补齐 + 追加一帧
    await waitFor(() => server!.allFrames().some((f) => f.type === 'hello'))
    const helloOk = JSON.stringify({ type: 'hello-ok', holderPid: 7, state: 'normal', instances: [] }) + '\n'
    server!.pushRaw(0, helloOk.slice(0, 9))
    // 两段写入必须作为两个 chunk 到达：同步连写会被内核合并成一个 chunk（同 sendBuffers
    // gapMs 先例），此处用一拍间隔保证真切片——测的是分帧重组不是时序，非盲等。
    await new Promise((r) => setTimeout(r, 25))
    server!.pushRaw(0, helloOk.slice(9) + JSON.stringify({ type: 'resumed', instanceId: 1 }) + '\n')
    const hello = await connecting
    expect(hello.holderPid).toBe(7)
    expect(await holder.next((f) => f.type === 'resumed')).toMatchObject({ type: 'resumed' })
    holder.close()
  })
})

describe('HolderSocket 失败路径（fatal 语义）', () => {
  it('holder 意外断连：pending waiter 被拒 + onFatal（holder socket closed）；intentional close 不触发', async () => {
    server = await startFakeHolder()
    const fatalSpy = vi.fn()
    const holder = makeSocket(() => {}, fatalSpy)
    await holder.connect('rt-5')
    const pending = holder.next((f) => f.type === 'resumed')
    server!.killConnection(0)
    await expect(pending).rejects.toThrow('HOLDER_SOCKET_UNAVAILABLE: holder socket closed')
    await waitFor(() => fatalSpy.mock.calls.length > 0)
    expect(String(fatalSpy.mock.calls[0]?.[0])).toContain('holder socket closed')
    holder.close()
  })

  it('畸形行（非 JSON）：fail(malformed holder frame) 上报 onFatal，不再投递后续帧', async () => {
    server = await startFakeHolder()
    const fatalSpy = vi.fn()
    const holder = makeSocket(() => {}, fatalSpy)
    await holder.connect('rt-6')
    server!.pushRaw(0, '{not-valid-json\n')
    await waitFor(() => fatalSpy.mock.calls.length > 0)
    expect(String(fatalSpy.mock.calls[0]?.[0])).toContain('malformed holder frame')
    holder.close()
  })

  it('error 帧：有 pending waiter → 精确 reject（code: message）；无 waiter → 走 fatal', async () => {
    server = await startFakeHolder()
    // 有 waiter：pending 被 error 帧拒绝，携带 code + message
    const holderA = makeSocket()
    await holderA.connect('rt-7a')
    const pending = holderA.next((f) => f.type === 'resumed')
    server!.push(0, { type: 'error', code: 'E_HOLDER', message: 'instance gone' })
    await expect(pending).rejects.toThrow('E_HOLDER: instance gone')
    holderA.close()

    // 无 waiter：error 帧进 fail → onFatal
    const fatalSpy = vi.fn()
    const holderB = makeSocket(() => {}, fatalSpy)
    await holderB.connect('rt-7b')
    server!.push(1, { type: 'error', code: 'E_HOLDER', message: 'fatal path' })
    await waitFor(() => fatalSpy.mock.calls.length > 0)
    expect((fatalSpy.mock.calls[0]?.[0] as Error).message).toBe('E_HOLDER: fatal path')
    holderB.close()
  })

  it('模块级 fatal handler：holderFatal 转发 setHolderFatalHandler 注册的处理器，卸载后 no-op', () => {
    const handled: Error[] = []
    setHolderFatalHandler((error) => handled.push(error))
    holderFatal(new Error('relay-1'))
    expect(handled.map((e) => e.message)).toEqual(['relay-1'])

    setHolderFatalHandler(undefined)
    expect(() => holderFatal(new Error('relay-2'))).not.toThrow()
    expect(handled).toHaveLength(1)
  })

  it('socket 写失败：send 抛错并同步走 fail（waiter 拒绝 + onFatal）', async () => {
    server = await startFakeHolder()
    const fatalSpy = vi.fn()
    const holder = makeSocket(() => {}, fatalSpy)
    await holder.connect('rt-8')
    const pending = holder.next((f) => f.type === 'resumed')
    const holderInternal = holder as unknown as { socket: Socket | null }
    const realSocket = holderInternal.socket
    holderInternal.socket = { destroyed: false, write: () => { throw new Error('EPIPE from holder') } } as unknown as Socket
    expect(() => holder.send({ type: 'ack', instanceId: 1, offset: 0 })).toThrow('EPIPE from holder')
    await expect(pending).rejects.toThrow('EPIPE from holder')
    expect(fatalSpy).toHaveBeenCalledTimes(1)
    holderInternal.socket = realSocket
    holder.close()
  })
})

describe('listHolderInstances（一次性查询通道）', () => {
  it('env 在场：连接 → hello-ok.instances；env 缺失：requiredAddress 抛错', async () => {
    server = await startFakeHolder({
      instances: [{ instanceId: 3, sessionId: 's3', pid: 33, checkpoint: 0, head: 0, paused: false, attached: false }],
    })
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', server.socketPath)
    const instances = await listHolderInstances('rt-9')
    expect(instances).toHaveLength(1)
    expect(instances[0]).toMatchObject({ instanceId: 3, sessionId: 's3' })
    await waitFor(() => server!.allFrames().some((f) => f.type === 'hello'))
    await server!.close()
    server = null

    // env 缺失（stub 空串）：查询前置即失败，不触碰 socket
    vi.stubEnv('TAIJI_PI_HOLDER_SOCKET', '')
    await expect(listHolderInstances('rt-9')).rejects.toThrow('TAIJI_PI_HOLDER_SOCKET is not set')
  })
})
