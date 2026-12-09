#!/usr/bin/env node
/**
 * run-reconcile.mjs —— 守望生命周期真机探针（B-lifecycle；真实 pi 进程族 + 真实扩展 +
 * 本地 mock 额度服务，零外网零 token）。对账接线（session_start 全量 RECONCILE +
 * agent_settled/input 补送边沿）与 stop 的 pid 身份面。场景：
 *   pid-reuse            L4：watch.json 的 pid 指向启动时刻不符的存活进程（模拟 pid 复用）
 *                        → stop 不发信号、按已结束收尾、该进程仍存活（bystander-alive）
 *   host-exit            L5：守望运行中 SIGKILL 宿主 pi → 子进程不被带走（stdin EOF 转
 *                        无宿主收尾），守到窗口时刻以 deadline 结束留结果
 *   host-exit-opendesign W5：同 host-exit，守望对象是 opendesign provider（手写实现）
 *   redeliver            L6：结果就绪但宿主在投递前退出 → 重启后同会话 session_start
 *                        对账补送唤醒消息（--session-id 固定会话身份，重启同会话）
 *   redeliver-idempotent L7：已投递结果再经历一次重启对账 → 唤醒消息总数仍为 1
 *   dead-no-result       L8：watch.json running、进程已不在且无结果文件 → 对账进 failed
 *                        并投递失败消息，随后可重新启动守望
 *   port-fallback        L9：投递端口缺席 → 不直发（C-ext-19）只 warn 留痕（观察位 =
 *                        扩展文件日志），delivered 保持 false、零唤醒条目；装载投递端口
 *                        重启同会话 → 对账补送 delivered=true（8d647c089 契约：直发兜底已删）
 * 断言面：进程退出码 / 文件系统状态（watch.json / result.json / watch.log）/ 会话文件
 * 里的消息条目与 appendEntry 日志 / rpc 通道 notify 回执帧。杀宿主进程只对探针自起的
 * pi 进程操作（SIGKILL 前记录 pid），不触碰探针树外任何进程。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ensureStagedCli,
  opendesignBody,
  REPO_ROOT,
  setupOpendesignWatchDataDir,
  setupWatchDataDir,
  startMockQuotaServer,
  waitFor,
  watchEnv,
  windowBody,
} from './lib/harness.mjs'

const EXT = join(REPO_ROOT, 'extensions/universal/provider-aggregation')
/** 投递端口装配扩展（生产形态：base-tool-enhance session_start 绑定端口，infrastructure
 * 档必载；装载它重启 = 端口在位，缺席场景不装载。8d647c089 后直发兜底已删，唤醒 /
 * 失败消息唯一出口 = 投递端口，补送断言必须经真端口）。 */
const PORT_HOST_EXT = join(REPO_ROOT, 'extensions/universal/base-tool-enhance')
const PI_BIN = join(REPO_ROOT, 'node_modules/.bin/pi')
const scenario = process.argv[2] ?? 'redeliver'

// ── 共享基建（自包含：pi rpc 会话柄 / pid 探测 / 会话文件检索 / 断言） ──────────

/** pid 判活（kill 0；EPERM 视为活）。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

/** 起 pi rpc 会话（固定 --session-id 使重启落到同一 sessionId；帧解析面与 run-arm 同款）。
 * withDeliveryPort：额外装载投递端口装配扩展（排前加载，session_start 先绑端口再轮到
 * 守望对账——生产重启形态，L6/L7/L8 补送与 L9 后半用；缺省不装载 = 端口缺席窗口）。
 * extLog：注入 TAIJI_AGENT_EXT_LOG=1 打开扩展文件日志（logger fileLog 通道），供 L9
 * 前半断言端口缺席 warn——pi 语义下会话文件只在首条 user/assistant 消息落盘时创建
 * （SessionManager._persist，[PS-14]），缺席窗口按新契约零消息落盘，会话文件断言
 * 结构性不可达。 */
