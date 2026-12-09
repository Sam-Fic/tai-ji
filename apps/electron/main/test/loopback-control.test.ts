/**
 * loopback-control 单测（desktop-remote-connect M2 E11）：main 回环控制连接的一次性
 * 发帧等 ack 客户端，mock server 侧真 ws 协议驱动。
 *
 * 覆盖：
 * - happy path：auth 握手（含 hostInfo 形态）→ 发帧 → ack { ok:true, bound } 原样返回
 * - ack ok:false：detail 原样透传（调用方凭它回写开关文件）
 * - auth 后 initial state 广播先行（非目标帧）被跳过，ack 仍按 id 命中
 * - server 无回执先断：closed 分类抛出
 * - ack 载荷畸形（缺 ok/bound）：protocol-error 抛出
 *
 * Mock 策略：真 WebSocketServer 起在 port 0（loopback，零 fs 零 electron 依赖，legacy 池
 * 默认档可跑）；server 侧行为逐用例注入。
 *
 * 运行：cd apps/electron && pnpm run test:main（legacy 池收集 main/test/**）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AddressInfo, Server } from 'node:http'
import { createServer } from 'node:http'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import { REMOTE_PROTOCOL_VERSION, REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, REMOTE_REMOTE_ACCESS_FRAME_TYPE } from '@taiji/shared'
import { sendRuntimeRemoteAccessFrame } from '../remote-link/loopback-control.js'

const TOKEN = 'f'.repeat(64)

/** server 侧 hostInfo（handshakeOnce 校验的完整形态）。 */
function fakeHostInfo(): Record<string, unknown> {
  return {
    hostname: 'test-host',
    platform: 'darwin',
    osVersion: '24.0.0',
    appVersion: '9.9.9-test',
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    runtimeId: 'test-runtime-id',
    startedAt: Date.now() - 1000,
    uptime: 1,
  }
}

interface ServerBehavior { // oe-exempt:20261212:test:mock server 行为注入桩（逐用例变化的测试夹具，非抽象接口）
  /** auth 成功后、收 rebind 帧前推送的杂帧（广播先行形态）。 */
  broadcastBeforeAck?: unknown
  /** rebind 帧的应答（ack 载荷或 null = 不回执直接断开）。 */
  ackPayload: Record<string, unknown> | null
}

const openedServers: Server[] = []

async function startMockServer(behavior: ServerBehavior): Promise<number> {
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', (data: RawData) => {
      const frame = JSON.parse(String(data)) as { type: string; id?: string }
      if (frame.type === 'auth') {
        ws.send(JSON.stringify({ type: 'auth.result', payload: { ok: true, runtimeId: 'test-runtime-id', hostInfo: fakeHostInfo() } }))
        return
      }
      if (frame.type === REMOTE_REMOTE_ACCESS_FRAME_TYPE) {
        if (behavior.broadcastBeforeAck !== undefined) {
          ws.send(JSON.stringify(behavior.broadcastBeforeAck))
        }
        if (behavior.ackPayload !== null) {
          ws.send(JSON.stringify({ type: REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, id: frame.id, payload: behavior.ackPayload }))
        } else {
          ws.close()
        }
      }
    })
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  openedServers.push(httpServer)
  return (httpServer.address() as AddressInfo).port
}

describe('loopback-control（M2 E11 回环控制连接）', () => {
  beforeEach(() => {
    openedServers.length = 0
  })

  afterEach(async () => {
    for (const server of openedServers.reverse()) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      wssCleanup()
    }
    openedServers.length = 0
  })

  /** server 侧 wss 引用登记（close httpServer 即随 wss 释放；此处仅显式占位防 lint 未用告警）。 */
  function wssCleanup(): void { /* httpServer.close 已覆盖 */ }

  it('happy path：ack ok:true bound=lan 原样返回', async () => {
    const port = await startMockServer({ ackPayload: { ok: true, bound: 'lan' } })
    const ack = await sendRuntimeRemoteAccessFrame(port, TOKEN, true)
    expect(ack).toEqual({ ok: true, bound: 'lan' })
  })

  it('ack ok:false：detail 原样透传（不吞 server 侧失败原因）', async () => {
    const port = await startMockServer({ ackPayload: { ok: false, bound: 'lan', detail: 'listen failed: EACCES' } })
    const ack = await sendRuntimeRemoteAccessFrame(port, TOKEN, true)
    expect(ack).toEqual({ ok: false, bound: 'lan', detail: 'listen failed: EACCES' })
  })

  it('auth 后广播先行：非目标帧被跳过，ack 仍按 id 命中', async () => {
    const port = await startMockServer({
      broadcastBeforeAck: { type: 'session.snapshot', payload: { sessionId: 's1' } },
      ackPayload: { ok: true, bound: 'loopback' },
    })
    const ack = await sendRuntimeRemoteAccessFrame(port, TOKEN, false)
    expect(ack).toEqual({ ok: true, bound: 'loopback' })
  })

  it('server 无回执先断开：closed 分类抛出', async () => {
    const port = await startMockServer({ ackPayload: null })
    await expect(sendRuntimeRemoteAccessFrame(port, TOKEN, true)).rejects.toThrow(/关闭了控制连接/)
  })

  it('ack 载荷畸形（缺 bound）：protocol-error 抛出', async () => {
    const port = await startMockServer({ ackPayload: { ok: true } })
    await expect(sendRuntimeRemoteAccessFrame(port, TOKEN, true)).rejects.toThrow(/载荷形态异常/)
  })

  it('端口不可达（runtime 未运行）：连接层失败抛出（R3 帧不可达形态）', async () => {
    // port 0 没有监听者：连接即拒（ECONNREFUSED 族）
    await expect(sendRuntimeRemoteAccessFrame(0, TOKEN, true)).rejects.toThrow()
  })
})
