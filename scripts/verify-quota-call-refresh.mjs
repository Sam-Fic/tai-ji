#!/usr/bin/env node
/**
 * verify-quota-call-refresh.mjs —— quota-call-refresh 真机验收探针（e2e 资产 E2E-QCR-01）。
 *
 * 验收规格 = docs/quota-call-refresh/acceptance.md；装配规格 = 同目录 api.md「命令」节。
 * 每个 scenario 自建 mock-http 隔离实例（零 token）+ 自建 quota 计数 HTTP 面 + fetcher
 * 配置预置 + 阈值直写，doctor 就绪后经 CDP + WS RPC 驱动，断言读 mock 端点计数 / 浮层
 * DOM / 磁盘 / runtime 日志四类对外可观察事实；退出码 0 = 通过，非 0 = 失败并打印期望 vs 实际。
 *
 * scenario（分发表在文件尾部 SCENARIOS）：
 *   main-path                  T1：3 条消息过阈值 3 → 端点命中 0→1 + 浮层条目数据刷新
 *   main-path-disabled-provider T2：provider 不开 quota.enabled，5 条消息 → 零命中零 store 写
 *   replay-dedup               T7：阈值 10000/2 两阶段 + CDP 重载触发 ring 回放 → 增量 0 / ≤1
 *   threshold-transition       T5：50→3 已计 2 条再发 1 条触发归零；3→100 已计 5 条再发 10 条不触发
 *   threshold-persistence      T6：RPC 设 7 → 落盘内容 + UsagePage 输入框 + 重载后仍 7
 *   threshold-file-edit        B5：外部手改 9 → 重载生效 9；写坏文件 → 回落 50 + corrupted
 *   engine-path                T3：孙进程 18 轮子演员请求 → 引擎端点按生效模型命中
 *   engine-attribution         T4：双 provider 双孙进程 → 各自端点命中互不串
 *   engine-hot-switch-attribution B2：在途热切后 C 恰 1 命中 / 降级 spawn 归因即正确
 *   concurrent-dedup           B3：并发重复计数 → 端点不重查（pending 复用）
 *   aggregation-skip           B1：聚合路由虚拟键显式跳过 → 零命中
 *   concurrent-dedup           B3：两会话同 provider 同时过阈值 + 连续帧跨越 fetch 在途期 → 端点 1 次
 *   aggregation-skip           B1：装配 providers.json routes，会话走虚拟键 aggregation/<routeId> → 零命中
 *
 * 装配三步（skill 库不提供，探针自建；依据 = d2-cluster2 环境核实报告）：
 *   ① quota 计数端点不搭在 mock LLM server 上——createMockLlm 只服务 /chat/completions，
 *      余者 404，故另起 node:http 服务按 /quota/<provider> 计数；
 *   ② fetcher 配置注入 = 预置 <dataDir>/remote-config/quota-fetchers.json（envelope
 *      {version:1, checkedAt:<近期>, data:{version:1, fetchers:{…}}}，guard 要求
 *      label/auth/credential/requests/windows 俱全）。**依赖 4h 节流窗**：runtime 启动
 *      30s 后有一次远程拉取（index.ts REMOTE_CONFIG_STARTUP_DELAY_MS），成功即整文件覆写，
 *      自定义 fetcher 消失 → quota 显式失败（getFetcherForProvider 得 null → 出口①静默
 *      返回缓存，连 HTTP 都不发，表现为「端点零命中」而非报错）。故启动前先写一份
 *      fetchers 为空的同 envelope（checkedAt = 写入时刻）把节流窗占住，启动拉取被节流；
 *      需要 fetcher 生效时再覆写（mtime 变化 → 读侧重载，loadRemoteConfig 无缓存副本）。
 *   ③ provider quota 开关 = 预置 <agentDir>/config/providers.json extras（mockllm 的
 *      quota:{enabled, fetcher}）；须在 renderer 首连前落盘——renderer 的 provider 快照来自
 *      sendInitialState 首推，晚写不广播则浮层清单与 monitor 的 enabled 过滤都拿不到。
 *
 * runner 实现在 verify-taiji 技能侧（.agents/skills/verify-taiji/scripts/lib/），本脚本经
 * worktree 顶层 `.agents -> ../.agents` symlink 委托调用（同 scripts/perf-probes/vp/vp.mjs
 * 的仓内稳定入口先例），不在本文件复制第二份实例/CDP/协议实现。
 *
 * 运行：node scripts/verify-quota-call-refresh.mjs <scenario>（仓库根为 cwd，单 scenario
 * 约 2-5 分钟；独占 dev-instance 资源，同 worktree 不可并行两个 scenario）。
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ── 路径 ────────────────────────────────────────────────────────────────
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RUN_DIR = path.join(REPO, '.run', 'tree-plant', 'quota-call-refresh')
const SKILL_LIB = path.resolve(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'instance.mjs')

// ── 装配常量 ────────────────────────────────────────────────────────────
/** provider A = 主会话（trunk 三 scenario 亦单用这一个）。 */
const PROVIDER_ID = 'mockllm'
/** provider B = 孙进程派发显式指定（T4 / B2；探针二次装配，launch 前写 models.json）。 */
const PROVIDER_ID_B = 'mockllm-b'
/** provider C = 在途热切目标（B2；探针二次装配）。 */
const PROVIDER_ID_C = 'mockllm-c'
const MAIN_MODEL = 'mock-1'
const SUB_MODEL = 'mock-sub-a'
const SUB_MODEL_B = 'mock-sub-b'
const SUB_MODEL_C = 'mock-sub-c'
const MODEL_REF = `${PROVIDER_ID}/${MAIN_MODEL}`
const SUB_REF = `${PROVIDER_ID}/${SUB_MODEL}`
const SUB_REF_B = `${PROVIDER_ID_B}/${SUB_MODEL_B}`
const SUB_REF_C = `${PROVIDER_ID_C}/${SUB_MODEL_C}`
/**
 * 分路径计数 fetcher id（providers.json extras.quota.fetcher 引用它；id 是持久化契约，只增不改名）。
 * 每 provider 一条：fetcher 的 requests url 指向计数端点的 /quota/<providerId>，于是「哪个
 * provider 被刷」由端点路径直接可读——T4 / B2 的归因断言面。
 */
const fetcherIdFor = (providerId) => `verify-quota-counter-${providerId}`
/** mock 端点返回的用量百分比（浮层 DOM 断言的可见锚点）。 */
const QUOTA_PCT = 42
/** mock 端点返回的重置剩余秒数（epochSecOrMs 模式，秒级戳 < 1e11）。 */
const QUOTA_RESET_SEC = 3600
/**
 * 阈值缺省值（B5 损坏回落断言的期望值）。
 *
 * SSOT = packages/shared/src/quota-call-refresh.ts 的 QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT
 * （shared 出口是 TS 源码，探针是裸 node ESM 无法 import，故本地镜像 + 注释指源；该值是
 * 「文件缺失/损坏时的对外可观察行为」，探针断言它即守住契约）。
 */
const THRESHOLD_DEFAULT = 50

// ── 超时常量 ────────────────────────────────────────────────────────────
const READY_TIMEOUT_MS = 180_000
const TURN_TIMEOUT_MS = 180_000
const DOM_TIMEOUT_MS = 30_000
const REPLAY_EVIDENCE_TIMEOUT_MS = 120_000
const POLL_INTERVAL_MS = 300
/** CDP 重载后等 renderer 重启完成（会话列表回到侧栏）的轮询上限。 */
const REBOOT_TIMEOUT_MS = 90_000
/** 引擎侧计数事件的落定等待（孙进程终态 → tee 帧 → monitor → RPC → HTTP）上限。 */
const QUOTA_SETTLE_TIMEOUT_MS = 120_000
/** 孙进程 record 终态等待上限（mock 轮次多轮串行，B2 有 ~20 轮节流轮次）。 */
const SUBAGENT_TERMINAL_TIMEOUT_MS = 300_000

// ── 断言失败（带期望 vs 实际，main 统一打印）─────────────────────────────
class AssertionFailure extends Error {
  constructor(label, expected, actual) {
    super(`${label}：期望 ${expected}，实际 ${actual}`)
    this.name = 'AssertionFailure'
    this.label = label
    this.expected = expected
    this.actual = actual
  }
}

const out = (...parts) => process.stdout.write(`${parts.join(' ')}\n`)
const diag = (...parts) => process.stderr.write(`[qcr] ${parts.join(' ')}\n`)

/** 契约行（acceptance 的 contains 串原样落 stdout）。 */
const contract = (key, value) => out(`${key}=${value}`)

