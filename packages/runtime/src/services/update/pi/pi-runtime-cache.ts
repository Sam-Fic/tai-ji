/** pi runtime-cache 幂等安装：SRI → tmp → 解压校验 → rename；失败不切源、不重试。 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { readRegularFileText } from './read-regular-file.js'
import { dirname, join, relative } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fetch, ProxyAgent } from 'undici'
import * as tar from 'tar'
import { PI_VERSION, piBinaryName, piPackageName, extractPiDist, type PiArch, type PiPlatform } from '@taiji/shared'
import { getPiRuntimeCacheDir } from '@taiji/shared/paths'
import { resolveProxyUrl, readProxyConfig } from '../download/proxy-config.js'
import { resolveRegistryOrder } from '../net/registry-sources.js'
import { logger } from '../../../infra/logger.js'

export type RegistrySource = 'npmjs' | 'npmmirror'
const DEFAULT_REGISTRY_BASES: Record<RegistrySource, string> = {
  npmjs: 'https://registry.npmjs.org',
  npmmirror: 'https://registry.npmmirror.com',
}

export type RegistryVersion = {
  integrity: string
  tarball: string
}
/** pi 下载进度回调形态单点（update 层 pi-guidance / pi-prefetch 共用此定义）；total 来自响应的 content-length，镜像未给时为 undefined */
export type PiProgress = (downloaded: number, total?: number) => void
export type PiCacheOptions = {
  dataDir?: string
  version?: string
  platform?: PiPlatform
  arch?: PiArch
  registryBases?: Partial<Record<RegistrySource, string>>
  order?: readonly RegistrySource[]
  proxyUrl?: string
  fetchImpl?: typeof fetch
  /** 下载进度回调（形态单点见 PiProgress） */
  onProgress?: PiProgress
}
export type InstalledPi = {
  path: string
  executable: string
  version: string
  downloaded: boolean
}
// 回执文件条目两代形态：v2 对象含 size 抽查基线；legacy 纯 sha256 字符串（旧版安装写入，
// 无基线可查，常态校验按回执信任，待下次安装自然升级 v2）。
type InstallReceiptFile = { sha256: string; size: number }
type InstallReceipt = {
  version: string
  integrity: string
  files: Record<string, string | InstallReceiptFile>
  package?: { size: number }
}
const RECEIPT = '.pi-install.json'
const PACKAGE = '.pi-package.tgz'
const BYTES_PER_KIB = 1024
const MAX_METADATA_KIB = 8
const NETWORK_TIMEOUT_MS = 30_000
const DOWNLOAD_TIMEOUT_MS = 300_000
const EXECUTABLE_MODE = 0o755
const RETAINED_PI_VERSIONS = 2
const PI_DIR_PREFIX_LENGTH = 3

function digest(data: string | Buffer, algorithm = 'sha512'): string {
  return createHash(algorithm).update(data).digest('base64')
}
function sri(crypto: string): boolean {
  return /^sha512-[A-Za-z0-9+/]{86}==$/.test(crypto)
}
function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}
function receiptPath(path: string): string { return join(path, RECEIPT) }
function executableName(options: PiCacheOptions): string {
  return piBinaryName(options.platform ?? 'darwin', options.arch ?? 'arm64')
}
function readReceipt(path: string): InstallReceipt | undefined {
  // 回执是「是否已安装」的唯一依据：FIFO 置换时同步读会挂死启动链（P6），
  // 非常规文件当「无回执」处理——后续走下载/校验路径，不猜已安装。
  const text = readRegularFileText(receiptPath(path), { label: 'pi-install-receipt' })
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    if (value === null || typeof value !== 'object') return undefined
    const receipt = value as InstallReceipt
    if (typeof receipt.integrity !== 'string' || typeof receipt.files !== 'object') return undefined
    return receipt
  } catch { return undefined }
}
function listFiles(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === PACKAGE || entry.name === RECEIPT) return []
    const path = join(dir, entry.name)
    return entry.isDirectory() ? listFiles(root, path) : [path]
  })
}

/**
 * 常态复验：回执结构 + registry SRI 一致 + 树成员对账 + 逐文件 size 抽查，纯 readdir/stat，
 * 不读任何文件内容。内容级全量 sha256 只保留在下载完成（installPiRuntime 落盘前）与水合
 * 完成（verifyPiCacheContent）各一次——回执本身就是那次 SRI 级复验的凭据，常态读取不逐
 * 字节重验：本函数挂在每次 PI_GET_GUIDANCE / pi-only 分流 / install 前置判定上，整树重读
 * （pi 二进制 + tarball ~100MB）会同步阻塞主进程事件循环（dmg-r1-15）。
 * 抽查维度不用 mtime：before-pack 暂存与首启水合两段 cpSync 均不保 mtime（node 24 实测
 * mtimeMs 漂移），mtime 基线会把每个水合安装判成损坏 → 每次启动重水合；size 经拷贝链不变。
 */
