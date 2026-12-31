/** @real-impl src/infra/artifact-http.ts, src/infra/logger.ts, src/services/artifact-service.ts, src/services/artifact/artifact-provider-registry.ts, src/services/artifact/providers/file-artifact-provider.ts, src/transport/artifact-feature-message-handler.ts, src/transport/artifact-message-handler.ts, src/transport/server.ts */
/**
 * Artifact 域合并单测（第 1 部分：4 个来源文件的测试节并入）。
 *
 * 来源：
 * - src/__tests__/artifact-feature-message-handler.test.ts
 * - src/__tests__/artifact-file-provider.test.ts
 * - test/artifact-http.test.ts
 * - test/artifact-message-handler.test.ts
 *
 * 同名模块级常量/helper 按来源加后缀（SID_FM / SID_FP / SID_HTTP / SID_MH 等）避免合并冲突；
 * 各来源原 describe / it 名与断言逐字保留。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebSocket as WsType } from 'ws'
import { ARTIFACT_MAX_RESPONSE_BYTES, type ClientMessage } from '@taiji/shared'
import { getSessionArtifactsDir } from '@taiji/shared/paths'
import { logger } from '../../../infra/logger.js'
import { RuntimeServer } from '../../../transport/server.js'
import type { CommentThread } from '@zhushanwen/extension-protocol'
import { ArtifactActionError, ArtifactFeatureMessageHandler, type ArtifactFeatureHandlerContext } from '../../../transport/artifact-feature-message-handler'
import { FileArtifactProvider, type ArtifactProviderFs } from '../providers/file-artifact-provider'
import { ArtifactProviderRegistry } from '../artifact-provider-registry'
import { ArtifactRepository } from '../artifact-repository'
import { ArtifactService, ArtifactTicketError, type ArtifactFsOps } from '../../artifact-service.js'
import {
  buildArtifactDocumentCsp,
  createArtifactHttpHandler,
  isArtifactRequestPath,
  parseArtifactRequest,
} from '../../../infra/artifact-http.js'
import { ArtifactMessageHandler, type ArtifactHandlerContext } from '../../../transport/artifact-message-handler.js'
import { buildPublishInput } from '../publish-input.js'
import type { ArtifactManifest } from '@zhushanwen/extension-protocol'

// 来源节 test/artifact-http.test.ts：bridge 注入失败分支的开关（默认 false 透传实际实现）
const bridgeMockState = vi.hoisted(() => ({ throwInject: false }))
vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return {
    ...actual,
    injectArtifactBridge: (...args: Parameters<typeof actual.injectArtifactBridge>) => {
      if (bridgeMockState.throwInject) throw new Error('bridge boom')
      return actual.injectArtifactBridge(...args)
    },
  }
})

// 来源节 test/artifact-message-handler.test.ts：RuntimeServer 接线节捕获 ConnectionManager 构造回调
const captured = vi.hoisted(() => ({
  callbacks: null as null | {
    onMessage: (msg: unknown, ws: unknown) => Promise<void>
    onDisconnect: (ws: unknown) => void
  },
  instances: [] as Array<{ setArtifactHandler: ReturnType<typeof vi.fn> }>,
}))

vi.mock('../../../transport/connection-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../transport/connection-manager.js')>()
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

/**
 * ArtifactFeatureMessageHandler 单测（T-02 / T-03 修复回归）：
 * - T-03：artifact_present 与 comments_list 对称收紧——key.sessionId 指向其它会话一律
 *   ownership_mismatch 拒绝（同款错误形态 markerErr），零 listAll / 零广播
 * - T-02：comment.list 孤儿差集不在 runtime 派生（不再全树扫描 artifacts）——只回
 *   threads / views，线程本体不带 orphan 字段，providerRegistry.listAll 零调用
 */

const SID_FM = 'sid-handler'

