/**
 * W3 TDD 测试：orchestrator（升级流程编排器，安装执行面）。
 *
 * unified-update-domain L2 后本模块只剩 installUpdate；下载链（platform asset
 * 选择 / 下载进度 / 断点续传）已迁 runtime orchestrator，等价覆盖见
 * packages/runtime/src/services/update/__tests__/update-domain-bundle.test.ts
 * 与 test/pick-platform-asset.test.ts。
 *
 * 覆盖场景 W3TC8-11：
 *   W3TC8 mac 完整流程：prepareUpdate mock 返回 detached-script
 *         → triggerRestart=true + onProgress 推 replacing + result 落盘
 *   W3TC9 linux deb：prepareUpdate mock 抛 UpdateUnsupportedError → orchestrator 透传
 *   W3TC11 installUpdate 拆分函数：prepareUpdate 入参 / onProgress / spawn 透传
 *
 * Mock 策略：vi.hoisted + vi.mock platform-updater / electron / node:child_process。
 *   - createPlatformUpdater 返回桩 PlatformUpdater，控制 prepareUpdate 返回值/抛错
 *   - electron app 仅占位（orchestrator 本身不直接用 app）
 *   - process.platform 经 Object.defineProperty 桩为 darwin/linux
 *
 * 运行：cd apps/electron/main && npx vitest run test/orchestrator.test.ts
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { LatestReleaseInfo } from '@taiji/shared'
import { UpdateUnsupportedError } from '../update/types.js'
import type { UpdateScriptRef } from '../update/types.js'

// ── 必须在 import constants（间接被 orchestrator import）前设 ──────
const TMP_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'w3-orch-'))
process.env.TAIJI_AGENT_DATA_DIR = TMP_DATA_DIR

// ── vi.hoisted：稳定的 mock 引用 ──────────────────────────────────
const platformMocks = vi.hoisted(() => ({
  createPlatformUpdater: vi.fn(),
}))
const childProcessMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}))

vi.mock('../update/platform-updater.js', () => ({
  createPlatformUpdater: platformMocks.createPlatformUpdater,
}))
vi.mock('node:child_process', () => ({
  spawn: childProcessMocks.spawn,
}))
vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '0.8.14' },
}))

// 动态 import：env + mock 已就绪
async function loadModule() {
  return await import('../update/orchestrator.js')
}

// 首次导入在 beforeAll 完成（模块缓存后各用例 loadModule 恒命中）：orchestrator
// 导入链较重（download-asset / release-sources / upgrade-fetch 等），若由首个用例
// 的 before/用例体承担，junit 会把一次性导入成本记到该用例头上（实测 1-2.7s），
// 触发慢用例门禁误拦——与被测行为无关的一次性成本不属任何单个用例。
beforeAll(async () => {
  await loadModule()
})

/** LatestReleaseInfo fixture（mac + win 都覆盖） */
const MAC_RELEASE: LatestReleaseInfo = {
  version: '0.9.0',
  tagName: 'v0.9.0',
  releaseNotes: '',
  publishedAt: '',
  htmlUrl: 'https://github.com/zhushanwen321/tai-ji/releases/tag/v0.9.0',
  assets: {
    macArm64Dmg: { name: 'mac.dmg', downloadUrl: 'https://x/mac.dmg', size: 1000, sha256: 'a'.repeat(64) },
    linuxX64AppImage: { name: 'app.AppImage', downloadUrl: 'https://x/app', size: 3000 },
  },
}

