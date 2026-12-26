/**
 * lib/ipc 单测（同 SUT 单文件；原 ipc-update.test.ts / ipc-pick-file.test.ts /
 * ipc-reveal-in-folder.test.ts / src/lib/__tests__/ipc.test.ts 并入，共享同一 resetModules + 动态 import +
 * electronAPI stub 脚手架；port 工厂节额外经 file-level vi.mock 固定 fileApi 回复）。
 *
 * 覆盖：
 * - update 方法族（W4TC11 / RM2.3）：web/mock 环境优雅降级形状 + electronAPI 转发透传
 *   （[批次 3] performUpdate 一键封装已删（m17）；updateDownload 改传意图 version 字符串）
 * - openExternal（升级备用下载页等共用外链通道）：降级静默 resolve + 透传
 * - pickFile（TC1，slice5 attach-dragdrop-menu）：无 preload 降级 {canceled:true, path:null}
 *   + 转发透传（TC1a-variant「electronAPI 存在但无 pickFile」与 TC1a 同一 `!api?.pickFile`
 *   分支，已省略）
 * - revealInFolder（C2 trace MALFORMED 行「打开所在目录」）：降级静默 resolve + 透传
 * - 产物 / 图片 port 工厂（remote-host-parity E9/E10/E15/F18，见文件末「来源节」）
 *
 * 关键：ipc.ts 顶层 `const api = window.electronAPI` 在模块加载时捕获，
 * 故每个用例需 vi.resetModules() + 动态 import 以新 module 实例读取新 stub。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/lib/ipc.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { ImageCacheWriteImage, LatestReleaseInfo } from '@taiji/shared'

// 来源节 src/lib/__tests__/ipc.test.ts 的 fileApi 固定回复：只影响 getImageSourceReadPort /
// getArtifactPreviewReadPort / localFileRead 消费的 readBinary / readBinaryIfChanged（ipc.ts 对
// @taiji/core/transport/api/domains/file 仅 namespace import，其余封装不触及）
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

import {
  getImageSourceReadPort,
  getArtifactPreviewReadPort,
  getImageCacheWritePort,
  getArtifactCachePutPort,
  getArtifactLoopbackUrlPort,
  localFileRead,
} from '@/lib/ipc'
import { readBinary, readBinaryIfChanged } from '@taiji/core/transport/api/domains/file'
import {
  REMOTE_HANDLING_HINTS,
  guardRemoteHandling,
  remoteHandlingActive,
  type RemoteHandlingHintKind,
} from '@/lib/remote-mode-handling'

// remote-mode-handling seam 单测（并入自 src/lib/__tests__/remote-mode-handling.test.ts）：
// @taiji/core 仅 isRemoteProxyMode 被 seam 消费，mock 成可切状态开关。
const coreState = vi.hoisted(() => ({ remote: false }))
vi.mock('@taiji/core', () => ({
  isRemoteProxyMode: () => coreState.remote,
}))

/** 测试用 LatestReleaseInfo（getPreloaded 等透传） */
const release: LatestReleaseInfo = {
  version: '0.9.0',
  tagName: 'v0.9.0',
  releaseNotes: '## new',
  publishedAt: '2026-07-01T00:00:00Z',
  htmlUrl: 'https://example.com/release',
  assets: {},
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  // 还原 window.electronAPI（避免污染其他测试）+ 清 fileApi mock 调用记录（port 工厂节逐用例断言）
  delete (window as { electronAPI?: unknown }).electronAPI
  vi.clearAllMocks()
})