function makeThread(overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    sessionId: SID_FM,
    providerId: 'file',
    artifactId: `${SID_FM}/index.html`,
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
    // 发布写口（组合根注入共享实例的测试替身；publish 用例注入真实 ArtifactRepository）
    artifactRepository: new ArtifactRepository({} as never),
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
  return { type: 'comment.list', id: 'req-1', payload: { sessionId: SID_FM } } as ClientMessage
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
    await handler.handleMarker('req-m1', SID_FM, 'present', {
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
      artifacts: [{ sessionId: SID_FM, providerId: 'file', artifactId: `${SID_FM}/index.html`, kind: 'html', revision: 'r1' }],
      diagnostics: [],
      failedProviderIds: new Set<string>(),
    })
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleMarker('req-m2', SID_FM, 'present', {
      key: { providerId: 'file', artifactId: 'index.html' },
    })
    expect(listAllSpy).toHaveBeenCalledWith(SID_FM)
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]!.type).toBe('artifact.present')
    const payload = broadcasts[0]!.payload as { key: { sessionId: string }; sessionId: string }
    expect(payload.sessionId).toBe(SID_FM)
    expect(payload.key.sessionId).toBe(SID_FM)
    const data = markerResponses[0]!.data as { presented: boolean }
    expect(data.presented).toBe(true)
  })

  it('comments_list 跨会话同款拒绝（对称基线对照）', async () => {
    const { ctx, markerResponses } = makeCtx()
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleMarker('req-m3', SID_FM, 'comments_list', {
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
      artifactId: `${SID_FM}/${entry}`,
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
  await handler.handleMarker('req-marker', SID_FM, action as never, params)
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
      artifacts: [{ sessionId: SID_FM, providerId: 'file', artifactId: `${SID_FM}/index.html`, kind: 'html', revision: 'r1' }],
      diagnostics: [{ providerId: 'file', message: 'ok' }],
      failedProviderIds: new Set<string>(),
    })
    await handler.handleArtifactMessage(
      { type: 'artifact.list', id: 'req-a2', payload: { sessionId: SID_FM } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(listAllSpy).toHaveBeenCalledWith(SID_FM)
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
      { type: 'comment.execute', id: 'req-e1', payload: { sessionId: SID_FM } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(errors[0]).toMatchObject({ code: 'invalid_params', message: 'comment.execute 缺 sessionId 或 command' })
    const command = { type: 'add', key: { sessionId: SID_FM, providerId: 'file', artifactId: `${SID_FM}/index.html` }, anchor: { kind: 'element', selector: '#a' }, body: 'b' }
    await handler.handleArtifactMessage(
      { type: 'comment.execute', id: 'req-e2', payload: { sessionId: SID_FM, command } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(execute).toHaveBeenCalledWith(SID_FM, command)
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
      { type: 'comment.injectDeliveryReceipt', id: 'req-i1', payload: { sessionId: SID_FM } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(errors[0]).toMatchObject({ code: 'invalid_params', message: 'comment.injectDeliveryReceipt 缺 sessionId 或 receipt' })
    const receipt = { sessionId: SID_FM, threadId: 'th-1', deliveryId: 'u-1', status: 'delivered' }
    await handler.handleArtifactMessage(
      { type: 'comment.injectDeliveryReceipt', id: 'req-i2', payload: { sessionId: SID_FM, receipt } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(injectDeliveryReceipt).toHaveBeenCalledWith(SID_FM, receipt)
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
        { type: 'comment.injectDeliveryReceipt', id: 'req-packaged', payload: { sessionId: SID_FM } } as unknown as ClientMessage,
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
    expect(fileProvider.relativeEntryOf).toHaveBeenCalledWith(SID_FM, 'index.html')
    expect(fileProvider.relativeEntryOf).toHaveBeenCalledWith(SID_FM, 'a.css')
    expect(fileProvider.persistManifest).toHaveBeenCalledWith(SID_FM, 'index.html', {
      schemaVersion: 1,
      kind: 'html',
      entry: 'index.html',
      format: 'html',
      target: 'desktop',
      title: '标题',
      supportingFiles: ['a.css'],
    })
    expect(fileProvider.reconcile).toHaveBeenCalledWith(SID_FM)
    expect(data?.manifest).toEqual({
      schemaVersion: 1,
      kind: 'html',
      entry: 'index.html',
      format: 'html',
      target: 'desktop',
      title: '标题',
      supportingFiles: ['a.css'],
    })
    expect(data?.ref).toMatchObject({ providerId: 'file', artifactId: `${SID_FM}/index.html` })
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
    expect(listSpy).toHaveBeenCalledWith(SID_FM, undefined)
    expect(noKey.data?.threads).toHaveLength(1)
    expect(noKey.data?.threads?.[0]).toEqual({
      threadId: 'th-pending',
      key: { sessionId: SID_FM, providerId: 'file', artifactId: `${SID_FM}/index.html` },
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
    expect(listSpy2).toHaveBeenCalledWith(SID_FM, {
      sessionId: SID_FM,
      providerId: 'file',
      artifactId: `${SID_FM}/index.html`,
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
    expect(execute).toHaveBeenCalledWith(SID_FM, {
      type: 'respond',
      key: { sessionId: SID_FM, providerId: 'file', artifactId: `${SID_FM}/index.html` },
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


class MemFs implements ArtifactProviderFs {
  files = new Map<string, Buffer>()
  failWalk = false
  /** 模拟 chmod 0o000 artifacts 根：对根的 readdir / walkFiles 抛 EACCES（真实 fs 同形）。 */
  rootUnreadable = false
  readFileCalls = 0
  protected norm(p: string): string {
    return p.replace(/\\/g, '/')
  }
  put(root: string, rel: string, content: string): void {
    this.files.set(this.norm(`${root}/${rel}`), Buffer.from(content, 'utf8'))
  }
  exists(absPath: string): boolean {
    return this.files.has(this.norm(absPath))
  }
  remove(root: string, rel: string): void {
    this.files.delete(this.norm(`${root}/${rel}`))
  }
  async walkFiles(root: string): Promise<string[]> {
    if (this.failWalk) throw new Error('EACCES: permission denied')
    if (this.rootUnreadable && this.norm(root) === this.norm(ROOT_FP)) throw new Error('EACCES: permission denied')
    const prefix = this.norm(root).replace(/\/$/, '') + '/'
    return [...this.files.keys()].filter((k) => k.startsWith(prefix))
  }
  async readFile(absPath: string): Promise<Uint8Array> {
    this.readFileCalls++
    const data = this.files.get(this.norm(absPath))
    if (data === undefined) throw new Error(`ENOENT ${absPath}`)
    return new Uint8Array(data)
  }
  async writeFileAtomic(absPath: string, content: string): Promise<void> {
    this.files.set(this.norm(absPath), Buffer.from(content, 'utf8'))
  }
  // 内容派生 mtime（内容变 → mtime 变），模拟真实 fs 写后 mtime 更新
  stat(absPath: string): { mtimeMs: number; size: number } {
    const data = this.files.get(this.norm(absPath))
    if (data === undefined) throw new Error(`ENOENT stat ${absPath}`)
    let h = 2166136261
    for (let i = 0; i < data.length; i++) {
      h ^= data[i]!
      h = Math.imul(h, 16777619) >>> 0
    }
    return { mtimeMs: h, size: data.length }
  }
  lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    const exists = this.files.has(this.norm(absPath))
    return { isFile: () => exists, isSymbolicLink: () => false }
  }
  readdir(dir: string): string[] {
    if (this.rootUnreadable && this.norm(dir) === this.norm(ROOT_FP)) throw new Error('EACCES: permission denied')
    const prefix = this.norm(dir).replace(/\/$/, '') + '/'
    const names = new Set<string>()
    for (const k of this.files.keys()) {
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      const slash = rest.indexOf('/')
      names.add(slash === -1 ? rest : rest.slice(0, slash))
    }
    return [...names]
  }
}

/** 模拟「读取期间被改」：目标文件在读到时同步写入新内容并返回旧字节（读后 stat ≠ 读前）。 */
class TearOnReadFs extends MemFs {
  tearRel: string | null = null
  tearContent = ''
  async readFile(absPath: string): Promise<Uint8Array> {
    if (this.tearRel !== null && this.norm(absPath) === this.norm(`${ROOT_FP}/${this.tearRel}`)) {
      const stale = await super.readFile(absPath) // 先取旧字节
      this.put(ROOT_FP, this.tearRel, this.tearContent) // 写盘新内容（stat 随内容变）
      this.tearRel = null
      return stale // 返回旧快照字节：模拟「读取启动时锁定的旧内容」
    }
    return super.readFile(absPath)
  }
}

const SID_FP = 'sid-test'
const DATA_FP = '/virtual-data'
const ROOT_FP = `${DATA_FP}/ext-sessions/${SID_FP}/artifacts`

describe('FileArtifactProvider（内存 fs）', () => {
  it('基线前静默、基线后 discovered / changed / reconfigured / removed', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    const changes: Array<{ artifactId: string; cause: string }> = []
    provider.invalidation.subscribe((inv) => changes.push({ artifactId: inv.artifactId, cause: inv.cause }))

    // baseline activation (empty)
    expect(await provider.list(SID_FP)).toEqual([])

    fs.put(ROOT_FP, 'index.html', '<html><body><button id="cta">立即预约</button></body></html>')
    fs.put(ROOT_FP, 'scratch.txt', 'ignored')
    const r1 = await provider.reconcile(SID_FP)
    expect(r1.status).toBe('complete')
    if (r1.status !== 'complete') return
    expect(r1.changes.map((c) => c.cause)).toEqual(['discovered'])
    expect(r1.changes[0]!.artifactId).toBe(`${SID_FP}/index.html`)
    expect(changes).toHaveLength(1)

    const list = await provider.list(SID_FP)
    expect(list).toHaveLength(1)
    expect(list[0]!.kind).toBe('html')
    expect(list[0]!.format).toBe('html')
    expect(list[0]!.revision).toBeTruthy()

    // same content → no change
    const r2 = await provider.reconcile(SID_FP)
    expect(r2).toEqual({ status: 'complete', changes: [] })

    // content change → changed
    fs.put(ROOT_FP, 'index.html', '<html><body><button id="cta">立即预约!</button></body></html>')
    const r3 = await provider.reconcile(SID_FP)
    if (r3.status !== 'complete') throw new Error('unexpected error')
    expect(r3.changes.map((c) => c.cause)).toEqual(['changed'])

    // manifest → reconfigured
    const written = await provider.persistManifest(SID_FP, 'index.html', {
      schemaVersion: 1,
      kind: 'deck',
      format: 'html',
      target: 'phone',
      entry: 'index.html',
    })
    expect(written?.kind).toBe('deck')
    const r4 = await provider.reconcile(SID_FP)
    if (r4.status !== 'complete') throw new Error('unexpected error')
    expect(r4.changes.map((c) => c.cause)).toEqual(['reconfigured'])
    const afterManifest = await provider.list(SID_FP)
    expect(afterManifest[0]!.target).toBe('phone')

    // remove → removed
    fs.remove(ROOT_FP, 'index.html')
    const r5 = await provider.reconcile(SID_FP)
    if (r5.status !== 'complete') throw new Error('unexpected error')
    expect(r5.changes.map((c) => c.cause)).toEqual(['removed'])
  })

  it('非法 / 损坏 sidecar 回退推断；reconcile 错误显式返回并清空诊断', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    await provider.list(SID_FP)
    fs.put(ROOT_FP, 'index.html', '<p>x</p>')
    fs.put(ROOT_FP, 'index.html.artifact.json', '{bad json')
    const list = await provider.list(SID_FP)
    expect(list[0]!.kind).toBe('html')

    fs.failWalk = true
    const err = await provider.reconcile(SID_FP)
    expect(err.status).toBe('error')
    if (err.status === 'error') expect(err.error.code).toBe('artifact_scan_failed')
    const reg = new ArtifactProviderRegistry()
    reg.registerProvider(provider)
    const listed = await reg.listAll(SID_FP)
    expect(listed.diagnostics.some((d) => d.providerId === 'file' && d.reconcileError?.code === 'artifact_scan_failed')).toBe(true)
    fs.failWalk = false
    await provider.reconcile(SID_FP)
    expect(provider.getReconcileError()).toBeUndefined()
  })

  it('revision 只由内容派生（同内容重复扫描字符串相同）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    await provider.list(SID_FP)
    fs.put(ROOT_FP, 'site/index.html', '<p>a</p>')
    const a = await provider.reconcile(SID_FP)
    if (a.status !== 'complete' || a.changes.length !== 1) throw new Error('expected discovered')
    const rev1 = a.changes[0]!.revision
    const list1 = await provider.list(SID_FP)
    expect(list1[0]!.revision).toBe(rev1)
    fs.put(ROOT_FP, 'site/style.css', 'body{}')
    const b = await provider.reconcile(SID_FP)
    if (b.status !== 'complete') throw new Error('unexpected')
    // 目录约定：supportingFiles = 目录全文件，但 style.css 在基线扫描时不存在；
    // 加入后被目录归属（新文件属于已有入口）→ revision 变化（changed）
    expect(b.changes.some((c) => c.cause === 'changed' || c.cause === 'discovered')).toBe(true)
  })

  it('A1 stat 一致时复用缓存摘要（零重读）；内容变化仍重读并产出新 revision', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<p>v1</p>')
    await provider.list(SID_FP)
    expect(fs.readFileCalls).toBe(1)

    // 树未变：连续 reconcile / list 均零重读（stat 全命中），revision 与首轮逐字节一致
    const r1 = await provider.reconcile(SID_FP)
    expect(r1).toEqual({ status: 'complete', changes: [] })
    expect(fs.readFileCalls).toBe(1)
    const l1 = await provider.list(SID_FP)
    expect(fs.readFileCalls).toBe(1)
    expect(l1[0]!.revision).toBe((await provider.revisionOf({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/index.html` })))

    // 内容变化（mtime/size 随内容变）→ 缓存失效 → 重读重算 → changed
    fs.put(ROOT_FP, 'index.html', '<p>v2</p>')
    const r2 = await provider.reconcile(SID_FP)
    if (r2.status !== 'complete') throw new Error('unexpected error')
    expect(r2.changes.map((c) => c.cause)).toEqual(['changed'])
    expect(fs.readFileCalls).toBe(2)
    const l2 = await provider.list(SID_FP)
    expect(l2[0]!.revision).not.toBe(l1[0]!.revision)
  })

  it('A1 读取期间文件被改（撕裂）：本次结果不缓存，下轮重算检出', async () => {
    const fs = new TearOnReadFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<p>v1</p>')
    fs.tearRel = 'index.html'
    fs.tearContent = '<p>v2</p>'
    await provider.list(SID_FP) // 首轮触发撕裂 hook：读到 v1 旧字节、盘上已是 v2（不缓存）

    // 撕裂结果未常驻：下一轮扫描不走缓存，读到盘上 v2 → changed（若无二次校验，
    // 撕裂轮会把旧内容 digest 绑到新 stat 上，本轮将被错误命中为无变化）
    const r = await provider.reconcile(SID_FP)
    if (r.status !== 'complete') throw new Error('unexpected error')
    expect(r.changes.map((c) => c.cause)).toEqual(['changed'])

    // 撕裂后正常轮：stat 稳定 → 缓存恢复命中（零重读）
    expect(fs.readFileCalls).toBe(2)
    const r2 = await provider.reconcile(SID_FP)
    expect(r2).toEqual({ status: 'complete', changes: [] })
    expect(fs.readFileCalls).toBe(2)
  })

  it('外部改坏 sidecar 后 list 立即退化推断（A1 路径：stat 变 → 重读重算）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    const manifest = JSON.stringify({ schemaVersion: 1, kind: 'deck', format: 'html', entry: 'index.html' })
    fs.put(ROOT_FP, 'index.html', '<p>a</p>')
    fs.put(ROOT_FP, 'index.html.artifact.json', manifest)
    await provider.reconcile(SID_FP)

    // A1 命中：文件未变时 list 不重读支撑文件（只读 sidecar 做 manifest 发现，每次 +1；否则 +2）
    expect((await provider.list(SID_FP))[0]!.kind).toBe('deck')
    const calls = fs.readFileCalls
    expect((await provider.list(SID_FP))[0]!.kind).toBe('deck')
    expect(fs.readFileCalls).toBe(calls + 1)

    // 外部把 sidecar 写成非法 JSON → stat 变 → 下一次 list 即检出，退回推断 kind=html
    fs.put(ROOT_FP, 'index.html.artifact.json', '{bad json')
    expect((await provider.list(SID_FP))[0]!.kind).toBe('html')

    // 外部修回合法 sidecar → 再下一次 list 恢复 deck（双向检出）
    fs.put(ROOT_FP, 'index.html.artifact.json', manifest)
    expect((await provider.list(SID_FP))[0]!.kind).toBe('deck')
  })

  it('根目录不可读时 list/revisionOf 报错，diagnostics 落 artifact_list_failed', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<p>a</p>')
    await provider.reconcile(SID_FP)
    expect((await provider.list(SID_FP))[0]!.kind).toBe('html')

    // chmod 根 0o000：list 走 walkFiles 自然报错（无任何快照短路）
    fs.rootUnreadable = true
    const listErr = await provider.list(SID_FP).catch((e: Error) => e)
    expect(listErr).toBeInstanceOf(Error)
    expect((listErr as Error).message).toBe('EACCES: permission denied')
    await expect(provider.revisionOf({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/index.html` })).rejects.toThrow(
      'EACCES: permission denied',
    )

    // registry 聚合（CM9 渲染侧 unknown 分组前提）：diagnostics 落 artifact_list_failed
    const reg = new ArtifactProviderRegistry()
    reg.registerProvider(provider)
    const listed = await reg.listAll(SID_FP)
    expect(listed.artifacts).toEqual([])
    expect(listed.diagnostics.some((d) => d.providerId === 'file' && d.reconcileError?.code === 'artifact_list_failed')).toBe(true)

    // 恢复可读 → list 恢复正常
    fs.rootUnreadable = false
    expect(await provider.list(SID_FP)).toHaveLength(1)
  })

  it('外部写文件后 list 立即可见新文件与新 revision（A1 路径，无常驻快照）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<p>v1</p>')
    await provider.reconcile(SID_FP)
    const rev1 = (await provider.list(SID_FP))[0]!.revision

    // 外部直接改内容文件（不经 provider/reconcile）：list 立即重读出新 revision
    fs.put(ROOT_FP, 'index.html', '<p>v2</p>')
    const l2 = await provider.list(SID_FP)
    expect(l2[0]!.revision).not.toBe(rev1)

    // 外部新增文件：list 立即可见（目录归属变更 → 新文件入目录摘要）
    fs.put(ROOT_FP, 'extra.html', '<p>extra</p>')
    expect((await provider.list(SID_FP)).some((a) => a.artifactId.endsWith('extra.html'))).toBe(true)
  })

  it('A13 releaseSession：scanCache/baselines/reconcileErrors 全清，后续 list/reconcile 语义不变（基线重建静默）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<p>v1</p>')
    const rev1 = (await provider.list(SID_FP))[0]!.revision
    expect(fs.readFileCalls).toBe(1)
    provider.releaseSession(SID_FP)
    // scanCache 已清：重新读盘一次，内容未变 → revision 逐字节一致
    expect((await provider.list(SID_FP))[0]!.revision).toBe(rev1)
    expect(fs.readFileCalls).toBe(2)
    // baselines 已清：下次 reconcile 重建基线静默（无 discovered 假阳性）
    expect(await provider.reconcile(SID_FP)).toEqual({ status: 'complete', changes: [] })
    // reconcile 错误随回收清除
    fs.rootUnreadable = true
    await provider.reconcile(SID_FP)
    expect(provider.getReconcileError(SID_FP)).toBeDefined()
    fs.rootUnreadable = false
    provider.releaseSession(SID_FP)
    expect(provider.getReconcileError(SID_FP)).toBeUndefined()
  })
})

// ── coverage: read / normalizeEntryCase / relativeEntryOf / persistManifest / manifestOf / defaultFs ──
class SymlinkFs extends MemFs {
  links = new Set<string>()
  override lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    const st = super.lstat(absPath)
    return { isFile: () => st.isFile(), isSymbolicLink: () => this.links.has(this.norm(absPath)) }
  }
}

class NonFileLstatFs extends MemFs {
  nonFiles = new Set<string>()
  override lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    const st = super.lstat(absPath)
    return { isFile: () => (this.nonFiles.has(this.norm(absPath)) ? false : st.isFile()), isSymbolicLink: () => false }
  }
}

class ThrowLstatFs extends MemFs {
  throwSuffix: string | null = null
  override lstat(absPath: string): { isFile(): boolean; isSymbolicLink(): boolean } {
    if (this.throwSuffix !== null && this.norm(absPath).endsWith(this.throwSuffix)) throw new Error('EIO')
    return super.lstat(absPath)
  }
}

class ThrowReadFs extends MemFs {
  override async readFile(absPath: string): Promise<Uint8Array> {
    throw new Error(`read fail ${absPath}`)
  }
}

class ManifestReadThrowFs extends MemFs {
  override async readFile(absPath: string): Promise<Uint8Array> {
    if (this.norm(absPath).includes('.artifact.json')) throw new Error('EIO sidecar read')
    return super.readFile(absPath)
  }
}

describe('FileArtifactProvider read / 归一 / 路径推导 / manifest sidecar', () => {
  it('read：非 file provider / artifactId 缺前缀 / 越界 rel / 文件不存在 → null；成功按扩展名给 contentType', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<html>ok</html>')
    fs.put(ROOT_FP, 'README', 'no-ext')
    fs.put(ROOT_FP, 'data.xyz', 'unknown-ext')

    expect(await provider.read({ sessionId: SID_FP, providerId: 'plan-document' as never, artifactId: `${SID_FP}/index.html` })).toBeNull()
    expect(await provider.read({ sessionId: SID_FP, providerId: 'file', artifactId: 'index.html' })).toBeNull()
    expect(await provider.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/../evil.html` })).toBeNull()
    expect(await provider.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/missing.html` })).toBeNull()

    const html = await provider.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/index.html` })
    expect(html?.contentType).toBe('text/html; charset=utf-8')
    expect(Buffer.from(html!.bytes).toString('utf8')).toContain('ok')

    const noExt = await provider.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/README` })
    expect(noExt?.contentType).toBe('application/octet-stream')
    const unknownExt = await provider.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/data.xyz` })
    expect(unknownExt?.contentType).toBe('application/octet-stream')
  })

  it('read：非常规文件 / symlink 段 / 读失败 → null（防御面）', async () => {
    const nonFileFs = new NonFileLstatFs()
    const p1 = new FileArtifactProvider({ dataDir: DATA_FP, fs: nonFileFs })
    nonFileFs.put(ROOT_FP, 'index.html', '<html>x</html>')
    nonFileFs.nonFiles.add(`${ROOT_FP}/index.html`)
    expect(await p1.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/index.html` })).toBeNull()

    const linkFs = new SymlinkFs()
    const p2 = new FileArtifactProvider({ dataDir: DATA_FP, fs: linkFs })
    linkFs.put(ROOT_FP, 'dir/index.html', '<html>x</html>')
    linkFs.links.add(`${ROOT_FP}/dir`)
    expect(await p2.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/dir/index.html` })).toBeNull()

    const throwFs = new ThrowReadFs()
    const p3 = new FileArtifactProvider({ dataDir: DATA_FP, fs: throwFs })
    throwFs.put(ROOT_FP, 'index.html', '<html>x</html>')
    expect(await p3.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/index.html` })).toBeNull()

    // 逐段 lstat 抛错（路径不可访问）→ safeSegments 捕获返回不可用 → null
    const throwLstatFs = new ThrowLstatFs()
    const p4 = new FileArtifactProvider({ dataDir: DATA_FP, fs: throwLstatFs })
    throwLstatFs.put(ROOT_FP, 'index.html', '<html>x</html>')
    throwLstatFs.throwSuffix = 'index.html'
    expect(await p4.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/index.html` })).toBeNull()
  })

  it('normalizeEntryCase：精确命中 / 大小写不敏感唯一命中 / 多义 null / 非法 rel null / 目录不可读 null / lstat 抛错过滤', () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'Index.HTML', '<html>x</html>')
    fs.put(ROOT_FP, 'sub/File.css', 'x')
    fs.put(ROOT_FP, 'Amb.html', 'a')
    fs.put(ROOT_FP, 'amb.html', 'b')

    expect(provider.normalizeEntryCase(SID_FP, '../x')).toBeNull()
    expect(provider.normalizeEntryCase(SID_FP, '')).toBeNull()
    expect(provider.normalizeEntryCase(SID_FP, 'Index.HTML')).toBe('Index.HTML')
    expect(provider.normalizeEntryCase(SID_FP, 'index.html')).toBe('Index.HTML')
    expect(provider.normalizeEntryCase(SID_FP, 'sub/file.css')).toBe('sub/File.css')
    expect(provider.normalizeEntryCase(SID_FP, 'AMB.html')).toBeNull()
    expect(provider.normalizeEntryCase(SID_FP, 'missing.html')).toBeNull()

    const unreadable = new MemFs()
    unreadable.put(ROOT_FP, 'Index.HTML', 'x')
    unreadable.rootUnreadable = true
    const pUnreadable = new FileArtifactProvider({ dataDir: DATA_FP, fs: unreadable })
    expect(pUnreadable.normalizeEntryCase(SID_FP, 'index.html')).toBeNull()

    const throwLstat = new ThrowLstatFs()
    throwLstat.put(ROOT_FP, 'Index.HTML', 'x')
    throwLstat.throwSuffix = 'Index.HTML'
    const pThrow = new FileArtifactProvider({ dataDir: DATA_FP, fs: throwLstat })
    expect(pThrow.normalizeEntryCase(SID_FP, 'index.html')).toBeNull()
  })

  it('relativeEntryOf：相对 / 树下绝对 / 树外绝对 / 非法相对', () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    expect(provider.relativeEntryOf(SID_FP, 'index.html')).toBe('index.html')
    expect(provider.relativeEntryOf(SID_FP, 'sub/a.css')).toBe('sub/a.css')
    expect(provider.relativeEntryOf(SID_FP, join(ROOT_FP, 'index.html'))).toBe('index.html')
    expect(provider.relativeEntryOf(SID_FP, '/etc/passwd')).toBeNull()
    expect(provider.relativeEntryOf(SID_FP, '../evil')).toBeNull()
  })

  it('persistManifest：非法 entry / symlink 段 → null；成功写 sidecar 并返回 ref；manifestOf 读回/缺失/损坏', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<html>ok</html>')
    expect(await provider.persistManifest(SID_FP, '../evil', {})).toBeNull()

    const linkFs = new SymlinkFs()
    const pLink = new FileArtifactProvider({ dataDir: DATA_FP, fs: linkFs })
    linkFs.put(ROOT_FP, 'index.html', '<html>ok</html>')
    linkFs.links.add(`${ROOT_FP}/index.html`)
    expect(await pLink.persistManifest(SID_FP, 'index.html', { schemaVersion: 1, kind: 'html', entry: 'index.html' })).toBeNull()

    const manifest = { schemaVersion: 1 as const, kind: 'html' as const, entry: 'index.html', title: 'T' }
    const ref = await provider.persistManifest(SID_FP, 'index.html', manifest)
    expect(ref).toMatchObject({ providerId: 'file', artifactId: `${SID_FP}/index.html`, kind: 'html' })
    expect(await provider.manifestOf(SID_FP, 'index.html')).toEqual(manifest)
    expect(await provider.manifestOf(SID_FP, '../evil')).toBeNull()
    expect(await provider.manifestOf(SID_FP, 'other.html')).toBeNull()

    // 损坏 sidecar → manifestOf 返回 null（不抛）
    const sidecarKey = [...fs.files.keys()].find((k) => k.includes('index.html') && k.endsWith('.json') && k !== `${ROOT_FP}/index.html`)!
    expect(sidecarKey).toBeDefined()
    fs.files.set(sidecarKey, Buffer.from('{broken', 'utf8'))
    expect(await provider.manifestOf(SID_FP, 'index.html')).toBeNull()
  })

  it('manifestOf：sidecar 读取抛错 → null（不抛）', async () => {
    const fs = new ManifestReadThrowFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<html>x</html>')
    fs.put(ROOT_FP, 'index.html.artifact.json', JSON.stringify({ schemaVersion: 1, kind: 'html', entry: 'index.html' }))
    expect(await provider.manifestOf(SID_FP, 'index.html')).toBeNull()
  })

  it('entryExists：非法 rel false；合法按存在性返回', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', 'x')
    expect(await provider.entryExists(SID_FP, '../evil')).toBe(false)
    expect(await provider.entryExists(SID_FP, 'index.html')).toBe(true)
    expect(await provider.entryExists(SID_FP, 'missing.html')).toBe(false)
  })

  it('invalidation 订阅者抛错被隔离，后续监听者仍收到；resetBaseline 重建静默', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    fs.put(ROOT_FP, 'index.html', '<p>v1</p>')
    await provider.list(SID_FP)
    const seen: string[] = []
    provider.invalidation.subscribe(() => {
      throw new Error('listener boom')
    })
    provider.invalidation.subscribe((inv) => seen.push(inv.artifactId))
    let offCalls = 0
    const off = provider.invalidation.subscribe(() => offCalls++)
    off()
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      fs.put(ROOT_FP, 'index.html', '<p>v2</p>')
      const res = await provider.reconcile(SID_FP)
      expect(res.status).toBe('complete')
      expect(seen).toEqual([`${SID_FP}/index.html`])
      expect(offCalls).toBe(0)
      expect(warnSpy).toHaveBeenCalled()

      // resetBaseline：下一次 reconcile 重建基线静默（无变化上报）
      provider.resetBaseline(SID_FP)
      fs.put(ROOT_FP, 'index.html', '<p>v3</p>')
      expect(await provider.reconcile(SID_FP)).toEqual({ status: 'complete', changes: [] })
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('默认 fs（真实磁盘 mkdtemp）：walk / read / normalize / persist / manifestOf 全通路', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'taiji-artifact-provider-'))
    try {
      const root = getSessionArtifactsDir(SID_FP, tmp)
      mkdirSync(join(root, 'assets'), { recursive: true })
      writeFileSync(join(root, 'Index.html'), '<html><body>hi</body></html>', 'utf8')
      writeFileSync(join(root, 'assets', 'app.css'), 'body{}', 'utf8')
      symlinkSync(join(root, 'Index.html'), join(root, 'link.html'))

      const provider = new FileArtifactProvider({ dataDir: tmp })
      // 不存在的 artifacts 根（新会话）：walkFiles 返回空而非抛错
      expect(await provider.list('sid-empty')).toEqual([])
      expect(provider.normalizeEntryCase(SID_FP, 'index.html')).toBe('Index.html')
      expect(provider.normalizeEntryCase(SID_FP, 'assets/app.css')).toBe('assets/app.css')

      const refs = await provider.list(SID_FP)
      const ids = refs.map((r) => r.artifactId)
      expect(ids).toContain(`${SID_FP}/Index.html`)
      expect(ids).not.toContain(`${SID_FP}/link.html`)

      const read = await provider.read({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/Index.html` })
      expect(read?.contentType).toBe('text/html; charset=utf-8')
      expect(Buffer.from(read!.bytes).toString('utf8')).toContain('hi')

      expect(await provider.entryExists(SID_FP, 'assets/app.css')).toBe(true)
      const ref = await provider.persistManifest(SID_FP, 'Index.html', {
        schemaVersion: 1,
        kind: 'html',
        entry: 'Index.html',
        title: '标题',
      })
      expect(ref).toMatchObject({ artifactId: `${SID_FP}/Index.html`, kind: 'html', title: '标题' })
      expect(await provider.manifestOf(SID_FP, 'Index.html')).toEqual({
        schemaVersion: 1,
        kind: 'html',
        entry: 'Index.html',
        title: '标题',
      })
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})


