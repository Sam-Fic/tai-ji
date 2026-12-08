/**
 * 守望探针共享 harness（acceptance.md 公共约定落实处）：
 *  - 自建临时数据目录（mkdtemp）与临时 agent 目录，用完按记录自行清理；
 *  - 本地 mock 额度服务（端口 0 系统分配）+ 可编程应答序列；
 *  - 数据目录写入 remote-config 覆盖（fetcher 指向本地 mock）、providers.json、
 *    secrets 凭据——基线配置不动，零外网零真实凭据；
 *  - staged CLI 产物缺失时先跑一次 node scripts/bundle-extensions.mjs（幂等）。
 *
 * 探针命令在任务仓根执行；本目录不进 vitest 默认档（真进程层，e2e-map 登记）。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── overlay 指纹（rr2-3：CLI 恒比对，直跑帧必须带同源指纹） ──────────────────

/** 与 watch-registry.canonicalJson 同一归一化（对象键递归排序）。探针侧镜像：算错
 * 时 CLI 指纹比对必然失配退出（exit 2），漂移自显为红，不会静默假绿。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** 数据段指纹（sha256 前 16 位小写 hex；与 watch-registry.overlayFingerprintOf 同基准）。 */
export function overlayFingerprintOfSection(section) {
  return createHash('sha256').update(canonicalJson(section), 'utf8').digest('hex').slice(0, 16)
}

/** 覆盖缺席/降级的哨兵指纹（watch-registry 对字面量 no-overlay 的同式哈希；rr2-3：
 * 直跑帧在不写 overlay 的场景带本值，与 CLI 时刻缺席读结论一致）。 */
export const OVERLAY_ABSENT_FINGERPRINT = createHash('sha256').update('no-overlay', 'utf8').digest('hex').slice(0, 16)

/** 仓库根（探针约定 cwd = 仓库根；脚本直跑时从位置上溯）。 */
export const REPO_ROOT = existsSync(join(process.cwd(), 'scripts', 'bundle-extensions.mjs'))
  ? process.cwd()
  : resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..')

/** staged 守望 CLI 产物路径。 */
export function stagedCliPath() {
  return join(REPO_ROOT, 'apps/electron/resources/extensions/@zhushanwen/pi-provider-aggregation/quota-watch-cli.js')
}

/** staged 产物缺失时执行一次构建（幂等；C0 同款）。 */
export async function ensureStagedCli() {
  const cli = stagedCliPath()
  if (!existsSync(cli)) {
    await new Promise((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts/bundle-extensions.mjs')], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
      })
      child.on('exit', (code) => (code === 0 ? resolveExit() : rejectExit(new Error(`bundle-extensions.mjs exited ${code}`))))
    })
  }
  if (!existsSync(cli)) throw new Error('quota-watch-cli.js still missing after bundle')
  return cli
}

/**
 * 可编程 mock 额度服务：responses 为应答序列（逐次出队；耗尽后重复最后一项）。
 * 元素形态：{ status?, body, delayMs? }——body 直接序列化为 JSON；status 缺省 200；
 * delayMs 为应答前挂起毫秒数（构造「查询在途」窗口，如 terminated-early 场景）。
 * 引擎声明式 fetcher 读取路径见 mockFetcherConfig。
 */
export async function startMockQuotaServer(responses) {
  let cursor = 0
  const requests = []
  const server = createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      requests.push({ url: req.url, at: Date.now() })
      const item = responses[Math.min(cursor, responses.length - 1)]
      cursor += 1
      const respond = () => {
        const body = typeof item.body === 'string' ? item.body : JSON.stringify(item.body)
        res.writeHead(item.status ?? 200, { 'content-type': 'application/json' })
        res.end(body)
      }
      if (item.delayMs !== undefined && item.delayMs > 0) setTimeout(respond, item.delayMs)
      else respond()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    port,
    requests,
    close: () => new Promise((r) => server.close(r)),
  }
}

export const WATCH_PROVIDER_ID = 'e2e-quota-provider'
export const WATCH_FETCHER_ID = 'e2e-mock-quota'

