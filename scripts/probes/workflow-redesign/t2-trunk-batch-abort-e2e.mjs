/**
 * T2（workflow-redesign trunk）：真实宿主 pi CLI（`pi -ne --mode rpc`）装载 workflow2
 * 独立扩展，验证并发 batch 终局与 workflow_control abort 的真机端到端：
 * - workflow_run 发起单文件 batch 脚本（2 个并发 agent 步骤，mock-sub 队列仅 1 步 →
 *   恰 1 成功 1 失败）→ 终局 partially_succeeded（单文件 .jsonl 事件流 + 主会话
 *   workflow-result 通知契约双断言）
 * - 对运行中 run 发 workflow_control abort（成员经 tps 节流保持长在途）→ 终局
 *   terminal(cancelled) 且在途步骤原子收敛为 cancelled（事件流 reduce 断言，零 running）
 * - 已退役工具 subagent_batch / workflow_script 调用必 isError；/workflows 命令可调用
 *   （RPC 扩展命令 disposition handled + ctx.ui.notify 回执）+ 命令面注册可查（get_commands）
 *
 * 运行：node scripts/probes/workflow-redesign/t2-trunk-batch-abort-e2e.mjs（exit 0 + T2_PASS）
 */
import { writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  createRigDirs, spawnPi, waitReady, mainSessionId, runsDirOf,
  readJournal, cleanup, obs, fact, finish, sleep, waitIdle,
} from './_lib.mjs'
import { startRigWithTps, readJournalById, reduceRun, readWorkflowNotifies } from './t2-lib.mjs'

// 宿主模式 env 隔离（card-07-A9 根因）：探针若在 workflow 子进程里执行（验收与 CI 的
// 常规环境），`PI_WORKFLOW_SCHEMA` 会被 _lib.sanitizedEnv 原样透传给被测 pi；
// structured-output 扩展据此进入 workflow 模式，在未成功调用 structured_output 的
// turn_end 注入 "You MUST call structured_output" steer（最多 MAX_HOOK_RETRIES=2 次）
// ——被测会话因此多出 2 个模型回合，各多消耗一步 mock-1 剧本，
// 回合与剧本错位：scenario B 的 workflow_run 被当成 turn 1 的续轮响应执行，
// runs 目录在 single-file 断言前就出现第二个 journal（断言测的仍是「目录里只有
// 一个 run」，不是「该 run 只有 1 个文件」）。本探针的会话是普通交互会话，
// 不声明 workflow schema，必须剥掉该模式 env 再 spawn（不许改断言/加等待掩盖）。
delete process.env.PI_WORKFLOW_SCHEMA

/** abort 场景成员在途窗口：tps=16 → perCharMs≈15.6ms；3000 字符 ≈ 47s 最短在途。 */
const MOCK_TPS = 16
const SLOW_TEXT_CHARS = 3000

const dirs = createRigDirs('t2')
let cleanupMock
let exitCode = 1

/** 发一个主回合 prompt 并等待 settle，返回回合起始行标；mockCursor 追踪剧本消耗进度（诊断）。 */
async function runTurn(pi, message, mock, expectCursorBefore, expectedCursorAfter, settleTimeoutMs = 45000) {
  // 通知 followUp 回合（delivery-port triggerTurn）在通知投递后延迟启动：waitIdle 的空闲判定
  // 存在窗口竞态（idle 通过后 followUp 才启动 → 本 prompt 被 steer 吞掉）。剧本排步已知各
  // followUp 的消耗进度，先等 cursor 到位（followUp 完成的确定性信号）再对齐空闲边界。
  if (expectCursorBefore !== undefined) {
    await pi.waitFor(() => (mock.pending()['mock-1'] ?? 0) >= expectCursorBefore, 30000)
  }
  const mark = pi.mark()
  await waitIdle(pi)
  await pi.call('prompt', { message })
  const settled = await pi.waitSettled(mark, settleTimeoutMs)
  // prompt 丢弃防护：pi 在「上一回合刚收束」的窗口内可能吞掉新 prompt（实测形态：
  // settled=true 但模型零请求）。cursor 后验未达预期 = 回合未发生 → waitIdle 后确定性重发一次。
  if (expectedCursorAfter !== undefined && (mock.pending()['mock-1'] ?? 0) < expectedCursorAfter) {
    await waitIdle(pi)
    const retryMark = pi.mark()
    await pi.call('prompt', { message })
    await pi.waitSettled(retryMark, settleTimeoutMs)
  }
  fact('cursor', { turn: message.slice(0, 30), mock1: mock.pending()['mock-1'], sub: mock.pending()['mock-sub'], slow: mock.pending()['mock-slow'] })
  if (!settled) throw new Error(`turn not settled: "${message.slice(0, 60)}"`)
  return mark
}

