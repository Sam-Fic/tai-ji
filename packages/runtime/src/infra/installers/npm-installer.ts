/**
 * NpmInstaller — 纯 Node.js npm 包安装器。
 *
 * 替代 `execFileSync('npm', ...)` 调用，解决打包后 Electron 应用中
 * npm CLI 不在 PATH 导致的 ENOENT 错误。
 *
 * 原理：npm registry API 获取元数据 + HTTP 下载 tarball + tar 解压 +
 * 递归依赖安装（flat node_modules 布局）。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { createGunzip, type Gunzip } from 'node:zlib'
import crypto from 'node:crypto'
import { atomicReplaceDirSync } from '../../utils/atomic-replace-dir.js'
import { ensureDir } from '../../utils/fs-utils.js'
import semver from 'semver'
import { extract as tarExtract } from 'tar'
import { toErrorMessage } from '../../utils/errors.js'
import { isUnderOrEqual } from '../../utils/path-utils.js'
import { warnOnce } from '../../utils/warn-once.js'

// ── 常量 ──────────────────────────────────────────────────────

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
const DEFAULT_TIMEOUT = 60_000
const MAX_REDIRECTS = 5
// HTTP status codes used in response handling
const HTTP_OK = 200
const HTTP_NOT_FOUND = 404
const HTTP_REDIRECT_LOW = 301
const HTTP_REDIRECT_HIGH = 308
const HTTP_NOT_MODIFIED = 304

// ── 类型 ──────────────────────────────────────────────────────

interface VersionManifest {
  version: string
  dist: { tarball: string; integrity?: string; shasum?: string }
  dependencies?: Record<string, string>
}

interface PackageMetadata {
  'dist-tags': Record<string, string>
  versions: Record<string, VersionManifest>
}

/**
 * HTTP GET 请求句柄最小面（node:http.ClientRequest 结构兼容）：调用方只消费 error 监听与
 * destroy（请求窗口 timer 到点 destroy 报错）。
 */
export interface NpmHttpGetRequest {
  on(event: 'error', listener: (err: Error) => void): unknown
  destroy(err?: Error): void
}

/**
 * HTTP GET 传输注入点：向 url 发 GET，响应头到达时回调 res。默认实现 = node:https/http 真实
 * 请求；测试注入可控响应流（慢速 / 停滞等形态）。请求窗口窗口与 body/stall/budget 定时器仍由
 * 调用方（npm-installer）持有，注入不改变任何定时器语义。
 */
export type NpmHttpGetTransport = (url: string, onResponse: (res: http.IncomingMessage) => void) => NpmHttpGetRequest

export interface NpmInstallOptions {
  /** 单请求窗口（ms）：connect/header 等待、body 读取、下载无进展（stall）检测共用
   * 的单阶段窗口。语义是「无进展检测」，慢速但持续的合法下载不会被它终止。 */
  timeout?: number
  /**
   * 整次安装（主包 metadata + tarball + 全部递归依赖）共享的网络预算（ms）。
   * deadline = 入口时刻 + budgetMs，所有 HTTP 阶段的窗口取 min(单请求 timeout,
   * deadline 剩余)；预算耗尽抛可重试 network 错误。
   *
   * 为什么需要：timeout/stall 都是无进展检测，慢速但持续的下载（弱网下常见的
   * 每 x 秒滴一点形态）永不触发——没有总预算时一次 install 的时长无上界，且
   * ExtensionService 的安装串行锁会被占住，后续 install/upgrade 全部排队等待。
   * 预算属于远程网络调用超时白名单（ADR-0190 例外①），非任务级墙钟判死。
   */
  budgetMs?: number
  /** 测试注入：替换实际网络 GET 传输（缺省 node:https/http 真实请求）。 */
  transport?: NpmHttpGetTransport
}

/**
 * installDependencies 失败清单条目（RT-8#4 失败聚合）。
 * 与 services/ports/installer.ts 的 DepsInstallFailure 结构同构（port 拥有抽象形状，
 * infra 实现之——同文件 NpmInstallError 与 port InstallerError 的关系同款）。
 */
export interface DepsInstallFailure {
  /** 依赖名；package.json 解析失败时为 'package.json' */
  name: string
  /** 失败原因（toErrorMessage 归一化后的消息） */
  error: string
}

export class NpmInstallError extends Error {
  readonly code: 'not_found' | 'network' | 'extract' | 'integrity'

  constructor(code: 'not_found' | 'network' | 'extract' | 'integrity', message: string) {
    super(message)
    this.name = 'NpmInstallError'
    this.code = code
  }
}