/** opendesign provider id（手写 fetcher 场景守望对象；quota.fetcher 显式指向注册表 id）。 */
export const OPENDESIGN_PROVIDER_ID = 'e2e-opendesign-provider'
export const OPENDESIGN_FETCHER_ID = 'opendesign'

/** 声明式 fetcher 配置（engine guard 可过的最小面；pct direct / resetSec relativeMs）。 */
export function mockFetcherConfig(port) {
  return {
    label: 'E2E Mock Quota',
    auth: ['api-key'],
    credential: 'bearer',
    requests: [{ name: 'main', url: `http://127.0.0.1:${port}/quota` }],
    windows: [
      {
        slot: 'fiveHour',
        pct: { path: 'data.pct', via: 'direct' },
        resetSec: { path: 'data.resetMs', mode: 'relativeMs' },
      },
    ],
  }
}

/** 5h 窗口应答体（pct = 已用百分比；resetMs = 距重置毫秒，引擎 relativeMs 折秒）。 */
export function windowBody(pct, resetMs) {
  return { data: { pct, resetMs } }
}

/**
 * opendesign coding-plan-usage 应答体（窗口数组按 durationSeconds 取值：18000 = 5h、
 * 604800 = 7d；credits 以字符串数值下发，resetsAt 给将来 ISO 时刻——acceptance 公共
 * 约定「按 opendesign 的响应形态应答」）。pct = used/limit 换算基数 100。
 */
export function opendesignBody(pct, resetSec) {
  const used = pct
  const limit = 100
  const iso = (sec) => new Date(Date.now() + sec * 1000).toISOString()
  return {
    windows: [
      { durationSeconds: 18000, usedCredits: String(used), limitCredits: String(limit), remainingCredits: String(limit - used), resetsAt: iso(resetSec) },
      { durationSeconds: 604800, usedCredits: String(used), limitCredits: String(limit), remainingCredits: String(limit - used), resetsAt: iso(7 * 86400) },
    ],
  }
}

/**
 * 隔离数据目录全套预置：mkdtemp 根 + agent 子目录 + providers.json（含守望 provider
 * 的 quota 配置）+ secrets 专属 Key + remote-config/quota-fetchers.json 覆盖。
 * 短间隔经 env 注入位（quota-watch-constants.ts TAIJI_QUOTA_WATCH_*），由 spawnEnv 统一携带。
 */
export function setupWatchDataDir(mockPort, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'quota-watch-e2e-'))
  const agentDir = join(dataDir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  mkdirSync(join(dataDir, 'secrets'), { recursive: true })
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  writeFileSync(join(agentDir, 'config', 'providers.json'), JSON.stringify({
    version: 1,
    providers: {
      [WATCH_PROVIDER_ID]: {
        quota: {
          enabled: true,
          fetcher: WATCH_FETCHER_ID,
          credentialSource: 'exclusive',
          apiKeySet: true,
        },
      },
    },
  }, null, 2))
  writeFileSync(join(dataDir, 'secrets', `${WATCH_PROVIDER_ID}-apikey.txt`), 'e2e-mock-key\n')
  // pi 启动需要「有可用模型」才能受理 prompt（命令执行本身零模型轮）——离线假 provider
  //（baseUrl 不指向任何在监听端口；命令链路不发 LLM 请求），verify-provider-live-sync 同款
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      'e2e-base': {
        name: 'E2E Base Provider',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:9/e2e-unbound',
        models: [{ id: 'e2e-base-1', name: 'E2E Base One' }],
      },
    },
  }, null, 2))
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ 'e2e-base': { type: 'api_key', key: 'sk-e2e-fake' } }, null, 2))
  const fetchers = overrides.fetcher !== undefined ? overrides.fetcher : mockFetcherConfig(mockPort)
  writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
    version: 1,
    fetchers: { [WATCH_FETCHER_ID]: fetchers },
  }, null, 2))
  return { dataDir, agentDir }
}

