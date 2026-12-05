/**
 * resolveInstalledPiVersion 单测（dmg-r1-3 回归）。
 *
 * 被测缺口：pi-only 分流基准原用编译期 PI_VERSION 常量——pi-only 成功后目标版本已装
 * runtime-cache，常量仍判「未装」→ 同一 release 重复点击重杀全部 pi，pi-bump release
 * 的 installUpdate 分支永不可达。分流基准必须锚 runtime-cache 实装版本。
 *
 * 夹具：按安装回执契约（.pi-install.json + .pi-package.tgz，SRI sha512 自洽、files 空）
 * 手搓合法已装版本目录，全部落在 mkdtemp tmp（fs-guard 白名单）。
 *
 * 运行：cd apps/electron/main && npx vitest run update/__tests__/pi-runtime-cache.test.ts
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PI_VERSION } from '@taiji/shared'
import { resolveInstalledPiVersion } from '../pi-runtime-cache.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

/** 按安装回执契约手搓一个通过全量复验的已装版本目录（hasInstalledPi 真值路径）。 */
function installValidPi(dataDir: string, version: string): void {
  const target = join(dataDir, 'runtime-cache', `pi-${version}`)
  mkdirSync(target, { recursive: true })
  const tarball = Buffer.from('fake package tarball bytes')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  writeFileSync(join(target, '.pi-package.tgz'), tarball)
  writeFileSync(join(target, '.pi-install.json'), JSON.stringify({ version, integrity, files: {} }), { mode: 0o600 })
}

describe('resolveInstalledPiVersion（pi-only 分流基准 = runtime-cache 实装版本）', () => {
  it('目标版本已装且复验通过 → 判相等落 app-upgrade（不再重杀 pi）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-resolve-'))
    dirs.push(dir)
    installValidPi(dir, '2.0.0')
    expect(resolveInstalledPiVersion(dir, '2.0.0')).toBe('2.0.0')
  })

  it('目标版本未装 → 回退编译期基线常量（正常 pi-only 分流输入）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-resolve-'))
    dirs.push(dir)
    installValidPi(dir, '2.0.0')
    expect(resolveInstalledPiVersion(dir, '3.0.0')).toBe(PI_VERSION)
  })

  it('目标 manifest 无 piVersion → 回退基线常量', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-resolve-'))
    dirs.push(dir)
    expect(resolveInstalledPiVersion(dir, undefined)).toBe(PI_VERSION)
  })

  it('已装目录缺回执 / 损坏 → 不算已装（复验 fail-visible，不产假相等）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-resolve-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'runtime-cache', 'pi-2.0.0'), { recursive: true })
    expect(resolveInstalledPiVersion(dir, '2.0.0')).toBe(PI_VERSION)
  })
})