// ── SSRF 防护 ────────────────────────────────────────────────

/** 内网 / 特殊用途 IP 段，禁止 HTTP 请求访问 */
const PRIVATE_IP_RANGES = [
  /^0\./,                        // 0.0.0.0/8
  /^10\./,                       // 10.0.0.0/8
  /^127\./,                      // 127.0.0.0/8
  /^169\.254\./,                 // 169.254.0.0/16 (link-local)
  /^172\.(1[6-9]|2\d|3[01])\./, // 172.16.0.0/12
  /^192\.0\.2\./,                // 192.0.2.0/24 (TEST-NET-1)
  /^192\.168\./,                 // 192.168.0.0/16
  /^198\.51\.100\./,             // 198.51.100.0/24 (TEST-NET-2)
  /^203\.0\.113\./,              // 203.0.113.0/24 (TEST-NET-3)
  /^22[4-9]\./,                  // 224.0.0.0/4 (multicast)
  /^23[0-9]\./,                  // 239.0.0.0/8 (multicast)
  /^24[0-9]\./,                  // 240.0.0.0/4 (reserved)
  /^25[0-5]\./,                  // 255.0.0.0/8 (broadcast)
]

export function isPrivateIp(ip: string): boolean {
  return PRIVATE_IP_RANGES.some(re => re.test(ip))
}

/** 校验 URL host 不是内网地址，防止 SSRF */
export function validateUrlHost(urlStr: string): void {
  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch {
    throw new NpmInstallError('network', `Invalid URL: ${urlStr}`)
  }

  // 只允许 https（registry 和 tarball 都走 HTTPS）
  if (parsed.protocol !== 'https:') {
    throw new NpmInstallError('network', `Blocked non-HTTPS URL: ${urlStr}`)
  }

  const hostname = parsed.hostname

  // IPv6 loopback / link-local
  if (hostname.startsWith('[')) {
    const bare = hostname.replace(/^\[|\]$/g, '')
    if (bare === '::1' || bare.startsWith('fe80:') || bare.startsWith('fc00:') || bare.startsWith('fd')) {
      throw new NpmInstallError('network', `Blocked private IP in URL: ${urlStr}`)
    }
    return
  }

  // 纯域名（含字母）— 不做 IP 检查，由 DNS + HTTPS 保障
  if (/[a-zA-Z]/.test(hostname)) return

  // 纯 IP 地址
  if (isPrivateIp(hostname)) {
    throw new NpmInstallError('network', `Blocked private IP in URL: ${urlStr}`)
  }
}

// ── HTTP 工具 ─────────────────────────────────────────────────

function getRegistry(): string {
  return process.env.NPM_CONFIG_REGISTRY ?? DEFAULT_REGISTRY
}

// ── 网络预算（deadline）工具 ──────────────────────────────────────

/** 预算耗尽错误：可重试 network 语义，消息带恢复指引（错误必须可操作）。
 * 预算时长本身由调用方设置（budgetMs），此处不重复数值——deadline 传递下内层
 * 只持绝对时刻，写「after Xms」会误导（X 只能取到单请求窗口值）。 */
function budgetExhaustedError(): NpmInstallError {
  return new NpmInstallError(
    'network',
    'Install network budget exhausted (deadline passed). '
      + '👉 Check network/registry reachability, then retry the install.',
  )
}

/** 本次请求的有效窗口：min(单请求 timeout, deadline 剩余)。
 * 无 deadline（未启用预算）时退化为纯单请求窗口，行为与旧版一致。 */
function requestWindowMs(timeout: number | undefined, deadline: number | undefined): number {
  const perRequest = timeout ?? DEFAULT_TIMEOUT
  if (deadline === undefined) return perRequest
  return Math.min(perRequest, deadline - Date.now())
}

/** 默认传输（真实网络）：按 URL 协议选 node:https / node:http。 */
const defaultTransport: NpmHttpGetTransport = (url, onResponse) => {
  const client = url.startsWith('https') ? https : http
  return client.get(url, onResponse)
}

