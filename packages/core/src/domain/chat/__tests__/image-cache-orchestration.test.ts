/**
 * 会话存储树 port 编排测试三合一（crash-resilience §3.3 D6-⑨ / u7-memory-governance +
 * remote-host-parity E15/F18/F19 图片源 + E9/E12/F11 产物预览，core 侧；同族编排按主题归并同文件）。
 *
 * ① toolResult 图片落盘编排（落盘执行方 main 侧生命周期在 apps/electron/main/images/__tests__/，
 *    此处测编排层）：
 * - persistImagesNewestFirst：消息序（旧→新）输入反转为新→旧交 port（设计 v8 顺序契约）
 * - 内容 hash 记账读口（getCachedImagePath）+ quota-full session 标记（isSessionImageCacheFull）
 * - requestImageWrite：单图写 + in-flight 去重（同内容并发共享同一 Promise）+ 帽满快速失败
 * - port 缺省（headless/mock 宿主）编排 no-op
 * - port 异常消化（fire-and-forget 契约：编排失败不 reject）
 * ② 图片源解析器（E15/F18/F19，IMG4 驱动层承接；read port / mode probe / 写 port 全注入 mock）：
 * - 本地模式直通：lookup/resolve 恒 localFileUrl（不触 read port）
 * - 远程模式：未缓存全量读 → IMAGE_CACHE_WRITE 落盘记账 → 缓存 URL；缓存命中零 RPC；
 *   in-flight 去重；IfChanged 接线（F19）repull unchanged 短路；失败降级 undefined；dispose 分区
 * ③ 产物预览编排（E9/E12/F11，HP 静态驱动层；read / cachePut / loopbackUrl 三 port 全注入 mock）：
 * - rel 推导先行短路（HP5 静态面）；成功链三段顺序；各环节失败逐段短路；port 缺位 unavailable；
 *   in-flight 去重；readArtifactSource 解码；dispose 清理
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localFileUrl } from '@taiji/shared'
import type { ImageCacheWriteImage, ImageCacheWriteResult } from '@taiji/shared'
import {
  collectImagesFromMessages,
  disposeImageCacheForSession,
  getCachedImagePath,
  isSessionImageCacheFull,
  persistImagesNewestFirst,
  requestImageWrite,
  setImageCacheWritePort,
  _resetImageCacheForTest,
  type ImageCacheWritePort,
} from '../image-cache'
import {
  disposeImageSourceForSession,
  lookupImageSrc,
  resolveImageSrc,
  setImageSourceModeProbe,
  setImageSourceReadPort,
  _resetImageSourceForTest,
  type ImageSourceReadOutcome,
  type ImageSourceReadPort,
} from '../image-source-resolver'
import {
  disposeArtifactPreviewForSession,
  readArtifactSource,
  resolveArtifactPreviewUrl,
  setArtifactPreviewPorts,
  _resetArtifactPreviewForTest,
} from '../artifact-preview'
import type { Message } from '@taiji/shared'

function img(data: string): ImageCacheWriteImage {
  return { data, mimeType: 'image/png' }
}

function okResult(paths: string[]): ImageCacheWriteResult {
  return { results: paths.map((p) => ({ status: 'written' as const, path: p, bytes: 10 })), quotaFull: false }
}

/** 捕获 port 收到的 images 数组序（顺序断言用）与按预设脚本回结果。 */
function makeRecordingPort(script: Array<'ok' | 'quota'> = []): { port: ImageCacheWritePort; calls: Array<{ sessionId: string; order: string[] }> } {
  const calls: Array<{ sessionId: string; order: string[] }> = []
  let batch = 0
  return {
    calls,
    port: (sessionId, images) => {
      calls.push({ sessionId, order: images.map((i) => i.data) })
      const mode = script[batch] ?? 'ok'
      batch++
      if (mode === 'quota') {
        return Promise.resolve({
          results: images.map((_, i) => (i === 0 ? { status: 'written' as const, path: `/cache/${sessionId}/${images[0]!.data}.png`, bytes: 10 } : { status: 'quota-full' as const })),
          quotaFull: true,
        })
      }
      return Promise.resolve(okResult(images.map((i) => `/cache/${sessionId}/${i.data}.png`)))
    },
  }
}

beforeEach(() => {
  _resetImageCacheForTest()
  _resetImageSourceForTest()
  _resetArtifactPreviewForTest()
})

