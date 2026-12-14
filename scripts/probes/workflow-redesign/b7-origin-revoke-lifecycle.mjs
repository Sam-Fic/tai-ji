#!/usr/bin/env node
/**
 * B7 真机探针（pi-rpc）：Origin Gate 四面隔离 + 主会话撤回拦截 + notify-reconcile
 * 直扫补投 + reload 保活 + startupSweep 崩溃收编。
 *
 * ① origin:"workflow" 成员：默认 subagent_manage list 隐藏（includeWorkflow:true
 *   可见）、subagent_message 硬拒、独立完成通知静默（成员零 bg-notify，run 恰一条
 *   wf-done）。经真实 SubagentService + 真实 core handler（b7-probe-ext 采集）。
 * ② running 态树导航（桌面撤回/编辑信令同路）被 session_before_tree 门取消；
 *   中止（转 terminal）后放行 —— session_tree 静默打断被结构性阻断。
 * ③ 停写 workflow-record 后对账直扫 workflow/runs/*.jsonl 补投漏发通知：
 *   delivery-port 未绑定的实例跑出的终局 run（通知缺失）→ 换完整实例 resume 会话
 *   → 对账边沿补投（恰一条、契约字段齐）；probe_reconcile 直调对账函数验证
 *   直扫 + 幂等（已补投不再重投）。
 * ④ session_shutdown(reload) 保活（run 不中断、最终完成且恰一条通知）；非 reload
 *   关闭（new_session）转 interrupted 不发完成通知。
 * ⑤ 强杀（SIGKILL）残留 running journal → 下次会话 startupSweep 幂等补写
 *   run.interrupted(startup_sweep)（第三次进入不重复）。
 *
 * 运行：node scripts/probes/workflow-redesign/b7-origin-revoke-lifecycle.mjs
 * 通过判据：exit 0 且输出含 B7_PASS。资源 = pi-rpc（真 pi + mock LLM，零 token）。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createRigDirs, startRig, waitReady, rootSessionId, waitIdle,
  cleanup, sessionJsonlText, waitFor, obs, fact, finish,
  WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT, PI_BIN,
} from './b37-lib.mjs'

const LABEL = 'B7'
const here = join(fileURLToPath(import.meta.url), '..')
const PROBE_EXT = join(here, 'b7-probe-ext.ts')

/** 事件流中检索 helper 扩展的 notify 出口（extension_ui_request notify 事件）。 */
function notifyEvents(pi, prefix) {
  return pi.lines.filter((l) => l.type === 'extension_ui_request' && l.method === 'notify' && typeof l.message === 'string' && l.message.startsWith(prefix))
}

/** 等待 helper 扩展出口 payload（条件轮询；返回解析后的 JSON 或原文）。 */
async function waitForNotify(pi, prefix, parse = true, timeoutMs = 30000) {
  const hit = await waitFor(() => {
    const hits = notifyEvents(pi, prefix)
    return hits.length > 0 ? hits[hits.length - 1].message : undefined
  }, timeoutMs)
  if (hit === undefined) return undefined
  return parse ? JSON.parse(hit.slice(prefix.length).trim()) : hit
}

/** pi 事件流静默（无在途回合）+ 通知窗口重置点。 */
function notifyMark(pi) {
  return pi.lines.length
}

function notifySince(pi, mark, prefix) {
  return pi.lines.slice(mark).filter((l) => l.type === 'extension_ui_request' && l.method === 'notify' && typeof l.message === 'string' && l.message.startsWith(prefix))
}

/** 组装探针 pi（扩展集可裁剪：无 BASE_TOOL_ENHANCE = delivery-port 未绑定形态）。 */
async function spawnProbePi(dirs, script, { withDelivery = true } = {}) {
  const mock = await startRig(dirs, script)
  const extensions = [WORKFLOW2_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT, PROBE_EXT]
  if (withDelivery) extensions.splice(1, 0, BASE_TOOL_ENHANCE_EXT)
  const pi = spawnCustom(dirs, extensions)
  return { pi, mock }
}