describe('lib/ipc update 方法 · web/mock 降级（electronAPI=undefined）', () => {
  beforeEach(() => {
    // 确保 electronAPI 不存在（web/mock 环境无 preload）
    delete (window as { electronAPI?: unknown }).electronAPI
  })

  it('checkForUpdate → { info: null, rateLimited: false }（RM2.3 形状）', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.checkForUpdate()).resolves.toEqual({ info: null, rateLimited: false })
    await expect(ipc.checkForUpdate({ force: true })).resolves.toEqual({ info: null, rateLimited: false })
  })

  it('onUpdateProgress → 返回 no-op 取消函数', async () => {
    const ipc = await import('@/lib/ipc')
    const off = ipc.onUpdateProgress(() => {})
    expect(typeof off).toBe('function')
    expect(() => off()).not.toThrow()
  })

  it('onUpdateError → 返回 no-op 取消函数', async () => {
    const ipc = await import('@/lib/ipc')
    const off = ipc.onUpdateError(() => {})
    expect(typeof off).toBe('function')
    expect(() => off()).not.toThrow()
  })

  it('openExternal → resolve（不抛错）', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.openExternal('https://example.com')).resolves.toBeUndefined()
  })

  it('updateDownload → { downloaded: false }（传意图：version 字符串）', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.updateDownload('0.9.0')).resolves.toEqual({ downloaded: false })
  })

  it('updateInstall → { triggerRestart: false }', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.updateInstall()).resolves.toEqual({ triggerRestart: false })
  })

  it('getPreloaded → null', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.getPreloaded()).resolves.toBeNull()
  })

  it('getCompatibleRestartCapability → 无 IPC 时保守返回 false', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.getCompatibleRestartCapability()).resolves.toEqual({ keepsPiAlive: false })
  })
})

