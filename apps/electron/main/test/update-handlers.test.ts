/**
 * W2 TDD 测试：update-handlers IPC（W2TC7）。
 *
 * 验证 'update:check' channel：
 *   - 注册时 ipcMain.handle 捕获 handler
 *   - handler 调 app.getVersion() 拿当前版本
 *   - handler 透传 force 到 releaseChecker.checkForLatestRelease
 *   - 返回 releaseChecker 的结果（LatestReleaseInfo fixture）
 *   - releaseChecker 未注入时返回 null
 *
 * Mock 策略：参考 privileged-handlers.test.ts，vi.mock('electron')：
 *   - ipcMain.handle 捕获 handler 到 Map
 *   - app.getVersion 返回 '0.8.14'
 *
 * 运行：cd apps/electron/main && npx vitest run test/update-handlers.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { CompatManifest, LatestReleaseInfo } from '@taiji/shared'
import { app } from 'electron'

// 捕获注册的 handler（key=channel, value=handler fn）
const handlers = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    },
  },
  app: {
    getVersion: vi.fn(() => '0.8.14'),
    quit: vi.fn(),
  },
}))

// ── preloaded-update mock（u3b：install validateRelease 用例注入伪造 preloaded，不读真实 fs）──
// 桩函数挂在 hoisted 对象上而不从被 mock 的模块 import：该模块内有 mkdtemp，静态 import
// 会让本文件被集成文件池判据（一阶 import 命中 mkdtemp）划出默认单测池。
const preloadedMocks = vi.hoisted(() => ({
  readPreloadedUpdateRaw: vi.fn<(v: string) => Promise<{ release: LatestReleaseInfo; filePath: string } | null>>(),
  writePreloadedUpdate: vi.fn(),
  clearPreloadedUpdate: vi.fn(),
}))
vi.mock('../update/preloaded-update.js', () => ({
  readPreloadedUpdateRaw: preloadedMocks.readPreloadedUpdateRaw,
  writePreloadedUpdate: preloadedMocks.writePreloadedUpdate,
  readPreloadedUpdate: vi.fn(),
  clearPreloadedUpdate: preloadedMocks.clearPreloadedUpdate,
}))

// 桩 main window + webContents.send（验证 update:progress / update:error 事件推送）
const sendSpy = vi.fn()
const mockMainWindow = {
  isDestroyed: vi.fn(() => false),
  webContents: { send: sendSpy },
}

import { registerUpdateHandlers } from '../gateway/update-handlers.js'
import type { IReleaseChecker } from '../interfaces.js'
import type { IUpdateOrchestrator } from '../update/orchestrator.js'
import { UpdateError, UpdateUnsupportedError } from '../update/types.js'
import { PI_VERSION } from '@taiji/shared'

// ── pi 安装桩：升级前备齐 pi 的用例不触网、不碰真实数据目录 ──
// 两个被 mock 的模块内都有 mkdtemp；这里不写 `typeof import('…')` 取类型，因为文件池判据
// 的动态 import 正则连类型位置一起匹配，会把本文件误判进集成文件池。
const piMocks = vi.hoisted(() => ({
  ensurePiInstalled: vi.fn<(dataDir: string | undefined, version: string, onProgress?: (downloaded: number, total?: number) => void) => Promise<unknown>>(),
  hasInstalledPi: vi.fn<(dataDir: string | undefined, version: string) => boolean>(),
  resolveInstalledPiVersion: vi.fn<(dataDir: string | undefined, target?: string) => string>(),
}))
vi.mock('../update/pi-guidance.js', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  ensurePiInstalled: piMocks.ensurePiInstalled,
}))
vi.mock('../update/pi-runtime-cache.js', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  hasInstalledPi: piMocks.hasInstalledPi,
  resolveInstalledPiVersion: piMocks.resolveInstalledPiVersion,
}))
import {
  DEFAULT_COMPATIBLE_RESTART_HANDLER,
  resolveCompatDisposition,
  resolveCompatibleRestartCapability,
} from '../update/compat-restart.js'

/**
 * mock checker 的 fetchReleaseByTag 桩（多源改造后 IReleaseChecker 必需方法）。
 * handler 层不消费该方法（下载降级在 orchestrator），桩返回 null 即可满足接口形状。
 */
