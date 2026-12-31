/** @real-impl src/services/update/pi/pi-runtime-cache.ts, src/services/update/pi/pi-prefetch.ts, src/services/update/pi/read-regular-file.ts */
/**
 * pi runtime-cache 集成池单测（tmp 目录自建自清理，不写真实数据目录）。
 *
 * 覆盖（对齐 apps/electron/main/update/__tests__/pi-runtime-cache.test.ts 姊妹版语义，
 * 按 packages/runtime 侧实现断言）：
 * - resolveInstalledPiVersion：pi-only 分流基准锚 runtime-cache 实装版本
 * - fetchPiRegistryMetadata：registry 版本端点双形状解析（版本文档 / packument）+ 失败形态
 * - removeStalePiStaging / prunePiRuntimeCache：启动清残留 + 版本封顶保留 2
 * - isPiCacheValid / verifyPiCacheContent：回执结构 + SRI + size/sha256 对账各失效分支
 * - ensurePiRuntime：已装短路 / 完整安装链（真 tarball + mock fetch）/ 失败形态 / staging 清理
 * - read-regular-file：常规文件 / missing / FIFO / 目录 / symlink（非常规文件当依据缺失）
 * - pi-prefetch：进度合成纯逻辑 + PiPrefetchError + ensureReleasePi/ensurePiVersion 已装零网络路径
 *
 * 运行：TAIJI_TEST_INTEGRATION=1 TAIJI_SKIP_REAL_PI=1（真测门控，默认档不收集）
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tar from 'tar'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PI_VERSION, piBinaryName, piPackageName, type PiArch } from '@taiji/shared'
import {
  ensurePiRuntime,
  fetchPiRegistryMetadata,
  hasInstalledPi,
  isPiCacheValid,
  prunePiRuntimeCache,
  removeStalePiStaging,
  resolveInstalledPiVersion,
  resolvePiHostTarget,
  verifyPiCacheContent,
  type PiCacheOptions,
} from '../pi-runtime-cache.js'
import { createUpgradeProgress, ensurePiVersion, ensureReleasePi, piPercent, PiPrefetchError, reportPiPercent } from '../pi-prefetch.js'
import { probeRegularFile, readRegularFileText } from '../read-regular-file.js'

// 平台包名 / 可执行名与实现 resolvePiHostTarget 同源派生（宿主 platform/arch，
// 不硬编码 darwin/arm64——linux CI 上 ensurePiRuntime 按宿主拼 linux 包名）。
const HOST_TARGET = resolvePiHostTarget()
const PKG = piPackageName(HOST_TARGET.platform, HOST_TARGET.arch)
const BINARY = piBinaryName(HOST_TARGET.platform, HOST_TARGET.arch)
const REGISTRY_BASE = 'https://registry.npmjs.org'

const tmpRoots: string[] = []
afterEach(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 本用例文件的 tmp 分配器：统一登记、统一清理（fs-guard 白名单 = tmpdir）。 */
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

/** 按安装回执契约手搓一个通过常态复验的已装版本目录（hasInstalledPi 真值路径）。 */
function installValidPi(dataDir: string, version: string): string {
  const target = join(dataDir, 'runtime-cache', `pi-${version}`)
  mkdirSync(target, { recursive: true })
  const tarball = Buffer.from('fake package tarball bytes')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  writeFileSync(join(target, '.pi-package.tgz'), tarball)
  writeFileSync(join(target, '.pi-install.json'), JSON.stringify({ version, integrity, files: {} }), { mode: 0o600 })
  return target
}

/** 写一个 v2 回执（含逐文件 sha256/size 基线 + tarball size 基线），files 与磁盘实际内容一致。 */
function installReceiptedPi(dataDir: string, version: string, fileName = 'pi.txt', content = 'hello pi'): string {
  const target = join(dataDir, 'runtime-cache', `pi-${version}`)
  mkdirSync(target, { recursive: true })
  const tarball = Buffer.from('package bytes for integrity anchor')
  const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
  writeFileSync(join(target, '.pi-package.tgz'), tarball)
  writeFileSync(join(target, fileName), content)
  const fileBuf = Buffer.from(content)
  const receipt = {
    version,
    integrity,
    files: {
      [fileName]: { sha256: createHash('sha256').update(fileBuf).digest('hex'), size: fileBuf.length },
    },
    package: { size: tarball.length },
  }
  writeFileSync(join(target, '.pi-install.json'), JSON.stringify(receipt), { mode: 0o600 })
  return target
}