/** 复刻 _lib.spawnPi 的 spawn 形态（扩展集参数化；env 同款消毒与锚定）。 */
function spawnCustom(dirs, extensions) {
  const { spawn } = await_import_child_process()
  const env = { ...process.env }
  // 消毒（同 _lib sanitizedEnv 语义：剥跨进程身份键）
  for (const key of Object.keys(env)) {
    if (key.startsWith('PI_SUBAGENT_') || key.startsWith('TAIJI_SUBAGENT_') || key === 'TAIJI_AGENT_SUBAGENT' || key === 'PI_SESSION_FILE' || key.startsWith('TAIJI_AGENT_PACKAGED') || key === 'TAIJI_RUNTIME_TOKEN') delete env[key]
  }
  env.PI_CODING_AGENT_DIR = join(dirs.taijiDataDir, 'agent')
  env.PI_CODING_AGENT_SESSION_DIR = dirs.sessionsDir
  env.TAIJI_AGENT_DATA_DIR = dirs.taijiDataDir
  env.TAIJI_AGENT_PI_EXECUTABLE = PI_BIN
  const child = spawn(PI_BIN, [
    '--mode', 'rpc', '--no-extensions', '--approve', '--no-skills', '--no-prompt-templates',
    ...extensions.flatMap((e) => ['--extension', e]),
    '--session-dir', dirs.sessionsDir,
    '--model', 'mockllm/mock-1',
  ], { cwd: dirs.projectDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  const stderrLog = []
  let buf = ''
  let nextId = 1
  const pending = new Map()
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { lines.push({ type: '<non-json>', line }); continue }
      lines.push(msg)
      if (msg.type === 'response' && pending.has(msg.id)) {
        const { resolve: r } = pending.get(msg.id)
        pending.delete(msg.id)
        r(msg)
      }
    }
  })
  child.stderr.on('data', (c) => stderrLog.push(c.toString('utf8')))
  child.stdin.on('error', () => {})
  child.on('error', () => {})
  return {
    child, lines, stderrLog,
    mark: () => lines.length,
    call(type, payload = {}, timeoutMs = 30000) {
      const id = String(nextId++)
      return new Promise((resolveP, rejectP) => {
        const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`rpc timeout: ${type}`)) }, timeoutMs)
        pending.set(id, { resolve: (m) => { clearTimeout(timer); resolveP(m) } })
        child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`)
      })
    },
    async waitSettled(fromIndex, timeoutMs = 60000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (lines.slice(fromIndex).some((l) => l.type === 'agent_settled')) return true
        if (child.exitCode !== null) return false
        await new Promise((r) => setTimeout(r, 25))
      }
      return false
    },
    waitFor(fn, timeoutMs = 60000, intervalMs = 50) {
      const deadline = Date.now() + timeoutMs
      const tick = () => {
        const v = fn()
        if (v !== undefined && v !== false) return Promise.resolve(v)
        if (child.exitCode !== null) return Promise.resolve(undefined)
        if (Date.now() >= deadline) return Promise.resolve(undefined)
        return new Promise((r) => setTimeout(r, intervalMs)).then(tick)
      }
      return tick()
    },
    kill(sig = 'SIGTERM') { try { child.kill(sig) } catch { /* exited */ } },
    stderrText: () => stderrLog.join(''),
  }
}

import { createRequire } from 'node:module'
function await_import_child_process() {
  return createRequire(import.meta.url)('node:child_process')
}

// ── workflow 脚本与 mock 剧本材料 ────────────────────────────────────────────────

const MEMBER_SCRIPT = `/* @pi-meta
name: b7-member
description: single workflow member for the origin gate probe
phases:
  - run
*/
const r = await agent({ prompt: "Say DONE.", name: "member1", model: "mockllm/mock-sub" });
return { member: r.ok };
`

const LOOP_SCRIPT = (iterations) => `/* @pi-meta
name: b7-looper
description: stays running while the probe drives lifecycle events
phases:
  - run
*/
// 成员显式 mock-sub（无该队列键 → 成员快速失败，run 保持 running）；绝不继承
// mock-1——成员请求会吃掉主 agent 队列，探针剧本步序即被冲乱。
for (let i = 0; i < ${iterations}; i++) {
  await agent({ prompt: "iterate " + i, name: "loop-" + i, model: "mockllm/mock-sub" });
}
return { iterations: ${iterations} };
`

// ── ① Origin Gate 四面 ───────────────────────────────────────────────────────────

async function originGate() {
  const dirs = createRigDirs('b7gate')
  let exit = 1
  let pi
  let mock
  try {
    const scriptPath = join(dirs.projectDir, 'b7-member.js')
    writeFileSync(scriptPath, MEMBER_SCRIPT)
    const rig = await startRig(dirs, {
      'mock-1': [
        { toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, args: {} } }], stopReason: 'toolUse' },
        { text: 'started.', stopReason: 'stop' },
        { toolCalls: [{ name: 'probe_workflow_gate', args: {} }], stopReason: 'toolUse' },
        { text: 'gate probed.', stopReason: 'stop' },
      ],
      'mock-sub': [{ text: 'DONE', stopReason: 'stop' }],
    })
    mock = rig
    pi = spawnCustom(dirs, [WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT, PROBE_EXT])
    if (!(await waitReady(pi))) throw new Error(`pi not ready; stderr=${pi.stderrText().slice(0, 500)}`)
    const sid = rootSessionId(pi)
    const runsDir = join(dirs.taijiDataDir, 'ext-sessions', sid, 'workflow', 'runs')
    fact('gate-rootSessionId', sid)

    const mark = pi.mark()
    await waitIdle(pi)
    await pi.call('prompt', { message: 'Start the workflow and probe the gate.' })
    if (!(await pi.waitSettled(mark, 60000))) throw new Error(`turn not settled; stderr=${pi.stderrText().slice(0, 400)}`)

    // 等 run 终局（成员记录落定后再采 gate 事实）
    const settled = await pi.waitFor(() => {
      if (!existsSync(runsDir)) return undefined
      for (const f of readdirSync(runsDir)) {
        if (!f.endsWith('.jsonl') || f.endsWith('.record.jsonl')) continue
        const events = readJsonlSafe(join(runsDir, f))
        if (events?.some((e) => e.type === 'run.settled')) return f
      }
      return undefined
    }, 60000, 100)
    if (!settled) throw new Error(`run never settled; stderr=${pi.stderrText().slice(0, 400)}`)

    // 工具结果里的 gate JSON（tool_execution_end）
    const gateText = await pi.waitFor(() => {
      const hits = pi.lines.filter((l) => l.type === 'tool_execution_end' && l.toolName === 'probe_workflow_gate')
      const last = hits[hits.length - 1]
      return last?.result?.content?.[0]?.text
    }, 15000)
    if (typeof gateText !== 'string') throw new Error('probe_workflow_gate result missing')
    const gate = JSON.parse(gateText)
    fact('gate-facts', JSON.stringify(gate))

    // ①a 默认隐藏 / includeWorkflow 可见
    obs('B7_origin_hidden_by_default', gate.hiddenByDefault === true && gate.defaultCount === 0, `default=${gate.defaultCount} include=${gate.includeCount}`)
    obs('b7_origin_visible_with_flag', Array.isArray(gate.workflowMembers) && gate.workflowMembers.length === 1, JSON.stringify(gate.workflowMembers))
    // ①b subagent_message 硬拒
    obs('B7_message_hard_rejected', gate.message?.rejected === true && String(gate.message?.message).includes('workflow-origin'), String(gate.message?.message).slice(0, 120))

    // ①c 独立完成通知静默：恰一条 wf-done（run 级），成员零 bg-notify
    const wfResultCount = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
    const bgNotifyCount = countCustomTypeEntries(dirs.sessionsDir, 'subagent-bg-notify')
    obs('b7_single_run_done_notice', wfResultCount === 1, wfResultCount)
    obs('B7_member_notify_silenced', bgNotifyCount === 0, bgNotifyCount)
    exit = 0
  } finally {
    try { pi?.kill() } catch { /* exited */ }
    cleanup(dirs, mock?.cleanupMock)
  }
  return exit
}

function readJsonlSafe(path) {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l))
  } catch {
    return undefined
  }
}

function countOccurrences(text, needle) {
  let count = 0
  let pos = 0
  while ((pos = text.indexOf(needle, pos)) >= 0) {
    count += 1
    pos += needle.length
  }
  return count
}

/** session JSONL 逐行解析的 entry 级 customType 计数（嵌套 payload 不误计）。 */
function countCustomTypeEntries(sessionsDir, customType) {
  let count = 0
  if (!existsSync(sessionsDir)) return 0
  for (const f of readdirSync(sessionsDir)) {
    if (!f.endsWith('.jsonl')) continue
    for (const line of readFileSync(join(sessionsDir, f), 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const entry = JSON.parse(trimmed)
        if (entry?.customType === customType) count += 1
      } catch { /* 脏行跳过 */ }
    }
  }
  return count
}

/** runs 目录 runId 列表（新格式）。 */
function listRunIds(runsDir) {
  if (!existsSync(runsDir)) return []
  return readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl')).map((f) => f.replace(/\.jsonl$/, ''))
}

// ── ④a reload 保活 ───────────────────────────────────────────────────────────────

async function reloadKeepAlive() {
  const dirs = createRigDirs('b7reload')
  let pi
  let mock
  try {
    const scriptPath = join(dirs.projectDir, 'b7-looper.js')
    writeFileSync(scriptPath, LOOP_SCRIPT(12))
    const rig = await startRig(dirs, {
      'mock-1': [
        { toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, args: {} } }], stopReason: 'toolUse' },
        { text: 'started.', stopReason: 'stop' },
      ],
    })
    mock = rig
    pi = spawnCustom(dirs, [WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT, PROBE_EXT])
    if (!(await waitReady(pi))) throw new Error(`pi not ready; stderr=${pi.stderrText().slice(0, 500)}`)
    const sid = rootSessionId(pi)
    const runsDir = join(dirs.taijiDataDir, 'ext-sessions', sid, 'workflow', 'runs')
    const { jp } = await startLooperRun(pi, runsDir, 'reload-runId', 'looper never started a step')

    // reload（session_shutdown(reload) + session_start(reload)）：保活不中断
    await reloadRuntimeAndAssertAlive(pi, jp)
    // 保活最终完成：恰一条 run.settled(done) + 恰一条 wf-done 通知
    await assertKeepAliveCompletion(pi, dirs, jp)
  } finally {
    try { pi?.kill() } catch { /* exited */ }
    cleanup(dirs, mock?.cleanupMock)
  }
}

/** 发起 looper workflow 并等首步在途；返回 runId 与 journal 路径。 */
async function startLooperRun(pi, runsDir, factLabel, notStartedError) {
  const mark = pi.mark()
  await waitIdle(pi)
  await pi.call('prompt', { message: 'Start the looper workflow.' })
  if (!(await pi.waitSettled(mark, 60000))) throw new Error('turn not settled')
  const runId = await pi.waitFor(() => listRunIds(runsDir)[0], 30000, 50)
  if (runId === undefined) throw new Error('no journal appeared')
  fact(factLabel, runId)
  const jp = join(runsDir, `${runId}.jsonl`)
  const started = await pi.waitFor(() => readJsonlSafe(jp)?.some((e) => e.type === 'step.started'), 30000, 50)
  if (!started) throw new Error(notStartedError)
  return { runId, jp }
}

/** reload（session_shutdown(reload) + session_start(reload)）：新 runtime 探活 + journal 无 interrupted。 */
async function reloadRuntimeAndAssertAlive(pi, jp) {
  const reloadBeginMark = notifyEvents(pi, 'PROBE_RELOAD').length
  const reloadResp = await pi.call('prompt', { message: '/probe_reload' }, 60000)
  if (reloadResp?.success !== true) throw new Error(`probe_reload prompt failed: ${JSON.stringify(reloadResp).slice(0, 200)}`)
  const reloadBegan = notifyEvents(pi, 'PROBE_RELOAD').length > reloadBeginMark
  // 完成信号 = 新 runtime 上的探活 ping（旧实例 ctx 在 reload 后失效，直接 ack 不可达）
  const pinged = await pingNewRuntime(pi)
  obs('b7_reload_completed_runtime_alive', reloadBegan && pinged, `began=${reloadBegan} ping=${pinged}`)
  // reload 后 journal 不得出现 interrupted（保活）
  const noInterrupt = await pi.waitFor(() => {
    const events = readJsonlSafe(jp) ?? []
    return events.some((e) => e.type === 'run.interrupted') ? false : true
  }, 5000, 100)
  obs('B7_reload_keepalive_no_interrupt', noInterrupt === true, 'run survived the reload boundary')
}

/** 新 runtime 探活：/probe_ping 重试直至收到 PROBE_PING（进程退出即停）。 */
async function pingNewRuntime(pi) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (pi.child.exitCode !== null) break
    await pi.call('prompt', { message: '/probe_ping' }, 60000).catch(() => undefined)
    if (notifyEvents(pi, 'PROBE_PING').length > 0) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

/** 保活最终完成断言：恰一条 run.settled + 零 interrupted + 恰一条 wf-done 通知。 */
async function assertKeepAliveCompletion(pi, dirs, jp) {
  const settledEvents = await pi.waitFor(() => {
    const events = readJsonlSafe(jp) ?? []
    const settled = events.filter((e) => e.type === 'run.settled')
    return settled.length >= 1 ? settled : undefined
  }, 120000, 200)
  const settledList = Array.isArray(settledEvents) ? settledEvents : []
  obs('B7_reload_run_completed', settledList.length === 1 && typeof settledList[0]?.outcome === 'string', `${settledList.length}/${settledList[0]?.outcome}`)
  const interruptedCount = (readJsonlSafe(jp) ?? []).filter((e) => e.type === 'run.interrupted').length
  obs('b7_reload_zero_interrupted_events', interruptedCount === 0, interruptedCount)
  // 等通知边沿（delivery followUp triggerTurn）落 session
  const noticeSeen = await pi.waitFor(() => (countCustomTypeEntries(dirs.sessionsDir, 'workflow-result') >= 1 ? true : undefined), 30000, 100)
  const wfResultCount = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
  obs('B7_reload_single_notice', noticeSeen === true && wfResultCount === 1, wfResultCount)
}

// ── ② 树导航运行态门 + ④b 非 reload 关闭转 interrupted 不发通知 ──────────────────

async function revokeGateAndShutdown() {
  const dirs = createRigDirs('b7gate-nav')
  let pi
  let mock
  try {
    const scriptPath = join(dirs.projectDir, 'b7-looper.js')
    writeFileSync(scriptPath, LOOP_SCRIPT(30))
    const rig = await startRig(dirs, {
      'mock-1': [
        { toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, args: {} } }], stopReason: 'toolUse' },
        { text: 'A started.', stopReason: 'stop' },
        // 步 3-4 = looper B（A 的中止通知 triggerTurn 消费；B 用于 ④b 非 reload 关闭）
        { toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, args: {} } }], stopReason: 'toolUse' },
        { text: 'B started.', stopReason: 'stop' },
      ],
    })
    mock = rig
    pi = spawnCustom(dirs, [WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT, PROBE_EXT])
    if (!(await waitReady(pi))) throw new Error(`pi not ready; stderr=${pi.stderrText().slice(0, 500)}`)
    const sid = rootSessionId(pi)
    const runsDir = join(dirs.taijiDataDir, 'ext-sessions', sid, 'workflow', 'runs')
    const { runId, jp } = await startLooperRun(pi, runsDir, 'nav-runId', 'looper never started')

    // 导航目标：树根（首个 entry）
    const firstEntryId = await navTargetOrThrow(pi)

    // ② running 态导航被门取消（session_tree 静默打断被阻断）
    await assertNavBlockedWhileRunning(pi, jp, firstEntryId)

    // 中止 A（active abort → terminal(cancelled) + 单条通知；通知 triggerTurn 消费
    // 队列余下步 → looper B 自动起跑）
    await abortRunAndAssertNotice(pi, dirs, jp, runId)

    // B（队列余步自动起跑）在途 → ④b 非 reload 关闭（new_session）转 interrupted 不发通知
    await shutdownViaNewSessionAndAssert(pi, dirs, runsDir, runId)

    // ② 放行：A/B 均非 running → 切回原会话导航成功（session_tree 正常触发）
    await assertNavReleasedAfterTerminal(pi, dirs, sid, firstEntryId)
  } finally {
    try { pi?.kill() } catch { /* exited */ }
    cleanup(dirs, mock?.cleanupMock)
  }
}

/** get_tree 取首个 entry id 作导航目标；取不到即抛。 */
async function navTargetOrThrow(pi) {
  const treeResp = await pi.call('get_tree', {})
  const firstEntryId = extractFirstEntryId(treeResp?.data?.tree)
  fact('nav-target', firstEntryId)
  if (typeof firstEntryId !== 'string' || firstEntryId === '') throw new Error(`no nav target from get_tree: ${JSON.stringify(treeResp?.data?.tree).slice(0, 200)}`)
  return firstEntryId
}

/** ② running 态导航被门取消断言 + 被阻断导航不打断 run（journal 无 interrupted）。 */
async function assertNavBlockedWhileRunning(pi, jp, firstEntryId) {
  const noticesBefore = notifyEvents(pi, 'PROBE_NAV').length
  await pi.call('prompt', { message: `/probe_nav ${firstEntryId}` })
  const blocked = await pi.waitFor(() => {
    const hits = notifyEvents(pi, 'PROBE_NAV').slice(noticesBefore)
    return hits.length > 0 ? JSON.parse(hits[hits.length - 1].message.slice('PROBE_NAV '.length)) : undefined
  }, 30000)
  obs('B7_nav_blocked_while_running', blocked?.cancelled === true, JSON.stringify(blocked))
  // 被阻断的导航没有打断 run：journal 仍 running（无 interrupted）
  const stillRunning = await pi.waitFor(() => {
    const events = readJsonlSafe(jp) ?? []
    return events.some((e) => e.type === 'run.interrupted') ? false : true
  }, 3000, 100)
  obs('b7_blocked_nav_did_not_interrupt', stillRunning === true, stillRunning)
}

/** 中止 A：active abort → terminal(cancelled) + 恰一条通知（通知 triggerTurn 消费队列余下步）。 */
async function abortRunAndAssertNotice(pi, dirs, jp, runId) {
  const noticesBeforeAbort = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
  await waitIdle(pi)
  await pi.call('prompt', { message: `/workflows abort ${runId}` })
  const abortSettled = await pi.waitFor(() => {
    const events = readJsonlSafe(jp) ?? []
    return events.find((e) => e.type === 'run.settled')
  }, 30000, 50)
  obs('b7_abort_terminal_cancelled', abortSettled?.outcome === 'cancelled', abortSettled?.outcome)
  const noticesAfterAbort = await pi.waitFor(() => {
    const count = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
    return count > noticesBeforeAbort ? count : undefined
  }, 30000, 100)
  obs('b7_abort_single_notice', noticesAfterAbort === noticesBeforeAbort + 1, `${noticesBeforeAbort}→${noticesAfterAbort}`)
}

/** ④b 非 reload 关闭（new_session）：队列余步 B 起跑后关会话 → interrupted(shutdown) 且零通知。 */
async function shutdownViaNewSessionAndAssert(pi, dirs, runsDir, abortedRunId) {
  const jpB = await pi.waitFor(() => {
    const other = listRunIds(runsDir).find((id) => id !== abortedRunId)
    return other !== undefined && (readJsonlSafe(join(runsDir, `${other}.jsonl`)) ?? []).some((e) => e.type === 'step.started')
      ? join(runsDir, `${other}.jsonl`) : undefined
  }, 60000, 100)
  if (jpB === undefined) {
    throw new Error(`looper B never started; runs=${listRunIds(runsDir).join(',')}`)
  }
  const noticeCountBeforeShutdown = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
  await waitIdle(pi)
  await pi.call('new_session', {})
  const interrupted = await pi.waitFor(() => {
    const events = readJsonlSafe(jpB) ?? []
    return events.find((e) => e.type === 'run.interrupted')
  }, 30000, 50)
  obs('B7_shutdown_interrupted_no_notice', interrupted?.cause === 'shutdown' && countCustomTypeEntries(dirs.sessionsDir, 'workflow-result') === noticeCountBeforeShutdown, `${interrupted?.cause}/notices=${countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')}`)
}