describe('lib/ipc update 方法 · 转发到 electronAPI', () => {
  it('checkForUpdate 转发 opts 并透传 UpdateCheckResult', async () => {
    const spy = vi.fn((opts?: { force?: boolean }) =>
      Promise.resolve(
        opts?.force
          ? { info: release, rateLimited: false }
          : { info: null, rateLimited: true },
      ),
    )
    ;(window as { electronAPI?: unknown }).electronAPI = { checkForUpdate: spy }
    const ipc = await import('@/lib/ipc')

    // force=true → 透传 { info: release }
    await expect(ipc.checkForUpdate({ force: true })).resolves.toEqual({ info: release, rateLimited: false })
    expect(spy).toHaveBeenLastCalledWith({ force: true })

    // 无 force → 透传限额退避信号（rateLimited=true）
    await expect(ipc.checkForUpdate()).resolves.toEqual({ info: null, rateLimited: true })
    expect(spy).toHaveBeenLastCalledWith(undefined)
  })

  it('getCompatibleRestartCapability 直通 preload 返回值', async () => {
    const spy = vi.fn(async () => ({ keepsPiAlive: true }))
    ;(window as { electronAPI?: unknown }).electronAPI = { getCompatibleRestartCapability: spy }
    const ipc = await import('@/lib/ipc')
    await expect(ipc.getCompatibleRestartCapability()).resolves.toEqual({ keepsPiAlive: true })
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('onUpdateProgress 转发 callback 并返回其 unsubscribe', async () => {
    const realOff = vi.fn()
    const spy = vi.fn((cb: (p: { stage: 'downloading'; percent: number }) => void) => {
      // 立即触发一次回调验证透传
      cb({ stage: 'downloading', percent: 50 })
      return realOff
    })
    ;(window as { electronAPI?: unknown }).electronAPI = { onUpdateProgress: spy }
    const ipc = await import('@/lib/ipc')

    const received: { stage: string; percent: number }[] = []
    const off = ipc.onUpdateProgress((p) => received.push(p))
    expect(spy).toHaveBeenCalled()
    expect(received).toEqual([{ stage: 'downloading', percent: 50 }])
    // 调返回的取消函数 → 应转发到 realOff
    off()
    expect(realOff).toHaveBeenCalled()
  })

  it('onUpdateError 转发 callback 并返回其 unsubscribe', async () => {
    const realOff = vi.fn()
    const spy = vi.fn(
      (cb: (e: { stage: string; message: string; errorCode?: string }) => void) => {
        cb({ stage: 'downloading', message: 'fail', errorCode: 'X' })
        return realOff
      },
    )
    ;(window as { electronAPI?: unknown }).electronAPI = { onUpdateError: spy }
    const ipc = await import('@/lib/ipc')

    const received: { stage: string; message: string; errorCode?: string }[] = []
    const off = ipc.onUpdateError((e) => received.push(e))
    expect(received).toEqual([{ stage: 'downloading', message: 'fail', errorCode: 'X' }])
    off()
    expect(realOff).toHaveBeenCalled()
  })

  it('openExternal 转发 url', async () => {
    const spy = vi.fn((_url: string) => Promise.resolve())
    ;(window as { electronAPI?: unknown }).electronAPI = { openExternal: spy }
    const ipc = await import('@/lib/ipc')

    await ipc.openExternal('https://example.com/x')
    expect(spy).toHaveBeenCalledWith('https://example.com/x')
  })

  it('updateDownload 转发 version 字符串并透传返回值（批次 3 契约）', async () => {
    const spy = vi.fn((v: string) => Promise.resolve({ downloaded: v === '0.9.0' }))
    ;(window as { electronAPI?: unknown }).electronAPI = { updateDownload: spy }
    const ipc = await import('@/lib/ipc')

    await expect(ipc.updateDownload('0.9.0')).resolves.toEqual({ downloaded: true })
    expect(spy).toHaveBeenCalledWith('0.9.0')
  })

  it('updateInstall 转发（无参）并透传返回值', async () => {
    const spy = vi.fn(() => Promise.resolve({ triggerRestart: true }))
    ;(window as { electronAPI?: unknown }).electronAPI = { updateInstall: spy }
    const ipc = await import('@/lib/ipc')

    await expect(ipc.updateInstall()).resolves.toEqual({ triggerRestart: true })
    expect(spy).toHaveBeenCalledWith()
  })

  it('getPreloaded 转发（无参）并透传返回值', async () => {
    const preloaded = { release, filePath: '/tmp/preloaded.zip' }
    const spy = vi.fn(() => Promise.resolve(preloaded))
    ;(window as { electronAPI?: unknown }).electronAPI = { getPreloaded: spy }
    const ipc = await import('@/lib/ipc')

    await expect(ipc.getPreloaded()).resolves.toEqual(preloaded)
    expect(spy).toHaveBeenCalledWith()
  })
})

describe('lib/ipc pickFile 封装（TC1，原 ipc-pick-file.test.ts 并入）', () => {
  it('TC1a: 无 preload（api.pickFile 不存在）→ 返回 {canceled:true, path:null}，不 throw', async () => {
    // 不设置 window.electronAPI（模拟 web/mock 环境）
    const { pickFile } = await import('@/lib/ipc')
    const result = await pickFile()
    expect(result).toEqual({ canceled: true, path: null })
  })

  it('TC1b: api.pickFile 存在 → 透传 options 并返回其结果', async () => {
    const pickFileImpl = vi.fn().mockResolvedValue({ canceled: false, path: '/a/b.png' })
    ;(window as { electronAPI?: unknown }).electronAPI = { pickFile: pickFileImpl }
    const { pickFile } = await import('@/lib/ipc')
    const options = { filters: [{ name: 'Images', extensions: ['png', 'jpg'] }] }
    const result = await pickFile(options)
    expect(result).toEqual({ canceled: false, path: '/a/b.png' })
    expect(pickFileImpl).toHaveBeenCalledWith(options)
  })

  it('TC1b-default: 不传 options → pickFile 以 undefined 调用', async () => {
    const pickFileImpl = vi.fn().mockResolvedValue({ canceled: false, path: '/x.txt' })
    ;(window as { electronAPI?: unknown }).electronAPI = { pickFile: pickFileImpl }
    const { pickFile } = await import('@/lib/ipc')
    await pickFile()
    expect(pickFileImpl).toHaveBeenCalledWith(undefined)
  })
})

describe('lib/ipc revealInFolder 封装（原 ipc-reveal-in-folder.test.ts 并入）', () => {
  it('无 preload（electronAPI 不存在）→ 静默 resolve，不 throw', async () => {
    // 不设置 window.electronAPI（模拟 web/mock 环境）
    const { revealInFolder } = await import('@/lib/ipc')
    await expect(revealInFolder('/a/b.jsonl')).resolves.toBeUndefined()
  })

  it('electronAPI 存在但无 revealInFolder（旧 preload）→ 同样降级', async () => {
    ;(window as { electronAPI?: unknown }).electronAPI = {}
    const { revealInFolder } = await import('@/lib/ipc')
    await expect(revealInFolder('/a/b.jsonl')).resolves.toBeUndefined()
  })

  it('revealInFolder 存在 → 透传绝对路径并返回其结果', async () => {
    const impl = vi.fn().mockResolvedValue(true)
    ;(window as { electronAPI?: unknown }).electronAPI = { revealInFolder: impl }
    const { revealInFolder } = await import('@/lib/ipc')
    const result = await revealInFolder('/data/agent/sessions/s1.jsonl')
    expect(result).toBe(true)
    expect(impl).toHaveBeenCalledWith('/data/agent/sessions/s1.jsonl')
  })
})

describe('lib/ipc remote-access 封装（remote-use-mobile U1.5）', () => {
  it('无 preload（electronAPI 不存在）→ 读返回关态空态，写操作拒绝（CM3：写不假成功）', async () => {
    // 不设置 window.electronAPI（模拟 web/mock 环境）
    const { getRemoteAccessInfo, rotateRemoteAccessToken, setRemoteAccessEnabled } = await import('@/lib/ipc')
    await expect(getRemoteAccessInfo()).resolves.toEqual({
      enabled: false, token: '', createdAt: '', urls: [], mobileDistReady: false,
    })
    await expect(rotateRemoteAccessToken()).rejects.toThrow('远程访问设置仅在桌面应用中可用')
    await expect(setRemoteAccessEnabled(true)).rejects.toThrow('远程访问设置仅在桌面应用中可用')
  })

  it('electronAPI 存在但无 remote-access 方法（旧 preload）→ 读降级空态，写操作同样拒绝', async () => {
    ;(window as { electronAPI?: unknown }).electronAPI = {}
    const { getRemoteAccessInfo, setRemoteAccessEnabled } = await import('@/lib/ipc')
    await expect(getRemoteAccessInfo()).resolves.toEqual({
      enabled: false, token: '', createdAt: '', urls: [], mobileDistReady: false,
    })
    await expect(setRemoteAccessEnabled(false)).rejects.toThrow('远程访问设置仅在桌面应用中可用')
  })

  it('三方法存在 → 透传调用并返回其结果', async () => {
    const info = { enabled: true, token: 'a'.repeat(64), createdAt: '2026-09-19T00:00:00Z', urls: ['http://192.168.1.5:3210'] }
    const getImpl = vi.fn().mockResolvedValue(info)
    const rotateImpl = vi.fn().mockResolvedValue({ ...info, token: 'b'.repeat(64) })
    const setImpl = vi.fn().mockResolvedValue({ ...info, enabled: false })
    ;(window as { electronAPI?: unknown }).electronAPI = {
      getRemoteAccessInfo: getImpl,
      rotateRemoteAccessToken: rotateImpl,
      setRemoteAccessEnabled: setImpl,
    }
    const { getRemoteAccessInfo, rotateRemoteAccessToken, setRemoteAccessEnabled } = await import('@/lib/ipc')
    await expect(getRemoteAccessInfo()).resolves.toEqual(info)
    await expect(rotateRemoteAccessToken()).resolves.toEqual({ ...info, token: 'b'.repeat(64) })
    await expect(setRemoteAccessEnabled(true)).resolves.toEqual({ ...info, enabled: false })
    expect(setImpl).toHaveBeenCalledWith(true)
  })
})

describe('lib/ipc no-Ipc 分支 noIpc 标记（RD-3#9：保留 success 语义 + 可选标记）', () => {
  beforeEach(() => {
    delete (window as { electronAPI?: unknown }).electronAPI
  })

  it('openUpdateManualDir 无 IPC → { success: true, noIpc: true }（禁整体翻转，仅加标记）', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.openUpdateManualDir()).resolves.toEqual({ success: true, noIpc: true })
  })

  it('testProxy 无 IPC → success:true + noIpc:true（需真值的调用方按标记分流）', async () => {
    const ipc = await import('@/lib/ipc')
    const res = await ipc.testProxy({ mode: 'system' })
    expect(res.success).toBe(true)
    expect(res.noIpc).toBe(true)
  })

  it('setUpdateSettings 无 IPC → { success: true, noIpc: true }', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.setUpdateSettings({ preDownload: true })).resolves.toEqual({ success: true, noIpc: true })
  })

  it('有 IPC 时透传真值、不带 noIpc 标记（testProxy）', async () => {
    const impl = vi.fn().mockResolvedValue({ success: false, code: 'ECONNREFUSED' })
    ;(window as { electronAPI?: unknown }).electronAPI = { testProxy: impl }
    const ipc = await import('@/lib/ipc')
    const res = await ipc.testProxy({ mode: 'manual' })
    expect(res).toEqual({ success: false, code: 'ECONNREFUSED' })
    expect(res.noIpc).toBeUndefined()
  })
})

