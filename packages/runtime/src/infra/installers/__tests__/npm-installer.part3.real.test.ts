/** @real-impl src/infra/installers/npm-installer.ts */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import * as tar from 'tar'
import {
  installPackage,
  NpmInstallError,
  validateUrlHost,
  type NpmHttpGetRequest,
  type NpmHttpGetTransport,
} from '../npm-installer.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'

describe('npm-skill-bundle', () => {
describe('npm-installer-ssrf', () => {
describe('validateUrlHost', () => {
  it('非法 URL → NpmInstallError(network)', () => {
    expect(() => validateUrlHost('not-a-url')).toThrow(NpmInstallError)
    expect(() => validateUrlHost('not-a-url')).toThrow(/Invalid URL/)
    expect(() => validateUrlHost('')).toThrow(/Invalid URL/)
  })

  it('非 HTTPS → 拦截', () => {
    expect(() => validateUrlHost('http://registry.npmjs.org/pkg')).toThrow(/Blocked non-HTTPS/)
    expect(() => validateUrlHost('ftp://example.com/x')).toThrow(/Blocked non-HTTPS/)
  })

  it('私网 IPv4 → 拦截', () => {
    expect(() => validateUrlHost('https://127.0.0.1/pkg')).toThrow(/Blocked private IP/)
    expect(() => validateUrlHost('https://10.0.0.1/pkg')).toThrow(/Blocked private IP/)
    expect(() => validateUrlHost('https://192.168.1.1/pkg')).toThrow(/Blocked private IP/)
    expect(() => validateUrlHost('https://172.16.0.1/pkg')).toThrow(/Blocked private IP/)
  })

  it('IPv6 loopback / link-local / unique-local → 拦截', () => {
    expect(() => validateUrlHost('https://[::1]/pkg')).toThrow(/Blocked private IP/)
    expect(() => validateUrlHost('https://[fe80::1]/pkg')).toThrow(/Blocked private IP/)
    expect(() => validateUrlHost('https://[fc00::1]/pkg')).toThrow(/Blocked private IP/)
    expect(() => validateUrlHost('https://[fd00::1]/pkg')).toThrow(/Blocked private IP/)
  })

  it('公网 IPv4 → 放行', () => {
    expect(() => validateUrlHost('https://8.8.8.8/pkg')).not.toThrow()
    expect(() => validateUrlHost('https://1.1.1.1/path')).not.toThrow()
  })

  it('域名 → 放行（不做 IP 检查，由 DNS + HTTPS 保障）', () => {
    expect(() => validateUrlHost('https://registry.npmjs.org/pkg')).not.toThrow()
    expect(() => validateUrlHost('https://example.com/path/to/tarball')).not.toThrow()
  })

  it('拦截时抛出的是 NpmInstallError 且 code=network', () => {
    try {
      validateUrlHost('http://10.0.0.1/x')
      throw new Error('should have thrown')
    } catch (e) {
      expect(e).toBeInstanceOf(NpmInstallError)
      expect((e as NpmInstallError).code).toBe('network')
    }
  })
})
})
})

/**
 * npm-installer tarball 下载 stall 兜底单测（timeout-audit-hygiene-batch u-h3）。
 *
 * 设计依据：timeout-audit 原设计 §3.3（D3-1~D3-4）+ §4.3 V3（文档已删除、git 可追溯）。
 * 故障注入 = 经 NpmInstallOptions.transport 注入的可控响应流（零真网络/零 TLS 服务器）：
 * - stall-after-header：发 header 后不发 body（V3-1 原挂死场景）
 * - stall-after-bytes：发部分 body 后停发（中途断流，gunzip 已挂载）
 * - trickle：限速分段发送完整 tarball（V3-2 慢速合法下载，验证不误杀）
 *
 * SSRF 校验（validateUrlHost）强制 URL 必须 https + 非纯 IP host，故 registry 用
 * https://registry.test 形态的假域名（transport 被注入后不做真实 DNS/TCP/TLS 请求）。
 *
 * timer 惯例（真实定时器语义不变）：stall 触发窗口用 fake timers 验证默认 60s（D3-2）；
 * 不误杀 / timeout 旋钮连通用真实短定时器（经 options.timeout 传入小值，D3-2 单旋钮语义）；
 * 分块节奏由传输侧的 setTimeout 驱动（fake timers 下随 advanceTimersByTimeAsync 推进）。
 *
 * 集成门控（2026-10-22 单测层极端测试整治）：「不误杀与旋钮」组的 3 条依赖真实定时器
 * 驱动传输（trickle 限速 ~0.5s 真实传输 / 真实短定时器触发），墙钟在满载下无确定性完成
 * 信号可等（判据第三档）——经 TAIJI_TEST_INTEGRATION 门控（SSOT =
 * test-guard/integration-gate.ts）本地默认跳过；stall 窗口触发语义（fake timers 推进
 * 60s 窗口）与完整成功路径回归保留本地默认组。
 *
 * 运行：cd packages/runtime && npx vitest run test/npm-installer-tarball-stall.test.ts
 */