/** ② 放行：A/B 均非 running → 切回原会话导航成功（session_tree 正常触发）。 */
async function assertNavReleasedAfterTerminal(pi, dirs, sid, firstEntryId) {
  const sessionPath = await waitFor(() => {
    if (!existsSync(dirs.sessionsDir)) return undefined
    const hit = readdirSync(dirs.sessionsDir).find((f) => f.endsWith(`_${sid}.jsonl`))
    return hit === undefined ? undefined : join(dirs.sessionsDir, hit)
  }, 10000)
  if (sessionPath === undefined) throw new Error(`session file not found for ${sid}`)
  const swBack = await pi.call('switch_session', { sessionPath })
  if (swBack?.success !== true) throw new Error(`switch_session back failed: ${JSON.stringify(swBack).slice(0, 200)}`)
  await waitIdle(pi)
  const noticesBeforeRelease = notifyEvents(pi, 'PROBE_NAV').length
  await pi.call('prompt', { message: `/probe_nav ${firstEntryId}` })
  const released = await pi.waitFor(() => {
    const hits = notifyEvents(pi, 'PROBE_NAV').slice(noticesBeforeRelease)
    return hits.length > 0 ? JSON.parse(hits[hits.length - 1].message.slice('PROBE_NAV '.length)) : undefined
  }, 30000)
  obs('B7_nav_released_after_terminal', released !== undefined && released.cancelled === false, JSON.stringify(released))
}