describe('lib/ipc reportRendererLog 交付信号（RD-3#8：供 error-reporter 缓冲/回放分流）', () => {
  it('无 IPC → resolve false（通道不可用，非静默吞）', async () => {
    delete (window as { electronAPI?: unknown }).electronAPI
    const ipc = await import('@/lib/ipc')
    await expect(
      ipc.reportRendererLog({ source: 'window-onerror', message: 'x', timestamp: 1 }),
    ).resolves.toBe(false)
  })

  it('有 IPC 且 invoke resolve → true；invoke reject → false；同步抛错 → false', async () => {
    const ok = vi.fn().mockResolvedValue(undefined)
    ;(window as { electronAPI?: unknown }).electronAPI = { reportRendererLog: ok }
    const ipc = await import('@/lib/ipc')
    await expect(
      ipc.reportRendererLog({ source: 'window-onerror', message: 'x', timestamp: 1 }),
    ).resolves.toBe(true)

    vi.resetModules()
    const bad = vi.fn().mockRejectedValue(new Error('invoke reject'))
    ;(window as { electronAPI?: unknown }).electronAPI = { reportRendererLog: bad }
    const ipc2 = await import('@/lib/ipc')
    await expect(
      ipc2.reportRendererLog({ source: 'window-onerror', message: 'x', timestamp: 1 }),
    ).resolves.toBe(false)

    vi.resetModules()
    const thrower = vi.fn(() => { throw new Error('sync boom') })
    ;(window as { electronAPI?: unknown }).electronAPI = { reportRendererLog: thrower }
    const ipc3 = await import('@/lib/ipc')
    await expect(
      ipc3.reportRendererLog({ source: 'window-onerror', message: 'x', timestamp: 1 }),
    ).resolves.toBe(false)
  })
})

