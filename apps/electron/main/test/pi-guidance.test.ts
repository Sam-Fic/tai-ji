import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PI_VERSION, piBinaryName } from '@taiji/shared'
import { getPiRuntimeCacheDir } from '@taiji/shared/paths'
import { markPiSetupPending, predownloadPi, readPiGuidance, clearPiSetupPending, hydratePiFromInstaller, ensurePiInstalled, createPiStartupGate, onPiGuidance, type PiGuidanceListener } from '../update/pi-guidance.js'

// 单飞与下载态用例需要可控的下载桩：真实 ensurePiRuntime 会访问 registry，单测不联网。
// 桩默认抛错——任何用例意外走到真实下载路径都会立刻显形。
const piCacheMocks = vi.hoisted(() => ({
  ensurePiRuntime: vi.fn<typeof import('../update/pi-runtime-cache.js').ensurePiRuntime>(),
}))
vi.mock('../update/pi-runtime-cache.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../update/pi-runtime-cache.js')>(),
  ensurePiRuntime: piCacheMocks.ensurePiRuntime,
}))

const cleanup = (dir: string): void => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })

beforeEach(() => {
  piCacheMocks.ensurePiRuntime.mockReset()
  piCacheMocks.ensurePiRuntime.mockRejectedValue(new Error('unexpected real download in unit test'))
})

const installed = (dir: string, version: string) => ({ path: dir, executable: '', version, downloaded: true })