/** get_tree 返回形状弹性提取首个 entry id。 */
function extractFirstEntryId(tree) {
  if (!Array.isArray(tree) || tree.length === 0) return undefined
  const first = tree[0]
  if (typeof first?.entry?.id === 'string') return first.entry.id
  if (typeof first?.id === 'string') return first.id
  if (typeof first?.entryId === 'string') return first.entryId
  return undefined
}

// ── ③ 直扫对账补投 + ⑤ startupSweep 幂等 ────────────────────────────────────────

async function reconcileAndSweep() {
  const dirs = createRigDirs('b7sweep')
  let d1
  let mock1
  let d2
  let mock2
  let d3
  let mock3
  try {
    // D1：delivery-port 未绑定（无 base-tool-enhance）→ 终局通知缺失 + SIGKILL 残留 running
    const d1Phase = await setupD1MissedNotice(dirs)
    d1 = d1Phase.d1
    mock1 = d1Phase.mock1

    // D2：完整实例 resume 会话 → startupSweep 收编 run2 + 对账边沿补投 run1
    const d2Phase = await resumeSessionAndAssertSweep(dirs, d1Phase.sessionPath, d1Phase.runsDir, d1Phase.loopRunId)
    d2 = d2Phase.d2
    mock2 = d2Phase.mock2
    await reconcileAndAssertRedelivery(d2, dirs, d1Phase.fastRunId, d1Phase.loopRunId)

    // ⑤ 幂等：第三个实例再进同一会话 → 不重复收编
    const d3Phase = await assertThirdInstanceSweepIdempotent(dirs, d1Phase.sessionPath, d1Phase.runsDir, d1Phase.loopRunId)
    d3 = d3Phase.d3
    mock3 = d3Phase.mock3
  } finally {
    try { d1?.kill() } catch { /* exited */ }
    try { d2?.kill() } catch { /* exited */ }
    try { d3?.kill() } catch { /* exited */ }
    cleanup(dirs, mock1?.cleanupMock)
    try { mock2?.cleanupMock?.() } catch { /* closed */ }
    try { mock3?.cleanupMock?.() } catch { /* closed */ }
  }
}