// typeof fetch 在本包内存在 undici import 与 DOM global 两套声明解析（pi-runtime-cache
// import { fetch } from 'undici'），两消费方（fetchPiRegistryMetadata / PiCacheOptions.fetchImpl）
// 的签名各取一套——mock fetch 内核不做 cast，使用点按消费方引擎类型显式转换。
type MetadataFetch = NonNullable<Parameters<typeof fetchPiRegistryMetadata>[3]>
type InstallFetch = NonNullable<PiCacheOptions['fetchImpl']>
type Route = { match: (url: string) => boolean; respond: () => Response | Promise<Response> }

/** 按 URL 分流的 mock fetch 内核（真 Response 对象，零网络）；调用序记录进 calls。 */
function makeFetchKernel(routes: Route[], calls?: string[]): (input: unknown) => Promise<Response> {
  return async (input: unknown) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input)
    calls?.push(url)
    for (const route of routes) {
      if (route.match(url)) return await route.respond()
    }
    throw new Error(`unrouted fetch: ${url}`)
  }
}

const asInstallFetch = (kernel: ReturnType<typeof makeFetchKernel>): InstallFetch => kernel as unknown as InstallFetch

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

function binaryResponse(body: Buffer, status = 200): Response {
  return new Response(new Uint8Array(body), {
    status,
    headers: { 'content-length': String(body.length) },
  })
}

/** 构造一个满足 installPiRuntime 校验链的真 tarball（bin/<binary> + theme + export-html）。 */
async function makePiPackageTarball(workDir: string, opts?: { omitBinary?: boolean; omitTheme?: boolean }): Promise<Buffer> {
  const pkg = join(workDir, 'pkg')
  mkdirSync(join(pkg, 'bin'), { recursive: true })
  if (!opts?.omitTheme) {
    mkdirSync(join(pkg, 'theme'), { recursive: true })
    writeFileSync(join(pkg, 'theme', 'default.json'), '{}')
  }
  mkdirSync(join(pkg, 'export-html'), { recursive: true })
  writeFileSync(join(pkg, 'export-html', 'index.html'), '<html></html>')
  if (!opts?.omitBinary) writeFileSync(join(pkg, 'bin', BINARY), '#!/bin/sh\necho fake pi\n')
  const file = join(workDir, 'package.tgz')
  await tar.c({ cwd: workDir, file, gzip: true, portable: true }, ['pkg'])
  return readFileSync(file)
}

function metadataUrl(version: string, base = REGISTRY_BASE): string {
  return `${base}/${PKG}/${version}`
}

describe('resolveInstalledPiVersion（pi-only 分流基准 = runtime-cache 实装版本）', () => {
  it('目标版本已装且复验通过 → 判相等（不再重杀 pi）', () => {
    const dir = freshDir('pi-resolve-')
    installValidPi(dir, '2.0.0')
    expect(resolveInstalledPiVersion(dir, '2.0.0')).toBe('2.0.0')
  })

  it('目标版本未装 → 回退编译期基线常量', () => {
    const dir = freshDir('pi-resolve-')
    installValidPi(dir, '2.0.0')
    expect(resolveInstalledPiVersion(dir, '3.0.0')).toBe(PI_VERSION)
  })

  it('目标 manifest 无 piVersion → 回退基线常量', () => {
    const dir = freshDir('pi-resolve-')
    expect(resolveInstalledPiVersion(dir, undefined)).toBe(PI_VERSION)
  })

  it('已装目录缺回执 → 不算已装（复验 fail-visible，不产假相等）', () => {
    const dir = freshDir('pi-resolve-')
    mkdirSync(join(dir, 'runtime-cache', 'pi-2.0.0'), { recursive: true })
    expect(resolveInstalledPiVersion(dir, '2.0.0')).toBe(PI_VERSION)
  })
})

