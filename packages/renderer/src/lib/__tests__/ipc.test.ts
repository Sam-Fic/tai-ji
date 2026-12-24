import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import type { ImageCacheWriteImage } from '@taiji/shared'
import { getImageSourceReadPort, getArtifactPreviewReadPort, getImageCacheWritePort, getArtifactCachePutPort, getArtifactLoopbackUrlPort, localFileRead } from '@/lib/ipc'
import { readBinary, readBinaryIfChanged } from '@taiji/core/transport/api/domains/file'
import { REMOTE_HANDLING_HINTS, guardRemoteHandling, remoteHandlingActive, type RemoteHandlingHintKind } from '../remote-mode-handling'
const coreState = vi.hoisted(() => ({ remote: false }))
vi.mock('@taiji/core', () => ({
  isRemoteProxyMode: () => coreState.remote,
}))
/**
 * lib/ipc 产物 / 图片 port 工厂单测（remote-host-parity E9/E10/E15/F18）。
 *
 * 覆盖 port 工厂的双通道映射契约（消费方 = main.ts bootstrap 装配 + core 编排层）：
 * - core transport 通道（无 electronAPI 依赖）：getImageSourceReadPort（readBinary 全量 /
 *   readBinaryIfChanged 短路双形态映射）、getArtifactPreviewReadPort（全量读映射）、
 *   localFileRead 无 IPC reject（调用方回落 cwd 通道）；
 * - electronAPI 通道（capture-at-import 的 api）：getImageCacheWritePort /
 *   getArtifactCachePutPort / getArtifactLoopbackUrlPort 在无 IPC 时返回 undefined
 *   （core 侧 no-op / 显式不可预览错误态），有 IPC 时参数透传；
 * - localFileRead 有 IPC 时透传 resolve。
 *
 * fileApi 经 vi.mock 固定回复；electronAPI 用例经 resetModules + 动态 import 让模块级
 * `api` 捕获 stub（api 在模块 import 时刻一次性读取，静态 import 场景恒无 IPC）。
 * 运行：cd packages/renderer && npx vitest run src/lib/__tests__/ipc.test.ts
 */

vi.mock('@taiji/core/transport/api/domains/file', () => ({
  readBinary: vi.fn(async (_sessionId: string, path: string) => ({
    ok: true,
    path,
    sha256: 'sha-full',
    size: 3,
    base64: 'aGk=',
  })),
  readBinaryIfChanged: vi.fn(async (_sessionId: string, _path: string, knownSha256: string) =>
    knownSha256 === 'sha-known'
      ? { ok: true, unchanged: true, sha256: knownSha256 }
      : { ok: true, unchanged: false, path: _path, sha256: 'sha-new', size: 5, base64: 'aGVsbG8=' },
  ),
}))


const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

afterEach(() => {
  (window as { electronAPI?: unknown }).electronAPI = undefined
  vi.clearAllMocks()
})

describe('getImageSourceReadPort（core transport 读通道）', () => {
  it('无 knownSha256 → fileApi.readBinary 全量读映射（unchanged:false + 字节四元）', async () => {
    const port = getImageSourceReadPort()
    const result = await port(SID, '/remote/img.png')
    expect(vi.mocked(readBinary)).toHaveBeenCalledWith(SID, '/remote/img.png')
    expect(result).toEqual({ unchanged: false, sha256: 'sha-full', base64: 'aGk=', size: 3 })
  })

  it('knownSha256 命中 → IfChanged 短路读（unchanged:true 仅 sha256，无字节）', async () => {
    const port = getImageSourceReadPort()
    const result = await port(SID, '/remote/img.png', 'sha-known')
    expect(vi.mocked(readBinaryIfChanged)).toHaveBeenCalledWith(SID, '/remote/img.png', 'sha-known')
    expect(result).toEqual({ unchanged: true, sha256: 'sha-known' })
  })

  it('knownSha256 未命中 → IfChanged 变更形态（unchanged:false + 字节四元）', async () => {
    const port = getImageSourceReadPort()
    const result = await port(SID, '/remote/img.png', 'sha-stale')
    expect(result).toEqual({ unchanged: false, sha256: 'sha-new', base64: 'aGVsbG8=', size: 5 })
  })
})

describe('getArtifactPreviewReadPort（产物全量读通道）', () => {
  it('fileApi.readBinary → {ok:true, base64, sha256, size} 映射', async () => {
    const port = getArtifactPreviewReadPort()
    const result = await port(SID, '/artifacts/x.html')
    expect(vi.mocked(readBinary)).toHaveBeenCalledWith(SID, '/artifacts/x.html')
    expect(result).toEqual({ ok: true, base64: 'aGk=', sha256: 'sha-full', size: 3 })
  })
})