/** D1 阶段：无 base-tool-enhance 实例起两个 run → 通知缺失见证 + SIGKILL 残留 + session 路径。 */
async function setupD1MissedNotice(dirs) {
  const fastPath = join(dirs.projectDir, 'b7-fast.js')
  writeFileSync(fastPath, MEMBER_SCRIPT)
  const loopPath = join(dirs.projectDir, 'b7-looper.js')
  writeFileSync(loopPath, LOOP_SCRIPT(300))
  const rig1 = await startRig(dirs, {
    // D1 无 base-tool-enhance（delivery-port 未绑定）→ 通知缺失且无 triggerTurn，
    // 队列不自动推进 → 两个 workflow_run 分两次显式 prompt 消费。mock-sub 供
    // fast run 的成员成功完成（reason=completed 断言面）。
    'mock-sub': [{ text: 'DONE', stopReason: 'stop' }],
    'mock-1': [
      { toolCalls: [{ name: 'workflow_run', args: { name: fastPath, args: {} } }], stopReason: 'toolUse' },
      { text: 'fast started.', stopReason: 'stop' },
      { toolCalls: [{ name: 'workflow_run', args: { name: loopPath, args: {} } }], stopReason: 'toolUse' },
      { text: 'looper started.', stopReason: 'stop' },
    ],
  })
  const d1 = spawnCustom(dirs, [WORKFLOW2_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT])
  if (!(await waitReady(d1))) throw new Error(`D1 not ready; stderr=${d1.stderrText().slice(0, 500)}`)
  const sid = rootSessionId(d1)
  const runsDir = join(dirs.taijiDataDir, 'ext-sessions', sid, 'workflow', 'runs')
  const fastRunId = await runTwoWorkflowsViaExplicitPrompts(d1, dirs, runsDir)
  const loopRunId = await sigkillInFlightLooper(d1, runsDir, fastRunId)
  const sessionPath = await sessionFileFor(dirs, sid)
  return { d1, mock1: rig1, runsDir, fastRunId, loopRunId, sessionPath }
}