afterEach(() => {
  _resetImageCacheForTest()
  _resetImageSourceForTest()
  _resetArtifactPreviewForTest()
})

// ── ②/③ 共享 fixture（image-source-resolver 与 artifact-preview 同 SID 形态，单一声明）──
const SID = '11111111-2222-3333-4444-555555555555'
const PATH = '/remote/proj/assets/photo.png'
const SHA = 'ab'.repeat(32)
const BASE64 = 'aW1hZ2UtYnl0ZXM='
const ABS = `/data/ext-sessions/${SID}/artifacts/report.html`
const URL_OF = (r: number) => `http://127.0.0.1:45651/artifact/${SID}/tk/report.html?r=${r}`

function fullOutcome(sha = SHA, base64 = BASE64): ImageSourceReadOutcome {
  return { unchanged: false, sha256: sha, base64, size: 12 }
}

/** 标准装配：远程模式 + 全量读 mock + 写通道直通车（首路径）。 */
function setupRemote(opts?: { read?: ReturnType<typeof vi.fn>; cachedPath?: string | null }) {
  setImageSourceModeProbe(() => true)
  setImageSourceReadPort(
    (opts?.read ??
      vi.fn().mockImplementation(async (_sid: string, _path: string) => fullOutcome())) as unknown as ImageSourceReadPort,
  )
  setImageCacheWritePort(
    (opts?.cachedPath === null
      ? () => Promise.resolve(undefined)
      : vi.fn().mockResolvedValue({
          results: [{ status: 'written', path: opts?.cachedPath ?? '/local/cache/ab.png', bytes: 12 }],
          quotaFull: false,
        })) as unknown as ImageCacheWritePort,
  )
}

/** 产物预览三 port 装配（默认全成功链）。 */
function setup(opts?: {
  read?: ReturnType<typeof vi.fn>
  cachePut?: ReturnType<typeof vi.fn>
  loopbackUrl?: ReturnType<typeof vi.fn>
}) {
  setArtifactPreviewPorts({
    read: (opts?.read ?? vi.fn().mockResolvedValue({ ok: true, base64: 'PGh0bWw+', sha256: 'a'.repeat(64), size: 6 })) as never,
    cachePut: (opts?.cachePut ?? vi.fn().mockResolvedValue({ ok: true, path: '/cache/report.html' })) as never,
    loopbackUrl: (opts?.loopbackUrl ?? vi.fn().mockImplementation((_p: unknown) => Promise.resolve({ ok: true, url: URL_OF(1) }))) as never,
  })
}

describe('collectImagesFromMessages', () => {
  it('按消息序收集 toolCalls.images，跳过空 data 与 user 消息 images', () => {
    const a = img('A')
    const b = img('B')
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '', status: 'complete', timestamp: 0, images: [img('USER')] },
      { id: 'a1', role: 'assistant', content: '', status: 'complete', timestamp: 0, toolCalls: [{ id: 't1', toolName: 'shot', input: {}, status: 'completed', startTime: 0, images: [a] }] },
      { id: 'a2', role: 'assistant', content: '', status: 'complete', timestamp: 0, toolCalls: [{ id: 't2', toolName: 'shot', input: {}, status: 'completed', startTime: 0, images: [b, { data: '', mimeType: 'image/png' }] }] },
    ]
    expect(collectImagesFromMessages(messages)).toEqual([a, b])
  })
})

