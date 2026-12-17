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
import { describe, expect, it, vi } from 'vitest'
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
