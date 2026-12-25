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


// ── coverage: RPC 分派 / marker 四动作 / 错误分支 ────────────────────
type MarkerResult = {
  ok?: boolean
  error?: { code: string; message: string; recover: string }
  ref?: unknown
  manifest?: Record<string, unknown>
  presented?: boolean
  threads?: Array<Record<string, unknown>>
  thread?: { threadId: string; state: string }
}

function makeFileProvider(overrides: Record<string, unknown> = {}) {
  return {
    relativeEntryOf: vi.fn((_sid: string, p: string) => (p.startsWith('bad') ? null : p)),
    normalizeEntryCase: vi.fn((_sid: string, e: string) => e),
    entryExists: vi.fn(async () => true),
    persistManifest: vi.fn(async (_sid: string, entry: string, manifest: unknown) => ({
      providerId: 'file',
      artifactId: `${SID}/${entry}`,
      revision: 'r1',
      manifest,
    })),
    reconcile: vi.fn(async () => ({})),
    ...overrides,
  }
}

function makeMarkerCtx() {
  const base = makeCtx()
  const fileProvider = makeFileProvider()
  base.ctx.fileProvider = fileProvider as never
  return { ...base, fileProvider }
}

async function runMarker(
  action: string,
  params: Record<string, unknown>,
  setup?: (ctx: ArtifactFeatureHandlerContext) => void,
): Promise<{ data: MarkerResult | undefined; markerResponses: Array<{ requestId: string; data: unknown }>; ctx: ArtifactFeatureHandlerContext }> {
  const base = makeMarkerCtx()
  setup?.(base.ctx)
  const handler = new ArtifactFeatureMessageHandler(base.ctx)
  await handler.handleMarker('req-marker', SID, action as never, params)
  return {
    data: base.markerResponses[0]?.data as MarkerResult | undefined,
    markerResponses: base.markerResponses,
    ctx: base.ctx,
  }
}

