/**
 * B8（branch-templates-compat）：subagent_batch maxConcurrency 并发限流真机验证。
 *
 * 真实宿主 pi CLI（pi -ne --mode rpc）+ mock LLM（tps 节流拉长成员在途窗口）+ mkdtemp
 * 全隔离。断言面（acceptance.md B8 + 任务书补充场景）：
 * ① 越界拒绝：maxConcurrency 0 / 21 → 工具层 isError（invalid_params 语义）+ 零 journal
 *   （零副作用前置拒绝）；
 * ② 限流：6 任务 + maxConcurrency 2 → 并发计水探针（step.started/settled ts 序列扫描）
 *   断言任意时刻在途活跃步骤数峰值 ≤ 2，全部 6 任务 done；
 * ③ 成员级覆盖传递：成员级 model / thinkingLevel 覆盖在 step.started 事件正确呈现；
 * ④ 不传 maxConcurrency → 6 任务全并行（计水峰值 = 6）。
 *
 * 运行：node scripts/probes/workflow-redesign/b8-batch-max-concurrency.mjs（exit 0 + B8_PASS）
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  createRigDirs, spawnPi, waitReady, rootSessionId, runsDirOf,
  readJournal, cleanup, obs, fact, finish, waitIdle,
} from './_lib.mjs'
import { startRigWithTps, readJournalById, reduceRun } from './t2-lib.mjs'

/** 成员在途窗口：tps=16 → ~15.6ms/字符；300 字符 ≈ 4.7s/成员（限流波次清晰可测）。 */
const MOCK_TPS = 16
const SLOW_TEXT_CHARS = 300

const dirs = createRigDirs('b8')
let cleanupMock
let exitCode = 1

/** 并发计水：journal 事件流 → started +1 / settled -1 时序扫描峰值（同 ts 先结算后开始，保守峰值）。 */
function concurrencyWatermark(events) {
  const points = []
  for (const e of events) {
    if (e.type === 'step.started') points.push({ ts: e.ts, delta: 1 })
    else if (e.type === 'step.settled') points.push({ ts: e.ts, delta: -1 })
  }
  points.sort((a, b) => a.ts - b.ts || a.delta - b.delta)
  let cur = 0
  let peak = 0
  for (const p of points) {
    cur += p.delta
    if (cur > peak) peak = cur
  }
  return { peak, steps: points.length / 2 }
}

/** 回合内 toolResult 文本拼接（工具回执 isError 检索用）。 */
function toolResults(pi, fromIndex) {
  return pi.lines
    .slice(fromIndex)
    .filter((l) => (l.type === 'message_start' || l.type === 'message_end') && l.message?.role === 'toolResult')
    .map((l) => JSON.stringify(l.message))
    .join('\n')
}

async function runTurn(pi, message, mock, expectCursorBefore, settleTimeoutMs = 60000) {
  if (expectCursorBefore !== undefined) {
    await pi.waitFor(() => (mock.pending()['mock-1'] ?? 0) >= expectCursorBefore, 30000)
  }
  const mark = pi.mark()
  await waitIdle(pi)
  await pi.call('prompt', { message })
  const settled = await pi.waitSettled(mark, settleTimeoutMs)
  fact('cursor', { turn: message.slice(0, 40), mock1: mock.pending()['mock-1'], slow: mock.pending()['mock-slow'], sub: mock.pending()['mock-sub'] })
  if (!settled) throw new Error(`turn not settled: "${message.slice(0, 60)}"`)
  return mark
}

/** 条件等待某 runId 的 journal 出现 run.settled 并返回整本。 */
async function waitForRunSettled(pi, runsDir, runId, timeoutMs) {
  const journal = await pi.waitFor(() => {
    const j = readJournalById(runsDir, runId)
    if (j === undefined) return undefined
    return j.events.some((e) => e.type === 'run.settled') ? j : undefined
  }, timeoutMs)
  if (journal === undefined) {
    const j = readJournalById(runsDir, runId)
    const tail = j === undefined ? '<no journal>' : j.events.slice(-15).map((e) => `${e.seq}:${e.type}`).join(', ')
    throw new Error(`run.settled never appeared for ${runId}; journal tail: ${tail}`)
  }
  return journal
}