/** 假 registry 域名（https + 含字母 host：validateUrlHost 放行；不产生真实网络请求）。 */
const TEST_REGISTRY = 'https://registry.test'
const METADATA_URL = `${TEST_REGISTRY}/fake-pkg`
const TARBALL_URL = `${TEST_REGISTRY}/fake-pkg-1.0.0.tgz`

// ── tarball fixture：真实 gzip+tar 包（index.js 用随机内容防 gzip 压缩，
//    保证 trickle 分段时长足以超过测试 timeout 窗口）──────────────────────
function buildPackageTarball(): { gzip: Buffer; integrity: string } {
  const buildDir = mkdtempSync(join(tmpdir(), 'stall-test-build-'))
  try {
    const pkgDir = join(buildDir, 'package')
    mkdirSync(pkgDir)
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'fake-pkg', version: '1.0.0' }))
    writeFileSync(
      join(pkgDir, 'index.js'),
      'module.exports = 1\n' + crypto.randomBytes(24_000).toString('hex'),
    )
    // tar v7 sync c() 无 file 选项时返回内部流对象而非 Buffer——落盘再读回
    const tarPath = join(buildDir, 'pkg.tar')
    tar.c({ cwd: buildDir, portable: true, sync: true, file: tarPath }, ['package'])
    const gzip = zlib.gzipSync(readFileSync(tarPath))
    const integrity = `sha512-${crypto.createHash('sha512').update(gzip).digest('base64')}`
    return { gzip, integrity }
  } finally {
    rmSync(buildDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

const tarball = buildPackageTarball()

// ── 可控传输（响应流 = PassThrough 模拟 IncomingMessage 的流语义）─────────
type TarballBehavior = 'complete' | 'trickle' | 'trickle-slow' | 'stall-after-header' | 'stall-after-bytes'

const TRICKLE_CHUNK = 2048
const TRICKLE_INTERVAL_MS = 40
// 慢速节流：budget 用例专用。fake 推进窗口内 chunk 数量必须远小于 tarball 总 chunk 数，
// 否则数据在 budget 拍点前传满 content-length → final 'end' → install 先成功 resolve
// （真实 IO 在 fake timer 间隙的 yield 中跑完，机器负载决定胜负 → 偶现假绿/假红）
const TRICKLE_SLOW_INTERVAL_MS = 200

interface FakeResponse extends PassThrough {
  statusCode: number
  headers: Record<string, string>
}

let behavior: TarballBehavior
let withIntegrity: boolean
let nodeModulesDir: string
let resolveTarballRequested!: () => void
let tarballRequested!: Promise<void>
let resolveTarballClosed!: () => void
let tarballClosed!: Promise<void>
/** 未关闭的响应流（stall destroy 后应为 0——原 getConnections()===0 的无句柄泄漏断言）。 */
let openResponses: Set<FakeResponse>

function makeResponse(statusCode: number): FakeResponse {
  const res = new PassThrough() as FakeResponse
  res.statusCode = statusCode
  res.headers = {}
  return res
}

/** 传输侧发出的 GET 请求句柄（error 监听 + destroy→error 同 http.ClientRequest 语义）。 */
function makeRequest(onDestroy: (err: Error) => void): NpmHttpGetRequest {
  const errorListeners: Array<(err: Error) => void> = []
  const req: NpmHttpGetRequest = {
    on(event, listener) {
      if (event === 'error') errorListeners.push(listener)
      return req
    },
    destroy(err) {
      const e = err ?? new Error('request destroyed')
      for (const listener of errorListeners) listener(e)
      onDestroy(e)
    },
  }
  return req
}

/** 由传输行为驱动 tarball 响应体（完整 / 分块限速 / 发头后停 / 中途停）。 */
function driveTarballBody(res: FakeResponse): void {
  res.headers = { 'content-length': String(tarball.gzip.length) }
  switch (behavior) {
    case 'complete':
      res.end(tarball.gzip)
      return
    case 'trickle':
    case 'trickle-slow': {
      // 限速分段发送：总时长（chunk 数 × 间隔）显著超过测试 timeout 窗口，
      // 安装若成功即证明 stall timer 被持续 data 刷新而非「传输太快未触发」
      const interval = behavior === 'trickle-slow' ? TRICKLE_SLOW_INTERVAL_MS : TRICKLE_INTERVAL_MS
      let offset = 0
      const sendChunk = (): void => {
        if (res.destroyed) return
        if (offset >= tarball.gzip.length) {
          res.end()
          return
        }
        const end = Math.min(offset + TRICKLE_CHUNK, tarball.gzip.length)
        res.write(tarball.gzip.subarray(offset, end))
        offset = end
        setTimeout(sendChunk, interval)
      }
      sendChunk()
      return
    }
    case 'stall-after-header':
      // 发 header 后零 body，流挂住不 end（原 F3 挂死场景）
      return
    case 'stall-after-bytes':
      // 中途断流：发部分 body 后停发，流挂住不 end
      res.write(tarball.gzip.subarray(0, Math.min(2048, tarball.gzip.length)))
      return
  }
}

/** 注入式 GET 传输：按 URL 返回 metadata / tarball 响应流（onResponse 异步回调同真实网络）。 */
function createTransport(): NpmHttpGetTransport {
  return (url, onResponse) => {
    const respondAsync = (res: FakeResponse): void => {
      openResponses.add(res)
      res.on('close', () => { openResponses.delete(res) })
      // onResponse 异步回调：httpGet 在 transport() 返回后才初始化请求窗口 timer（同步回调会踩 TDZ）
      queueMicrotask(() => onResponse(res as unknown as IncomingMessage))
    }
    if (url === METADATA_URL) {
      const dist: { tarball: string; integrity?: string } = { tarball: TARBALL_URL }
      if (withIntegrity) dist.integrity = tarball.integrity
      const res = makeResponse(200)
      res.headers = { 'content-type': 'application/json' }
      res.end(JSON.stringify({
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': { version: '1.0.0', dist, dependencies: {} },
        },
      }))
      respondAsync(res)
      return makeRequest(() => res.destroy(new Error('request aborted')))
    }
    if (url === TARBALL_URL) {
      resolveTarballRequested()
      const res = makeResponse(200)
      res.on('close', resolveTarballClosed)
      driveTarballBody(res)
      respondAsync(res)
      return makeRequest(() => res.destroy(new Error('request aborted')))
    }
    const notFound = makeResponse(404)
    notFound.end('not found')
    respondAsync(notFound)
    return makeRequest(() => notFound.destroy(new Error('request aborted')))
  }
}

let transport: NpmHttpGetTransport

function getConnections(): number {
  return openResponses.size
}

/** fake timers 下推进异步链（setImmediate 未被 fake）：让假传输回调推进到 stall/budget timer 已注册 */
async function flushIo(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise<void>((r) => setImmediate(r))
}

async function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  await Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`not within ${ms}ms`)), ms)),
  ])
}