function stubFetchReleaseByTag() {
  return vi.fn(async (): Promise<LatestReleaseInfo | null> => null)
}

/**
 * LatestReleaseInfo 测试 fixture。
 *
 * [SECURITY] 必须通过 validateRelease 校验（update:perform handler 在 performUpdate
 * 前会校验 payload）：
 * - version 严格 3 段数字
 * - downloadUrl 必须是 GitHub 域名（github.com / objects.githubusercontent.com）的 https
 * - sha256 若存在必须是 64 位 hex（这里用全 'a'）
 */
const FIXTURE: LatestReleaseInfo = {
  version: '0.9.0',
  tagName: 'v0.9.0',
  releaseNotes: '## changes',
  publishedAt: '2025-12-01T00:00:00Z',
  htmlUrl: 'https://github.com/zhushanwen321/tai-ji/releases/tag/v0.9.0',
  assets: {
    macArm64Dmg: {
      name: 'TaiJi-mac-arm64.dmg',
      downloadUrl: 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.9.0/TaiJi-mac-arm64.dmg',
      size: 1000,
      sha256: 'a'.repeat(64),
    },
  },
}

describe('W2: update-handlers IPC (W2TC7)', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
  })

  it('W2TC7c: checkForLatestRelease 返回 null → info=null 且非限额（确认无新版）', async () => {
    const checkForLatestRelease = vi.fn(async (): Promise<LatestReleaseInfo | null> => null)
    const mockChecker: IReleaseChecker = { checkForLatestRelease, fetchReleaseByTag: stubFetchReleaseByTag() }

    registerUpdateHandlers({ releaseChecker: mockChecker } as never)

    const handler = handlers.get('update:check')!
    const result = await handler({}, {})
    expect(result).toEqual({ info: null, rateLimited: false })
  })

  it('W2TC7d: releaseChecker=undefined（未注入）→ handler 返回 null 形状，不调 checkForLatestRelease', async () => {
    registerUpdateHandlers({} as never)

    const handler = handlers.get('update:check')!
    const result = await handler({}, { force: true })
    expect(result).toEqual({ info: null, rateLimited: false })
  })

  it('W2TC7e: checkForLatestRelease 抛错 → handler 兜底返回 null 形状不 reject', async () => {
    const checkForLatestRelease = vi.fn(async (): Promise<LatestReleaseInfo | null> => {
      throw new Error('checker crash')
    })
    const mockChecker: IReleaseChecker = { checkForLatestRelease, fetchReleaseByTag: stubFetchReleaseByTag() }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    registerUpdateHandlers({ releaseChecker: mockChecker } as never)

    const handler = handlers.get('update:check')!
    const result = await handler({}, {})
    expect(result).toEqual({ info: null, rateLimited: false })
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
})

// ── W3：update:perform（W3TC10）──────────────────────────────────
describe('u3b: update:install validateRelease（m11 防御纵深）', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    sendSpy.mockClear()
  })

  it('污染 version 的 preloaded → install 前被 validateRelease 拒绝，installUpdate 不被调', async () => {
    // m11：version 含单引号会被拼进 bash 脚本单引号上下文 → 白名单格式校验拦截
    const poisoned: LatestReleaseInfo = {
      ...FIXTURE,
      version: "0.9.0' --$(touch /tmp/pwned)",
    }
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({ release: poisoned, filePath: '/tmp/pre.zip' })
    const installUpdate = vi.fn(async () => ({ triggerRestart: true }))
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
    } as never)

    const handler = handlers.get('update:install')!
    await expect(handler({}, {})).rejects.toThrow(/invalid version/)
    // 拒绝发生在 installUpdate 之前（污染数据不进 orchestrator）
    expect(installUpdate).not.toHaveBeenCalled()
  })

  it('合法 preloaded → validateRelease 放行，installUpdate 正常调用（不误伤）', async () => {
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({ release: FIXTURE, filePath: '/tmp/pre.zip' })
    const installUpdate = vi.fn(async () => ({ triggerRestart: true }))
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
    } as never)

    const handler = handlers.get('update:install')!
    const result = await handler({}, {})
    // u6（update-network-resilience D2）：install 响应增加实装 version 字段
    expect(result).toEqual({ triggerRestart: true, version: '0.9.0' })
    expect(installUpdate).toHaveBeenCalledTimes(1)
    expect(installUpdate).toHaveBeenCalledWith(FIXTURE, '/tmp/pre.zip', expect.any(Function))
  })
})

