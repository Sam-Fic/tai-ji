#!/usr/bin/env node
/**
 * run-cli.mjs —— 守望 CLI 直跑探针（C1-C6 + 枝内边界；真进程层：staged 产物 + 本地
 * mock 额度服务，零 pi 进程）。入参帧经 stdin 管道写入（读后保持打开），帧形态 =
 * fetcherId + dataDir（watch-registry 枝；CLI 按帧 dataDir 读 overlay 过域 guard 构建
 * 注册表后按 fetcherId 取实现），场景：
 *   recover            首查高已用、第二次低已用 → pct-drop 恢复退出（C1）
 *   no-window          应答无 5h 窗口字段 → exit 5（C2）
 *   first-query-failed 首查 401 → exit 3 + unauthorized + 恢复指引（C3）
 *   poll-failed        首查成功后连续失败 → exit 4（C4）
 *   host-gone          关闭 stdin（宿主退出模拟）→ 无宿主收尾守到窗口重置+缓冲 deadline（C5）
 *   terminated         SIGTERM → reason=terminated 以 0 退出（C6）
 * 枝内边界（B-cli 随枝交付，不另立 case）：
 *   bad-frame          帧非法 JSON → exit 2 且不写结果文件
 *   no-reset-no-until  有 pct 无 resetSec 且未给 until → exit 5（无界等待禁区）
 *   host-gone-until    无宿主 + 显式长 until → 守到 min(重置+缓冲, until) 的前者
 *   terminated-early   首查在途收 SIGTERM → 等 in-flight 落定后 terminated 收尾，不多发查询
 *   terminated-give-up 放弃阈值轮的失败查询在途收 SIGTERM → terminated 收尾，不改判 poll-failed（M1 回归）
 * watch-registry 枝新增（W2 / W6）：
 *   opendesign         fetcherId=opendesign 走手写实现（mock 先九成后一成）→ 恢复退出
 *   unknown-fetcher    fetcherId 不在注册表 → exit 2 且不写结果文件
 * 断言面：进程退出码、result.json 字段、watch.log 标记行。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  OPENDESIGN_FETCHER_ID,
  ensureStagedCli,
  opendesignBody,
  OVERLAY_ABSENT_FINGERPRINT,
  overlayFingerprintOfSection,
  setupCliDataDir,
  startMockQuotaServer,
  waitFor,
  WATCH_FETCHER_ID,
  windowBody,
} from './lib/harness.mjs'

const scenario = process.argv[2] ?? 'recover'
const cli = await ensureStagedCli()

/** 场景 → { responses, frame 覆盖, run } */
const scenarios = {
  recover: {
    responses: [{ body: windowBody(90, 600_000) }, { body: windowBody(10, 500_000) }],
    frame: { pollIntervalMs: 250, resetBufferMs: 300 },
    expect: { exit: 0, reason: 'recovered', signal: 'pct-drop' },
  },
  'no-window': {
    responses: [{ body: { data: {} } }],
    expect: { exit: 5, reason: 'no-window' },
  },
  'first-query-failed': {
    responses: [{ status: 401, body: { error: 'bad key' } }],
    expect: { exit: 3, reason: 'first-query-failed', failureReason: 'unauthorized', hintRequired: true },
  },
  'poll-failed': {
    responses: [{ body: windowBody(80, 600_000) }, { status: 500, body: 'boom' }, { status: 500, body: 'boom' }],
    frame: { maxConsecutiveFailures: 2, pollIntervalMs: 250, resetBufferMs: 300 },
    expect: { exit: 4, reason: 'poll-failed', failureReason: 'network', hintRequired: true },
  },
  'host-gone': {
    // 高已用不恢复 + 临近重置点：关 stdin 后 CLI 不退，守到重置+缓冲 deadline（fixture 短窗口）
    responses: [{ body: windowBody(95, 2_000) }, { body: windowBody(95, 1_000) }],
    frame: { pollIntervalMs: 250, resetBufferMs: 300 },
    hostGone: true,
    expect: { exit: 0, reason: 'deadline', logMarker: 'hostless-finish' },
  },
  terminated: {
    responses: [{ body: windowBody(80, 600_000) }, { body: windowBody(80, 600_000) }],
    // 轮询间隔拉长，SIGTERM 在 sleep 中到达（race 边沿即刻唤醒且不补发查询 → rounds=0）
    frame: { pollIntervalMs: 30_000 },
    signal: 'SIGTERM',
    expect: { exit: 0, reason: 'terminated', polledRounds: 0 },
  },
  // ── 枝内边界（B-cli 随枝交付） ──────────────────────────────────────
  'bad-frame': {
    // 帧非法 JSON → exit 2，不写结果文件（api.md 退出码表）
    responses: [],
    badFrame: true,
    expect: { exit: 2, noResult: true },
  },
  'no-reset-no-until': {
    // 有 pct 无 resetSec 且未给 until：缺省截止推导为 null → exit 5，不允许无界等待
    responses: [{ body: { data: { pct: 42 } } }],
    frame: { pollIntervalMs: 250, resetBufferMs: 300 },
    expect: { exit: 5, reason: 'no-window', firstPct: 42 },
  },
  'host-gone-until': {
    // 无宿主 + 显式长 until：守到 min(重置+缓冲, until) = 重置+缓冲（钳制显式长截止）
    responses: [{ body: windowBody(95, 2_000) }, { body: windowBody(95, 1_000) }],
    frame: { pollIntervalMs: 250, resetBufferMs: 300, untilMs: Date.now() + 20_000 },
    hostGone: true,
    expect: { exit: 0, reason: 'deadline', logMarker: 'hostless-finish' },
  },
  'terminated-early': {
    // 首查在途收 SIGTERM：等 in-flight 落定后 terminated 收尾（不误报 first-query-failed）
    responses: [{ body: windowBody(80, 600_000), delayMs: 1_000 }],
    frame: { pollIntervalMs: 250 },
    signal: 'SIGTERM',
    signalDuringQueryIndex: 1,
    expect: { exit: 0, reason: 'terminated' },
  },
  'terminated-give-up': {
    // 放弃阈值轮的失败查询在途收 SIGTERM：终止语义先于失败语义（card-01-1 同款出口复查），
    // 不得改判 poll-failed / exit 4（M1 回归：连续失败第 2 轮 in-flight 时发信号）
    responses: [
      { body: windowBody(80, 600_000) },
      { status: 500, body: 'boom' },
      { status: 500, body: 'boom', delayMs: 1500 },
    ],
    frame: { maxConsecutiveFailures: 2, pollIntervalMs: 250 },
    signal: 'SIGTERM',
    // 请求序：#1 首查成功、#2 轮询第 1 轮失败、#3 轮询第 2 轮（达到放弃阈值）在途
    signalDuringQueryIndex: 3,
    expect: { exit: 0, reason: 'terminated', polledRounds: 2 },
  },
  // ── watch-registry 枝新增（W2 / W6：按 fetcherId 走注册表） ─────────
  opendesign: {
    // 手写实现（常驻注册表，overlay 无需声明）：opendesign 线形态先九成后一成 →
    // pct-drop 恢复退出（W2）
    responses: [{ body: opendesignBody(90, 600_000) }, { body: opendesignBody(10, 500_000) }],
    fetcherId: OPENDESIGN_FETCHER_ID,
    // opendesign 无覆盖写入：手写实现来自能力层包，dataDir 里 remote-config 文件缺席
    // = 纯基线 ⊕ 手写注册表（顺带覆盖「overlay 缺失回退纯基线」的直跑面）
    noOverlay: true,
    authKind: 'cookie',
    credential: 'e2e-fake-cookie=1; session=e2e',
    frame: { pollIntervalMs: 250, resetBufferMs: 300 },
    expect: { exit: 0, reason: 'recovered', signal: 'pct-drop' },
  },
  'unknown-fetcher': {
    // fetcherId 不在注册表 = 帧不可执行：exit 2 且不写结果文件（W6）。不写 overlay
    // ——覆盖写进注册表会让 id 变为在册，注册表缺席面必须来自纯基线 ⊕ 手写
    responses: [],
    fetcherId: 'no-such-fetcher',
    noOverlay: true,
    expect: { exit: 2, noResult: true },
  },
}