/** 两次显式 prompt 消费队列（无 triggerTurn）：返回 fast run（已终局）runId。 */
async function runTwoWorkflowsViaExplicitPrompts(d1, dirs, runsDir) {
  const mark = d1.mark()
  await waitIdle(d1)
  await d1.call('prompt', { message: 'Start the fast workflow.' })
  if (!(await d1.waitSettled(mark, 60000))) throw new Error('D1 turn 1 not settled')
  // run1 终局后再起 looper（独立 prompt；run 终局与通知缺失无依赖）
  const fastRunIdWait = d1.waitFor(() => {
    for (const runId of listRunIds(runsDir)) {
      const events = readJsonlSafe(join(runsDir, `${runId}.jsonl`)) ?? []
      if (events.some((e) => e.type === 'run.settled')) return runId
    }
    return undefined
  }, 60000, 100)
  const mark2 = d1.mark()
  await d1.call('prompt', { message: 'Start the looper workflow.' })
  if (!(await d1.waitSettled(mark2, 60000))) throw new Error('D1 turn 2 not settled')

  // run1（fast）终局但通知缺失（port 未绑定）
  const fastRunId = await fastRunIdWait
  if (fastRunId === undefined) throw new Error('fast run never settled')
  fact('sweep-fastRunId', fastRunId)
  const noticeCountAfterFast = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
  obs('B7_miss_witnessed_no_notice', noticeCountAfterFast === 0, noticeCountAfterFast)
  return fastRunId
}

