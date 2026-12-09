#!/usr/bin/env node
/**
 * run-arm.mjs —— /quota-wait 命令真机探针（真实 pi 进程 + 真实扩展 + 本地 mock 额度
 * 服务，零外网零 token）。场景：
 *   recover          T2：第二次查询返回恢复信号 → 免模型起守望，结束后唤醒消息进会话
 *   deadline         T3：显式截止时刻到点退出并唤醒会话
 *   files            T4：状态/结果/日志三件落 session 树 quota-watch 目录，schema 核验
 *   deadline-default T5：不带截止时刻，守到窗口重置 + 缓冲退出
 *   route-all-blocked    R1：聚合路由成员全部低于阈值 → 第二级 route-primary（prov-a）
 *   route-partial        R2：首选端点被额度挡下 → 第一级 route-live（prov-b）
 *   route-explicit       R3：显式 provider 参数覆盖缺省解析（prov-c）
 *   unresolved           R4：七种解析不出情形 → 回执报错零进程启动（zero-spawn）
 *                        （路由已停用 / 端点全窗外 / 无模型 / 截止写法不合法，加 W4 新增
 *                         无 quota 配置 / quota 已停用 / fetcher 名不在注册表）
 *   physical-default     R5：当前模型是物理 provider 模型 → current-model（prov-a）
 *   opendesign           W3：quota 指向手写 fetcher 的 provider 可起守望——回执
 *                        「守望已启动」且不含「无额度查询配置」（receipt-ok=1）
 * 断言面：进程退出码、文件系统状态（watch.json / result.json / watch.log）、会话文件
 * 里的消息条目（customType quota-watch:finished）、rpc 通道的 notify 回执帧。
 * 路由场景经 set_model RPC 切当前模型（聚合路由 / 物理模型），fixture 见
 * lib/harness.mjs setupRouteWatchDataDir（routes 域 + models.json + quota-cache.json）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  OPENDESIGN_PROVIDER_ID,
  ensureStagedCli,
  opendesignBody,
  REPO_ROOT,
  setupOpendesignWatchDataDir,
  setupRouteWatchDataDir,
  setupWatchDataDir,
  startMockQuotaServer,
  watchEnv,
  waitFor,
  WATCH_FETCHER_ID,
  windowBody,
} from './lib/harness.mjs'

const EXT = join(REPO_ROOT, 'extensions/universal/provider-aggregation')
const PI_BIN = join(REPO_ROOT, 'node_modules/.bin/pi')
const scenario = process.argv[2] ?? 'recover'

// ── 路由 fixture（routes 域条目；成员 provider/model 一一对应 harness ROUTE_MODEL_IDS） ──

const routeMember = (id, providerId, modelId, extra = {}) => ({ id, providerId, modelId, type: 'none', ...extra })
/** 全 false 时间窗表（7×48）——R4「全部在时间窗外」。 */
const WINDOW_ALL_FALSE = Array.from({ length: 7 }, () => Array.from({ length: 48 }, () => false))

/** R1/R2/R3 共用路由：两个 quota 型成员（prov-a 首选、prov-b 次选），阈值 50。 */
const TWO_QUOTA_MEMBERS_ROUTE = {
  id: 'r1', name: 'Route One', modelId: 'r1', enabled: true, mode: 'advanced',
  members: [
    routeMember('m1', 'prov-a', 'ma-1', { type: 'quota', quota: { thresholdPercent: 50 } }),
    routeMember('m2', 'prov-b', 'mb-1', { type: 'quota', quota: { thresholdPercent: 50 } }),
  ],
  specials: [],
}

