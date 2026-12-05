import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PI_VERSION, piBinaryName } from '@taiji/shared'
import { getPiRuntimeCacheDir } from '@taiji/shared/paths'
import { markPiSetupPending, predownloadPi, readPiGuidance, clearPiSetupPending, hydratePiFromInstaller } from '../update/pi-guidance.js'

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
})