/**
 * CLI 直跑场景的注册表数据源（新帧形态 fetcherId+dataDir）：mkdtemp 数据根 +
 * remote-config/quota-fetchers.json 裸表覆盖（声明式 mock fetcher 指向本地 mock 服务）。
 * skipOverlay = true 时不写覆盖文件（手写 opendesign 常驻注册表，顺带覆盖「overlay
 * 缺失回退纯基线」的直跑面）。返回 section = 写入的数据段（skipOverlay 时 null），
 * 供调用方按 rr2-3 语义装配帧指纹。帧的 stateDir 由调用方另建（与 dataDir 解耦：CLI
 * 按 stateDir 落结果文件、按 dataDir 读 overlay）。
 */
export function setupCliDataDir(mockPort, { fetcherId = WATCH_FETCHER_ID, fetcherConfig = null, skipOverlay = false } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'quota-watch-cli-data-'))
  let section = null
  if (!skipOverlay) {
    section = { version: 1, fetchers: { [fetcherId]: fetcherConfig ?? mockFetcherConfig(mockPort) } }
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify(section, null, 2))
  }
  return { dataDir, section, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) }
}

/**
 * opendesign provider 场景隔离数据目录（真实 pi 进程链路；新帧形态下守望按注册表
 * id 'opendesign' 取手写实现）：providers.json quota 显式 fetcher=opendesign +
 * params.workspaceUrl 指向本地 mock + secrets 专属 Cookie 文件。mock 预置数据形态
 * 见 acceptance 公共约定（窗口数组 / credits 字符串 / resetsAt ISO）。
 */
export function setupOpendesignWatchDataDir(mockPort, overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'quota-watch-opendesign-e2e-'))
  const agentDir = join(dataDir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  mkdirSync(join(dataDir, 'secrets'), { recursive: true })
  writeFileSync(join(agentDir, 'config', 'providers.json'), JSON.stringify({
    version: 1,
    providers: {
      [OPENDESIGN_PROVIDER_ID]: {
        quota: {
          enabled: true,
          fetcher: OPENDESIGN_FETCHER_ID,
          cookieSet: true,
          params: { workspaceUrl: `http://127.0.0.1:${mockPort}/opendesign` },
        },
      },
    },
  }, null, 2))
  writeFileSync(join(dataDir, 'secrets', `${OPENDESIGN_PROVIDER_ID}-cookie.txt`), 'e2e-fake-cookie=1; session=e2e\n')
  // pi 启动需要「有可用模型」才能受理 prompt（命令执行本身零模型轮）——离线假 provider
  //（与 setupWatchDataDir 同款）
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      'e2e-base': {
        name: 'E2E Base Provider', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/e2e-unbound',
        models: [{ id: 'e2e-base-1', name: 'E2E Base One' }],
      },
    },
  }, null, 2))
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ 'e2e-base': { type: 'api_key', key: 'sk-e2e-fake' } }, null, 2))
  if (overrides.overlay !== false) {
    mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
    writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
      version: 1,
      fetchers: {},
    }, null, 2))
  }
  return { dataDir, agentDir }
}

// ── 路由场景 fixture（B-route：R1-R5；路由配置域 + 模型目录 + 额度缓存） ──────────

/** 路由成员 provider id 全集（R 场景三端点）。 */
export const ROUTE_PROVIDER_IDS = ['prov-a', 'prov-b', 'prov-c']

/** 路由成员 model id（provider → model 一对一）。 */
export const ROUTE_MODEL_IDS = { 'prov-a': 'ma-1', 'prov-b': 'mb-1', 'prov-c': 'mc-1' }

/**
 * 路由场景隔离数据目录：providers.json（providers quota 域 + routes 路由域）、
 * models.json（e2e-base 离线假 provider + 路由成员 provider——模型目录解析面）、
 * auth.json（可 set_model 的 provider 集）、secrets 专属 Key、remote-config 覆盖、
 * quota-cache.json（路由求值的新鲜快照输入）。
 *
 * @param opts.routes routes 域条目数组（AggregationRoute 形态；缺省无路由域）
 * @param opts.quotaPct providerId → 首窗口已用百分比（缺省全 40 = 剩余充足）
 * @param opts.writeAuth false = 不写 auth.json（R4 无模型场景：configuredProviders 空 →
 *   初始模型 undefined——model-runtime available 快照按已配置 provider 过滤）
 */