function httpGet(
  url: string,
  timeout?: number,
  deadline?: number,
  transport: NpmHttpGetTransport = defaultTransport,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const ms = requestWindowMs(timeout, deadline)
    if (ms <= 0) {
      reject(budgetExhaustedError())
      return
    }

    // req 先于 timer 创建：timer 回调引用 req。若顺序颠倒（timer 先建），transport
    // 同步抛（如 ERR_INVALID_URL）时 req 永不赋值，泄漏的 timer 到点回调访问 TDZ 中的
    // req 抛 ReferenceError → uncaughtException（进程级风险）。
    const req = transport(url, (res) => {
      clearTimeout(timer)
      resolve(res)
    })
    const timer = setTimeout(() => {
      req.destroy(new Error(`Request timeout after ${ms}ms`))
    }, ms)
    req.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

/** 跟随 HTTP 重定向（最多 MAX_REDIRECTS 次），带 SSRF 校验。每跳共享同一 deadline。 */
async function followRedirects(
  res: http.IncomingMessage,
  timeout?: number,
  deadline?: number,
  remaining = MAX_REDIRECTS,
  transport?: NpmHttpGetTransport,
): Promise<http.IncomingMessage> {
  const status = res.statusCode ?? 0
  if (status >= HTTP_REDIRECT_LOW && status <= HTTP_REDIRECT_HIGH && status !== HTTP_NOT_MODIFIED) {
    if (remaining <= 0) {
      throw new NpmInstallError('network', 'Too many redirects')
    }
    res.resume() // drain response body to avoid leak
    const location = res.headers.location
    if (!location) {
      throw new NpmInstallError('network', `Redirect ${status} with no Location header`)
    }
    // SSRF: 校验重定向目标
    validateUrlHost(location)
    const next = await httpGet(location, timeout, deadline, transport)
    return followRedirects(next, timeout, deadline, remaining - 1, transport)
  }
  return res
}

async function fetchJson<T>(
  url: string,
  timeout?: number,
  deadline?: number,
  transport?: NpmHttpGetTransport,
): Promise<T> {
  const res = await httpGet(url, timeout, deadline, transport)
  const final = await followRedirects(res, timeout, deadline, MAX_REDIRECTS, transport)

  if (final.statusCode === HTTP_NOT_FOUND) {
    throw new NpmInstallError('not_found', `Package not found (${HTTP_NOT_FOUND})`)
  }
  if (final.statusCode !== HTTP_OK) {
    throw new NpmInstallError('network', `HTTP ${final.statusCode}`)
  }

  const bodyWindow = requestWindowMs(timeout, deadline)
  if (bodyWindow <= 0) {
    final.destroy()
    throw budgetExhaustedError()
  }
  return new Promise<T>((resolve, reject) => {
    let data = ''
    // body 读取阶段也需超时——服务器发了 header 后 stall 不发 body 会永久 pending。
    // 该 timer 是总窗口（非无进展检测）：慢速 metadata 流到点即终止。
    const bodyTimer = setTimeout(() => {
      final.destroy(new Error(`Body read timeout after ${bodyWindow}ms`))
    }, bodyWindow)
    final.on('data', (chunk: Buffer) => { data += chunk.toString() })
    final.on('end', () => {
      clearTimeout(bodyTimer)
      try { resolve(JSON.parse(data)) }
      catch { reject(new NpmInstallError('network', 'Invalid JSON from registry')) }
    })
    final.on('error', (err) => {
      clearTimeout(bodyTimer)
      reject(err)
    })
  })
}

// ── 包解析 ────────────────────────────────────────────────────

function encodePackageName(name: string): string {
  return name.startsWith('@') ? name.replace('/', '%2F') : name
}

// ── 包名校验（RT-8#3 路径穿越检查）─────────────────────────────

/**
 * npm 包名白名单校验（RT-8#3）：name 可来自外部 clone 仓库 package.json 的
 * 依赖名，未经校验 join(nodeModulesDir, name) 后 rmSync/renameSync 会写删
 * node_modules 之外任意目录（`../../` 逃逸）。比 npm 官方
 * validate-npm-package-name 从严：只认 [a-z0-9-._] 白名单子集 + scoped 恰好
 * 一个 `/`，大写、空格、`~`、多段 `/`、`.`/`..` 段一律拒绝——安装场景从严
 * 无副作用（registry 包名均小写 url-safe）。
 */
const NPM_NAME_SEGMENT_RE = /^[a-z0-9._-]+$/
const NPM_NAME_MAX_LENGTH = 214

/**
 * 拒绝并抛 NpmInstallError。code 取 not_found：非法名在 registry 必然查无此包；
 * 消费方（ExtensionService 经 InstallerError 形状读 code）按「包不存在」处理，
 * 无需扩 code 契约。
 */
function rejectNpmName(name: string, reason: string): never {
  throw new NpmInstallError(
    'not_found',
    `Invalid package name "${name}": ${reason}. Path traversal outside node_modules is blocked. 👉 Check the dependency name in the source package.json (possible tampering), then retry with a plain npm package name.`,
  )
}

export function validateNpmName(name: string): void {
  if (name === '') rejectNpmName(name, 'empty name')
  if (name.length > NPM_NAME_MAX_LENGTH) rejectNpmName(name, `longer than ${NPM_NAME_MAX_LENGTH} chars`)
  if (name !== name.trim()) rejectNpmName(name, 'leading/trailing whitespace')
  if (name.startsWith('.') || name.startsWith('_')) rejectNpmName(name, 'starts with "." or "_"')
  if (name.startsWith('@')) validateScopedNpmName(name)
  else validateUnscopedNpmName(name)
}

/** scoped 包名（@scope/pkg）段规则：恰好一个 `/`，scope 与包段各自过白名单。 */
function validateScopedNpmName(name: string): void {
  const rest = name.slice(1)
  const slash = rest.indexOf('/')
  if (slash === -1) rejectNpmName(name, 'scoped name missing "/"')
  if (rest.indexOf('/', slash + 1) !== -1) rejectNpmName(name, 'more than one "/" in scoped name')
  const scope = rest.slice(0, slash)
  const pkg = rest.slice(slash + 1)
  if (scope === '') rejectNpmName(name, 'empty scope')
  if (pkg === '') rejectNpmName(name, 'empty package part after scope')
  if (scope === '.' || scope === '..') rejectNpmName(name, `scope is "${scope}"`)
  if (pkg === '.' || pkg === '..') rejectNpmName(name, `package part is "${pkg}"`)
  if (!NPM_NAME_SEGMENT_RE.test(scope)) rejectNpmName(name, 'scope has characters outside [a-z0-9-._]')
  if (!NPM_NAME_SEGMENT_RE.test(pkg)) rejectNpmName(name, 'package part has characters outside [a-z0-9-._]')
}

/** 非 scoped 包名段规则：不含 `/` 且整体过白名单。 */
function validateUnscopedNpmName(name: string): void {
  if (name.includes('/')) rejectNpmName(name, 'unscoped name contains "/"')
  if (!NPM_NAME_SEGMENT_RE.test(name)) rejectNpmName(name, 'has characters outside [a-z0-9-._]')
}

/**
 * RT-8#3 双向检查（第二向）：白名单通过后仍断言 join 结果受 nodeModulesDir
 * 约束——纵深防线，覆盖白名单遗漏的组合逃逸形态。
 */
function guardedPackageDir(name: string, nodeModulesDir: string): string {
  validateNpmName(name)
  const pkgDir = join(nodeModulesDir, name)
  if (!isUnderOrEqual(nodeModulesDir, pkgDir)) {
    throw new NpmInstallError(
      'not_found',
      `Package dir "${pkgDir}" escapes node_modules "${nodeModulesDir}". 👉 Check the dependency name in the source package.json (possible tampering), then retry with a plain npm package name.`,
    )
  }
  return pkgDir
}

function parseSpec(spec: string): { name: string; range?: string } {
  if (spec.startsWith('@')) {
    const lastAt = spec.indexOf('@', 1)
    if (lastAt === -1) return { name: spec }
    return { name: spec.slice(0, lastAt), range: spec.slice(lastAt + 1) }
  }
  const atIdx = spec.indexOf('@')
  if (atIdx === -1) return { name: spec }
  return { name: spec.slice(0, atIdx), range: spec.slice(atIdx + 1) }
}

async function fetchMetadata(
  name: string,
  timeout?: number,
  deadline?: number,
  transport?: NpmHttpGetTransport,
): Promise<PackageMetadata> {
  // RT-8#3：name 进 registry URL 前先过白名单（覆盖 install/tarball/latest 三个入口）
  validateNpmName(name)
  const registry = getRegistry()
  const url = `${registry}/${encodePackageName(name)}`
  return fetchJson<PackageMetadata>(url, timeout, deadline, transport)
}

function resolveVersion(metadata: PackageMetadata, range?: string): string {
  // dist-tag（如 'latest'、'next'）
  if (range && metadata['dist-tags'][range]) {
    return metadata['dist-tags'][range]
  }
  if (!range) {
    return metadata['dist-tags'].latest
  }
  if (range in metadata.versions) {
    return range
  }
  const versions = Object.keys(metadata.versions)
  const match = semver.maxSatisfying(versions, range)
  if (match) return match

  return metadata['dist-tags'].latest
}

// ── 完整性校验 ────────────────────────────────────────────────

/** 校验 tarball 的 SRI integrity 或 shasum */
function verifyIntegrity(
  buffer: Buffer,
  dist: { integrity?: string; shasum?: string },
  packageName: string,
): void {
  if (dist.integrity) {
    // SRI 格式: "sha512-<base64>" 或 "sha384-<base64>"
    const match = dist.integrity.match(/^(\w+)-([a-zA-Z0-9+/=]+)$/)
    if (match) {
      const [, algo, expectedBase64] = match
      if (crypto.getHashes().includes(algo)) {
        const hash = crypto.createHash(algo).update(buffer).digest('base64')
        if (hash !== expectedBase64) {
          throw new NpmInstallError(
            'integrity',
            `Integrity check failed for ${packageName}: expected ${dist.integrity}, got ${algo}-${hash}`,
          )
        }
      }
    }
  } else if (dist.shasum) {
    // shasum 是 hex 编码的 SHA-1
    const hash = crypto.createHash('sha1').update(buffer).digest('hex')
    if (hash !== dist.shasum) {
      throw new NpmInstallError(
        'integrity',
        `Shasum check failed for ${packageName}: expected ${dist.shasum}, got ${hash}`,
      )
    }
  }
  // 两者都没有时不校验（极少数老旧包可能缺失）
}

// ── Tarball 下载 + 解压 ──────────────────────────────────────

/**
 * gunzip + tar 解压到 tmpDir（D26）。
 *
 * `feedGunzip` 由调用方提供，决定如何把数据喂给 gunzip：
 * - integrity 路径：先 buffer 化并校验，再 `gunzip.write(buffer); gunzip.end()`
 * - 流式路径：`final.pipe(gunzip)`
 *
 * `fail` 把源流侧错误（final 'error'）接到本 promise 的 reject——pipe 不转发源侧
 * 错误，不显式接线则源侧断流时 promise 永不 settle 且产生未处理 'error' 事件。
 *
 * 错误处理（gunzip/extract 失败 → NpmInstallError('extract')）与 finish 解析对所有
 * 调用方一致，原本在 downloadAndExtract 内重复两遍。
 */
function extractTarStream(
  tmpDir: string,
  feedGunzip: (gunzip: Gunzip, fail: (err: Error) => void) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const gunzip = createGunzip()
    const extract = tarExtract({ cwd: tmpDir, strip: 1 })
    gunzip.on('error', (err) => {
      reject(new NpmInstallError('extract', `Gunzip failed: ${err.message}`))
    })
    extract.on('error', (err) => {
      reject(new NpmInstallError('extract', `Tar extract failed: ${err.message}`))
    })
    extract.on('finish', resolve)
    feedGunzip(gunzip, reject)
    gunzip.pipe(extract as unknown as NodeJS.WritableStream)
  })
}