export function isPiCacheValid(path: string, integrity: string): boolean {
  const receipt = readReceipt(path)
  if (!receipt || receipt.integrity !== integrity || !sri(integrity)) return false
  try {
    const files = listFiles(path)
    if (files.length !== Object.keys(receipt.files).length) return false
    const tarball = join(path, PACKAGE)
    if (receipt.package) {
      if (statSync(tarball).size !== receipt.package.size) return false
    } else if (!existsSync(tarball)) {
      // legacy 回执无 package size 基线：至少保住「tarball 在位」的旧语义（缺失即无效）。
      return false
    }
    return files.every((file) => {
      const entry = receipt.files[relative(path, file)]
      // legacy 字符串条目无 size 基线：按回执信任；其余形态（含损坏写入的非对象条目）
      // 走 size 对账，基线缺失即无效。
      return entry !== undefined && (typeof entry === 'string' || statSync(file).size === entry.size)
    })
  } catch { return false }
}

/**
 * 内容级全量复验（tarball sha512 + 逐文件 sha256 对回执自洽）；纯本地不发网络请求。
 * 只在下载/水合完成时调用一次，不进常态校验路径（见 isPiCacheValid 注释）。
 */
export function verifyPiCacheContent(path: string): boolean {
  const receipt = readReceipt(path)
  if (!receipt || !sri(receipt.integrity)) return false
  try {
    const tarball = join(path, PACKAGE)
    if (`sha512-${digest(readFileSync(tarball))}` !== receipt.integrity) return false
    const files = listFiles(path)
    if (files.length !== Object.keys(receipt.files).length) return false
    return files.every((file) => {
      const entry = receipt.files[relative(path, file)]
      const expected = typeof entry === 'string' ? entry : entry?.sha256
      return expected !== undefined && sha256File(file) === expected
    })
  } catch { return false }
}

export async function fetchPiRegistryMetadata(
  registry: RegistrySource,
  pkg: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
  proxyUrl: string | undefined = resolveProxyUrl(readProxyConfig()),
  base = DEFAULT_REGISTRY_BASES[registry],
): Promise<RegistryVersion> {
  const response = await fetchImpl(`${base}/${pkg}/${version}`, {
    dispatcher: proxyUrl ? new ProxyAgent(proxyUrl) : undefined,
    signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`registry-metadata-failed:${response.status}`)
  const body: unknown = JSON.parse(Buffer.concat(await readBodyWithLimit(response)).toString('utf8'))
  return parseRegistryVersion(body, version)
}

// 响应体限长读取（MAX_METADATA_KIB 上限防御膨胀响应），分块聚合。结构化 reader 类型
// 同时兼容 global/undici 两套 Response。
async function readBodyWithLimit(response: { body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } } | null }): Promise<Buffer[]> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('registry-metadata-empty')
  const chunks: Buffer[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done || value === undefined) break
    size += value.byteLength
    if (size > MAX_METADATA_KIB * BYTES_PER_KIB * BYTES_PER_KIB) throw new Error('registry-metadata-too-large')
    chunks.push(Buffer.from(value))
  }
  return chunks
}

// registry 元数据形状链：body 非 object → registry-metadata-invalid；版本文档（顶层 dist，
// npmjs 版本端点实测形状）与 packument（versions[version].dist，镜像滞留形态）双形态经
// shared extractPiDist 收敛，无锚 → registry-version-missing；格式校验沿用 validateRegistryDist。
function parseRegistryVersion(body: unknown, version: string): RegistryVersion {
  if (body === null || typeof body !== 'object') throw new Error('registry-metadata-invalid')
  const dist = extractPiDist(body, version)
  if (!dist) throw new Error('registry-version-missing')
  return validateRegistryDist(dist)
}