// ── W4: update:getLaunchResult handler（A2/A3）───────────────────

// ── W4: update:getLaunchResult handler（A2/A3）───────────────────
describe('A2-launch-result-handler-vitest', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
  })

  function registerWithGetLaunchResult(getLaunchResult: () => Promise<{ status: string; version: string } | null>) {
    registerUpdateHandlers({
      getMainWindow: () => mockMainWindow as never,
      releaseChecker: { checkForLatestRelease: vi.fn() } as never,
      getLaunchResult,
    } as never)
  }

  it('A2-launch-result-handler-vitest: getLaunchResult handler 返回缓存值 + consumed 一次性', async () => {
    // 模拟 main.ts 的 consumed 一次性缓存
    let cache: { status: string; version: string } | null = { status: 'done', version: '0.9.9' }
    const getLaunchResult = async () => {
      const result = cache
      cache = null
      return result
    }
    registerWithGetLaunchResult(getLaunchResult)

    const handler = handlers.get('update:getLaunchResult')!
    expect(handler).toBeDefined()

    // 首次调用：返回缓存值
    const first = await handler()
    expect(first).toEqual({ status: 'done', version: '0.9.9' })

    // 第二次调用：consumed 一次性，返回 null
    const second = await handler()
    expect(second).toBeNull()
  })

  it('A3-main-cache-vitest: getLaunchResult 回调返回 cleanupCompletedUpdate 的缓存值', async () => {
    // 模拟 cleanupCompletedUpdate 返回 rolled-back 状态
    const getLaunchResult = async () => ({ status: 'rolled-back', version: '0.9.7' })
    registerWithGetLaunchResult(getLaunchResult)

    const handler = handlers.get('update:getLaunchResult')!
    const result = await handler()
    expect(result).toEqual({ status: 'rolled-back', version: '0.9.7' })
  })
})

const COMPAT: CompatManifest = {
  schemaVersion: 1,
  canonicalVersion: 1,
  generatedBy: 'scripts/compat/judge.mjs',
  fromRange: 12,
  entries: [{
    fromVersion: '0.8.14',
    decision: 'compatible',
    reasons: [],
    fastPath: true,
    faces: [],
    reportHash: 'c'.repeat(64),
    chain: [],
  }],
}