describe('ArtifactProviderRegistry（register / listAll 聚合 / invalidation / dispose）', () => {
  function makeProvider(id: string, overrides: Record<string, unknown> = {}) {
    let listener: ((inv: unknown) => void) | undefined
    const unsub = vi.fn()
    const provider = {
      id,
      invalidation: {
        subscribe: vi.fn((l: (inv: unknown) => void) => {
          listener = l
          return unsub
        }),
      },
      list: vi.fn(async () => [{ sessionId: SID_FP, providerId: id, artifactId: `${SID_FP}/index.html`, kind: 'html', revision: 'r1' }]),
      read: vi.fn(async () => ({ bytes: new Uint8Array([1, 2]), contentType: 'text/html' })),
      revisionOf: vi.fn(async () => 'rev-1'),
      ...overrides,
    }
    return {
      provider: provider as never,
      raw: provider,
      unsub,
      fireInvalidation: (inv: unknown) => listener?.(inv),
    }
  }

  it('register / listAll：成功聚合 artifacts；provider 失败落 failedProviderIds + artifact_list_failed 诊断', async () => {
    const registry = new ArtifactProviderRegistry()
    const a = makeProvider('file')
    const b = makeProvider('plan-document', {
      list: vi.fn(async () => {
        throw new Error('provider disk offline')
      }),
      getReconcileError: () => ({ code: 'artifact_scan_failed', message: 'scan', recover: 'retry' }),
    })
    registry.registerProvider(a.provider)
    registry.registerProvider(b.provider)
    expect(registry.getProvider('file' as never)).toBe(a.provider)

    const res = await registry.listAll(SID_FP)
    expect(res.artifacts).toHaveLength(1)
    expect(res.artifacts[0]!.providerId).toBe('file')
    expect([...res.failedProviderIds]).toEqual(['plan-document'])
    const diagCodes = res.diagnostics.map((d) => `${d.providerId}:${d.reconcileError?.code}`)
    expect(diagCodes).toContain('plan-document:artifact_list_failed')
    expect(diagCodes).toContain('plan-document:artifact_scan_failed')
    expect(res.diagnostics.find((d) => d.reconcileError?.code === 'artifact_list_failed')?.reconcileError?.message).toContain('disk offline')

    // read / revisionOf 委托到 provider；未知 provider 返回空值
    const key = { sessionId: SID_FP, providerId: 'file' as never, artifactId: `${SID_FP}/index.html` }
    expect((await registry.read(key))?.contentType).toBe('text/html')
    expect(await registry.revisionOf(key)).toBe('rev-1')
    expect(await registry.read({ ...key, providerId: 'missing' as never })).toBeNull()
    expect(await registry.revisionOf({ ...key, providerId: 'missing' as never })).toBe('')
  })

  it('重复注册同 id：替换旧 provider 并先退订旧 invalidation（warn 留痕）', () => {
    const registry = new ArtifactProviderRegistry()
    const first = makeProvider('file')
    const second = makeProvider('file')
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      registry.registerProvider(first.provider)
      registry.registerProvider(second.provider)
      expect(first.unsub).toHaveBeenCalledTimes(1)
      expect(registry.getProvider('file' as never)).toBe(second.provider)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('onInvalidation：转发 provider 失效；监听者抛错隔离；退订后不再收到', () => {
    const registry = new ArtifactProviderRegistry()
    const p = makeProvider('file')
    registry.registerProvider(p.provider)
    const seen: string[] = []
    const throwSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const offBad = registry.onInvalidation(() => {
        throw new Error('bad listener')
      })
      const offGood = registry.onInvalidation((inv) => {
        seen.push((inv as { artifactId: string }).artifactId)
      })
      p.fireInvalidation({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/index.html`, cause: 'changed' })
      expect(seen).toEqual([`${SID_FP}/index.html`])
      expect(throwSpy).toHaveBeenCalled()
      offBad()
      offGood()
      p.fireInvalidation({ sessionId: SID_FP, providerId: 'file', artifactId: `${SID_FP}/other.html`, cause: 'changed' })
      expect(seen).toEqual([`${SID_FP}/index.html`])
    } finally {
      throwSpy.mockRestore()
    }
  })

  it('dispose：退订全部 provider 并清空注册表（read/revisionOf 回落空值）', async () => {
    const registry = new ArtifactProviderRegistry()
    const p = makeProvider('file')
    registry.registerProvider(p.provider)
    registry.dispose()
    expect(p.unsub).toHaveBeenCalledTimes(1)
    expect(registry.getProvider('file' as never)).toBeUndefined()
    const key = { sessionId: SID_FP, providerId: 'file' as never, artifactId: `${SID_FP}/index.html` }
    expect(await registry.read(key)).toBeNull()
    expect(await registry.revisionOf(key)).toBe('')
  })
})


/**
 * 产物 HTTP 端点状态码单测（remote-host-parity E3/F8）——进程内驱动
 * createArtifactHttpHandler（stub req/res + fake fsOps，无真实监听端口）。
 *
 * 覆盖 api.md「HTTP 端点」状态码与响应头语义：
 * - 200：合法票据读取；响应头 no-store / no-referrer / nosniff / 无 Set-Cookie；
 *   .html 附加内容级 CSP（origin 从 Host 派生、无 `*`、无裸 `http:` 泛源、frame-ancestors 'self'）；
 *   子资源按扩展名 Content-Type；目录请求映射 index.html；
 * - 拒绝矩阵（EP2/EP4 进程内等价）：405 非 GET / 400 结构缺失 / 403 无-错-过期-跨 session
 *   票据-非法 sid / 403 穿越-编码注入-symlink 逃逸-非 artifacts 域 / 404 树内不存在 /
 *   413 超限预判 / 500 读失败；错误文档可读且不反射路径与票据；
 * - 日志剥票据：访问日志不含票据明文（vi.spyOn console.log）。
 */

const SID_HTTP = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'
const SID_HTTP_B = '0199bbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb'

interface RecordedResponse { // oe-exempt:20261216:test:测试 stub 响应收集形状（本文件专用）
  status: number | undefined
  headers: Record<string, unknown>
  body: string
}

function stubReqRes(method: string, url: string, host = 'localhost:51337'): { req: IncomingMessage; res: ServerResponse; recorded: RecordedResponse } {
  const recorded: RecordedResponse = { status: undefined, headers: {}, body: '' }
  const req = { method, url, headers: { host } } as unknown as IncomingMessage
  const res = {
    writeHead: (status: number, headers?: Record<string, unknown>) => {
      recorded.status = status
      recorded.headers = headers ?? {}
    },
    end: (body?: unknown) => {
      recorded.body = String(body ?? '')
    },
  } as unknown as ServerResponse
  return { req, res, recorded }
}

function makeEnv(opts: { bigFile?: boolean; readFails?: boolean; statRace?: boolean; sessionExists?: (sid: string) => boolean } = {}) {
  const root = join('/fake-data', 'ext-sessions', SID_HTTP, 'artifacts')
  const rootB = join('/fake-data', 'ext-sessions', SID_HTTP_B, 'artifacts')
  const files = new Set([join(root, 'index.html'), join(root, 'assets', 'index.html'), join(root, 'assets', 'app.js'), join(root, 'img.png'), join(root, 'LICENSE')])
  const dirs = new Set([root, rootB, join(root, 'assets')])
  if (opts.bigFile) files.add(join(root, 'big.html'))
  let statCalls = 0
  const fsOps: ArtifactFsOps = {
    realpath: (p) => {
      if (files.has(p) || dirs.has(p)) return p
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    statSync: (p) => {
      if (opts.statRace && p === join(root, 'index.html')) {
        statCalls += 1
        if (statCalls > 1) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      return {
        isDirectory: () => dirs.has(p),
        isFile: () => files.has(p),
        size: opts.bigFile && p.endsWith('big.html') ? ARTIFACT_MAX_RESPONSE_BYTES + 1 : 42,
      }
    },
    readFileSync: (p) => {
      if (opts.readFails) throw new Error('disk error')
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return Buffer.from(p.endsWith('.html') ? '<html><body>artifact-page-marker</body></html>' : 'bytes')
    },
  }
  const svc = new ArtifactService({
    sessionExists: opts.sessionExists ?? ((sid) => sid === SID_HTTP || sid === SID_HTTP_B),
    dataDir: '/fake-data',
    fsOps,
  })
  const handler = createArtifactHttpHandler(svc)
  const issue = (sessionId: string, connectionId = 'conn-1') => svc.issueTicket(sessionId, connectionId)
  return { svc, handler, issue, root, rootB }
}

async function call(handler: ReturnType<typeof createArtifactHttpHandler>, method: string, url: string) {
  const { req, res, recorded } = stubReqRes(method, url)
  await handler(req, res)
  return recorded
}

afterEach(() => {
    vi.restoreAllMocks()
})

describe('产物端点分派判定（isArtifactRequestPath / parseArtifactRequest）', () => {
  it('前缀命中：/artifact/ 开头；相邻路径不误判', () => {
    expect(isArtifactRequestPath('/artifact/sid/t/rel')).toBe(true)
    expect(isArtifactRequestPath('/artifact/sid/t/rel?r=2')).toBe(true)
    expect(isArtifactRequestPath('/artifactology')).toBe(false)
    expect(isArtifactRequestPath('/health')).toBe(false)
    expect(isArtifactRequestPath(undefined)).toBe(false)
  })

  it('段解析：sid/ticket/rel 三段；空 rel 段 = 目录根形态；缺 ticket → 结构缺失', () => {
    const ok = parseArtifactRequest('/artifact/sid-abc/tick-xyz/rel.html')
    expect(ok).toEqual({ ok: true, sessionId: 'sid-abc', ticket: 'tick-xyz', encodedRel: 'rel.html' })
    expect(parseArtifactRequest('/artifact/sid-abc/tick-xyz/')).toEqual({ ok: true, sessionId: 'sid-abc', ticket: 'tick-xyz', encodedRel: '' })
    expect(parseArtifactRequest('/artifact/sid-abc').ok).toBe(false)
    // 空 sid 段 / 空 ticket 段 → 同一结构缺失（400）
    expect(parseArtifactRequest('/artifact//tick-xyz/index.html').ok).toBe(false)
    expect(parseArtifactRequest('/artifact/sid-abc//index.html').ok).toBe(false)
  })
})

describe('产物端点 200 语义（EP1 进程内等价）', () => {
  it('合法票据读 HTML：200 + 全响应头 + CSP（origin 派生自 Host，无泛源）+ 内容', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    expect(recorded.status).toBe(200)
    expect(recorded.headers['Cache-Control']).toBe('no-store')
    expect(recorded.headers['Referrer-Policy']).toBe('no-referrer')
    expect(recorded.headers['X-Content-Type-Options']).toBe('nosniff')
    expect(recorded.headers['Set-Cookie']).toBeUndefined()
    const csp = String(recorded.headers['Content-Security-Policy'] ?? '')
    expect(csp).toContain("script-src 'unsafe-inline' http://localhost:51337")
    expect(csp).toContain("frame-ancestors 'self'")
    expect(csp).toContain("default-src 'none'")
    expect(csp).not.toContain('*')
    expect(csp).not.toMatch(/(script|style|img|media)-src[^;]*\bhttp:(?!\/\/localhost)/)
    expect(recorded.body).toContain('artifact-page-marker')
    expect(recorded.headers['Content-Type']).toBe('text/html; charset=utf-8')
  })

  it('子资源按扩展名 Content-Type；HTML 之外无 CSP', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const js = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/assets/app.js`)
    expect(js.status).toBe(200)
    expect(js.headers['Content-Type']).toBe('text/javascript; charset=utf-8')
    expect(js.headers['Content-Security-Policy']).toBeUndefined()
    const png = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/img.png`)
    expect(png.headers['Content-Type']).toBe('image/png')
    const unknown = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/data.bin`)
    expect(unknown.status).toBe(404) // 未登记文件 → 404（非 octet-stream 假 200）
    // 无扩展名文件：octet-stream 兜底且不挂 CSP
    const dotless = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/LICENSE`)
    expect(dotless.status).toBe(200)
    expect(dotless.headers['Content-Type']).toBe('application/octet-stream')
    expect(dotless.headers['Content-Security-Policy']).toBeUndefined()
  })

  it('目录请求映射 index.html（有则 200 + CSP；无则 404）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    // 目录形态 URL（尾随 /）：resolve 剥尾斜杠后 stat 命中目录 → 映射 assets/index.html
    const withIndex = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/assets/`)
    expect(withIndex.status).toBe(200)
    expect(withIndex.body).toContain('artifact-page-marker')
    expect(withIndex.headers['Content-Security-Policy']).toBeDefined()
    // 无 index.html 的目录：根目录形态此处 files 已含 root/index.html → 映射 200；
    // 无 index 的目录用「穿越矩阵」外单独用例覆盖（见下方 noIndex）
  })

  it('无 index.html 的目录请求 → 404 可读错误文档', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    // assets 目录的 index.html 从 fake 移除（临时构造一个无 index 的环境）：直接用不存在的子目录
    const noIndex = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/assets/empty/`)
    expect(noIndex.status).toBe(404)
  })

  it('缺 Host 头 → CSP origin 兜底 http://127.0.0.1', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const { req, res, recorded } = stubReqRes('GET', `/artifact/${SID_HTTP}/${ticket}/index.html`, '')
    await env.handler(req, res)
    expect(recorded.status).toBe(200)
    expect(String(recorded.headers['Content-Security-Policy'] ?? '')).toContain("script-src 'unsafe-inline' http://127.0.0.1")
  })

  it('bridge=1 + revision/loadId → 内存注入桥脚本（磁盘字节语义不变）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html?bridge=1&revision=rev-7&loadId=load-9`)
    expect(recorded.status).toBe(200)
    expect(recorded.body).toContain('__TAIJI_ARTIFACT__')
    expect(recorded.body).toContain(`"artifactId":"${SID_HTTP}/index.html"`)
    expect(recorded.body).toContain('"revision":"rev-7"')
    expect(recorded.body).toContain('"loadId":"load-9"')
    expect(recorded.body).toContain('<script data-tj-bridge=')
    expect(recorded.headers['Content-Security-Policy']).toBeDefined()
    expect(recorded.headers['Content-Length']).toBe(String(Buffer.byteLength(recorded.body, 'utf8')))
  })

  it('bridge 注入失败 → 降级返回原字节 + warn 留痕（不阻断响应）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const warnings: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    bridgeMockState.throwInject = true
    try {
      const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html?bridge=1&revision=r&loadId=l`)
      expect(recorded.status).toBe(200)
      expect(recorded.body).toContain('artifact-page-marker')
      expect(recorded.body).not.toContain('__TAIJI_ARTIFACT__')
      expect(warnings.some((w) => w.includes('bridge injection failed'))).toBe(true)
    } finally {
      bridgeMockState.throwInject = false
    }
  })

  it('buildArtifactDocumentCsp：指令集逐项对齐 api.md（禁 * 与裸 http: 泛源）', () => {
    const csp = buildArtifactDocumentCsp('http://10.0.0.2:51337')
    expect(csp).toBe("default-src 'none'; script-src 'unsafe-inline' http://10.0.0.2:51337; style-src 'unsafe-inline' http://10.0.0.2:51337; img-src data: blob: http://10.0.0.2:51337; font-src data:; media-src http://10.0.0.2:51337 data:; frame-ancestors 'self'")
  })
})

describe('产物端点拒绝矩阵（EP2/EP4 进程内等价）', () => {
  it('405：非 GET 方法（POST/DELETE）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const post = await call(env.handler, 'POST', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    expect(post.status).toBe(405)
    expect(post.headers['Allow']).toBe('GET')
    const del = await call(env.handler, 'DELETE', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    expect(del.status).toBe(405)
  })

  it('400：缺 ticket 段（请求形态非法）；带 ticket 无 rel = 目录根 → 非形态错误', async () => {
    const env = makeEnv()
    expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}`)).status).toBe(400)
  })

  it('403：无票据（错票据）/ 跨 session 票据 / 非法 sessionId', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/forged-ticket/index.html`)).status).toBe(403)
    // 跨 session：A 票请求 B 的树
    expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP_B}/${ticket}/index.html`)).status).toBe(403)
    // 非法 sessionId（票表 miss → 同一 403 拒绝面）
    expect((await call(env.handler, 'GET', `/artifact/bad%2Fsid/${ticket}/index.html`)).status).toBe(403)
  })

  it('403：穿越 / 编码注入 / 绝对路径注入（外部哨兵内容不出现）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    for (const rel of ['..%2fsecret.txt', '%2e%2e%2fsecret.txt', '%2fetc%2fpasswd']) {
      const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/${rel}`)
      expect(recorded.status, rel).toBe(403)
      expect(recorded.body).not.toContain('secret')
      expect(recorded.body).not.toContain('passwd')
      expect(recorded.body).not.toContain(rel)
    }
  })

  it('403：非 artifacts 域（image-cache / plugin-data.json 形态越界）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/..%2fimage-cache%2fx.png`)).status).toBe(403)
    expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/..%2fplugin-data.json`)).status).toBe(403)
  })

  it('双重编码：单层解码后是树内字面 % 路径名 → 树内不存在 404（拒绝面，哨兵不可达）', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/%252e%252e%252fsecret.txt`)
    expect(recorded.status).toBe(404)
    expect(recorded.body).not.toContain('secret')
  })

  it('404：树内不存在 → 可读错误文档，不回显路径', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/missing-page.html`)
    expect(recorded.status).toBe(404)
    expect(recorded.body).toContain('产物不存在')
    expect(recorded.body).not.toContain('missing-page')
  })

  it('413：超过 ARTIFACT_MAX_RESPONSE_BYTES（stat 预判不截断）', async () => {
    const env = makeEnv({ bigFile: true })
    const { ticket } = env.issue(SID_HTTP)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/big.html`)
    expect(recorded.status).toBe(413)
  })

  it('403：票据有效但会话已不存在（hasSession false）', async () => {
    let exists = true
    const env = makeEnv({ sessionExists: () => exists })
    const { ticket } = env.issue(SID_HTTP)
    exists = false
    const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    expect(recorded.status).toBe(403)
    expect(recorded.body).toContain('会话不存在')
  })

  it('404：归属通过后 stat 竞态删除 → 404 可读错误文档', async () => {
    const env = makeEnv({ statRace: true })
    const { ticket } = env.issue(SID_HTTP)
    const recorded = await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    expect(recorded.status).toBe(404)
    expect(recorded.body).toContain('产物不存在')
  })

  it('500：处理器内部异常兜底 → 可读错误文档（不抛崩），访问日志记 500', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    const throwingService = {
      validateTicket: () => {
        throw new Error('ticket store boom')
      },
    } as unknown as ArtifactService
    const handler = createArtifactHttpHandler(throwingService)
    const recorded = await call(handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    expect(recorded.status).toBe(500)
    expect(recorded.body).toContain('服务端内部错误')
    expect(logs.some((l) => l.includes('status=500'))).toBe(true)
  })

  it('500 兜底：写响应本身失败（客户端断开）→ warn 留痕且不抛', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const warnings: string[] = []
    const logs: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    const throwingService = {
      validateTicket: () => {
        throw new Error('ticket store boom')
      },
    } as unknown as ArtifactService
    const handler = createArtifactHttpHandler(throwingService)
    const req = { method: 'GET', url: `/artifact/${SID_HTTP}/${ticket}/index.html`, headers: { host: 'localhost' } } as unknown as IncomingMessage
    const res = {
      writeHead: () => {
        throw new Error('ERR_STREAM_DESTROYED')
      },
      end: () => undefined,
    } as unknown as ServerResponse
    await expect(handler(req, res)).resolves.toBeUndefined()
    expect(warnings.some((w) => w.includes('failed to send internal error response'))).toBe(true)
    expect(logs.some((l) => l.includes('status=500'))).toBe(true)
  })

  it('500：读取失败 → 内部错误文档，进程存活（后续请求仍可服务）', async () => {
    const failing = makeEnv({ readFails: true })
    const { ticket } = failing.issue(SID_HTTP)
    const recorded = await call(failing.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    expect(recorded.status).toBe(500)
    const healthy = makeEnv()
    const { ticket: healthyTicket } = healthy.issue(SID_HTTP)
    expect((await call(healthy.handler, 'GET', `/artifact/${SID_HTTP}/${healthyTicket}/index.html`)).status).toBe(200)
  })
})