describe('fetchPiRegistryMetadata（registry 版本端点双形状解析）', () => {
  const TARGET = '2.0.0'
  const VALID_INTEGRITY = `sha512-${createHash('sha512').update('x').digest('base64')}`
  const TARBALL = `https://registry.npmjs.org/${PKG}/-/${PKG.replace('@zhushanwen/', '')}-${TARGET}.tgz`
  const dist = { integrity: VALID_INTEGRITY, tarball: TARBALL }

  /** 纯 mock fetch：固定响应体与状态码；proxyUrl 显式传 '' 走无代理路径。 */
  function respondWith(body: string | null, status = 200): MetadataFetch {
    return (async () => new Response(body, { status })) as unknown as MetadataFetch
  }
  const call = (fetchImpl: MetadataFetch, version = TARGET, base = REGISTRY_BASE) =>
    fetchPiRegistryMetadata('npmjs', PKG, version, fetchImpl, '', base)

  it('版本文档形状（顶层 dist 无 versions 键）→ 返回锚', async () => {
    const calls: string[] = []
    const fetchImpl = makeFetchKernel([{ match: () => true, respond: () => jsonResponse(200, { name: PKG, version: TARGET, dist }) }], calls) as unknown as MetadataFetch
    const anchor = await call(fetchImpl)
    expect(anchor).toEqual({ integrity: VALID_INTEGRITY, tarball: TARBALL })
    expect(calls).toEqual([metadataUrl(TARGET)])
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
    const oversized = JSON.stringify({ pad: 'x'.repeat(8 * 1024 * 1024 + 64) })
    await expect(call(respondWith(oversized))).rejects.toThrow('registry-metadata-too-large')
  })
})

