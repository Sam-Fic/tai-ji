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
 *   unresolved           R4：四种解析不出情形 → 回执报错零进程启动（zero-spawn）
 *   physical-default     R5：当前模型是物理 provider 模型 → current-model（prov-a）
 * 断言面：进程退出码、文件系统状态（watch.json / result.json / watch.log）、会话文件
 * 里的消息条目（customType quota-watch:finished）、rpc 通道的 notify 回执帧。
 * 路由场景经 set_model RPC 切当前模型（聚合路由 / 物理模型），fixture 见
 * lib/harness.mjs setupRouteWatchDataDir（routes 域 + models.json + quota-cache.json）。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ensureStagedCli,
  REPO_ROOT,
  setupRouteWatchDataDir,
  setupWatchDataDir,
  startMockQuotaServer,
  watchEnv,
  waitFor,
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
}
const config = scenarios[scenario]
if (config === undefined && scenario !== 'unresolved') {
  console.error(`unknown scenario: ${scenario}（recover / deadline / files / deadline-default / route-all-blocked / route-partial / route-explicit / unresolved / physical-default）`)
  process.exit(1)
}

await ensureStagedCli()

if (scenario === 'unresolved') {
  await runUnresolved()
} else {
  await runArmScenario(scenario, config)
}

// ── R1-R3 / R5：起守望链路（set_model → prompt → watch.json 断言 → 结果落定） ──

async function runArmScenario(name, cfg) {
  const mock = await startMockQuotaServer(cfg.responses)
  const { dataDir } = cfg.fixture !== undefined ? cfg.fixture(mock.port) : setupWatchDataDir(mock.port)
  const sessionDir = mkdtempSync(join(tmpdir(), 'quota-watch-arm-sessions-'))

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

    let output = `scenario=${name} reason=${result.reason} status=${finalState.status} delivered=${finalState.delivered} `
    output += `ext-sessions=${watchDir.includes('ext-sessions')} `
    output += sessionHasMessage ? 'quota-watch:finished=1 ' : 'quota-watch:finished=0 '
    output += `target=${finalState.target.kind} provider=${finalState.providerId} `
    if (result.expectedResetAt !== null) output += `expected-reset=${result.expectedResetAt} `
    output += `polled-rounds=${result.polledRounds}`
    console.log(output)

    if (result.reason !== cfg.expectReason) {
      console.error(`[e2e] FAIL reason ${result.reason} != ${cfg.expectReason}\nstderr=${stderrBuf.slice(0, 2000)}`)
      cleanup(1)
    }
    if (cfg.expectSessionMessage === true && !sessionHasMessage) {
      console.error('[e2e] FAIL: wake message (quota-watch:finished) not found in session file')
      cleanup(1)
    }
    if (cfg.expectTarget !== undefined) {
      const targetOk = finalState.target.kind === cfg.expectTarget.kind
        && finalState.providerId === cfg.expectTarget.providerId
      if (!targetOk) {
        console.error(`[e2e] FAIL target: expected ${JSON.stringify(cfg.expectTarget)}, got ${JSON.stringify({ kind: finalState.target.kind, providerId: finalState.providerId, routeId: finalState.target.routeId, memberRef: finalState.target.memberRef })}`)
        cleanup(1)
      }
      console.log(`[e2e] ok target: ${finalState.target.kind} → ${finalState.providerId}`)
    }

    if (cfg.schemaCheck === true) {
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

    console.log(`[e2e] run-arm ${name}: PASS`)
    cleanup(0)
  } catch (err) {
    console.error(`[e2e] FAIL: ${err.message}\nstderr=${stderrBuf.slice(0, 2000)}`)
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
  const { dataDir } = setupRouteWatchDataDir(mock.port, { routes: c.routes, writeAuth: c.writeAuth })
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
    // 回执断言：error notify 含期望文案（json/print 才抛错；rpc 走 notify 通道）
    const hit = notifies.find((m) => m.includes(c.expectReceipt))
    if (hit === undefined) {
      result.detail = `receipt not found; notifies=${JSON.stringify(notifies)}\nstderr=${stderrBuf.slice(0, 800)}`
    } else if (!hit.includes('用法：/quota-wait')) {
      result.detail = `receipt missing usage line: ${hit}`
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