describe('ArtifactFeatureMessageHandler RPC 分派（artifact.list / comment.* / default）', () => {
  it('artifact.list：缺 sessionId → invalid_params；合法 → listAll + reply（artifacts/diagnostics）', async () => {
    const { ctx, replies, errors, listAllSpy } = makeCtx()
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleArtifactMessage(
      { type: 'artifact.list', id: 'req-a1', payload: { sessionId: '' } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(errors[0]).toMatchObject({ code: 'invalid_params', message: 'artifact.list 缺 sessionId' })

    listAllSpy.mockResolvedValue({
      artifacts: [{ sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html`, kind: 'html', revision: 'r1' }],
      diagnostics: [{ providerId: 'file', message: 'ok' }],
      failedProviderIds: new Set<string>(),
    })
    await handler.handleArtifactMessage(
      { type: 'artifact.list', id: 'req-a2', payload: { sessionId: SID } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(listAllSpy).toHaveBeenCalledWith(SID)
    expect(replies[0]).toMatchObject({ type: 'artifact.list', id: 'req-a2' })
    const payload = replies[0]!.payload as { artifacts: unknown[]; diagnostics: unknown[] }
    expect(payload.artifacts).toHaveLength(1)
    expect(payload.diagnostics).toHaveLength(1)
  })

  it('comment.list：缺 sessionId → invalid_params', async () => {
    const { ctx, errors } = makeCtx()
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleArtifactMessage(
      { type: 'comment.list', id: 'req-c1', payload: { sessionId: '' } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(errors[0]).toMatchObject({ code: 'invalid_params', message: 'comment.list 缺 sessionId' })
  })

  it('comment.execute：缺 sessionId 或缺 command → invalid_params；合法 → execute + reply', async () => {
    const { ctx, replies, errors } = makeCtx()
    const execute = vi.fn(async () => ({ ok: true }))
    ctx.commentService = { list: vi.fn(async () => ({ threads: [], views: {} })), execute } as never
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleArtifactMessage(
      { type: 'comment.execute', id: 'req-e1', payload: { sessionId: SID } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(errors[0]).toMatchObject({ code: 'invalid_params', message: 'comment.execute 缺 sessionId 或 command' })
    const command = { type: 'add', key: { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` }, anchor: { kind: 'element', selector: '#a' }, body: 'b' }
    await handler.handleArtifactMessage(
      { type: 'comment.execute', id: 'req-e2', payload: { sessionId: SID, command } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(execute).toHaveBeenCalledWith(SID, command)
    expect(replies[0]).toMatchObject({ type: 'comment.execute', id: 'req-e2', payload: { ok: true } })
  })

  it('comment.injectDeliveryReceipt：字段缺失 → invalid_params；合法 → 注入结果 reply', async () => {
    const { ctx, replies, errors } = makeCtx()
    const injectDeliveryReceipt = vi.fn(async () => ({ ok: true, applied: true }))
    ctx.commentService = {
      list: vi.fn(async () => ({ threads: [], views: {} })),
      execute: vi.fn(),
      injectDeliveryReceipt,
    } as never
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleArtifactMessage(
      { type: 'comment.injectDeliveryReceipt', id: 'req-i1', payload: { sessionId: SID } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(errors[0]).toMatchObject({ code: 'invalid_params', message: 'comment.injectDeliveryReceipt 缺 sessionId 或 receipt' })
    const receipt = { sessionId: SID, threadId: 'th-1', deliveryId: 'u-1', status: 'delivered' }
    await handler.handleArtifactMessage(
      { type: 'comment.injectDeliveryReceipt', id: 'req-i2', payload: { sessionId: SID, receipt } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(injectDeliveryReceipt).toHaveBeenCalledWith(SID, receipt)
    expect(replies[0]).toMatchObject({ type: 'comment.injectDeliveryReceipt', id: 'req-i2', payload: { ok: true, applied: true } })
  })

  it('打包态（TAIJI_AGENT_PACKAGED=1）：测试钩子不登记，injectDeliveryReceipt 请求直接忽略', async () => {
    const prev = process.env.TAIJI_AGENT_PACKAGED
    process.env.TAIJI_AGENT_PACKAGED = '1'
    try {
      const { ctx, replies, errors } = makeCtx()
      const handler = new ArtifactFeatureMessageHandler(ctx)
      expect(handler.handles).not.toContain('comment.injectDeliveryReceipt')
      await handler.handleArtifactMessage(
        { type: 'comment.injectDeliveryReceipt', id: 'req-packaged', payload: { sessionId: SID } } as unknown as ClientMessage,
        {} as WsType,
      )
      expect(replies).toHaveLength(0)
      expect(errors).toHaveLength(0)
    } finally {
      if (prev === undefined) delete process.env.TAIJI_AGENT_PACKAGED
      else process.env.TAIJI_AGENT_PACKAGED = prev
    }
  })

  it('未知消息类型走 default 分支（零 reply / 零 sendError）', async () => {
    const { ctx, replies, errors } = makeCtx()
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleArtifactMessage({ type: 'unknown.type', id: 'req-u', payload: {} } as unknown as ClientMessage, {} as WsType)
    expect(replies).toHaveLength(0)
    expect(errors).toHaveLength(0)
  })
})

describe('ArtifactFeatureMessageHandler marker：register 全矩阵', () => {
  const okParams = {
    path: 'index.html',
    kind: 'html',
    format: 'html',
    target: 'desktop',
    title: '标题',
    supportingFiles: ['a.css'],
  }

  it('register 成功：persistManifest 收到完整 manifest + reconcile + 应答 ref/manifest', async () => {
    const { data, ctx } = await runMarker('register', okParams)
    const fileProvider = ctx.fileProvider as unknown as ReturnType<typeof makeFileProvider>
    expect(fileProvider.relativeEntryOf).toHaveBeenCalledWith(SID, 'index.html')
    expect(fileProvider.relativeEntryOf).toHaveBeenCalledWith(SID, 'a.css')
    expect(fileProvider.persistManifest).toHaveBeenCalledWith(SID, 'index.html', {
      schemaVersion: 1,
      kind: 'html',
      entry: 'index.html',
      format: 'html',
      target: 'desktop',
      title: '标题',
      supportingFiles: ['a.css'],
    })
    expect(fileProvider.reconcile).toHaveBeenCalledWith(SID)
    expect(data?.manifest).toEqual({
      schemaVersion: 1,
      kind: 'html',
      entry: 'index.html',
      format: 'html',
      target: 'desktop',
      title: '标题',
      supportingFiles: ['a.css'],
    })
    expect(data?.ref).toMatchObject({ providerId: 'file', artifactId: `${SID}/index.html` })
  })

  it('entry 越界 → entry_out_of_scope（零 persistManifest）', async () => {
    const { data, ctx } = await runMarker('register', { path: 'bad/../x', kind: 'html' })
    expect(data?.ok).toBe(false)
    expect(data?.error?.code).toBe('entry_out_of_scope')
    expect((ctx.fileProvider as unknown as ReturnType<typeof makeFileProvider>).persistManifest).not.toHaveBeenCalled()
  })

  it('大小写归一失败 → not_found', async () => {
    const { data } = await runMarker('register', { path: 'index.html', kind: 'html' }, (ctx) => {
      ctx.fileProvider = makeFileProvider({ normalizeEntryCase: vi.fn(() => null) }) as never
    })
    expect(data?.error?.code).toBe('not_found')
    expect(data?.error?.message).toContain('产物文件不存在')
  })

  it('磁盘不存在（entryExists false）→ not_found', async () => {
    const { data } = await runMarker('register', { path: 'index.html', kind: 'html' }, (ctx) => {
      ctx.fileProvider = makeFileProvider({ entryExists: vi.fn(async () => false) }) as never
    })
    expect(data?.error?.code).toBe('not_found')
  })

  it('kind / format / target 词表外 → manifest_invalid（各自指名字段）', async () => {
    const badKind = await runMarker('register', { path: 'index.html', kind: 'nope' })
    expect(badKind.data?.error?.code).toBe('manifest_invalid')
    expect(badKind.data?.error?.message).toContain('manifest kind 非法')

    const badFormat = await runMarker('register', { path: 'index.html', kind: 'html', format: 'pdf' })
    expect(badFormat.data?.error?.code).toBe('manifest_invalid')
    expect(badFormat.data?.error?.message).toContain('manifest format 非法')

    const badTarget = await runMarker('register', { path: 'index.html', kind: 'html', target: 'tv' })
    expect(badTarget.data?.error?.code).toBe('manifest_invalid')
    expect(badTarget.data?.error?.message).toContain('manifest target 非法')
  })

  it('supportingFiles 越界 → supporting_file_out_of_scope', async () => {
    const { data } = await runMarker('register', { path: 'index.html', kind: 'html', supportingFiles: ['bad.css'] })
    expect(data?.error?.code).toBe('supporting_file_out_of_scope')
    expect(data?.error?.message).toContain('bad.css')
  })

  it('persistManifest 写失败 → artifact_store_unwritable（含底层错误信息）', async () => {
    const { data } = await runMarker('register', { path: 'index.html', kind: 'html' }, (ctx) => {
      ctx.fileProvider = makeFileProvider({
        persistManifest: vi.fn(async () => {
          throw new Error('EACCES: permission denied')
        }),
      }) as never
    })
    expect(data?.error?.code).toBe('artifact_store_unwritable')
    expect(data?.error?.message).toContain('EACCES')
  })

  it('marker 处理内部异常（fileProvider 抛错）→ warn + invalid_params 应答', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '))
    })
    try {
      const { data } = await runMarker('register', { path: 'index.html', kind: 'html' }, (ctx) => {
        ctx.fileProvider = makeFileProvider({
          relativeEntryOf: vi.fn(() => {
            throw new Error('disk offline')
          }),
        }) as never
      })
      expect(data?.ok).toBe(false)
      expect(data?.error?.code).toBe('invalid_params')
      expect(data?.error?.message).toContain('disk offline')
      expect(warns.some((w) => w.includes('marker register failed'))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('ArtifactFeatureMessageHandler marker：协议守卫 / present / comments_list / comment_respond', () => {
  it('未知 action（__malformed__ / 词表外）→ invalid_params 应答；应答未送达 → warn 留痕', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '))
    })
    try {
      const malformed = await runMarker('__malformed__', {})
      expect(malformed.data?.error?.code).toBe('invalid_params')
      expect(malformed.data?.error?.message).toContain('artifact marker 请求畸形')

      const unknown = await runMarker('bogus_action', {})
      expect(unknown.data?.error?.code).toBe('invalid_params')
      expect(unknown.data?.error?.message).toContain('bogus_action')

      const undelivered = await runMarker('__malformed__', {}, (ctx) => {
        ctx.sendExtensionUiResponse = () => false
      })
      expect(undelivered.markerResponses).toHaveLength(0)
      expect(warns.some((w) => w.includes('marker 应答未送达'))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('已知 action 但 params 形状非法 → invalid_params（params 形状非法）', async () => {
    const { data } = await runMarker('register', {})
    expect(data?.error?.code).toBe('invalid_params')
    expect(data?.error?.message).toContain('params 形状非法')
  })

  it('present 未命中清单 → artifact_not_found（零广播）', async () => {
    const { data, ctx } = await runMarker('present', { key: { providerId: 'file', artifactId: 'index.html' } })
    expect(data?.error?.code).toBe('artifact_not_found')
    expect(data?.error?.message).toContain('index.html')
    void ctx
  })

  it('comments_list 无 key：过滤 pendingResponse 线程并映射字段；带 key：resolveKey 归一后传入 list', async () => {
    const pending = makeThread({ threadId: 'th-pending', state: 'applying', body: '待响应' })
    const quiet = makeThread({ threadId: 'th-quiet', state: 'open' })
    const listSpy = vi.fn(async () => ({
      threads: [pending, quiet],
      views: {
        'th-pending': { badgeKey: 'awaiting_response', pendingResponse: true, turnEndedAfterDelivery: false, actions: [] },
        'th-quiet': { badgeKey: 'pending_send', pendingResponse: false, turnEndedAfterDelivery: false, actions: [] },
      },
    }))
    const noKey = await runMarker('comments_list', {}, (ctx) => {
      ctx.commentService = { list: listSpy, execute: vi.fn() } as never
    })
    expect(listSpy).toHaveBeenCalledWith(SID, undefined)
    expect(noKey.data?.threads).toHaveLength(1)
    expect(noKey.data?.threads?.[0]).toEqual({
      threadId: 'th-pending',
      key: { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` },
      state: 'applying',
      anchor: { kind: 'element', selector: '#a' },
      body: '待响应',
      baseRevision: 'r1',
      createdAt: 1,
    })

    const listSpy2 = vi.fn(async () => ({ threads: [], views: {} }))
    await runMarker('comments_list', { key: { providerId: 'file', artifactId: 'index.html' } }, (ctx) => {
      ctx.commentService = { list: listSpy2, execute: vi.fn() } as never
    })
    expect(listSpy2).toHaveBeenCalledWith(SID, {
      sessionId: SID,
      providerId: 'file',
      artifactId: `${SID}/index.html`,
    })
  })

  it('comment_respond：无 applying / 多 applying / 指定 thread 不存在 → 各自错误码', async () => {
    const noApplying = await runMarker('comment_respond', { verdict: 'adopted' }, (ctx) => {
      ctx.commentService = {
        list: vi.fn(async () => ({ threads: [makeThread({ state: 'open' })], views: {} })),
        execute: vi.fn(),
      } as never
    })
    expect(noApplying.data?.error?.code).toBe('thread_not_found')
    expect(noApplying.data?.error?.message).toContain('没有 applying 线程')

    const ambiguous = await runMarker('comment_respond', { verdict: 'adopted' }, (ctx) => {
      ctx.commentService = {
        list: vi.fn(async () => ({
          threads: [
            makeThread({ threadId: 'th-1', state: 'applying' }),
            makeThread({ threadId: 'th-2', state: 'applying' }),
          ],
          views: {},
        })),
        execute: vi.fn(),
      } as never
    })
    expect(ambiguous.data?.error?.code).toBe('ambiguous_thread')
    expect(ambiguous.data?.error?.message).toContain('2 个 applying 线程')

    const missingThread = await runMarker('comment_respond', { thread_id: 'th-missing', verdict: 'adopted' }, (ctx) => {
      ctx.commentService = {
        list: vi.fn(async () => ({ threads: [makeThread({ threadId: 'th-1', state: 'applying' })], views: {} })),
        execute: vi.fn(),
      } as never
    })
    expect(missingThread.data?.error?.code).toBe('thread_not_found')
    expect(missingThread.data?.error?.message).toContain('线程不存在：th-missing')
  })

  it('comment_respond：省略 thread_id 自动取唯一 applying；execute 收到 respond 命令并回 thread 摘要', async () => {
    const applyingThread = makeThread({ threadId: 'th-app', state: 'applying' })
    const execute = vi.fn(async () => ({ thread: { ...applyingThread, state: 'needs_review' } }))
    const { data } = await runMarker('comment_respond', { verdict: 'adopted', note: 'ok' }, (ctx) => {
      ctx.commentService = {
        list: vi.fn(async () => ({ threads: [applyingThread], views: {} })),
        execute,
      } as never
    })
    expect(execute).toHaveBeenCalledWith(SID, {
      type: 'respond',
      key: { sessionId: SID, providerId: 'file', artifactId: `${SID}/index.html` },
      threadId: 'th-app',
      verdict: 'adopted',
      note: 'ok',
    })
    expect(data?.thread).toEqual({ threadId: 'th-app', state: 'needs_review' })
  })

  it('comment_respond：execute 返回 error → 透传错误码；返回无 thread 无 error → invalid_transition', async () => {
    const thread = makeThread({ threadId: 'th-1', state: 'applying' })
    const errRes = await runMarker('comment_respond', { thread_id: 'th-1', verdict: 'rejected' }, (ctx) => {
      ctx.commentService = {
        list: vi.fn(async () => ({ threads: [thread], views: {} })),
        execute: vi.fn(async () => ({ error: { code: 'delivery_conflict', recover: '稍后重试' } })),
      } as never
    })
    expect(errRes.data?.error?.code).toBe('delivery_conflict')
    expect(errRes.data?.error?.recover).toBe('稍后重试')

    const emptyRes = await runMarker('comment_respond', { thread_id: 'th-1', verdict: 'adopted' }, (ctx) => {
      ctx.commentService = {
        list: vi.fn(async () => ({ threads: [thread], views: {} })),
        execute: vi.fn(async () => ({})),
      } as never
    })
    expect(emptyRes.data?.error?.code).toBe('invalid_transition')
    expect(emptyRes.data?.error?.message).toContain('respond 未产生线程结果')
  })
})
