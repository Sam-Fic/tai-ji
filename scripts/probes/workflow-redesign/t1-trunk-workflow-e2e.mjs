/**
 * T1（workflow-redesign trunk）：真实宿主 pi CLI（`pi -ne --mode rpc`）装载
 * workflow2 独立扩展，发起 workflow_run（含 phase/log/agent 结构化输出），验证：
 * - 真单文件 `workflow/runs/<runId>.jsonl`（首帧 scriptSource、9 类事件含 run.logged
 *   与精确 seq 因果混排、零 toolCalls 大数组、保留 sessionFile 与 toolCallCount）
 * - 稳态目录仅 1 文件（无 .log / bundle.js / results/ / <runId>.json / 主会话
 *   workflow-record）
 * - workflow_control status 可查、collect_results 阻塞收取、符合 WorkflowResultContract
 *   的单条幂等 wf-done:<runId> 通知
 *
 * 运行：node scripts/probes/workflow-redesign/t1-trunk-workflow-e2e.mjs（exit 0 + T1_PASS）
 */
import { writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  createRigDirs, startRig, spawnPi, waitReady, rootSessionId, runsDirOf, waitIdle,
  waitForEvent, readJournal, sessionJsonlText, cleanup, obs, fact, finish, sleep,
} from './_lib.mjs'