async function downloadAndExtract(
  tarballUrl: string,
  targetDir: string,
  dist: { integrity?: string; shasum?: string },
  packageName: string,
  timeout?: number,
  deadline?: number,
  transport?: NpmHttpGetTransport,
): Promise<void> {
  // SSRF: 校验 tarball URL
  validateUrlHost(tarballUrl)

  // 原子下载：先解压到 .tmp 目录，成功后 rename 到目标位置
  const tmpDir = `${targetDir}.tmp`
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true })
  }
  ensureDir(tmpDir)

  const res = await httpGet(tarballUrl, timeout, deadline, transport)
  const final = await followRedirects(res, timeout, deadline, MAX_REDIRECTS, transport)

  if (final.statusCode !== HTTP_OK) {
    rmSync(tmpDir, { recursive: true, force: true })
    throw new NpmInstallError('network', `Tarball download failed: HTTP ${final.statusCode}`)
  }

  // 如果有 integrity/shasum，先完整下载到 buffer 校验，再解压
  const needsIntegrityCheck = Boolean(dist.integrity || dist.shasum)

  // ── stall 兜底：body 阶段 60s 无进展 → destroy → 可重试 network 错误 ──
  // 语义是无进展检测（data 事件刷新 timer），非总墙钟——慢速但持续的下载永不触发。
  // timer 在 header 到达后启动（此处），窗口复用 options.timeout 单旋钮（与 header
  // 阶段 / fetchJson body 阶段同值同源）。刷新点分路径挂载：integrity 路径无 pipe
  // 耦合，final 单侧；流式路径 final ∪ gunzip 输出侧双挂——pipe 背压会 pause final，
  // 慢解压 + 健康网时 final 侧静默，单挂可饿死 timer 误杀。解压阶段是本地 CPU
  // 变换已收到的字节，无外部等待面，不覆盖。
  const stallMs = timeout ?? DEFAULT_TIMEOUT
  const stallError = new Error(`no data received for ${stallMs}ms (stalled connection)`)
  let stallTriggered = false
  let stallTimer: NodeJS.Timeout | undefined
  let activeGunzip: Gunzip | undefined

  const clearStallTimer = (): void => {
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = undefined
    }
  }
  const destroyByStall = (): void => {
    stallTriggered = true
    stallTimer = undefined
    final.destroy(stallError)
    // 流式路径同步销毁 gunzip，防 pipe 悬挂；两侧 'error' 竞速 settle 同一 promise，
    // 由下方 catch 统一归因（stallTriggered）收敛为 network 错误
    activeGunzip?.destroy(stallError)
  }

  // ── 预算兜底：整次安装的网络总预算（deadline）到点 → destroy → 可重试 network 错误 ──
  // 与 stall 互补：stall 是无进展检测（慢速持续流永不触发），budget 是总上限（到点即
  // 终止）——弱网下「每 x 秒滴一点」的合法形态也有上界。deadline 缺省时不设 timer
  //（行为同旧版，仅 stall 检测）。
  const budgetMs = deadline !== undefined ? deadline - Date.now() : undefined
  let budgetTriggered = false
  let budgetTimer: NodeJS.Timeout | undefined
  const clearBudgetTimer = (): void => {
    if (budgetTimer) {
      clearTimeout(budgetTimer)
      budgetTimer = undefined
    }
  }
  // destroy 必须带 error：无参 destroy 不触发 'error' 事件，流式路径的 gunzip 侧
  // 永不 settle（extractTarStream 的 reject 依赖 gunzip 'error'），反而制造新挂点。
  const budgetError = new Error('network budget exhausted (deadline passed)')
  const destroyByBudget = (): void => {
    budgetTriggered = true
    budgetTimer = undefined
    final.destroy(budgetError)
    activeGunzip?.destroy(budgetError)
  }

  try {
    stallTimer = setTimeout(destroyByStall, stallMs)
    if (budgetMs !== undefined) {
      if (budgetMs <= 0) {
        throw budgetExhaustedError()
      }
      budgetTimer = setTimeout(destroyByBudget, budgetMs)
    }
    if (needsIntegrityCheck) {
      // 下载到内存，校验完整性，再写入 tmp 目录
      const buffer = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        final.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          stallTimer?.refresh()
        })
        final.on('end', () => {
          clearStallTimer()
          clearBudgetTimer()
          resolve(Buffer.concat(chunks))
        })
        final.on('error', (err) => {
          clearStallTimer()
          clearBudgetTimer()
          reject(err)
        })
      })
      verifyIntegrity(buffer, dist, packageName)

      // 校验通过，解压到 tmp 目录（feed buffer 给 gunzip）
      await extractTarStream(tmpDir, (gunzip) => {
        gunzip.write(buffer)
        gunzip.end()
      })
    } else {
      // 无 integrity 信息，直接流式解压（pipe 下载流给 gunzip）
      await extractTarStream(tmpDir, (gunzip, fail) => {
        activeGunzip = gunzip
        // pipe 不转发源侧错误：final 的 'error' 必须显式接线到 reject
        // （此前无监听，中途 ECONNRESET 即未处理 'error' 事件，进程级风险）
        final.on('error', (err) => {
          clearStallTimer()
          clearBudgetTimer()
          fail(err)
        })
        final.on('data', () => { stallTimer?.refresh() })
        gunzip.on('data', () => { stallTimer?.refresh() })
        final.on('end', () => {
          clearStallTimer()
          clearBudgetTimer()
        })
        final.pipe(gunzip)
      })
    }

    // 解压成功，原子替换目标目录（旧版本经备份名中转，失败回滚——非先毁后写）
    atomicReplaceDirSync(tmpDir, targetDir, {
      backupDir: `${targetDir}.old-${process.pid}-${Date.now()}`,
    })
  } catch (e) {
    clearStallTimer()
    clearBudgetTimer()
    // 清理失败的 tmp 目录
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true })
    }
    if (stallTriggered) {
      // stall 触发后的任何 settle 都归因断流，对外收敛为可重试 network 错误
      // （先到者可能是 gunzip 侧被包装的 extract 语义，此处统一覆盖）
      throw new NpmInstallError(
        'network',
        `Download failed: ${stallError.message}. 👉 Retry the install once the network is available.`,
      )
    }
    if (budgetTriggered) {
      throw budgetExhaustedError()
    }
    throw e
  }
}