function assertThat(label, ok, expected, actual) {
  if (ok) {
    diag(`PASS ${label}`)
    return true
  }
  throw new AssertionFailure(label, expected, actual)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ── ① quota 计数 HTTP 面 ────────────────────────────────────────────────
/**
 * 自建计数端点（node:http，与 mock LLM server 分离）。
 * GET /quota/<provider> → 可被 declarative fetcher 解析的额度 JSON；每次请求记账
 * （时间 + 路径），计数器对象前后取值即 acceptance 的「同一对象前后取值」。
 *
 * 分路径计数 = 多 provider 归因断言面（T4 / B2）：三个 provider 各一条 fetcher，url 分别
 * 指向 /quota/<provider>，于是「刷新打到哪个 provider」无需读内部状态、由端点路径直读。
 *
 * @param delayMs 响应延迟（B3 用）：把 fetch 的在途窗口拉长到可驱动跨度，使「第二触发点
 *   落在在途期」成为确定性事实而非竞态赌博。必须 < 8000ms（declarative-fetch 的
 *   REQUEST_TIMEOUT_MS，超时即 network 失败态）。
 */
function createQuotaCounter({ delayMs = 0 } = {}) {
  const hits = []
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    req.on('error', () => {
      /* 客户端提前断开：计数已记账，不补写响应 */
    })
    req.on('end', () => {
      hits.push({ at: Date.now(), url, method: req.method ?? 'GET' })
      const respond = () => {
        try {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              pct: QUOTA_PCT,
              resetSec: Math.floor(Date.now() / 1000) + QUOTA_RESET_SEC,
            }),
          )
        } catch {
          /* 连接已断（超时/客户端放弃）：计数已记账，补写失败不影响断言 */
        }
      }
      if (delayMs > 0) setTimeout(respond, delayMs)
      else respond()
    })
    req.resume()
  })
  return {
    hits,
    get port() {
      const address = server.address()
      return typeof address === 'object' && address !== null ? address.port : 0
    },
    count() {
      return hits.length
    },
    /** 指定 provider 路径的命中次数（T4 / B2 归因断言）。 */
    countFor(providerId) {
      return this.hitsFor(providerId).length
    },
    hitsFor(providerId) {
      const prefix = `/quota/${providerId}`
      return hits.filter((h) => h.url.split('?')[0] === prefix)
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

// ── ② fetcher 配置注入 ──────────────────────────────────────────────────
/** 自定义 declarative fetcher（url 指向 ① 的计数端点；guard 必填字段俱全）。 */
function fetcherConfig(counter, providerId) {
  return {
    label: `Verify Quota Counter (${providerId})`,
    auth: ['api-key'],
    credential: 'bearer',
    requests: [{ name: 'main', url: `http://127.0.0.1:${counter.port}/quota/${providerId}` }],
    windows: [
      {
        slot: 'fiveHour',
        pct: { path: 'pct', via: 'direct' },
        resetSec: { path: 'resetSec', mode: 'epochSecOrMs' },
      },
    ],
  }
}

/** remote-config 缓存 envelope（checkedAt = 写入时刻，占住 4h 节流窗）。 */
function remoteEnvelope(fetchers) {
  return { version: 1, checkedAt: Date.now(), data: { version: 1, fetchers } }
}

function writeRemoteFetcherCache(dataDir, fetchers) {
  const file = path.join(dataDir, 'remote-config', 'quota-fetchers.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(remoteEnvelope(fetchers), null, 2)}\n`, 'utf-8')
  return file
}

// ── ③ provider quota 开关 + 阈值配置 + 多 provider 二次装配 ──────────────
/**
 * 预置 taiji 扩展域 extras（pi 不扫描 agent/config/ 子目录，无冲突）。
 *
 * quotaByProvider = { providerId: { enabled } }：fetcher id 由 {@link fetcherIdFor} 派生
 * （分路径计数，见 fetcherConfig）。不写 scopedModels——空白名单 = 不过滤（模板自带的
 * scopedModels 会把 mock provider 全部滤出 model.list）。
 *
 * routes（B1 用）：providers.json 顶层 routes 键 = 聚合路由配置域（契约 =
 * packages/extension-protocol/src/aggregation.ts 的 AggregationRoutesFile：外层
 * `{version:1, routes:[...]}`，与 providers 键平级）。pi-provider-aggregation 扩展是
 * mandatory builtin（实例恒载），工厂期同步读该段并 registerVirtualModel，于是
 * `aggregation/<routeId>` 成为可切模型。
 *
 * @param routes AggregationRoute[]（省略 = 不写 routes 键）
 */
function writeProviderExtras(dataDir, quotaByProvider, routes) {
  const file = path.join(dataDir, 'agent', 'config', 'providers.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const providers = {}
  for (const [providerId, quota] of Object.entries(quotaByProvider)) {
    providers[providerId] = { quota: { enabled: quota.enabled, fetcher: fetcherIdFor(providerId) } }
  }
  const payload = { version: 1, providers }
  if (routes) payload.routes = { version: 1, routes }
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8')
  return file
}

/** 读 JSON（不存在 / 坏 JSON → fallback；与 ensureLlm 的合并式装配同口径）。 */
function readJsonOr(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (parsed && typeof parsed === 'object') return parsed
  } catch {
    /* 不存在 / 坏 JSON：以 fallback 起 */
  }
  return fallback
}

/**
 * 多 provider 二次装配（T4 / B2）：往 models.json 追加 provider 条目。
 *
 * 必须在 launch 之前：renderer 首连（sendInitialState）时的 provider 快照来自
 * configService.listProviders() 的读盘值，晚写不广播则 monitor 的 quota.enabled 过滤拿不到
 * 新 provider（表现为「计数被静默跳过」而非报错）。mock server 端口由探针预占
 * （{@link reservePort}）故 baseUrl 在 ensureLlm 起服务前已可写。
 */
function writeExtraProviders(dataDir, baseUrl, extraProviders) {
  const file = path.join(dataDir, 'agent', 'models.json')
  const models = readJsonOr(file, { providers: {} })
  if (!models.providers || typeof models.providers !== 'object') models.providers = {}
  for (const provider of extraProviders) {
    models.providers[provider.id] = {
      name: `Mock LLM (${provider.id})`,
      api: 'openai-completions',
      baseUrl,
      apiKey: 'mock-key-not-needed',
      models: provider.models.map((id) => ({
        id,
        name: id,
        reasoning: false,
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
    }
  }
  fs.writeFileSync(file, `${JSON.stringify(models, null, 2)}\n`, 'utf-8')
  return file
}

/**
 * B1 单成员聚合路由（契约字段全集见 aggregation.ts 的 AggregationRoute）。
 *
 * mode='simple' + type='none' = 求值不判任何条件、恒取第一个端点（member 引用真实目录内
 * provider/模型），于是路由会话的 provider 往返仍由 mockllm/mock-1 承接，但会话的生效模型
 * 是虚拟键 aggregation/<routeId>——monitor 的 isAggregationModelRef 显式跳过它。
 * 若虚拟键被错归因到成员 provider，成员的 /quota 端点会命中（反向可判）。
 */
const AGGREGATION_ROUTE_ID = 'verify-quota-route'
const AGGREGATION_REF = `aggregation/${AGGREGATION_ROUTE_ID}`
function aggregationRoute() {
  return {
    id: AGGREGATION_ROUTE_ID,
    name: 'Verify Quota Route',
    modelId: AGGREGATION_ROUTE_ID,
    enabled: true,
    mode: 'simple',
    members: [{ id: 'm1', providerId: PROVIDER_ID, modelId: MAIN_MODEL, type: 'none' }],
    specials: [],
  }
}

/** settings.json enabledModels 追加（pi 的模型 scope；缺省空表不过滤，但显式加上更贴近真实装机）。 */
function addEnabledModels(dataDir, refs) {
  const file = path.join(dataDir, 'agent', 'settings.json')
  const settings = readJsonOr(file, {})
  const enabled = new Set(Array.isArray(settings.enabledModels) ? settings.enabledModels : [])
  for (const ref of refs) enabled.add(ref)
  settings.enabledModels = [...enabled]
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf-8')
  return file
}

/** 预占一个空闲端口（mock LLM 端口：extraProviders 的 baseUrl 要在 launch 前可写）。 */
function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/**
 * 探针宿主泄漏的进程身份 env 键（spawn 层删除：Node 对 undefined env 值跳过该键）。
 *
 * 根因（实测）：本探针由 subagent 会话驱动时，宿主 env 带 PI_SUBAGENT_SELF_SUBAGENT_ID 等
 * 身份变量，Electron 主进程 → runtime → 主 pi 整链继承（C-proc-09 出站 deny 清单只剥
 * TAIJI_AGENT_PACKAGED / TAIJI_RUNTIME_TOKEN，不含本族）。主 pi 的 subagent-workflow
 * 扩展据此判定「自己是孙进程」（isDispatchedChildProcess）→ 只装 identity 写入、不装
 * subagent_start 等派发工具 → 派发恒失败于 "Tool subagent_start not found"。
 * TAIJI_SUBAGENT_CONTROL_SOCKET 同族：泄漏会让实例内引擎连宿主 runtime 的控制通道。
 */
// 宿主（subagent 会话）向子进程注入的身份/上下文键全表（QCR-C08-01 补全）：探针自建的
// mock-http 实例若继承这些键，实例主 pi 的 isDispatchedChildProcess() 判真 → 只装 identity
// 写入、不装派发工具（Tool subagent_start not found），且控制通道键会让实例内引擎连宿主
// runtime。真实用户场景不可达（不在 subagent 内跑验收），剥离开是探针自含性要求。
const LEAKED_IDENTITY_ENV_KEYS = [
  // 身份族（判别门 = PI_SUBAGENT_SELF_SUBAGENT_ID，其余为同族一致性；
  // [Batch B-4] PI_SUBAGENT_MODE 已停写退役，不再入清单）
  'PI_SUBAGENT_SELF_SUBAGENT_ID',
  'PI_SUBAGENT_DEPTH',
  'PI_SUBAGENT_AGENT',
  'PI_SUBAGENT_MAIN_SESSION_ID',
  'PI_SUBAGENT_ROOT_CWD',
  'PI_SUBAGENT_TASK',
  'PI_SUBAGENT_SLUG',
  'PI_SUBAGENT_STARTED_AT',
  'PI_SUBAGENT_PARENT_SUBAGENT_ID',
  'PI_SUBAGENT_WORKTREE',
  'PI_SUBAGENT_FORK_DEPTH',
  // taiji 侧上下文
  'TAIJI_AGENT_SUBAGENT',
  'TAIJI_AGENT_DATA_DIR',
  'TAIJI_AGENT_PACKAGED',
  'TAIJI_SUBAGENT_CONTROL_SOCKET',
  'TAIJI_SUBAGENT_CONTROL_MAIN_SESSION_ID',
  'TAIJI_AGENT_ENGINE_ROOTS',
  'TAIJI_AGENT_ENGINE_NODE',
]

function scrubIdentityEnv() {
  const env = {}
  for (const key of LEAKED_IDENTITY_ENV_KEYS) env[key] = undefined
  return env
}

/** 阈值直写 <dataDir>/quota-call-refresh.json（读时检查：renderer 连接时经 sendInitialState 拉）。 */
function writeThreshold(dataDir, threshold) {
  const file = path.join(dataDir, 'quota-call-refresh.json')
  fs.writeFileSync(file, `${JSON.stringify({ threshold }, null, 2)}\n`, 'utf-8')
  return file
}

/** quota-cache.json 磁盘态（存在性 + mtime + 内容）：T2 零 store 写的可观察判据。 */
function readQuotaCacheState(dataDir) {
  const file = path.join(dataDir, 'quota-cache.json')
  try {
    const stat = fs.statSync(file)
    return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size, body: fs.readFileSync(file, 'utf-8') }
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, body: '' }
  }
}

/** runtime 主日志全文（`resolved N extensions` / `[bus-observe] subscribe` / `[quota] fetch failed`）。 */
function readRuntimeLog(dataDir) {
  const dir = path.join(dataDir, 'logs')
  if (!fs.existsSync(dir)) return ''
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith('runtime-'))
    .map((name) => {
      try {
        return fs.readFileSync(path.join(dir, name), 'utf-8')
      } catch {
        return ''
      }
    })
    .join('\n')
}

/** runtime 日志里目标 session 的 subscribe 观测行（ring 回放的正面证据）。 */
function subscribeEvidence(logText, sessionId) {
  return logText
    .split('\n')
    .filter((line) => line.includes('[bus-observe] subscribe') && line.includes(`"sessionId":"${sessionId}"`))
    .map((line) => {
      const ring = /"ringSize":(\d+)/.exec(line)
      return { line, ringSize: ring ? Number(ring[1]) : 0 }
    })
}

// ── 实例装配 ────────────────────────────────────────────────────────────
/**
 * 起隔离实例 + 装配 + 就绪判定。
 *
 * 预置必须落在 launch 之前：renderer 首连（sendInitialState）时就要看到 provider 快照里的
 * quota.enabled 与阈值配置，否则浮层清单 / monitor 过滤 / 计数阈值都停在缺省态。
 * 多 provider 二次装配同样在 launch 前完成——mock server 端口由探针预占（reservePort），
 * 使 B/C provider 的 baseUrl 在 ensureLlm 起服务前已可写；launch 后核对端口一致（不一致 =
 * 预占端口被抢、装配失真，fail-fast 而非静默错归因）。
 * mkdtemp 已建空目录而模板种子不覆盖已存在目录，故先删掉让 --print 从模板整树播种
 * （与 createInstance llm 通道的合并式装配同源：models/settings/subagents 三件仍由它写）。
 *
 * @param scenario 实例名后缀（诊断用）
 * @param quotaByProvider { providerId: { enabled } }——fetcher id 由 fetcherIdFor 派生
 * @param threshold 计数阈值（直写 quota-call-refresh.json）
 * @param fetchersUpfront true = 启动即注册 fetcher（占住 4h 节流窗 + 端点可打）
 * @param steps 主会话剧本（文本数组；script 缺席时使用）
 * @param script 完整 model-keyed 剧本（孙进程多演员场景；优先于 steps）
 * @param actors provider A 的模型 id 清单（缺省 = ensureLlm 默认三演员）
 * @param extraProviders [{ id, models }] 二次装配的 provider（launch 前写 models.json）
 * @param tps mock 流式节流（B2 在途热切窗口用）
 * @param routes 聚合路由定义（B1；写 providers.json 顶层 routes 键）
 * @param counterDelayMs 计数端点响应延迟 ms（B3 拉长 fetch 在途窗口；须 < 8000）
 */
async function assemble({ scenario, quotaByProvider, threshold, fetchersUpfront, steps, script, actors, extraProviders, tps, routes, counterDelayMs }) {
  const { createInstance, printInstance } = await loadSkillLib()
  const counter = createQuotaCounter({ delayMs: counterDelayMs ?? 0 })
  await counter.listen()
  // mock LLM 端口预占：extraProviders 的 baseUrl 要在 launch 前写进 models.json
  const mockPort = await reservePort()

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const instance = createInstance({
    repo: REPO,
    name: `verify-qcr-${scenario}-${stamp}`,
    background: true,
    llm: {
      port: mockPort,
      responses: script ?? { [MODEL_REF]: steps.map((text) => ({ text, stopReason: 'stop' })) },
      mainModel: MAIN_MODEL,
      subModel: SUB_MODEL,
      ...(actors ? { models: actors } : {}),
      ...(tps ? { tps } : {}),
    },
    // 剥离宿主泄漏的进程身份 env（subagent 会话驱动探针时主 pi 会被误判成孙进程）
    env: scrubIdentityEnv(),
  })
  const dataDir = instance.dataDir
  diag(`instance name=${instance.name} dataDir=${dataDir} quotaPort=${counter.port} mockPort=${mockPort}`)

  fs.rmSync(dataDir, { recursive: true, force: true })
  printInstance({ repo: REPO, name: instance.name, dataDir })
  const extrasFile = writeProviderExtras(dataDir, quotaByProvider, routes)
  const thresholdFile = writeThreshold(dataDir, threshold)
  const fetchers = Object.fromEntries(
    Object.keys(quotaByProvider).map((providerId) => [fetcherIdFor(providerId), fetcherConfig(counter, providerId)]),
  )
  const fetcherCacheFile = writeRemoteFetcherCache(dataDir, fetchersUpfront ? fetchers : {})
  const modelsFile = extraProviders?.length
    ? writeExtraProviders(dataDir, `http://127.0.0.1:${mockPort}/v1`, extraProviders)
    : null
  if (modelsFile) addEnabledModels(dataDir, extraProviders.flatMap((p) => p.models.map((id) => `${p.id}/${id}`)))
  // 虚拟键同样进 enabledModels：路由条目与物理模型同在 pi 的 model scope 内，切虚拟键才不会被
  // scope 过滤挡在可选集外（B1）。
  if (routes) addEnabledModels(dataDir, routes.map((r) => `aggregation/${r.id}`))

  await instance.launch()
  // 端口一致性核对：预占端口被抢时 ensureLlm 会 listen 失败（launch 抛错），此处兜校验
  // 「装配写入的 baseUrl 与 mock server 实际埠」一致——孙进程打不通 mock 的最隐蔽形态。
  const actualBaseUrl = instance.llm?.baseUrl ?? '<none>'
  assertThat(
    'mock LLM 端口与预占一致（二次装配的 baseUrl 指向真实 mock server）',
    actualBaseUrl === `http://127.0.0.1:${mockPort}/v1`,
    `baseUrl=http://127.0.0.1:${mockPort}/v1`,
    `baseUrl=${actualBaseUrl}`,
  )
  const ready = await instance.waitReady({ timeoutMs: READY_TIMEOUT_MS })
  diag(`ready in ${ready.elapsedMs}ms extensions=${ready.extensions} runtime=${ready.runtimePort}`)
  const doctor = await instance.doctor()
  assertThat(
    'doctor 五项全绿',
    doctor.ok === true,
    'verdict=GREEN',
    `verdict=${doctor.raw?.verdict ?? '<none>'} exit=${doctor.exitCode}`,
  )

  return { instance, counter, dataDir, extrasFile, thresholdFile, fetcherCacheFile, modelsFile, ready }
}

async function loadSkillLib() {
  if (!fs.existsSync(SKILL_LIB)) {
    throw new Error(
      `verify-taiji runner 缺失：${SKILL_LIB}（worktree 顶层 .agents -> ../.agents symlink 或技能实体不在位；按 git-cwt 工作区布局修复后重试）`,
    )
  }
  return import(pathToFileURL(SKILL_LIB).href)
}

// ── 驱动原语 ────────────────────────────────────────────────────────────
/**
 * 建主会话（mockllm/mock-1 为会话模型 = provider 段 mockllm）。
 *
 * @param modelOverride B1 用：session.create 的 modelOverride（协议字段，transport 层透传至
 *   sessionService.create → pi spawn 的 --model）。聚合虚拟键须在 create 时给定——create 后
 *   再 model.switch 亦可，但 create 时给定让「会话生效模型 = 虚拟键」从第一帧起成立，
 *   不存在「切换前几帧归因到物理 provider」的窗口。
 */
async function createSession(proto, label, { modelOverride } = {}) {
  const created = await proto.call(
    'session.create',
    { cwd: REPO, label, ...(modelOverride ? { modelOverride } : {}) },
    { timeoutMs: 120_000 },
  )
  const sessionId = created.session?.id
  assertThat('session.create 回执带 id', typeof sessionId === 'string' && sessionId.length > 0, 'session.id 非空', JSON.stringify(created.session ?? null).slice(0, 200))
  diag(`session=${sessionId} model=${created.session?.modelId}`)
  // 建 bus 订阅：不订阅则 runtime 不推该 session 的帧（bus 定向推送），waitTurnEnd 永远等不到
  // message.complete——subscribe 同时拿到 ring 快照（首订全量回放）。
  const sub = await proto.subscribe(sessionId)
  diag(`subscribed: snapshot=${sub.snapshot.length} lastSeq=${sub.lastSeq}`)
  return sessionId
}

/** 发一条消息并等 turn 结束（返回结束事件类型）。 */
async function sendTurn(proto, sessionId, text, index) {
  const since = proto.events.length
  await proto.send(sessionId, text)
  const end = await proto.waitTurnEnd(sessionId, { since, timeoutMs: TURN_TIMEOUT_MS })
  assertThat(
    `第 ${index} 条消息 turn 正常完成`,
    end.ok === true,
    'message.complete 且 stopReason != error',
    `${end.type} stopReason=${end.payload?.stopReason ?? '<none>'} msg=${String(end.payload?.message ?? '').slice(0, 200)}`,
  )
  return end
}

/** 侧栏会话行选择器（默认项目区新实例默认收起，先展开）。 */
async function openSessionInUi(ui, label) {
  const expanded = await ui.attr('testid=default-project-anchor', 'aria-expanded')
  if (expanded !== 'true') await ui.click('testid=default-project-anchor')
  await ui.expectVisible(`css=.session-item[aria-label="${label}"]`, { timeoutMs: DOM_TIMEOUT_MS })
  await ui.click(`css=.session-item[aria-label="${label}"]`)
  await ui.expectText('testid=panel-session-label', label, { timeoutMs: DOM_TIMEOUT_MS })
}

/** 等侧栏出现会话行（renderer 已拿到列表 = 已对该 session 建订阅，live state 可达）。 */
async function waitForSessionRow(ui, label) {
  const expanded = await ui.attr('testid=default-project-anchor', 'aria-expanded')
  if (expanded !== 'true') await ui.click('testid=default-project-anchor')
  await ui.expectVisible(`css=.session-item[aria-label="${label}"]`, { timeoutMs: DOM_TIMEOUT_MS })
}

// ── 阈值配置 RPC + 设置页驱动原语（T5 / T6 / B5）────────────────────────

/**
 * config.setQuotaCallRefresh（协议客户端直连 runtime，命令通道）。
 *
 * 为什么必须走 RPC 而非直写文件：monitor 每次计数事件现读的是 **settings store** 的阈值
 * （store 由 config.quotaCallRefresh 广播同步），文件只在 renderer 连接建立时经
 * sendInitialState 读一次。直写文件对已运行的 renderer 零效果（设计「生效方式」节：
 * 外部手改不热生效，重连/重载后才拉新值）——T5 的热变更过渡语义因此只能由 RPC 驱动，
 * 而 B5 的文件通道语义只能由「写文件 + 重载」驱动。两条通道各归其位，不混用。
 */
async function setQuotaRefreshThreshold(proto, threshold) {
  const reply = await proto.call('config.setQuotaCallRefresh', { config: { threshold } }, { timeoutMs: 60_000 })
  assertThat(
    `config.setQuotaCallRefresh(${threshold}) 回执`,
    reply?.config?.threshold === threshold && reply?.corrupted === false,
    `config.threshold=${threshold} 且 corrupted=false`,
    `reply=${JSON.stringify(reply ?? null).slice(0, 200)}`,
  )
  return reply
}

/** config.getQuotaCallRefresh：读盘回读（损坏时回落缺省 + corrupted:true）。 */
async function readQuotaRefreshThreshold(proto) {
  const reply = await proto.call('config.getQuotaCallRefresh', {}, { timeoutMs: 60_000 })
  return { threshold: reply?.config?.threshold, corrupted: reply?.corrupted === true, raw: reply }
}

/**
 * 磁盘 quota-call-refresh.json 原文 + 解析值（T6 落盘内容断言 / B5 外部改写入口）。
 *
 * exists 只表达「文件在不在」——解析失败是独立维度（B5 的坏文件必须在盘上且不可解析，
 * 若把 parse 失败并进 exists=false，「不覆盖用户文件」的断言会自相矛盾地恒假）。
 */
function readThresholdFile(dataDir) {
  const file = path.join(dataDir, 'quota-call-refresh.json')
  try {
    const body = fs.readFileSync(file, 'utf-8')
    let parsed = null
    let parseError = null
    try {
      parsed = JSON.parse(body)
    } catch (e) {
      parseError = e instanceof Error ? e.message : String(e)
    }
    return { file, exists: true, body, parsed, parseError }
  } catch {
    return { file, exists: false, body: '', parsed: null, parseError: 'read-failed' }
  }
}

/**
 * 等 renderer 完成对目标 session 的 WS 订阅（runtime 日志 bus-observe subscribe 行数增长）。
 *
 * 为什么必须是显式门而非想当然：主路径计数（recordProviderCall）的挂点在 core ROUTE_TABLE
 * 的 message.message_end 条目，经 routeInbound 这个**唯一入站漏斗**触发——它只要求
 * 「renderer 的 WS 订阅了该 session」（session.subscribe），不要求面板打开。但 live state
 * 的 modelId（归属判据）来自订阅回放的 session.state_changed，未订阅 = 显式未知 =
 * 静默跳过计数（少计方向安全）。订阅未建立时发消息会得到「零计数」的假阴性，故先等证据。
 */
async function waitForRendererSubscribed(dataDir, sessionId, baseline, timeoutMs = REBOOT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  let latest = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
  while (latest <= baseline && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS)
    latest = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
  }
  diag(`renderer subscribe evidence for ${sessionId}: ${latest} (baseline ${baseline})`)
  return latest
}

/** 打开设置页指定分区（sidebar-settings 入口 + settings-nav-<key> 导航；testid 见 SettingsModal）。 */
async function openSettingsSection(ui, section) {
  await ui.click('testid=sidebar-settings')
  await ui.click(`testid=settings-nav-${section}`)
}

/**
 * 轮询等数字输入框的 value 达到期望（renderer store 的广播同步是异步的，禁单次读数）。
 *
 * 走裸 page（ui 封装无 inputValue 出口；replay-dedup 的 instance.page() 同款先例）。
 * 输入框 = UsagePage 的 setting-quota-refresh-threshold（v-model.number 绑 store 字段）。
 */
async function waitForInputValue(page, testid, expected, timeoutMs = DOM_TIMEOUT_MS) {
  const loc = page.locator(`[data-testid="${testid}"]`)
  const deadline = Date.now() + timeoutMs
  let actual = '<none>'
  for (;;) {
    try {
      actual = await loc.first().inputValue({ timeout: 2_000 })
    } catch {
      actual = '<none>'
    }
    if (actual === String(expected)) return actual
    if (Date.now() >= deadline) return actual
    await sleep(POLL_INTERVAL_MS)
  }
}

/** 打开 UsagePage 并等阈值输入框挂载（用量数据 rows 非空时该卡才渲染，见 UsagePage 模板分支）。 */
async function openUsageThresholdInput(ui) {
  await openSettingsSection(ui, 'usage')
  await ui.expectVisible('testid=setting-quota-refresh-threshold', { timeoutMs: DOM_TIMEOUT_MS })
}

// ── 引擎路径驱动原语（T3 / T4 / B2）─────────────────────────────────────
/**
 * 孙进程多轮剧本：前 rounds-1 轮各发一次内置 read 工具调用（pi 默认工具集
 * DEFAULT_TOOL_NAMES 含 read，无需任何 extension；权限默认 yolo 不放行拦截），
 * 末轮收尾文本。每轮 = 一次 provider 往返 = tee 帧里一条 assistant message entry
 * （quota-call-refresh §G2 计数口径）。
 *
 * 为什么必须借工具调用续轮：pi 的 agent loop 在 assistant 消息无 tool_calls 时即收尾，
 * 纯文本多步剧本只有第一步被消费。
 *
 * @param rounds 总轮数（≥2）
 * @param textPrefix 每轮 assistant 文本前缀（B2 用长度换流式窗口，见 tps）
 * @param filler 每轮文本填充（拉长流式窗口用）
 */
function subagentRoundsScript(rounds, { textPrefix, filler = '', readPath }) {
  const steps = []
  for (let i = 0; i < rounds - 1; i += 1) {
    steps.push({
      text: `${textPrefix} round ${i + 1} ${filler}`,
      toolCalls: [{ name: 'read', args: { path: readPath } }],
      stopReason: 'toolUse',
    })
  }
  steps.push({ text: `${textPrefix} final round ${filler}`, stopReason: 'stop' })
  return steps
}

/**
 * 主会话剧本：一条 subagent_start 派发（显式 model = 孙进程生效模型，裁决③归因面的输入）
 * + 收尾文本 + 完成通知触发的那一轮。
 *
 * 派发必须显式带 model：pi 路由的模型解析三层 = 显式参数 > agent frontmatter > 主 agent
 * 当前模型（model-resolver.ts；engineDefaults.pi 对 pi 路由不生效——run-orchestration
 * D6「pi 路由恒 undefined」），不显式传则孙进程继承主 agent 模型，两端共用一条 mock
 * 游标、归因面失效。
 */
function mainDispatchScript({ modelRef, task, slug, notifyText }) {
  return [
    {
      text: 'dispatching subagent',
      toolCalls: [{ name: 'subagent_start', args: { task, slug, model: modelRef, fork: false } }],
      stopReason: 'toolUse',
    },
    { text: 'dispatched', stopReason: 'stop' },
    { text: notifyText, stopReason: 'stop' },
  ]
}

/** 等孙进程 record 离开 running（终态判定走 subagent.list，禁固定 sleep 后断言）。 */
/** 单条 subagent 记录是否已到终态（status 非 running / 带 stopReason / 带 outcome 任一）。 */
function isSubagentTerminal(record) {
  return (record && record.status !== 'running') || record?.stopReason !== undefined || record?.outcome !== undefined
}

/** diag 用的记录字段行（缺席字段统一 <none> 占位）。 */
function subagentRecordDiagText(record) {
  const f = (v) => v ?? '<none>'
  return (
    `slug=${f(record?.slug)} status=${f(record?.status)} ` +
    `stopReason=${f(record?.stopReason)} model=${f(record?.model)} turns=${f(record?.turns)}`
  )
}

async function waitForSubagentTerminal(proto, sessionId, slug) {
  const deadline = Date.now() + SUBAGENT_TERMINAL_TIMEOUT_MS
  let record = null
  let lastList = []
  while (Date.now() < deadline) {
    const reply = await proto.call('session.getSubagents', { sessionId }, { timeoutMs: 60_000 })
    lastList = reply.subagents ?? []
    record = lastList.find((r) => r.slug === slug) ?? lastList[0] ?? null
    if (isSubagentTerminal(record)) break
    await sleep(POLL_INTERVAL_MS)
  }
  diag(`subagent record: ${subagentRecordDiagText(record)}`)
  return { record, records: lastList }
}

/**
 * 探针订阅面上的 assistant message_end 帧统计（B3 的诊断面）。
 *
 * 为什么需要它：主路径计数的去重键 = `${sessionId}:${messageId}`，而 messageId 由 runtime
 * 的 event-interpreter 从 message_start 派生（interpreter 未持有 currentMessageId 时帧不带
 * 该字段 → 同键 `${sid}:undefined` 碰撞 → 多帧被去重成 1 次计数）。探针与 renderer 订阅同一个
 * session，故探针收到的帧集合 = renderer 的计数输入——「帧到没到 / 带不带 messageId」由此
 * 可直读，排障不必猜。
 */
function assistantEndFrameStats(proto, sessionId) {
  const frames = proto.events.filter(
    (e) =>
      e.type === 'message.message_end' &&
      e.payload?.sessionId === sessionId &&
      e.payload?.entry?.message?.role === 'assistant',
  )
  return {
    total: frames.length,
    withMessageId: frames.filter((f) => typeof f.payload?.messageId === 'string' && f.payload.messageId.length > 0).length,
    ids: frames.map((f) => f.payload?.messageId ?? '<none>'),
  }
}

/** 等指定 provider 的 quota 端点命中数达到目标（条件轮询：触发链是异步的，禁单次读数）。 */
async function waitForQuotaHits(counter, providerId, expected, timeoutMs = QUOTA_SETTLE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  let latest = counter.countFor(providerId)
  while (latest < expected && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS)
    latest = counter.countFor(providerId)
  }
  return latest
}

/**
 * 等端点计数进入稳定态（连续多轮读数不变即返回当前值）。
 *
 * 用途 = 「不该再触发」类断言的读点判据：末批消息的 sendTurn 只保证该轮 message.complete
 * 已到（帧已入站），计数 effect 与触发链在同一漏斗里随后执行——直接读会撞读点竞态。稳定
 * 判据是条件等待（连续 7 轮 ≈2.1s 不变），不是固定 sleep；上限兜底防真触发时无限等。
 */
async function waitForCountStable(counter, { stableRounds = 7, timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = -1
  let stable = 0
  for (;;) {
    const now = counter.count()
    stable = now === last ? stable + 1 : 0
    last = now
    if (stable >= stableRounds) return now
    if (Date.now() >= deadline) return now
    await sleep(POLL_INTERVAL_MS)
  }
}

/** mock 服务端已受理的孙进程请求数（B2 在途热切的驱动时点判据：事实而非时间推测）。 */
function subagentRequestCount(instance, model) {
  return (instance.mockLlm?.requests ?? []).filter((r) => r.model === model && r.status === 200).length
}

/**
 * 在途热切：subagent.setModel（subagentId 寻址，探针 WS RPC 直连 runtime 端口）。
 *
 * wire 契约 = protocol.ts `subagent.setModel` payload { subagentId?, runId?, provider, modelId,
 * thinkingLevel? } 二选一；reply 类型是异名 `subagent.modelSet`（REPLY_TYPES 无登记，必须显式
 * 传 replyType）。应答两型：effective = 引擎命令成功且回读到手（真在途热切）；recorded =
 * 无活进程 / 引擎不支持热切，仅记账下次生效（= B2 的降级触发条件）。
 */
async function hotSwitchModel(proto, subagentId, provider, modelId) {
  const reply = await proto.call(
    'subagent.setModel',
    { subagentId, provider, modelId },
    { replyType: 'subagent.modelSet', timeoutMs: 120_000 },
  )
  return reply
}


// ── scenario：main-path（T1）────────────────────────────────────────────
/**
 * T1 主路径触发 + 累计前后对比。
 *
 * 关键时序：会话先在 UI 打开（浮层挂载 → 条目首查），此时 fetcher 尚未注册
 * （启动预置的 remote-config 缓存 fetchers 为空）→ getFetcherForProvider 得 null →
 * 出口①静默返回缓存，**不发 HTTP**，条目停在「查询中」。fetcher 注入后才发消息，
 * 于是端点命中只能来自调用计数触发（而非挂载首查），before=0 / after=1 才可归因。
 */
async function runMainPath() {
  const THRESHOLD = 3
  const MESSAGES = ['main-path turn 1', 'main-path turn 2', 'main-path turn 3']
  const label = 'qcr-main-path'
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'main-path',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD,
      fetchersUpfront: false,
      steps: MESSAGES,
    })
    const { instance, counter, dataDir } = ctx
    proto = await instance.protocol()
    ui = await instance.ui()
    const sessionId = await createSession(proto, label)

    // 浮层挂载 + 条目首查（无 fetcher → 零 HTTP，停在「查询中」占位）
    await openSessionInUi(ui, label)
    await ui.expectVisible(`testid=plan-quota-item-${PROVIDER_ID}`, { timeoutMs: DOM_TIMEOUT_MS })
    await ui.expectVisible('testid=plan-quota-querying', { timeoutMs: DOM_TIMEOUT_MS })
    assertThat(
      '浮层条目首查未打端点（fetcher 未注册 → 出口①静默）',
      counter.count() === 0,
      'quota_fetches=0',
      `quota_fetches=${counter.count()}`,
    )

    // fetcher 注入（mtime 变化 → runtime 读侧重载）
    writeRemoteFetcherCache(dataDir, { [fetcherIdFor(PROVIDER_ID)]: fetcherConfig(counter, PROVIDER_ID) })
    diag('fetcher injected into remote-config cache')

    const before = counter.count()
    contract('quota_fetches_before', before)
    assertThat('触发前端点零命中', before === 0, 'quota_fetches_before=0', `quota_fetches_before=${before}`)

    for (const [index, text] of MESSAGES.entries()) {
      await sendTurn(proto, sessionId, text, index + 1)
      diag(`turn ${index + 1} done, quota_fetches=${counter.count()}`)
    }

    // 同步点：monitor 的触发 fetch 是异步的（runtime 凭据解析 + HTTP）。浮层数据格出现 =
    // store 已写入 = fetch 已落定——等它再读计数器，禁用「turn 结束即读」的竞态读数。
    await ui.expectVisible(`testid=plan-quota-cell-${PROVIDER_ID}-0`, { timeoutMs: DOM_TIMEOUT_MS })
    const after = counter.count()
    contract('quota_fetches_after', after)
    assertThat(
      '过阈值 3 触发恰好一次刷新（0→1，同一计数器对象前后取值）',
      after === 1,
      'quota_fetches_after=1',
      `quota_fetches_after=${after} hits=${JSON.stringify(counter.hits)}`,
    )

    // 浮层条目数据刷新：查询中占位 → 窗口格（pct 来自 mock 端点）
    await ui.expectVisible(`testid=plan-quota-cell-${PROVIDER_ID}-0`, { timeoutMs: DOM_TIMEOUT_MS })
    const pctText = await ui.text('testid=plan-quota-pct')
    await ui.expectGone('testid=plan-quota-querying', { timeoutMs: DOM_TIMEOUT_MS })
    contract('float_panel_updated', 1)
    assertThat(
      '浮层条目数据刷新（查询中占位 → 窗口格，pct 与 mock 端点一致）',
      pctText.trim() === `${QUOTA_PCT}%`,
      `plan-quota-pct 文本 = ${QUOTA_PCT}%`,
      `plan-quota-pct 文本 = "${pctText.trim()}"`,
    )
    out('RESULT main-path PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

// ── scenario：main-path-disabled-provider（T2）──────────────────────────
/**
 * T2 未启用 quota 的 provider 不触发。
 *
 * 装配同 T1 但 mockllm 不开 quota.enabled（fetcher 仍注册——证明抑制来自 enabled 过滤而非
 * 「fetcher 缺失」这种巧合）：monitor ③ quota.enabled 过滤直接 return，不发 HTTP；浮层清单
 * （quota.enabled 派生）本就没有该 provider，连条目都不挂载。
 */
async function runDisabledProvider() {
  const THRESHOLD = 3
  const MESSAGES = ['disabled turn 1', 'disabled turn 2', 'disabled turn 3', 'disabled turn 4', 'disabled turn 5']
  const label = 'qcr-disabled'
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'disabled',
      quotaByProvider: { [PROVIDER_ID]: { enabled: false } },
      threshold: THRESHOLD,
      fetchersUpfront: true,
      steps: MESSAGES,
    })
    const { instance, counter, dataDir } = ctx
    proto = await instance.protocol()
    ui = await instance.ui()
    const sessionId = await createSession(proto, label)
    await waitForSessionRow(ui, label)

    const cacheBefore = readQuotaCacheState(dataDir)
    for (const [index, text] of MESSAGES.entries()) {
      await sendTurn(proto, sessionId, text, index + 1)
    }

    const fetches = counter.count()
    contract('quota_fetches', fetches)
    assertThat('/quota 端点零命中', fetches === 0, 'quota_fetches=0', `quota_fetches=${fetches} hits=${JSON.stringify(counter.hits)}`)

    const cacheAfter = readQuotaCacheState(dataDir)
    const unchanged =
      cacheBefore.exists === cacheAfter.exists &&
      cacheBefore.mtimeMs === cacheAfter.mtimeMs &&
      cacheBefore.body === cacheAfter.body
    contract('zero_store_writes', unchanged ? 1 : 0)
    assertThat(
      'quota store 零写（quota-cache.json 磁盘无变化）',
      unchanged === true,
      'quota-cache.json 内容 + mtime 均无变化',
      `before=${JSON.stringify({ exists: cacheBefore.exists, mtimeMs: cacheBefore.mtimeMs, size: cacheBefore.size })} after=${JSON.stringify({ exists: cacheAfter.exists, mtimeMs: cacheAfter.mtimeMs, size: cacheAfter.size })}`,
    )

    // 无失败态：浮层不挂载该 provider（无条目即无 error 条目）+ runtime 无 quota 失败日志
    // ui 封装无 locator/page 出口（API = click/expectVisible/expectGone/expectText/expectCount/
    // text/attr/html/screenshot/visibleTestIds），计数断言走 expectCount（等至计数达标）。
    await ui.expectCount(`testid=plan-quota-item-${PROVIDER_ID}`, 0, { timeoutMs: DOM_TIMEOUT_MS })
    await ui.expectCount('testid=plan-quota-error', 0, { timeoutMs: DOM_TIMEOUT_MS })
    const quotaFailures = readRuntimeLog(dataDir)
      .split('\n')
      .filter((line) => line.includes('[quota] fetch failed'))
    contract('no_error_state', quotaFailures.length === 0 ? 1 : 0)
    assertThat(
      '无失败态（浮层无该 provider 条目 / 无 error 标记 / runtime 无 quota 失败日志）',
      quotaFailures.length === 0,
      'plan-quota-item-mockllm 计数 0、plan-quota-error 计数 0、runtime 零 [quota] fetch failed',
      `runtimeQuotaFailures=${quotaFailures.length}`,
    )
    out('RESULT main-path-disabled-provider PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

async function runReplayDedup() {
  const THRESHOLD_A = 10000
  const THRESHOLD_B = 2
  const MESSAGES = ['replay turn 1', 'replay turn 2']
  const label = 'qcr-replay'
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'replay',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD_A,
      fetchersUpfront: true,
      steps: MESSAGES,
    })
    const { instance, counter, dataDir } = ctx
    proto = await instance.protocol()
    // page 走 instance.page()（ui 封装不暴露 page；reloadRenderer/waitForReplaySettled 需要裸 page）
    const page = await instance.page()
    ui = await instance.ui()
    const sessionId = await createSession(proto, label)
    await waitForSessionRow(ui, label)

    // 装配自检：fetcher 链真能打到端点（相位移除外的一次显式查询）
    const probe = await proto.call('quota.fetch', { providerId: PROVIDER_ID }, { replyType: 'quota.fetch:result', timeoutMs: 60_000 })
    assertThat(
      '装配自检：fetcher 链可解析 mock 端点响应',
      probe?.data?.wins?.[0]?.pct === QUOTA_PCT,
      `wins[0].pct=${QUOTA_PCT}`,
      `reason=${probe?.reason ?? '<none>'} data=${JSON.stringify(probe?.data ?? null).slice(0, 200)}`,
    )
    diag(`assembly check ok, quota_fetches=${counter.count()}`)

    for (const [index, text] of MESSAGES.entries()) {
      await sendTurn(proto, sessionId, text, index + 1)
    }
    await waitForReplaySettled(page, label)

    // ── phase A：阈值 10000，历史 2 帧不触发 ──
    const beforeA = counter.count()
    const evidenceBeforeA = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
    await reloadRenderer(page, label)
    const replayA = await waitForReplayEvidence(dataDir, sessionId, evidenceBeforeA)
    const afterA = counter.count()
    const deltaA = afterA - beforeA
    contract('phase_a_quota_fetches_delta', deltaA)
    contract('phase_a_replay_subscribes', replayA)
    assertThat(
      'phase A：历史 2 帧 < 阈值 10000，回放后端点累计增量 0',
      deltaA === 0 && replayA >= 1,
      'phase_a_quota_fetches_delta=0 且回放证据 ≥1',
      `delta=${deltaA} replaySubscribes=${replayA} hits=${JSON.stringify(counter.hits.slice(beforeA))}`,
    )

    // ── phase B：阈值热改为 2，再次重载，增量 ≤1 ──
    writeThreshold(dataDir, THRESHOLD_B)
    const beforeB = counter.count()
    const evidenceBeforeB = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
    await reloadRenderer(page, label)
    const replayB = await waitForReplayEvidence(dataDir, sessionId, evidenceBeforeB)
    const afterB = counter.count()
    const deltaB = afterB - beforeB
    contract('phase_b_refresh_at_most_once', deltaB <= 1 ? 1 : 0)
    contract('phase_b_replay_subscribes', replayB)
    assertThat(
      'phase B：跨重载回放最多多触发一次刷新（增量 ≤1，不随历史帧数放大）',
      deltaB <= 1 && replayB >= 1,
      'phase_b_refresh_at_most_once=1 且回放证据 ≥1',
      `delta=${deltaB} replaySubscribes=${replayB} hits=${JSON.stringify(counter.hits.slice(beforeB))}`,
    )
    out('RESULT replay-dedup PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}
// ── scenario：threshold-transition（T5）───────────────────────────────
/**
 * T5 阈值热变更过渡语义（裁决④）：新阈值对**下一次计数事件**生效，配置变更本身不发起
 * provider 请求。两阶段（acceptance 原文逐条对位）：
 *
 *   ① 50→3 且已计 2 条：再发 1 条即触发并归零（2 已满足 3）
 *   ② 3→100 且已计 5 条：再发 10 条仍不触发（5+10=15 < 100）
 *
 * 阈值变更走 config.setQuotaCallRefresh RPC（命令通道）：monitor 现读的是 settings store，
 * store 由该 RPC 的广播同步——这是热变更唯一生效路径（直写文件对已运行 renderer 无效，
 * 见 setQuotaRefreshThreshold 注释）。
 *
 * 装配取 T1 同款时序：会话先开进 UI（live state 归属判据就位 + 浮层挂载首查），此刻
 * fetcher 未注册（fetchersUpfront:false）→ 首查走出口①静默返回缓存、**不发 HTTP**；
 * fetcher 注入后才发消息，于是端点命中只能来自调用计数触发，before=0 可归因。
 *
 * 「已计 N 条」的推进全部用同一 provider（mockllm）的同一计数器：计数器按 provider 维度
 * 维护、跨会话共享，主会话轮次 = 消息条数（mock 剧本纯文本收尾，无工具轮 = 每轮恰一条
 * assistant message_end = 计数口径的一次调用）。
 */
async function runThresholdTransition() {
  const THRESHOLD_DOWN = 3
  const THRESHOLD_UP = 100
  const PRE_COUNT = 2 // 阈值 50（缺省）时先计的条数
  const REZERO_COUNT = 2 // 触发后同阈值下再发的条数（证明计数已归零）
  const MID_COUNT = 5 // 改 100 后、末批之前已计的条数
  const TAIL_COUNT = 10 // 末批条数（5 + 10 = 15 < 100 → 不触发）
  const label = 'qcr-threshold-transition'
  const messages = Array.from(
    { length: PRE_COUNT + 1 + REZERO_COUNT + MID_COUNT + TAIL_COUNT },
    (_, i) => `threshold turn ${i + 1}`,
  )
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'threshold-transition',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD_DEFAULT,
      fetchersUpfront: false,
      steps: messages,
    })
    const { instance, counter, dataDir } = ctx
    proto = await instance.protocol()
    ui = await instance.ui()
    const sessionId = await createSession(proto, label)
    await waitForSessionRow(ui, label)
    const subBaseline = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
    await waitForRendererSubscribed(dataDir, sessionId, subBaseline)

    // 浮层挂载首查（fetcher 未注册 → 出口①静默，零 HTTP）
    await openSessionInUi(ui, label)
    await ui.expectVisible('testid=plan-quota-querying', { timeoutMs: DOM_TIMEOUT_MS })
    assertThat(
      '浮层条目首查未打端点（fetcher 未注册 → 出口①静默）',
      counter.count() === 0,
      'quota_fetches=0',
      `quota_fetches=${counter.count()}`,
    )

    // fetcher 注入（mtime 变化 → runtime 读侧重载）
    writeRemoteFetcherCache(dataDir, { [fetcherIdFor(PROVIDER_ID)]: fetcherConfig(counter, PROVIDER_ID) })
    diag('fetcher injected into remote-config cache')

    // ── ① 50→3：已计 2 条，再发 1 条触发并归零 ──
    for (let i = 0; i < PRE_COUNT; i += 1) {
      await sendTurn(proto, sessionId, messages[i], i + 1)
    }
    const countedBeforeDown = counter.count()
    contract('threshold_before_down', THRESHOLD_DEFAULT)
    contract('calls_counted_before_down', PRE_COUNT)
    assertThat(
      '阈值 50 时已计 2 条未触发（2 < 50）',
      countedBeforeDown === 0,
      'quota_fetches=0',
      `quota_fetches=${countedBeforeDown} hits=${JSON.stringify(counter.hits)}`,
    )

    await setQuotaRefreshThreshold(proto, THRESHOLD_DOWN)
    contract('threshold_after_down', THRESHOLD_DOWN)
    // 配置变更本身不发起 provider 请求（design 计数口径）：RPC 前后端点零新增
    assertThat(
      '阈值热变更本身不发起 provider 请求',
      counter.count() === 0,
      'quota_fetches=0',
      `quota_fetches=${counter.count()} hits=${JSON.stringify(counter.hits)}`,
    )

    await sendTurn(proto, sessionId, messages[PRE_COUNT], PRE_COUNT + 1)
    const afterDown = await waitForQuotaHits(counter, PROVIDER_ID, 1)
    contract('transition_down_triggered', afterDown === 1 ? 1 : 0)
    contract('quota_fetches_after_down', afterDown)
    assertThat(
      '50→3 且已计 2 条：再发 1 条触发恰好一次（0→1）并归零',
      afterDown === 1,
      'quota_fetches_after_down=1',
      `quota_fetches_after_down=${afterDown} hits=${JSON.stringify(counter.hits)}`,
    )
    // 归零的可观察证据：触发后同阈值下再发 2 条不触发（计数已从 0 起算）
    let cursor = PRE_COUNT + 1
    for (let i = 0; i < REZERO_COUNT; i += 1) {
      await sendTurn(proto, sessionId, messages[cursor], cursor + 1)
      cursor += 1
    }
    const afterRezero = counter.count()
    contract('count_reset_after_trigger', afterRezero === 1 ? 1 : 0)
    assertThat(
      '触发后计数归零（同阈值 3 下再发 2 条不触发）',
      afterRezero === 1,
      'quota_fetches 仍为 1',
      `quota_fetches=${afterRezero} hits=${JSON.stringify(counter.hits)}`,
    )

    // ── ② 3→100：已计 5 条，再发 10 条不触发 ──
    await setQuotaRefreshThreshold(proto, THRESHOLD_UP)
    contract('threshold_after_up', THRESHOLD_UP)
    for (let i = 0; i < MID_COUNT; i += 1) {
      await sendTurn(proto, sessionId, messages[cursor], cursor + 1)
      cursor += 1
    }
    contract('calls_counted_before_tail', MID_COUNT)
    for (let i = 0; i < TAIL_COUNT; i += 1) {
      await sendTurn(proto, sessionId, messages[cursor], cursor + 1)
      cursor += 1
    }
    // 末批后计数链已全部落定（sendTurn 等 message.complete = 该轮帧已入站），此处再取一个
    // 稳定读数防「帧已到但 effect 未跑完」的读点竞态（条件稳定判据，禁固定 sleep）。
    const afterUp = await waitForCountStable(counter)
    contract('transition_up_suppressed', afterUp === 1 ? 1 : 0)
    contract('quota_fetches_after_up', afterUp)
    contract('total_calls_after_up', PRE_COUNT + 1 + REZERO_COUNT + MID_COUNT + TAIL_COUNT)
    assertThat(
      '3→100 且已计 5 条：再发 10 条不触发（5+10=15 < 100，端点仍 1 次）',
      afterUp === 1,
      'quota_fetches 仍为 1（末批 15 次调用零新增端点命中）',
      `quota_fetches=${afterUp} hits=${JSON.stringify(counter.hits)}`,
    )
    out('RESULT threshold-transition PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

// ── scenario：threshold-persistence（T6）─────────────────────────────
/**
 * T6 阈值配置持久化 + 跨会话生效 + 设置页 UI。三断面（acceptance 原文逐条对位）：
 *
 *   ① quota-call-refresh.json 落盘内容 = {"threshold":7}（磁盘）
 *   ② UsagePage 输入框显示 7（CDP DOM）
 *   ③ renderer 重载后生效值仍 7（重载后输入框 + RPC 回读双证据）
 *
 * ③ 的双证据分工：输入框 = renderer 侧真相（重载 → WS 重连 → sendInitialState 推
 * config.quotaCallRefresh → store → v-model）；RPC 回读 = runtime 侧真相（读盘）。两侧同为 7
 * 才证明「持久化 → 重连生效」这条链完整，任一侧单独成立都可能是另一侧的假象。
 *
 * 为什么先发 2 条消息：UsagePage 的阈值卡挂在 `data && data.rows.length > 0` 分支内
 * （空态渲染在它之前），而 rows 来自 runtime 扫描 session JSONL 的 assistant usage——
 * 探针会话发过消息才有 rows，输入框才挂载。2 条 < 7 不触发，端点保持零命中。
 */
async function runThresholdPersistence() {
  const THRESHOLD = 7
  const label = 'qcr-threshold-persistence'
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'threshold-persistence',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD_DEFAULT,
      fetchersUpfront: true,
      steps: ['persistence turn 1', 'persistence turn 2'],
    })
    const { instance, dataDir } = ctx
    proto = await instance.protocol()
    const page = await instance.page()
    ui = await instance.ui()
    const sessionId = await createSession(proto, label)
    await waitForSessionRow(ui, label)
    const subBaseline = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
    await waitForRendererSubscribed(dataDir, sessionId, subBaseline)
    for (const [index, text] of ['persistence turn 1', 'persistence turn 2'].entries()) {
      await sendTurn(proto, sessionId, text, index + 1)
    }

    // ① RPC 设 7 → 落盘内容
    await setQuotaRefreshThreshold(proto, THRESHOLD)
    const file = readThresholdFile(dataDir)
    contract('config_file_written', path.basename(file.file))
    contract('config_file_body', JSON.stringify(file.parsed))
    assertThat(
      'quota-call-refresh.json 落盘内容 = {"threshold":7}',
      file.exists === true && file.parsed?.threshold === THRESHOLD,
      `文件存在且 parsed.threshold=${THRESHOLD}`,
      `exists=${file.exists} body=${JSON.stringify(file.body.slice(0, 120))}`,
    )

    // ② UsagePage 输入框显示 7
    await openUsageThresholdInput(ui)
    const shown = await waitForInputValue(page, 'setting-quota-refresh-threshold', THRESHOLD)
    contract('settings_input_value', shown)
    assertThat(
      'UsagePage 输入框显示 7（CDP DOM）',
      shown === String(THRESHOLD),
      `input value=${THRESHOLD}`,
      `input value=${shown}`,
    )

    // ③ renderer 重载后生效值仍 7（输入框 + RPC 回读）
    await reloadRenderer(page, label)
    await openUsageThresholdInput(ui)
    const afterReload = await waitForInputValue(page, 'setting-quota-refresh-threshold', THRESHOLD)
    const readback = await readQuotaRefreshThreshold(proto)
    contract('effective_after_reload', afterReload)
    contract('effective_after_reload_rpc', readback.threshold)
    contract('corrupted_after_reload', readback.corrupted ? 1 : 0)
    assertThat(
      'renderer 重载后生效值仍 7（输入框 + RPC 回读一致）',
      afterReload === String(THRESHOLD) && readback.threshold === THRESHOLD && readback.corrupted === false,
      `输入框=${THRESHOLD} 且 RPC 回读 threshold=${THRESHOLD} 且 corrupted=false`,
      `输入框=${afterReload} RPC=${JSON.stringify(readback.raw ?? null).slice(0, 200)}`,
    )
    out('RESULT threshold-persistence PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

// ── scenario：threshold-file-edit（B5）─────────────────────────────────
/**
 * B5 阈值文件外部改写 + 损坏回落。两阶段（acceptance 原文逐条对位）：
 *
 *   ① 外部手改 quota-call-refresh.json 为 9 → renderer 重载（重连）→ 生效值 9
 *   ② 再写坏文件（非法 JSON）→ 重载 → 回落缺省 50 且 corrupted 标记经 RPC 可见
 *
 * 与 T6 的分工：T6 走命令通道（RPC 写 + 广播热生效），B5 走文件通道（外部进程手改 +
 * 「无 watcher、不热生效」→ 重载后才拉新值）。两条通道的生效时机差异正是设计登记的
 * 「简化实现 + 代价」，本 scenario 守住它。
 *
 * 每阶段双证据（输入框 = renderer 侧重载后拉到的值；RPC 回读 = runtime 读盘值）：
 * 损坏回落时 RPC 的 corrupted:true 是 acceptance 点名的可观察事实。
 */
async function runThresholdFileEdit() {
  const HAND_EDITED = 9
  const label = 'qcr-threshold-file-edit'
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'threshold-file-edit',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD_DEFAULT,
      fetchersUpfront: true,
      steps: ['file-edit turn 1', 'file-edit turn 2'],
    })
    const { instance, dataDir } = ctx
    proto = await instance.protocol()
    const page = await instance.page()
    ui = await instance.ui()
    const sessionId = await createSession(proto, label)
    await waitForSessionRow(ui, label)
    const subBaseline = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
    await waitForRendererSubscribed(dataDir, sessionId, subBaseline)
    for (const [index, text] of ['file-edit turn 1', 'file-edit turn 2'].entries()) {
      await sendTurn(proto, sessionId, text, index + 1)
    }

    // ── ① 外部手改 9 → 重载后生效 ──
    writeThreshold(dataDir, HAND_EDITED)
    diag(`hand-edited threshold file to ${HAND_EDITED}`)
    await reloadRenderer(page, label)
    await openUsageThresholdInput(ui)
    const afterReconnect = await waitForInputValue(page, 'setting-quota-refresh-threshold', HAND_EDITED)
    const readback9 = await readQuotaRefreshThreshold(proto)
    contract('effective_after_reconnect', afterReconnect)
    contract('effective_after_reconnect_rpc', readback9.threshold)
    assertThat(
      '外部手改 9 → renderer 重载（重连）后生效值 9',
      afterReconnect === String(HAND_EDITED) && readback9.threshold === HAND_EDITED && readback9.corrupted === false,
      `输入框=${HAND_EDITED} 且 RPC 回读 threshold=${HAND_EDITED} 且 corrupted=false`,
      `输入框=${afterReconnect} RPC=${JSON.stringify(readback9.raw ?? null).slice(0, 200)}`,
    )

    // ── ② 写坏文件 → 重载后回落缺省 50 + corrupted ──
    const corruptFile = path.join(dataDir, 'quota-call-refresh.json')
    fs.writeFileSync(corruptFile, '{ "threshold": 9, // 注释不是合法 JSON\n', 'utf-8')
    diag('corrupted threshold file written')
    await reloadRenderer(page, label)
    await openUsageThresholdInput(ui)
    const afterCorrupt = await waitForInputValue(page, 'setting-quota-refresh-threshold', THRESHOLD_DEFAULT)
    const readbackCorrupt = await readQuotaRefreshThreshold(proto)
    contract('corrupted_fallback', readbackCorrupt.threshold)
    contract('corrupted_flag', readbackCorrupt.corrupted ? 1 : 0)
    contract('corrupted_fallback_input', afterCorrupt)
    assertThat(
      '坏文件 → 回落缺省 50 且 corrupted:true 经 RPC 可见（不覆盖用户文件）',
      readbackCorrupt.threshold === THRESHOLD_DEFAULT && readbackCorrupt.corrupted === true,
      `RPC threshold=${THRESHOLD_DEFAULT} 且 corrupted=true`,
      `RPC=${JSON.stringify(readbackCorrupt.raw ?? null).slice(0, 200)}`,
    )
    assertThat(
      'renderer 侧重载后输入框同为缺省 50',
      afterCorrupt === String(THRESHOLD_DEFAULT),
      `input value=${THRESHOLD_DEFAULT}`,
      `input value=${afterCorrupt}`,
    )
    // 不覆盖用户文件：坏文件仍在盘上（下次 set 即修复，读侧不主动改写）
    const stillThere = readThresholdFile(dataDir)
    contract('corrupt_file_preserved', stillThere.exists === true && stillThere.parsed === null ? 1 : 0)
    assertThat(
      '读侧不覆盖用户坏文件（原样保留，修复走 set 通道）',
      stillThere.exists === true && stillThere.parsed === null,
      '坏文件仍在盘上且不可解析',
      `exists=${stillThere.exists} parseError=${stillThere.parseError ?? '<none>'} body=${JSON.stringify(stillThere.body.slice(0, 80))}`,
    )
    out('RESULT threshold-file-edit PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

// ── scenario：concurrent-dedup（B3）──────────────────────────────────
/**
 * B3 并发不重查：两个 mock 会话对同一 provider 同时过阈值 + 连续帧跨越 fetch 在途期，
 * 断言每 provider quota 端点恰好 1 次（10s 节流 + pending 复用）。
 *
 * 机制对位（design「计数口径」+「开关与状态转移」两节）：
 *   - 计数器按 provider 维度维护、跨会话共享 → 两会话的消息交替推同一个计数；
 *   - markPending 是触发门：在途期第二触发点返回 false → **计数保留不清零**；
 *   - 在途查询落定后，下一个计数事件重新触发 → 此时 runtime 10s 节流（lastFetchTime 在
 *     finishFetch 完成时刻写）直接返回缓存、不发 HTTP。
 *
 * 在途窗口的确定性构造：计数端点加 6s 响应延迟（< declarative-fetch 的 8s 请求超时），
 * 使「会话 B 的阈值跨越落在会话 A 的 fetch 在途期内」成为排程事实而非竞态赌博。时序：
 *   A 发 3 条 → 触发（fetch 在途，6s 后落定）→ B 发 3 条 → markPending false（计数保留）
 *   → 等 A 落定 → B 再发 1 条 → 重新触发但命中 10s 节流 → 端点仍 1 次。
 *
 * 为什么补 phase ②（B 的正向对照）：本 scenario 的主断言是「端点恰好 1 次」，若会话 B 的
 * 帧根本没被计数（未订阅 / live state 未知 → monitor 静默跳过，少计方向安全），主断言
 * 仍会绿——那是假通过。phase ② 在节流窗过期后让 B 单独再过一次阈值：只有 B 的帧真的
 * 被计数过，才会产生第二次端点命中。据此把「B 确实在计数面内」变成可证事实。
 *
 * 装配：两会话都开进 UI（openSessionInUi）——主路径计数的挂点在 routeInbound（唯一入站
 * 漏斗），只要求 renderer 的 WS 订阅；但归属判据 live state 的 modelId 来自订阅回放的
 * session.state_changed，打开会话是让它到位的确定路径（T1 同款）。fetcher 后注入，
 * 故浮层挂载首查零 HTTP，before=0 可归因。
 */
async function runConcurrentDedup() {
  const THRESHOLD = 3
  const COUNTER_DELAY_MS = 6_000 // fetch 在途窗口（须 < 8000ms 请求超时）
  const THROTTLE_MS = 10_000 // runtime QuotaService.fetch 的最小间隔（quota-service.ts THROTTLE_MS）
  const THROTTLE_MARGIN_MS = 1_500 // 节流窗判定的安全余量
  const labelA = 'qcr-concurrent-a'
  const labelB = 'qcr-concurrent-b'
  const turnsA = ['concurrent-a turn 1', 'concurrent-a turn 2', 'concurrent-a turn 3']
  const turnsB = ['concurrent-b turn 1', 'concurrent-b turn 2', 'concurrent-b turn 3', 'concurrent-b turn 4']
  const PHYSICAL_TAIL = ['concurrent-b turn 5', 'concurrent-b turn 6', 'concurrent-b turn 7']
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'concurrent-dedup',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD,
      fetchersUpfront: false,
      counterDelayMs: COUNTER_DELAY_MS,
      steps: [...turnsA, ...turnsB, ...PHYSICAL_TAIL],
    })
    const { instance, counter, dataDir } = ctx
    proto = await instance.protocol()
    ui = await instance.ui()
    const sessionA = await createSession(proto, labelA)
    const sessionB = await createSession(proto, labelB)
    await waitForSessionRow(ui, labelA)
    const subBaselineA = subscribeEvidence(readRuntimeLog(dataDir), sessionA).length
    await waitForRendererSubscribed(dataDir, sessionA, subBaselineA)
    await waitForSessionRow(ui, labelB)
    const subBaselineB = subscribeEvidence(readRuntimeLog(dataDir), sessionB).length
    await waitForRendererSubscribed(dataDir, sessionB, subBaselineB)

    // 两会话都开进 UI：A 的 live state 先就位，切到 B 时 A 的已缓存条目不清（只有删除会话才
    // removeLiveState），且 WS 订阅随连接常驻（切会话不退订）——A 的帧继续进计数面。
    await openSessionInUi(ui, labelA)
    await ui.expectVisible('testid=plan-quota-querying', { timeoutMs: DOM_TIMEOUT_MS })
    await openSessionInUi(ui, labelB)
    assertThat(
      '两会话浮层挂载首查均未打端点（fetcher 未注册 → 出口①静默）',
      counter.count() === 0,
      'quota_fetches=0',
      `quota_fetches=${counter.count()} hits=${JSON.stringify(counter.hits)}`,
    )

    writeRemoteFetcherCache(dataDir, { [fetcherIdFor(PROVIDER_ID)]: fetcherConfig(counter, PROVIDER_ID) })
    diag('fetcher injected into remote-config cache')

    // ── phase ①：A 过阈值触发（fetch 在途 6s），B 紧接着过阈值被 pending 挡下 ──
    const before = counter.count()
    contract('quota_fetches_before', before)
    assertThat('触发前端点零命中', before === 0, 'quota_fetches_before=0', `quota_fetches_before=${before}`)

    for (const [index, text] of turnsA.entries()) {
      await sendTurn(proto, sessionA, text, index + 1)
      diag(`A turn ${index + 1} done, quota_fetches=${counter.count()}`)
    }
    // A 的第 3 条已过阈值 → fetch 已发起。**必须条件轮询**：monitor 的触发链是异步的
    // （帧 → routeInbound → effect → RPC → runtime → fetcher → HTTP），sendTurn 只保证该轮
    // message.complete 已到，直接读计数器会撞读点竞态（实测：帧与 messageId 都在、计数已过
    // 阈值，但读数时 HTTP 尚未发出）。端点请求到达即记账，故计数达标 = 已发起；响应延迟
    // 6s 未返回 = 仍在途。
    const inflight = await waitForQuotaHits(counter, PROVIDER_ID, 1)
    const aFrames = assistantEndFrameStats(proto, sessionA)
    contract('quota_fetches_inflight', inflight)
    contract('session_a_end_frames', aFrames.total)
    contract('session_a_end_frames_with_message_id', aFrames.withMessageId)
    diag(`session A assistant end frames: ${JSON.stringify(aFrames)}`)
    assertThat(
      'A 过阈值 3 触发一次查询（端点已记账、响应在途）',
      inflight === 1,
      'quota_fetches_inflight=1',
      `quota_fetches_inflight=${inflight} frames=${JSON.stringify(aFrames)} hits=${JSON.stringify(counter.hits)}`,
    )

    for (const [index, text] of turnsB.slice(0, 3).entries()) {
      await sendTurn(proto, sessionB, text, index + 1)
      diag(`B turn ${index + 1} done, quota_fetches=${counter.count()}`)
    }
    const bFrames = assistantEndFrameStats(proto, sessionB)
    contract('session_b_end_frames', bFrames.total)
    contract('session_b_end_frames_with_message_id', bFrames.withMessageId)
    diag(`session B assistant end frames: ${JSON.stringify(bFrames)}`)
    // 「无新增」同样取条件稳定读数：B 的触发若发生，其 HTTP 记账也是异步的——直接读会
    // 把「还没发出去」误判成「被挡下了」。
    const duringInflight = await waitForCountStable(counter)
    contract('quota_fetches_during_inflight', duringInflight)
    assertThat(
      'B 在 A 的 fetch 在途期过阈值：pending 复用挡下第二次触发（端点不新增）',
      duringInflight === 1,
      'quota_fetches_during_inflight=1',
      `quota_fetches_during_inflight=${duringInflight} hits=${JSON.stringify(counter.hits)}`,
    )

    // A 的 fetch 落定（条件轮询：端点计数先于响应记账，落定判据见 waitForQuotaLanding）
    const landedAt = await waitForQuotaLanding(counter, PROVIDER_ID, 1, COUNTER_DELAY_MS)
    contract('quota_fetch_landed', 1)

    // B 的下一条消息：计数保留值（3）已过阈值 → 重新触发 → 命中 10s 节流返回缓存
    await sendTurn(proto, sessionB, turnsB[3], 4)
    const windowTotal = await waitForCountStable(counter)
    contract('quota_fetches_per_provider', windowTotal)
    assertThat(
      '并发窗口内每 provider 端点恰好 1 次（pending 复用 + 10s 节流）',
      windowTotal === 1,
      'quota_fetches_per_provider=1',
      `quota_fetches_per_provider=${windowTotal} hits=${JSON.stringify(counter.hits)}`,
    )

    // ── phase ②：节流窗过期后 B 单独再过阈值（B 在计数面内的正向对照）──
    await waitForThrottleWindow(landedAt, THROTTLE_MS + THROTTLE_MARGIN_MS)
    for (const [index, text] of PHYSICAL_TAIL.entries()) {
      await sendTurn(proto, sessionB, text, 5 + index)
    }
    const bFramesAfter = assistantEndFrameStats(proto, sessionB)
    contract('session_b_end_frames_total', bFramesAfter.total)
    contract('session_b_end_frames_with_message_id', bFramesAfter.withMessageId)
    diag(`session B assistant end frames (after window): ${JSON.stringify(bFramesAfter)}`)
    const afterWindow = await waitForQuotaHits(counter, PROVIDER_ID, 2)
    contract('session_b_recount_triggered', afterWindow === 2 ? 1 : 0)
    contract('quota_fetches_total_after_window', afterWindow)
    assertThat(
      '正向对照：节流窗过期后 B 的后续调用再次触发（证明 B 的帧自始在计数面内）',
      afterWindow === 2,
      'quota_fetches_total_after_window=2',
      `quota_fetches_total_after_window=${afterWindow} hits=${JSON.stringify(counter.hits)}`,
    )
    out('RESULT concurrent-dedup PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

/**
 * 等「计数达标且响应已落定」，返回**响应落定时刻**（= 请求记账时刻 + 端点延迟）。
 *
 * 为什么返回落定时刻而非记账时刻：runtime 的 10s 节流锚点 lastFetchTime 写在
 * finishFetch（响应落定）处，不在请求发起处。B3 phase ② 要等节流窗过期，起点必须取落定
 * 时刻——取记账时刻会少等一个端点延迟量，phase ② 的触发被节流吞掉（实测形态：正向对照
 * 恒不触发，被误读成「会话 B 不在计数面内」）。
 *
 * 落定判据 = 计数稳定 + 已跨过该 scenario 的端点延迟量级（条件判据，非固定 sleep）。
 *
 * @param counterDelayMs 该 scenario 装配的端点响应延迟（与 assemble 的 counterDelayMs 同值）
 */
async function waitForQuotaLanding(counter, providerId, expected, counterDelayMs, timeoutMs = QUOTA_SETTLE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  let stable = 0
  let lastAt = 0
  for (;;) {
    if (counter.countFor(providerId) >= expected) {
      const at = counter.hitsFor(providerId).at(-1)?.at ?? 0
      stable = at === lastAt ? stable + 1 : 0
      lastAt = at
      if (stable >= 3 && Date.now() - at > counterDelayMs) return at + counterDelayMs
    }
    if (Date.now() >= deadline) return (counter.hitsFor(providerId).at(-1)?.at ?? Date.now()) + counterDelayMs
    await sleep(POLL_INTERVAL_MS)
  }
}

/**
 * 等 runtime 10s 节流窗过期（以 fetch **落定**时刻为起点；等待一个已登记的窗，非判死机制）。
 *
 * @param landedAt 响应落定时刻（waitForQuotaLanding 的返回值）
 */
async function waitForThrottleWindow(landedAt, waitMs) {
  const deadline = landedAt + waitMs
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS)
  }
}