describe('persistImagesNewestFirst（hydrate 新→旧有序编排）', () => {
  it('消息序（旧→新）输入 → port 收到反序（新→旧）——设计 v8 落盘顺序契约', async () => {
    const { port, calls } = makeRecordingPort()
    setImageCacheWritePort(port)
    // 收集顺序 = 消息序：图1(旧) → 图2(新)
    await persistImagesNewestFirst('s1', [img('old-1'), img('new-2')])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.order).toEqual(['new-2', 'old-1'])
  })

  it('quota-full 后 session 标记帽满，已写图记入路径表', async () => {
    const { port } = makeRecordingPort(['quota'])
    setImageCacheWritePort(port)
    const first = img('first')
    const second = img('second')
    // 消息序（旧→新）=[first, second]；反序落盘 [second, first]——quota 脚本写新图、弃旧图
    await persistImagesNewestFirst('s1', [first, second])
    expect(getCachedImagePath(second)).toBe('/cache/s1/second.png')
    expect(getCachedImagePath(first)).toBeUndefined()
    expect(isSessionImageCacheFull('s1')).toBe(true)
  })

  it('已记账（内容 hash 命中）的图不重复交 port（幂等编排）', async () => {
    const { port, calls } = makeRecordingPort()
    setImageCacheWritePort(port)
    const seen = img('seen')
    await persistImagesNewestFirst('s1', [seen])
    await persistImagesNewestFirst('s1', [seen]) // 重进/重复 hydrate：pending 全被剔除，不再发 port
    expect(calls).toHaveLength(1)
  })

  it('空列表 / port 缺省 / port 抛错：静默 no-op（fire-and-forget 契约）', async () => {
    await expect(persistImagesNewestFirst('s1', [])).resolves.toBeUndefined()
    await expect(persistImagesNewestFirst('s1', [img('X')])).resolves.toBeUndefined() // 无 port
    setImageCacheWritePort(vi.fn(() => Promise.reject(new Error('ipc down'))))
    await expect(persistImagesNewestFirst('s1', [img('X')])).resolves.toBeUndefined()
  })
})

describe('requestImageWrite（live 单图）', () => {
  it('写入成功记路径；帽满（quota-full 结果）后同 session 新图快速失败不再发 port', async () => {
    let quotaFullNext = false
    const port = vi.fn((_sid: string, images: ImageCacheWriteImage[]): Promise<ImageCacheWriteResult> => {
      if (quotaFullNext) {
        return Promise.resolve({ results: images.map(() => ({ status: 'quota-full' as const })), quotaFull: true })
      }
      return Promise.resolve(okResult(images.map((i) => `/cache/s2/${i.data}.png`)))
    }) as unknown as ImageCacheWritePort
    setImageCacheWritePort(port)
    const live = img('live-1')
    await expect(requestImageWrite('s2', live)).resolves.toBe('/cache/s2/live-1.png')
    // 翻转脚本：下一张命中帽 → quota-full → 标记 session 帽满
    quotaFullNext = true
    const full = img('hits-cap')
    await expect(requestImageWrite('s2', full)).resolves.toBeUndefined()
    expect(isSessionImageCacheFull('s2')).toBe(true)
    // 帽满后：新图直接占位（port 不再被调）
    const after = img('after-full')
    await expect(requestImageWrite('s2', after)).resolves.toBeUndefined()
    expect(port).toHaveBeenCalledTimes(2)
  })

  it('in-flight 去重：同内容并发请求共享同一写入（不双发 port）', async () => {
    const port = vi.fn((_sid: string, images: ImageCacheWriteImage[]) =>
      Promise.resolve(okResult(images.map((i) => `/cache/s3/${i.data}.png`))),
    ) as unknown as ImageCacheWritePort
    setImageCacheWritePort(port)
    const shared = img('shared')
    const [r1, r2] = await Promise.all([requestImageWrite('s3', shared), requestImageWrite('s3', shared)])
    expect(r1).toBe('/cache/s3/shared.png')
    expect(r2).toBe(r1)
    expect(port).toHaveBeenCalledTimes(1)
  })
})

