/**
 * RuntimeServer 产物域接线单测（remote-host-parity E2/E3/E4/E5）——vi.mock ConnectionManager
 * 捕获构造回调（onMessage / onDisconnect），不经真实 socket 驱动 server 侧接线：
 *
 * - artifact.ticket 消息 → 中央路由表 → ArtifactMessageHandler → issueTicket 收到 server
 *   分配的连接标识（artifactConnectionIdOf WeakMap get-or-create，'artifact-conn-N'）；
 * - ws 断开 → onDisconnect → revokeConnection（与签发同 key——两侧同标识契约）；
 *   新连接分配新序号；
 * - setArtifactHttpHandler → ConnectionManager.setArtifactHandler 透传（组合根回填）；
 * - artifact 未注入（存量测试装配形态）→ artifact.ticket 落 unknown_type。
 *
 * ConnectionManager 仅 mock 构造（捕获回调 + 记录 setArtifactHandler），其余导出
 * （WS_OPEN 等）经 importOriginal 保留原实现——server 组装链照真跑（setServices 四阶段）。
 * 运行：cd packages/runtime && npx vitest run test/server-artifact-wiring.test.ts
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ClientMessage } from '@taiji/shared'

const captured = vi.hoisted(() => ({
  callbacks: null as null | {
    onMessage: (msg: unknown, ws: unknown) => Promise<void>
    onDisconnect: (ws: unknown) => void
  },
  instances: [] as Array<{ setArtifactHandler: ReturnType<typeof vi.fn> }>,
}))

vi.mock('../src/transport/connection-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/transport/connection-manager.js')>()
  class MockConnectionManager {
    setArtifactHandler: ReturnType<typeof vi.fn>
    constructor(
      _port: number,
      // 捕获边界：只声明本测试消费的两个回调，多余成员（onConnect/sendError）结构上兼容
      callbacks: { onMessage: (msg: unknown, ws: unknown) => Promise<void>; onDisconnect: (ws: unknown) => void },
      _authToken: unknown,
      _options: unknown,
    ) {
      captured.callbacks = callbacks
      this.setArtifactHandler = vi.fn()
      captured.instances.push(this)
    }
  }
  return { ...actual, ConnectionManager: MockConnectionManager }
})

import { RuntimeServer } from '../src/transport/server.js'

const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

function ticketMsg(id = 'm1'): ClientMessage {
  return { type: 'artifact.ticket', id, payload: { sessionId: SID } } as unknown as ClientMessage
}

/** fake ws：readyState=1（OPEN）让 broker.send 走真实序列化路径，send 收 JSON 帧 */
function fakeWs() {
  return { readyState: 1, send: vi.fn() }
}

/** 最小装配：setServices 真跑（assignServices → broker → handlers → routes），artifact 可选 */
function makeWiredServer(artifact?: { issueTicket: ReturnType<typeof vi.fn>; revokeConnection: ReturnType<typeof vi.fn> }) {
  const sessionMock = { setOnSessionDestroyed: vi.fn(), setOnPlanAborted: vi.fn() }
  const server = new RuntimeServer(0, '/tmp/taiji-server-artifact-wiring-test', null)
  server.setServices(sessionMock as never, {} as never, {} as never, { artifact: artifact as never })
  return { server, callbacks: captured.callbacks! }
}

describe('RuntimeServer 产物域接线（remote-host-parity E2-E5）', () => {
  beforeEach(() => {
    captured.instances.length = 0
    captured.callbacks = null
  })

  it('artifact.ticket 消息 → 路由到 ArtifactMessageHandler，连接标识 get-or-create 分配', async () => {
    const artifactService = {
      issueTicket: vi.fn(() => ({ ticket: 'tkt-1', expiresAt: 999 })),
      revokeConnection: vi.fn(),
    }
    const { callbacks } = makeWiredServer(artifactService)
    const ws = fakeWs()
    await callbacks.onMessage(ticketMsg(), ws)
    expect(artifactService.issueTicket).toHaveBeenCalledExactlyOnceWith(SID, 'artifact-conn-1')
    // 真实 broker 出站帧（reply 契约端到端）
    expect(ws.send).toHaveBeenCalledTimes(1)
    const frame = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string) as { type: string; payload: Record<string, unknown> }
    expect(frame.type).toBe('artifact.ticket:result')
    expect(frame.payload).toEqual({ ticket: 'tkt-1', expiresAt: 999 })
  })

  it('onDisconnect → revokeConnection 收与签发同 key 的连接标识；新连接分配新序号', async () => {
    const artifactService = {
      issueTicket: vi.fn(() => ({ ticket: 'tkt-1', expiresAt: 999 })),
      revokeConnection: vi.fn(),
    }
    const { callbacks } = makeWiredServer(artifactService)
    const ws1 = fakeWs()
    // 签发段：ws1 首次见 → seq 1
    await callbacks.onMessage(ticketMsg(), ws1)
    expect(artifactService.issueTicket).toHaveBeenCalledWith(SID, 'artifact-conn-1')
    // 断开段：同 ws 撤销同 key（WeakMap 命中，不产生新序号）
    callbacks.onDisconnect(ws1)
    expect(artifactService.revokeConnection).toHaveBeenCalledExactlyOnceWith('artifact-conn-1')
    // 新连接：seq 递增，撤销收新标识
    const ws2 = fakeWs()
    callbacks.onDisconnect(ws2)
    expect(artifactService.revokeConnection).toHaveBeenLastCalledWith('artifact-conn-2')
    expect(artifactService.revokeConnection).toHaveBeenCalledTimes(2)
  })

  it('setArtifactHttpHandler → ConnectionManager.setArtifactHandler 透传（组合根回填通道）', () => {
    const { server } = makeWiredServer()
    const handler = vi.fn()
    server.setArtifactHttpHandler(handler)
    const cm = captured.instances.at(-1)!
    expect(cm.setArtifactHandler).toHaveBeenCalledExactlyOnceWith(handler)
  })

  it('artifact 未注入（存量测试装配）→ artifact.ticket 落 unknown_type', async () => {
    const { callbacks } = makeWiredServer()
    const ws = fakeWs()
    await callbacks.onMessage(ticketMsg(), ws)
    const frame = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string) as { type: string; payload: { code?: string } }
    expect(frame.payload.code).toBe('unknown_type')
  })
})