// ── 内部递归安装 ──────────────────────────────────────────────

/**
 * 递归安装 npm 包及其依赖。
 * 内部函数，installed 集合在递归调用间共享。
 * deadline：整次安装共享的网络预算截止（绝对时刻 ms），递归依赖共享同一 deadline
 * ——依赖树任一深度都受总预算约束，install 总时长有上界。
 */
async function installPackageRecursive(
  spec: string,
  nodeModulesDir: string,
  options: NpmInstallOptions | undefined,
  installed: Set<string>,
  deadline?: number,
): Promise<void> {
  const { name, range } = parseSpec(spec)

  if (installed.has(name)) return
  installed.add(name)

  ensureDir(nodeModulesDir)

  // RT-8#3：name 经双向检查后才进 join（后续 rmSync/renameSync 均以 pkgDir 为靶）
  const metadata = await fetchMetadata(name, options?.timeout, deadline, options?.transport)
  const version = resolveVersion(metadata, range)
  const manifest = metadata.versions[version]

  if (!manifest) {
    throw new NpmInstallError('not_found', `Version ${version} not found for ${name}`)
  }

  // 目标目录（scoped 包需创建 @scope/ 子目录）
  const pkgDir = guardedPackageDir(name, nodeModulesDir)

  await downloadAndExtract(manifest.dist.tarball, pkgDir, manifest.dist, name, options?.timeout, deadline, options?.transport)

  // 递归安装 dependencies（仅生产依赖，跳过 peer/dev/optional）
  const deps = manifest.dependencies ?? {}
  for (const [depName, depRange] of Object.entries(deps)) {
    try {
      await installPackageRecursive(`${depName}@${depRange}`, nodeModulesDir, options, installed, deadline)
    } catch (e) {
      // 传递依赖安装失败不阻塞主包。仅记录错误继续安装其他依赖。
      console.warn(
        `[npm-installer] Failed to install dependency ${depName}@${depRange}:`,
        toErrorMessage(e),
      )
    }
  }
}