/** looper 在途 → SIGKILL（残留 running journal 断言）；返回 loopRunId。 */
async function sigkillInFlightLooper(d1, runsDir, fastRunId) {
  const loopRunId = await d1.waitFor(() => {
    const ids = listRunIds(runsDir).filter((id) => id !== fastRunId)
    const withStart = ids.find((id) => (readJsonlSafe(join(runsDir, `${id}.jsonl`)) ?? []).some((e) => e.type === 'step.started'))
    return withStart
  }, 60000, 100)
  if (loopRunId === undefined) throw new Error('looper never started')
  fact('sweep-loopRunId', loopRunId)
  d1.kill('SIGKILL')
  await exited(d1)
  const killState = readJsonlSafe(join(runsDir, `${loopRunId}.jsonl`)) ?? []
  obs('b7_sigkill_left_running', !killState.some((e) => e.type === 'run.interrupted') && !killState.some((e) => e.type === 'run.settled'), killState.map((e) => e.type).join(','))
  return loopRunId
}

/** 等子进程退出（已退出即返；否则挂 exit 监听）。 */
function exited(pi) {
  return new Promise((r) => {
    if (pi.child.exitCode !== null || pi.child.signalCode !== null) return r(undefined)
    pi.child.on('exit', () => r(undefined))
  })
}

/** session 文件路径（<ts>_<sid>.jsonl）；找不到抛。 */
async function sessionFileFor(dirs, sid) {
  const sessionPath = await waitFor(() => {
    if (!existsSync(dirs.sessionsDir)) return undefined
    const hit = readdirSync(dirs.sessionsDir).find((f) => f.endsWith(`_${sid}.jsonl`))
    return hit === undefined ? undefined : join(dirs.sessionsDir, hit)
  }, 10000)
  if (sessionPath === undefined) throw new Error(`session file not found for ${sid}`)
  return sessionPath
}

/** D2 阶段：完整实例 resume 会话（startupSweep 断言在内）；返回实例与 rig。 */
async function resumeSessionAndAssertSweep(dirs, sessionPath, runsDir, loopRunId) {
  const rig2 = await startRig(dirs, { 'mock-1': [], 'mock-sub': [] })
  const d2 = spawnCustom(dirs, [WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT, PROBE_EXT])
  if (!(await waitReady(d2))) throw new Error(`D2 not ready; stderr=${d2.stderrText().slice(0, 500)}`)
  const sw = await d2.call('switch_session', { sessionPath })
  if (sw?.success !== true) throw new Error(`switch_session failed: ${JSON.stringify(sw).slice(0, 200)}`)

  // ⑤ startupSweep：run2 幂等补写 run.interrupted(startup_sweep)
  const sweepEvent = await d2.waitFor(() => {
    const events = readJsonlSafe(join(runsDir, `${loopRunId}.jsonl`)) ?? []
    return events.find((e) => e.type === 'run.interrupted' && e.cause === 'startup_sweep')
  }, 30000, 50)
  obs('B7_startup_sweep_interrupted', sweepEvent?.cause === 'startup_sweep', `${sweepEvent?.cause}/${String(sweepEvent?.reason).slice(0, 40)}`)
  const sweepCount = (readJsonlSafe(join(runsDir, `${loopRunId}.jsonl`)) ?? []).filter((e) => e.type === 'run.interrupted').length
  obs('b7_sweep_single_event', sweepCount === 1, sweepCount)
  return { d2, mock2: rig2 }
}