const config = scenarios[scenario]
if (config === undefined) {
  console.error(`unknown scenario: ${scenario}（recover / no-window / first-query-failed / poll-failed / host-gone / terminated / bad-frame / no-reset-no-until / host-gone-until / terminated-early / terminated-give-up / opendesign / unknown-fetcher）`)
  process.exit(1)
}

// CLI 直跑不需要 taiji 数据目录面（状态目录即入参帧 stateDir），但沿 mkdtemp 纪律建独立目录
const stateDir = mkdtempSync(join(tmpdir(), 'quota-watch-cli-e2e-'))
const mock = await startMockQuotaServer(config.responses)
// 注册表数据源（新帧形态）：声明式场景 overlay 写 mock fetcher（fetcherId 入帧）；
// opendesign 场景不写（手写实现常驻注册表，dataDir 无 overlay 文件 = 纯基线 ⊕ 手写）
const cliData = setupCliDataDir(mock.port, {
  ...(config.fetcherId !== undefined ? { fetcherId: config.fetcherId } : {}),
  skipOverlay: config.noOverlay === true,
})

const frame = {
  version: 1,
  sessionId: 'e2e-cli-session',
  providerId: 'e2e-quota-provider',
  fetcherId: config.fetcherId ?? WATCH_FETCHER_ID,
  dataDir: cliData.dataDir,
  credential: config.credential ?? 'e2e-mock-key',
  authKind: config.authKind ?? 'api-key',
  stateDir,
  // rr2-3：CLI 恒比对指纹——写了 overlay 带数据段指纹，未写带缺席哨兵（与 CLI 时刻
  // 读结论一致；算错会失配退出，自显为红）
  overlayFingerprint: cliData.section !== null ? overlayFingerprintOfSection(cliData.section) : OVERLAY_ABSENT_FINGERPRINT,
  ...(config.params !== undefined ? { params: config.params } : {}),
  ...(config.frame ?? {}),
}
if (config.fetcherId === OPENDESIGN_FETCHER_ID) {
  // 手写 opendesign 的资源维度参数：workspaceUrl 指向本地 mock（acceptance 公共约定，
  // 不访问外网不用真实凭据）
  frame.params = { workspaceUrl: `http://127.0.0.1:${mock.port}/opendesign` }
}