describe('W3: orchestrator (W3TC8-11)', () => {
  let originalPlatform: PropertyDescriptor | undefined
  let originalArch: PropertyDescriptor | undefined

  beforeEach(async () => {
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    originalArch = Object.getOwnPropertyDescriptor(process, 'arch')
    Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
    vi.clearAllMocks()
    // spawn 桩：返回带 unref 的假 ChildProcess（win installer 路径会真 spawn）
    childProcessMocks.spawn.mockReturnValue({ unref: vi.fn() })
    await loadModule()
  })

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
    if (originalArch) Object.defineProperty(process, 'arch', originalArch)
    vi.restoreAllMocks()
    const updateDir = path.join(TMP_DATA_DIR, 'update')
    if (existsSync(updateDir)) rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function setPlatform(platform: string): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }

  // ── W3TC8：mac 完整流程 ────────────────────────────────────────
  it('W3TC8: mac detached-script 流程 → triggerRestart=true + replacing 进度 + result 落盘无 .tmp 残留', async () => {
    setPlatform('darwin')
    // platform-updater 桩：返回 detached-script
    const detachedRef: UpdateScriptRef = { kind: 'detached-script', scriptPath: '/tmp/updater.sh' }
    platformMocks.createPlatformUpdater.mockReturnValue({
      prepareUpdate: vi.fn(() => detachedRef),
    })

    // 批次 3 删 update:perform（m17）后组合函数 performUpdate 移除：本模块只保留
    // 安装阶段入口 installUpdate（下载阶段已迁 runtime orchestrator）
    const { installUpdate } = await loadModule()
    const onProgress = vi.fn()
    const result = await installUpdate(MAC_RELEASE, '/tmp/downloaded.zip', onProgress)

    // detached-script → triggerRestart=true（mac/linux 已在 prepareUpdate 内 spawn）
    expect(result).toEqual({ triggerRestart: true })
    // onProgress 推 replacing 阶段
    const stages = onProgress.mock.calls.map((c) => c[0])
    expect(stages).toContain('replacing')
    expect(onProgress).toHaveBeenCalledWith('replacing', 100)
    // update-result.json status='replacing' 已写（批次 5 原子写）：终态正确且无 .tmp 残留
    const resultFile = path.join(TMP_DATA_DIR, 'update', 'update-result.json')
    expect(existsSync(resultFile)).toBe(true)
    expect(existsSync(`${resultFile}.tmp`)).toBe(false)
    expect(JSON.parse(readFileSync(resultFile, 'utf-8')).status).toBe('replacing')
  })

  // ── W3TC8b：win 统一 detached-script 语义（批次 2：wrapper 在 prepareUpdate 内 spawn）──
  it('W3TC8b: win ref → detached-script 统一语义 → orchestrator 不 spawn 安装器 + triggerRestart=true', async () => {
    setPlatform('win32')
    // 改 WIN_RELEASE：需要 win asset
    const winRelease: LatestReleaseInfo = {
      ...MAC_RELEASE,
      assets: {
        winX64Exe: { name: 'setup.exe', downloadUrl: 'https://x/setup.exe', size: 2000, sha256: 'c'.repeat(64) },
      },
    }
    // 三平台统一 detached-script：win 的 updater.cmd 已在 prepareUpdate 内 spawn（u2a）
    const detachedRef: UpdateScriptRef = {
      kind: 'detached-script',
      scriptPath: 'C:/Users/t/AppData/Local/taiji/update/updater.cmd',
    }
    platformMocks.createPlatformUpdater.mockReturnValue({
      prepareUpdate: vi.fn(() => detachedRef),
    })

    const { installUpdate } = await loadModule()
    const result = await installUpdate(winRelease, '/tmp/setup.exe')

    // detached-script → triggerRestart=true（与 mac/linux 同分支）
    expect(result).toEqual({ triggerRestart: true })
    // orchestrator 不再延迟 spawn NSIS 安装器（分支与延迟魔数已删）：全程零 spawn
    expect(childProcessMocks.spawn).not.toHaveBeenCalled()
  })

  // ── W3TC9：linux deb 抛 UpdateUnsupportedError ─────────────────
  it('W3TC9: prepareUpdate 抛 UpdateUnsupportedError → orchestrator 透传（含 fallbackUrl，installUpdate 路径）', async () => {
    setPlatform('linux')
    // platform-updater 桩：prepareUpdate 抛 UpdateUnsupportedError（模拟 deb 包 APPIMAGE 缺失）
    const unsupportedErr = new UpdateUnsupportedError(
      'deb package does not support self-update',
      'https://github.com/zhushanwen321/tai-ji/releases/tag/v0.9.0',
    )
    platformMocks.createPlatformUpdater.mockReturnValue({
      prepareUpdate: vi.fn(() => { throw unsupportedErr }),
    })

    const { installUpdate } = await loadModule()
    await expect(
      installUpdate(MAC_RELEASE, '/tmp/app.AppImage', vi.fn()),
    ).rejects.toThrow(/deb package does not support self-update/)

    // 错误对象携带 fallbackUrl
    await expect(
      installUpdate(MAC_RELEASE, '/tmp/app.AppImage', vi.fn()).catch((e) => { throw e }),
    ).rejects.toMatchObject({ fallbackUrl: MAC_RELEASE.htmlUrl })
  })

  // ── W3TC11：installUpdate 拆分函数 ─────────────────────────────
  // installUpdate = createPlatformUpdater.prepareUpdate + handleScriptRef。
  // 与 performUpdate 的替换阶段共享 updating 锁。
  it('W3TC11: installUpdate detached-script → 返回 {triggerRestart:true} + prepareUpdate 被调', async () => {
    setPlatform('darwin')
    const detachedRef: UpdateScriptRef = { kind: 'detached-script', scriptPath: '/tmp/updater.sh' }
    // 显式参数签名：prepareUpdate(filePath, release)，让 mock.calls 元组有元素可解构
    const prepareUpdate = vi.fn((_filePath: string, _release: LatestReleaseInfo): UpdateScriptRef => detachedRef)
    platformMocks.createPlatformUpdater.mockReturnValue({ prepareUpdate })

    const { installUpdate } = await loadModule()
    const onProgress = vi.fn()
    const result = await installUpdate(MAC_RELEASE, '/tmp/x.zip', onProgress)

    expect(result).toEqual({ triggerRestart: true })
    // createPlatformUpdater 被调
    expect(platformMocks.createPlatformUpdater).toHaveBeenCalledTimes(1)
    // prepareUpdate 收到 installUpdate 的 filePath + release
    expect(prepareUpdate).toHaveBeenCalledTimes(1)
    expect(prepareUpdate).toHaveBeenCalledWith('/tmp/x.zip', MAC_RELEASE)
    // onProgress 推 replacing 阶段（0 起、100 完）
    expect(onProgress).toHaveBeenCalledWith('replacing', 0)
    expect(onProgress).toHaveBeenCalledWith('replacing', 100)
    // T2：replacing 标记由 installUpdate 写入（self-healer 检测中断的关键信号）
    expect(existsSync(path.join(TMP_DATA_DIR, 'update', 'update-result.json'))).toBe(true)
  })

  it('W3TC11b: installUpdate detached-script 在 prepareUpdate 内 spawn（断言 spawn 被调）', async () => {
    setPlatform('darwin')
    // 真实 detached-script 流程：prepareUpdate 内 spawn detached bash（与 mac updater 行为一致）
    // 这里用 mock 的 prepareUpdate 显式调 spawn 模拟 mac updater 的 spawn 行为
    const detachedRef: UpdateScriptRef = { kind: 'detached-script', scriptPath: '/tmp/updater.sh' }
    platformMocks.createPlatformUpdater.mockReturnValue({
      prepareUpdate: vi.fn((_file, _release) => {
        // 模拟 mac updater.prepareUpdate 内 spawn detached bash 写替换脚本 + 触发执行
        childProcessMocks.spawn('/tmp/updater.sh', ['arg1'], { detached: true, stdio: 'ignore' })
        return detachedRef
      }),
    })

    const { installUpdate } = await loadModule()
    const result = await installUpdate(MAC_RELEASE, '/tmp/x.zip')

    expect(result).toEqual({ triggerRestart: true })
    // prepareUpdate 内 spawn 了 detached bash（orchestrator 透传给 handleScriptRef 不再 spawn）
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(1)
    const [exe, args, opts] = childProcessMocks.spawn.mock.calls[0]
    expect(exe).toBe('/tmp/updater.sh')
    expect(args).toEqual(['arg1'])
    expect(opts).toMatchObject({ detached: true, stdio: 'ignore' })
  })
})