/** 回合内 toolResult 文本拼接（工具回执检索用）。 */
function toolResultText(pi, fromIndex) {
  return pi.lines
    .slice(fromIndex)
    .filter((l) => (l.type === 'message_start' || l.type === 'message_end') && l.message?.role === 'toolResult')
    .map((l) => JSON.stringify(l.message))
    .join('\n')
}

/** 回合内 /workflows 命令的 notify 回执文本（命令面无 agent 回合，回执走 extension_ui_request）。 */
function commandNotifyText(pi, fromIndex) {
  return pi.lines
    .slice(fromIndex)
    .filter((l) => l.type === 'extension_ui_request' && l.method === 'notify' && typeof l.message === 'string')
    .map((l) => l.message)
    .join('\n')
}

/** 条件等待某 run 的 journal 出现指定 type 事件并返回整本 journal。 */
async function waitForRunEvent(pi, runsDir, runId, type, timeoutMs) {
  const journal = await pi.waitFor(() => {
    const j = readJournalById(runsDir, runId)
    if (j === undefined) return undefined
    return j.events.some((e) => e.type === type) ? j : undefined
  }, timeoutMs)
  if (journal === undefined) {
    const j = readJournalById(runsDir, runId)
    const tail = j === undefined ? '<no journal>' : j.events.slice(-20).map((e) => `${e.seq}:${e.type}`).join(', ')
    throw new Error(`event "${type}" never appeared for ${runId}; journal tail: ${tail}`)
  }
  return journal
}

/** 条件等待通知列表中出现指定 runId 的 workflow-result，返回该 entry。 */
async function waitForNotify(pi, dirs, runId, timeoutMs = 60000) {
  const entry = await pi.waitFor(() => readWorkflowNotifies(dirs).find((n) => n.details?.runId === runId), timeoutMs)
  if (entry === undefined) {
    const seen = readWorkflowNotifies(dirs).map((n) => n.details?.runId)
    throw new Error(`workflow-result notify never appeared for ${runId}; seen: [${seen.join(', ')}]`)
  }
  return entry
}

/**
 * runsDir 目录清单（单文件布局断言用）。
 *
 * 断言时机 = batch 终局之后、scenario B 发起之前（回合序由 mock 剧本固定）：此刻目录里
 * 只应有 batch 一个 run。多出第二个 journal 不是断言口径问题，而是「某回合多执行了剧本
 * 外的一步」——先查回合/剧本对齐（如宿主 PI_WORKFLOW_SCHEMA 污染），不要放宽本断言。
 */
function listRunsDir(runsDir) {
  return existsSync(runsDir) ? readdirSync(runsDir) : []
}

