/**
 * 图片源解析器单测（remote-host-parity E15/F18/F19，IMG4 驱动层承接）。
 *
 * 只测 mock 型逻辑（read port / mode probe / write port 全注入 mock，无真 IO）：
 * - 本地模式直通：lookup/resolve 恒 localFileUrl（不触 read port）
 * - 远程模式：未缓存全量读 → IMAGE_CACHE_WRITE 落盘记账 → 缓存 URL；
 *   缓存命中零 RPC；in-flight 去重（并发同图共享一次拉取）
 * - IfChanged 接线（F19）：repull 持已知哈希 → unchanged 短路返回既有 URL（零字节）；
 *   内容已变 → 新字节落盘新 URL
 * - 失败降级：RPC reject / 写通道缺位（帽满）→ undefined
 * - dispose：per-session 分区清理后重新拉取
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/image-source-resolver.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localFileUrl } from '@taiji/shared'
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
import { _resetImageCacheForTest, setImageCacheWritePort, type ImageCacheWritePort } from '../image-cache'

const SID = '11111111-2222-3333-4444-555555555555'
const PATH = '/remote/proj/assets/photo.png'
const SHA = 'ab'.repeat(32)
const BASE64 = 'aW1hZ2UtYnl0ZXM='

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

beforeEach(() => {
  _resetImageSourceForTest()
  _resetImageCacheForTest()
})

afterEach(() => {
  _resetImageSourceForTest()
  _resetImageCacheForTest()
})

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