describe('会话生命周期失效（MF-10：帽满标记与路径记账挂 session 生命周期）', () => {
  it('重 hydrate 清帽满标记：persistImagesNewestFirst 后 main 回执重新判定（用户清盘重进恢复路径）', async () => {
    let quotaFullNext = true
    const port = vi.fn((_sid: string, images: ImageCacheWriteImage[]): Promise<ImageCacheWriteResult> => {
      if (quotaFullNext) {
        return Promise.resolve({ results: images.map(() => ({ status: 'quota-full' as const })), quotaFull: true })
      }
      return Promise.resolve(okResult(images.map((i) => `/cache/s9/${i.data}.png`)))
    }) as unknown as ImageCacheWritePort
    setImageCacheWritePort(port)
    // 首次 hydrate：全部 quota-full → 标记帽满
    await persistImagesNewestFirst('s9', [img('a')])
    expect(isSessionImageCacheFull('s9')).toBe(true)
    // 用户清盘重进（main 侧已释放）：重 hydrate 先清标记，本批回执 ok → 标记不再置位
    quotaFullNext = false
    await persistImagesNewestFirst('s9', [img('a')])
    expect(isSessionImageCacheFull('s9')).toBe(false)
    // 帽满后新图不再永久快速失败（A9③ 验收语义：清盘重进后新图恢复落盘）
    await expect(requestImageWrite('s9', img('fresh'))).resolves.toBe('/cache/s9/fresh.png')
  })

  it('disposeImageCacheForSession：清本 sid 帽满标记 + 按索引清本 sid 路径记账（其他 session 不受影响）', async () => {
    const { port } = makeRecordingPort(['ok'])
    setImageCacheWritePort(port)
    await persistImagesNewestFirst('s10', [img('ten')])
    await persistImagesNewestFirst('s11', [img('eleven')])
    expect(getCachedImagePath(img('ten'))).toBe('/cache/s10/ten.png')
    expect(getCachedImagePath(img('eleven'))).toBe('/cache/s11/eleven.png')
    // 置帽满标记（模拟 quota-full 回执残留）：脚本用尽后返回 ok，故直接用单图请求 + 脚本 quota 不便；
    // 换脚本 port 验证标记清空
    const quotaPort = vi.fn((_sid: string, images: ImageCacheWriteImage[]): Promise<ImageCacheWriteResult> =>
      Promise.resolve({ results: images.map(() => ({ status: 'quota-full' as const })), quotaFull: true }),
    ) as unknown as ImageCacheWritePort
    setImageCacheWritePort(quotaPort)
    await expect(requestImageWrite('s10', img('hits-cap'))).resolves.toBeUndefined()
    expect(isSessionImageCacheFull('s10')).toBe(true)
    disposeImageCacheForSession('s10')
    // 本 sid 记账与标记清空；其他 session 记账保留
    expect(isSessionImageCacheFull('s10')).toBe(false)
    expect(getCachedImagePath(img('ten'))).toBeUndefined()
    expect(getCachedImagePath(img('eleven'))).toBe('/cache/s11/eleven.png')
  })

  it('disposeImageCacheForSession 后同内容图重发 port 重建记账（幂等，路径重建正确）', async () => {
    const { port, calls } = makeRecordingPort()
    setImageCacheWritePort(port)
    const shared = img('re-write')
    await persistImagesNewestFirst('s12', [shared])
    disposeImageCacheForSession('s12')
    expect(getCachedImagePath(shared)).toBeUndefined()
    // 重 hydrate：pending 不为空 → 重新发 port（main 幂等 'cached'/重写，路径重建）
    await persistImagesNewestFirst('s12', [shared])
    expect(calls).toHaveLength(2)
    expect(getCachedImagePath(shared)).toBe('/cache/s12/re-write.png')
  })
})

// ======== 来源：image-source-resolver.test.ts（E15/F18/F19/F20 图片源解析，IMG4 驱动层）========
describe('lookupImageSrc 本地直通（E15 本地分支保持）', () => {
  it('mode probe 未注入（缺省本地）→ 恒 localFileUrl，不触 read port', () => {
    const read = vi.fn()
    setImageSourceReadPort(read as unknown as ImageSourceReadPort)
    expect(lookupImageSrc(SID, PATH)).toBe(localFileUrl(PATH))
    void resolveImageSrc(SID, PATH)
    expect(read).not.toHaveBeenCalled()
  })

  it('远程模式缓存命中 → 缓存副本 URL；未命中 → undefined', async () => {
    setupRemote()
    expect(lookupImageSrc(SID, PATH)).toBeUndefined()
    const url = await resolveImageSrc(SID, PATH)
    expect(url).toBe(localFileUrl('/local/cache/ab.png'))
    expect(lookupImageSrc(SID, PATH)).toBe(localFileUrl('/local/cache/ab.png'))
  })
})