describe('lib/ipc remote-link 封装（desktop-remote-connect M1 renderer 流）', () => {
  beforeEach(() => {
    delete (window as { electronAPI?: unknown }).electronAPI
  })

  it('无 preload → 读降级空态（idle / 空清单 / no-op 退订），不产假状态', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.rlGetStatus()).resolves.toEqual({ phase: 'idle' })
    await expect(ipc.rlHostsList()).resolves.toEqual([])

    const received: unknown[] = []
    const off = ipc.rlOnStatusUpdated((s) => received.push(s))
    expect(typeof off).toBe('function')
    off()
    expect(received).toEqual([])
  })

  it('无 preload → 断开 no-op resolve（断开目标本就不存在）', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.rlDisconnect()).resolves.toBeUndefined()
  })

  it('无 preload → 写操作一律拒绝（写不假成功，红线②）', async () => {
    const ipc = await import('@/lib/ipc')
    await expect(ipc.rlConnect({ host: '10.0.0.2', port: 3210, token: 't' }))
      .rejects.toThrow('远程连接仅在桌面应用中可用')
    await expect(ipc.rlRestartRuntime()).rejects.toThrow('远程连接仅在桌面应用中可用')
    await expect(ipc.rlHostsSave({ name: 'box', host: '10.0.0.2', port: 3210 }))
      .rejects.toThrow('远程连接仅在桌面应用中可用')
    await expect(ipc.rlHostsRemove({ id: 'r1' })).rejects.toThrow('远程连接仅在桌面应用中可用')
  })
})