try {
  const sixTasks = Array.from({ length: 6 }, (_, i) => ({ task: `Slow task ${i}: summarize point ${i}.` }))

  // mock 剧本（model-keyed）：
  // mock-1 主队列 = 3 个编排回合（越界×2 + 限流 batch）+ 1 个全并行 batch + 各 settle 通知 followUp 占位步
  const script = {
    'mock-1': [
      // turn 1：越界 0
      { toolCalls: [{ name: 'subagent_batch', args: { tasks: [{ task: 'x' }], maxConcurrency: 0, slug: 'b8-zero' } }], stopReason: 'toolUse' },
      { text: 'Checked zero bound.', stopReason: 'stop' },
      // turn 2：越界 21
      { toolCalls: [{ name: 'subagent_batch', args: { tasks: [{ task: 'x' }], maxConcurrency: 21, slug: 'b8-21' } }], stopReason: 'toolUse' },
      { text: 'Checked 21 bound.', stopReason: 'stop' },
      // turn 3：限流 batch（6 任务 maxConcurrency 2；任务 0 带成员级 model/thinkingLevel 覆盖；
      // 运行级 thinkingLevel 供 run.created/step.started 事件断言）
      { toolCalls: [{ name: 'subagent_batch', args: {
        tasks: sixTasks.map((t, i) => (i === 0 ? { ...t, model: 'mockllm/mock-sub', thinkingLevel: 'high' } : t)),
        model: 'mockllm/mock-slow',
        thinkingLevel: 'low',
        maxConcurrency: 2,
        slug: 'b8-capped',
      } }], stopReason: 'toolUse' },
      { text: 'Capped batch dispatched.', stopReason: 'stop' },
      { text: 'Noticed capped batch completion.', stopReason: 'stop' }, // wf-done followUp
      // turn 4：全并行 batch（不传 maxConcurrency）
      { toolCalls: [{ name: 'subagent_batch', args: { tasks: sixTasks.map((t) => ({ ...t })), model: 'mockllm/mock-slow', slug: 'b8-open' } }], stopReason: 'toolUse' },
      { text: 'Open batch dispatched.', stopReason: 'stop' },
      { text: 'Noticed open batch completion.', stopReason: 'stop' }, // wf-done followUp
    ],
    // 成员队列：限流 batch 任务 0 走 mock-sub（成员级覆盖目标），其余走 mock-slow；
    // 全并行 batch 全部走 mock-slow——队列步数按消耗序排足（耗尽即成员 failed）。
    'mock-sub': [{ text: 'member with override done', stopReason: 'stop' }],
    'mock-slow': Array.from({ length: 11 }, () => ({ text: 'x'.repeat(SLOW_TEXT_CHARS), stopReason: 'stop' })),
  }

  const rig = await startRigWithTps(dirs, script, MOCK_TPS)
  cleanupMock = rig.cleanupMock
  const pi = spawnPi(dirs)
  try {
    if (!(await waitReady(pi))) {
      throw new Error(`pi not ready (exit=${pi.child.exitCode}) stderr=${pi.stderrLog.join('').slice(0, 800)}`)
    }
    const rootSid = rootSessionId(pi)
    fact('rootSessionId', rootSid)
    const runsDir = runsDirOf(dirs, rootSid)

    // ══ 场景 ①：越界 0 / 21 → 前置拒绝零副作用 ═══════════════════════
    const mark1 = await runTurn(pi, 'Dispatch a batch with maxConcurrency 0 now.', rig.mock, undefined)
    const res1 = toolResults(pi, mark1)
    obs('B8/bound-zero-rejected', /isError.*true|"isError":true/.test(res1) && /maxConcurrency/.test(res1), { hit: res1.slice(0, 200) })
    const mark2 = await runTurn(pi, 'Dispatch a batch with maxConcurrency 21 now.', rig.mock, 2)
    const res2 = toolResults(pi, mark2)
    obs('B8/bound-21-rejected', /"isError":true/.test(res2) && /maxConcurrency/.test(res2), { hit: res2.slice(0, 200) })
    obs('B8/bounds-zero-journal', !existsSync(runsDir) || readdirSync(runsDir).length === 0, { files: existsSync(runsDir) ? readdirSync(runsDir) : [] })

    // ══ 场景 ②：限流 batch（6 任务 maxConcurrency 2）══════════════════
    const mark3 = await runTurn(pi, 'Dispatch the capped six-task batch now.', rig.mock, 4)
    const cappedRunId = await pi.waitFor(() => {
      const files = existsSync(runsDir) ? readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl')) : []
      return files.length === 1 ? files[0].replace(/\.jsonl$/, '') : undefined
    }, 30000)
    if (cappedRunId === undefined) throw new Error(`no capped journal appeared; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('cappedRunId', cappedRunId)

    const cappedJournal = await waitForRunSettled(pi, runsDir, cappedRunId, 110000)
    const cappedWater = concurrencyWatermark(cappedJournal.events)
    fact('cappedWater', cappedWater)
    obs('B8/capped-peak-le-2', cappedWater.peak <= 2, { peak: cappedWater.peak })
    obs('B8/capped-six-steps', cappedWater.steps === 6, { steps: cappedWater.steps })

    const cappedView = reduceRun(cappedJournal.events)
    obs('B8/capped-all-done', cappedView.outcome === 'done' && cappedView.steps.every((s) => s.status === 'done'), { outcome: cappedView.outcome, steps: cappedView.steps.map((s) => s.status) })

    // ══ 场景 ③：成员级/运行级 model/thinkingLevel 覆盖传递 ══════════════════
    // 注：step.started 事件的 model/thinkingLevel 字段恒为运行级（引擎语义）；成员级
    // 覆盖的端到端证据 = 任务 0 实际路由到 mock-sub 队列（返回文本 distinct）。
    const cappedSettledEvent = cappedJournal.events.find((e) => e.type === 'run.settled')
    const cappedResults = cappedSettledEvent?.result?.results
    obs('B8/member-override-model', cappedResults?.[0]?.value === 'member with override done' && cappedResults?.[1]?.value === 'x'.repeat(SLOW_TEXT_CHARS),
      { task0: String(cappedResults?.[0]?.value).slice(0, 40), task1: String(cappedResults?.[1]?.value).slice(0, 40) })
    const createdEvent = cappedJournal.events.find((e) => e.type === 'run.created')
    obs('B8/run-level-thinking-arg', createdEvent?.thinkingLevel === 'low', { thinkingLevel: createdEvent?.thinkingLevel })
    const startedEvents = cappedJournal.events.filter((e) => e.type === 'step.started')
    const runLevelThinking = startedEvents.filter((e) => e.name !== 'b8-capped-task-0').every((e) => e.thinkingLevel === 'low')
    obs('B8/run-level-thinking-steps', runLevelThinking, '未覆盖成员的 step.started 携带运行级 thinkingLevel')

    // 完成通知 followUp：mock-1 队列的第 7 步是 followUp 回合。上一回合结束时游标已到 6，
    // 这里必须等 >= 7——等 6 恒真，会让下一回合与 followUp 抢同一个队列位置（实测偶发
    // 「open journal 不出现」）。
    const cappedNotifyDone = await pi.waitFor(() => {
      const text = pi.lines.slice(mark3).filter((l) => l.type === 'message_end' && l.message?.role === 'assistant').map((l) => JSON.stringify(l.message)).join('\n')
      return text.includes('wf-done:' + cappedRunId) || (rig.mock.pending()['mock-1'] ?? 0) >= 7 ? true : undefined
    }, 30000)
    fact('capped-notify-followup', cappedNotifyDone)

    // ══ 场景 ④：不传 maxConcurrency → 6 全并行 ══════════════════════
    const mark4 = await runTurn(pi, 'Dispatch the open six-task batch now.', rig.mock, 7)
    const openRunId = await pi.waitFor(() => {
      const files = existsSync(runsDir) ? readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl') && f !== `${cappedRunId}.jsonl`) : []
      return files.length === 1 ? files[0].replace(/\.jsonl$/, '') : undefined
    }, 30000)
    if (openRunId === undefined) throw new Error(`no open journal appeared; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('openRunId', openRunId)

    const openJournal = await waitForRunSettled(pi, runsDir, openRunId, 110000)
    const openWater = concurrencyWatermark(openJournal.events)
    fact('openWater', openWater)
    obs('B8/open-peak-six', openWater.peak === 6, { peak: openWater.peak })
    const openView = reduceRun(openJournal.events)
    obs('B8/open-all-done', openView.outcome === 'done' && openView.steps.every((s) => s.status === 'done'), { outcome: openView.outcome, steps: openView.steps.map((s) => s.status) })
  } finally {
    pi.kill()
  }
} catch (err) {
  process.stdout.write(`FATAL ${err && err.stack ? err.stack : String(err)}\n`)
  obs('B8/fatal', false, String(err && err.message ? err.message : err))
} finally {
  cleanup(dirs, cleanupMock)
}

exitCode = finish('B8')
if (exitCode === 0) process.stdout.write('B8_PASS\n')
process.exit(exitCode)
