// B5：未定义档位名（真机，四个入口）。
// subagent_start / subagent_set_model / workflow_run run 级 / 脚本 agent 四入口传
// "nope" → 各自错误回执 kind = tier_not_found、AVAILABLE=deep,fast、含恢复动作；
// 派发数 0（零子进程 spawn）、nope 那次 run 不创建、脚本成员级失败分项不升级整单。
// 预期 contains：RESULT fail=0 / ENTRY_POINTS=4 / ERROR_KIND=tier_not_found /
// AVAILABLE=deep,fast / DISPATCHES=0
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  Probe,
  createMockLlm,
  setupDirs,
  startPi,
  rmRf,
  waitFor,
  readJournalEvents,
} from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

const TIERS = [
  { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
  { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
]

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

/** 最近一条主请求 messages 的 toolResult 文本（sinceSeq 之后的取证窗）。 */
function lastMainTextSince(mock, sinceSeq) {
  const hit = [...mock.requests].reverse().find((r) => r.model === 'mock-main' && r.seq >= sinceSeq)
  if (hit === undefined) return ''
  return hit.messages
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n')
}

function runsDir(sid) {
  return join(dirs.dataDir, 'ext-sessions', sid, 'workflow', 'runs')
}

async function main() {
  mock = await createMockLlm({})
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers(TIERS)
  const scriptPath = join(dirs.dataDir, 'wf-b5.js')
  // 成员级失败分项脚本：agent({ model: "nope" }) 恒信封 { ok:false, error }，脚本
  // 原样返回错误文本（不升级整单——run 仍正常 completed）。
  writeFileSync(
    scriptPath,
    `/* @pi-meta
name: b5-member-tier
description: b5 member-level tier failure probe script
phases:
  - run
*/
const r = await agent({ prompt: "tier member probe", name: "m1", model: "nope" });
return { ok: r.ok === true, errorText: r.ok === true ? "" : String(r.error && r.error.message ? r.error.message : r.error) };
`,
  )
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 'b5' })
  const sid = await pi.findSessionId()

  // 入口 1：subagent_start({ model: "nope" }) —— 壳展开失败（E11 错误信封）
  mock.expect({ toolCalls: [{ name: 'subagent_start', args: { task: 'b5 start nope', slug: 'b5-start', model: 'nope' } }] })
  const seq1 = mock.requests.length
  await pi.promptDialog('dispatch entry one')
  const t1 = lastMainTextSince(mock, seq1)
  probe.assert(
    'ENTRY1_START',
    t1.includes('tier_not_found') && t1.includes('Available tiers: deep, fast'),
    `ERROR_KIND=tier_not_found entry=subagent_start`,
  )

  // 入口 2：subagent_set_model({ model: "nope" }) —— 壳路径同源（E12 无独立代码）
  mock.expect({ toolCalls: [{ name: 'subagent_set_model', args: { subagentId: 'sa-nonexistent', model: 'nope' } }] })
  const seq2 = mock.requests.length
  await pi.promptDialog('dispatch entry two')
  const t2 = lastMainTextSince(mock, seq2)
  probe.assert(
    'ENTRY2_SET_MODEL',
    t2.includes('tier_not_found'),
    `ERROR_KIND=tier_not_found entry=subagent_set_model`,
  )

  // 入口 3：workflow_run run 级 model = nope —— 工具入口展开失败（E13），run 不创建
  mock.expect({ toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, slug: 'b5-run', model: 'nope' } }] })
  const seq3 = mock.requests.length
  await pi.promptDialog('dispatch entry three')
  const t3 = lastMainTextSince(mock, seq3)
  const journalsAfterRunLevel = existsSync(runsDir(sid)) ? readdirSync(runsDir(sid)) : []
  probe.assert(
    'ENTRY3_RUN_LEVEL',
    t3.includes('tier_not_found') && journalsAfterRunLevel.length === 0,
    `ERROR_KIND=tier_not_found entry=workflow_run runNotCreated=${journalsAfterRunLevel.length === 0}`,
  )

  // 入口 4：脚本 agent({ model: "nope" }) —— 成员级失败分项（E13 逐调用），零 spawn
  mock.expect({ toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, slug: 'b5-member' } }] })
  const seq4 = mock.requests.length
  await pi.promptDialog('dispatch entry four')
  // runId 由引擎生成（slug 不是文件名）——扫 runs 目录唯一 journal。
  const runsDirAbs = runsDir(sid)
  let journalPath
  await waitFor(
    () => {
      if (!existsSync(runsDirAbs)) return false
      const files = readdirSync(runsDirAbs).filter((f) => f.endsWith('.jsonl'))
      if (files.length !== 1) return false
      journalPath = join(runsDirAbs, files[0])
      return readJournalEvents(journalPath).some((e) => e.type === 'step.settled')
    },
    60000,
    'member step settled in journal',
  )
  const events = readJournalEvents(journalPath)
  const settled = events.find((e) => e.type === 'step.settled')
  const runSettledOk = events.some((e) => e.type === 'run.settled' || e.type === 'run.completed')
  const memberErr =
    settled !== undefined && JSON.stringify(settled).includes('tier_not_found')
  probe.assert(
    'ENTRY4_MEMBER',
    memberErr,
    `ERROR_KIND=tier_not_found entry=agent memberLevelError=${memberErr} runSettled=${runSettledOk}`,
  )

  // 全程派发数 0（四入口零子进程 spawn）
  const dispatched = mock.requests.filter((r) => r.model === 'mock-fast' || r.model === 'mock-deep').length
  probe.assert('ZERO_DISPATCH', dispatched === 0, `DISPATCHES=0 observed=${dispatched}`)

  // 可用档位清单 + 恢复动作直达四入口回执（acceptance 预期列 AVAILABLE=deep,fast）
  const allText = JSON.stringify(mock.requests.map((r) => r.messages))
  probe.assert(
    'AVAILABLE_LIST',
    allText.includes('Available tiers: deep, fast'),
    `AVAILABLE=deep,fast present=${allText.includes('Available tiers: deep, fast')}`,
  )
  const entryCount = [t1, t2, t3, JSON.stringify(settled ?? {})].filter((s) => s.includes('tier_not_found')).length
  probe.assert('ENTRY_POINTS_COVERED', entryCount === 4, `ENTRY_POINTS=4 covered=${entryCount}`)
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b5] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