describe('compatible restart disposition', () => {
  beforeEach(() => {
    // 渡口门与能力查询按「runtime-cache 本版本 pi 在位」判定 PATH 回落降级态：
    // 默认桩在位（正常机器态），PATH 回落用例显式改桩 false。
    // 上一条用例收尾的 restoreAllMocks 会抹掉本桩的实现，beforeEach 逐条重设。
    piMocks.hasInstalledPi.mockReset()
    piMocks.hasInstalledPi.mockReturnValue(true)
  })
  it('missing / invalid / no-entry / compatible / incompatible 明确分流', () => {
    expect(resolveCompatDisposition(undefined, '0.8.14')).toEqual({
      disposition: 'missing', errorCode: 'COMPAT_MANIFEST_MISSING',
    })
    expect(resolveCompatDisposition({ schemaVersion: 2 } as unknown as CompatManifest, '0.8.14')).toEqual({
      disposition: 'invalid', errorCode: 'COMPAT_MANIFEST_INVALID',
    })
    expect(resolveCompatDisposition(COMPAT, '0.7.0')).toEqual({
      disposition: 'no-entry', errorCode: 'COMPAT_FROM_ENTRY_MISSING',
    })
    expect(resolveCompatDisposition(COMPAT, 'v0.8.14').disposition).toBe('compatible')
    const incompatible: CompatManifest = {
      ...COMPAT,
      entries: [{ ...COMPAT.entries[0], decision: 'incompatible', reasons: ['face-removed:x'] }],
    }
    expect(resolveCompatDisposition(incompatible, '0.8.14').disposition).toBe('incompatible')
  })

  it('keepsPiAlive = 能力表 ∧ 非默认 handler 绑定', () => {
    const handler = { onCompatibleRestart: vi.fn(async () => {}) }
    expect(resolveCompatibleRestartCapability('darwin', handler, { darwin: true })).toEqual({ keepsPiAlive: true })
    expect(resolveCompatibleRestartCapability('darwin', handler, { darwin: false })).toEqual({ keepsPiAlive: false })
    expect(resolveCompatibleRestartCapability('darwin', DEFAULT_COMPATIBLE_RESTART_HANDLER, { darwin: true }))
      .toEqual({ keepsPiAlive: false })
  })

  it('compatible 且绑定执行层时先调用 handler，再安排现状退出', async () => {
    handlers.clear()
    vi.clearAllMocks()
    const calls: string[] = []
    let quit: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quit = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    const onCompatibleRestart = vi.fn(async () => { calls.push('handler') })
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({
      release: { ...FIXTURE, compat: COMPAT }, filePath: '/tmp/pre.zip',
    })
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate: vi.fn(async () => ({ triggerRestart: true })) } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
      compatibleRestartHandler: { onCompatibleRestart },
      compatibleRestartCapabilities: { [process.platform]: true },
    } as never)

    await expect(handlers.get('update:getCompatibleRestartCapability')!({}, {})).resolves.toEqual({ keepsPiAlive: true })
    await handlers.get('update:install')!({}, {})
    expect(onCompatibleRestart).toHaveBeenCalledWith({ fromVersion: '0.8.14', toVersion: '0.9.0' })
    expect(calls).toEqual(['handler'])
    expect(quit).toBeTypeOf('function')
    quit!()
    expect(app.quit).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('compatible 未绑定执行层时显式回落全量重启', async () => {
    handlers.clear()
    vi.clearAllMocks()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let quit: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quit = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({
      release: { ...FIXTURE, compat: COMPAT }, filePath: '/tmp/pre.zip',
    })
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate: vi.fn(async () => ({ triggerRestart: true })) } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
      compatibleRestartCapabilities: { [process.platform]: true },
    } as never)

    await expect(handlers.get('update:getCompatibleRestartCapability')!({}, {})).resolves.toEqual({ keepsPiAlive: false })
    await handlers.get('update:install')!({}, {})
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('COMPAT_EXECUTION_LAYER_UNBOUND'))
    expect(quit).toBeTypeOf('function')
    vi.restoreAllMocks()
  })

  it('holder 绑定 + 渡口降级信号 → 不 throw，退出调度照常执行（dmg-r2-3）', async () => {
    handlers.clear()
    vi.clearAllMocks()
    let quit: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quit = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const enterFerry = vi.fn(async () => ({ ok: false as const, reason: 'not-stdin-commandable' as const }))
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({
      release: { ...FIXTURE, compat: COMPAT }, filePath: '/tmp/pre.zip',
    })
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate: vi.fn(async () => ({ triggerRestart: true })) } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
      holder: { enterFerry, stdinCommandable: false },
      compatibleRestartCapabilities: { [process.platform]: true },
    } as never)

    // 能力按 holder 实时形态如实降级：接管形态（stdin 不可命令）不可渡，不承诺保活
    await expect(handlers.get('update:getCompatibleRestartCapability')!({}, {})).resolves.toEqual({ keepsPiAlive: false })
    // 修复前：enterFerry false → throw，install 被阻断且 scheduleQuit 不执行；
    // 修复后：降级信号回落全量重启支，install 正常返回、退出调度照常。
    await expect(handlers.get('update:install')!({}, {})).resolves.toBeTruthy()
    expect(enterFerry).toHaveBeenCalledWith({ toVersion: '0.9.0' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('COMPAT_FERRY_UNAVAILABLE:not-stdin-commandable'))
    expect(quit).toBeTypeOf('function')
    quit!()
    expect(app.quit).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('holder 绑定 + stdin 命令形态在世 → keepsPiAlive 如实为 true（dmg-r2-3）', async () => {
    handlers.clear()
    vi.clearAllMocks()
    registerUpdateHandlers({
      getMainWindow: () => mockMainWindow as never,
      holder: { enterFerry: vi.fn(), stdinCommandable: true },
      compatibleRestartCapabilities: { [process.platform]: true },
    } as never)

    await expect(handlers.get('update:getCompatibleRestartCapability')!({}, {})).resolves.toEqual({ keepsPiAlive: true })
  })

  it('PATH 回落（runtime-cache 无本版本 pi）→ keepsPiAlive 如实降级为 false', async () => {
    handlers.clear()
    vi.clearAllMocks()
    // 首启下载失败被 gate 放行的机器态：运行中的是 PATH pi，渡口身份锚是空串哨兵，
    // 升级必在 attach 身份门回落全量重启——保活能力如实降级，renderer 标签随之诚实
    piMocks.hasInstalledPi.mockReturnValue(false)
    registerUpdateHandlers({
      getMainWindow: () => mockMainWindow as never,
      holder: { enterFerry: vi.fn(), stdinCommandable: true },
      compatibleRestartCapabilities: { [process.platform]: true },
    } as never)

    await expect(handlers.get('update:getCompatibleRestartCapability')!({}, {})).resolves.toEqual({ keepsPiAlive: false })
  })

  it('PATH 回落的兼容升级不进渡口，直接全量重启（pi-binary-not-cached）', async () => {
    handlers.clear()
    vi.clearAllMocks()
    piMocks.hasInstalledPi.mockReturnValue(false)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let quit: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quit = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    const onCompatibleRestart = vi.fn(async () => {})
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({
      release: { ...FIXTURE, compat: COMPAT }, filePath: '/tmp/pre.zip',
    })
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate: vi.fn(async () => ({ triggerRestart: true })) } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
      compatibleRestartHandler: { onCompatibleRestart },
    } as never)

    await handlers.get('update:install')!({}, {})
    expect(onCompatibleRestart).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('COMPAT_FERRY_SKIPPED: pi-binary-not-cached'))
    quit!()
    expect(app.quit).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('绑定 handler 抛错 → fail-visible 留痕后仍调度退出（dmg-r2-3）', async () => {
    handlers.clear()
    vi.clearAllMocks()
    let quit: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quit = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({
      release: { ...FIXTURE, compat: COMPAT }, filePath: '/tmp/pre.zip',
    })
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate: vi.fn(async () => ({ triggerRestart: true })) } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
      compatibleRestartHandler: { onCompatibleRestart: vi.fn(async () => { throw new Error('ferry boom') }) },
      compatibleRestartCapabilities: { [process.platform]: true },
    } as never)

    // 修复前：handler 异常无 catch，scheduleQuit 被跳过，升级卡死在「已替换未退出」；
    // 修复后：留痕 + fallback=full-restart，退出调度照常。
    await expect(handlers.get('update:install')!({}, {})).resolves.toBeTruthy()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('COMPAT_RESTART_HANDLER_FAILED'))
    expect(quit).toBeTypeOf('function')
    quit!()
    expect(app.quit).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('incompatible 不调用兼容 handler，仍安排现状退出', async () => {
    handlers.clear()
    vi.clearAllMocks()
    let quit: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quit = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    const onCompatibleRestart = vi.fn(async () => {})
    const incompatible: CompatManifest = {
      ...COMPAT,
      entries: [{ ...COMPAT.entries[0], decision: 'incompatible', reasons: ['face-removed:x'] }],
    }
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({
      release: { ...FIXTURE, compat: incompatible }, filePath: '/tmp/pre.zip',
    })
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate: vi.fn(async () => ({ triggerRestart: true })) } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
      compatibleRestartHandler: { onCompatibleRestart },
    } as never)

    await handlers.get('update:install')!({}, {})
    expect(onCompatibleRestart).not.toHaveBeenCalled()
    expect(quit).toBeTypeOf('function')
    vi.restoreAllMocks()
  })
})

