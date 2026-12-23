import { describe, it, expect, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage } from '@taiji/shared'
import type { CommentThread } from '@zhushanwen/extension-protocol'
import { ArtifactFeatureMessageHandler, type ArtifactFeatureHandlerContext } from '../transport/artifact-feature-message-handler'
import { ArtifactMessageHandler, type ArtifactHandlerContext } from '../transport/artifact-message-handler.js'
import { ArtifactTicketError } from '../services/artifact-service.js'
/**
 * ArtifactFeatureMessageHandler 单测（T-02 / T-03 修复回归）：
 * - T-03：artifact_present 与 comments_list 对称收紧——key.sessionId 指向其它会话一律
 *   ownership_mismatch 拒绝（同款错误形态 markerErr），零 listAll / 零广播
 * - T-02：comment.list 孤儿差集不在 runtime 派生（不再全树扫描 artifacts）——只回
 *   threads / views，线程本体不带 orphan 字段，providerRegistry.listAll 零调用
 */

const SID = 'sid-handler'

function makeThread(overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    sessionId: SID,
    providerId: 'file',
    artifactId: `${SID}/index.html`,
    threadId: 'th-1',
    anchor: { kind: 'element', selector: '#a' },
    baseRevision: 'r1',
    body: 'b',
    author: 'user',
    state: 'open',
    replies: [],
    deliveries: [],
    activeDeliveryId: null,
    createdAt: 1,
    ...overrides,
  }
}

function makeCtx(): {
  ctx: ArtifactFeatureHandlerContext
  replies: Array<{ type: string; id?: string; payload: unknown }>
  errors: Array<{ code: string; message: string }>
  markerResponses: Array<{ requestId: string; data: unknown }>
  broadcasts: Array<{ type: string; payload: unknown }>
  listAllSpy: ReturnType<typeof vi.fn>
} {
  const replies: Array<{ type: string; id?: string; payload: unknown }> = []
  const errors: Array<{ code: string; message: string }> = []
  const markerResponses: Array<{ requestId: string; data: unknown }> = []
  const broadcasts: Array<{ type: string; payload: unknown }> = []
  const listAllSpy = vi.fn(async () => ({ artifacts: [], diagnostics: [], failedProviderIds: new Set<string>() }))
  const ctx: ArtifactFeatureHandlerContext = {
    providerRegistry: { listAll: listAllSpy } as never,
    fileProvider: {} as never,
    commentService: {
      list: vi.fn(async () => ({ threads: [makeThread()], views: { 'th-1': { badgeKey: 'pending_send', pendingResponse: false, turnEndedAfterDelivery: false, actions: [] } } })),
      execute: vi.fn(),
    } as never,
    sendExtensionUiResponse: (_sid: string, requestId: string, response: unknown) => {
      markerResponses.push({ requestId, data: JSON.parse(response as string) })
      return true
    },
    broadcast: (msg: { type: string; payload: unknown }) => {
      broadcasts.push({ type: msg.type, payload: msg.payload })
    },
    nextPushId: () => 'push-1',
    send: () => undefined,
    sendError: (_ws: WsType, code: string, message: string) => {
      errors.push({ code, message })
    },
    reply: (_ws: WsType, id: string | undefined, type: string, payload: unknown) => {
      replies.push({ type, id, payload })
    },
  }
  return { ctx, replies, errors, markerResponses, broadcasts, listAllSpy }
}

function commentListMessage(): ClientMessage {
  return { type: 'comment.list', id: 'req-1', payload: { sessionId: SID } } as ClientMessage
}

describe('T-02 comment.list 孤儿差集不在 runtime 派生', () => {
  it('只回 threads/views，线程不带 orphan 字段；providerRegistry.listAll 零调用（不全树扫描）', async () => {
    const { ctx, replies, listAllSpy } = makeCtx()
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleArtifactMessage(commentListMessage(), {} as WsType)
    expect(listAllSpy).not.toHaveBeenCalled()
    expect(replies).toHaveLength(1)
    const payload = replies[0]!.payload as { threads: Array<Record<string, unknown>>; views: Record<string, unknown> }
    expect(payload.threads).toHaveLength(1)
    expect('orphan' in payload.threads[0]!).toBe(false)
    expect(payload.views['th-1']).toBeDefined()
  })
})

describe('T-03 artifact_present 跨会话对称收紧', () => {
  it('key.sessionId 指向其它会话 → ownership_mismatch 拒绝（与 comments_list 同款 markerErr 形态），零 listAll / 零广播', async () => {
    const { ctx, markerResponses, broadcasts, listAllSpy } = makeCtx()
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleMarker('req-m1', SID, 'present', {
      key: { sessionId: 'other-sid', providerId: 'file', artifactId: 'other-sid/index.html' },
    })
    expect(markerResponses).toHaveLength(1)
    const data = markerResponses[0]!.data as { ok: boolean; error?: { code: string; message: string; recover: string } }
    expect(data.ok).toBe(false)
    expect(data.error?.code).toBe('ownership_mismatch')
    expect(data.error?.recover).toContain('key.sessionId')
    expect(listAllSpy).not.toHaveBeenCalled()
    expect(broadcasts).toHaveLength(0)
  })

  it('本会话 present（key.sessionId 省略）→ 清单命中后广播 artifact.present（payload 带 sessionId）', async () => {
    const { ctx, markerResponses, broadcasts, listAllSpy } = makeCtx()
    listAllSpy.mockResolvedValue({
      artifacts: [{ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html`, kind: 'html', revision: 'r1' }],
      diagnostics: [],
      failedProviderIds: new Set<string>(),
    })
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleMarker('req-m2', SID, 'present', {
      key: { providerId: 'file', artifactId: 'index.html' },
    })
    expect(listAllSpy).toHaveBeenCalledWith(SID)
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]!.type).toBe('artifact.present')
    const payload = broadcasts[0]!.payload as { key: { sessionId: string }; sessionId: string }
    expect(payload.sessionId).toBe(SID)
    expect(payload.key.sessionId).toBe(SID)
    const data = markerResponses[0]!.data as { presented: boolean }
    expect(data.presented).toBe(true)
  })

  it('comments_list 跨会话同款拒绝（对称基线对照）', async () => {
    const { ctx, markerResponses } = makeCtx()
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleMarker('req-m3', SID, 'comments_list', {
      key: { sessionId: 'other-sid', providerId: 'file', artifactId: 'other-sid/index.html' },
    })
    const data = markerResponses[0]!.data as { ok: boolean; error?: { code: string } }
    expect(data.ok).toBe(false)
    expect(data.error?.code).toBe('ownership_mismatch')
  })
})

// ===== 并入自 artifact-message-handler.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:artifact-message-handler.test.ts", () => {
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
})