// ── P3-1 双断言①：无未处理 rejection / uncaught（error 事件泄漏检测）────
const unhandled: unknown[] = []
const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }

beforeAll(() => {
  process.on('unhandledRejection', onUnhandled)
  process.on('uncaughtException', onUnhandled)
})

afterAll(async () => {
  process.off('unhandledRejection', onUnhandled)
  process.off('uncaughtException', onUnhandled)
  // 留一拍给潜在的延迟 rejection 落盘，再统一断言为零
  await new Promise<void>((r) => setImmediate(r))
  expect(unhandled).toEqual([])
})

beforeEach(() => {
  behavior = 'complete'
  withIntegrity = true
  nodeModulesDir = mkdtempSync(join(tmpdir(), 'stall-test-nm-'))
  tarballRequested = new Promise<void>((r) => { resolveTarballRequested = r })
  tarballClosed = new Promise<void>((r) => { resolveTarballClosed = r })
  openResponses = new Set()
  transport = createTransport()
  vi.stubEnv('NPM_CONFIG_REGISTRY', TEST_REGISTRY)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(nodeModulesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('tarball stall 兜底 — 触发路径（默认 60s 窗口，fake timers）', () => {
  // stall 在 advanceTimersByTimeAsync 期间即 reject，先于断言挂 handler——立即挂
  // no-op catch 占位（派生 promise 为 fulfilled 态），避免 unhandledRejection 噪声；
  // 断言仍走原 promise
  const installForStall = (): { promise: Promise<void> } => {
    const promise = installPackage('fake-pkg', nodeModulesDir, { transport })
    promise.catch(() => {})
    return { promise }
  }
  it('header 后零 body（流式路径）：60s 触发 → destroy → 可重试 network 错误 + tmp 清理', async () => {
    behavior = 'stall-after-header'
    withIntegrity = false

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { promise } = installForStall()
    await tarballRequested // 请求到达传输（header 已就绪）
    await flushIo() // header 经传输到达客户端 → stall timer 已启动
    await vi.advanceTimersByTimeAsync(60_000)
    vi.useRealTimers()

    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'network' })
    await expect(promise).rejects.toThrow(/no data received for 60000ms \(stalled connection\)/)

    // 流被 destroy：传输侧响应流已关闭（无句柄泄漏）
    await withTimeout(tarballClosed, 1000)
    expect(getConnections()).toBe(0)

    // 失败的 tmp 目录被清理、目标目录不出现半成品
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg'))).toBe(false)
  })

  it('header 后零 body（integrity 路径）：60s 触发 → network stalled（final 单侧挂载生效）', async () => {
    behavior = 'stall-after-header'
    withIntegrity = true

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { promise } = installForStall()
    await tarballRequested
    await flushIo()
    await vi.advanceTimersByTimeAsync(60_000)
    vi.useRealTimers()

    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'network' })
    await expect(promise).rejects.toThrow(/stalled connection/)

    await withTimeout(tarballClosed, 1000)
    expect(getConnections()).toBe(0)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  })

  it('中途断流（流式路径，gunzip 已挂载）：60s 触发 → promise 有限时间 settle → network stalled（P3-1 传播完整）', async () => {
    behavior = 'stall-after-bytes'
    withIntegrity = false

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { promise } = installForStall()
    await tarballRequested
    await flushIo() // 部分 body 也经传输到达，gunzip 已被 pipe 挂载
    await vi.advanceTimersByTimeAsync(60_000)
    vi.useRealTimers()

    // rejects 断言本身即 P3-1 双断言②：destroy 后 promise 不会悬挂，
    // gunzip 侧错误（若先 settle）也被统一收敛为 network stalled
    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'network' })
    await expect(promise).rejects.toThrow(/stalled connection/)

    await withTimeout(tarballClosed, 1000)
    expect(getConnections()).toBe(0)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  })

  it('中途断流（integrity 路径）：60s 触发 → network stalled', async () => {
    behavior = 'stall-after-bytes'
    withIntegrity = true

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { promise } = installForStall()
    await tarballRequested
    await flushIo()
    await vi.advanceTimersByTimeAsync(60_000)
    vi.useRealTimers()

    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'network' })
    await expect(promise).rejects.toThrow(/stalled connection/)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  })
})