describe('pi 首启引导', () => {
  it('预下载失败只落标记；用户重试复用同一入口', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    try {
      const failed = await predownloadPi(dir, '1.0.0', async () => { throw new Error('offline') })
      expect(failed).toEqual({ ready: false, reason: 'offline' })
      expect(readPiGuidance(dir)).toMatchObject({ state: 'pending', reason: 'offline' })
      expect(JSON.parse(readFileSync(join(dir, 'runtime-cache/pi-setup-pending.json'), 'utf8')).reason).toBe('offline')
      const retried = await predownloadPi(dir, '1.0.0', async () => ({ path: dir, executable: '', version: '1.0.0', downloaded: false }))
      expect(retried.ready).toBe(true)
      expect(readPiGuidance(dir)).toBeNull()
      markPiSetupPending('again', dir)
      clearPiSetupPending(dir)
      expect(readPiGuidance(dir)).toBeNull()
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
  })
  it('ambient PI_VERSION env 不构成第二锚点：引导与装机判定一律按常量版本', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    const previous = process.env.PI_VERSION
    process.env.PI_VERSION = '9.9.9'
    try {
      // env 版本恰好已装（合法回执 + SRI 复验通过）：若引导读 env，此处会隐藏引导条
      const fakeTarget = getPiRuntimeCacheDir(dir, '9.9.9')
      mkdirSync(fakeTarget, { recursive: true })
      const tarball = join(fakeTarget, '.pi-package.tgz')
      writeFileSync(tarball, Buffer.from('fake-tarball'))
      const executable = join(fakeTarget, piBinaryName('darwin', 'arm64'))
      writeFileSync(executable, Buffer.from('fake-bin'), { mode: 0o755 })
      writeFileSync(join(fakeTarget, '.pi-install.json'), JSON.stringify({
        version: '9.9.9',
        integrity: `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`,
        files: { [piBinaryName('darwin', 'arm64')]: createHash('sha256').update(readFileSync(executable)).digest('hex') },
      }))
      markPiSetupPending('offline', dir)
      expect(readPiGuidance(dir)?.reason).toBe('offline')
      expect(JSON.parse(readFileSync(join(dir, 'runtime-cache/pi-setup-pending.json'), 'utf8')).version).toBe(PI_VERSION)
      const installer = join(dir, 'resources', 'pi-installer')
      mkdirSync(installer, { recursive: true })
      writeFileSync(join(installer, 'status.json'), JSON.stringify({ state: 'ready', version: PI_VERSION }))
      const hydrated = hydratePiFromInstaller(dir, join(dir, 'resources'))
      if (hydrated.ready) throw new Error('hydrate-should-fail-without-payload')
      // payload 缺失才是失败原因；env 版本 ≠ status.version 不得触发版本不匹配
      expect(hydrated.reason).not.toBe('pi-installer-version-mismatch')
      expect(readPiGuidance(dir)?.state).toBe('pending')
    } finally {
      if (previous === undefined) delete process.env.PI_VERSION
      else process.env.PI_VERSION = previous
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
  it('离线/失败安装器都落首启引导，ready 缺可执行文件也显式失败', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    const resources = join(dir, 'resources')
    const installer = join(resources, 'pi-installer')
    try {
      expect(hydratePiFromInstaller(join(dir, 'missing'), resources)).toEqual({ ready: false, reason: 'pi-not-bundled' })
      mkdirSync(installer, { recursive: true })
      writeFileSync(join(installer, 'status.json'), JSON.stringify({ state: 'pending', reason: 'offline' }))
      expect(hydratePiFromInstaller(join(dir, 'pending'), resources)).toEqual({ ready: false, reason: 'offline' })
      expect(readPiGuidance(join(dir, 'pending'))?.reason).toBe('offline')
      writeFileSync(join(installer, 'status.json'), JSON.stringify({ state: 'ready', version: '1.0.0' }))
      expect(hydratePiFromInstaller(join(dir, 'broken'), resources).ready).toBe(false)
      expect(readPiGuidance(join(dir, 'broken'))?.state).toBe('pending')
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
  })

  // v0.13.10 实测：首启自动下载进行中点提示条的「重试下载」会再起一个下载，两个下载并行，
  // 应用退出时在途的那个留下半截暂存目录。同一 dataDir + 版本必须只下一次。
  it('同一 dataDir + 版本的并发安装只下一次，下载期间引导态是 downloading 并带已下载量', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    try {
      let downloads = 0
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      piCacheMocks.ensurePiRuntime.mockImplementation(async (options) => {
        downloads += 1
        options?.onProgress?.(1024 * 1024, 2 * 1024 * 1024)
        await gate
        return installed(dir, '1.2.3')
      })
      const seen: Array<Parameters<PiGuidanceListener>[0]> = []
      const off = onPiGuidance((value) => { seen.push(value) })
      const launch = predownloadPi(dir, '1.2.3')
      const first = ensurePiInstalled(dir, '1.2.3')
      const second = ensurePiInstalled(dir, '1.2.3')
      expect(readPiGuidance(dir)).toMatchObject({ state: 'downloading', version: '1.2.3', downloadedBytes: 1024 * 1024 })
      expect(seen).toContainEqual({ state: 'downloading', version: '1.2.3', downloadedBytes: 1024 * 1024 })
      release()
      await Promise.all([launch, first, second])
      off()
      expect(downloads).toBe(1)
      expect(readPiGuidance(dir)).toBeNull()
    } finally { cleanup(dir) }
  })

  it('下载失败后单飞解除并落 pending；用户重试会重新下载', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    try {
      piCacheMocks.ensurePiRuntime.mockRejectedValueOnce(new Error('offline'))
      expect(await predownloadPi(dir, '1.2.3')).toEqual({ ready: false, reason: 'offline' })
      expect(readPiGuidance(dir)).toMatchObject({ state: 'pending', reason: 'offline' })
      piCacheMocks.ensurePiRuntime.mockResolvedValueOnce(installed(dir, '1.2.3'))
      expect(await predownloadPi(dir, '1.2.3')).toEqual({ ready: true })
      expect(piCacheMocks.ensurePiRuntime).toHaveBeenCalledTimes(2)
    } finally { cleanup(dir) }
  })
})

describe('首启 pi 就绪等待（拉起 runtime 之前）', () => {
  it('pi 已装：不下载，直接放行', async () => {
    const download = vi.fn(async () => undefined)
    const settle = createPiStartupGate({ isReady: () => true, download })
    await expect(settle()).resolves.toBeUndefined()
    expect(download).not.toHaveBeenCalled()
  })

  it('pi 未装：下载完成前不放行；期间的重复调用等同一个 promise，只下载一次', async () => {
    let finish: (() => void) | undefined
    const download = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const settle = createPiStartupGate({ isReady: () => false, download })
    const gate = settle()
    let released = false
    void gate.then(() => { released = true })
    expect(settle()).toBe(gate)
    await Promise.resolve()
    expect(released).toBe(false)
    finish?.()
    await gate
    expect(released).toBe(true)
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('下载失败照样放行，且不自动重试', async () => {
    const download = vi.fn(async () => { throw new Error('offline') })
    const settle = createPiStartupGate({ isReady: () => false, download })
    await expect(settle()).resolves.toBeUndefined()
    await expect(settle()).resolves.toBeUndefined()
    expect(download).toHaveBeenCalledTimes(1)
  })
})