/** ③ 补投：probe_reconcile 直调对账 → 漏投补投 + 契约字段 + 幂等第二次不重投。 */
async function reconcileAndAssertRedelivery(d2, dirs, fastRunId, loopRunId) {
  // ③ 补投：workflow2 形态的对账边沿 = agent_settled（会话无在途回合则不触发）——
  // 直调真实对账函数（probe_reconcile）驱动一次补投，随后断言通知落盘。
  await waitIdle(d2)
  const reconcileMark = notifyMark(d2)
  await d2.call('prompt', { message: '/probe_reconcile' })
  const reconcileResult = await waitForProbeReconcile(d2, reconcileMark)
  fact('probe-reconcile-result', JSON.stringify(reconcileResult))
  obs('B7_probe_reconcile_direct_scan', typeof reconcileResult?.scanned === 'number' && reconcileResult.scanned >= 2, `scanned=${reconcileResult?.scanned}`)
  obs('B7_reconcile_redelivered_missed_notice', Array.isArray(reconcileResult?.redelivered) && reconcileResult.redelivered.includes(fastRunId), JSON.stringify(reconcileResult?.redelivered))
  obs('b7_reconcile_skip_non_terminal', reconcileResult?.skippedNotTerminal?.includes(loopRunId) === true, JSON.stringify(reconcileResult?.skippedNotTerminal))
  const delivered = await d2.waitFor(() => {
    const count = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
    return count >= 1 ? count : undefined
  }, 30000, 100)
  const sessionText = sessionJsonlText(dirs)
  const wfResultCount = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
  obs('b7_notice_single_entry', delivered === 1 && wfResultCount === 1, wfResultCount)
  obs('B7_notice_contract_fields', sessionText.includes(`"notifyId":"wf-done:${fastRunId}"`) && sessionText.includes('"outcome":"done"') && sessionText.includes('"reason":"completed"'), `notifyId=wf-done:${fastRunId}`)

  // 幂等：第二次对账（同一函数直扫）不再重投
  const idemMark = notifyMark(d2)
  await d2.call('prompt', { message: '/probe_reconcile' })
  const idemResult = await waitForProbeReconcile(d2, idemMark)
  fact('probe-reconcile-idempotent', JSON.stringify(idemResult))
  obs('b7_probe_reconcile_idempotent', idemResult?.redelivered?.length === 0 && (idemResult?.skippedDelivered?.includes(fastRunId) === true), JSON.stringify({ redelivered: idemResult?.redelivered, skippedDelivered: idemResult?.skippedDelivered }))
}

/** 等 probe_reconcile 的结构化回执（PROBE_RECONCILE 通知首条）。 */
function waitForProbeReconcile(d2, mark) {
  return d2.waitFor(() => {
    const hits = notifySince(d2, mark, 'PROBE_RECONCILE')
    return hits.length > 0 ? JSON.parse(hits[0].message.slice('PROBE_RECONCILE '.length)) : undefined
  }, 30000)
}

/** ⑤ 幂等：第三个实例再进同一会话 → 不重复收编、通知仍单条。 */
async function assertThirdInstanceSweepIdempotent(dirs, sessionPath, runsDir, loopRunId) {
  const rig3 = await startRig(dirs, { 'mock-1': [], 'mock-sub': [] })
  const d3 = spawnCustom(dirs, [WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT])
  if (!(await waitReady(d3))) throw new Error(`D3 not ready; stderr=${d3.stderrText().slice(0, 500)}`)
  const sw3 = await d3.call('switch_session', { sessionPath })
  if (sw3?.success !== true) throw new Error('D3 switch_session failed')
  await d3.waitFor(() => {
    const events = readJsonlSafe(join(runsDir, `${loopRunId}.jsonl`)) ?? []
    const sweeps = events.filter((e) => e.type === 'run.interrupted' && e.cause === 'startup_sweep')
    return sweeps.length >= 1 ? sweeps.length : undefined
  }, 30000, 50)
  const finalSweeps = (readJsonlSafe(join(runsDir, `${loopRunId}.jsonl`)) ?? []).filter((e) => e.type === 'run.interrupted' && e.cause === 'startup_sweep').length
  obs('B7_sweep_idempotent', finalSweeps === 1, finalSweeps)
  const finalNotices = countCustomTypeEntries(dirs.sessionsDir, 'workflow-result')
  obs('b7_notice_still_single', finalNotices === 1, finalNotices)
  return { d3, mock3: rig3 }
}

// ── 主编排 ───────────────────────────────────────────────────────────────────────

try {
  await originGate()
  await revokeGateAndShutdown()
  await reconcileAndSweep()
  await reloadKeepAlive()
  process.stdout.write('B7_PASS\n')
  process.exit(finish(LABEL))
} catch (err) {
  process.stdout.write(`B7_ABORT ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
}