describe('electronAPI 通道 port（无 IPC = undefined，core 侧 no-op/显式错误态）', () => {
  it('无 preload：write/cachePut/loopbackUrl 三 port 返回 undefined', () => {
    expect(getImageCacheWritePort()).toBeUndefined()
    expect(getArtifactCachePutPort()).toBeUndefined()
    expect(getArtifactLoopbackUrlPort()).toBeUndefined()
  })

  it('无 preload：localFileRead reject（调用方回落 file.read cwd 通道）', async () => {
    await expect(localFileRead('/abs/path')).rejects.toThrow('localFileRead unavailable')
  })

  it('有 preload：三 port 透传 electronAPI invoke（参数原样、返回值原样）', async () => {
    const imageCacheWrite = vi.fn(async () => ({ written: 1 }))
    const artifactCachePut = vi.fn(async () => ({ ok: true }))
    const artifactLoopbackUrl = vi.fn(async () => ({ url: 'http://127.0.0.1:1/x' }))
    const localFileReadInvoke = vi.fn(async (_absPath: string) => ({ content: 'body', reason: 'whitelisted' as const }))
    ;(window as { electronAPI?: unknown }).electronAPI = {
      imageCacheWrite,
      artifactCachePut,
      artifactLoopbackUrl,
      localFileRead: localFileReadInvoke,
    }
    // api 在模块 import 时刻一次性捕获——resetModules + 动态 import 取捕获 stub 的新实例
    vi.resetModules()
    const ipc = await import('@/lib/ipc')

    const images = [{ dataUrl: 'data:image/png;base64,AAAA' }] as unknown as ImageCacheWriteImage[]
    const writePort = ipc.getImageCacheWritePort()
    expect(writePort).toBeDefined()
    await writePort!(SID, images)
    expect(imageCacheWrite).toHaveBeenCalledWith({ sessionId: SID, images })

    const putPayload = { sessionId: SID, relPath: 'a.html', base64: 'aGk=' }
    const putPort = ipc.getArtifactCachePutPort()
    expect(putPort).toBeDefined()
    await putPort!(putPayload)
    expect(artifactCachePut).toHaveBeenCalledWith(putPayload)

    const urlPayload = { sessionId: SID, relPath: 'a.html', revision: 2 }
    const urlPort = ipc.getArtifactLoopbackUrlPort()
    expect(urlPort).toBeDefined()
    await urlPort!(urlPayload)
    expect(artifactLoopbackUrl).toHaveBeenCalledWith(urlPayload)

    await expect(ipc.localFileRead('/abs/path')).resolves.toEqual({ content: 'body', reason: 'whitelisted' })
    expect(localFileReadInvoke).toHaveBeenCalledWith('/abs/path')
  })
})

// ===== 并入自 remote-mode-handling.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:remote-mode-handling.test.ts", () => {
// remote-mode-handling seam 单测（remote-host-parity F25–F32 seam 判据 + 提示键登记）。
//
// lib 纯函数单测同目录归并：@taiji/core 仅 seam 图消费，本图零 core 依赖（vi.mock 打断）。





const ALL_KINDS = Object.keys(REMOTE_HANDLING_HINTS) as RemoteHandlingHintKind[]

describe('remote-mode-handling seam（F25–F32 判据 + 提示键登记）', () => {
  beforeEach(() => {
    coreState.remote = false
  })

  it('本地模式：guard 恒 false 且零通知，remoteHandlingActive false（调用方行为不变）', () => {
    const notify = vi.fn()
    for (const kind of ALL_KINDS) {
      expect(guardRemoteHandling(kind, notify)).toBe(false)
    }
    expect(notify).not.toHaveBeenCalled()
    expect(remoteHandlingActive()).toBe(false)
  })

  it('远程模式：guard 返回 true 并以登记键回调（九键逐一），remoteHandlingActive true', () => {
    coreState.remote = true
    const notify = vi.fn()
    for (const kind of ALL_KINDS) {
      notify.mockClear()
      expect(guardRemoteHandling(kind, notify)).toBe(true)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(REMOTE_HANDLING_HINTS[kind])
    }
    expect(remoteHandlingActive()).toBe(true)
  })

  it('登记表 keyspace 全部落在 remoteMode.* 命名空间（文案键对账锚）', () => {
    for (const key of Object.values(REMOTE_HANDLING_HINTS)) {
      expect(key.startsWith('remoteMode.')).toBe(true)
    }
    // 九个处置点一个不少（F25–F32 = exportLocalOnly / speakDisabled / attachPickGuide /
    // extensionDirInstall / oauthCallback / quotaCookieRefresh / importScanHost /
    // importScanLocal / revealDisabled）
    expect(ALL_KINDS).toHaveLength(9)
  })
})
})