function validateRegistryDist(dist: { integrity?: unknown; tarball?: unknown }): RegistryVersion {
  const { integrity, tarball } = dist
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-') || !sri(integrity)) throw new Error('registry-integrity-invalid')
  if (typeof tarball !== 'string' || !/^https?:\/\//.test(tarball)) throw new Error('registry-tarball-invalid')
  return { integrity, tarball }
}

async function downloadToFile(url: string, destination: string, fetchImpl: typeof fetch, proxyUrl: string | undefined, onProgress?: PiProgress): Promise<void> {
  const response = await fetchImpl(url, { dispatcher: proxyUrl ? new ProxyAgent(proxyUrl) : undefined, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!response.ok || !response.body) throw new Error(`pi-download-failed:${response.status}`)
  const output = await import('node:fs').then(({ createWriteStream }) => createWriteStream(destination))
  const length = response.headers.get('content-length')
  const total = length !== null && /^\d+$/.test(length) ? Number(length) : undefined
  let downloaded = 0
  const counter = new Transform({ transform(chunk: Buffer, _encoding, callback) { downloaded += chunk.length; onProgress?.(downloaded, total); callback(null, chunk) } })
  await pipeline(Readable.fromWeb(response.body), counter, output)
}

export function hasInstalledPi(dataDir: string | undefined, version: string): boolean {
  const target = getPiRuntimeCacheDir(dataDir, version)
  const receipt = readReceipt(target)
  return receipt?.version === version && isPiCacheValid(target, receipt.integrity)
}

/**
 * 只换 pi 分流的比对基准：runtime-cache 本地实装版本（P17「比对 runtime-cache 本地已装版本」）。
 * 只在应用版本不变的 release 上使用（应用版本有变化一律走应用升级支，见
 * pi-upgrade-disposition）。目标版本已装（回执 + 复验通过）→ 判相等，不再重杀 pi；
 * 目标未装时回退常量（本 app 锚定的 pi 版本）。
 */
export function resolveInstalledPiVersion(dataDir: string | undefined, targetPiVersion: string | undefined): string {
  if (targetPiVersion !== undefined && hasInstalledPi(dataDir, targetPiVersion)) return targetPiVersion
  return PI_VERSION
}

const STAGING_PREFIXES = ['.pi-download-', '.pi-installer-'] as const

/**
 * 清掉上个进程中断留下的下载 / 水合暂存目录。只在启动链调用：那时没有进行中的安装，
 * 暂存目录只可能是残留（正常路径由各安装函数的 finally 清理，进程被杀时来不及）。
 */
export function removeStalePiStaging(dataDir: string | undefined): void {
  const root = getPiRuntimeCacheDir(dataDir)
  if (!existsSync(root)) return
  for (const entry of readdirSync(root)) {
    if (STAGING_PREFIXES.some((prefix) => entry.startsWith(prefix))) rmSync(join(root, entry), { recursive: true, force: true })
  }
}

export function prunePiRuntimeCache(dataDir: string | undefined): void {
  const root = getPiRuntimeCacheDir(dataDir)
  if (!existsSync(root)) return
  const versions = readdirSync(root)
    .filter((name) => /^pi-\d+\.\d+\.\d+$/.test(name))
    .map((name) => name.slice(PI_DIR_PREFIX_LENGTH))
    .sort((a, b) => {
      const left = a.split('.').map(Number)
      const right = b.split('.').map(Number)
      return right[0] - left[0] || right[1] - left[1] || right[2] - left[2]
    })
  for (const version of versions.slice(RETAINED_PI_VERSIONS)) rmSync(getPiRuntimeCacheDir(dataDir, version), { recursive: true, force: true })
}

export function resolvePiHostTarget(): { platform: PiPlatform; arch: PiArch } {
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin'
  const arch = process.arch === 'x64' ? 'x64' : 'arm64'
  if (!['arm64', 'x64'].includes(arch)) throw new Error('pi-arch-unsupported')
  return { platform, arch }
}

export async function ensurePiRuntime(options: PiCacheOptions = {}): Promise<InstalledPi> {
  const { version, platform, arch, pkg, target } = resolvePiTarget(options)
  // 解析后的 platform/arch 必须回填进下游 options：executableName 的缺省值是 darwin/arm64
  //（历史缺省），宿主非 mac 时若不回填，installPiRuntime 会在 tarball 里找 bin/pi-darwin-*
  // 而元数据已按宿主平台取包 → pi-package-binary-missing（linux/win 宿主首装链全断；
  // 0.13.9 CI 探针实测暴露）。
  const resolved = { ...options, platform, arch }
  if (hasInstalledPi(options.dataDir, version)) {
    return { path: target, executable: join(target, executableName(resolved)), version, downloaded: false }
  }
  const order = options.order ?? (await resolveRegistryOrder(platform, arch))
  const [source] = order
  if (!source) throw new Error('pi-registry-order-empty')
  const proxyUrl = options.proxyUrl ?? resolveProxyUrl(readProxyConfig())
  const fetchImpl = options.fetchImpl ?? fetch
  try {
    const metadata = await fetchPiRegistryMetadata(source, pkg, version, fetchImpl, proxyUrl, { ...DEFAULT_REGISTRY_BASES, ...options.registryBases }[source])
    if (existsSync(target) && isPiCacheValid(target, metadata.integrity)) {
      return { path: target, executable: join(target, executableName(resolved)), version, downloaded: false }
    }
    return await installPiRuntime({ options: resolved, version, target, metadata, fetchImpl, proxyUrl })
  } catch (error) {
    // 首启失败此前只写 pending 标记不落日志，prod 日志查不到失败记录（v0.13.9 排障实测）；
    // 只补观测不改控制流（logger 未初始化时为空操作，不重试不切源）。
    logger.error('[pi-install] failed', { version, pkg, source, reason: error instanceof Error ? error.message : String(error) })
    throw error
  }
}

/** 版本 / 平台 / 包名 / 缓存目标解析（含版本与 arch 值域 fail-fast）。 */
function resolvePiTarget(options: PiCacheOptions): { version: string; platform: PiPlatform; arch: PiArch; pkg: string; target: string } {
  const version = options.version ?? PI_VERSION
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('pi-version-invalid')
  const host = resolvePiHostTarget()
  const platform = options.platform ?? host.platform
  const arch = options.arch ?? host.arch
  if (!['arm64', 'x64'].includes(arch)) throw new Error('pi-arch-unsupported')
  return { version, platform, arch, pkg: piPackageName(platform, arch), target: getPiRuntimeCacheDir(options.dataDir, version) }
}

/** SRI → tmp staging → 解压校验 → 原子 rename；finally 清 staging，成功后 prune 旧版本。 */
async function installPiRuntime({ options, version, target, metadata, fetchImpl, proxyUrl }: {
  options: PiCacheOptions
  version: string
  target: string
  metadata: RegistryVersion
  fetchImpl: typeof fetch
  proxyUrl: string | undefined
}): Promise<InstalledPi> {
  mkdirSync(dirname(target), { recursive: true })
  const staging = mkdtempSync(join(dirname(target), '.pi-download-'))
  try {
    const tarball = join(staging, 'package.tgz')
    await downloadToFile(metadata.tarball, tarball, fetchImpl, proxyUrl, options.onProgress)
    if (`sha512-${digest(readFileSync(tarball))}` !== metadata.integrity) throw new Error('pi-integrity-mismatch')
    const extracted = join(staging, 'content')
    mkdirSync(extracted)
    await tar.x({ file: tarball, cwd: extracted, strip: 1, strict: true })
    const packagedBinary = join(extracted, 'bin', executableName(options))
    if (!existsSync(packagedBinary) || !statSync(packagedBinary).isFile()) throw new Error('pi-package-binary-missing')
    const binary = join(extracted, executableName(options))
    renameSync(packagedBinary, binary)
    rmSync(join(extracted, 'bin'), { recursive: true, force: true })
    for (const required of ['theme', 'export-html']) {
      if (!existsSync(join(extracted, required))) throw new Error(`pi-package-resource-missing:${required}`)
    }
    // 下载完成时的一次性 SRI 级复验就在这里：逐文件 sha256（内容身份）+ size（常态抽查
    // 基线）一次测得，tarball size 随 package 基线落回执；此后常态校验只对账不再重读。
    const files = Object.fromEntries(listFiles(extracted).map((file) => [relative(extracted, file), { sha256: sha256File(file), size: statSync(file).size }]))
    const receipt: InstallReceipt = { version, integrity: metadata.integrity, files, package: { size: statSync(tarball).size } }
    writeFileSync(receiptPath(extracted), JSON.stringify(receipt), { mode: 0o600 })
    renameSync(tarball, join(extracted, PACKAGE))
    chmodSync(binary, EXECUTABLE_MODE)
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
    try {
      renameSync(extracted, target)
    } catch {
      // 跨进程并发装同版本（WS 预取 ∥ main 安装面）落定窗口：对端已先落定同版本缓存且
      // SRI 校验有效 → 本侧按幂等成功收终（产物等价），不把并发装报成失败
      if (!isPiCacheValid(target, metadata.integrity)) throw new Error('pi-cache-install-race')
    }
    prunePiRuntimeCache(options.dataDir)
    return { path: target, executable: join(target, executableName(options)), version, downloaded: true }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