const scenarios = {
  recover: {
    args: '/quota-wait e2e-quota-provider +8s',
    responses: [{ body: windowBody(90, 600_000) }, { body: windowBody(10, 500_000) }],
    expectReason: 'recovered',
    expectSessionMessage: true,
  },
  deadline: {
    args: '/quota-wait e2e-quota-provider +8s',
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    expectSessionMessage: true,
  },
  files: {
    args: '/quota-wait e2e-quota-provider +5s',
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    schemaCheck: true,
  },
  'deadline-default': {
    // 不带截止时刻：缺省守到首查重置点 + 缓冲（resetMs 3000 + buffer 300 → 约 3.3s 到点）
    args: '/quota-wait e2e-quota-provider',
    responses: [{ body: windowBody(95, 3_000) }],
    expectReason: 'deadline',
    expectSessionMessage: true,
  },
  // ── B-route：R1-R5（守望对象解析） ─────────────────────────────────────
  opendesign: {
    // W3：quota 配置指向手写 fetcher（opendesign）的 provider 可起守望——回执
    // 「守望已启动」且不含误导文案；守望到点结束（W7-W10 链路回归的 opendesign 面）
    args: `/quota-wait ${OPENDESIGN_PROVIDER_ID} +8s`,
    responses: [{ body: opendesignBody(95, 600_000) }],
    fixture: (port) => setupOpendesignWatchDataDir(port),
    expectReason: 'deadline',
    expectReceipt: '守望已启动',
    forbiddenReceipt: '无额度查询配置',
    expectSessionMessage: true,
  },
  'route-all-blocked': {
    // R1：成员全部低于阈值（prov-a 剩余 10 / prov-b 剩余 5，均 < 阈值 50）→ 第二级
    args: '/quota-wait +3s',
    setModel: { provider: 'aggregation', modelId: 'r1' },
    fixture: (port) => setupRouteWatchDataDir(port, {
      routes: [TWO_QUOTA_MEMBERS_ROUTE],
      quotaPct: { 'prov-a': 90, 'prov-b': 95 },
    }),
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    expectTarget: { kind: 'route-primary', providerId: 'prov-a' },
  },
  'route-partial': {
    // R2：prov-a 被额度挡下（剩余 10 < 50）、prov-b 可用（剩余 60 ≥ 50）→ 第一级
    args: '/quota-wait +3s',
    setModel: { provider: 'aggregation', modelId: 'r1' },
    fixture: (port) => setupRouteWatchDataDir(port, {
      routes: [TWO_QUOTA_MEMBERS_ROUTE],
      quotaPct: { 'prov-a': 90, 'prov-b': 40 },
    }),
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    expectTarget: { kind: 'route-live', providerId: 'prov-b' },
  },
  'route-explicit': {
    // R3：显式 provider 参数覆盖缺省解析（当前模型仍是聚合路由）
    args: '/quota-wait prov-c +3s',
    setModel: { provider: 'aggregation', modelId: 'r1' },
    fixture: (port) => setupRouteWatchDataDir(port, {
      routes: [TWO_QUOTA_MEMBERS_ROUTE],
      quotaPct: { 'prov-a': 90, 'prov-b': 95 },
    }),
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    expectTarget: { kind: 'explicit', providerId: 'prov-c' },
  },
  'physical-default': {
    // R5：当前模型是物理 provider 模型 → 不带参数守望该 provider
    args: '/quota-wait +3s',
    setModel: { provider: 'prov-a', modelId: 'ma-1' },
    fixture: (port) => setupRouteWatchDataDir(port, { routes: [] }),
    responses: [{ body: windowBody(90, 600_000) }],
    expectReason: 'deadline',
    expectTarget: { kind: 'current-model', providerId: 'prov-a' },
  },
  // ── B-lifecycle：L10（CLI 首查失败 → CHILD_EXIT failed → 失败消息进会话） ──
  'cli-failure': {
    args: '/quota-wait e2e-quota-provider +8s',
    responses: [{ status: 401, body: { error: 'bad key' } }],
    expectReason: 'first-query-failed',
    expectSessionNeedle: '等待失败',
  },
}

// B-lifecycle 自定义流程（L1/L2/L3：单名额与 stop 解除面，断言序与 runArmScenario 不同）
const LIFECYCLE_RUNNERS = {
  duplicate: runDuplicate,
  'stop-then-arm': runStopThenArm,
  stop: runStop,
}

const config = scenarios[scenario]
if (config === undefined && scenario !== 'unresolved' && LIFECYCLE_RUNNERS[scenario] === undefined) {
  console.error(`unknown scenario: ${scenario}（recover / deadline / files / deadline-default / opendesign / route-all-blocked / route-partial / route-explicit / unresolved / physical-default / duplicate / stop-then-arm / stop / cli-failure）`)
  process.exit(1)
}

await ensureStagedCli()

if (scenario === 'unresolved') {
  await runUnresolved()
} else if (LIFECYCLE_RUNNERS[scenario] !== undefined) {
  await LIFECYCLE_RUNNERS[scenario]()
} else {
  await runArmScenario(scenario, config)
}

// ── R1-R3 / R5：起守望链路（set_model → prompt → watch.json 断言 → 结果落定） ──