function startPiRpc({ sessionDir, dataDir, sessionId, withDeliveryPort = false, extLog = false }) {
  const args = ['-ne', '--mode', 'rpc', '--session-dir', sessionDir, '--approve']
  if (withDeliveryPort) args.push('--extension', PORT_HOST_EXT)
  args.push('--extension', EXT)
  if (sessionId !== undefined) args.push('--session-id', sessionId)
  const child = spawn(PI_BIN, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...watchEnv(dataDir, extLog ? { TAIJI_AGENT_EXT_LOG: '1' } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const state = { stderrBuf: '', notifies: [] }
  child.stderr.on('data', (d) => { state.stderrBuf += String(d) })
  const pending = new Map()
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
        state.notifies.push(String(msg.message ?? ''))
      }
    }
  })
  const rpc = (type, params = {}, timeoutMs = 30000) => new Promise((resolveP, rejectP) => {
    const id = `c${++seq}`
    const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`timeout: ${type}`)) }, timeoutMs)
    pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg) })
    child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n')
  })
  return { child, rpc, state }
}

/** 会话目录全部 jsonl 拼文（消息条目与 appendEntry 日志断言面）。 */
function sessionFilesText(sessionDir) {
  if (!existsSync(sessionDir)) return ''
  return readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(sessionDir, f), 'utf8')).join('\n')
}

/** 扩展文件日志全文（logger fileLog 落 <agentDir>/logs/<ext>-YYYY-MM-DD.log，跨日期文件
 * 聚合；EXT_LOG 未开或缺席 = 空串）。 */
function extLogsText(dataDir) {
  const logDir = join(dataDir, 'agent', 'logs')
  if (!existsSync(logDir)) return ''
  return readdirSync(logDir).filter((f) => f.endsWith('.log')).map((f) => readFileSync(join(logDir, f), 'utf8')).join('\n')
}

/** 会话文件里某子串的出现次数（唤醒消息条目计数用）。 */
function countInSessionFiles(sessionDir, needle) {
  const text = sessionFilesText(sessionDir)
  let count = 0
  let idx = text.indexOf(needle)
  while (idx >= 0) { count += 1; idx = text.indexOf(needle, idx + needle.length) }
  return count
}

/** watch 目录（session 树 quota-watch 域；sessionId 由 --session-id 固定）。 */
function watchDirOf(dataDir, sessionId) {
  return join(dataDir, 'ext-sessions', sessionId, 'quota-watch')
}

/** 会话文件里真正的唤醒消息条目数（custom_message 形态精确锚）。8d647c089 后唤醒经
 * 投递端口：端口把 outbox / ack 日志行（type:'custom'，payload 内嵌同串 customType）
 * 也落进会话文件，裸子串计数会误计日志行——精确锚只数 type=custom_message 的消息条目。 */