export function setupRouteWatchDataDir(mockPort, opts = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'quota-watch-route-e2e-'))
  const agentDir = join(dataDir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  mkdirSync(join(dataDir, 'secrets'), { recursive: true })
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  const providerIds = opts.providerIds ?? ROUTE_PROVIDER_IDS
  const providers = {}
  // quota 形态可按 provider 定制（unresolved 扩展子情形：无 quota 配置 / 已停用 /
  // 指向注册表外 fetcher 名）；null = 不写 quota 域；缺省 = 可守望配置。
  const quotaFor = opts.quotaFor ?? (() => ({
    enabled: true, fetcher: WATCH_FETCHER_ID, credentialSource: 'exclusive', apiKeySet: true,
  }))
  for (const id of providerIds) {
    const quota = quotaFor(id)
    providers[id] = quota === null ? {} : { quota }
  }
  const extrasFile = { version: 1, providers }
  if (opts.routes !== undefined) extrasFile.routes = { version: 1, routes: opts.routes }
  writeFileSync(join(agentDir, 'config', 'providers.json'), JSON.stringify(extrasFile, null, 2))
  // pi 启动需要「有可用模型」才能受理 prompt（命令执行零模型轮）；e2e-base 是离线假
  // provider（baseUrl 不指向任何在监听端口）——与 setupWatchDataDir 同款
  const modelsProviders = {
    'e2e-base': {
      name: 'E2E Base Provider', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/e2e-unbound',
      models: [{ id: 'e2e-base-1', name: 'E2E Base One' }],
    },
  }
  for (const id of providerIds) {
    modelsProviders[id] = {
      name: `Route ${id}`, api: 'openai-completions', baseUrl: `http://127.0.0.1:9/${id}`,
      models: [{ id: ROUTE_MODEL_IDS[id], name: `Route ${id} model` }],
    }
  }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: modelsProviders }, null, 2))
  if (opts.writeAuth !== false) {
    const auth = { 'e2e-base': { type: 'api_key', key: 'sk-e2e-fake' } }
    for (const id of providerIds) auth[id] = { type: 'api_key', key: `sk-${id}` }
    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify(auth, null, 2))
  }
  for (const id of providerIds) {
    writeFileSync(join(dataDir, 'secrets', `${id}-apikey.txt`), `e2e-mock-key-${id}\n`)
  }
  writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
    version: 1,
    fetchers: { [WATCH_FETCHER_ID]: mockFetcherConfig(mockPort) },
  }, null, 2))
  // 路由求值的额度输入（quota-cache.json；新鲜快照：lastFetchAt = 现在、resetSec 远期）
  const quotaPct = opts.quotaPct ?? {}
  const cacheProviders = {}
  for (const id of providerIds) {
    cacheProviders[id] = {
      lastFetchAt: Date.now(),
      data: { wins: [{ pct: quotaPct[id] ?? 40, resetSec: 3600 }] },
    }
  }
  writeFileSync(join(dataDir, 'quota-cache.json'), JSON.stringify({ providers: cacheProviders }, null, 2))
  return { dataDir, agentDir }
}

/** 探针 spawn env（短间隔注入位 + 数据目录两键，与 taiji 托管形态同值语义）。 */
export function watchEnv(dataDir, extra = {}) {
  return {
    TAIJI_QUOTA_WATCH_POLL_INTERVAL_MS: '250',
    TAIJI_QUOTA_WATCH_RESET_BUFFER_MS: '300',
    TAIJI_QUOTA_WATCH_MIN_LEAD_MS: '1000',
    ...extra,
    TAIJI_AGENT_DATA_DIR: dataDir,
    PI_CODING_AGENT_DIR: join(dataDir, 'agent'),
  }
}

/** 条件等待（探针断言基建；ADR-0190 白名单第五项 e2e 断言语义超时）。 */
export async function waitFor(predicate, timeoutMs, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`)
}

/** 断言（失败即 exit 1，消息带期望 vs 实际）。 */
export function assertContains(label, haystack, needle) {
  if (!String(haystack).includes(needle)) {
    console.error(`[e2e] FAIL ${label}: expected to contain "${needle}"`)
    console.error(String(haystack).slice(0, 2000))
    process.exit(1)
  }
  console.log(`[e2e] ok ${label}: contains ${needle}`)
}