/** arm 场景的 pi rpc 会话装配（child + stderr 缓冲 + rpc 客户端 + notify 捕获）。 */
function spawnArmRpcSession(sessionDir, dataDir) {
  const child = spawn(PI_BIN, [
    '-ne', '--mode', 'rpc',
    '--session-dir', sessionDir,
    '--approve',
    '--extension', EXT,
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...watchEnv(dataDir) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderrBuf = ''
  child.stderr.on('data', (d) => { stderrBuf += String(d) })
  const pending = new Map()
  const notifies = []
  let seq = 0
  let outBuf = ''
  child.stdout.on('data', (d) => {
    outBuf += String(d)
    let idx
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx); outBuf = outBuf.slice(idx + 1)
      const t = line.trim(); if (!t) continue
      let msg
      try { msg = JSON.parse(t) } catch { continue }
      if (msg.type === 'response' && msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg); pending.delete(msg.id)
      }
      if (msg.type === 'extension_ui_request' && msg.method === 'notify') {
        notifies.push({ message: String(msg.message ?? ''), notifyType: msg.notifyType })
      }
    }
  })
  function rpc(type, params = {}, timeoutMs = 30000) {
    const id = `c${++seq}`
    return new Promise((resolveP, rejectP) => {
      const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`timeout: ${type}`)) }, timeoutMs)
      pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg) })
      child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n')
    })
  }
  return { child, rpc, notifies, stderr: () => stderrBuf }
}

/** 起守望后的文件证据等待：watch dir → watch.json(running) → result.json → 终态。 */
async function waitForWatchOutcome(dataDir) {
  // watch.json 出现 = CLI 已起（session 树 quota-watch 域）
  const extSessionsRoot = join(dataDir, 'ext-sessions')
  await waitFor(() => existsSync(extSessionsRoot) && readdirSync(extSessionsRoot).length > 0, 15000, 'watch dir created')
  const sessionId = readdirSync(extSessionsRoot)[0]
  const watchDir = join(extSessionsRoot, sessionId, 'quota-watch')
  await waitFor(() => existsSync(join(watchDir, 'watch.json')), 10000, 'watch.json created')
  const state = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
  if (state.status !== 'running') throw new Error(`watch state after arm: ${state.status}`)

  // 结果落定
  await waitFor(() => existsSync(join(watchDir, 'result.json')), 60000, 'result.json written')
  await waitFor(() => {
    const s = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
    return s.status !== 'running'
  }, 20000, 'watch state terminal')
  const finalState = JSON.parse(readFileSync(join(watchDir, 'watch.json'), 'utf8'))
  const result = JSON.parse(readFileSync(join(watchDir, 'result.json'), 'utf8'))
  return { watchDir, finalState, result }
}

/** 会话文件证据收集：唤醒消息条目 + 自定义断言针（各自按 cfg 字段决定是否等待）。 */
async function collectSessionEvidence(cfg, sessionDir, finalState) {
  // 会话文件里的唤醒消息条目（expectSessionMessage === true 才等待；路由场景只断言
  // target/provider，投递链路由 T2 覆盖）
  let sessionHasMessage = false
  if (cfg.expectSessionMessage === true) {
    let sessionText = ''
    await waitFor(() => {
      const files = readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'))
      sessionText = files.map((f) => readFileSync(join(sessionDir, f), 'utf8')).join('\n')
      sessionHasMessage = sessionText.includes('quota-watch:finished')
      return sessionHasMessage || finalState.status === 'failed'
    }, 20000, 'session wake message')
    sessionHasMessage = sessionText.includes('quota-watch:finished')
  }

  // 自定义会话断言针（B-lifecycle cli-failure 用；既有场景不设置本字段，断言面不变）
  let sessionNeedleHit = false
  if (cfg.expectSessionNeedle !== undefined) {
    let needleText = ''
    await waitFor(() => {
      const files = readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'))
      needleText = files.map((f) => readFileSync(join(sessionDir, f), 'utf8')).join('\n')
      return needleText.includes(cfg.expectSessionNeedle)
    }, 20000, `session needle: ${cfg.expectSessionNeedle}`)
    sessionNeedleHit = needleText.includes(cfg.expectSessionNeedle)
  }
  return { sessionHasMessage, sessionNeedleHit }
}

/** reason 断言（expectReason 不符 = FAIL 退出，附 stderr 头 2000 字符定位）。 */
function assertScenarioReason(cfg, stderrBuf, result, cleanup) {
  if (result.reason === cfg.expectReason) return
  console.error(`[e2e] FAIL reason ${result.reason} != ${cfg.expectReason}\nstderr=${stderrBuf.slice(0, 2000)}`)
  cleanup(1)
}

