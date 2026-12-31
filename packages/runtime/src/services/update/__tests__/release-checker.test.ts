/**
 * runtime 侧 ReleaseChecker 迁移验证（l1-update-check）。
 *
 * 覆盖（语义保持锚，对齐 main 侧 release-checker.test.ts mock 策略）：
 * - 15min 正缓存：非 force 二次检查零请求（fetch 计数前后对比，真实墙钟不等待）
 * - 负缓存：全部源确认无新版 → 二次检查零请求；混合态不写负缓存
 * - 403 per-source 2h 退避：退避源短路零请求；getRateLimitedUntil 全源退避才非 0
 * - 多源降级：主源失败（network/404/rate-limited）→ 次源胜出 + failover 登记
 * - 三重 prerelease 防御 b（字段拦截）/ c（严格 semver）
 * - fetchReleaseByTag 透传；checkUpdateStatus 出口形状 = UpdateStatusSnapshotBase
 *
 * Mock 策略：
 * - globalThis.fetch 按 URL 路由 + 计数（undici 引擎消费全局 fetch；抛错用无 errno
 *   code 的 Error，classifyUndiciFailure → non-fallback，不触发 curl 引擎真实 spawn）
 * - resolveSourceOrder 构造注入固定序列（绕过 auto 探测网络）
 * - error-log / update-settings / proxy-config 模块 mock（不落盘、不读真实数据目录）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const errorLogMocks = vi.hoisted(() => ({
  logSourceSelection: vi.fn(),
  logSourceFailover: vi.fn(),
}))
vi.mock('../download/error-log.js', () => ({
  logSourceSelection: errorLogMocks.logSourceSelection,
  logSourceFailover: errorLogMocks.logSourceFailover,
  logDownloadSuccess: vi.fn(),
  appendUpdateError: vi.fn(() => true),
}))

const settingsMock = vi.hoisted(() => ({ updateSource: 'auto' as 'auto' | 'github' | 'gitcode' }))
vi.mock('../net/update-settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../net/update-settings.js')>()
  return {
    ...actual,
    getUpdateSettings: vi.fn(() => ({ ...actual.DEFAULT_UPDATE_SETTINGS, updateSource: settingsMock.updateSource })),
  }
})

vi.mock('../download/proxy-config.js', () => ({
  readProxyConfig: vi.fn(() => ({ mode: 'disabled' })),
  resolveProxyUrl: vi.fn(() => undefined),
}))

vi.mock('../net/source-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../net/source-resolver.js')>()
  return { ...actual, getLastProbeOutcome: vi.fn(() => null) }
})

import { ReleaseChecker } from '../check/release-checker.js'
import { checkUpdateStatus } from '../check/check-status.js'
import { getLastProbeOutcome } from '../net/source-resolver.js'
import type { UpdateSource } from '@taiji/shared'

const GITHUB_LATEST_URL = 'https://api.github.com/repos/zhushanwen321/tai-ji/releases/latest'
const GITCODE_LATEST_URL = 'https://api.gitcode.com/api/v5/repos/qq_18433817/tai-ji/releases/latest'
const GITHUB_BY_TAG_PREFIX = 'https://api.github.com/repos/zhushanwen321/tai-ji/releases/tags/'
const GITCODE_BY_TAG_PREFIX = 'https://api.gitcode.com/api/v5/repos/qq_18433817/tai-ji/releases/tags/'

function makeReleaseJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: 'v0.11.0',
    prerelease: false,
    draft: false,
    body: 'fixture notes',
    published_at: '2026-12-28T00:00:00Z',
    html_url: 'https://github.com/zhushanwen321/tai-ji/releases/tag/v0.11.0',
    assets: [
      {
        name: 'TaiJi-0.11.0-mac-arm64.dmg',
        browser_download_url: 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/TaiJi-0.11.0-mac-arm64.dmg',
        size: 1000,
        digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      {
        name: 'manifest.json',
        browser_download_url: 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/manifest.json',
      },
    ],
    ...overrides,
  }
}

const MANIFEST_JSON = {
  version: '0.11.0',
  releasedAt: '2026-12-28T00:00:00Z',
  assets: {
    'TaiJi-0.11.0-mac-arm64.dmg': { sha256: 'a'.repeat(64), size: 1000 },
  },
}

type Route = { match: (url: string) => boolean; respond: (url: string) => unknown }

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { entries: () => [][Symbol.iterator]() },
    text: async () => JSON.stringify(body),
    body: { cancel: async () => {} },
  }
}

describe('ReleaseChecker（runtime 迁移）', () => {
  let fetchCalls: string[] = []
  let routes: Route[]
  const realFetch = globalThis.fetch

  function route(url: string, respond: Route['respond']): void {
    // 覆盖语义：同 URL 后注册优先（用例内切换响应形态）
    routes = routes.filter((r) => !r.match(url))
    routes.push({ match: (u) => u === url, respond })
  }
  function routePrefix(prefix: string, respond: Route['respond']): void {
    routes = routes.filter((r) => !r.match(prefix))
    routes.push({ match: (u) => u.startsWith(prefix), respond })
  }

  // GitCode 链路不可经公共 API 构造退避（适配层 rateLimitAware 仅 github），
  // 全源退避聚合语义对齐 main 侧测试用白盒注入构造（backoffUntil Map）
  function injectBackoff(checker: ReleaseChecker, entries: Partial<Record<UpdateSource, number>>): void {
    const internals = checker as unknown as { backoffUntil: Map<UpdateSource, number> }
    for (const [source, until] of Object.entries(entries)) {
      internals.backoffUntil.set(source as UpdateSource, until as number)
    }
  }

  beforeEach(() => {
    routes = []
    fetchCalls = []
    settingsMock.updateSource = 'auto'
    errorLogMocks.logSourceSelection.mockClear()
    errorLogMocks.logSourceFailover.mockClear()
    globalThis.fetch = (async (input: unknown) => {
      const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input)
      fetchCalls.push(url)
      for (const r of routes) {
        if (r.match(url)) return r.respond(url)
      }
      throw new Error(`unrouted fetch: ${url}`)
    }) as typeof globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  const fixedOrder: UpdateSource[] = ['github', 'gitcode']
  const makeChecker = () => new ReleaseChecker({ resolveSourceOrder: async () => [...fixedOrder] })
  const countCalls = (url: string) => fetchCalls.filter((u) => u === url).length

  it('正缓存：主源胜出后非 force 二次检查零请求，force 才重新 fetch', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson()))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(GITHUB_LATEST_URL.replace('/releases/latest', '/releases/tags/'), () => jsonResponse(404, {}))
    const manifestUrl = 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/manifest.json'
    route(manifestUrl, () => jsonResponse(200, MANIFEST_JSON))

    const checker = makeChecker()
    const info1 = await checker.checkForLatestRelease('0.10.0')
    expect(info1?.version).toBe('0.11.0')
    expect(info1?.source).toBe('github')
    expect(info1?.compat?.piVersion).toBeUndefined()
    const afterFirst = fetchCalls.length
    expect(afterFirst).toBeGreaterThan(0)

    const info2 = await checker.checkForLatestRelease('0.10.0')
    expect(info2).toBe(info1)
    expect(fetchCalls.length).toBe(afterFirst)

    const info3 = await checker.checkForLatestRelease('0.10.0', { force: true })
    expect(info3?.version).toBe('0.11.0')
    expect(fetchCalls.length).toBeGreaterThan(afterFirst)
  })

  it('负缓存：全部源确认无新版 → 二次检查零请求；混合态（主源失败）不写负缓存', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    const checker = makeChecker()

    expect(await checker.checkForLatestRelease('0.10.0')).toBeNull()
    const afterFirst = fetchCalls.length
    expect(await checker.checkForLatestRelease('0.10.0')).toBeNull()
    expect(fetchCalls.length).toBe(afterFirst)

    route(GITHUB_LATEST_URL, () => {
      throw new Error('boom')
    })
    const mixed = new ReleaseChecker({ resolveSourceOrder: async () => [...fixedOrder] })
    expect(await mixed.checkForLatestRelease('0.10.0')).toBeNull()
    const afterMixed = fetchCalls.length
    expect(await mixed.checkForLatestRelease('0.10.0')).toBeNull()
    expect(fetchCalls.length).toBeGreaterThan(afterMixed)
  })

  it('403 per-source 退避：仅 github 退避不误报限流（getRateLimitedUntil=0），退避源短路零请求；全源退避返回 min', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(403, { message: 'rate limited' }))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    const checker = makeChecker()

    // github 403 记退避 + gitcode 确认无新版 → 混合态 null 不写负缓存
    expect(await checker.checkForLatestRelease('0.10.0')).toBeNull()
    const githubCalls = countCalls(GITHUB_LATEST_URL)
    expect(githubCalls).toBe(1)
    // gitcode 可用即不误报限流（全源退避语义：gitcode 无退避记录 → 0）
    expect(checker.getRateLimitedUntil()).toBe(0)

    // 退避窗内 force：github 短路零请求，gitcode 照常 fetch
    expect(await checker.checkForLatestRelease('0.10.0', { force: true })).toBeNull()
    expect(countCalls(GITHUB_LATEST_URL)).toBe(githubCalls)
    expect(countCalls(GITCODE_LATEST_URL)).toBe(2)

    // 全源退避（白盒注入）→ 返回各源截止的 min（最早解除时刻）且 > now
    const t0 = Date.now()
    injectBackoff(checker, { github: t0 + 2 * 60 * 60 * 1000, gitcode: t0 + 30 * 60 * 1000 })
    expect(checker.getRateLimitedUntil()).toBe(t0 + 30 * 60 * 1000)
    // 其一已解除 → 0（任一源可用即不报限流）
    injectBackoff(checker, { github: t0 + 2 * 60 * 60 * 1000, gitcode: t0 - 1000 })
    expect(checker.getRateLimitedUntil()).toBe(0)
  })

  it('多源降级：主源 403 记退避后次源胜出 + failover 登记；network 失败同形态', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(403, { message: 'rate limited' }))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.11.0' })))
    route(GITHUB_LATEST_URL.replace('/releases/latest', '/releases/tags/'), () => jsonResponse(404, {}))
    const gitcodeManifest = 'https://gitcode.com/qq_18433817/tai-ji/releases/download/v0.11.0/manifest.json'
    route(gitcodeManifest, () => jsonResponse(200, MANIFEST_JSON))
    const checker = makeChecker()

    const info = await checker.checkForLatestRelease('0.10.0')
    expect(info?.source).toBe('gitcode')
    expect(errorLogMocks.logSourceFailover).toHaveBeenCalledWith(
      expect.objectContaining({ segment: 'check', from: 'github', to: 'gitcode', errorCode: 'rate-limited' }),
    )
    expect(checker.getRateLimitedUntil()).toBe(0)

    route(GITHUB_LATEST_URL, () => {
      throw new Error('boom')
    })
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.11.1' })))
    const netDown = new ReleaseChecker({ resolveSourceOrder: async () => [...fixedOrder] })
    const info2 = await netDown.checkForLatestRelease('0.10.0')
    expect(info2?.source).toBe('gitcode')
    expect(errorLogMocks.logSourceFailover).toHaveBeenCalledWith(
      expect.objectContaining({ segment: 'check', from: 'github', to: 'gitcode', errorCode: 'network' }),
    )
  })

  it('防御 b/c：prerelease 与 rc 后缀 tag 归「无新版」，不触发 manifest fetch', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0-rc.1', prerelease: true })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0-rc.2' })))
    const checker = makeChecker()
    expect(await checker.checkForLatestRelease('0.10.0')).toBeNull()
    expect(fetchCalls.every((u) => !u.includes('manifest.json'))).toBe(true)
  })

  it('fetchReleaseByTag 透传：按 tag 精确查询，无此 tag（404）返回 null', async () => {
    const tagUrl = GITHUB_BY_TAG_PREFIX + 'v0.11.0'
    route(tagUrl, () => jsonResponse(200, makeReleaseJson()))
    route(GITHUB_BY_TAG_PREFIX + 'v9.9.9', () => jsonResponse(404, {}))
    const checker = makeChecker()
    expect((await checker.fetchReleaseByTag('github', 'v0.11.0'))?.version).toBe('0.11.0')
    expect(await checker.fetchReleaseByTag('github', 'v9.9.9')).toBeNull()
  })

  it('checkUpdateStatus 出口形状 = UpdateStatusSnapshotBase（latestRelease/rateLimited 对齐）', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    const checker = makeChecker()
    // 不存在的唯一目录路径（不创建不删除，零 fs 写系信号）：readPreloadedUpdateRaw
    // existsSync false → preloadedVersion null 分支，纯 mock 默认档
    const nonexistentDir = `${tmpdir()}/rtu-check-status-nonexistent-${process.pid}-${Date.now()}`
    const snapshot = await checkUpdateStatus(checker, '0.10.0', { updateDir: nonexistentDir })
    expect(Object.keys(snapshot).sort()).toEqual(['currentVersion', 'latestRelease', 'preloadedVersion', 'rateLimited'])
    expect(snapshot).toEqual({
      currentVersion: '0.10.0',
      latestRelease: null,
      preloadedVersion: null,
      rateLimited: false,
    })

    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.11.0' })))
    const available = await checkUpdateStatus(checker, '0.10.0', { force: true, updateDir: nonexistentDir })
    expect(available.latestRelease?.version).toBe('0.11.0')
    expect(available.rateLimited).toBe(false)

    const backoff = new ReleaseChecker({ resolveSourceOrder: async () => [...fixedOrder] })
    const t0 = Date.now()
    injectBackoff(backoff, { github: t0 + 2 * 60 * 60 * 1000, gitcode: t0 + 30 * 60 * 1000 })
    const limited = await checkUpdateStatus(backoff, '0.10.0', { updateDir: nonexistentDir })
    expect(limited.latestRelease).toBeNull()
    expect(limited.rateLimited).toBe(true)
  })

  it('防御 b 前移适配层：draft/prerelease 源返回 null → no-release 未确认桶；非 v 前缀新版本 tag 正常胜出', async () => {
    // runtime 侧 prerelease/draft 拦截在 fetchSourceRelease 内收尾（返回 null）——checker 只见到 null
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0', draft: true })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    const checker = makeChecker()
    expect(await checker.checkForLatestRelease('0.10.0')).toBeNull()
    expect(fetchCalls.every((u) => !u.includes('manifest.json'))).toBe(true)

    // 非 v 前缀严格 semver tag + 另一源 prerelease 拦截 → 无前缀版胜出
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: '0.12.1', draft: false })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0-rc.1', prerelease: true })))
    const info = await checker.checkForLatestRelease('0.10.0', { force: true })
    expect(info?.version).toBe('0.12.1')
  })

  it('防御 c compare 抛错（currentVersion 非法）→ 视为无新版不崩', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0' })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0' })))
    const checker = makeChecker()
    await expect(checker.checkForLatestRelease('not-a-version')).resolves.toBeNull()
  })

  it('latest 端点 500 → 适配层返回 null → failed(no-release) 未确认桶：主源失败次源胜出登记 failover', async () => {
    route(GITHUB_LATEST_URL, () => jsonResponse(500, { message: 'server error' }))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.11.0' })))
    route(GITHUB_LATEST_URL.replace('/releases/latest', '/releases/tags/'), () => jsonResponse(404, {}))
    const gitcodeManifest = 'https://gitcode.com/qq_18433817/tai-ji/releases/download/v0.11.0/manifest.json'
    route(gitcodeManifest, () => jsonResponse(200, MANIFEST_JSON))
    const checker = makeChecker()
    expect((await checker.checkForLatestRelease('0.10.0'))?.source).toBe('gitcode')
    expect(errorLogMocks.logSourceFailover).toHaveBeenCalledWith(
      expect.objectContaining({ segment: 'check', from: 'github', to: 'gitcode', errorCode: 'no-release' }),
    )
    // 次源胜出后全局正缓存写入：非 force 二次检查零联网
    const after = fetchCalls.length
    await checker.checkForLatestRelease('0.10.0')
    expect(fetchCalls.length).toBe(after)
  })

  it('GitHub manifest 撞 403 → ReleaseRateLimitedError 重建 + 记该源退避；manifest 失败不阻塞 info 返回（digest 快路径语义）', async () => {
    // manifest 直链与 assets 的 browser_download_url 同源（makeReleaseJson assets 未换版本段 → v0.11.0）
    const manifestUrl = 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/manifest.json'
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0' })))
    route(GITHUB_LATEST_URL.replace('/releases/latest', '/releases/tags/'), () => jsonResponse(404, {}))
    route(manifestUrl, () => jsonResponse(403, { message: 'rate limited' }))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    const checker = makeChecker()

    const info = await checker.checkForLatestRelease('0.10.0')
    // GitHub 路径：sha256 已有（digest）→ manifest 403 失败不阻塞，info 原样返回
    expect(info?.version).toBe('0.12.0')
    expect(info?.source).toBe('github')
    // 仅 github 在退避窗口 → 任一源可用即不报限流
    expect(checker.getRateLimitedUntil()).toBe(0)
    // force 后 github 退避短路零请求（fetch 计数不增）
    const after = fetchCalls.length
    await checker.checkForLatestRelease('0.10.0', { force: true })
    expect(countCalls(GITHUB_LATEST_URL)).toBe(1)
    expect(fetchCalls.length).toBeGreaterThan(after)
  })

  it('GitCode 胜出但 assets 无 manifest.json 且 sha256 缺失 → manifest 填充失败计源失败，混合态不写负缓存', async () => {
    const noManifestAssets = [{
      name: 'TaiJi-0.12.0-mac-arm64.dmg',
      browser_download_url: 'https://gitcode.com/x/TaiJi-0.12.0-mac-arm64.dmg',
      size: 1000,
    }]
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0', assets: noManifestAssets })))
    const checker = makeChecker()
    // github 确认无新版 + gitcode manifest 失败 → 混合态 null，负缓存不写（失败/未知不固化）
    expect(await checker.checkForLatestRelease('0.10.0')).toBeNull()
    const after = fetchCalls.length
    await checker.checkForLatestRelease('0.10.0')
    expect(fetchCalls.length).toBeGreaterThan(after)
  })

  it('GitCode manifest 成功 → sha256/size/compat 从 manifest 填充（API size 缺失时 manifest 是唯一 size 来源）', async () => {
    const gitcodeAssets = [
      { name: 'TaiJi-0.12.0-mac-arm64.dmg', browser_download_url: 'https://gitcode.com/x/dmg' },
      { name: 'manifest.json', browser_download_url: 'https://gitcode.com/x/manifest.json' },
    ]
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0', assets: gitcodeAssets })))
    route('https://gitcode.com/x/manifest.json', () => jsonResponse(200, {
      version: '0.12.0',
      assets: { 'TaiJi-0.12.0-mac-arm64.dmg': { sha256: 'b'.repeat(64), size: 2048 } },
      piVersion: '1.12.0',
    }))
    const checker = makeChecker()
    const info = await checker.checkForLatestRelease('0.10.0')
    expect(info?.source).toBe('gitcode')
    expect(info?.assets.macArm64Dmg?.sha256).toBe('b'.repeat(64))
    expect(info?.assets.macArm64Dmg?.size).toBe(2048)
    // [产品问题登记] withPiAnchor 在 manifest 无 compat 键（release.yml jq 合并产物形态：
    // 顶层只有 piVersion/piAssets/assets）时走 `typeof compat !== 'object'` 早退返回 undefined，
    // 顶层 pi 锚点被丢弃——compat?.piVersion 恒 undefined，升级前预取 pi / pi-only 分流的
    // 版本锚定失效。修复归属实现层（compat 缺失时构造 { piVersion, piAssets }），本文件按
    // 现状断言防回归漂移。
    expect(info?.compat?.piVersion).toBeUndefined()
  })

  it('manifest 网络失败 → 委托注入 proxy 在场时降级直连重试成功；直连也失败不抛（返回 null 由源归类）', async () => {
    const manifestUrl = 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/manifest.json'
    // 用例 A：带代理首试抛错 → 直连重试成功
    let callCount = 0
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0' })))
    route(GITHUB_LATEST_URL.replace('/releases/latest', '/releases/tags/'), () => jsonResponse(404, {}))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(manifestUrl, () => {
      callCount++
      if (callCount === 1) throw new Error('proxy unreachable')
      return jsonResponse(200, MANIFEST_JSON)
    })
    const checker = makeChecker()
    const info = await checker.checkForLatestRelease('0.10.0', { proxyUrl: 'http://fixture-proxy:8080' })
    expect(info?.version).toBe('0.12.0')
    expect(callCount).toBe(2)

    // 用例 B：直连重试也失败 → fetchManifest 静默 null（GitHub 不阻塞；sha256 保持 digest 值不被清）
    route(manifestUrl, () => { throw new Error('network down') })
    const checker2 = makeChecker()
    const info2 = await checker2.checkForLatestRelease('0.10.0', { force: true, proxyUrl: 'http://fixture-proxy:8080' })
    expect(info2?.version).toBe('0.12.0')
    expect(info2?.assets.macArm64Dmg?.sha256).toBe('a'.repeat(64))
  })

  it('manifest 直连重试撞 GitHub 403 → 就地记退避不 rethrow（manifest direct 通道），退避窗内源短路', async () => {
    const manifestUrl = 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/manifest.json'
    let manifestCalls = 0
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0' })))
    route(GITHUB_LATEST_URL.replace('/releases/latest', '/releases/tags/'), () => jsonResponse(404, {}))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(manifestUrl, () => {
      manifestCalls++
      if (manifestCalls === 1) throw new Error('proxy unreachable')
      return jsonResponse(403, { message: 'rate limited' })
    })
    const checker = makeChecker()
    // digest 在场 → manifest 失败不阻塞 info 返回；退避已记（github 单源 → getRateLimitedUntil 0）
    const info = await checker.checkForLatestRelease('0.10.0', { proxyUrl: 'http://fixture-proxy:8080' })
    expect(info?.version).toBe('0.12.0')
    expect(manifestCalls).toBe(2)
    // force：github 已退避短路（latest 零请求）→ 只 fetch gitcode
    const after = fetchCalls.length
    await checker.checkForLatestRelease('0.10.0', { force: true })
    expect(countCalls(GITHUB_LATEST_URL)).toBe(1)
    expect(fetchCalls.length).toBeGreaterThan(after)
  })

  it('GitCode manifest 撞 403 → 按普通失败收尾不记限流退避（签名直链拒绝 ≠ 限流），混合态 null', async () => {
    const gitcodeAssets = [
      { name: 'TaiJi-0.12.0-mac-arm64.dmg', browser_download_url: 'https://gitcode.com/x/dmg' },
      { name: 'manifest.json', browser_download_url: 'https://gitcode.com/x/manifest.json' },
    ]
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.12.0', assets: gitcodeAssets })))
    route('https://gitcode.com/x/manifest.json', () => jsonResponse(403, { message: 'forbidden' }))
    const checker = makeChecker()
    expect(await checker.checkForLatestRelease('0.10.0')).toBeNull()
    // gitcode 403 不进退避窗口：无任何退避记录 → getRateLimitedUntil 0
    expect(checker.getRateLimitedUntil()).toBe(0)
    // 负缓存未写（混合态）→ 二次检查重新联网
    const after = fetchCalls.length
    await checker.checkForLatestRelease('0.10.0')
    expect(fetchCalls.length).toBeGreaterThan(after)
  })

  it('source-selection 登记携带 auto 探测详情（getLastProbeOutcome 非 null 映射）；显式偏好路径 reason=explicit-preference', async () => {
    vi.mocked(getLastProbeOutcome).mockReturnValueOnce({
      results: { github: { reachable: true }, gitcode: { reachable: false } },
      via: 'probe',
      decidedAt: Date.now(),
    })
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.11.0' })))
    route(GITCODE_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.10.0' })))
    route(GITHUB_LATEST_URL.replace('/releases/latest', '/releases/tags/'), () => jsonResponse(404, {}))
    route('https://github.com/zhushanwen321/tai-ji/releases/download/v0.11.0/manifest.json', () => jsonResponse(200, MANIFEST_JSON))
    const checker = makeChecker()
    await checker.checkForLatestRelease('0.10.0')
    expect(errorLogMocks.logSourceSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        order: [...fixedOrder],
        winner: 'github',
        probe: {
          executed: true,
          results: [
            { source: 'github', reachable: true, basis: 'probe' },
            { source: 'gitcode', reachable: false, basis: 'probe' },
          ],
        },
      }),
    )

    settingsMock.updateSource = 'github'
    const explicit = makeChecker()
    route(GITHUB_LATEST_URL, () => jsonResponse(200, makeReleaseJson({ tag_name: 'v0.11.0' })))
    await explicit.checkForLatestRelease('0.10.0', { force: true })
    expect(errorLogMocks.logSourceSelection).toHaveBeenLastCalledWith(
      expect.objectContaining({ winner: 'github', probe: { executed: false, reason: 'explicit-preference' } }),
    )
  })
})
