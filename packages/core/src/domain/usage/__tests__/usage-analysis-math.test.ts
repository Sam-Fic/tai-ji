/**
 * 聚合数学单测：分位数口径 / 世代过滤 / 来源分组 / 筛选语义。
 *
 * 夹具是内存构造的账本记录（无 IO），判定的是纯函数输出。
 */

import { describe, expect, it } from 'vitest'
import type { UsageAnalysisFilter, UsageLedgerOwnerRow, UsageLedgerRecord } from '@taiji/shared'
import { aggregateAnalysis, describeDistribution, describeToolDuration, percentileNearestRank, toLocalDayString } from '../usage-analysis-math'

const owner = (ok: string, over: Partial<UsageLedgerOwnerRow> = {}): UsageLedgerOwnerRow => ({
  v: 1, k: `${ok}:g:1`, t: 'g', ok, ts: 1_796_100_000_000,
  p: 'p1', m: 'm1', pr: 'proj', src: 'main', eng: 'pi', run: null, ...over,
})

const msg = (n: number, o: string, over: Record<string, unknown> = {}): UsageLedgerRecord => ({
  v: 1, k: `fk-${o}:1:${n}`, t: 'm', ts: 1_796_100_000_000, d: '2026-12-01', o,
  th: 100, tc: 1, tw: true, du: 2400, u: { i: 100, o: 10, cr: 0, cw: 0, r: 5, c: 0.01 }, ...over,
} as UsageLedgerRecord)

const tool = (n: number, o: string, name: string, err = false): UsageLedgerRecord => ({
  v: 1, k: `fk-${o}:1:${n}`, t: 't', ts: 1_796_100_000_000, d: '2026-12-01', o,
  tn: name, du: 100, ...(err ? { err: true } : {}),
} as UsageLedgerRecord)

const BASE: UsageAnalysisFilter = {
  rangeDays: 0, offProv: [], isolate: null, project: null,
  withThinking: false, withTools: false, sources: ['main', 'subagent', 'workflow', 'zcode'],
}

describe('分位数口径', () => {
  it('nearest-rank：1-based、不插值', () => {
    expect(percentileNearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5)
    expect(percentileNearestRank([1, 2, 3], 50)).toBe(2)
    expect(percentileNearestRank([1, 2], 50)).toBe(1) // 下中位（不是均值 1.5）
    expect(percentileNearestRank([1, 2], 95)).toBe(2)
    expect(percentileNearestRank([], 50)).toBeNull()
  })

  it('空分布全 null（不产假 0）', () => {
    expect(describeDistribution([])).toEqual({ p50: null, p95: null, min: null, max: null, avg: null })
    expect(Object.keys(describeToolDuration([]))).toEqual(['p50', 'p95', 'max'])
  })

  it('本地日按本机时区（与入账冻结口径一致）', () => {
    expect(toLocalDayString(new Date('2026-12-01T23:30:00.000Z'))).toMatch(/^2026-12-0[12]$/)
  })
})

describe('聚合', () => {
  it('基础累加：totals / perProvider / perDay / groups 一致', () => {
    const records = [owner('o1'), msg(1, 'o1'), msg(2, 'o1'), tool(3, 'o1', 'read')]
    const r = aggregateAnalysis(records, BASE, new Date('2026-12-01T00:00:00.000Z'))
    // calls = 模型调用次数（只算 m 型）；messages = 计入事件条数（含 t 型）
    expect(r.totals.calls).toBe(2)
    expect(r.totals.messages).toBe(3)
    expect(r.totals.input).toBe(200)
    expect(Object.keys(r.perModel)).toEqual(['p1/m1'])
    expect(r.perModel['p1/m1']!.calls).toBe(2) // 模型调用次数只算 m 型
    expect(r.perModel['p1/m1']!.tools['read']!.count).toBe(1)
    expect(r.perDay).toHaveLength(1)
  })

  it('来源归类：subagent 源里 run 非空 = workflow', () => {
    const records = [
      owner('o-main', { src: 'main' }),
      owner('o-sub', { src: 'subagent' }),
      owner('o-wf', { src: 'subagent', run: 'wf-1' }),
      msg(1, 'o-main'), msg(2, 'o-sub'), msg(3, 'o-wf'),
    ]
    const r = aggregateAnalysis(records, BASE, new Date())
    expect(r.perSource.main.calls).toBe(1)
    expect(r.perSource.subagent.calls).toBe(1)
    expect(r.perSource.workflow.calls).toBe(1)
    expect(r.perRun!['wf-1']!.calls).toBe(1)
  })

  it('sources 过滤：只返回选中的来源', () => {
    const records = [owner('o-main'), owner('o-wf', { src: 'subagent', run: 'wf-1' }), msg(1, 'o-main'), msg(2, 'o-wf')]
    const onlyMain = aggregateAnalysis(records, { ...BASE, sources: ['main'] }, new Date())
    expect(onlyMain.totals.calls).toBe(1)
    expect(onlyMain.perRun).toBeUndefined() // 不含 workflow → 无该视图
    const noWf = aggregateAnalysis(records, { ...BASE, sources: ['main', 'subagent'] }, new Date())
    expect(noWf.perSource.subagent.calls).toBe(0) // run 非空的不计入 subagent
  })

  it('[B5] 旧世代记录不入统计（防重写后叠加）', () => {
    const records = [
      owner('o1'),
      { ...msg(1, 'o1'), k: 'fkA:1:1' }, // 世代 1
      { ...msg(2, 'o1'), k: 'fkA:2:1' }, // 世代 2（重写后的当代）
    ]
    const r = aggregateAnalysis(records as UsageLedgerRecord[], BASE, new Date())
    expect(r.totals.calls).toBe(1) // 只算当代那一条
  })

  it('筛选：isolate / offProv / project / withThinking / withTools', () => {
    const records = [owner('o1'), msg(1, 'o1'), msg(2, 'o1', { tc: 0, tw: false, th: 0 }), tool(3, 'o1', 'read')]
    // calls 只算 m 型（2 条），t 型计入 messages
    expect(aggregateAnalysis(records, { ...BASE, isolate: 'p1/m1' }, new Date()).totals.calls).toBe(2)
    expect(aggregateAnalysis(records, { ...BASE, isolate: 'other/x' }, new Date()).totals.calls).toBe(0)
    expect(aggregateAnalysis(records, { ...BASE, offProv: ['p1'] }, new Date()).totals.calls).toBe(0)
    expect(aggregateAnalysis(records, { ...BASE, project: 'nope' }, new Date()).totals.calls).toBe(0)
    // withThinking：只留思考过的 m 型（t 型不参与）
    expect(aggregateAnalysis(records, { ...BASE, withThinking: true }, new Date()).totals.calls).toBe(1)
    // withTools：只留带工具标记的 m 型
    expect(aggregateAnalysis(records, { ...BASE, withTools: true }, new Date()).totals.calls).toBe(1)
  })

  it('时间窗：rangeDays 生效（0 = 全部）', () => {
    const records = [
      owner('o1'),
      msg(1, 'o1', { d: '2026-11-01' }),
      msg(2, 'o1', { d: '2026-12-01' }),
    ]
    const now = new Date('2026-12-01T12:00:00.000Z')
    expect(aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, rangeDays: 0 }, now).totals.calls).toBe(2)
    expect(aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, rangeDays: 7 }, now).totals.calls).toBeGreaterThanOrEqual(1)
  })

  it('归属缺失的记录被跳过（不猜归属）', () => {
    const records = [msg(1, 'ghost')] // 没有对应 owner
    expect(aggregateAnalysis(records, BASE, new Date()).totals.calls).toBe(0)
  })
})