function countWakeMessages(sessionDir) {
  return countInSessionFiles(sessionDir, '"type":"custom_message","customType":"quota-watch:finished"')
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** 断言（失败抛错，由顶层入口统一收口）。 */
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

/** 起守望命令（prompt + 回执定序）。 */
async function armWatch(pi, args) {
  const res = await pi.rpc('prompt', { message: `/quota-wait ${args}` })
  assert(res.success !== false, `arm failed: ${res.error}\nstderr=${pi.state.stderrBuf.slice(0, 800)}`)
}

/** 公共前奏：mock + 隔离数据目录 + 临时会话目录（fixture 定制守望对象数据面）。 */
async function beginSession(scenarioName, responses, fixture = null) {
  const mock = await startMockQuotaServer(responses)
  const { dataDir } = fixture !== null ? fixture(mock.port) : setupWatchDataDir(mock.port)
  const sessionDir = mkdtempSync(join(tmpdir(), `quota-watch-${scenarioName}-sessions-`))
  return { mock, dataDir, sessionDir }
}

/** 收尾（best-effort 全清：先杀记录在案进程，再关 mock，再删目录）。 */
function teardown({ mocks = [], processes = [], dirs = [] }) {
  for (const p of processes) { try { p.kill('SIGKILL') } catch {} }
  for (const m of mocks) { try { m.close() } catch {} }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
}

/** 孤儿结果制造（L6/L7/L9 前半）：arm → 杀宿主 → 子进程守到 deadline 留结果。 */
async function orphanResult({ dataDir, sessionDir, sessionId }) {
  const watchDir = watchDirOf(dataDir, sessionId)
  const pi = startPiRpc({ sessionDir, dataDir, sessionId })
  try {
    await armWatch(pi, 'e2e-quota-provider +6s')
    await waitFor(() => existsSync(join(watchDir, 'watch.json')), 15000, 'watch.json created')
    pi.child.kill('SIGKILL')
    await waitFor(() => !pidAlive(pi.child.pid), 10000, 'host pi killed')
    await waitFor(() => existsSync(join(watchDir, 'result.json')), 30000, 'result.json written (hostless child)')
    await waitFor(() => {
      const s = readJson(join(watchDir, 'watch.json'))
      return s.status === 'running' && !pidAlive(s.pid)
    }, 15000, 'orphan state: running + process gone')
  } catch (err) {
    pi.child.kill('SIGKILL')
    throw err
  }
}

// ── L4：pid 复用（stop 不发信号、按已结束收尾、bystander 存活） ───────────────

async function runPidReuse() {
  // 真实存活旁证进程（探针自起自清；watch.json 的 pid 指向它、启动时刻登记为错值）
  const bystander = spawn('sleep', ['120'], { stdio: 'ignore', detached: true })
  bystander.unref()
  let realChildPid = -1
  const { mock, dataDir, sessionDir } = await beginSession('pid-reuse', [{ body: windowBody(90, 600_000) }])
  const sessionId = 'e2e-lifecycle-pid-reuse'
  const watchDir = watchDirOf(dataDir, sessionId)
  const pi = startPiRpc({ sessionDir, dataDir, sessionId })

  try {
    // 先起真守望（状态文件 running、子进程身份可核验），再把 pid 改指旁证进程——
    // 模拟「记录的 pid 已被系统复用」（启动时刻登记为错值 → 身份必不符）
    await armWatch(pi, 'e2e-quota-provider +10s')
    await waitFor(() => existsSync(join(watchDir, 'watch.json')), 15000, 'watch.json created')
    const realState = readJson(join(watchDir, 'watch.json'))
    realChildPid = realState.pid
    assert(pidAlive(realChildPid), 'setup: real watch child not alive')
    writeFileSync(join(watchDir, 'watch.json'), JSON.stringify({
      ...realState,
      pid: bystander.pid,
      pidStartTimeSec: 1, // 错值：旁证进程真实 lstart ≠ 1 → 身份必不符
      updatedAtMs: Date.now(),
    }, null, 2))

    // stop：身份不符 → 不发信号、按已结束收尾
    await pi.rpc('prompt', { message: '/quota-wait stop' })
    const receipt = pi.state.notifies.find((m) => m.includes('守望已取消'))
    assert(receipt !== undefined, `stop receipt not found; notifies=${JSON.stringify(pi.state.notifies)}\nstderr=${pi.state.stderrBuf.slice(0, 800)}`)
    assert(receipt.includes('身份不符'), `stop receipt lacks identity-mismatch wording: ${receipt}`)
    await waitFor(() => readJson(join(watchDir, 'watch.json')).status === 'stopped', 10000, 'watch state stopped')

    // 旁证进程未被误杀（探针记录的 PID 上做 kill 0 探测）
    const bystanderStillAlive = pidAlive(bystander.pid)

    console.log(`scenario=pid-reuse identity-mismatch=1 bystander-alive=${bystanderStillAlive ? 1 : 0} status=stopped`)
    assert(bystanderStillAlive, 'bystander-alive: pid-reuse stop killed the bystander process')
    console.log('[e2e] run-reconcile pid-reuse: PASS')
  } finally {
    // 真子进程未被 stop 波及（身份不符不信号化）——直杀，避免孤儿噪声
    if (realChildPid > 0) { try { process.kill(realChildPid, 'SIGKILL') } catch {} }
    teardown({ mocks: [mock], processes: [pi.child, bystander], dirs: [dataDir, sessionDir] })
  }
}

// ── L5：宿主退出（子进程不被带走，守到 deadline 留结果） ──────────────────────

/** host-exit 场景装配：声明式缺省 / opendesign（手写实现守望对象，W5）。 */
const HOST_EXIT_VARIANTS = {
  'host-exit': {
    responses: [{ body: windowBody(95, 600_000) }],
    sessionId: 'e2e-lifecycle-host-exit',
    armArgs: 'e2e-quota-provider +8s',
    fixture: null,
  },
  'host-exit-opendesign': {
    responses: [{ body: opendesignBody(95, 600_000) }],
    sessionId: 'e2e-lifecycle-host-exit-opendesign',
    armArgs: 'e2e-opendesign-provider +8s',
    fixture: (port) => setupOpendesignWatchDataDir(port),
  },
}

async function runHostExit(variantName = 'host-exit') {
  const variant = HOST_EXIT_VARIANTS[variantName]
  const { mock, dataDir, sessionDir } = await beginSession(variantName, variant.responses, variant.fixture)
  const sessionId = variant.sessionId
  const watchDir = watchDirOf(dataDir, sessionId)
  const pi = startPiRpc({ sessionDir, dataDir, sessionId })

  try {
    await armWatch(pi, variant.armArgs)
    await waitFor(() => existsSync(join(watchDir, 'watch.json')), 15000, 'watch.json created')
    const cliPid = readJson(join(watchDir, 'watch.json')).pid
    assert(pidAlive(cliPid), 'setup: watch child not alive')

    // 杀宿主 pi（只动探针自起进程）：子进程收 stdin EOF 转无宿主收尾，不被带走
    pi.child.kill('SIGKILL')
    await waitFor(() => !pidAlive(pi.child.pid), 10000, 'host pi killed')

    // 宿主死后子进程仍存活（无宿主收尾），watch.log 有 hostless-finish 标记
    const childOutlives = pidAlive(cliPid)
    await waitFor(() => {
      const logPath = join(watchDir, 'watch.log')
      return existsSync(logPath) && readFileSync(logPath, 'utf8').includes('hostless-finish')
    }, 15000, 'hostless-finish marker in watch.log')

    // 守到窗口时刻 deadline 结束留结果；宿主已死 → 状态文件停在 running（无 exit 边沿）
    await waitFor(() => existsSync(join(watchDir, 'result.json')), 30000, 'result.json written')
    await waitFor(() => !pidAlive(cliPid), 15000, 'watch child exited after deadline')
    const result = readJson(join(watchDir, 'result.json'))
    const stateStillRunning = readJson(join(watchDir, 'watch.json')).status === 'running'

    console.log(`scenario=${variantName} reason=${result.reason} child-outlives-host=${childOutlives ? 1 : 0} state-left-running=${stateStillRunning ? 1 : 0}`)
    assert(result.reason === 'deadline', `expected reason=deadline, got ${result.reason}`)
    assert(childOutlives, 'child-outlives-host: watch child died with the host')
    assert(stateStillRunning, 'state-left-running: watch.json should stay running (no host to drive CHILD_EXIT)')
    console.log(`[e2e] run-reconcile ${variantName}: PASS`)
  } finally {
    teardown({ mocks: [mock], processes: [pi.child], dirs: [dataDir, sessionDir] })
  }
}

// ── L6：装载投递端口重启同会话对账补送；L9 = 缺席窗口断言 + 端口装载补送 ──────

async function runRedeliver({ assertWarnFallback = false } = {}) {
  const name = assertWarnFallback ? 'port-fallback' : 'redeliver'
  const { mock, dataDir, sessionDir } = await beginSession(name, [{ body: windowBody(95, 600_000) }])
  const sessionId = `e2e-lifecycle-${name}`
  const watchDir = watchDirOf(dataDir, sessionId)
  let pi2 = null

  try {
    await orphanResult({ dataDir, sessionDir, sessionId })

    if (assertWarnFallback) {
      // L9 前半（端口缺席 = 装配异常窗口，不装载端口装配扩展重启）：session_start
      // 对账走终态收口 → deliverWatchFinished 端口缺席不直发（C-ext-19），只 warn
      // 'left undelivered' + delivered 保持 false，唤醒消息零落盘——留 session_start /
      // agent_settled / input 三边沿对账补送。warn 观察位 = 扩展文件日志（EXT_LOG 开
      // 闸；pi 会话文件只在首条 user/assistant 消息落盘时创建 [PS-14]，缺席窗口按
      // 契约零消息，appendEntry 只留内存，会话文件断言结构性不可达）
      pi2 = startPiRpc({ sessionDir, dataDir, sessionId, extLog: true })
      await waitFor(() => extLogsText(dataDir).includes('left undelivered'), 20000, 'port-absent warn (left undelivered) in extension log')
      await waitFor(() => {
        const s = readJson(join(watchDir, 'watch.json'))
        return s.status === 'finished' && s.delivered === false
      }, 30000, 'port-absent state (finished + delivered stays false)')
      const noDirectSend = countWakeMessages(sessionDir) === 0
      console.log(`scenario=${name} phase=port-absent warn=left-undelivered delivered=false no-direct-send=${noDirectSend ? 1 : 0}`)
      assert(noDirectSend, 'no-direct-send: wake message must not land while port absent (C-ext-19)')
      pi2.child.kill('SIGKILL')
      pi2 = null
    }

    // 重启同会话（--session-id 复用）装载投递端口：session_start 对账补送唤醒消息
    // （L9 = 缺席窗口后的端口恢复补送面，同 redeliver 链路）
    pi2 = startPiRpc({ sessionDir, dataDir, sessionId, withDeliveryPort: true })
    await waitFor(() => {
      const s = readJson(join(watchDir, 'watch.json'))
      return s.status === 'finished' && s.delivered === true
    }, 30000, 'reconcile delivered (finished + delivered=true)')
    await waitFor(() => countWakeMessages(sessionDir) >= 1, 20000, 'wake message in session file')

    console.log(`scenario=${name} quota-watch:finished=1 delivered=true`)
    console.log(`[e2e] run-reconcile ${name}: PASS`)
  } finally {
    teardown({ mocks: [mock], processes: pi2 !== null ? [pi2.child] : [], dirs: [dataDir, sessionDir] })
  }
}

// ── L7：已投递结果再对账一次，消息总数仍为 1 ─────────────────────────────────

async function runRedeliverIdempotent() {
  const { mock, dataDir, sessionDir } = await beginSession('redeliver-idem', [{ body: windowBody(95, 600_000) }])
  const sessionId = 'e2e-lifecycle-redeliver-idem'
  const watchDir = watchDirOf(dataDir, sessionId)
  const pis = []

  try {
    await orphanResult({ dataDir, sessionDir, sessionId })

    // 第一次重启（装载投递端口，生产重启形态）：对账补送（与 L6 同链路）
    const pi2 = startPiRpc({ sessionDir, dataDir, sessionId, withDeliveryPort: true })
    pis.push(pi2.child)
    await waitFor(() => readJson(join(watchDir, 'watch.json')).delivered === true, 30000, 'first reconcile delivered')
    await waitFor(() => countWakeMessages(sessionDir) === 1, 20000, 'first wake message counted')

    // 第二次重启（同装载）：session_start 对账入口先判终态即返回 → 消息总数仍为 1
    const pi3 = startPiRpc({ sessionDir, dataDir, sessionId, withDeliveryPort: true })
    pis.push(pi3.child)
    // 会话就绪 + 终态已定的确定性信号：stop 对终态记录回执「没有在运行的守望」
    await pi3.rpc('prompt', { message: '/quota-wait stop' })
    const receipt = pi3.state.notifies.find((m) => m.includes('没有在运行的守望'))
    assert(receipt !== undefined, `terminal skip not observed; notifies=${JSON.stringify(pi3.state.notifies)}\nstderr=${pi3.state.stderrBuf.slice(0, 800)}`)
    const deliveredCount = countWakeMessages(sessionDir)

    console.log(`scenario=redeliver-idempotent delivered-count=${deliveredCount}`)
    assert(deliveredCount === 1, `idempotent redelivery: expected 1 wake message, got ${deliveredCount}`)
    console.log('[e2e] run-reconcile redeliver-idempotent: PASS')
  } finally {
    teardown({ mocks: [mock], processes: pis, dirs: [dataDir, sessionDir] })
  }
}

// ── L8：running + 进程不在 + 无结果文件 → failed + 失败消息 + 可重新启动 ──────

async function runDeadNoResult() {
  const { mock, dataDir, sessionDir } = await beginSession('dead-no-result', [{ body: windowBody(90, 600_000) }])
  const sessionId = 'e2e-lifecycle-dead-no-result'
  const watchDir = watchDirOf(dataDir, sessionId)
  // 装载投递端口（生产形态）：失败消息唯一出口 = 投递端口（8d647c089 直发兜底已删）
  const pi = startPiRpc({ sessionDir, dataDir, sessionId, withDeliveryPort: true })

  try {
    // 记录指向一个已死进程（真起真杀，防 pid 碰巧复用；无结果文件）
    const sleeper = spawn('sleep', ['60'], { stdio: 'ignore', detached: true })
    sleeper.unref()
    const deadPid = sleeper.pid
    sleeper.kill('SIGKILL')
    await waitFor(() => !pidAlive(deadPid), 5000, 'fixture process dead')
    mkdirSync(watchDir, { recursive: true })
    writeFileSync(join(watchDir, 'watch.json'), JSON.stringify({
      version: 1,
      sessionId,
      status: 'running',
      providerId: 'e2e-quota-provider',
      target: { kind: 'explicit' },
      pid: deadPid,
      startedAtMs: Date.now(),
      untilMs: null,
      delivered: false,
      updatedAtMs: Date.now(),
    }, null, 2))

    // 启动即对账：running + 进程不在 + 无结果 → failed + 失败消息（合成 no-result 语义）
    await waitFor(() => readJson(join(watchDir, 'watch.json')).status === 'failed', 30000, 'reconcile marked failed')
    await waitFor(() => sessionFilesText(sessionDir).includes('等待失败'), 20000, 'failure message in session file')

    // 随后可重新启动守望（终态 + ARM）
    await armWatch(pi, 'e2e-quota-provider +8s')
    await waitFor(() => readJson(join(watchDir, 'watch.json')).status === 'running', 15000, 're-armed running')
    await waitFor(() => existsSync(join(watchDir, 'result.json')), 30000, 'second watch finished')

    console.log('scenario=dead-no-result status=failed re-armed=1')
    console.log('[e2e] run-reconcile dead-no-result: PASS')
  } finally {
    teardown({ mocks: [mock], processes: [pi.child], dirs: [dataDir, sessionDir] })
  }
}

// ── 场景派发（顶层统一收口：断言失败 = exit 1，finally 负责清理） ─────────────

const SCENARIO_RUNNERS = {
  'pid-reuse': runPidReuse,
  'host-exit': () => runHostExit('host-exit'),
  'host-exit-opendesign': () => runHostExit('host-exit-opendesign'),
  'redeliver': () => runRedeliver({}),
  'redeliver-idempotent': runRedeliverIdempotent,
  'dead-no-result': runDeadNoResult,
  'port-fallback': () => runRedeliver({ assertWarnFallback: true }),
}

const runner = SCENARIO_RUNNERS[scenario]
if (runner === undefined) {
  console.error(`unknown scenario: ${scenario}（pid-reuse / host-exit / host-exit-opendesign / redeliver / redeliver-idempotent / dead-no-result / port-fallback）`)
  process.exit(1)
}
await ensureStagedCli()
try {
  await runner()
} catch (err) {
  console.error(`[e2e] FAIL ${scenario}: ${err.message}`)
  process.exit(1)
}