// ── scenario：aggregation-skip（B1）────────────────────────────────────
/**
 * B1 聚合路由虚拟键跳过：实例装配 providers.json 顶层 routes（聚合路由），会话走虚拟键
 * aggregation/<routeId>，发超过阈值条数；断言该 provider 的 /quota 端点零命中。
 *
 * 反向可判性：虚拟键若被错归因到成员 provider（mockllm，已开 quota.enabled），成员的
 * 端点会命中——零命中因此同时证明「跳过」与「未错归因」两件事。
 *
 * 装配要点（契约以源码为准）：
 *   - routes 段 schema = packages/extension-protocol/src/aggregation.ts 的
 *     AggregationRoutesFile（外层 `{version:1, routes:[...]}`，与 providers 键平级写在
 *     同一个 agent/config/providers.json）；pi-provider-aggregation 是 mandatory builtin
 *     （实例恒载），工厂期同步读该段并 registerVirtualModel；
 *   - 会话模型在 create 时经 modelOverride 给定虚拟键（协议字段，transport 透传至
 *     sessionService.create）——create 时给定让「生效模型 = 虚拟键」从第一帧起成立，
 *     不存在切换前几帧归因到物理 provider 的窗口；
 *   - monitor 侧判据 = isAggregationModelRef(modelId)（shared aggregation.ts 单点）：
 *     v1 不展开路由成员，member 的调用由各自的帧单独计数。
 *
 * 降级登记（fact-check 未核实风险节的退路）：若路由装配后会话切虚拟键不可驱（create
 * 回执的 session.modelId 不是虚拟键），则不虚构零命中——改断言装配自检失败并明示
 * 「虚拟键不可驱，B1 退交 monitor 单测（isAggregationModelRef 跳过）覆盖」。
 */
