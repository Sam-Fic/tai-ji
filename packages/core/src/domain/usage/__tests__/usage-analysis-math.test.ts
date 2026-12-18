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

describe('statsRows（对比统计行）', () => {
  const meta = (n: number, o: string, over: Record<string, unknown> = {}): UsageLedgerRecord => ({
    v: 1, k: `fk-${o}:1:${n}`, t: 'c', ts: 1_796_100_000_000, d: '2026-12-01', o,
    u: { i: 10, o: 2, cr: 3, cw: 4, r: 1, c: 0.02 }, ...over,
  } as UsageLedgerRecord)

  it('m/t/c/r/u 事件字段累积（calls/时长/思考/工具/四维 token）', () => {
    const records = [
      owner('o1'),
      msg(1, 'o1', { du: 1000, th: 40, tc: 2, u: { i: 100, o: 10, cr: 5, cw: 1, r: 9, c: 0.01 } }),
      msg(2, 'o1', { du: 500, th: 60, tc: 0, u: { i: 200, o: 20, cr: 10, cw: 2, r: 9, c: 0.02 } }),
      { ...tool(3, 'o1', 'read'), du: 999 },
      { ...tool(4, 'o1', 'read') },
      { ...tool(5, 'o1', 'custom_tool') },
      meta(6, 'o1', { t: 'c' }),
      meta(7, 'o1', { t: 'r' }),
      meta(8, 'o1', { t: 'u' }),
    ]
    const r = aggregateAnalysis(records, BASE, new Date('2026-12-01T00:00:00.000Z'))
    expect(r.statsRows).toHaveLength(1)
    const row = r.statsRows[0]!
    expect(row.date).toBe('2026-12-01')
    expect(row.provider).toBe('p1')
    expect(row.model).toBe('m1')
    expect(row.src).toBe('main')
    expect(row.calls).toBe(2)
    // 仅 m 型 du 计入（t 型的 999 不计），缺 du 按 0
    expect(row.durationMs).toBe(1500)
    expect(row.thinkingChars).toBe(100)
    expect(row.thinkingCount).toBe(1)
    expect(row.toolCalls).toBe(3)
    expect(row.tools).toEqual([
      { name: 'read', count: 2 },
      { name: 'custom_tool', count: 1 },
    ])
    // token 四维 = 全部事件（m×2 + c/r/u 各 1；t 型 u 为 0 忽略）
    expect(row.input).toBe(100 + 200 + 10 * 3)
    expect(row.output).toBe(10 + 20 + 2 * 3)
    expect(row.cacheRead).toBe(5 + 10 + 3 * 3)
    expect(row.cacheWrite).toBe(1 + 2 + 4 * 3)
    expect(row.costUSD).toBeCloseTo(0.01 + 0.02 + 0.02 * 3)
  })

  it('缺 du 的 m 事件按 0 累加，不排除其余 du', () => {
    const records = [owner('o1'), msg(1, 'o1', { du: undefined }), msg(2, 'o1', { du: 700 })]
    const r = aggregateAnalysis(records, BASE, new Date())
    expect(r.statsRows[0]!.durationMs).toBe(700)
  })

  it('工具名按 count desc / name asc 排序；__proto__ 作工具名不污染原型', () => {
    const records = [
      owner('o1'),
      tool(1, 'o1', 'zeta'), tool(2, 'o1', 'alpha'), tool(3, 'o1', 'alpha'),
      tool(4, 'o1', '__proto__'), tool(5, 'o1', 'beta'),
    ]
    const r = aggregateAnalysis(records, BASE, new Date())
    const tools = r.statsRows[0]!.tools
    expect(tools.slice(0, 3)).toEqual([
      { name: 'alpha', count: 2 },
      { name: '__proto__', count: 1 },
      { name: 'beta', count: 1 },
    ])
    expect(tools[2]!.name.localeCompare(tools[3]!.name)).toBeLessThan(0) // beta < zeta
    expect(({} as Record<string, unknown>)['__proto__']).toBe(Object.prototype)
  })

  it('排序：date asc / provider asc / model asc / src asc', () => {
    const records = [
      owner('o-b', { p: 'pb', m: 'm1' }),
      owner('o-a', { p: 'pa', m: 'm2' }),
      owner('o-a2', { p: 'pa', m: 'm1' }),
      owner('o-sub', { p: 'pa', m: 'm1', src: 'subagent' }),
      msg(1, 'o-b', { d: '2026-12-02' }),
      msg(2, 'o-a', { d: '2026-12-02' }),
      msg(3, 'o-a2', { d: '2026-12-02' }),
      msg(4, 'o-sub', { d: '2026-12-02' }),
      msg(5, 'o-b', { d: '2026-12-01' }),
    ]
    const r = aggregateAnalysis(records, BASE, new Date())
    expect(r.statsRows.map((s) => `${s.date}|${s.provider}|${s.model}|${s.src}`)).toEqual([
      '2026-12-01|pb|m1|main',
      '2026-12-02|pa|m1|main',
      '2026-12-02|pa|m1|subagent',
      '2026-12-02|pa|m2|main',
      '2026-12-02|pb|m1|main',
    ])
  })

  it('去重 / 世代 / 过滤沿用现有语义（statsRows 与 totals 同步收窄）', () => {
    const dup = msg(1, 'o1')
    const records = [
      owner('o1'),
      dup,
      { ...dup }, // 同键重复 → 去重
      { ...msg(2, 'o1'), k: 'fkA:1:2' }, // 旧世代（当代为 2）
      { ...msg(3, 'o1'), k: 'fkA:2:3', th: 5, tc: 1 },
    ]
    const all = aggregateAnalysis(records as UsageLedgerRecord[], BASE, new Date())
    expect(all.statsRows).toHaveLength(1)
    // 去重保留 1 条 + 旧世代排除 → 2 条 m
    expect(all.statsRows[0]!.calls).toBe(2)
    expect(all.statsRows[0]!.thinkingChars).toBe(100 + 5)

    const thinkingOnly = aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, withThinking: true }, new Date())
    expect(thinkingOnly.statsRows).toHaveLength(1)
    expect(thinkingOnly.statsRows[0]!.calls).toBe(2)
    expect(thinkingOnly.statsRows[0]!.toolCalls).toBe(0)

    const mainOnly = aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, sources: ['subagent'] }, new Date())
    expect(mainOnly.statsRows).toEqual([])
  })
})
