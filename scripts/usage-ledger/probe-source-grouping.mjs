#!/#!/usr/bin/env npx tsx
/**
 * B16 验收探针：来源分组与筛选（perSource 汇总 = groups 分项求和；sources 过滤生效）。
 */
import { makeProbeCheck } from './probe-check.mjs'
const { check, failures: failuresCount } = makeProbeCheck()
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-grp-'))
process.env.TAIJI_AGENT_DATA_DIR = dir

const { aggregateAnalysis } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')
const { USAGE_SOURCES } = await import('../../packages/shared/src/usage-ledger.ts')

const owner = (ok, src, run) => ({ v: 1, k: `${ok}:g:1`, t: 'g', ok, ts: 1796100000000, p: 'p', m: 'm', pr: 'pr', src, eng: 'pi', run })
const event = (n, o, day) => ({ v: 1, k: `fk:1:${n}`, t: 'm', ts: 1796100000000, d: day, o, th: 10, tc: 1, u: { i: 100, o: 10, cr: 0, cw: 0, r: 0, c: 0 } })
const records = [
  owner('o-main', 'main', null),
  owner('o-sub', 'subagent', null),
  owner('o-wf', 'subagent', 'wf-1'),
  event(1, 'o-main', '2026-12-01'),
  event(2, 'o-main', '2026-12-01'),
  event(3, 'o-sub', '2026-12-01'),
  event(4, 'o-wf', '2026-12-02'),
]
const base = { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false }

check('USAGE_SOURCES 精确为 [main, subagent, workflow]', JSON.stringify(USAGE_SOURCES) === JSON.stringify(['main', 'subagent', 'workflow']), JSON.stringify(USAGE_SOURCES))
const all = aggregateAnalysis(records, { ...base, sources: [...USAGE_SOURCES] })
const perSourceSum = Object.values(all.perSource).reduce((a, s) => a + s.calls, 0)
const groupsSum = all.groups.reduce((a, g) => a + g.calls, 0)
check('perSource 求和 = totals', perSourceSum === all.totals.calls, `${perSourceSum} vs ${all.totals.calls}`)
check('groups 求和 = totals', groupsSum === all.totals.calls, `${groupsSum} vs ${all.totals.calls}`)
check('main=2 / subagent=1 / workflow=1', all.perSource.main.calls === 2 && all.perSource.subagent.calls === 1 && all.perSource.workflow.calls === 1,
  `${all.perSource.main.calls}/${all.perSource.subagent.calls}/${all.perSource.workflow.calls}`)
check('perRun 只在含 workflow 时出现', all.perRun !== undefined && all.perRun['wf-1'].calls === 1)

const onlyMain = aggregateAnalysis(records, { ...base, sources: ['main'] })
check('sources=[main] 过滤后只剩主会话', onlyMain.totals.calls === 2, `got ${onlyMain.totals.calls}`)
check('过滤后 perSource 零值键仍穷举（3 个当前来源，不含 zcode）', Object.keys(onlyMain.perSource).length === 3 && !('zcode' in onlyMain.perSource), Object.keys(onlyMain.perSource).join(','))
const legacyFilter = aggregateAnalysis(records, { ...base, sources: [...USAGE_SOURCES, 'zcode'] })
check('负向：即使筛选传入已退役 zcode 也不产生 zcode 分组或额外计数', !('zcode' in legacyFilter.perSource) && legacyFilter.totals.calls === all.totals.calls, `calls=${legacyFilter.totals.calls}`)
check('过滤后无 perRun', onlyMain.perRun === undefined)

const noWf = aggregateAnalysis(records, { ...base, sources: ['main', 'subagent'] })
check('不含 workflow 时 run 归属记录不计入 subagent', noWf.perSource.subagent.calls === 1 && noWf.perSource.workflow.calls === 0,
  `sub=${noWf.perSource.subagent.calls} wf=${noWf.perSource.workflow.calls}`)

console.log(failuresCount() === 0 ? 'perSource-ok' : `FAILURES=${failuresCount()}`)
process.exit(failuresCount() === 0 ? 0 : 1)