try {
  // ── abort 场景脚本（长在途成员；tps 节流制造 running 窗口）────────────────────
  const slowScriptPath = join(dirs.projectDir, 'slow-wf.js')
  writeFileSync(slowScriptPath, `/* @pi-meta
name: slow-wf
description: T2 abort probe workflow — one long-running agent step.
phases:
  - work
parameters:
  type: object
  properties: {}
*/

phase("work");
log("slow workflow started");
const r = await agent({ prompt: "Work slowly on this long task.", name: "slow-1", model: "mockllm/mock-slow" });
return { ok: r.ok };
`)

  // ── batch 场景脚本（2 并发成员；mock-sub 队列仅 1 步 → 恰 1 成功 1 失败）──────────
  const batchScriptPath = join(dirs.projectDir, 'batch-wf.js')
  writeFileSync(batchScriptPath, `/* @pi-meta
name: t2-batch
description: T2 batch probe workflow — two concurrent agent steps; mock-sub queue has one step so exactly one fails.
phases:
  - batch
parameters:
  type: object
  properties: {}
*/

phase("batch");
log("batch workflow started");
const results = await Promise.all([
  agent({ prompt: "Task A: summarize mock design.", name: "t2-batch-task-a", model: "mockllm/mock-sub" }),
  agent({ prompt: "Task B: will fail (script exhausted).", name: "t2-batch-task-b", model: "mockllm/mock-sub" }),
]);
const failed = results.filter((r) => r.ok !== true).map((r) => ({ code: r.error && r.error.code ? r.error.code : "unknown" }));
return { succeeded: results.filter((r) => r.ok === true).length, failed };
`)

  // ── mock 剧本（model-keyed；mock-1 主队列 8 步 = 4 个模型回合 ×2）────────────────
  // 回合边界由 pi 的 followUp（通知 triggerTurn）决定：每个回合恰消耗剧本 2 步。
  const script = {
    'mock-1': [
      // turn 1：workflow_run 发起 batch 脚本（2 并发成员走 mock-sub，队列仅 1 步 → 恰 1 失败）
      { toolCalls: [{ name: 'workflow_run', args: { name: batchScriptPath, slug: 't2-batch' } }], stopReason: 'toolUse' },
      { text: 'Batch dispatched.', stopReason: 'stop' },
      // batch settle 的 wf-done 通知 followUp 回合占位步（delivery-port triggerTurn 语义，必发生）
      { text: 'Noticed the batch completion notice.', stopReason: 'stop' },
      // turn 2：workflow_run 发起 slow-wf
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<SLOWPATH>>', slug: 't2-slow' } }], stopReason: 'toolUse' },
      { text: 'Slow workflow started.', stopReason: 'stop' },
      // slow settle（abort）的 wf-done 通知 followUp 回合占位步
      { text: 'Noticed the slow completion notice.', stopReason: 'stop' },
      // turn 3（abort）/ turn 5（list）走 /workflows 命令面：workflow_control 是 deferred
      // 工具（不声明给模型，模型直调恒 Tool not found）——命令面不消耗模型步。
      // turn 4：两个已退役工具（subagent_batch / workflow_script，均已删除）期望 isError
      { toolCalls: [{ name: 'subagent_batch', args: { tasks: [{ task: 'x' }] } }, { name: 'workflow_script', args: { action: 'list' } }], stopReason: 'toolUse' },
      { text: 'Checked retired tools.', stopReason: 'stop' },
    ],
    // batch 成员队列：仅 1 步 —— 两个并发成员恰 1 个拿到（成功）、1 个 404 耗尽（失败）
    'mock-sub': [{ text: 'member task done', stopReason: 'stop' }],
    // abort 场景成员：长文本 + 实例级 tps 节流 → 长时间在途
    'mock-slow': [{ text: 'x'.repeat(SLOW_TEXT_CHARS), stopReason: 'stop' }],
  }
  // slow 脚本路径回填（剧本重排后 slow 步对在 index 3）
  script['mock-1'][3].toolCalls[0].args.name = slowScriptPath

  const rig = await startRigWithTps(dirs, script, MOCK_TPS)
  cleanupMock = rig.cleanupMock
  const pi = spawnPi(dirs)
  try {
    if (!(await waitReady(pi))) {
      throw new Error(`pi not ready (exit=${pi.child.exitCode}) stderr=${pi.stderrLog.join('').slice(0, 800)}`)
    }
    const rootSid = mainSessionId(pi)
    fact('mainSessionId', rootSid)
    const runsDir = runsDirOf(dirs, rootSid)

    // ══ 场景 A：并发 batch 部分失败 → partially_succeeded ══════════════════════
    await runTurn(pi, 'Dispatch a two-task batch now.', rig.mock, undefined, 2)
    const batchRunId = await pi.waitFor(() => readJournal(runsDir)?.runId, 30000)
    if (batchRunId === undefined) throw new Error(`no batch journal appeared; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('batchRunId', batchRunId)

    const batchSettled = await waitForRunEvent(pi, runsDir, batchRunId, 'run.settled', 120000)
    const batchEvents = batchSettled.events
    const batchView = reduceRun(batchEvents)
    fact('batchEvents', batchEvents.map((e) => `${e.seq}:${e.type}`))

    obs('T2/batch/single-file', listRunsDir(runsDir).every((f) => f === `${batchRunId}.jsonl`), { files: listRunsDir(runsDir) })
    obs('T2/batch/outcome-partially-succeeded', batchView.outcome === 'partially_succeeded', { outcome: batchView.outcome })
    const statusByIndex = Object.fromEntries(batchView.steps.map((s) => [s.stepIndex, s.status]))
    const doneCount = Object.values(statusByIndex).filter((s) => s === 'done').length
    const failedCount = Object.values(statusByIndex).filter((s) => s === 'failed').length
    obs('T2/batch/steps-done-plus-failed', batchView.steps.length === 2 && doneCount === 1 && failedCount === 1, { steps: statusByIndex })
    const batchResult = batchView.settledEvent?.result
    obs('T2/batch/result-summary', batchResult?.succeeded === 1 && Array.isArray(batchResult?.failed) && batchResult.failed.length === 1, { succeeded: batchResult?.succeeded, failed: batchResult?.failed })

    const batchNotify = await waitForNotify(pi, dirs, batchRunId)
    obs('T2/batch/notify-delivered', batchNotify.details?.runId === batchRunId, { runId: batchNotify.details?.runId })
    obs('T2/batch/notify-idempotent-key', batchNotify.details?.notifyId === `wf-done:${batchRunId}`, { notifyId: batchNotify.details?.notifyId })
    obs('T2/batch/notify-contract', batchNotify.details?.status === 'done' && batchNotify.details?.reason === 'partially_succeeded' && batchNotify.details?.outcome === 'partially_succeeded' && batchNotify.details?.traceLength === 2, { details: batchNotify.details })
    const firstLine = String(batchNotify.content ?? '').split('\n')[0] ?? ''
    obs('T2/batch/notify-first-line', firstLine === `Workflow 't2-batch' finished: partially_succeeded`, { firstLine })

    // ══ 场景 B：workflow_run + workflow_control abort → terminal(cancelled) ═════
    await runTurn(pi, 'Start the slow workflow now.', rig.mock, 3, 5)
    const slowRunId = await pi.waitFor(() => {
      const files = listRunsDir(runsDir).filter((f) => f.endsWith('.jsonl') && f !== `${batchRunId}.jsonl`)
      return files.length === 1 ? files[0].replace(/\.jsonl$/, '') : undefined
    }, 30000)
    if (slowRunId === undefined) throw new Error(`no slow journal appeared; files=${listRunsDir(runsDir).join(',') || '<empty>'}; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('slowRunId', slowRunId)

    // turn 3 的 abort 走 /workflows abort 命令面（runId 直接拼进 prompt 文本，无需回填）

    const slowStarted = await waitForRunEvent(pi, runsDir, slowRunId, 'step.started', 45000)
    const inFlightBeforeAbort = reduceRun(slowStarted.events).steps.filter((s) => s.status === 'running')
    fact('inFlightBeforeAbort', inFlightBeforeAbort)
    obs('T2/abort/in-flight-at-abort', inFlightBeforeAbort.length === 1 && slowRunId !== undefined, { inFlight: inFlightBeforeAbort.map((s) => `#${s.stepIndex}:${s.name}`) })

    const mark3Mark = pi.mark()
    // workflow_control 是 deferred（不声明给模型）：abort 行为级验证走同引擎 /workflows
    // 命令面（commands.ts abort 与工具 execute 共用 engine.abortRun）；行为证据另由
    // journal run.settled 侧硬断言承接（waitForRunEvent）。
    await waitIdle(pi)
    await pi.call('prompt', { message: `/workflows abort ${slowRunId}` })
    const abortNotify = await pi.waitFor(() => {
      const text = commandNotifyText(pi, mark3Mark)
      return text.includes('settled as cancelled') ? text : undefined
    }, 15000)
    obs('T2/abort/tool-result', abortNotify !== undefined && abortNotify.includes(slowRunId), { sample: (abortNotify ?? '').slice(0, 300) })

    const slowSettled = await waitForRunEvent(pi, runsDir, slowRunId, 'run.settled', 45000)
    const slowEvents = slowSettled.events
    const slowView = reduceRun(slowEvents)
    fact('slowEvents', slowEvents.map((e) => `${e.seq}:${e.type}`))

    obs('T2/abort/outcome-cancelled', slowView.outcome === 'cancelled', { outcome: slowView.outcome })
    obs('T2/abort/lifecycle-terminal', slowView.lifecycle === 'terminal', { lifecycle: slowView.lifecycle })
    const slowStatus = Object.fromEntries(slowView.steps.map((s) => [s.stepIndex, s.status]))
    const zeroRunning = slowView.steps.every((s) => s.status === 'done' || s.status === 'failed' || s.status === 'cancelled')
    const inFlightConverged = inFlightBeforeAbort.every((s) => slowStatus[s.stepIndex] === 'cancelled')
    obs('T2/abort/zero-running-residue', zeroRunning, { steps: slowStatus })
    obs('T2/abort/in-flight-converged-cancelled', inFlightConverged, { steps: slowStatus, inFlightAtAbort: inFlightBeforeAbort.map((s) => s.stepIndex) })

    let seqOk = true
    for (let i = 0; i < slowEvents.length; i++) {
      if (slowEvents[i].seq !== i + 1) { seqOk = false; break }
    }
    obs('T2/abort/journal-seq-integrity', seqOk && slowEvents.length >= 4, { count: slowEvents.length })

    const slowNotify = await waitForNotify(pi, dirs, slowRunId)
    obs('T2/abort/notify', slowNotify.details?.notifyId === `wf-done:${slowRunId}` && slowNotify.details?.reason === 'aborted' && slowNotify.details?.outcome === 'cancelled', { details: slowNotify.details })

    // ══ 场景 C：已退役工具不存在；现行 workflow 面可用 ════════════════════════
    const mark4 = await runTurn(pi, 'Call the retired workflow tools now.', rig.mock, 6, 8)
    const legacyText = toolResultText(pi, mark4)
    fact('retiredToolsToolResult', legacyText.slice(0, 600))
    obs('T2/tools/retired-tools-absent', /"isError":true/.test(legacyText) && legacyText.includes('Tool subagent_batch not found') && legacyText.includes('Tool workflow_script not found'), { sample: legacyText.slice(0, 400) })

    // turn 5：/workflows 列表（status 列表面；同引擎 engine.listSummaries）
    const mark5 = pi.mark()
    await waitIdle(pi)
    await pi.call('prompt', { message: '/workflows' })
    const listNotify = await pi.waitFor(() => {
      const text = commandNotifyText(pi, mark5)
      return text.includes('Workflow runs (') ? text : undefined
    }, 15000)
    obs('T2/tools/control-status-list', listNotify !== undefined && listNotify.includes(batchRunId) && listNotify.includes(slowRunId) && listNotify.includes('terminal/cancelled') && listNotify.includes('partially_succeeded'), { sample: (listNotify ?? '').slice(0, 400) })

    // 现行 workflow 面行为证据（派生自前面真机断言，非恒真占位）：workflow_run 发起两次
    // 且终局分别为 partially_succeeded / cancelled；workflow_control abort 经同引擎命令面生效。
    obs('T2/tools/workflow-surface', batchView.outcome === 'partially_succeeded' && slowView.outcome === 'cancelled' && slowView.lifecycle === 'terminal',
      { batchOutcome: batchView.outcome, slowOutcome: slowView.outcome, slowLifecycle: slowView.lifecycle })

    // 命令面注册（/workflows /subagents /subagent-model 三命令；get_commands 回执）
    const cmdsResp = await pi.call('get_commands')
    const cmdNames = Array.isArray(cmdsResp?.data?.commands) ? cmdsResp.data.commands.map((c) => c.name) : []
    obs('T2/tools/commands-registered', cmdsResp?.success === true && ['workflows', 'subagents', 'subagent-model'].every((n) => cmdNames.includes(n)), { commands: cmdNames })

    // ══ 场景 D：/workflows 命令可调用（RPC 扩展命令通道；turn5 已验证同通道）═════
    const cmdMark = pi.mark()
    await waitIdle(pi)
    const cmdResp = await pi.call('prompt', { message: '/workflows' })
    obs('T2/cmd/workflows-disposition', cmdResp?.success === true && cmdResp?.data?.disposition === 'handled', { data: cmdResp?.data })
    const notifyReq = await pi.waitFor(() => pi.lines.slice(cmdMark).find((l) => l.type === 'extension_ui_request' && l.method === 'notify' && typeof l.message === 'string' && l.message.includes(slowRunId)), 15000)
    obs('T2/cmd/workflows-notify', notifyReq !== undefined, { message: notifyReq === undefined ? '<none>' : String(notifyReq.message).slice(0, 300) })

    exitCode = finish('T2')
    if (exitCode === 0) process.stdout.write('T2_PASS\n')
  } finally {
    pi.kill()
    await Promise.race([pi.exited, sleep(5000)])
  }
} catch (err) {
  process.stdout.write(`T2_ABORT: ${err instanceof Error ? err.stack : String(err)}\n`)
  exitCode = finish('T2')
} finally {
  cleanup(dirs, cleanupMock)
}
process.exit(exitCode)