/**
 * 从 npm registry 获取包的 latest 版本号。
 * 用于扩展升级检查：比较当前版本与 latest 决定是否需要升级。
 */
export async function fetchLatestVersion(
  pkgName: string,
  timeout?: number,
  transport?: NpmHttpGetTransport,
): Promise<string> {
  const metadata = await fetchMetadata(pkgName, timeout, undefined, transport)
  const latest = metadata['dist-tags'].latest
  if (!latest) {
    throw new NpmInstallError('not_found', `No latest version found for ${pkgName}`)
  }
  return latest
}

/**
 * 从 npm registry 获取包的全部已发布版本（插件安装前版本下拉数据源）。
 * versions 只保留合法 semver 并按降序排列（新在前）；latest = dist-tags latest
 * （下拉默认值）。不过滤 prerelease——全部列出，选择权在用户。
 */
export async function fetchPackageVersions(
  pkgName: string,
  timeout?: number,
  transport?: NpmHttpGetTransport,
): Promise<{ versions: string[]; latest: string }> {
  const metadata = await fetchMetadata(pkgName, timeout, undefined, transport)
  const latest = metadata['dist-tags'].latest
  if (!latest) {
    throw new NpmInstallError('not_found', `No latest version found for ${pkgName}`)
  }
  const versions = Object.keys(metadata.versions)
    .map((v) => ({ v, valid: semver.parse(v) }))
    .filter((item): item is { v: string; valid: semver.SemVer } => item.valid !== null)
    .sort((a, b) => b.valid.compare(a.valid))
    .map((item) => item.v)
  if (versions.length === 0) {
    throw new NpmInstallError('not_found', `No published versions found for ${pkgName}`)
  }
  return { versions, latest }
}