/** 回执断言（expect / forbidden 双针：命中期望串且不命中禁止串才算过）。 */
function assertScenarioReceipt(cfg, notifies, cleanup) {
  if (cfg.expectReceipt === undefined && cfg.forbiddenReceipt === undefined) return
  // spawnArmRpcSession 的 notifies 是 {message, notifyType} 对象；统一取 message 串
  const messages = notifies.map((m) => (typeof m === 'string' ? m : String(m?.message ?? '')))
  const hit = cfg.expectReceipt !== undefined && messages.find((m) => m.includes(cfg.expectReceipt))
  const misled = cfg.forbiddenReceipt !== undefined && messages.some((m) => m.includes(cfg.forbiddenReceipt))
  const receiptOk = hit !== undefined && !misled
  if (!receiptOk) {
    console.error(`[e2e] FAIL receipt: expect=${cfg.expectReceipt} forbiddenHit=${misled}\nnotifies=${JSON.stringify(notifies)}`)
    cleanup(1)
  }
  console.log(`receipt-ok=${receiptOk ? 1 : 0}`)
}

/** 会话文件断言（expectSessionMessage / expectSessionNeedle 按 cfg 设置逐项核验）。 */
function assertSessionEvidence(cfg, evidence, cleanup) {
  const { sessionHasMessage, sessionNeedleHit } = evidence
  if (cfg.expectSessionMessage === true && !sessionHasMessage) {
    console.error('[e2e] FAIL: wake message (quota-watch:finished) not found in session file')
    cleanup(1)
  }
  if (cfg.expectSessionNeedle !== undefined && !sessionNeedleHit) {
    console.error(`[e2e] FAIL: session needle (${cfg.expectSessionNeedle}) not found in session file`)
    cleanup(1)
  }
}

/** 路由 target 断言（expectTarget 设置时核验 kind + providerId）。 */
function assertScenarioTarget(cfg, finalState, cleanup) {
  if (cfg.expectTarget === undefined) return
  const targetOk = finalState.target.kind === cfg.expectTarget.kind
    && finalState.providerId === cfg.expectTarget.providerId
  if (!targetOk) {
    console.error(`[e2e] FAIL target: expected ${JSON.stringify(cfg.expectTarget)}, got ${JSON.stringify({ kind: finalState.target.kind, providerId: finalState.providerId, routeId: finalState.target.routeId, memberRef: finalState.target.memberRef })}`)
    cleanup(1)
  }
  console.log(`[e2e] ok target: ${finalState.target.kind} → ${finalState.providerId}`)
}

/** 场景断言（reason / 回执 / 会话消息 / needle / target 任一不符 = FAIL 退出）。 */
function assertScenarioExpectations(name, cfg, stderrBuf, watchDir, finalState, result, evidence, notifies, cleanup) {
  assertScenarioReason(cfg, stderrBuf, result, cleanup)
  assertScenarioReceipt(cfg, notifies, cleanup)
  assertSessionEvidence(cfg, evidence, cleanup)
  assertScenarioTarget(cfg, finalState, cleanup)
}

/** files 场景 schema 核验（三件套字段齐 + 日志非空 + 无 .tmp 残留 + explicit 目标）。 */
function assertSchema(cfg, watchDir, finalState, result, cleanup) {
  if (cfg.schemaCheck !== true) return
  const stateFields = ['version', 'sessionId', 'status', 'providerId', 'target', 'pid', 'startedAtMs', 'untilMs', 'delivered', 'updatedAtMs']
  const resultFields = ['version', 'sessionId', 'providerId', 'pid', 'startedAtMs', 'finishedAtMs', 'exitCode', 'reason', 'untilMs', 'expectedResetAt', 'firstQuery', 'lastQuery', 'polledRounds']
  const missingState = stateFields.filter((f) => finalState[f] === undefined)
  const missingResult = resultFields.filter((f) => result[f] === undefined)
  const logExists = existsSync(join(watchDir, 'watch.log')) && readFileSync(join(watchDir, 'watch.log'), 'utf8').length > 0
  const residue = readdirSync(watchDir).filter((f) => f.endsWith('.tmp'))
  const targetKindOk = finalState.target.kind === 'explicit'
  const ok = missingState.length === 0 && missingResult.length === 0 && logExists && residue.length === 0 && targetKindOk
    && finalState.version === 1 && result.version === 1
  if (!ok) {
    console.error(`[e2e] FAIL schema: missingState=${missingState} missingResult=${missingResult} logExists=${logExists} residue=${residue} target=${JSON.stringify(finalState.target)}`)
    cleanup(1)
  }
  console.log('schema-ok=1')
}

/** 场景结果摘要行（PASS 前的人读输出）。 */
function printScenarioSummary(name, cfg, watchDir, finalState, result, evidence) {
  const { sessionHasMessage, sessionNeedleHit } = evidence
  let output = `scenario=${name} reason=${result.reason} status=${finalState.status} delivered=${finalState.delivered} `
  output += `ext-sessions=${watchDir.includes('ext-sessions')} `
  output += sessionHasMessage ? 'quota-watch:finished=1 ' : 'quota-watch:finished=0 '
  output += `target=${finalState.target.kind} provider=${finalState.providerId} `
  if (result.expectedResetAt !== null) output += `expected-reset=${result.expectedResetAt} `
  output += `polled-rounds=${result.polledRounds}`
  if (cfg.expectSessionNeedle !== undefined) output += ` session-needle=${cfg.expectSessionNeedle}-${sessionNeedleHit ? 'hit' : 'miss'}`
  console.log(output)
}