// ── renderer 薄模块单测（并簇登记：renderer 测试文件数增量为零，放本文件承载）───────
// status-tone：状态语义色映射单源；stores/artifact：per-session 薄包装；boot/artifact-renderer-ports：
// artifact 评审台端口装配（依赖注入替身全分支）。
describe('status-tone 映射单源', () => {
  it('runDotTone：running 强调 / 终态成败 / pending 40% / 其余中性', async () => {
    const { runDotTone } = await import('@/lib/status-tone')
    expect(runDotTone('running')).toBe('accent')
    expect(runDotTone('done', 'done')).toBe('success')
    expect(runDotTone('done', 'failed')).toBe('danger')
    expect(runDotTone('pending')).toBe('neutral-pending')
    expect(runDotTone('done')).toBe('neutral-terminal')
  })

  it('canvasPhaseTone：growing/reviewing/converged/未知', async () => {
    const { canvasPhaseTone } = await import('@/lib/status-tone')
    expect(canvasPhaseTone('growing')).toBe('accent')
    expect(canvasPhaseTone('reviewing')).toBe('warn')
    expect(canvasPhaseTone('converged')).toBe('success')
    expect(canvasPhaseTone('other')).toBe('neutral')
  })
})

describe('stores/artifact 薄包装', () => {
  it('useArtifactStore：分区派生 + 无 sid 时 refresh 为 no-op，有 sid 时走域刷新', async () => {
    const { ref } = await import('vue')
    const { useArtifactStore } = await import('@/stores/artifact')
    const sidRef = ref<string | null | undefined>(null)
    const store = useArtifactStore(sidRef)
    expect(store.partition.value).toBeNull()
    expect(store.artifacts.value).toEqual([])
    expect(store.threads.value).toEqual([])
    expect(store.views.value).toEqual({})
    await expect(store.refreshArtifacts()).resolves.toBeUndefined()
    await expect(store.refreshComments()).resolves.toBeUndefined()
    sidRef.value = 'renderer-thin-module-sid'
    expect(store.partition.value).not.toBeNull()
    await store.refreshArtifacts()
    await store.refreshComments()
  })
})