describe('票据生命周期经端点（EP3 进程内等价）', () => {
  it('过期票 403 → 重取新票 200；连接撤销后旧票 403 → 新连接票 200', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const env = makeEnv()
      const { ticket } = env.issue(SID_HTTP, 'conn-1')
      expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)).status).toBe(200)
      vi.setSystemTime(1_000_000 + 30 * 60 * 1000 + 1)
      expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)).status).toBe(403)
      const { ticket: renewed } = env.issue(SID_HTTP, 'conn-1')
      expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${renewed}/index.html`)).status).toBe(200)
      // 轮换：同连接同 session 重签旧票失效
      expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)).status).toBe(403)
      // 连接撤销
      env.svc.revokeConnection('conn-1')
      expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${renewed}/index.html`)).status).toBe(403)
      const { ticket: other } = env.issue(SID_HTTP, 'conn-2')
      expect((await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${other}/index.html`)).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('访问日志剥票据（EP1 日志纪律）', () => {
  it('console.log 不含票据明文，只含 sid 与状态码', async () => {
    const env = makeEnv()
    const { ticket } = env.issue(SID_HTTP)
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    await call(env.handler, 'GET', `/artifact/${SID_HTTP}/${ticket}/index.html`)
    await call(env.handler, 'GET', `/artifact/${SID_HTTP}/bad-ticket/index.html`)
    expect(logs.length).toBeGreaterThanOrEqual(2)
    for (const line of logs) {
      expect(line).not.toContain(ticket)
      expect(line).toContain('sid=')
    }
    spy.mockRestore()
  })
})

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

const SID_MH = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

function ticketMsg(id = 'm1'): ClientMessage {
  return { type: 'artifact.ticket', id, payload: { sessionId: SID_MH } } as unknown as ClientMessage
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
    expect(issueTicket).toHaveBeenCalledExactlyOnceWith(SID_MH, 'artifact-conn-1')
    expect(ctx.connectionIdOf).toHaveBeenCalledWith(WS)
    expect(cap.replies).toEqual([
      { id: 'm1', type: 'artifact.ticket:result', payload: { ticket: 'tkt-abc', expiresAt: 12345 } },
    ])
    expect(cap.errors).toHaveLength(0)
  })

  it('ArtifactTicketError(invalid_session) → error envelope 透传 code + sessionId details', async () => {
    const { cap, handler } = makeHandler(vi.fn(() => {
      throw new ArtifactTicketError('invalid_session', SID_MH)
    }))
    await handler.handleArtifactMessage(ticketMsg(), WS)
    expect(cap.errors).toEqual([
      { id: 'm1', code: 'invalid_session', message: 'invalid session id', details: { sessionId: SID_MH } },
    ])
    expect(cap.replies).toHaveLength(0)
  })

  it('ArtifactTicketError(not_found) → code not_found', async () => {
    const { cap, handler } = makeHandler(vi.fn(() => {
      throw new ArtifactTicketError('not_found', SID_MH)
    }))
    await handler.handleArtifactMessage(ticketMsg(), WS)
    expect(cap.errors).toEqual([
      { id: 'm1', code: 'not_found', message: 'session not found', details: { sessionId: SID_MH } },
    ])
    expect(cap.replies).toHaveLength(0)
  })

  it('非预期异常 → fallback code artifact_failed（sessionId details 保留）', async () => {
    const { cap, handler } = makeHandler(vi.fn(() => {
      throw new Error('boom')
    }))
    await handler.handleArtifactMessage(ticketMsg(), WS)
    expect(cap.errors).toEqual([
      { id: 'm1', code: 'artifact_failed', message: 'boom', details: { sessionId: SID_MH } },
    ])
    expect(cap.replies).toHaveLength(0)
  })
})

// ── server-artifact-wiring（RuntimeServer 产物域接线）────────────────────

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
    expect(artifactService.issueTicket).toHaveBeenCalledExactlyOnceWith(SID_MH, 'artifact-conn-1')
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
    expect(artifactService.issueTicket).toHaveBeenCalledWith(SID_MH, 'artifact-conn-1')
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

describe('ARTIFACT_MARKER publish：ArtifactRepository 唯一发布写口', () => {
  function makePublishCtx() {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    const registry = new ArtifactProviderRegistry()
    registry.registerProvider(provider)
    const base = makeCtx()
    const ctx: ArtifactFeatureHandlerContext = {
      ...base.ctx,
      providerRegistry: registry,
      fileProvider: provider,
      artifactRepository: new ArtifactRepository(provider),
    }
    const handler = new ArtifactFeatureMessageHandler(ctx)
    const publish = async (params: Record<string, unknown>) => {
      await handler.handleMarker('req-pub', SID_FP, 'publish', params)
      return base.markerResponses.at(-1)?.data as
        | { ok?: boolean; error?: { code: string; message: string; recover: string }; ref?: { artifactId: string; revision: string; origin?: unknown; kind: string }; manifest?: Record<string, unknown> }
        | undefined
    }
    return { fs, provider, publish, root: getSessionArtifactsDir(SID_FP, DATA_FP) }
  }

  it('发布 plan 快照：写内容 + sidecar（origin 派生 + supportingFiles 显式 []）+ reconcile + 读回 ref', async () => {
    const { publish, fs, root } = makePublishCtx()
    const res = await publish({
      namespace: 'plan',
      subDir: 'slug-a',
      fileName: 'design.md',
      content: '# v1',
      kind: 'markdown',
      format: 'markdown',
      supportingFiles: [],
    })
    expect(res?.error).toBeUndefined()
    expect(res?.ref?.artifactId).toBe(`${SID_FP}/plan/slug-a/design.md`)
    expect(res?.ref?.origin).toEqual({ kind: 'plan', refId: 'slug-a' })
    expect(res?.manifest?.supportingFiles).toEqual([])
    expect(fs.files.get(`${root}/plan/slug-a/design.md`)?.toString('utf8')).toBe('# v1')
    expect(fs.files.has(`${root}/plan/slug-a/design.md.artifact.json`)).toBe(true)
  })

  it('重登同路径：artifactId 不变、revision 变；同目录兄弟文档互不串 revision（supportingFiles:[] 生效）', async () => {
    const { publish } = makePublishCtx()
    const a1 = await publish({ namespace: 'plan', subDir: 's', fileName: 'a.md', content: 'A1', kind: 'markdown', format: 'markdown', supportingFiles: [] })
    const b1 = await publish({ namespace: 'plan', subDir: 's', fileName: 'b.md', content: 'B1', kind: 'markdown', format: 'markdown', supportingFiles: [] })
    const a2 = await publish({ namespace: 'plan', subDir: 's', fileName: 'a.md', content: 'A2', kind: 'markdown', format: 'markdown', supportingFiles: [] })
    expect(a1?.ref?.artifactId).toBe(a2?.ref?.artifactId)
    expect(a2?.ref?.revision).not.toBe(a1?.ref?.revision)
    // 发布 b 不改变 a 的 revision（同目录无 sidecar 归属串扰）
    const { publish: p2 } = makePublishCtx()
    const x1 = await p2({ namespace: 'plan', subDir: 's', fileName: 'x.md', content: 'X', kind: 'markdown', format: 'markdown', supportingFiles: [] })
    const y = await p2({ namespace: 'plan', subDir: 's', fileName: 'y.md', content: 'Y', kind: 'markdown', format: 'markdown', supportingFiles: [] })
    const x2 = await p2({ namespace: 'plan', subDir: 's', fileName: 'x.md', content: 'X', kind: 'markdown', format: 'markdown', supportingFiles: [] })
    expect(y?.ref?.artifactId).toBe(`${SID_FP}/plan/s/y.md`)
    expect(x2?.ref?.revision).toBe(x1?.ref?.revision)
    expect(b1?.ref?.artifactId).toBe(`${SID_FP}/plan/s/b.md`)
  })

  it('canvas 命名空间：origin refId = canvasId；present:true 触发 artifact.present 广播', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    const registry = new ArtifactProviderRegistry()
    registry.registerProvider(provider)
    const base = makeCtx()
    const ctx: ArtifactFeatureHandlerContext = { ...base.ctx, providerRegistry: registry, fileProvider: provider, artifactRepository: new ArtifactRepository(provider) }
    const handler = new ArtifactFeatureMessageHandler(ctx)
    await handler.handleMarker('req-pub', SID_FP, 'publish', {
      namespace: 'canvas',
      subDir: 'cvs-abc12345',
      fileName: 'planning-doc.md',
      content: '# doc',
      kind: 'markdown',
      format: 'markdown',
      supportingFiles: [],
      present: true,
    })
    const data = base.markerResponses[0]?.data as { ref?: { artifactId: string; origin?: unknown } }
    expect(data.ref?.artifactId).toBe(`${SID_FP}/canvas/cvs-abc12345/planning-doc.md`)
    expect(data.ref?.origin).toEqual({ kind: 'canvas', refId: 'cvs-abc12345' })
    expect(base.broadcasts.some((b) => b.type === 'artifact.present')).toBe(true)
  })

  it('路径穿越 / 非法 namespace / 词表外 kind 拒绝且不写盘', async () => {
    const { publish, fs } = makePublishCtx()
    const badName = await publish({ namespace: 'plan', subDir: 's', fileName: '../x.md', content: 'x', kind: 'markdown' })
    expect(badName?.error?.code).toBe('entry_out_of_scope')
    const badSub = await publish({ namespace: 'plan', subDir: '../s', fileName: 'x.md', content: 'x', kind: 'markdown' })
    expect(badSub?.error?.code).toBe('entry_out_of_scope')
    const badNs = await publish({ namespace: 'other', subDir: 's', fileName: 'x.md', content: 'x', kind: 'markdown' })
    expect(badNs?.error?.code).toBe('invalid_params')
    const badKind = await publish({ namespace: 'plan', subDir: 's', fileName: 'x.md', content: 'x', kind: 'nope' })
    expect(badKind?.error?.code).toBe('manifest_invalid')
    expect(fs.files.size).toBe(0)
  })

  it('reconcile 失败显式返回结构化错误（不冒充成功）', async () => {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    const origPersist = provider.persistManifest.bind(provider)
    provider.persistManifest = async (...args) => {
      const res = await origPersist(...args)
      fs.failWalk = true
      return res
    }
    const base = makeCtx()
    const handler = new ArtifactFeatureMessageHandler({
      ...base.ctx,
      providerRegistry: new ArtifactProviderRegistry(),
      fileProvider: provider,
      artifactRepository: new ArtifactRepository(provider),
    })
    await handler.handleMarker('req-pub', SID_FP, 'publish', {
      namespace: 'plan',
      subDir: 's',
      fileName: 'x.md',
      content: 'X',
      kind: 'markdown',
    })
    const data = base.markerResponses[0]?.data as { ok?: boolean; error?: { code: string } }
    expect(data.ok).toBe(false)
    expect(data.error?.code).toBe('artifact_scan_failed')
  })
})

describe('ArtifactFeatureMessageHandler.invokeAction（bridge 方法共用入口）', () => {
  it('领域拒绝抛 ArtifactActionError（业务原始错误码透传，不压成 invalid_params）', async () => {
    const base = makeMarkerCtx()
    const handler = new ArtifactFeatureMessageHandler(base.ctx)
    await expect(
      handler.invokeAction(SID_FM, 'present', { key: { sessionId: 'other-session', providerId: 'file', artifactId: 'a.html' } }),
    ).rejects.toMatchObject({ code: 'ownership_mismatch', hint: expect.stringContaining('省略 key.sessionId') })
    await expect(
      handler.invokeAction(SID_FM, 'present', { key: { providerId: 'file', artifactId: 'missing.html' } }),
    ).rejects.toMatchObject({ code: 'artifact_not_found' })
    await expect(
      handler.invokeAction(SID_FM, 'bogus', {}),
    ).rejects.toBeInstanceOf(ArtifactActionError)
  })

  it('成功动作返回领域结果（与 marker 应答同一份数据）', async () => {
    const listSpy = vi.fn(async () => ({ threads: [], views: {} }))
    const base = makeMarkerCtx()
    base.ctx.commentService = { list: listSpy, execute: vi.fn() } as never
    const handler = new ArtifactFeatureMessageHandler(base.ctx)
    await expect(handler.invokeAction(SID_FM, 'comments_list', {})).resolves.toEqual({ threads: [] })
    expect(listSpy).toHaveBeenCalledWith(SID_FM, undefined)
  })
})


// ======================================================================
// 增量覆盖补强（Gate-1.6）：buildPublishInput 校验失败腿全词表 /
// ArtifactRepository 发布失败腿 / supportingFiles 校验 / 符号链接写穿拒绝
// ======================================================================

describe('buildPublishInput 校验失败腿（纯装配契约）', () => {
  const base = { namespace: 'plan' as const, fileName: 'draft.md', kind: 'markdown' }

  it('namespace 词表外 → invalid_params（取值指引随行）', () => {
    const r = buildPublishInput({ ...base, namespace: 'mystery' as never })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.code).toBe('invalid_params')
      expect(r.error.message).toContain('publish namespace 非法')
      expect(r.error.recover).toContain('plan / canvas')
    }
  })

  it('fileName 带路径分隔 / 绝对路径 → entry_out_of_scope（单段文件名约束）', () => {
    for (const bad of ['a/b.md', '/abs.md', '../up.md', '']) {
      const r = buildPublishInput({ ...base, fileName: bad })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.code).toBe('entry_out_of_scope')
    }
  })

  it('subDir 非法（.. 段 / 绝对路径 / 反斜杠）→ entry_out_of_scope', () => {
    for (const bad of ['..', '/abs', 'a\\b', 'seg/..']) {
      const r = buildPublishInput({ ...base, subDir: bad })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error.code).toBe('entry_out_of_scope')
    }
  })

  it('manifest kind / format / target 词表闭集校验（逐键 manifest_invalid）', () => {
    const kind = buildPublishInput({ ...base, kind: 'spreadsheet' })
    expect(kind.ok).toBe(false)
    if (!kind.ok) expect(kind.error.code).toBe('manifest_invalid')
    const format = buildPublishInput({ ...base, format: 'binary' })
    expect(format.ok).toBe(false)
    if (!format.ok) expect(format.error.code).toBe('manifest_invalid')
    const target = buildPublishInput({ ...base, target: 'nowhere' })
    expect(target.ok).toBe(false)
    if (!target.ok) expect(target.error.code).toBe('manifest_invalid')
  })

  it('supportingFiles 逐项范围校验：越界项整批拒绝；合法项归一进 manifest', () => {
    const bad = buildPublishInput({ ...base, supportingFiles: ['ok.txt', '/escape.png'] })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error.code).toBe('supporting_file_out_of_scope')
    const good = buildPublishInput({ ...base, supportingFiles: ['assets/a.css', 'b.json'] })
    expect(good.ok).toBe(true)
    if (good.ok) expect(good.manifest.supportingFiles).toEqual(['assets/a.css', 'b.json'])
  })
})

describe('ArtifactRepository.publishArtifact 失败腿（发布唯一写口的结构化拒绝面）', () => {
  const manifest = (entry: string): ArtifactManifest => ({
    schemaVersion: 1,
    kind: 'markdown',
    entry,
    origin: { kind: 'plan', refId: 's' },
  })

  function repoWith(stub: Partial<Record<'persistEntryContent' | 'persistManifest' | 'reconcile' | 'refOf', unknown>>): ArtifactRepository {
    return new ArtifactRepository({
      persistEntryContent: stub.persistEntryContent ?? (async () => {}),
      persistManifest: stub.persistManifest ?? (async () => ({ sessionId: SID_FP, providerId: 'file', artifactId: `x`, kind: 'markdown', revision: 'r1' })),
      reconcile: stub.reconcile ?? (async () => ({ status: 'complete', changes: [] })),
      refOf: stub.refOf ?? (async () => ({ sessionId: SID_FP, providerId: 'file', artifactId: 'x', kind: 'markdown', revision: 'r1' })),
    } as never)
  }

  it('entry 路径非法 → entry_out_of_scope（树内相对 POSIX 路径约束）', async () => {
    const repo = repoWith({})
    const r = await repo.publishArtifact({ sessionId: SID_FP, entry: '../escape.md', content: 'x', manifest: manifest('../escape.md') })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.code).toBe('entry_out_of_scope')
      expect(r.error.recover).toContain('无 ..')
    }
  })

  it('manifest.entry 与发布 entry 不一致 → manifest_invalid（发布时二者必须相等）', async () => {
    const repo = repoWith({})
    const r = await repo.publishArtifact({ sessionId: SID_FP, entry: 'plan/draft.md', content: 'x', manifest: manifest('plan/other.md') })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe('manifest_invalid')
  })

  it('内容写盘抛错 → artifact_store_unwritable（写权限恢复指引）', async () => {
    const repo = repoWith({ persistEntryContent: async () => { throw new Error('EACCES') } })
    const r = await repo.publishArtifact({ sessionId: SID_FP, entry: 'plan/draft.md', content: 'x', manifest: manifest('plan/draft.md') })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.code).toBe('artifact_store_unwritable')
      expect(r.error.message).toContain('EACCES')
    }
  })

  it('manifest 写盘抛错 / 未产出清单项 → artifact_store_unwritable 两腿', async () => {
    const thrower = repoWith({ persistManifest: async () => { throw new Error('disk full') } })
    const r1 = await thrower.publishArtifact({ sessionId: SID_FP, entry: 'plan/draft.md', content: 'x', manifest: manifest('plan/draft.md') })
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error.message).toContain('disk full')
    const nuller = repoWith({ persistManifest: async () => null })
    const r2 = await nuller.publishArtifact({ sessionId: SID_FP, entry: 'plan/draft.md', content: 'x', manifest: manifest('plan/draft.md') })
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.error.message).toContain('未产出清单项')
  })

  it('reconcile error / 读回 refOf 空 → 结构化失败（发布后读回为空不冒充成功）', async () => {
    const scanFail = repoWith({ reconcile: async () => ({ status: 'error', error: { code: 'artifact_scan_failed', message: 'walk failed', recover: 'retry' } }) })
    const r1 = await scanFail.publishArtifact({ sessionId: SID_FP, entry: 'plan/draft.md', content: 'x', manifest: manifest('plan/draft.md') })
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error.code).toBe('artifact_scan_failed')
    const ghost = repoWith({ refOf: async () => null })
    const r2 = await ghost.publishArtifact({ sessionId: SID_FP, entry: 'plan/draft.md', content: 'x', manifest: manifest('plan/draft.md') })
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.error.message).toContain('发布后读回产物清单项为空')
  })
})

describe('ArtifactFeatureMessageHandler publish supportingFiles 校验（bridge 面归一）', () => {
  /** makePublishCtx 同款 harness（makeCtx 为顶层 helper，本描述块独立装配） */
  function makeSupportingCtx() {
    const fs = new MemFs()
    const provider = new FileArtifactProvider({ dataDir: DATA_FP, fs })
    const registry = new ArtifactProviderRegistry()
    registry.registerProvider(provider)
    const base = makeCtx()
    const ctx: ArtifactFeatureHandlerContext = { ...base.ctx, providerRegistry: registry, fileProvider: provider, artifactRepository: new ArtifactRepository(provider) }
    const handler = new ArtifactFeatureMessageHandler(ctx)
    const publish = async (params: Record<string, unknown>) => {
      await handler.handleMarker('req-pub', SID_FP, 'publish', params)
      return base.markerResponses.at(-1)?.data as
        | { ok?: boolean; error?: { code: string }; manifest?: Record<string, unknown>; ref?: { artifactId: string } }
        | undefined
    }
    return { fs, publish }
  }

  it('supportingFiles 越界项 → supporting_file_out_of_scope 整批拒绝；合法项随 manifest 落盘', async () => {
    const { publish, fs } = makeSupportingCtx()
    const bad = await publish({ namespace: 'plan', subDir: 's', fileName: 'x.md', content: 'x', kind: 'markdown', supportingFiles: ['/abs.png'] })
    expect(bad?.error?.code).toBe('supporting_file_out_of_scope')
    const good = await publish({ namespace: 'plan', subDir: 's', fileName: 'x.md', content: 'x', kind: 'markdown', supportingFiles: ['assets/a.css'] })
    // publish 成功应答 = { ref, manifest }（无 ok 信封字段）
    expect((good?.manifest as { supportingFiles?: string[] } | undefined)?.supportingFiles).toEqual(['assets/a.css'])
    expect(good?.ref?.artifactId).toBe(`${SID_FP}/plan/s/x.md`)
    expect(fs.files.size).toBeGreaterThan(0)
  })
})

describe('FileArtifactProvider.persistEntryContent 写穿防护（真实 fs）', () => {
  it('路径段含符号链接 → 拒绝写穿（错误文案指向 entry）；非 ENOENT 探测错误原样上抛', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'taiji-artifact-symlink-'))
    try {
      const provider = new FileArtifactProvider({ dataDir: tmp })
      const root = getSessionArtifactsDir(SID_FP, tmp)
      mkdirSync(join(root, 'plan'), { recursive: true })
      // 段符号链接：plan/link → 树外目录
      symlinkSync(tmpdir(), join(root, 'plan', 'link'))
      await expect(provider.persistEntryContent(SID_FP, 'plan/link/escape.md', 'x'))
        .rejects.toThrow(/符号链接（拒绝写穿）/)
      // 非 ENOENT 探测错误（段是文件 → ENOTDIR）原样上抛（不吞成 break）
      writeFileSync(join(root, 'plan', 'flat.txt'), 'f')
      await expect(provider.persistEntryContent(SID_FP, 'plan/flat.txt/inner.md', 'x')).rejects.toThrow()
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