// ── 公开 API ──────────────────────────────────────────────────

/**
 * 安装 npm 包及其依赖到 node_modules 目录。
 * 使用 flat node_modules 布局（类似 npm v3+）。
 * options.budgetMs 启用时整次安装（含递归依赖）共享同一网络预算。
 */
export async function installPackage(
  spec: string,
  nodeModulesDir: string,
  options?: NpmInstallOptions,
): Promise<void> {
  const deadline = options?.budgetMs !== undefined ? Date.now() + options.budgetMs : undefined
  return installPackageRecursive(spec, nodeModulesDir, options, new Set(), deadline)
}

/**
 * 从 node_modules 移除指定包。
 */
export async function uninstallPackage(name: string, nodeModulesDir: string): Promise<void> {
  // RT-8#3：删除靶目录先过双向检查，`../../` 形态在 rmSync 前被拒
  const pkgDir = guardedPackageDir(name, nodeModulesDir)
  if (existsSync(pkgDir)) {
    rmSync(pkgDir, { recursive: true, force: true })
  }
}

/**
 * 下载单个 npm 包 tarball 并解压到 targetDir（strip=1，包内容落根）。
 *
 * 与 installPackage 的区别：**不递归装依赖**。用于 plugin 安装场景——plugin
 * 只需单包内容 + manifest 校验，无需 flat node_modules 布局。
 *
 * 复用私有 parseSpec → fetchMetadata → resolveVersion → downloadAndExtract 管线，
 * 全程纯 Node（registry HTTPS + tar 解压），不 spawn child_process。
 *
 * 返回包名 + 版本（name 取自 registry metadata，通常与 tarball 内 package.json
 * 一致；调用方可选择在解压后用 package.json 的 name 覆盖）。
 */