async function runAggregationSkip() {
  const THRESHOLD = 3
  const MESSAGES = ['aggregation turn 1', 'aggregation turn 2', 'aggregation turn 3', 'aggregation turn 4', 'aggregation turn 5']
  const PHYSICAL_MESSAGES = ['aggregation physical 1', 'aggregation physical 2', 'aggregation physical 3']
  const label = 'qcr-aggregation-skip'
  let ctx = null
  let proto = null
  let ui = null
  try {
    ctx = await assemble({
      scenario: 'aggregation-skip',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD,
      fetchersUpfront: true,
      steps: [...MESSAGES, ...PHYSICAL_MESSAGES],
      routes: [aggregationRoute()],
    })
    const { instance, counter, dataDir } = ctx
    proto = await instance.protocol()
    ui = await instance.ui()
    const sessionId = await createSession(proto, label, { modelOverride: AGGREGATION_REF })
    await waitForSessionRow(ui, label)
    const subBaseline = subscribeEvidence(readRuntimeLog(dataDir), sessionId).length
    await waitForRendererSubscribed(dataDir, sessionId, subBaseline)

    // 装配自检：会话生效模型确为虚拟键（不可驱则明示降级，不虚构零命中）
    const state = await proto.call('session.getState', { sessionId }, { timeoutMs: 60_000 })
    contract('effective_model', state?.modelId ?? '<none>')
    assertThat(
      '会话生效模型 = 聚合虚拟键 aggregation/<routeId>',
      state?.modelId === AGGREGATION_REF,
      `session.getState.modelId=${AGGREGATION_REF}`,
      `modelId=${state?.modelId ?? '<none>'}（虚拟键不可驱 → B1 退交 monitor 单测覆盖，不虚构命中）`,
    )

    // 会话不进 UI：避免浮层挂载首查把成员 provider 的端点打出来（fetcher 已注册），
    // 零命中才可单独归因于「计数面跳过虚拟键」。WS 订阅 + live state 已由上面的门保证。
    const before = counter.countFor(PROVIDER_ID)
    contract('aggregation_quota_fetches_before', before)
    assertThat(
      '触发前成员 provider 端点零命中',
      before === 0,
      'aggregation_quota_fetches_before=0',
      `before=${before} hits=${JSON.stringify(counter.hits)}`,
    )

    for (const [index, text] of MESSAGES.entries()) {
      await sendTurn(proto, sessionId, text, index + 1)
      diag(`turn ${index + 1} done, quota_fetches=${counter.count()}`)
    }
    // 计数链落定窗口（sendTurn 已等 message.complete，稳定读数防 effect 未跑完的读点竞态）
    const memberHits = await waitForCountStable(counter)
    const allHits = counter.count()
    const mainRequests = (instance.mockLlm?.requests ?? []).filter((r) => r.status === 200).length
    contract('aggregation_quota_fetches', memberHits)
    contract('mock_requests', mainRequests)
    contract('threshold', THRESHOLD)
    assertThat(
      'mock 服务端确实受理了超过阈值条数的请求（路由可驱 + 轮次真实发生）',
      mainRequests >= MESSAGES.length,
      `mock_requests >= ${MESSAGES.length}`,
      `mock_requests=${mainRequests}`,
    )
    assertThat(
      '虚拟 provider 无 quota 端点命中（5 > 阈值 3 仍零命中：虚拟键被显式跳过，未错归因到成员）',
      memberHits === 0 && allHits === 0,
      'aggregation_quota_fetches=0',
      `aggregation_quota_fetches=${memberHits} all_hits=${allHits} hits=${JSON.stringify(counter.hits)}`,
    )

    // ── phase ②：同会话切物理键 = 正向对照（证明零命中源于虚拟键跳过，而非计数面失效）──
    // 若 renderer 未对该会话建订阅 / live state 未知，monitor 会静默跳过计数（少计方向安全）
    // ——那会让 phase ① 的「零命中」变成假通过。同实例同 provider 切回物理键再过阈值：
    // 只有计数面真的在工作，才会产生端点命中。
    const switched = await proto.call(
      'model.switch',
      { sessionId, provider: PROVIDER_ID, modelId: MAIN_MODEL },
      { replyType: 'model.switched', timeoutMs: 120_000 },
    )
    contract('physical_switch_model', `${switched?.provider}/${switched?.modelId}`)
    // 等 state_changed 落到位（live state 的归属判据随之更新；帧序保证：广播先于后续消息帧）
    await proto.waitFor(
      (e) => e.type === 'session.state_changed' && e.payload?.sessionId === sessionId && e.payload?.modelId === MODEL_REF,
      { timeoutMs: 60_000 },
    )
    for (const [index, text] of PHYSICAL_MESSAGES.entries()) {
      await sendTurn(proto, sessionId, text, MESSAGES.length + index + 1)
    }
    const physicalHits = await waitForQuotaHits(counter, PROVIDER_ID, 1)
    contract('physical_key_quota_fetches', physicalHits)
    assertThat(
      '正向对照：同实例切物理键后过阈值触发恰好一次（计数面工作正常，零命中可归因于虚拟键跳过）',
      physicalHits === 1,
      'physical_key_quota_fetches=1',
      `physical_key_quota_fetches=${physicalHits} hits=${JSON.stringify(counter.hits)}`,
    )
    out('RESULT aggregation-skip PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

// ── scenario：engine-path（T3）──────────────────────────────────────────
/**
 * T3 引擎路径触发：孙进程多轮 assistant 过阈值 → 端点命中 0→1。
 *
 * 单 provider（主会话与孙进程同为 mockllm）时的归因说明（acceptance 允许的合并计数口径）：
 * 端点路径 /quota/mockllm 不区分调用来自主会话还是孙进程，故阈值取 6 而非 3——主会话不可
 * 避免地有 3 个 assistant 轮（派发轮 + 收尾轮 + 完成通知轮，每轮一次 provider 往返 =
 * message.message_end 一帧），低于阈值；孙进程 10 轮把累计计数推过阈值。于是「阈值只能由
 * 引擎路径跨过」可判：主会话单独永远到不了 6。诊断行 main_model_requests / sub_model_requests
 * 把两侧往返数落到 stdout，归因逻辑可复核。
 *
 * 时序：fetcher 启动即注册（fetchersUpfront）但会话不进 UI——浮层不挂载即无挂载首查，
 * before=0 成立；端点命中只能来自计数触发。
 */
async function runEnginePath() {
  const THRESHOLD = 6
  const SUB_ROUNDS = 10
  const label = 'qcr-engine-path'
  const slug = 'engine-path-sub'
  let ctx = null
  let proto = null
  try {
    ctx = await assemble({
      scenario: 'engine-path',
      quotaByProvider: { [PROVIDER_ID]: { enabled: true } },
      threshold: THRESHOLD,
      fetchersUpfront: true,
      script: {
        [MODEL_REF]: mainDispatchScript({
          modelRef: SUB_REF,
          task: 'engine-path probe: read the file each round, then report done',
          slug,
          notifyText: 'engine-path subagent finished',
        }),
        [SUB_REF]: subagentRoundsScript(SUB_ROUNDS, {
          textPrefix: 'engine-path-sub',
          readPath: path.join(REPO, 'package.json'),
        }),
      },
      actors: [MAIN_MODEL, SUB_MODEL],
    })
    const { instance, counter } = ctx
    proto = await instance.protocol()
    const sessionId = await createSession(proto, label)

    const before = counter.countFor(PROVIDER_ID)
    contract('engine_quota_fetches_before', before)
    assertThat(
      '触发前端点零命中（浮层未挂载 → 无挂载首查）',
      before === 0,
      'engine_quota_fetches_before=0',
      `engine_quota_fetches_before=${before} hits=${JSON.stringify(counter.hits)}`,
    )

    // 派发轮：主 agent 剧本发一条 subagent_start（显式 model = mockllm/mock-sub-a）
    await sendTurn(proto, sessionId, 'dispatch one subagent (engine-path)', 1)

    // 孙进程终态（subagent.list 条件轮询）
    const { record } = await waitForSubagentTerminal(proto, sessionId, slug)
    assertThat(
      '孙进程 record 收敛到终态',
      record !== null && record.status !== 'running',
      `record.status != running（slug=${slug}）`,
      `record=${JSON.stringify(record ?? null).slice(0, 300)}`,
    )

    const mainRequests = (instance.mockLlm?.requests ?? []).filter((r) => r.model === MAIN_MODEL && r.status === 200).length
    const subRequests = subagentRequestCount(instance, SUB_MODEL)
    contract('main_model_requests', mainRequests)
    contract('sub_model_requests', subRequests)
    contract('threshold', THRESHOLD)
    assertThat(
      '主会话往返数低于阈值（阈值只能由引擎路径跨过）',
      mainRequests < THRESHOLD,
      `main_model_requests < ${THRESHOLD}`,
      `main_model_requests=${mainRequests}`,
    )
    assertThat(
      '孙进程确实多轮往返（mock 服务端子演员请求）',
      subRequests >= SUB_ROUNDS,
      `sub_model_requests >= ${SUB_ROUNDS}`,
      `sub_model_requests=${subRequests}`,
    )

    const after = await waitForQuotaHits(counter, PROVIDER_ID, 1)
    contract('engine_quota_fetches_after', after)
    assertThat(
      '过阈值触发恰好一次刷新（0→1，同一计数器对象前后取值）',
      after === 1,
      'engine_quota_fetches_after=1',
      `engine_quota_fetches_after=${after} hits=${JSON.stringify(counter.hits)}`,
    )
    out('RESULT engine-path PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

// ── scenario：engine-attribution（T4）───────────────────────────────────
/**
 * T4 引擎归因到孙进程生效模型（裁决③核心）：主会话 provider A、孙进程派发显式 provider B。
 *
 * 归因判据：tee 帧 payload.model 由引擎侧 per-record stamp 经 raw-mirror `m` → runtime
 * mirror lastModel 透传（孙进程自报生效模型）。若归因错到主 agent 模型，则 A 的端点被刷、
 * B 零命中——反向可判。
 *
 * 阈值 6 > 主会话 3 轮（A 侧永远不触发），B 侧 10 轮跨过 → B 端点恰好 1 次。
 */
async function runEngineAttribution() {
  const THRESHOLD = 6
  const SUB_ROUNDS = 10
  const label = 'qcr-engine-attribution'
  const slug = 'engine-attribution-sub'
  let ctx = null
  let proto = null
  try {
    ctx = await assemble({
      scenario: 'engine-attribution',
      quotaByProvider: {
        [PROVIDER_ID]: { enabled: true },
        [PROVIDER_ID_B]: { enabled: true },
      },
      threshold: THRESHOLD,
      fetchersUpfront: true,
      script: {
        [MODEL_REF]: mainDispatchScript({
          modelRef: SUB_REF_B,
          task: 'engine-attribution probe: read the file each round, then report done',
          slug,
          notifyText: 'engine-attribution subagent finished',
        }),
        [SUB_REF_B]: subagentRoundsScript(SUB_ROUNDS, {
          textPrefix: 'engine-attribution-sub',
          readPath: path.join(REPO, 'package.json'),
        }),
      },
      actors: [MAIN_MODEL],
      extraProviders: [{ id: PROVIDER_ID_B, models: [SUB_MODEL_B] }],
    })
    const { instance, counter } = ctx
    proto = await instance.protocol()
    const sessionId = await createSession(proto, label)

    const aBefore = counter.countFor(PROVIDER_ID)
    const bBefore = counter.countFor(PROVIDER_ID_B)
    contract('provider_a_quota_fetches_before', aBefore)
    contract('provider_b_quota_fetches_before', bBefore)
    assertThat(
      '触发前两端点零命中',
      aBefore === 0 && bBefore === 0,
      'provider_a_quota_fetches_before=0 且 provider_b_quota_fetches_before=0',
      `a=${aBefore} b=${bBefore} hits=${JSON.stringify(counter.hits)}`,
    )

    await sendTurn(proto, sessionId, 'dispatch one subagent on provider B (engine-attribution)', 1)

    const { record } = await waitForSubagentTerminal(proto, sessionId, slug)
    assertThat(
      '孙进程 record 收敛到终态',
      record !== null && record.status !== 'running',
      `record.status != running（slug=${slug}）`,
      `record=${JSON.stringify(record ?? null).slice(0, 300)}`,
    )
    contract('subagent_record_model', record?.model ?? '<none>')
    const bRequests = subagentRequestCount(instance, SUB_MODEL_B)
    contract('sub_model_requests', bRequests)
    assertThat(
      '孙进程确实用 provider B 的模型多轮往返',
      record?.model === SUB_REF_B && bRequests >= SUB_ROUNDS,
      `record.model=${SUB_REF_B} 且 sub_model_requests >= ${SUB_ROUNDS}`,
      `record.model=${record?.model ?? '<none>'} sub_model_requests=${bRequests}`,
    )

    const bAfter = await waitForQuotaHits(counter, PROVIDER_ID_B, 1)
    const aAfter = counter.countFor(PROVIDER_ID)
    contract('provider_b_quota_fetches', bAfter)
    contract('provider_a_quota_fetches_delta', aAfter - aBefore)
    assertThat(
      'B 的 quota 端点恰好命中 1 次（引擎路径归因到孙进程生效模型）',
      bAfter === 1,
      'provider_b_quota_fetches=1',
      `provider_b_quota_fetches=${bAfter} hits=${JSON.stringify(counter.hits)}`,
    )
    assertThat(
      'A 的 quota 端点零新增（未错归因到主 agent 模型）',
      aAfter - aBefore === 0,
      'provider_a_quota_fetches_delta=0',
      `provider_a_quota_fetches_delta=${aAfter - aBefore} hits=${JSON.stringify(counter.hits)}`,
    )
    out('RESULT engine-attribution PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

// ── scenario：engine-hot-switch-attribution（B2）────────────────────────
/**
 * B2 在途热切归因：派发 provider B 的孙进程，途经 subagent.setModel（subagentId 寻址）
 * 在途热切到 provider C，断言热切后 C 端点命中、B 无新增、A 零新增。
 *
 * 驱动时点取事实而非时间：轮询 mock 服务端子演员（mock-sub-b）已受理请求数，达到
 * HOT_SWITCH_AFTER_REQUESTS 才发 setModel——此时孙进程确定在跑且在途。tps 节流把每轮
 * 拉成 ~1s+ 的流式窗口，使 RPC（经 runtime 网关 → 主 pi 扩展命令 → 引擎 set_model +
 * get_state 回读）落在孙进程存活期内。
 *
 * 阈值与轮数配比（B_pre + C_post = 总轮数，需同时满足 B_pre < T ≤ C_post < 2T）：
 *   T=10、B/C 队列各 18 轮 → 热切落在第 1..9 轮之间两条断言同时成立；且任一侧累计都只跨阈
 *   值一次（C_post=18 < 2T=20；未热切的降级形态 B=18 同理只 1 次），窗口宽防竞态误判。
 *
 * 降级（fact-check 未核实风险节登记的退路）：若 setModel 回执不是 effective（无活进程 /
 * 引擎不支持热切 = 在途热切不可驱），则不虚构 C 命中——改断言 spawn 时归因即正确
 * （B 端点恰好 1 次）+ 热切通道可达（RPC 有回执不报错），并落 hot_switch_in_flight=0。
 */
/** 热切 RPC 回执契约登记（kind 分支 + effective 模型串 / 降级 note）。 */
function contractHotSwitchReply(reply) {
  contract('hot_switch_reply_kind', reply?.kind ?? '<none>')
  if (reply?.kind === 'effective') {
    contract('hot_switch_effective_model', `${reply.effectiveModel?.provider}/${reply.effectiveModel?.modelId}`)
    contract('hot_switch_in_flight', 1)
  } else {
    contract('hot_switch_in_flight', 0)
    contract('hot_switch_note', reply?.note ?? '<none>')
  }
}

/** 等子进程对目标模型的请求计数达到 min（在途热切的机器判据；条件轮询）。 */
async function waitForSubagentRequestsAtLeast(instance, model, min) {
  const deadline = Date.now() + SUBAGENT_TERMINAL_TIMEOUT_MS
  while (subagentRequestCount(instance, model) < min && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS)
  }
}

/** record 终态收敛断言 + 双端点计数契约登记（B/C 请求总数）。 */
async function assertSubagentTerminalAndCounts(proto, instance, sessionId, slug) {
  const { record } = await waitForSubagentTerminal(proto, sessionId, slug)
  assertThat(
    '孙进程 record 收敛到终态',
    record !== null && record.status !== 'running',
    `record.status != running（slug=${slug}）`,
    `record=${JSON.stringify(record ?? null).slice(0, 300)}`,
  )
  contract('sub_b_requests', subagentRequestCount(instance, SUB_MODEL_B))
  contract('sub_c_requests', subagentRequestCount(instance, SUB_MODEL_C))
}

/** effective 分支断言：热切后 C 恰 1 命中（stamp 随 setModel 回写更新），B/A 零新增。 */
async function assertEngineHotSwitchEffective(counter, before) {
  const cAfter = await waitForQuotaHits(counter, PROVIDER_ID_C, 1)
  const bAfter = counter.countFor(PROVIDER_ID_B)
  const aAfter = counter.countFor(PROVIDER_ID)
  contract('provider_c_quota_fetches_after', cAfter)
  contract('provider_b_quota_fetches_delta', bAfter - before.bBefore)
  contract('provider_a_quota_fetches_delta', aAfter - before.aBefore)
  assertThat(
    '热切后 C 的 quota 端点恰好命中 1 次（stamp 随 setModel 回写更新）',
    cAfter === 1,
    'provider_c_quota_fetches_after=1',
    `provider_c_quota_fetches_after=${cAfter} hits=${JSON.stringify(counter.hits)}`,
  )
  assertThat(
    '热切后 B 的 quota 端点无新增（切换前的累计未过阈值）',
    bAfter - before.bBefore === 0,
    'provider_b_quota_fetches_delta=0',
    `provider_b_quota_fetches_delta=${bAfter - before.bBefore} hits=${JSON.stringify(counter.hits)}`,
  )
  assertThat(
    'A 的 quota 端点零新增（未错归因到主 agent 模型）',
    aAfter - before.aBefore === 0,
    'provider_a_quota_fetches_delta=0',
    `provider_a_quota_fetches_delta=${aAfter - before.aBefore} hits=${JSON.stringify(counter.hits)}`,
  )
}

/** 降级分支断言：在途热切不可驱——spawn 归因即正确（B 恰 1、C 零、A 零新增），不虚构 C 命中。 */
async function assertEngineHotSwitchDegraded(counter, before, kind) {
  // 降级路径（fact-check 未核实风险节）：在途热切不可驱——不虚构 C 命中，改断言
  // spawn 时归因即正确（全部帧带 B → B 端点恰好 1 次）+ 通道可达（回执在场）。
  diag(`hot switch not in-flight (kind=${kind ?? '<none>'}) — degraded assertions`)
  const bAfter = await waitForQuotaHits(counter, PROVIDER_ID_B, 1)
  const cAfter = counter.countFor(PROVIDER_ID_C)
  const aAfter = counter.countFor(PROVIDER_ID)
  contract('provider_b_quota_fetches', bAfter)
  contract('provider_c_quota_fetches', cAfter)
  contract('provider_a_quota_fetches_delta', aAfter - before.aBefore)
  assertThat(
    '降级：spawn 时归因即正确（未热切，全部帧归因到 B → B 端点恰好 1 次）',
    bAfter === 1,
    'provider_b_quota_fetches=1',
    `provider_b_quota_fetches=${bAfter} hits=${JSON.stringify(counter.hits)}`,
  )
  assertThat(
    '降级：C 端点零命中（热切未在途生效，不虚构命中）',
    cAfter === 0,
    'provider_c_quota_fetches=0',
    `provider_c_quota_fetches=${cAfter} hits=${JSON.stringify(counter.hits)}`,
  )
  assertThat(
    '降级：A 端点零新增（未错归因到主 agent 模型）',
    aAfter - before.aBefore === 0,
    'provider_a_quota_fetches_delta=0',
    `provider_a_quota_fetches_delta=${aAfter - before.aBefore} hits=${JSON.stringify(counter.hits)}`,
  )
}

async function runEngineHotSwitchAttribution() {
  const THRESHOLD = 10
  const SUB_ROUNDS = 18
  const HOT_SWITCH_AFTER_REQUESTS = 3
  const TPS = 20
  const label = 'qcr-engine-hot-switch'
  const slug = 'engine-hot-switch-sub'
  let ctx = null
  let proto = null
  try {
    ctx = await assemble({
      scenario: 'engine-hot-switch',
      quotaByProvider: {
        [PROVIDER_ID]: { enabled: true },
        [PROVIDER_ID_B]: { enabled: true },
        [PROVIDER_ID_C]: { enabled: true },
      },
      threshold: THRESHOLD,
      fetchersUpfront: true,
      tps: TPS,
      script: {
        [MODEL_REF]: mainDispatchScript({
          modelRef: SUB_REF_B,
          task: 'engine-hot-switch probe: read the file each round, then report done',
          slug,
          notifyText: 'engine-hot-switch subagent finished',
        }),
        [SUB_REF_B]: subagentRoundsScript(SUB_ROUNDS, {
          textPrefix: 'engine-hot-switch-sub',
          filler: 'x'.repeat(80),
          readPath: path.join(REPO, 'package.json'),
        }),
        [SUB_REF_C]: subagentRoundsScript(SUB_ROUNDS, {
          textPrefix: 'engine-hot-switch-sub-after',
          filler: 'x'.repeat(80),
          readPath: path.join(REPO, 'package.json'),
        }),
      },
      actors: [MAIN_MODEL],
      extraProviders: [
        { id: PROVIDER_ID_B, models: [SUB_MODEL_B] },
        { id: PROVIDER_ID_C, models: [SUB_MODEL_C] },
      ],
    })
    const { instance, counter } = ctx
    proto = await instance.protocol()
    const sessionId = await createSession(proto, label)

    const aBefore = counter.countFor(PROVIDER_ID)
    const bBefore = counter.countFor(PROVIDER_ID_B)
    const cBefore = counter.countFor(PROVIDER_ID_C)
    contract('provider_a_quota_fetches_before', aBefore)
    contract('provider_b_quota_fetches_before', bBefore)
    contract('provider_c_quota_fetches_before', cBefore)
    assertThat(
      '触发前三端点零命中',
      aBefore === 0 && bBefore === 0 && cBefore === 0,
      'a/b/c 三端点 before 均 0',
      `a=${aBefore} b=${bBefore} c=${cBefore} hits=${JSON.stringify(counter.hits)}`,
    )

    await sendTurn(proto, sessionId, 'dispatch one subagent on provider B (engine-hot-switch)', 1)

    // 等 record 出现并拿到 subagentId（setModel 寻址键）
    const subagentId = await waitForSubagentId(proto, sessionId, slug)
    diag(`subagent subagentId=${subagentId}`)

    // 在途热切：孙进程确定在跑（mock 已受理 N 次子演员请求）才发 RPC
    await waitForSubagentRequestsAtLeast(instance, SUB_MODEL_B, HOT_SWITCH_AFTER_REQUESTS)
    diag(`sub-b requests before switch=${subagentRequestCount(instance, SUB_MODEL_B)}`)

    const reply = await hotSwitchModel(proto, subagentId, PROVIDER_ID_C, SUB_MODEL_C)
    contractHotSwitchReply(reply)
    await assertSubagentTerminalAndCounts(proto, instance, sessionId, slug)

    if (reply?.kind === 'effective') {
      await assertEngineHotSwitchEffective(counter, { aBefore, bBefore })
    } else {
      await assertEngineHotSwitchDegraded(counter, { aBefore, bBefore }, reply?.kind)
    }
    out('RESULT engine-hot-switch-attribution PASS')
  } finally {
    if (ctx) await teardown(ctx, proto)
  }
}

/** 等目标 slug 的 record 出现并返回 subagentId（setModel 寻址键；条件轮询）。 */
async function waitForSubagentId(proto, sessionId, slug) {
  const deadline = Date.now() + SUBAGENT_TERMINAL_TIMEOUT_MS
  while (Date.now() < deadline) {
    const reply = await proto.call('session.getSubagents', { sessionId }, { timeoutMs: 60_000 })
    const record = (reply.subagents ?? []).find((r) => r.slug === slug)
    const id = record?.subagentId ?? record?.id
    if (typeof id === 'string' && id.length > 0) return id
    await sleep(POLL_INTERVAL_MS)
  }
  throw new Error(`未在 ${SUBAGENT_TERMINAL_TIMEOUT_MS}ms 内等到 subagent record（slug=${slug}）`)
}
async function waitForReplaySettled(page, label) {
  await page.locator(`css=.session-item[aria-label="${label}"]`).first().waitFor({ state: 'visible', timeout: REBOOT_TIMEOUT_MS })
}

/** CDP 重载 renderer（等价用户刷新窗口：整页重载 → WS 重连 → 列表回填 → 订阅重建 → ring 回放）。 */
async function reloadRenderer(page, label) {
  await page.reload({ timeout: REBOOT_TIMEOUT_MS })
  await waitForReplaySettled(page, label)
}

/**
 * 等回放正面证据：runtime 日志新增目标 session 的 `[bus-observe] subscribe` 行。
 * ringSize ≥ 1 = 订阅时 ring 非空（回放确实发生了），返回新增行数。
 */
async function waitForReplayEvidence(dataDir, sessionId, baseline) {
  const deadline = Date.now() + REPLAY_EVIDENCE_TIMEOUT_MS
  let latest = subscribeEvidence(readRuntimeLog(dataDir), sessionId)
  while (Date.now() < deadline) {
    latest = subscribeEvidence(readRuntimeLog(dataDir), sessionId)
    if (latest.length > baseline) break
    await sleep(POLL_INTERVAL_MS)
  }
  const added = latest.slice(baseline)
  const maxRing = added.reduce((max, entry) => Math.max(max, entry.ringSize), 0)
  diag(`replay evidence added=${added.length} maxRingSize=${maxRing}`)
  return added.filter((entry) => entry.ringSize >= 1).length
}

// ── 收尾 ────────────────────────────────────────────────────────────────
/** dispose 自毁实例 + 关计数端点（失败路径也必达，防泄漏 dev-instance 资源）。 */
async function teardown(ctx, proto) {
  const { instance, counter, dataDir } = ctx
  if (proto) await proto.close().catch(() => {
    /* 协议连接已断（实例已停）时的收尾噪音，不影响自毁 */
  })
  // 诊断转储：renderer console 里 monitor 的 skip/trigger 决策 + runtime 日志尾部——
  // 断言失败时「为什么没刷新」的现场证据（实例自毁后日志随目录删除，必须在 dispose 前读）。
  try {
    const logsDir = path.join(dataDir, 'logs')
    const consoleLog = fs.readdirSync(logsDir).filter((f) => f.startsWith('renderer-console-')).sort().pop()
    if (consoleLog) {
      const lines = fs.readFileSync(path.join(logsDir, consoleLog), 'utf-8').trim().split('\n')
      const hits = lines.filter((l) => l.includes('quota-call-monitor'))
      diag(`renderer-console monitor 决策 ${hits.length} 条`)
      for (const l of hits.slice(-10)) diag(`  ${l.slice(0, 300)}`)
    }
    const rtLog = fs.readdirSync(logsDir).filter((f) => f.startsWith('runtime-')).sort().pop()
    if (rtLog) {
      const lines = fs.readFileSync(path.join(logsDir, rtLog), 'utf-8').trim().split('\n')
      diag(`runtime 日志尾部 5 行`)
      for (const l of lines.slice(-5)) diag(`  ${l.slice(0, 240)}`)
    }
  } catch (e) {
    diag(`诊断转储失败（不影响自毁）：${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    const keep = path.join(RUN_DIR, `instance-logs-${path.basename(dataDir)}`)
    fs.cpSync(path.join(dataDir, 'logs'), keep, { recursive: true })
    diag(`instance logs kept at ${keep}`)
  } catch (e) {
    diag(`日志保留失败（不影响自毁）：${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    await instance.dispose()
  } catch (e) {
    diag(`dispose 未完全成功（数据目录保留以便定位）：${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    await counter.close()
  } catch (e) {
    diag(`quota counter 关闭失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── 分发表 ──────────────────────────────────────────────────────────────
const SCENARIOS = {
  'main-path': runMainPath,
  'main-path-disabled-provider': runDisabledProvider,
  'replay-dedup': runReplayDedup,
  'engine-path': runEnginePath,
  'engine-attribution': runEngineAttribution,
  'engine-hot-switch-attribution': runEngineHotSwitchAttribution,
  'threshold-transition': runThresholdTransition,
  'threshold-persistence': runThresholdPersistence,
  'threshold-file-edit': runThresholdFileEdit,
  'concurrent-dedup': runConcurrentDedup,
  'aggregation-skip': runAggregationSkip,
}

async function main() {
  const scenario = process.argv[2]
  const runner = SCENARIOS[scenario]
  if (!runner) {
    out(`unknown scenario: ${scenario ?? '<missing>'}`)
    out(`available: ${Object.keys(SCENARIOS).join(' | ')}`)
    process.exitCode = 2
    return
  }
  await runner()
}

main().catch((e) => {
  if (e instanceof AssertionFailure) {
    out(`FAIL ${e.label}`)
    out(`期望: ${e.expected}`)
    out(`实际: ${e.actual}`)
  } else {
    out(`FAIL ${e instanceof Error ? e.message : String(e)}`)
    if (e?.stack) diag(e.stack)
  }
  process.exitCode = 1
})