async function runArmScenario(name, cfg) {
  const mock = await startMockQuotaServer(cfg.responses)
  const { dataDir } = cfg.fixture !== undefined ? cfg.fixture(mock.port) : setupWatchDataDir(mock.port)
  const sessionDir = mkdtempSync(join(tmpdir(), 'quota-watch-arm-sessions-'))

  const { child, rpc, notifies, stderr } = spawnArmRpcSession(sessionDir, dataDir)

  function cleanup(code) {
    try { child.kill('SIGKILL') } catch {}
    mock.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(sessionDir, { recursive: true, force: true })
    process.exit(code)
  }

  try {
    // pi rpc 无启动横幅（stdout 只在 RPC 应答时出帧）——直接发命令，按回执定序

    // 切当前模型（聚合路由 / 物理模型；快照冻结于 spawn 时刻，注册已完成可查）
    if (cfg.setModel !== undefined) {
      const res = await rpc('set_model', { provider: cfg.setModel.provider, modelId: cfg.setModel.modelId })
      if (res.success === false) throw new Error(`set_model failed: ${res.error}`)
    }

    // 起守望（prompt 回执 = 扩展命令 handler 已返回——scheduler 探针同款定序）
    const res = await rpc('prompt', { message: cfg.args }, 30000)
    if (res.success === false) throw new Error(`quota-wait command failed: ${res.error}`)

    const { watchDir, finalState, result } = await waitForWatchOutcome(dataDir)
    const evidence = await collectSessionEvidence(cfg, sessionDir, finalState)

    printScenarioSummary(name, cfg, watchDir, finalState, result, evidence)
    const stderrBuf = stderr()
    assertScenarioExpectations(name, cfg, stderrBuf, watchDir, finalState, result, evidence, notifies, cleanup)
    assertSchema(cfg, watchDir, finalState, result, cleanup)

    console.log(`[e2e] run-arm ${name}: PASS`)
    cleanup(0)
  } catch (err) {
    console.error(`[e2e] FAIL: ${err.message}\nstderr=${stderr().slice(0, 2000)}`)
    cleanup(1)
  }
}

// ── R4：四种解析不出情形 → 回执报错零进程启动 ─────────────────────────────

async function runUnresolved() {
  // 各子情形独立 fixture 与 pi 进程（互不影响）；断言 = notify 回执文本 + 无 watch.json
  const routes = [
    {
      // 情形 1：路由已停用（enabled=false——注册保持、求值闭包显式停用失败，D9 同源）
      id: 'r-off', name: 'Route Off', modelId: 'r-off', enabled: false, mode: 'advanced',
      members: [routeMember('m1', 'prov-a', 'ma-1')], specials: [],
    },
    {
      // 情形 2：端点全部在时间窗外（window 型成员全 false 表——两级都判窗外）
      id: 'r-window', name: 'Route Window', modelId: 'r-window', enabled: true, mode: 'advanced',
      members: [routeMember('m1', 'prov-a', 'ma-1', { type: 'window', window: WINDOW_ALL_FALSE })], specials: [],
    },
  ]
  const cases = [
    {
      label: 'route-disabled',
      routes: [routes[0]],
      setModel: { provider: 'aggregation', modelId: 'r-off' },
      args: '/quota-wait +3s',
      expectReceipt: '已删除或已停用',
    },
    {
      label: 'all-out-of-window',
      routes: [routes[1]],
      setModel: { provider: 'aggregation', modelId: 'r-window' },
      args: '/quota-wait +3s',
      expectReceipt: '没有可守望端点',
    },
    {
      label: 'no-model',
      routes: [],
      writeAuth: false, // 无凭据 → configuredProviders 空 → 初始模型 undefined
      setModel: null,
      args: '/quota-wait +3s',
      expectReceipt: '没有选模型',
    },
    {
      label: 'bad-until',
      routes: [],
      setModel: null,
      args: '/quota-wait prov-a not-a-time',
      expectReceipt: '截止时刻无法识别',
    },
    // watch-registry 枝新增三个子情形（W4：真没配置的 provider 仍被拒绝、零进程启动）
    // ——三者走 noFetcher 回执（恢复动作 + 可守望清单，无用法行），expectUsage 豁免
    {
      // provider 没有 quota 配置（providers.json 条目无 quota 域）
      label: 'no-quota-config',
      routes: [],
      setModel: null,
      args: '/quota-wait prov-a +3s',
      quotaFor: () => null,
      expectReceipt: '无额度查询配置',
      expectUsage: false,
    },
    {
      // quota 配置已停用（enabled=false）
      label: 'quota-disabled',
      routes: [],
      setModel: null,
      args: '/quota-wait prov-a +3s',
      quotaFor: () => ({ enabled: false, fetcher: WATCH_FETCHER_ID }),
      expectReceipt: '无额度查询配置',
      expectUsage: false,
    },
    {
      // quota 指向注册表里没有的 fetcher 名（手动 fetcher 不在册 → 显式失败不落兜底）
      label: 'ghost-fetcher',
      routes: [],
      setModel: null,
      args: '/quota-wait prov-a +3s',
      quotaFor: () => ({ enabled: true, fetcher: 'ghost-fetcher-not-registered', credentialSource: 'exclusive', apiKeySet: true }),
      expectReceipt: '无额度查询配置',
      expectUsage: false,
    },
  ]

  let failed = 0
  for (const c of cases) {
    const ok = await runUnresolvedCase(c)
    console.log(ok ? `[e2e] ok unresolved ${c.label}: receipt-error + zero-spawn` : `[e2e] FAIL unresolved ${c.label}`)
    if (!ok) failed++
  }
  if (failed > 0) {
    console.error(`[e2e] FAIL unresolved: ${failed}/${cases.length} cases failed`)
    process.exit(1)
  }
  console.log('zero-spawn=1')
  console.log('[e2e] run-arm unresolved: PASS')
  process.exit(0)
}

