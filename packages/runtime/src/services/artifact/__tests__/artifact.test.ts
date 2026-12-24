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
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { WebSocket as WsType } from 'ws'
import { ARTIFACT_MAX_RESPONSE_BYTES, type ClientMessage } from '@taiji/shared'
import type { CommentThread } from '@zhushanwen/extension-protocol'
import { ArtifactFeatureMessageHandler, type ArtifactFeatureHandlerContext } from '../../../transport/artifact-feature-message-handler'
import { FileArtifactProvider, type ArtifactProviderFs } from '../providers/file-artifact-provider'
import { ArtifactProviderRegistry } from '../artifact-provider-registry'
import { ArtifactService, ArtifactTicketError, type ArtifactFsOps } from '../../artifact-service.js'
import {
  buildArtifactDocumentCsp,
  createArtifactHttpHandler,
  isArtifactRequestPath,
  parseArtifactRequest,
} from '../../../infra/artifact-http.js'
import { ArtifactMessageHandler, type ArtifactHandlerContext } from '../../../transport/artifact-message-handler.js'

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

function makeEnv(opts: { bigFile?: boolean; readFails?: boolean } = {}) {
  const root = join('/fake-data', 'ext-sessions', SID_HTTP, 'artifacts')
  const rootB = join('/fake-data', 'ext-sessions', SID_HTTP_B, 'artifacts')
  const files = new Set([join(root, 'index.html'), join(root, 'assets', 'index.html'), join(root, 'assets', 'app.js'), join(root, 'img.png')])
  const dirs = new Set([root, rootB, join(root, 'assets')])
  if (opts.bigFile) files.add(join(root, 'big.html'))
  const fsOps: ArtifactFsOps = {
    realpath: (p) => {
      if (files.has(p) || dirs.has(p)) return p
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    statSync: (p) => ({
      isDirectory: () => dirs.has(p),
      isFile: () => files.has(p),
      size: opts.bigFile && p.endsWith('big.html') ? ARTIFACT_MAX_RESPONSE_BYTES + 1 : 42,
    }),
    readFileSync: (p) => {
      if (opts.readFails) throw new Error('disk error')
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return Buffer.from(p.endsWith('.html') ? '<html><body>artifact-page-marker</body></html>' : 'bytes')
    },
  }
  const svc = new ArtifactService({
    sessionExists: (sid) => sid === SID_HTTP || sid === SID_HTTP_B,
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