describe('boot/artifact-renderer-ports 端口装配', () => {
  it('artifactEntryAbsPath：带 sessionId 前缀按相对路径拼，尾斜杠归一', async () => {
    const { artifactEntryAbsPath } = await import('@/boot/artifact-renderer-ports')
    expect(artifactEntryAbsPath('/data', 's1', 's1/a/index.html')).toBe('/data/ext-sessions/s1/artifacts/a/index.html')
    expect(artifactEntryAbsPath('/data/', 's1', 'plain.md')).toBe('/data/ext-sessions/s1/artifacts/plain.md')
  })

  it('revisionNumberOf：FNV-1a 稳定正整数（同输入同数、不同输入不同数）', async () => {
    const { revisionNumberOf } = await import('@/boot/artifact-renderer-ports')
    const a = revisionNumberOf('rev-1')
    expect(a).toBe(revisionNumberOf('rev-1'))
    expect(a).not.toBe(revisionNumberOf('rev-2'))
    expect(Number.isInteger(a) && a >= 0).toBe(true)
  })

  it('urlPort：无 dataDir → unavailable；预览解析失败透传 reason；成功拼 bridge 参数（含已有 ? 场景）', async () => {
    const { createArtifactRendererPorts } = await import('@/boot/artifact-renderer-ports')
    const deps = {
      getDataDir: vi.fn<() => Promise<string>>().mockResolvedValue(''),
      resolveArtifactPreviewUrl: vi.fn(),
      readArtifactSource: vi.fn(),
      resolveImageSrc: vi.fn(),
      openArtifactOverlay: vi.fn(),
    }
    const ports = createArtifactRendererPorts(deps as never)
    const artifact = { sessionId: 's1', providerId: 'file', artifactId: 's1/a.html' } as never
    expect(await ports.urlPort(artifact, 'r1', 'l1')).toEqual({ ok: false, reason: 'unavailable' })
    deps.getDataDir.mockResolvedValue('/data')
    deps.resolveArtifactPreviewUrl.mockResolvedValue({ ok: false, reason: 'not_found' })
    expect(await ports.urlPort(artifact, 'r1', 'l1')).toEqual({ ok: false, reason: 'not_found' })
    deps.resolveArtifactPreviewUrl.mockResolvedValue({ ok: true, url: 'http://127.0.0.1:9/p?x=1' })
    const ok = await ports.urlPort(artifact, 'r 1', 'l 1')
    expect(ok).toMatchObject({ ok: true })
    if (ok.ok) {
      expect(ok.url).toContain('&bridge=1')
      expect(ok.url).toContain('revision=r%201')
      expect(ok.url).toContain('loadId=l%201')
    }
    deps.resolveArtifactPreviewUrl.mockResolvedValue({ ok: true, url: 'http://127.0.0.1:9/p' })
    const ok2 = await ports.urlPort(artifact, 'r1', 'l1')
    if (ok2.ok) expect(ok2.url).toContain('?bridge=1')
  })

  it('contentPort：无 dataDir → unavailable；读取成功返 content；失败透传 reason 或缺省 read_failed', async () => {
    const { createArtifactRendererPorts } = await import('@/boot/artifact-renderer-ports')
    const deps = {
      getDataDir: vi.fn<() => Promise<string>>().mockResolvedValue(''),
      resolveArtifactPreviewUrl: vi.fn(),
      readArtifactSource: vi.fn(),
      resolveImageSrc: vi.fn(),
      openArtifactOverlay: vi.fn(),
    }
    const ports = createArtifactRendererPorts(deps as never)
    const artifact = { sessionId: 's1', providerId: 'file', artifactId: 's1/a.html' } as never
    expect(await ports.contentPort(artifact)).toEqual({ ok: false, reason: 'unavailable' })
    deps.getDataDir.mockResolvedValue('/data')
    deps.readArtifactSource.mockResolvedValue({ content: 'hello' })
    expect(await ports.contentPort(artifact)).toEqual({ ok: true, content: 'hello' })
    deps.readArtifactSource.mockRejectedValue({ reason: 'missing' })
    expect(await ports.contentPort(artifact)).toEqual({ ok: false, reason: 'missing' })
    deps.readArtifactSource.mockRejectedValue(new Error('boom'))
    expect(await ports.contentPort(artifact)).toEqual({ ok: false, reason: 'read_failed' })
  })

  it('mediaUrlPort / overlayOpener / benchPathOpener：不可用与成功两路', async () => {
    const { createArtifactRendererPorts } = await import('@/boot/artifact-renderer-ports')
    const deps = {
      getDataDir: vi.fn<() => Promise<string>>().mockResolvedValue(''),
      resolveArtifactPreviewUrl: vi.fn(),
      readArtifactSource: vi.fn(),
      resolveImageSrc: vi.fn(),
      openArtifactOverlay: vi.fn(),
    }
    const ports = createArtifactRendererPorts(deps as never)
    const artifact = { sessionId: 's1', providerId: 'file', artifactId: 's1/a.png' } as never
    expect(await ports.mediaUrlPort(artifact)).toEqual({ ok: false, reason: 'unavailable' })
    deps.getDataDir.mockResolvedValue('/data')
    deps.resolveImageSrc.mockResolvedValue(null)
    expect(await ports.mediaUrlPort(artifact)).toEqual({ ok: false, reason: 'unavailable' })
    deps.resolveImageSrc.mockResolvedValue('local-file:///x.png')
    expect(await ports.mediaUrlPort(artifact)).toEqual({ ok: true, url: 'local-file:///x.png' })
    ports.overlayOpener({ sessionId: 's1', providerId: 'file', artifactId: 's1/a.html' } as never, 's1')
    expect(deps.openArtifactOverlay).toHaveBeenCalledTimes(1)
    ports.benchPathOpener('s1', '/not/in/artifacts.txt')
    expect(deps.openArtifactOverlay).toHaveBeenCalledTimes(1)
    ports.benchPathOpener('s1', '/data/ext-sessions/s1/artifacts/a.html')
    expect(deps.openArtifactOverlay).toHaveBeenCalledTimes(2)
  })

  it('installArtifactRendererPorts：生产装配点可调用（注册端口 + 内置渲染器）', async () => {
    const { installArtifactRendererPorts } = await import('@/boot/artifact-renderer-ports')
    expect(() => installArtifactRendererPorts()).not.toThrow()
  })
})