describe('isPiCacheValid（常态复验：回执结构 + 树成员对账 + size 抽查）', () => {
  it('v2 回执自洽（files sha256/size 基线 + package size）→ true', () => {
    const dir = freshDir('pi-valid-')
    const target = installReceiptedPi(dir, '2.0.0')
    const receipt = JSON.parse(readFileSync(join(target, '.pi-install.json'), 'utf-8')) as { integrity: string }
    expect(isPiCacheValid(target, receipt.integrity)).toBe(true)
  })

  it('integrity 与回执不一致 → false；integrity 非合法 SRI → false', () => {
    const dir = freshDir('pi-valid-')
    const target = installReceiptedPi(dir, '2.0.0')
    expect(isPiCacheValid(target, 'sha512-AAAA')).toBe(false)
    const receipt = JSON.parse(readFileSync(join(target, '.pi-install.json'), 'utf-8')) as { integrity: string }
    expect(isPiCacheValid(target, receipt.integrity.replace(/.$/, 'B'))).toBe(false)
  })

  it('回执损坏 / 缺 integrity / 缺 files → false', () => {
    const dir = freshDir('pi-valid-')
    const target = installReceiptedPi(dir, '2.0.0')
    const receiptPath = join(target, '.pi-install.json')
    writeFileSync(receiptPath, '{broken json')
    expect(isPiCacheValid(target, 'sha512-x')).toBe(false)
    writeFileSync(receiptPath, JSON.stringify({ integrity: 'sha512-x' }))
    expect(isPiCacheValid(target, 'sha512-x')).toBe(false)
  })

  it('树成员数与回执不符（多出一个文件）→ false', () => {
    const dir = freshDir('pi-valid-')
    const target = installReceiptedPi(dir, '2.0.0')
    const receipt = JSON.parse(readFileSync(join(target, '.pi-install.json'), 'utf-8')) as { integrity: string }
    writeFileSync(join(target, 'extra.txt'), 'surprise')
    expect(isPiCacheValid(target, receipt.integrity)).toBe(false)
  })

  it('文件内容被改 → size 抽查失配 → false', () => {
    const dir = freshDir('pi-valid-')
    const target = installReceiptedPi(dir, '2.0.0')
    const receipt = JSON.parse(readFileSync(join(target, '.pi-install.json'), 'utf-8')) as { integrity: string }
    writeFileSync(join(target, 'pi.txt'), 'hello pi tampered')
    expect(isPiCacheValid(target, receipt.integrity)).toBe(false)
  })

  it('legacy 字符串条目（无 size 基线）按回执信任 → true', () => {
    const dir = freshDir('pi-valid-')
    const target = join(dir, 'runtime-cache', 'pi-2.0.0')
    mkdirSync(target, { recursive: true })
    const tarball = Buffer.from('legacy bytes')
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    writeFileSync(join(target, '.pi-package.tgz'), tarball)
    writeFileSync(join(target, 'old.txt'), 'legacy content')
    writeFileSync(join(target, '.pi-install.json'), JSON.stringify({
      version: '2.0.0',
      integrity,
      files: { 'old.txt': createHash('sha256').update('legacy content').digest('hex') },
    }), { mode: 0o600 })
    expect(isPiCacheValid(target, integrity)).toBe(true)
  })

  it('legacy 回执（无 package size 基线）tarball 缺失 → false', () => {
    const dir = freshDir('pi-valid-')
    const target = join(dir, 'runtime-cache', 'pi-2.0.0')
    mkdirSync(target, { recursive: true })
    const integrity = `sha512-${createHash('sha512').update('x').digest('base64')}`
    writeFileSync(join(target, 'old.txt'), 'legacy content')
    writeFileSync(join(target, '.pi-install.json'), JSON.stringify({
      version: '2.0.0',
      integrity,
      files: { 'old.txt': 'a'.repeat(64) },
    }), { mode: 0o600 })
    expect(isPiCacheValid(target, integrity)).toBe(false)
  })

  it('v2 条目损坏写入（非对象非字符串）→ size 对账失败 → false', () => {
    const dir = freshDir('pi-valid-')
    const target = join(dir, 'runtime-cache', 'pi-2.0.0')
    mkdirSync(target, { recursive: true })
    const integrity = `sha512-${createHash('sha512').update('x').digest('base64')}`
    writeFileSync(join(target, '.pi-package.tgz'), 'pkg')
    writeFileSync(join(target, 'a.txt'), 'content')
    writeFileSync(join(target, '.pi-install.json'), JSON.stringify({
      version: '2.0.0',
      integrity,
      files: { 'a.txt': 42 },
      package: { size: 3 },
    }), { mode: 0o600 })
    expect(isPiCacheValid(target, integrity)).toBe(false)
  })

  it('回执是 FIFO（非常规文件）→ 当无回执 → false（P6 挂死防御）', () => {
    const dir = freshDir('pi-valid-')
    const target = installReceiptedPi(dir, '2.0.0')
    rmSync(join(target, '.pi-install.json'))
    execFileSync('mkfifo', [join(target, '.pi-install.json')])
    expect(hasInstalledPi(dir, '2.0.0')).toBe(false)
  })
})

describe('verifyPiCacheContent（内容级全量复验：tarball SRI + 逐文件 sha256）', () => {
  it('回执自洽 → true', () => {
    const dir = freshDir('pi-verify-')
    const target = installReceiptedPi(dir, '2.0.0')
    expect(verifyPiCacheContent(target)).toBe(true)
  })

  it('tarball 内容被改 → integrity 失配 → false', () => {
    const dir = freshDir('pi-verify-')
    const target = installReceiptedPi(dir, '2.0.0')
    writeFileSync(join(target, '.pi-package.tgz'), 'tampered package bytes')
    expect(verifyPiCacheContent(target)).toBe(false)
  })

  it('文件内容被改 → sha256 对账失败 → false', () => {
    const dir = freshDir('pi-verify-')
    const target = installReceiptedPi(dir, '2.0.0')
    writeFileSync(join(target, 'pi.txt'), 'different content entirely')
    expect(verifyPiCacheContent(target)).toBe(false)
  })

  it('回执缺失 → false', () => {
    const dir = freshDir('pi-verify-')
    expect(verifyPiCacheContent(join(dir, 'runtime-cache', 'pi-none'))).toBe(false)
  })
})