/** 单个子情形：起 pi → （set_model）→ prompt → 断言 error 回执 + 全树无 watch.json。 */
async function runUnresolvedCase(c) {
  const responses = [{ body: windowBody(90, 600_000) }]
  const mock = await startMockQuotaServer(responses)
  const { dataDir } = setupRouteWatchDataDir(mock.port, { routes: c.routes, writeAuth: c.writeAuth, quotaFor: c.quotaFor })
  const sessionDir = mkdtempSync(join(tmpdir(), 'quota-watch-unresolved-sessions-'))
  const child = spawn(PI_BIN, [
    '-ne', '--mode', 'rpc',
    '--session-dir', sessionDir,
    '--approve',
    '--extension', EXT,
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...watchEnv(dataDir) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderrBuf = ''
  child.stderr.on('data', (d) => { stderrBuf += String(d) })
  const pending = new Map()
  const notifies = []
  let seq = 0
  let outBuf = ''
  child.stdout.on('data', (d) => {
    outBuf += String(d)
    let idx
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx); outBuf = outBuf.slice(idx + 1)
      const t = line.trim(); if (!t) continue
      let msg
      try { msg = JSON.parse(t) } catch { continue }
      if (msg.type === 'response' && msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg); pending.delete(msg.id)
      }
      if (msg.type === 'extension_ui_request' && msg.method === 'notify') {
        notifies.push(String(msg.message ?? ''))
      }
    }
  })
  const rpc = (type, params = {}, timeoutMs = 30000) => new Promise((resolveP, rejectP) => {
    const id = `c${++seq}`
    const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`timeout: ${type}`)) }, timeoutMs)
    pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg) })
    child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n')
  })

  const result = { ok: false, detail: '' }
  try {
    if (c.setModel !== null) {
      const res = await rpc('set_model', { provider: c.setModel.provider, modelId: c.setModel.modelId })
      if (res.success === false) throw new Error(`set_model failed: ${res.error}`)
    }
    await rpc('prompt', { message: c.args }, 30000)
    // 回执断言：error notify 含期望文案（json/print 才抛错；rpc 走 notify 通道）；
    // 目标解析类回执必带用法行，noFetcher 类回执（expectUsage=false）带恢复动作
    const hit = notifies.find((m) => m.includes(c.expectReceipt))
    if (hit === undefined) {
      result.detail = `receipt not found; notifies=${JSON.stringify(notifies)}\nstderr=${stderrBuf.slice(0, 800)}`
    } else if (c.expectUsage !== false && !hit.includes('用法：/quota-wait')) {
      result.detail = `receipt missing usage line: ${hit}`
    } else if (c.expectUsage === false && !hit.includes('恢复动作：')) {
      result.detail = `receipt missing recovery line: ${hit}`
    } else {
      // zero-spawn 断言：ext-sessions 树不存在或无任何 watch.json（含 CLI 目录未建）
      const extSessionsRoot = join(dataDir, 'ext-sessions')
      let watchJsonCreated = false
      if (existsSync(extSessionsRoot)) {
        for (const sid of readdirSync(extSessionsRoot)) {
          if (existsSync(join(extSessionsRoot, sid, 'quota-watch', 'watch.json'))) watchJsonCreated = true
        }
      }
      if (watchJsonCreated) {
        result.detail = 'watch.json-created=1（解析失败路径不应建状态文件）'
      } else {
        result.ok = true
      }
    }
  } catch (err) {
    result.detail = `${err.message}\nstderr=${stderrBuf.slice(0, 800)}`
  }
  try { child.kill('SIGKILL') } catch {}
  await mock.close()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(sessionDir, { recursive: true, force: true })
  if (!result.ok) console.error(`[e2e] FAIL unresolved ${c.label}: ${result.detail}`)
  return result.ok
}