describe('composables/use-artifact-sync 编排', () => {
  it('present 广播 → 归属会话自动唤起；updated/comment 广播触发刷新；关闭后打标不再唤起重开', async () => {
    const { effectScope, ref, nextTick } = await import('vue')
    const { useArtifactSync } = await import('@/composables/use-artifact-sync')
    const { dispatchCrossSession } = await import('@taiji/core/transport/api')
    const { getOverlayControlState } = await import('@taiji/core/domain/overlay')
    const { isArtifactClosedByUser } = await import('@/stores/artifact')

    const sid = 's-artifact-sync-1'
    const key = { sessionId: sid, providerId: 'file' as const, artifactId: `${sid}/a.html` }
    const scope = effectScope()
    scope.run(() => useArtifactSync(ref(sid)))

    // artifact.updated / comment.updated 分支：只触发域刷新（错误由域内吞）
    dispatchCrossSession({ type: 'artifact.updated', payload: { sessionId: sid } } as never)
    dispatchCrossSession({ type: 'comment.updated', payload: { sessionId: sid } } as never)
    // 归属会话 present → 自动唤起 artifact 浮层
    dispatchCrossSession({ type: 'artifact.present', payload: { key } } as never)
    await nextTick()
    expect(getOverlayControlState().isOpen).toBe(true)
    expect(getOverlayControlState().current?.kind).toBe('artifact')
    // 用户关闭浮层 → 打 closed 标记（watch sync 闭包覆盖）
    const { closeOverlay } = await import('@taiji/core/domain/overlay')
    closeOverlay()
    await nextTick()
    expect(isArtifactClosedByUser(sid, key)).toBe(true)
    // 已关闭的 key 再次 present → 不再自动唤起
    dispatchCrossSession({ type: 'artifact.present', payload: { key } } as never)
    await nextTick()
    expect(getOverlayControlState().isOpen).toBe(false)
    scope.stop()
  })
})

// ═══ 来源节：src/lib/__tests__/ipc.test.ts —— 产物 / 图片 port 工厂（remote-host-parity E9/E10/E15/F18）═══
//
// 覆盖 port 工厂的双通道映射契约（消费方 = main.ts bootstrap 装配 + core 编排层）：
// - core transport 通道（无 electronAPI 依赖）：getImageSourceReadPort（readBinary 全量 /
//   readBinaryIfChanged 短路双形态映射）、getArtifactPreviewReadPort（全量读映射）、
//   localFileRead 无 IPC reject（调用方回落 cwd 通道）；
// - electronAPI 通道（capture-at-import 的 api）：getImageCacheWritePort /
//   getArtifactCachePutPort / getArtifactLoopbackUrlPort 在无 IPC 时返回 undefined
//   （core 侧 no-op / 显式不可预览错误态），有 IPC 时参数透传；
// - localFileRead 有 IPC 时透传 resolve。
//
// fileApi 回复由文件顶 vi.mock 固定；electronAPI 用例经 resetModules + 动态 import 让模块级
// `api` 捕获 stub（api 在模块 import 时刻一次性读取，静态 import 场景恒无 IPC）。
const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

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
describe('merged:remote-mode-handling.test.ts', () => {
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