const dirs = createRigDirs('t1')
let cleanupMock
let exitCode = 1
try {
  // ── demo workflow 脚本（phase + log + 两步结构化 agent）───────────────────────
  const scriptPath = join(dirs.projectDir, 'demo-wf.js')
  writeFileSync(scriptPath, `/* @pi-meta
name: demo-wf
description: T1 probe workflow — two structured agent steps with phase and log interleave.
phases:
  - build
  - verify
parameters:
  type: object
  properties:
    topic:
      type: string
  required:
    - topic
*/

phase("build");
log("starting build for " + $ARGS.topic);
const summary = await agent({
  prompt: "Summarize the topic: " + $ARGS.topic,
  name: "summarizer",
  model: "mockllm/mock-sub",
  schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false },
});
if (!summary.ok) {
  log("summary step failed: " + summary.error.code, "warn");
  throw new Error("summary step failed");
}
log("summary ready: " + summary.value.summary);
phase("verify");
const verdict = await agent({
  prompt: "Verify this summary is on-topic: " + summary.value.summary,
  name: "verifier",
  model: "mockllm/mock-sub",
  schema: { type: "object", properties: { onTopic: { type: "boolean" } }, required: ["onTopic"], additionalProperties: false },
});
return { topic: $ARGS.topic, summary: summary.value.summary, verified: verdict.ok === true ? verdict.value.onTopic : null };
`)

  // ── mock 剧本（model-keyed；主 agent 队列 = 4 步）────────────────────────────
  const structuredSummary = { toolCalls: [{ name: 'structured_output', args: { summary: 'workflow single-file journal design' } }], stopReason: 'toolUse' }
  const structuredVerdict = { toolCalls: [{ name: 'structured_output', args: { onTopic: true } }], stopReason: 'toolUse' }
  const script = {
    'mock-1': [
      { toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, args: { topic: 'taiji-workflow' } } }], stopReason: 'toolUse' },
      { text: 'Workflow started.', stopReason: 'stop' },
      // wf-done 通知投递带 triggerTurn（delivery-port followUp 语义）：run settle 后必触发一个
      // 通知响应回合，消耗下一条步——占位 text 步，保证 collect 步对仍由探针 turn 消耗。
      { text: 'Noticed the workflow completion notice.', stopReason: 'stop' },
      // status 查询走 /workflows 命令面（不消耗模型步）；模型步只余 collect_results。
      { toolCalls: [{ name: 'collect_results', args: { ids: ['<<RUNID>>'] } }], stopReason: 'toolUse' },
      { text: 'Collected.', stopReason: 'stop' },
    ],
    'mock-sub': [structuredSummary, { text: 'done', stopReason: 'stop' }, structuredVerdict, { text: 'done', stopReason: 'stop' }],
  }

  const rig = await startRig(dirs, script)
  cleanupMock = rig.cleanupMock
  /** mock-1 已消耗步数（剧本排步的确定性进度锚）。 */
  const cursorOf = (r) => r.mock.pending()['mock-1'] ?? 0
  const pi = spawnPi(dirs)
  try {
    if (!(await waitReady(pi))) {
      throw new Error(`pi not ready (exit=${pi.child.exitCode}) stderr=${pi.stderrLog.join('').slice(0, 800)}`)
    }
    const rootSid = rootSessionId(pi)
    fact('rootSessionId', rootSid)
    const runsDir = runsDirOf(dirs, rootSid)

    // ── 发起 workflow_run（主模型第 1 步 = 工具调用）────────────────────────────
    let mark = pi.mark()
    await waitIdle(pi)
    await pi.call('prompt', { message: 'Start the demo workflow now.' })
    if (!(await pi.waitSettled(mark, 60000))) throw new Error('turn 1 not settled')
    const runId = await pi.waitFor(() => {
      const journal = readJournal(runsDir)
      return journal?.runId
    }, 20000)
    if (runId === undefined) throw new Error(`no journal appeared; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('runId', runId)

    // 剧本占位 <<RUNID>> 回填（浅拷贝替换主队列后续步的 runId）
    for (const step of script['mock-1']) {
      if (step.toolCalls !== undefined) {
        for (const call of step.toolCalls) {
          if (typeof call.args?.runId === 'string' && call.args.runId === '<<RUNID>>') call.args.runId = runId
          if (Array.isArray(call.args?.ids)) call.args.ids = call.args.ids.map((v) => (v === '<<RUNID>>' ? runId : v))
        }
      }
    }

    // ── 等 run.settled（条件轮询）───────────────────────────────────────────────
    const settledJournal = await waitForEvent(pi, runsDir, 'run.settled', 120000)
    if (settledJournal === undefined) throw new Error('run.settled never appeared')

    // ── T1 断言 ────────────────────────────────────────────────────────────────
    const files = existsSync(runsDir) ? readdirSync(runsDir) : []
    obs('T1/single-file', files.filter((f) => f.endsWith('.jsonl')).length === 1, { files })
    obs('T1/no-junk', files.every((f) => f === `${runId}.jsonl`), { files })

    const events = settledJournal.events
    fact('events', events.map((e) => `${e.seq}:${e.type}`))
    obs('T1/first-frame-source', events[0]?.type === 'run.created' && typeof events[0].scriptSource === 'string' && events[0].scriptSource.includes('phase("build")'), { firstType: events[0]?.type, hasSource: typeof events[0]?.scriptSource === 'string' })
    let seqOk = true
    for (let i = 0; i < events.length; i++) {
      if (events[i].seq !== i + 1) { seqOk = false; break }
    }
    obs('T1/seq-strict', seqOk && events.length >= 8, { count: events.length })
    obs('T1/run-logged', events.some((e) => e.type === 'run.logged'), { logged: events.filter((e) => e.type === 'run.logged').length })
    obs('T1/log-step-interleave', (() => {
      const order = events.map((e) => e.type)
      const firstLog = order.indexOf('run.logged')
      const firstPhase = order.indexOf('phase.entered')
      return firstPhase >= 0 && firstLog > firstPhase
    })(), { order: events.map((e) => e.type) })
    const noToolCalls = events.every((e) => JSON.stringify(e).includes('"toolCalls":') === false)
    obs('T1/zero-toolCalls-array', noToolCalls, {})
    const settledSteps = events.filter((e) => e.type === 'step.settled')
    obs('T1/sessionFile-present', settledSteps.length === 2 && settledSteps.every((e) => typeof e.sessionFile === 'string' && e.sessionFile.length > 0), { settled: settledSteps.map((e) => ({ i: e.stepIndex, sessionFile: e.sessionFile, toolCallCount: e.toolCallCount })) })
    obs('T1/toolCallCount-present', settledSteps.every((e) => typeof e.toolCallCount === 'number'), { counts: settledSteps.map((e) => e.toolCallCount) })
    obs('T1/structured-value', settledSteps[0]?.result?.ok === true && settledSteps[0]?.result?.value?.summary === 'workflow single-file journal design', { firstValue: settledSteps[0]?.result?.value })
    obs('T1/outcome-done', events[events.length - 1].outcome === 'done', { outcome: events[events.length - 1].outcome })
    obs('T1/phase-occurrences', events.filter((e) => e.type === 'phase.entered').length === 2, { phases: events.filter((e) => e.type === 'phase.entered').map((e) => `${e.occurrenceIndex}:${e.phase}`) })

    // 主会话零 workflow-record / workflow-state-link 直写
    let sessionText = sessionJsonlText(dirs)
    obs('T1/no-main-session-workflow-record', sessionText.includes('"workflow-record"') === false, { hasRecord: sessionText.includes('"workflow-record"') })

    // ── workflow_control status 可查（第 2 个主回合；/workflows 命令面）──────────
    // workflow_control 是 deferred 工具（不声明给模型，模型直调恒 Tool not found——
    // pi 平台 deferred 语义）；行为级验证走同引擎的 /workflows 命令面（commands.ts
    // 与工具 execute 共用 engine.listSummaries/statusView），回执经 ctx.ui.notify
    // （RPC 流 = extension_ui_request notify 事件）。
    mark = pi.mark()
    // batch settle 的通知 followUp 回合占位步（剧本 [2]）消耗完成后再发命令（防 steer 吞 prompt）
    await pi.waitFor(() => cursorOf(rig) >= 3, 30000)
    await waitIdle(pi)
    const cmdResp = await pi.call('prompt', { message: '/workflows' })
    // 命令形态无 agent 回合（无 agent_settled）；回执 = extension_ui_request notify 事件。
    const controlMsg = await pi.waitFor(() => pi.lines.slice(mark).find((l) => l.type === 'extension_ui_request' && l.method === 'notify' && typeof l.message === 'string' && l.message.includes(runId)), 15000)
    obs('T1/control-status', cmdResp?.success === true && controlMsg !== undefined && String(controlMsg.message).includes('terminal'), { disposition: cmdResp?.data?.disposition, found: controlMsg !== undefined, sample: controlMsg === undefined ? '' : String(controlMsg.message).slice(0, 300) })

    // ── collect_results 阻塞收取 + 通知契约（第 3 个主回合）─────────────────────
    mark = pi.mark()
    await pi.waitFor(() => cursorOf(rig) >= 3, 30000)
    await waitIdle(pi)
    await pi.call('prompt', { message: 'Collect the workflow result now.' })
    if (!(await pi.waitSettled(mark, 90000))) throw new Error('turn 3 not settled')
    let turn3Text = pi.lines.slice(mark).map((l) => JSON.stringify(l)).join('\n')
    // mock/pi-ai keep-alive 层偶发空响应（assistant content:[] 直接收束回合）：工具证据
    // 缺失时确定性重发一次（重试上限 1；断言本体不变，只补通道稳定性）。
    if (!turn3Text.includes('collect_results')) {
      // 剧本已耗尽：重试前补一对 collect 步（mock 持同引用，push 即生效）。
      const retryPair = [
        { toolCalls: [{ name: 'collect_results', args: { ids: [runId] } }], stopReason: 'toolUse' },
        { text: 'Collected.', stopReason: 'stop' },
      ]
      script['mock-1'].push(...retryPair)
      mark = pi.mark()
      await waitIdle(pi)
      await pi.call('prompt', { message: 'Collect the workflow result now (retry).' })
      if (!(await pi.waitSettled(mark, 90000))) throw new Error('turn 3 retry not settled')
      turn3Text = pi.lines.slice(mark).map((l) => JSON.stringify(l)).join('\n')
    }
    // 工具执行证据 = toolCall/toolResult 文本含工具名（小写字面）；结果证据 = 回执或
    // 通知含 runId（wf-done 幂等键）。
    const toolEvidence = turn3Text.includes('collect_results')
    const resultEvidence = turn3Text.toLowerCase().includes(runId) || sessionText.includes(`wf-done:${runId}`)
    obs('T1/collect-results', toolEvidence && resultEvidence, { toolEvidence, resultEvidence, sample: turn3Text.slice(0, 400) })

    // 通知契约：session JSONL 内 workflow-result details 全字段 + 幂等键
    sessionText = sessionJsonlText(dirs)
    const notifyMatch = sessionText.match(/\{[^{}]*"workflow-result"[^{}]*\}/) ?? []
    const hasNotifyEntry = sessionText.includes('"workflow-result"')
    const idempotentKey = sessionText.includes(`wf-done:${runId}`)
    const contractFields = ['runId', 'status', 'reason', 'traceLength', 'notifyId', 'outcome'].every((k) => sessionText.includes(`"${k}"`))
    obs('T1/notify-delivered', hasNotifyEntry, { hasNotifyEntry })
    obs('T1/notify-idempotent-key', idempotentKey, { key: `wf-done:${runId}` })
    obs('T1/notify-contract-fields', contractFields, { fields: contractFields })

    exitCode = finish('T1')
    if (exitCode === 0) process.stdout.write('T1_PASS\n')
  } finally {
    pi.kill()
    await Promise.race([pi.exited, sleep(5000)])
  }
} catch (err) {
  process.stdout.write(`T1_ABORT: ${err instanceof Error ? err.stack : String(err)}\n`)
  exitCode = finish('T1')
} finally {
  cleanup(dirs, cleanupMock)
}
process.exit(exitCode)