describe('resolveImageSrc 远程拉取（F18）', () => {
  it('未缓存 → 全量读 + IMAGE_CACHE_WRITE + 记账返回缓存 URL', async () => {
    const read = vi.fn().mockResolvedValue(fullOutcome())
    const write = vi.fn().mockResolvedValue({
      results: [{ status: 'written', path: '/local/cache/ab.png', bytes: 12 }],
      quotaFull: false,
    })
    setImageSourceModeProbe(() => true)
    setImageSourceReadPort(read as unknown as ImageSourceReadPort)
    setImageCacheWritePort(write as unknown as ImageCacheWritePort)
    const url = await resolveImageSrc(SID, PATH)
    expect(url).toBe(localFileUrl('/local/cache/ab.png'))
    expect(read).toHaveBeenCalledWith(SID, PATH, undefined)
    expect(write).toHaveBeenCalledWith(SID, [{ data: BASE64, mimeType: 'image/png' }])
  })

  it('缓存命中零 RPC；无 sessionId → undefined；无 read port → undefined', async () => {
    setupRemote()
    await resolveImageSrc(SID, PATH)
    const read = vi.fn()
    setImageSourceReadPort(read as unknown as ImageSourceReadPort)
    await expect(resolveImageSrc(SID, PATH)).resolves.toBe(localFileUrl('/local/cache/ab.png'))
    expect(read).not.toHaveBeenCalled()
    await expect(resolveImageSrc(undefined, PATH)).resolves.toBeUndefined()
    _resetImageSourceForTest()
    setImageSourceModeProbe(() => true)
    await expect(resolveImageSrc(SID, PATH)).resolves.toBeUndefined()
  })

  it('in-flight 去重：并发同图共享一次拉取', async () => {
    let resolveRead!: (o: ImageSourceReadOutcome) => void
    const read = vi.fn().mockImplementation(
      () => new Promise<ImageSourceReadOutcome>((res) => { resolveRead = res }),
    )
    setImageSourceModeProbe(() => true)
    setImageSourceReadPort(read as unknown as ImageSourceReadPort)
    setImageCacheWritePort(
      vi.fn().mockResolvedValue({
        results: [{ status: 'written', path: '/local/cache/ab.png', bytes: 12 }],
        quotaFull: false,
      }) as unknown as ImageCacheWritePort,
    )
    const p1 = resolveImageSrc(SID, PATH)
    const p2 = resolveImageSrc(SID, PATH)
    resolveRead(fullOutcome())
    expect(await p1).toBe(await p2)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('RPC reject / 写通道缺位（帽满 web）→ undefined 降级', async () => {
    setupRemote({ read: vi.fn().mockRejectedValue(new Error('out_of_scope')) as unknown as ReturnType<typeof vi.fn>, cachedPath: null })
    await expect(resolveImageSrc(SID, PATH)).resolves.toBeUndefined()
    _resetImageSourceForTest()
    _resetImageCacheForTest()
    setupRemote({ cachedPath: null })
    await expect(resolveImageSrc(SID, PATH)).resolves.toBeUndefined()
  })
})

describe('resolveImageSrc repull（F19/F20）', () => {
  it('repull 持已知哈希 → unchanged:true 短路返回既有 URL（零字节零落盘）', async () => {
    setupRemote()
    const first = await resolveImageSrc(SID, PATH)
    const read = vi.fn().mockResolvedValue({ unchanged: true, sha256: SHA })
    setImageSourceReadPort(read as unknown as ImageSourceReadPort)
    const write = vi.fn()
    setImageCacheWritePort(write as unknown as ImageCacheWritePort)
    const url = await resolveImageSrc(SID, PATH, { repull: true })
    expect(url).toBe(first)
    expect(read).toHaveBeenCalledWith(SID, PATH, SHA)
    expect(write).not.toHaveBeenCalled()
  })

  it('repull 内容已变 → 新字节落盘 → 新 URL 记账', async () => {
    setupRemote()
    await resolveImageSrc(SID, PATH)
    const NEW_SHA = 'cd'.repeat(32)
    const NEW_B64 = 'bmV3LWJ5dGVz'
    const read = vi.fn().mockResolvedValue({ unchanged: false, sha256: NEW_SHA, base64: NEW_B64, size: 9 })
    const write = vi.fn().mockResolvedValue({
      results: [{ status: 'written', path: '/local/cache/cd.png', bytes: 9 }],
      quotaFull: false,
    })
    setImageSourceReadPort(read as unknown as ImageSourceReadPort)
    setImageCacheWritePort(write as unknown as ImageCacheWritePort)
    const url = await resolveImageSrc(SID, PATH, { repull: true })
    expect(url).toBe(localFileUrl('/local/cache/cd.png'))
    expect(write).toHaveBeenCalledWith(SID, [{ data: NEW_B64, mimeType: 'image/png' }])
    expect(lookupImageSrc(SID, PATH)).toBe(localFileUrl('/local/cache/cd.png'))
  })
})

describe('dispose per-session 分区', () => {
  it('dispose 后该 session 记账清空（重查触发重新拉取），他 session 不受影响', async () => {
    setupRemote()
    const sidB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    await resolveImageSrc(SID, PATH)
    await resolveImageSrc(sidB, PATH)
    disposeImageSourceForSession(SID)
    expect(lookupImageSrc(SID, PATH)).toBeUndefined()
    expect(lookupImageSrc(sidB, PATH)).toBe(localFileUrl('/local/cache/ab.png'))
  })
})

// ======== 来源：artifact-preview.test.ts（E9/E12/F11 产物预览编排，HP 静态驱动层）========
describe('rel 推导先行短路（会话外路径零 RPC，HP5 静态面）', () => {
  it('路径不含该会话 artifacts 标记段 → out_of_scope，read/cachePut/loopbackUrl 全不触', async () => {
    const read = vi.fn()
    const cachePut = vi.fn()
    const loopbackUrl = vi.fn()
    setup({ read, cachePut, loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, '/tmp/elsewhere/report.html', 1)
    expect(r).toEqual({ ok: false, reason: 'out_of_scope' })
    expect(read).not.toHaveBeenCalled()
    expect(cachePut).not.toHaveBeenCalled()
    expect(loopbackUrl).not.toHaveBeenCalled()
  })

  it('会话 A 的标记段与请求 session 不匹配 → out_of_scope（跨会话路径不在该会话树内）', async () => {
    setup()
    const r = await resolveArtifactPreviewUrl(SID, '/data/ext-sessions/other-sid/artifacts/x.html', 1)
    expect(r).toEqual({ ok: false, reason: 'out_of_scope' })
  })

  it('Windows 反斜杠形态归一后仍可推导 rel', async () => {
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: 'http://127.0.0.1:1/x' })
    setup({ loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, `C:\\data\\ext-sessions\\${SID}\\artifacts\\sub\\x.html`, 1)
    expect(r.ok).toBe(true)
    expect(loopbackUrl).toHaveBeenCalledWith(expect.objectContaining({ relPath: 'sub/x.html' }))
  })
})

describe('成功链（readBinary → cache-put → loopback-url）', () => {
  it('三段顺序执行，relPath/revision 正确透传', async () => {
    const read = vi.fn().mockResolvedValue({ ok: true, base64: 'PGh0bWw+', sha256: 'a'.repeat(64), size: 6 })
    const cachePut = vi.fn().mockResolvedValue({ ok: true, path: '/cache/report.html' })
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: URL_OF(7) })
    setup({ read, cachePut, loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 7)
    expect(r).toEqual({ ok: true, url: URL_OF(7) })
    expect(read).toHaveBeenCalledWith(SID, ABS)
    expect(cachePut).toHaveBeenCalledWith({ sessionId: SID, relPath: 'report.html', base64: 'PGh0bWw+' })
    expect(loopbackUrl).toHaveBeenCalledWith({ sessionId: SID, relPath: 'report.html', revision: 7 })
  })
})

describe('各环节失败逐段短路', () => {
  it('read 失败 → 错误码透传，cachePut 不触', async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('too large'), { code: 'too_large' }))
    const cachePut = vi.fn()
    setup({ read, cachePut })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'too_large' })
    expect(cachePut).not.toHaveBeenCalled()
  })

  it('cache-put 失败 → write_failed 透传，loopbackUrl 不触', async () => {
    const cachePut = vi.fn().mockResolvedValue({ ok: false, reason: 'write_failed' })
    const loopbackUrl = vi.fn()
    setup({ cachePut, loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'write_failed' })
    expect(loopbackUrl).not.toHaveBeenCalled()
  })

  it('loopback-url 失败 → unavailable 透传', async () => {
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: false, reason: 'unavailable' })
    setup({ loopbackUrl })
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('port 注入缺位 → unavailable（容器显式不可预览错误态的编排侧语义）', async () => {
    // 不 setup：无 port 注入
    const r = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('sessionId 空串 → invalid_session（装配直调防线）', async () => {
    setup()
    const r = await resolveArtifactPreviewUrl('', ABS, 1)
    expect(r).toEqual({ ok: false, reason: 'invalid_session' })
  })
})

