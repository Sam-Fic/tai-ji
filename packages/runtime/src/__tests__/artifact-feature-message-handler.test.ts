/**
 * ArtifactFeatureMessageHandler 单测（T-02 / T-03 修复回归）：
 * - T-03：artifact_present 与 comments_list 对称收紧——key.sessionId 指向其它会话一律
 *   ownership_mismatch 拒绝（同款错误形态 markerErr），零 listAll / 零广播
 * - T-02：comment.list 孤儿差集不在 runtime 派生（不再全树扫描 artifacts）——只回
 *   threads / views，线程本体不带 orphan 字段，providerRegistry.listAll 零调用
 */
import { describe, it, expect, vi } from 'vitest'
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage } from '@taiji/shared'
import type { CommentThread } from '@zhushanwen/extension-protocol'
import { ArtifactFeatureMessageHandler, type ArtifactFeatureHandlerContext } from '../transport/artifact-feature-message-handler'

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