describe('prunePiRuntimeCache（版本封顶保留 2）', () => {
  it('4 个版本目录保留最新 2，非法命名目录不动', () => {
    const dir = freshDir('pi-prune-')
    const root = join(dir, 'runtime-cache')
    for (const v of ['1.0.0', '1.2.0', '2.0.0', '3.0.0']) mkdirSync(join(root, `pi-${v}`), { recursive: true })
    mkdirSync(join(root, 'pi-setup-x'), { recursive: true })
    writeFileSync(join(root, 'stray-file.txt'), 'keep me')
    prunePiRuntimeCache(dir)
    const remaining = readdirSync(root).sort()
    expect(remaining).toEqual(['pi-2.0.0', 'pi-3.0.0', 'pi-setup-x', 'stray-file.txt'])
  })

  it('runtime-cache 不存在 → no-op；不足 3 份不删', () => {
    const dir = freshDir('pi-prune-')
    expect(() => prunePiRuntimeCache(dir)).not.toThrow()
    mkdirSync(join(dir, 'runtime-cache', 'pi-1.0.0'), { recursive: true })
    mkdirSync(join(dir, 'runtime-cache', 'pi-2.0.0'), { recursive: true })
    prunePiRuntimeCache(dir)
    expect(readdirSync(join(dir, 'runtime-cache'))).toHaveLength(2)
  })
})

describe('removeStalePiStaging（启动清残留暂存目录）', () => {
  it('删掉 .pi-download-* 与 .pi-installer-*，已装版本与其他目录保留', () => {
    const dir = freshDir('pi-staging-')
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
    const dir = freshDir('pi-staging-')
    expect(() => removeStalePiStaging(dir)).not.toThrow()
  })
})

describe('resolvePiHostTarget（宿主平台解析）', () => {
  it('返回值与宿主 platform/arch 映射一致', () => {
    const target = resolvePiHostTarget()
    const expectedPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin'
    const expectedArch = process.arch === 'x64' ? 'x64' : 'arm64'
    expect(target).toEqual({ platform: expectedPlatform, arch: expectedArch })
  })
})