describe('in-flight 去重与 dispose', () => {
  it('同 (session, path, revision) 并发共享一次编排', async () => {
    const loopbackUrl = vi.fn().mockImplementation(() => new Promise((r) => setTimeout(() => r({ ok: true, url: URL_OF(1) }), 5)))
    setup({ loopbackUrl })
    const [a, b] = await Promise.all([
      resolveArtifactPreviewUrl(SID, ABS, 1),
      resolveArtifactPreviewUrl(SID, ABS, 1),
    ])
    expect(loopbackUrl).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
  })

  it('不同 revision 不共享（刷新语义：新 revision = 新编排）', async () => {
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: URL_OF(1) })
    setup({ loopbackUrl })
    await resolveArtifactPreviewUrl(SID, ABS, 1)
    await resolveArtifactPreviewUrl(SID, ABS, 2)
    expect(loopbackUrl).toHaveBeenCalledTimes(2)
  })

  it('A10 完成缓存：同 (session, path, revision) 重复调用命中缓存，零新增 port 触达', async () => {
    const read = vi.fn().mockResolvedValue({ ok: true, base64: 'PGh0bWw+', sha256: 'a'.repeat(64), size: 6 })
    const cachePut = vi.fn().mockResolvedValue({ ok: true, path: '/cache/report.html' })
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: URL_OF(7) })
    setup({ read, cachePut, loopbackUrl })
    const first = await resolveArtifactPreviewUrl(SID, ABS, 7)
    const second = await resolveArtifactPreviewUrl(SID, ABS, 7)
    expect(second).toEqual(first)
    expect(read).toHaveBeenCalledTimes(1)
    expect(cachePut).toHaveBeenCalledTimes(1)
    expect(loopbackUrl).toHaveBeenCalledTimes(1)
    // revision 变（内容变）= 新键重拉（刷新语义不变）
    await resolveArtifactPreviewUrl(SID, ABS, 8)
    expect(loopbackUrl).toHaveBeenCalledTimes(2)
  })

  it('A10 失败不缓存：同键重试真实重走链路', async () => {
    const loopbackUrl = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: 'unavailable' })
      .mockResolvedValue({ ok: true, url: URL_OF(1) })
    setup({ loopbackUrl })
    const first = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(first).toEqual({ ok: false, reason: 'unavailable' })
    const second = await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(second).toEqual({ ok: true, url: URL_OF(1) })
    expect(loopbackUrl).toHaveBeenCalledTimes(2)
  })

  it('dispose 清 per-session in-flight（挂起编排不再被后续同键请求共享；完成结果也不写回已清分区）', async () => {
    let release: (v: { ok: true; url: string }) => void = () => {}
    const loopbackUrl = vi.fn()
      // Once 队列按注册序消费：第1次挂起（dispose 目标）、后续立即 resolve
      .mockImplementationOnce(() => new Promise((r) => { release = r }))
      .mockResolvedValue({ ok: true, url: URL_OF(1) })
    setup({ loopbackUrl })
    const first = resolveArtifactPreviewUrl(SID, ABS, 1)
    // 宏任务让出：等编排推进到 loopbackUrl 挂起（release 闭包已赋值）再 dispose
    await new Promise((r) => setTimeout(r, 0))
    disposeArtifactPreviewForSession(SID)
    release({ ok: true, url: URL_OF(1) })
    await first
    await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(loopbackUrl).toHaveBeenCalledTimes(2)
  })

  it('A10 dispose 清完成缓存：已成功解析的同键在 dispose 后重新编排（会话删除语义）', async () => {
    const loopbackUrl = vi.fn().mockResolvedValue({ ok: true, url: URL_OF(1) })
    setup({ loopbackUrl })
    await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(loopbackUrl).toHaveBeenCalledTimes(1)
    disposeArtifactPreviewForSession(SID)
    await resolveArtifactPreviewUrl(SID, ABS, 1)
    expect(loopbackUrl).toHaveBeenCalledTimes(2)
  })
})

describe('readArtifactSource（源码态票据通道）', () => {
  it('成功 → base64 解码 UTF-8 文本（含多字节中文）', async () => {
    const text = '<html>中文</html>'
    const bytes = new TextEncoder().encode(text)
    let binary = ''
    for (const b of bytes) binary += String.fromCharCode(b)
    const read = vi.fn().mockResolvedValue({ ok: true, base64: btoa(binary), sha256: 'a'.repeat(64), size: bytes.byteLength })
    setup({ read })
    const r = await readArtifactSource(SID, ABS)
    expect(r).toEqual({ content: text })
  })

  it('read 失败 → reject 附结构化 reason', async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error('not found'), { code: 'not_found' }))
    setup({ read })
    await expect(readArtifactSource(SID, ABS)).rejects.toMatchObject({ reason: 'not_found' })
  })
})
