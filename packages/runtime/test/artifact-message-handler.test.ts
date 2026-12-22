/**
 * ArtifactMessageHandler 路由单测（remote-host-parity E5）——内存纯逻辑（mock ctx，无 ws 实体）。
 *
 * 覆盖 artifact-message-handler 全部可执行行：
 * - artifact.ticket 成功 → reply 'artifact.ticket:result' {ticket, expiresAt}，issueTicket
 *   收 (sessionId, connectionIdOf(ws))——连接标识由 ctx 分配器供给（server.ts 单点）；
 * - ArtifactTicketError → error envelope（code = invalid_session / not_found，
 *   api.md Wire 帧错误码；sessionId 透传 details）；
 * - 非预期异常 → fallback code 'artifact_failed'。
 *
 * 模板：session-message-handler.test.ts（cap 收集 + mock ctx）。
 * 运行：cd packages/runtime && npx vitest run test/artifact-message-handler.test.ts
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage } from '@taiji/shared'
import { ArtifactMessageHandler, type ArtifactHandlerContext } from '../src/transport/artifact-message-handler.js'
import { ArtifactTicketError } from '../src/services/artifact-service.js'

const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

function ticketMsg(id = 'm1'): ClientMessage {
  return { type: 'artifact.ticket', id, payload: { sessionId: SID } } as unknown as ClientMessage
}

const WS = {} as WsType

interface CapturedFrame { // oe-exempt:20261217:test:测试夹具数据形态（cap 收集桶条目类型，reply/error 两桶共用，无第二变体需求）
  id: string | undefined
  type?: string
  payload?: Record<string, unknown>
  code?: string
  message?: string
  details?: Record<string, unknown>
}

function makeHandler(issueTicket: (sessionId: string, connectionId: string) => { ticket: string; expiresAt: number }) {
  const cap: { replies: CapturedFrame[]; errors: CapturedFrame[] } = { replies: [], errors: [] }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string, details?: Record<string, unknown>) => {
      cap.errors.push({ id, code, message, details })
    }),
    artifactService: { issueTicket },
    connectionIdOf: vi.fn(() => 'artifact-conn-1'),
  }
  const handler = new ArtifactMessageHandler(ctx as unknown as ArtifactHandlerContext)
  return { cap, handler, ctx }
}

describe('ArtifactMessageHandler — artifact.ticket 路由（remote-host-parity E5）', () => {
  it('handles 清单只认领 artifact.ticket', () => {
    const { handler } = makeHandler(vi.fn())
    expect(handler.handles).toEqual(['artifact.ticket'])
  })

  it('成功 → reply artifact.ticket:result {ticket, expiresAt}；issueTicket 收 (sessionId, 连接标识)', async () => {
    const issueTicket = vi.fn(() => ({ ticket: 'tkt-abc', expiresAt: 12345 }))
    const { cap, handler, ctx } = makeHandler(issueTicket)
    await handler.handleArtifactMessage(ticketMsg(), WS)
    expect(issueTicket).toHaveBeenCalledExactlyOnceWith(SID, 'artifact-conn-1')
    expect(ctx.connectionIdOf).toHaveBeenCalledWith(WS)
    expect(cap.replies).toEqual([
      { id: 'm1', type: 'artifact.ticket:result', payload: { ticket: 'tkt-abc', expiresAt: 12345 } },
    ])
    expect(cap.errors).toHaveLength(0)
  })

  it('ArtifactTicketError(invalid_session) → error envelope 透传 code + sessionId details', async () => {
    const { cap, handler } = makeHandler(vi.fn(() => {
      throw new ArtifactTicketError('invalid_session', SID)
    }))
    await handler.handleArtifactMessage(ticketMsg(), WS)
    expect(cap.errors).toEqual([
      { id: 'm1', code: 'invalid_session', message: 'invalid session id', details: { sessionId: SID } },
    ])
    expect(cap.replies).toHaveLength(0)
  })

  it('ArtifactTicketError(not_found) → code not_found', async () => {
    const { cap, handler } = makeHandler(vi.fn(() => {
      throw new ArtifactTicketError('not_found', SID)
    }))
    await handler.handleArtifactMessage(ticketMsg(), WS)
    expect(cap.errors).toEqual([
      { id: 'm1', code: 'not_found', message: 'session not found', details: { sessionId: SID } },
    ])
    expect(cap.replies).toHaveLength(0)
  })

  it('非预期异常 → fallback code artifact_failed（sessionId details 保留）', async () => {
    const { cap, handler } = makeHandler(vi.fn(() => {
      throw new Error('boom')
    }))
    await handler.handleArtifactMessage(ticketMsg(), WS)
    expect(cap.errors).toEqual([
      { id: 'm1', code: 'artifact_failed', message: 'boom', details: { sessionId: SID } },
    ])
    expect(cap.replies).toHaveLength(0)
  })
})

// ── RuntimeServer 产物域接线（自同目录 server-artifact-wiring.test.ts 并簇：vi.mock 仅指 connection-manager，ArtifactMessageHandler 模块图零交集；重名顶层标识符加 _m1）──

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
const SID_m1 = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

function ticketMsg_m1(id = 'm1'): ClientMessage {
  return { type: 'artifact.ticket', id, payload: { sessionId: SID_m1 } } as unknown as ClientMessage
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
    await callbacks.onMessage(ticketMsg_m1(), ws)
    expect(artifactService.issueTicket).toHaveBeenCalledExactlyOnceWith(SID_m1, 'artifact-conn-1')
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
    await callbacks.onMessage(ticketMsg_m1(), ws1)
    expect(artifactService.issueTicket).toHaveBeenCalledWith(SID_m1, 'artifact-conn-1')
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
    await callbacks.onMessage(ticketMsg_m1(), ws)
    const frame = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string) as { type: string; payload: { code?: string } }
    expect(frame.payload.code).toBe('unknown_type')
  })
})
