/** @real-impl src/transport/connection-manager.ts */
/**
 * handler-settings 集成门控段（gated 真实进程层 / 真实 IO；源：connection-broker-bundle.test.ts
 * connection-manager.stop 节，原位于 handler-settings.test.ts 尾部，P6 混合文件拆分迁出）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request as httpRequest, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, type WebSocket as WsType } from 'ws';
import { ConnectionManager } from '../connection-manager.js';
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../test-guard/integration-gate.ts';

const TOKEN = 'test-token'


/** stop() 必须在该上界内 resolve：正常路径毫秒级；修复前该用例挂死（无上界可满足）。 */
const STOP_DEADLINE_MS = 5_000


interface Harness { // oe-exempt:20261224:test:fixture interface for connection-manager.stop real-socket test
  port: number
  conn: ConnectionManager
  httpServer: HttpServer
}


async function startHarness(): Promise<Harness> {
  // ConnectionManager 自建 httpServer + wss（同生产构造路径），port 0 = 随机空闲端口。
  const conn = new ConnectionManager(0, {
    onConnect: () => {},
    onMessage: async () => {},
    sendError: () => {},
  }, TOKEN)
  await conn.start()
  // httpServer 是 private（生产 API 不暴露），测试经类型透视取真实端口与连接计数断言范围。
  const httpServer = (conn as unknown as { httpServer: HttpServer }).httpServer
  const addr = httpServer.address() as AddressInfo | null
  if (!addr) throw new Error('httpServer has no address after start()')
  return { port: addr.port, conn, httpServer }
}


/** 建立并完成 auth 握手的客户端连接（模拟 renderer）。 */
async function connectAndAuth(port: number): Promise<WsType> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  await new Promise<void>((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })
  const authResult = new Promise<boolean>((resolve, reject) => {
    ws.once('message', (data) => {
      try {
        const msg_m2 = JSON.parse(String(data)) as {
          type: string
          payload?: { ok?: boolean; runtimeId?: string | null }
        }
        if (msg_m2.type !== 'auth.result') {
          reject(new Error(`expected auth.result, got ${msg_m2.type}`))
          return
        }
        // auth 应答实例标识回传（connection-datasync-ssot §6.1）：本 harness 未注入
        // runtimeId → 缺省 null 形态（缺失容忍，不 fail-closed——对照 token）。
        expect(msg_m2.payload).toMatchObject({ ok: true, runtimeId: null })
        resolve(msg_m2.payload?.ok === true)
      } catch (e) { reject(e) }
    })
  })
  ws.send(JSON.stringify({ type: 'auth', payload: { token: TOKEN } }))
  expect(await authResult).toBe(true)
  return ws
}


function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`${label} did not resolve within ${STOP_DEADLINE_MS}ms (hang regression)`)), STOP_DEADLINE_MS).unref()
    }),
  ])
}


// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('connection-broker-bundle', () => {
// 集成门控（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）：本节真端口
//（startHarness 起真 ConnectionManager + connectAndAuth 真 WebSocket auth / keep-alive
// HTTP 连接），同批机械合并产物惯例只包 describe 顶层、不动内部结构——门关整节 skip，
// 门开真跑。
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `connection-manager.stop${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
describe('ConnectionManager.stop() — 连接在途时必须 resolve（挂死回归）', () => {
  let harness: Harness
  const openedClients: WsType[] = []

  beforeEach(async () => {
    harness = await startHarness()
  })

  afterEach(() => {
    // 测试内建 stop 断言服务端已关；客户端 socket 兜底 terminate（已死则 no-op）。
    for (const ws of openedClients.reverse()) ws.terminate()
    openedClients.length = 0
  })

  it('resolves while an authed WS client is still connected (the hang scenario)', async () => {
    // 修复前：authed 连接保持 → httpServer.close 回调永不触发 → stop 永不 resolve。
    const ws = await connectAndAuth(harness.port)
    openedClients.push(ws)
    expect(harness.conn.clients.size).toBe(1)
    await withDeadline(harness.conn.stop(), 'stop() with authed client')
    // stop 后服务端连接池清空（客户端被服务端关闭触发 handleClose）。
    await vi.waitFor(() => { expect(harness.conn.clients.size).toBe(0) }, { interval: 1 })
  })

  it('resolves while an idle keep-alive HTTP connection is open', async () => {
    // 模拟 main 侧 liveness 探针：/health 响应完成后连接保持（node:http 默认 agent 带 keep-alive 头）。
    const done = new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: harness.port, path: '/health' }, (res) => {
        res.resume()
        res.on('end', resolve)
      })
      req.on('error', reject)
      req.end()
    })
    await withDeadline(done, '/health request')
    await withDeadline(harness.conn.stop(), 'stop() with keep-alive connection')
  })
})
});
});
