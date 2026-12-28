// C-RTU-1 探针：runtime update 检查域多源行为断言（node 直跑）。
//
// 覆盖（layers.mjs l1-update-check goal / C-RTU-1）：
//   1. 主源新版本 → checkUpdateStatus 出口形状 = l0 status payload
//      （UpdateStatusSnapshotBase 四字段：currentVersion/latestRelease/preloadedVersion/rateLimited）
//      且 15min 正缓存命中（同一源二次检查零请求，fixture 计数前后对比，真实墙钟不等待）
//   2. 主源 403 → per-source 2h 退避生效（退避窗内该源零请求，force 绕过正缓存仍短路），
//      次源降级胜出；gitcode 403 按普通失败收尾不误记退避（等价语义保持）
//   3. 全部源不可用 → 出口显式状态（latestRelease=null + rateLimited=false），不抛未捕获
//
// 确定性：fixture server 自建自关（listen(0) 随机端口），真实域 URL 经 fetch 包装路由到
// fixture（镜像真实 API 响应形态），零外部网络；TAIJI_AGENT_DATA_DIR 指向 mkdtemp
// 自建自清理（update-settings 读缺省 auto，proxy-config 无文件 → 直连）。
import { register } from 'tsx/esm/api'
register()

import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, checkEq, finish } from './_assert.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'rtu-check-probe-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir

const { ReleaseChecker } = await import('../../packages/runtime/src/services/update/check/release-checker.ts')
const { checkUpdateStatus } = await import('../../packages/runtime/src/services/update/check/check-status.ts')

// ── fixture 双源（镜像真实 API 响应形态，计数承载缓存/退避断言） ──
const GITHUB_LATEST_PATH = '/github/latest'
const GITCODE_LATEST_PATH = '/gitcode/latest'
const hits = { [GITHUB_LATEST_PATH]: 0, [GITCODE_LATEST_PATH]: 0 }

function releaseJson(tag, { digest = 'a'.repeat(64) } = {}) {
  return {
    tag_name: tag,
    prerelease: false,
    draft: false,
    body: 'probe notes',
    published_at: '2026-12-28T00:00:00Z',
    html_url: 'https://github.com/zhushanwen321/tai-ji/releases/tag/' + tag,
    assets: [
      {
        name: `TaiJi-${tag.slice(1)}-mac-arm64.dmg`,
        browser_download_url: `https://github.com/zhushanwen321/tai-ji/releases/download/${tag}/TaiJi-${tag.slice(1)}-mac-arm64.dmg`,
        size: 1024,
        digest: 'sha256:' + digest,
      },
    ],
  }
}

// fixture 状态（用例内切换响应形态）
const fixture = {
  github: () => ({ status: 200, body: releaseJson('v0.11.0') }),
  gitcode: () => ({ status: 200, body: releaseJson('v0.10.0') }),
}