// ── B-lifecycle：L1 单名额 / L2 stop 后解除 / L3 stop 不投递（自定义断言序） ────

/** 守望 CLI 子进程计数（pgrep 按产物文件名匹配；全树只应有本探针的守望子进程）。 */
function watchChildCount() {
  const res = spawnSync('pgrep', ['-f', 'quota-watch-cli'], { encoding: 'utf8' })
  return res.status === 1 ? 0 : res.stdout.split('\n').filter((l) => l.trim() !== '').length
}

/** L 族会话前奏（mock + 隔离目录 + pi rpc；结构与 runUnresolvedCase 同款）。 */
async function startLifecycleSession(name, responses) {
  const mock = await startMockQuotaServer(responses)
  const { dataDir } = setupWatchDataDir(mock.port)
  const sessionDir = mkdtempSync(join(tmpdir(), `quota-watch-${name}-sessions-`))
  const child = spawn(PI_BIN, [
    '-ne', '--mode', 'rpc',
    '--session-dir', sessionDir,
    '--approve',
    '--extension', EXT,
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...watchEnv(dataDir) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderrBuf = ''
  child.stderr.on('data', (d) => { stderrBuf += String(d) })
  const pending = new Map()
  const notifies = []
  let seq = 0
  let outBuf = ''
  child.stdout.on('data', (d) => {
    outBuf += String(d)
    let idx
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx); outBuf = outBuf.slice(idx + 1)
      const t = line.trim(); if (!t) continue
      let msg
      try { msg = JSON.parse(t) } catch { continue }
      if (msg.type === 'response' && msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg); pending.delete(msg.id)
      }
      if (msg.type === 'extension_ui_request' && msg.method === 'notify') {
        notifies.push(String(msg.message ?? ''))
      }
    }
  })
  const rpc = (type, params = {}, timeoutMs = 30000) => new Promise((resolveP, rejectP) => {
    const id = `c${++seq}`
    const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`timeout: ${type}`)) }, timeoutMs)
    pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg) })
    child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n')
  })
  const extSessionsRoot = join(dataDir, 'ext-sessions')
  const watchDir = () => join(extSessionsRoot, readdirSync(extSessionsRoot)[0], 'quota-watch')
  const statePath = () => join(watchDir(), 'watch.json')
  const sessionText = () => readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(sessionDir, f), 'utf8')).join('\n')
  return { mock, dataDir, sessionDir, child, rpc, notifies, stderr: () => stderrBuf, watchDir, statePath, sessionText }
}

function lifecycleTeardown(sess, code) {
  try { sess.child.kill('SIGKILL') } catch {}
  sess.mock.close().catch(() => {})
  rmSync(sess.dataDir, { recursive: true, force: true })
  rmSync(sess.sessionDir, { recursive: true, force: true })
  process.exit(code)
}

async function lifecycleFail(sess, msg) {
  console.error(`[e2e] FAIL: ${msg}\nstderr=${sess.stderr().slice(0, 2000)}`)
  lifecycleTeardown(sess, 1)
}

/** 单守望起手（prompt → watch.json running）。 */
async function armAndWait(sess, args) {
  const res = await sess.rpc('prompt', { message: `/quota-wait ${args}` })
  if (res.success === false) await lifecycleFail(sess, `arm failed: ${res.error}`)
  await waitFor(() => {
    try { return existsSync(sess.statePath()) } catch { return false }
  }, 15000, 'watch.json created')
}