describe('ensurePiRuntime（幂等安装链）', () => {
  function installRoutes(tarball: Buffer, opts?: { metaIntegrity?: string; status?: number }): { routes: Route[]; fetchCalls: string[] } {
    const fetchCalls: string[] = []
    const integrity = opts?.metaIntegrity ?? `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const routes: Route[] = [
      { match: (u) => u === metadataUrl('1.0.0'), respond: () => jsonResponse(opts?.status ?? 200, { name: PKG, version: '1.0.0', dist: { integrity, tarball: 'https://fixture.invalid/pi.tgz' } }) },
      { match: (u) => u === 'https://fixture.invalid/pi.tgz', respond: () => binaryResponse(tarball, opts?.status ?? 200) },
    ]
    return { routes, fetchCalls }
  }

  function installOptions(dataDir: string, fetchImpl: InstallFetch, extra: Record<string, unknown> = {}): PiCacheOptions {
    return { dataDir, version: '1.0.0', fetchImpl, order: ['npmjs'], proxyUrl: '', ...extra }
  }

  it('完整安装成功：downloaded=true、可执行在位、回执落盘、staging 清理、进度回调产出', async () => {
    const dir = freshDir('pi-install-')
    const tarball = await makePiPackageTarball(freshDir('pi-tarball-'))
    const { routes, fetchCalls } = installRoutes(tarball)
    const progress: Array<{ downloaded: number; total?: number }> = []
    const installed = await ensurePiRuntime(installOptions(dir, asInstallFetch(makeFetchKernel(routes, fetchCalls)), { onProgress: (downloaded: number, total?: number) => progress.push({ downloaded, total }) }))

    expect(installed.downloaded).toBe(true)
    expect(installed.version).toBe('1.0.0')
    expect(installed.executable).toBe(join(installed.path, BINARY))
    expect(existsSync(installed.executable)).toBe(true)
    expect(existsSync(join(installed.path, '.pi-install.json'))).toBe(true)
    expect(existsSync(join(installed.path, '.pi-package.tgz'))).toBe(true)
    // bin/ 目录已折叠（binary 提升到顶层），theme/export-html 资源在位
    expect(existsSync(join(installed.path, 'bin'))).toBe(false)
    expect(existsSync(join(installed.path, 'theme', 'default.json'))).toBe(true)
    expect(hasInstalledPi(dir, '1.0.0')).toBe(true)
    // 内容级复验（下载完成时的一次性 SRI 级复验凭据自洽）
    expect(verifyPiCacheContent(installed.path)).toBe(true)
    // staging 目录 finally 清理
    expect(readdirSync(join(dir, 'runtime-cache')).filter((n) => n.startsWith('.pi-download-'))).toHaveLength(0)
    // 进度回调：content-length 在场 → total 已知，终值 downloaded = tarball size
    expect(progress.length).toBeGreaterThan(0)
    expect(progress[progress.length - 1]).toEqual({ downloaded: tarball.length, total: tarball.length })
  })

  it('已装且复验通过 → downloaded=false 零网络（fetch 零调用）', async () => {
    const dir = freshDir('pi-install-')
    installValidPi(dir, '1.0.0')
    const fetchCalls: string[] = []
    const neverFetch = asInstallFetch(makeFetchKernel([], fetchCalls))
    const installed = await ensurePiRuntime(installOptions(dir, neverFetch))
    expect(installed.downloaded).toBe(false)
    expect(installed.path).toBe(join(dir, 'runtime-cache', 'pi-1.0.0'))
    expect(fetchCalls).toEqual([])
  })

  it('回执 version 字段失配但 integrity 复验通过 → 元数据后短路（不重新下载 tarball）', async () => {
    // 可达性：hasInstalledPi 要求 receipt.version === version，但 isPiCacheValid 不检查
    // version 字段——回执 version 被写错（人工篇改 / 旧版写入）时，ensurePiRuntime 开头
    // 短路不命中，元数据 fetch 后第二道 isPiCacheValid(target, metadata.integrity) 命中。
    const dir = freshDir('pi-install-')
    const target = installValidPi(dir, '1.0.0')
    const receiptPath = join(target, '.pi-install.json')
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf-8')) as { integrity: string; version: string }
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, version: '0.9.0' }), { mode: 0o600 })
    const fetchCalls: string[] = []
    const routes: Route[] = [
      { match: (u) => u === metadataUrl('1.0.0'), respond: () => jsonResponse(200, { dist: { integrity: receipt.integrity, tarball: 'https://fixture.invalid/pi.tgz' } }) },
      { match: (u) => u === 'https://fixture.invalid/pi.tgz', respond: () => { throw new Error('tarball must not be fetched when cache valid') } },
    ]
    const installed = await ensurePiRuntime(installOptions(dir, asInstallFetch(makeFetchKernel(routes, fetchCalls))))
    expect(installed.downloaded).toBe(false)
    expect(fetchCalls).toEqual([metadataUrl('1.0.0')])
  })

  it('tarball integrity 不匹配 → pi-integrity-mismatch，不落安装目录且 staging 清理', async () => {
    const dir = freshDir('pi-install-')
    const tarball = await makePiPackageTarball(freshDir('pi-tarball-'))
    const { routes } = installRoutes(tarball, { metaIntegrity: `sha512-${createHash('sha512').update('other').digest('base64')}` })
    await expect(ensurePiRuntime(installOptions(dir, asInstallFetch(makeFetchKernel(routes))))).rejects.toThrow('pi-integrity-mismatch')
    expect(existsSync(join(dir, 'runtime-cache', 'pi-1.0.0'))).toBe(false)
    expect(readdirSync(join(dir, 'runtime-cache')).filter((n) => n.startsWith('.pi-download-'))).toHaveLength(0)
  })

  it('tarball HTTP 500 → pi-download-failed:500', async () => {
    const dir = freshDir('pi-install-')
    const tarball = await makePiPackageTarball(freshDir('pi-tarball-'))
    const { routes } = installRoutes(tarball)
    const failingRoutes: Route[] = routes.map((r) => r.match('https://fixture.invalid/pi.tgz')
      ? { match: r.match, respond: () => binaryResponse(tarball, 500) }
      : r)
    await expect(ensurePiRuntime(installOptions(dir, asInstallFetch(makeFetchKernel(failingRoutes))))).rejects.toThrow('pi-download-failed:500')
  })

  it('包内缺平台二进制 → pi-package-binary-missing', async () => {
    const dir = freshDir('pi-install-')
    const tarball = await makePiPackageTarball(freshDir('pi-tarball-'), { omitBinary: true })
    const { routes } = installRoutes(tarball)
    await expect(ensurePiRuntime(installOptions(dir, asInstallFetch(makeFetchKernel(routes))))).rejects.toThrow('pi-package-binary-missing')
  })

  it('包内缺资源目录（theme）→ pi-package-resource-missing:theme', async () => {
    const dir = freshDir('pi-install-')
    const tarball = await makePiPackageTarball(freshDir('pi-tarball-'), { omitTheme: true })
    const { routes } = installRoutes(tarball)
    await expect(ensurePiRuntime(installOptions(dir, asInstallFetch(makeFetchKernel(routes))))).rejects.toThrow('pi-package-resource-missing:theme')
  })

  it('版本号非法 → pi-version-invalid；arch 不支持 → pi-arch-unsupported；源序为空 → pi-registry-order-empty', async () => {
    const dir = freshDir('pi-install-')
    const fetchNever = asInstallFetch(makeFetchKernel([]))
    await expect(ensurePiRuntime(installOptions(dir, fetchNever, { version: 'not-semver' }))).rejects.toThrow('pi-version-invalid')
    await expect(ensurePiRuntime(installOptions(dir, fetchNever, { arch: 'riscv' as PiArch }))).rejects.toThrow('pi-arch-unsupported')
    await expect(ensurePiRuntime(installOptions(dir, fetchNever, { order: [] }))).rejects.toThrow('pi-registry-order-empty')
    // 失败全程零残留
    expect(existsSync(join(dir, 'runtime-cache'))).toBe(false)
  })
})

describe('pi-prefetch（进度合成 + PiPrefetchError + 已装零网络路径）', () => {
  function piPrefetchRelease(): import('@taiji/shared').LatestReleaseInfo {
    return { version: '9.9.9', tagName: 'v9.9.9', releaseNotes: '', publishedAt: '', htmlUrl: '', assets: {} }
  }
  function compatManifestFixture(piVersion?: string): import('@taiji/shared').CompatManifest {
    return { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'fixture', fromRange: 0, entries: [], piVersion }
  }
  it('piPercent：正常换算、封顶 100、total 未知/非正 → undefined', () => {
    expect(piPercent(50, 200)).toBe(25)
    expect(piPercent(400, 200)).toBe(100)
    expect(piPercent(50, undefined)).toBeUndefined()
    expect(piPercent(50, 0)).toBeUndefined()
  })

  it('reportPiPercent：total 未知不回调；正常回调换算后的百分比', () => {
    const sent: number[] = []
    const onPi = reportPiPercent((percent) => sent.push(percent))
    onPi(100)
    expect(sent).toEqual([])
    onPi(50, 200)
    expect(sent).toEqual([25])
  })

  it('createUpgradeProgress：pi 追踪时合成值单调（app 70% + pi 100% → 91%），非追踪时 app 直通且 onPi 忽略', () => {
    const sent: number[] = []
    const tracking = createUpgradeProgress((percent) => sent.push(percent), true)
    tracking.onApp(70)
    tracking.onPi(100, 100)
    // app 70% → 合成 70*0.7+0 = 49；pi 到 100% → 合成 49+30 = 79（单调上升）
    expect(sent).toEqual([49, 79])

    const direct: number[] = []
    const plain = createUpgradeProgress((percent) => direct.push(percent), false)
    plain.onApp(55)
    plain.onPi(100, 100)
    expect(direct).toEqual([55])
  })

  it('PiPrefetchError：携带 piVersion 与原因码，name 固定', () => {
    const err = new PiPrefetchError('1.2.3', 'pi-download-failed:500')
    expect(err.name).toBe('PiPrefetchError')
    expect(err.piVersion).toBe('1.2.3')
    expect(err.message).toBe('pi-download-failed:500')
  })

  it('ensureReleasePi：清单未声明 piVersion → 零网络零 fs 直接返回', async () => {
    await expect(ensureReleasePi(piPrefetchRelease())).resolves.toBeUndefined()
  })

  it('ensurePiVersion：目标版本已装 → 零网络返回（不抛 PiPrefetchError）', async () => {
    const dir = freshDir('pi-prefetch-')
    installValidPi(dir, '1.0.0')
    await expect(ensurePiVersion('1.0.0', undefined, dir)).resolves.toBeUndefined()
  })

  it('ensureReleasePi：compat.piVersion 已装 → 零网络返回', async () => {
    const dir = freshDir('pi-prefetch-')
    installValidPi(dir, '1.0.0')
    const release = { ...piPrefetchRelease(), compat: { ...compatManifestFixture(), piVersion: '1.0.0' } }
    await expect(ensureReleasePi(release, undefined, dir)).resolves.toBeUndefined()
  })
})

describe('read-regular-file（存储读路径非常规文件前置）', () => {
  it('常规文件 → 内容；missing → undefined', () => {
    const dir = freshDir('pi-read-')
    const file = join(dir, 'regular.txt')
    writeFileSync(file, 'payload')
    expect(readRegularFileText(file, { label: 'fixture' })).toBe('payload')
    expect(readRegularFileText(join(dir, 'absent.txt'), { label: 'fixture' })).toBeUndefined()
  })

  it('FIFO → undefined + onUnexpected(kind=fifo)，读取链不挂死', () => {
    const dir = freshDir('pi-read-')
    const fifo = join(dir, 'pipe')
    execFileSync('mkfifo', [fifo])
    const details: Array<{ label: string; kind: string }> = []
    const text = readRegularFileText(fifo, { label: 'fixture-fifo', onUnexpected: (d) => details.push({ label: d.label, kind: d.kind }) })
    expect(text).toBeUndefined()
    expect(details).toEqual([{ label: 'fixture-fifo', kind: 'fifo' }])
    expect(probeRegularFile(fifo, 'fixture-probe')).toBe('unexpected')
  })

  it('目录 → undefined(kind=directory)；悬空 symlink → undefined(kind=other)；probeRegularFile 三态', () => {
    const dir = freshDir('pi-read-')
    const sub = join(dir, 'subdir')
    mkdirSync(sub)
    const details: Array<{ kind: string }> = []
    expect(readRegularFileText(sub, { label: 'fixture-dir', onUnexpected: (d) => details.push({ kind: d.kind }) })).toBeUndefined()
    expect(details).toEqual([{ kind: 'directory' }])

    const brokenLink = join(dir, 'broken-link')
    symlinkSync(join(dir, 'no-such-target'), brokenLink)
    expect(readRegularFileText(brokenLink, { label: 'fixture-link', onUnexpected: (d) => details.push({ kind: d.kind }) })).toBeUndefined()
    expect(details[1]).toEqual({ kind: 'other' })

    const file = join(dir, 'file.txt')
    writeFileSync(file, 'x')
    expect(probeRegularFile(file, 'probe')).toBe('regular')
    expect(probeRegularFile(join(dir, 'absent'), 'probe')).toBe('missing')
    expect(probeRegularFile(sub, 'probe')).toBe('unexpected')
  })

  it('onUnexpected 未传时不抛错（stderr 兜底通道）', () => {
    const dir = freshDir('pi-read-')
    const sub = join(dir, 'subdir')
    mkdirSync(sub)
    expect(() => readRegularFileText(sub, { label: 'fixture-stderr' })).not.toThrow()
    expect(readRegularFileText(sub, { label: 'fixture-stderr' })).toBeUndefined()
  })
})

describe('read-regular-file 读取失败形态', () => {
  it('常规文件但读取失败（0 权限）→ undefined（依据缺失，不抛错）', () => {
    const { chmodSync } = require('node:fs') as typeof import('node:fs')
    const dir = freshDir('pi-read-eacces-')
    const file = join(dir, 'unreadable.txt')
    writeFileSync(file, 'payload')
    chmodSync(file, 0o000)
    try {
      expect(readRegularFileText(file, { label: 'fixture-eacces' })).toBeUndefined()
    } finally {
      chmodSync(file, 0o644)
    }
  })
})
