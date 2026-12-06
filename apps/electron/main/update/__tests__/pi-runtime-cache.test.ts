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
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PI_VERSION, piPackageName } from '@taiji/shared'
import { fetchPiRegistryMetadata, removeStalePiStaging, resolveInstalledPiVersion } from '../pi-runtime-cache.js'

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

/**
 * fetchPiRegistryMetadata 单测（v0.13.9 首启装不上 pi 回归）。
 *
 * 被测缺口：运行时向 registry 请求版本端点 /pkg/<version>，npmjs 返回版本文档（顶层
 * 直接带 dist、无 versions 键），旧 parseRegistryVersion 只认整包元数据（packument）
 * 形状 → 抛 registry-version-missing 首启必败。修复后双形态经 shared extractPiDist 收敛。
 *
 * 夹具：纯 mock——注入 fetchImpl（new Response(体, { status })）与 proxyUrl: ''，
 * 零网络、零真实数据目录；属单测层（判据①/②档：异步有确定性完成信号），不进集成池。
 */
describe('fetchPiRegistryMetadata（registry 版本端点双形状解析）', () => {
  const PKG = piPackageName('darwin', 'arm64')
  const TARGET = '2.0.0'
  const VALID_INTEGRITY = `sha512-${createHash('sha512').update('x').digest('base64')}`
  const TARBALL = `https://registry.npmjs.org/${PKG}/-/pi-binary-darwin-arm64-${TARGET}.tgz`
  const dist = { integrity: VALID_INTEGRITY, tarball: TARBALL }

  /** 纯 mock fetch：固定响应体与状态码，不触网；proxyUrl 显式传 '' 走无代理路径。 */
  function respondWith(body: string | null, status = 200): typeof fetch {
    return (async () => new Response(body, { status })) as unknown as typeof fetch
  }
  const call = (fetchImpl: typeof fetch, version = TARGET) => fetchPiRegistryMetadata('npmjs', PKG, version, fetchImpl, '')

  it('版本文档形状（npmjs 版本端点，顶层 dist 无 versions 键）→ 返回锚', async () => {
    const anchor = await call(respondWith(JSON.stringify({ name: PKG, version: TARGET, dist })))
    expect(anchor).toEqual({ integrity: VALID_INTEGRITY, tarball: TARBALL })
  })

  it('整包元数据形状（镜像滞留 packument）→ 返回锚', async () => {
    const anchor = await call(respondWith(JSON.stringify({ name: PKG, versions: { [TARGET]: { dist } } })))
    expect(anchor).toEqual({ integrity: VALID_INTEGRITY, tarball: TARBALL })
  })

  it('整包元数据缺目标版本 → registry-version-missing（fail-visible，不猜相邻版本）', async () => {
    const body = JSON.stringify({ name: PKG, versions: { '1.0.0': { dist } } })
    await expect(call(respondWith(body))).rejects.toThrow('registry-version-missing')
  })

  it('body 为 null → registry-metadata-invalid', async () => {
    await expect(call(respondWith('null'))).rejects.toThrow('registry-metadata-invalid')
  })

  it('integrity 不是合法 sha512 SRI → registry-integrity-invalid', async () => {
    const body = JSON.stringify({ name: PKG, version: TARGET, dist: { integrity: 'sha512-not-valid-sri', tarball: TARBALL } })
    await expect(call(respondWith(body))).rejects.toThrow('registry-integrity-invalid')
  })

  it('tarball 非 http(s) → registry-tarball-invalid', async () => {
    const body = JSON.stringify({ name: PKG, version: TARGET, dist: { integrity: VALID_INTEGRITY, tarball: 'ftp://example.test/x.tgz' } })
    await expect(call(respondWith(body))).rejects.toThrow('registry-tarball-invalid')
  })

  it('HTTP 404 → registry-metadata-failed:404', async () => {
    await expect(call(respondWith(null, 404))).rejects.toThrow('registry-metadata-failed:404')
  })

  it('空响应体 → registry-metadata-empty', async () => {
    await expect(call(respondWith(null))).rejects.toThrow('registry-metadata-empty')
  })

  it('响应体超过 8MiB 上限 → registry-metadata-too-large（防御膨胀响应）', async () => {
    const oversized = JSON.stringify({ pad: 'x'.repeat(8 * 1024 * 1024) })
    await expect(call(respondWith(oversized))).rejects.toThrow('registry-metadata-too-large')
  })
})

/**
 * removeStalePiStaging 单测。
 *
 * 被测缺口：安装函数靠 finally 清暂存目录，进程被杀时来不及——v0.13.10 实测数据目录下
 * 留了 .pi-download-*（38MB 半截包）。启动链调用本函数清两类暂存目录，已装版本目录不动。
 */
describe('removeStalePiStaging（启动清残留暂存目录）', () => {
  it('删掉 .pi-download-* 与 .pi-installer-*，已装版本与其他目录原样保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-staging-'))
    dirs.push(dir)
    const root = join(dir, 'runtime-cache')
    mkdirSync(join(root, '.pi-download-abc123'), { recursive: true })
    writeFileSync(join(root, '.pi-download-abc123', 'package.tgz'), 'half')
    mkdirSync(join(root, '.pi-installer-xyz'), { recursive: true })
    mkdirSync(join(root, 'pi-setup-keep'), { recursive: true })
    installValidPi(dir, '2.0.0')
    removeStalePiStaging(dir)
    expect(readdirSync(root).sort()).toEqual(['pi-2.0.0', 'pi-setup-keep'])
    expect(resolveInstalledPiVersion(dir, '2.0.0')).toBe('2.0.0')
  })

  it('runtime-cache 不存在时直接返回', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-staging-'))
    dirs.push(dir)
    expect(() => removeStalePiStaging(dir)).not.toThrow()
  })
})
