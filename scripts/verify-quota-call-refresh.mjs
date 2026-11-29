#!/usr/bin/env node
/**
 * verify-quota-call-refresh.mjs —— quota-call-refresh 真机验收探针（e2e 资产 E2E-QCR-01）。
 *
 * 验收规格 = docs/quota-call-refresh/acceptance.md；装配规格 = 同目录 api.md「命令」节。
 * 每个 scenario 自建 mock-http 隔离实例（零 token）+ 自建 quota 计数 HTTP 面 + fetcher
 * 配置预置 + 阈值直写，doctor 就绪后经 CDP + WS RPC 驱动，断言读 mock 端点计数 / 浮层
 * DOM / 磁盘 / runtime 日志四类对外可观察事实；退出码 0 = 通过，非 0 = 失败并打印期望 vs 实际。
 *
 * scenario（本棒交付 trunk 三个，其余由后续枝补——分发表在文件尾部 SCENARIOS）：
 *   main-path                  T1：3 条消息过阈值 3 → 端点命中 0→1 + 浮层条目数据刷新
 *   main-path-disabled-provider T2：provider 不开 quota.enabled，5 条消息 → 零命中零 store 写
 *   replay-dedup               T7：阈值 10000/2 两阶段 + CDP 重载触发 ring 回放 → 增量 0 / ≤1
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
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ── 路径 ────────────────────────────────────────────────────────────────
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RUN_DIR = path.join(REPO, '.run', 'tree-plant', 'quota-call-refresh')
const SKILL_LIB = path.resolve(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'instance.mjs')

// ── 装配常量 ────────────────────────────────────────────────────────────
const PROVIDER_ID = 'mockllm'
const MAIN_MODEL = 'mock-1'
const SUB_MODEL = 'mock-sub-a'
const MODEL_REF = `${PROVIDER_ID}/${MAIN_MODEL}`
/** 自定义 fetcher id（providers.json extras.quota.fetcher 引用它；id 是持久化契约，只增不改名）。 */
const FETCHER_ID = 'verify-quota-counter'
/** mock 端点返回的用量百分比（浮层 DOM 断言的可见锚点）。 */
const QUOTA_PCT = 42
/** mock 端点返回的重置剩余秒数（epochSecOrMs 模式，秒级戳 < 1e11）。 */
const QUOTA_RESET_SEC = 3600

// ── 超时常量 ────────────────────────────────────────────────────────────
const READY_TIMEOUT_MS = 180_000
const TURN_TIMEOUT_MS = 180_000
const DOM_TIMEOUT_MS = 30_000
const REPLAY_EVIDENCE_TIMEOUT_MS = 120_000
const POLL_INTERVAL_MS = 300
/** CDP 重载后等 renderer 重启完成（会话列表回到侧栏）的轮询上限。 */
const REBOOT_TIMEOUT_MS = 90_000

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
 */
function createQuotaCounter() {
  const hits = []
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    req.on('error', () => {
      /* 客户端提前断开：计数已记账，不补写响应 */
    })
    req.on('end', () => {
      hits.push({ at: Date.now(), url, method: req.method ?? 'GET' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          pct: QUOTA_PCT,
          resetSec: Math.floor(Date.now() / 1000) + QUOTA_RESET_SEC,
        }),
      )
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
function fetcherConfig(counter) {
  return {
    label: 'Verify Quota Counter',
    auth: ['api-key'],
    credential: 'bearer',
    requests: [{ name: 'main', url: `http://127.0.0.1:${counter.port}/quota/${PROVIDER_ID}` }],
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

// ── ③ provider quota 开关 + 阈值配置 ────────────────────────────────────
/** 预置 taiji 扩展域 extras（pi 不扫描 agent/config/ 子目录，无冲突）。 */
function writeProviderExtras(dataDir, quota) {
  const file = path.join(dataDir, 'agent', 'config', 'providers.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    `${JSON.stringify({ version: 1, providers: { [PROVIDER_ID]: { quota } } }, null, 2)}\n`,
    'utf-8',
  )
  return file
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
 * 起隔离实例 + 三步装配 + 就绪判定。
 *
 * 预置必须落在 launch 之前：renderer 首连（sendInitialState）时就要看到 provider 快照里的
 * quota.enabled 与阈值配置，否则浮层清单 / monitor 过滤 / 计数阈值都停在缺省态。
 * mkdtemp 已建空目录而模板种子不覆盖已存在目录，故先删掉让 --print 从模板整树播种
 * （与 createInstance llm 通道的合并式装配同源：models/settings/subagents 三件仍由它写）。
 */
async function assemble({ scenario, quota, threshold, fetchersUpfront, steps }) {
  const { createInstance, printInstance } = await loadSkillLib()
  const counter = createQuotaCounter()
  await counter.listen()

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const instance = createInstance({
    repo: REPO,
    name: `verify-qcr-${scenario}-${stamp}`,
    background: true,
    llm: {
      responses: { [MODEL_REF]: steps.map((text) => ({ text, stopReason: 'stop' })) },
      mainModel: MAIN_MODEL,
      subModel: SUB_MODEL,
    },
  })
  const dataDir = instance.dataDir
  diag(`instance name=${instance.name} dataDir=${dataDir} quotaPort=${counter.port}`)

  fs.rmSync(dataDir, { recursive: true, force: true })
  printInstance({ repo: REPO, name: instance.name, dataDir })
  const extrasFile = writeProviderExtras(dataDir, quota)
  const thresholdFile = writeThreshold(dataDir, threshold)
  const fetcherCacheFile = writeRemoteFetcherCache(
    dataDir,
    fetchersUpfront ? { [FETCHER_ID]: fetcherConfig(counter) } : {},
  )

  await instance.launch()
  const ready = await instance.waitReady({ timeoutMs: READY_TIMEOUT_MS })
  diag(`ready in ${ready.elapsedMs}ms extensions=${ready.extensions} runtime=${ready.runtimePort}`)
  const doctor = await instance.doctor()
  assertThat(
    'doctor 五项全绿',
    doctor.ok === true,
    'verdict=GREEN',
    `verdict=${doctor.raw?.verdict ?? '<none>'} exit=${doctor.exitCode}`,
  )

  return { instance, counter, dataDir, extrasFile, thresholdFile, fetcherCacheFile, ready }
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
/** 建主会话（mockllm/mock-1 为会话模型 = provider 段 mockllm）。 */
async function createSession(proto, label) {
  const created = await proto.call('session.create', { cwd: REPO, label }, { timeoutMs: 120_000 })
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
      quota: { enabled: true, fetcher: FETCHER_ID },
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
    writeRemoteFetcherCache(dataDir, { [FETCHER_ID]: fetcherConfig(counter) })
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
      quota: { enabled: false, fetcher: FETCHER_ID },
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
      quota: { enabled: true, fetcher: FETCHER_ID },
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

// ── 分发表（trunk 三个；其余 scenario 由后续枝补）───────────────────────
const SCENARIOS = {
  'main-path': runMainPath,
  'main-path-disabled-provider': runDisabledProvider,
  'replay-dedup': runReplayDedup,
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