const child = spawn(process.execPath, [cli], { stdio: ['pipe', 'pipe', 'pipe'] })
let stdout = ''
let stderr = ''
child.stdout.on('data', (d) => { stdout += String(d) })
child.stderr.on('data', (d) => { stderr += String(d) })
child.stdin.write(config.badFrame === true ? '{"version": 1, broken\n' : `${JSON.stringify(frame)}\n`)

let exitCode = null
let signal = null
const exited = new Promise((r) => child.on('exit', (code, sig) => { exitCode = code; signal = sig; r() }))

if (config.hostGone === true) {
  // 首查落定（有查询记录）后关闭 stdin = 宿主退出；CLI 应转入无宿主收尾而不退出
  await waitFor(() => mock.requests.length >= 1, 15000, 'first query')
  child.stdin.end()
}
if (config.signal !== undefined && config.signalDuringQueryIndex === undefined) {
  await waitFor(() => mock.requests.length >= 1, 15000, 'first query')
  await new Promise((r) => setTimeout(r, 300))
  child.kill(config.signal)
}
if (config.signalDuringQueryIndex !== undefined) {
  // 第 N 个请求已到 mock、应答仍在 delayMs 窗口内挂起 → SIGTERM 命中该查询在途
  await waitFor(() => mock.requests.length >= config.signalDuringQueryIndex, 15000, `query request #${config.signalDuringQueryIndex}`)
  await new Promise((r) => setTimeout(r, 100))
  child.kill(config.signal)
}

const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`CLI timeout (scenario=${scenario}) stdout=${stdout.slice(0, 800)}`)), 30000))
await Promise.race([exited, timeout])

const resultPath = join(stateDir, 'result.json')
const hasResult = existsSync(resultPath)
const result = hasResult ? JSON.parse(readFileSync(resultPath, 'utf8')) : null
const logText = stdout + stderr

let output = `scenario=${scenario} exit=${exitCode} signal=${signal ?? 'none'} `
output += hasResult ? `reason=${result.reason} ` : 'result=absent '
if (result?.signal !== undefined) output += `signal=${result.signal} `
if (result?.failure?.reason !== undefined) output += `failure-reason=${result.failure.reason} `
output += `polled-rounds=${result?.polledRounds ?? 0} `
for (const marker of ['hostless-finish', 'deadline', 'recovered', 'terminated']) {
  if (logText.includes(`quota-watch: ${marker}`)) output += `log-${marker}=1 `
}
console.log(output)

const fail = (msg) => { console.error(`[e2e] FAIL: ${msg}\nstdout=${stdout}\nstderr=${stderr}`); process.exit(1) }
if (exitCode !== config.expect.exit) fail(`exit ${exitCode} != ${config.expect.exit}`)
if (config.expect.noResult === true) {
  if (hasResult) fail(`result.json should be absent for exit-2 path (got reason=${result.reason})`)
} else {
  if (result === null) fail('no result.json written')
  if (result.reason !== config.expect.reason) fail(`reason ${result.reason} != ${config.expect.reason}`)
  if (config.expect.signal !== undefined && result.signal !== config.expect.signal) fail(`signal ${result.signal} != ${config.expect.signal}`)
  if (config.expect.failureReason !== undefined && result.failure?.reason !== config.expect.failureReason) fail('failure reason mismatch')
  if (config.expect.hintRequired === true && (typeof result.failure?.hint !== 'string' || result.failure.hint === '')) fail('failure hint (恢复指引) missing')
  if (config.expect.polledRounds !== undefined && result.polledRounds !== config.expect.polledRounds) fail(`polledRounds ${result.polledRounds} != ${config.expect.polledRounds}`)
  if (config.expect.firstPct !== undefined && result.firstQuery?.pct !== config.expect.firstPct) fail(`firstQuery.pct ${result.firstQuery?.pct} != ${config.expect.firstPct}`)
  if (config.expect.logMarker !== undefined && !logText.includes(`quota-watch: ${config.expect.logMarker}`)) fail(`log marker ${config.expect.logMarker} missing`)
  // result.json schema 快检（T4 同面）：版本 + 身份 + 无 tmp 残留
  if (result.version !== 1) fail('result version != 1')
  if (result.sessionId !== frame.sessionId || result.providerId !== frame.providerId) fail('result identity mismatch')
  const residue = readdirSync(stateDir).filter((f) => f.endsWith('.tmp') || f.endsWith('.tmp.tmp'))
  if (residue.length > 0) fail(`tmp residue: ${residue.join(',')}`)
}
if (!logText.includes('polledRounds') && result?.polledRounds === undefined && config.expect.noResult !== true) fail('no polledRounds evidence')

console.log(`[e2e] run-cli ${scenario}: PASS`)
mock.close()
rmSync(stateDir, { recursive: true, force: true })
cliData.cleanup()
process.exit(0)