/** L1：运行中再执行命令 → 回执「已在运行」，全树只有一个守望子进程。 */
async function runDuplicate() {
  const sess = await startLifecycleSession('duplicate', [{ body: windowBody(90, 600_000) }])
  try {
    await armAndWait(sess, 'e2e-quota-provider +8s')
    const countAfterFirst = watchChildCount()

    const res = await sess.rpc('prompt', { message: '/quota-wait e2e-quota-provider +8s' })
    if (res.success === false) await lifecycleFail(sess, `duplicate arm failed: ${res.error}`)
    const receipt = sess.notifies.find((m) => m.includes('守望已在运行'))
    if (receipt === undefined) await lifecycleFail(sess, `already-running receipt not found; notifies=${JSON.stringify(sess.notifies)}`)
    const countAfterDup = watchChildCount()

    console.log(`scenario=duplicate already-running=1 child-count=${countAfterDup} first-count=${countAfterFirst}`)
    if (countAfterFirst !== 1 || countAfterDup !== 1) await lifecycleFail(sess, `expected exactly 1 watch child, got first=${countAfterFirst} after-duplicate=${countAfterDup}`)
    console.log('[e2e] run-arm duplicate: PASS')
    lifecycleTeardown(sess, 0)
  } catch (err) {
    await lifecycleFail(sess, err.message)
  }
}

/** L2：stop 取消后再执行命令 → 新守望启动成功（解除后生效）。 */
async function runStopThenArm() {
  const sess = await startLifecycleSession('stop-then-arm', [{ body: windowBody(90, 600_000) }])
  try {
    await armAndWait(sess, 'e2e-quota-provider +8s')
    const firstStartedAtMs = JSON.parse(readFileSync(sess.statePath(), 'utf8')).startedAtMs

    const stopRes = await sess.rpc('prompt', { message: '/quota-wait stop' })
    if (stopRes.success === false) await lifecycleFail(sess, `stop failed: ${stopRes.error}`)
    const stopReceipt = sess.notifies.find((m) => m.includes('守望已取消'))
    if (stopReceipt === undefined) await lifecycleFail(sess, `stop receipt not found; notifies=${JSON.stringify(sess.notifies)}`)
    await waitFor(() => JSON.parse(readFileSync(sess.statePath(), 'utf8')).status === 'stopped', 10000, 'watch state stopped')
    await waitFor(() => watchChildCount() === 0, 15000, 'first watch child exited')

    const armRes = await sess.rpc('prompt', { message: '/quota-wait e2e-quota-provider +8s' })
    if (armRes.success === false) await lifecycleFail(sess, `re-arm failed: ${armRes.error}`)
    await waitFor(() => {
      const s = JSON.parse(readFileSync(sess.statePath(), 'utf8'))
      return s.status === 'running' && s.startedAtMs > firstStartedAtMs
    }, 15000, 'new watch running (fresh startedAtMs)')
    await waitFor(() => JSON.parse(readFileSync(sess.statePath(), 'utf8')).status === 'finished', 30000, 'second watch finished')
    const result = JSON.parse(readFileSync(join(sess.watchDir(), 'result.json'), 'utf8'))

    console.log(`scenario=stop-then-arm re-armed=1 reason=${result.reason}`)
    if (result.reason !== 'deadline') await lifecycleFail(sess, `second watch reason ${result.reason} != deadline`)
    console.log('[e2e] run-arm stop-then-arm: PASS')
    lifecycleTeardown(sess, 0)
  } catch (err) {
    await lifecycleFail(sess, err.message)
  }
}

/** L3：stop 后子进程结束，会话不收到唤醒消息（stopped 态不投递）。
 * 注意：本场景断言「会话文件不含唤醒消息」，输出行避免打印该 customType 字面量。 */
async function runStop() {
  const sess = await startLifecycleSession('stop', [{ body: windowBody(90, 600_000) }])
  try {
    await armAndWait(sess, 'e2e-quota-provider +8s')

    const stopRes = await sess.rpc('prompt', { message: '/quota-wait stop' })
    if (stopRes.success === false) await lifecycleFail(sess, `stop failed: ${stopRes.error}`)
    const stopReceipt = sess.notifies.find((m) => m.includes('守望已取消'))
    if (stopReceipt === undefined) await lifecycleFail(sess, `stop receipt not found; notifies=${JSON.stringify(sess.notifies)}`)
    await waitFor(() => JSON.parse(readFileSync(sess.statePath(), 'utf8')).status === 'stopped', 10000, 'watch state stopped')
    await waitFor(() => watchChildCount() === 0, 15000, 'watch child exited after stop')

    const wakeCount = sess.sessionText().split('quota-watch:finished').length - 1
    console.log(`scenario=stop stopped=1 wake-message-count=${wakeCount}`)
    if (wakeCount !== 0) await lifecycleFail(sess, `stopped watch must not deliver wake message, found ${wakeCount}`)
    console.log('[e2e] run-arm stop: PASS')
    lifecycleTeardown(sess, 0)
  } catch (err) {
    await lifecycleFail(sess, err.message)
  }
}