/**
 * 升级前备齐目标 release 声明的 pi（v0.13.11）。
 *
 * 被测缺口：安装步走应用升级支时不下载 pi，新版首次启动才有「应用已换、pi 还没下载」的
 * 窗口；清单顶层的 piVersion 此前也没到达升级侧（见 release-checker.test 的 ingest 用例）。
 * 夹具：FIXTURE 版本 0.9.0，当前应用 0.8.14（electron mock），COMPAT 判 compatible。
 */
describe('升级前备齐清单声明的 pi', () => {
  const WITH_PI = (piVersion: string): CompatManifest => ({ ...COMPAT, piVersion })
  const progressEvents = (): Array<{ stage: string; percent: number }> =>
    sendSpy.mock.calls.filter(([channel]) => channel === 'update:progress').map(([, payload]) => payload)

  function registerInstall(
    release: LatestReleaseInfo,
    extra: Record<string, unknown> = {},
  ): { installUpdate: ReturnType<typeof vi.fn> } {
    handlers.clear()
    const installUpdate = vi.fn(async () => ({ triggerRestart: true }))
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({ release, filePath: '/tmp/pre.zip' })
    registerUpdateHandlers({
      updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator,
      getMainWindow: () => mockMainWindow as never,
      ...extra,
    } as never)
    return { installUpdate }
  }

  function captureQuit(): () => void {
    let quit: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quit = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    vi.mocked(app.quit).mockClear()
    return () => quit!()
  }

  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    // clearAllMocks 不清桩的返回值：上一条用例登记的 preloaded 会串进下一条的本地短路
    preloadedMocks.readPreloadedUpdateRaw.mockReset()
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue(null)
    piMocks.hasInstalledPi.mockReset()
    piMocks.hasInstalledPi.mockReturnValue(true)
    piMocks.ensurePiInstalled.mockReset()
    piMocks.ensurePiInstalled.mockResolvedValue({})
    piMocks.resolveInstalledPiVersion.mockReset()
    piMocks.resolveInstalledPiVersion.mockReturnValue(PI_VERSION)
  })

  it('pi 未装且应用版本有变化 → 先下好 pi，再替换应用', async () => {
    piMocks.hasInstalledPi.mockReturnValue(false)
    const order: string[] = []
    piMocks.ensurePiInstalled.mockImplementation(async () => { order.push('pi') })
    registerInstall({ ...FIXTURE, compat: WITH_PI('1.8.0') }, {
      updateOrchestrator: { installUpdate: vi.fn(async () => { order.push('install'); return { triggerRestart: false } }) } as unknown as IUpdateOrchestrator,
    })
    await handlers.get('update:install')!({}, {})
    expect(order).toEqual(['pi', 'install'])
    expect(piMocks.ensurePiInstalled).toHaveBeenCalledWith(expect.any(String), '1.8.0', expect.any(Function))
  })

  it('安装步补下 pi 时推进度：先 downloading，换装开始后转 replacing', async () => {
    piMocks.hasInstalledPi.mockReturnValue(false)
    let emitPi: ((downloaded: number, total?: number) => void) | undefined
    let finishPi: (() => void) | undefined
    // pi 下载挂起到用例放行：进度要在下载未完成时发出，才算「安装步有反馈」
    piMocks.ensurePiInstalled.mockImplementation((_dataDir, _version, onProgress) => {
      emitPi = onProgress
      return new Promise((resolve) => { finishPi = () => resolve({}) })
    })
    const installUpdate = vi.fn(async () => ({ triggerRestart: false }))
    registerInstall({ ...FIXTURE, compat: WITH_PI('1.8.0') }, { updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator })
    const installed = handlers.get('update:install')!({}, {})
    await vi.waitFor(() => { expect(emitPi).toBeTypeOf('function') })
    emitPi?.(1024 * 1024, 4 * 1024 * 1024)
    expect(progressEvents()).toEqual([{ stage: 'downloading', percent: 25 }])
    expect(installUpdate).not.toHaveBeenCalled()
    finishPi?.()
    await installed
    expect(installUpdate).toHaveBeenCalledOnce()
  })

  it('pi 已装 → 不触发下载', async () => {
    registerInstall({ ...FIXTURE, compat: WITH_PI(PI_VERSION) })
    await handlers.get('update:install')!({}, {})
    expect(piMocks.ensurePiInstalled).not.toHaveBeenCalled()
  })

  it('pi 下载失败 → 中止安装、不清 preloaded、推带错误码的 update:error', async () => {
    piMocks.hasInstalledPi.mockReturnValue(false)
    piMocks.ensurePiInstalled.mockRejectedValue(new Error('registry-metadata-failed:404'))
    const { installUpdate } = registerInstall({ ...FIXTURE, compat: WITH_PI('1.8.0') })
    await expect(handlers.get('update:install')!({}, {})).rejects.toMatchObject({ errorCode: 'UPDATE_PI_DOWNLOAD_FAILED' })
    expect(installUpdate).not.toHaveBeenCalled()
    // 应用包产物仍然有效：不清 preloaded，重试只重新下载 pi
    expect(preloadedMocks.clearPreloadedUpdate).not.toHaveBeenCalled()
    expect(sendSpy).toHaveBeenCalledWith('update:error', expect.objectContaining({
      errorCode: 'UPDATE_PI_DOWNLOAD_FAILED',
      message: expect.stringContaining('registry-metadata-failed:404'),
    }))
  })

  it('换了 pi 版本的兼容升级不进渡口，直接全量重启', async () => {
    const quit = captureQuit()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onCompatibleRestart = vi.fn(async () => {})
    registerInstall({ ...FIXTURE, compat: WITH_PI('9.9.9') }, { compatibleRestartHandler: { onCompatibleRestart } })
    await handlers.get('update:install')!({}, {})
    expect(onCompatibleRestart).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('COMPAT_FERRY_SKIPPED: pi-version-changes'))
    quit()
    expect(app.quit).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  })

  it('应用版本不变的 release 且 pi 版本不同 → 只换 pi，不替换应用', async () => {
    vi.mocked(app.getVersion).mockReturnValue('0.9.0')
    try {
      piMocks.hasInstalledPi.mockReturnValue(false)
      piMocks.resolveInstalledPiVersion.mockReturnValue(PI_VERSION)
      const holder = { restart: vi.fn(async () => {}) }
      const restartForConfigChange = vi.fn(async () => 1)
      // 兼容条目按「从当前版本出发」查：应用版本已是 0.9.0，条目的 fromVersion 也要是 0.9.0
      const sameVersionCompat: CompatManifest = { ...WITH_PI('9.9.9'), entries: [{ ...COMPAT.entries[0], fromVersion: '0.9.0' }] }
      const { installUpdate } = registerInstall({ ...FIXTURE, compat: sameVersionCompat }, { holder, runtime: { restartForConfigChange } })
      await expect(handlers.get('update:install')!({}, {})).resolves.toMatchObject({ piOnly: true, triggerRestart: false })
      expect(installUpdate).not.toHaveBeenCalled()
      expect(holder.restart).toHaveBeenCalledOnce()
      expect(restartForConfigChange).toHaveBeenCalledOnce()
    } finally {
      vi.mocked(app.getVersion).mockReturnValue('0.8.14')
    }
  })

  it('pi-only 支 restart 失败 → 不清 preloaded，推 UPDATE_PI_RESTART_FAILED（重试零重下）', async () => {
    vi.mocked(app.getVersion).mockReturnValue('0.9.0')
    try {
      piMocks.hasInstalledPi.mockReturnValue(false)
      piMocks.resolveInstalledPiVersion.mockReturnValue(PI_VERSION)
      // pi 已下载成功（ensurePiInstalled 桩 resolve），holder.restart 抛错 = restartPi 失败形态
      const holder = { restart: vi.fn(async () => { throw new Error('holder boom') }) }
      const sameVersionCompat: CompatManifest = { ...WITH_PI('9.9.9'), entries: [{ ...COMPAT.entries[0], fromVersion: '0.9.0' }] }
      const { installUpdate } = registerInstall({ ...FIXTURE, compat: sameVersionCompat }, { holder, runtime: { restartForConfigChange: vi.fn(async () => 1) } })
      await expect(handlers.get('update:install')!({}, {})).rejects.toMatchObject({ errorCode: 'UPDATE_PI_RESTART_FAILED' })
      expect(installUpdate).not.toHaveBeenCalled()
      // pi 已装进 runtime-cache、应用包产物完全有效：保留 preloaded，重试无需重新下载
      expect(preloadedMocks.clearPreloadedUpdate).not.toHaveBeenCalled()
      expect(sendSpy).toHaveBeenCalledWith('update:error', expect.objectContaining({
        errorCode: 'UPDATE_PI_RESTART_FAILED',
        message: expect.stringContaining('holder boom'),
      }))
    } finally {
      vi.mocked(app.getVersion).mockReturnValue('0.8.14')
    }
  })
})