// 真实传输组（集成组）：trickle ~1s 真实限速传输 / 真实短定时器窗口——传输墙钟无
// 确定性完成信号，本地默认跳过（见文件头门控说明）
describe.skipIf(
  !INTEGRATION_TESTS_ENABLED,
)(`tarball stall 兜底 — 不误杀与旋钮（真实短定时器，options.timeout 注入）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`, () => {
  it('慢速持续数据流（流式路径）不误杀：总时长超过窗口仍安装成功', async () => {
    behavior = 'trickle'
    withIntegrity = false

    // gzip 后 ~26KB（24KB 随机 hex 压缩后实测 26265-26300B，20 次分布 ±0.13%）/
    // 2KB 块 × 13 chunks 每 40ms ≈ 480ms 总时长 > 300ms 窗口——
    // 成功即证明 stall timer 被每个 data chunk 持续刷新（非总墙钟语义）
    await expect(installPackage('fake-pkg', nodeModulesDir, { timeout: 300, transport })).resolves.toBeUndefined()

    const pkgJson = JSON.parse(readFileSync(join(nodeModulesDir, 'fake-pkg', 'package.json'), 'utf-8'))
    expect(pkgJson.name).toBe('fake-pkg')
    expect(existsSync(join(nodeModulesDir, 'fake-pkg', 'index.js'))).toBe(true)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  }, 15_000)

  it('慢速持续数据流（integrity 路径）不误杀：安装成功且 integrity 校验通过', async () => {
    behavior = 'trickle'
    withIntegrity = true

    await expect(installPackage('fake-pkg', nodeModulesDir, { timeout: 300, transport })).resolves.toBeUndefined()

    expect(existsSync(join(nodeModulesDir, 'fake-pkg', 'package.json'))).toBe(true)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  }, 15_000)

  it('timeout 旋钮连通：传入小值即以该值触发 stall（不再等默认 60s）', async () => {
    behavior = 'stall-after-header'
    withIntegrity = true

    // 真实定时器 250ms 触发；若旋钮未接入 stall 窗口则需等 60s → 用例超时失败
    const promise = installPackage('fake-pkg', nodeModulesDir, { timeout: 250, transport })
    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'network' })
    await expect(promise).rejects.toThrow(/no data received for 250ms/)
  }, 15_000)
})