const server = http.createServer((req, res) => {
  const path = req.url?.split('?')[0]
  if (path !== GITHUB_LATEST_PATH && path !== GITCODE_LATEST_PATH) {
    res.writeHead(404)
    res.end()
    return
  }
  hits[path] += 1
  const respond = path === GITHUB_LATEST_PATH ? fixture.github : fixture.gitcode
  const { status, body } = respond()
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

// 真实域 URL → fixture 路由（undici 引擎消费全局 fetch，包装即可拦截，零外部网络）
const GITHUB_LATEST_URL = 'https://api.github.com/repos/zhushanwen321/tai-ji/releases/latest'
const GITCODE_LATEST_URL = 'https://api.gitcode.com/api/v5/repos/qq_18433817/tai-ji/releases/latest'
const realFetch = globalThis.fetch
globalThis.fetch = (async (input) => {
  const url = typeof input === 'string' ? input : String(input?.url ?? input)
  const path = url === GITHUB_LATEST_URL ? GITHUB_LATEST_PATH
    : url === GITCODE_LATEST_URL ? GITCODE_LATEST_PATH
    : null
  if (path === null) throw new Error(`probe fetch unrouted: ${url}`)
  const res = await realFetch(`http://127.0.0.1:${port}${path}`)
  const body = await res.text()
  return { ok: res.ok, status: res.status, headers: { entries: () => [][Symbol.iterator]() }, text: async () => body, body: { cancel: async () => {} } }
})

const fixedOrder = ['github', 'gitcode']
const makeChecker = () => new ReleaseChecker({ resolveSourceOrder: async () => [...fixedOrder] })

try {
  // ── 场景 1：主源新版本 → 形状 = l0 status payload + 15min 正缓存命中（计数对比）──
  const checkerA = makeChecker()
  const s1 = await checkUpdateStatus(checkerA, '0.10.0')
  checkEq('出口字段集 = UpdateStatusSnapshotBase 四字段', Object.keys(s1).sort().join(','), 'currentVersion,latestRelease,preloadedVersion,rateLimited')
  checkEq('出口 currentVersion 透传', s1.currentVersion, '0.10.0')
  checkEq('主源新版本胜出（latestRelease.version）', s1.latestRelease?.version, '0.11.0')
  checkEq('胜出源标记 github', s1.latestRelease?.source, 'github')
  checkEq('无新版前 rateLimited=false', s1.rateLimited, false)
  checkEq('无预下载在场 preloadedVersion=null', s1.preloadedVersion, null)
  const githubHitsAfterFirst = hits[GITHUB_LATEST_PATH]
  checkEq('首轮主源恰 1 次请求', githubHitsAfterFirst, 1)

  const s2 = await checkUpdateStatus(checkerA, '0.10.0')
  checkEq('二次检查命中正缓存返回同版', s2.latestRelease?.version, '0.11.0')
  checkEq('15min 正缓存命中（二次检查零请求）', hits[GITHUB_LATEST_PATH], githubHitsAfterFirst)

  // ── 场景 2：主源 403 → per-source 2h 退避（退避窗内该源零请求）+ 次源降级胜出 ──
  fixture.github = () => ({ status: 403, body: { message: 'rate limited' } })
  fixture.gitcode = () => ({ status: 200, body: releaseJson('v0.11.1') })
  const checkerB = makeChecker()
  const r1 = await checkerB.checkForLatestRelease('0.10.0')
  checkEq('403 退避后次源降级胜出', r1?.source, 'gitcode')
  const githubHitsBeforeForce = hits[GITHUB_LATEST_PATH]
  const gitcodeHitsBeforeForce = hits[GITCODE_LATEST_PATH]
  const r2 = await checkerB.checkForLatestRelease('0.10.0', { force: true })
  checkEq('force 绕过正缓存后次源仍胜出', r2?.source, 'gitcode')
  checkEq('退避窗内主源零请求（per-source 退避生效）', hits[GITHUB_LATEST_PATH], githubHitsBeforeForce)
  checkEq('非退避源照常请求（计数 +1）', hits[GITCODE_LATEST_PATH], gitcodeHitsBeforeForce + 1)
  checkEq('仅 github 退避时 getRateLimitedUntil=0（gitcode 可用不误报限流）', checkerB.getRateLimitedUntil(), 0)

  // gitcode 403 按普通失败收尾，不误记退避（等价语义保持）
  fixture.github = () => ({ status: 200, body: releaseJson('v0.10.0') })
  fixture.gitcode = () => ({ status: 429, body: { message: 'too many' } })
  const checkerC = makeChecker()
  check('gitcode 403/429 混合态 → null 不写负缓存', (await checkerC.checkForLatestRelease('0.10.0')) === null)
  const gitcodeHitsC = hits[GITCODE_LATEST_PATH]
  await checkerC.checkForLatestRelease('0.10.0', { force: true })
  checkEq('gitcode 未记退避（退避窗语义外，force 仍被请求）', hits[GITCODE_LATEST_PATH], gitcodeHitsC + 1)
  checkEq('gitcode 429 不误报限流', checkerC.getRateLimitedUntil(), 0)

  // ── 场景 3：全部源不可用 → 显式错误状态不抛未捕获 ──
  fixture.github = () => ({ status: 500, body: { message: 'server error' } })
  fixture.gitcode = () => ({ status: 500, body: { message: 'server error' } })
  const checkerD = makeChecker()
  let explicit = null
  try {
    explicit = await checkUpdateStatus(checkerD, '0.10.0')
  } catch (err) {
    check(`全部源不可用不应抛未捕获（抛了 ${err}）`, false)
  }
  checkEq('全源不可用出口 latestRelease=null（显式状态）', explicit?.latestRelease ?? null, null)
  checkEq('500 非限流信号 rateLimited=false', explicit?.rateLimited, false)
  checkEq('全源失败不写正缓存（出口非缓存值）', explicit?.currentVersion, '0.10.0')

  finish()
} finally {
  globalThis.fetch = realFetch
  server.close()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
// undici 全局 keep-alive 连接的 keepAliveTimeout（4s）会拖住进程退出，探针收尾显式退出
process.exit(0)