export async function downloadPackageTarball(
  spec: string,
  targetDir: string,
  options?: NpmInstallOptions,
): Promise<{ name: string; version: string }> {
  const { name, range } = parseSpec(spec)
  const deadline = options?.budgetMs !== undefined ? Date.now() + options.budgetMs : undefined
  const metadata = await fetchMetadata(name, options?.timeout, deadline, options?.transport)
  const version = resolveVersion(metadata, range)
  const manifest = metadata.versions[version]

  if (!manifest) {
    throw new NpmInstallError('not_found', `Version ${version} not found for ${name}`)
  }

  await downloadAndExtract(manifest.dist.tarball, targetDir, manifest.dist, name, options?.timeout, deadline, options?.transport)

  return { name, version }
}

/**
 * 安装 projectDir 中 package.json 的所有 dependencies。
 * 用于 git clone 后安装依赖的场景。
 *
 * RT-8#4（F1 假成功）：失败聚合进返回值 failed[]，不再静默 return——调用方
 * （extension-service）据 failed[] 拒绝按「已安装」登记。口径（审查 D）：
 * - 无 package.json = 本无依赖，合法 no-op → 空清单（不是失败类）；
 * - package.json 解析失败 → 单条 failed（name='package.json'）；
 * - 单个依赖安装失败 → 逐条进 failed（仍继续装其余依赖）。
 */
export async function installDependencies(
  projectDir: string,
  options?: NpmInstallOptions,
): Promise<{ failed: DepsInstallFailure[] }> {
  const failed: DepsInstallFailure[] = []
  const pkgJsonPath = join(projectDir, 'package.json')
  // RT-8#11：无 package.json 本身是合法 no-op（审查 D 对 RT-8#4 的口径：不是失败类，
  // 不进 failed[]），但不该零留痕——clone 出的扩展目录没有 package.json 也可能是
  // 「clone 不完整/空目录」，此前静默 return 让这种形态与「确实无依赖」不可区分。
  // warn-once 按路径去重（同一扩展重装/升级不刷屏），恢复动作写进文案。
  // 不加 degraded 标记：该形态非失败（见上），标记会让调用方把无依赖扩展误判为降级。
  if (!existsSync(pkgJsonPath)) {
    warnOnce(
      `npm-install-deps:${pkgJsonPath}`,
      `[npm-installer] ${projectDir} 无 package.json，按「无依赖」跳过依赖安装（未安装任何依赖）: ${pkgJsonPath}。` +
        '恢复动作：若该扩展实际需要依赖，检查 clone 产物完整性（空目录/不完整 clone 会是此形态）或手动补齐 package.json 后重装',
    )
    return { failed }
  }

  let pkg: { dependencies?: Record<string, string> }
  try {
    pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'))
  } catch (e) {
    const error = toErrorMessage(e)
    console.warn(`[npm-installer] Failed to parse ${pkgJsonPath}:`, error)
    return { failed: [{ name: 'package.json', error }] }
  }

  const deps = pkg.dependencies ?? {}
  const nodeModulesDir = join(projectDir, 'node_modules')
  const installed = new Set<string>()
  // 整次依赖安装共享同一网络预算（git clone 后装依赖场景与单包安装同上界语义）
  const deadline = options?.budgetMs !== undefined ? Date.now() + options.budgetMs : undefined

  for (const [depName, depRange] of Object.entries(deps)) {
    try {
      await installPackageRecursive(`${depName}@${depRange}`, nodeModulesDir, options, installed, deadline)
    } catch (e) {
      // 聚合进 failed[] 供调用方裁决（warn 后 resolve 但不带失败信号 = 假成功）。
      const error = toErrorMessage(e)
      console.warn(`[npm-installer] Failed to install dependency ${depName}:`, error)
      failed.push({ name: depName, error })
    }
  }
  return { failed }
}