// 网络预算兜底（budgetMs 总上界）：stall 是无进展检测，慢速但持续的下载永不触发
// ——弱网「每 x 秒滴一点」形态下 install 时长无上界，安装串行锁被占、后续升级 RPC
// 全部排队。budgetMs 到点即终止并收敛为可重试 network 错误（upgrade-hang-fix）。
describe('网络预算兜底（budgetMs 总上界，fake timers）', () => {
  it('慢速持续流 + budgetMs 到点 → network 预算耗尽错误（补上无进展检测盲区）', async () => {
    behavior = 'trickle-slow'
    withIntegrity = false

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    // timeout 设 5 分钟：stall（无进展检测，数据持续流动永不触发）在本用例中必须保持沉默，
    // 500ms 后触发预算耗尽的只能是 budgetMs——证明总上界独立于 stall 生效。
    // trickle-slow（200ms/2KB）：500ms 推进窗口内最多 2 个 chunk（≈4KB ≪ content-length
    // 26KB），数据在预算拍点前不可能传满 → final 不会 'end' → 成功 resolve 路径被排除，
    // reject 为唯一 settle 路径（trickle 40ms 节奏 ~480ms 传完，会与 budget 拍点竞速，偶现假绿）
    const promise = installPackage('fake-pkg', nodeModulesDir, { timeout: 300_000, budgetMs: 500, transport })
    promise.catch(() => {})
    await tarballRequested
    await flushIo() // header 经传输到达，stall/budget timer 均已启动
    await vi.advanceTimersByTimeAsync(500)
    vi.useRealTimers()

    await expect(promise).rejects.toBeInstanceOf(NpmInstallError)
    await expect(promise).rejects.toMatchObject({ code: 'network' })
    await expect(promise).rejects.toThrow(/network budget exhausted/)
    // 失败的 tmp 半成品被清理
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  })
})

describe('既有安装成功路径回归（stall 兜底不破坏正常流）', () => {
  it('完整响应 + integrity 校验：安装成功', async () => {
    behavior = 'complete'
    withIntegrity = true

    await expect(installPackage('fake-pkg', nodeModulesDir, { transport })).resolves.toBeUndefined()

    const pkgJson = JSON.parse(readFileSync(join(nodeModulesDir, 'fake-pkg', 'package.json'), 'utf-8'))
    expect(pkgJson.name).toBe('fake-pkg')
    expect(pkgJson.version).toBe('1.0.0')
    expect(existsSync(join(nodeModulesDir, 'fake-pkg', 'index.js'))).toBe(true)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  })

  it('完整响应无 integrity（流式 pipe 路径）：安装成功', async () => {
    behavior = 'complete'
    withIntegrity = false

    await expect(installPackage('fake-pkg', nodeModulesDir, { transport })).resolves.toBeUndefined()

    const pkgJson = JSON.parse(readFileSync(join(nodeModulesDir, 'fake-pkg', 'package.json'), 'utf-8'))
    expect(pkgJson.name).toBe('fake-pkg')
    expect(pkgJson.version).toBe('1.0.0')
    expect(existsSync(join(nodeModulesDir, 'fake-pkg', 'index.js'))).toBe(true)
    expect(existsSync(join(nodeModulesDir, 'fake-pkg.tmp'))).toBe(false)
  })
})
