/**
 * stats-compare 纯函数域单测：口径（Token 总量 / 思考字符 / 模型键）、区间与模型过滤、
 * 三维度序列、热力分级、排序、CSV、三态、格式化。
 */

import { describe, expect, it } from 'vitest'
import type { UsageStatsRow } from '@taiji/shared'
import {
  addStatsRowToTotals,
  addDaysISO,
  aggregateStatsTotals,
  bucketLevel,
  buildComparison,
  buildHeatmap,
  buildStatsCsv,
  clampRange,
  computeDeltaText,
  csvEscape,
  datesInRange,
  defaultModelKeys,
  defaultRange,
  emptyStatsTotals,
  fmtDuration,
  fmtDurationCompact,
  fmtIntCompact,
  listModelCatalog,
  metricValue,
  modelKeyOf,
  previousRange,
  providerSelectionState,
  pruneSelectedDates,
  rankModelKeys,
  recentThreeDates,
  seriesKey,
  sortSeriesForTable,
  statsCsvFilename,
  toolDisplayName,
  valueAt,
  weekdayShort,
  HEATMAP_DAYS,
  STATS_SERIES_COLORS,
} from '../stats-compare'

const row = (over: Partial<UsageStatsRow> & Pick<UsageStatsRow, 'date' | 'provider' | 'model'>): UsageStatsRow => ({
  src: 'main', calls: 1, durationMs: 1000, thinkingChars: 10, thinkingCount: 1, toolCalls: 0, tools: [],
  input: 100, output: 10, cacheRead: 50, cacheWrite: 5, costUSD: 0,
  thinkTurns: 1, thinkingCharsSq: 100, toolCallTurns: 0, toolErrors: 0,
  textCalls: 1, textChars: 20, textThinkChars: 10, textTokens: 10,
  replyTextOnly: 0, replyThinkOnly: 0, replyToolOnly: 0, replyThinkTool: 0, ...over,
})

const ROWS: UsageStatsRow[] = [
  row({ date: '2026-12-10', provider: 'pb', model: 'm1', calls: 3, durationMs: 3000, input: 300, toolCalls: 2, tools: [{ name: 'read', count: 2 }] }),
  row({ date: '2026-12-11', provider: 'pa', model: 'm2', calls: 5, durationMs: 5000, thinkingChars: 0, thinkingCount: 0 }),
  row({ date: '2026-12-11', provider: 'pa', model: 'm1', calls: 1, durationMs: 1000 }),
  row({ date: '2026-12-12', provider: 'pb', model: 'm1', calls: 2, durationMs: 2000, toolCalls: 1, tools: [{ name: 'bash', count: 1 }] }),
  row({ date: '2026-12-12', provider: 'pa', model: 'm2', calls: 4, durationMs: 4000, src: 'subagent', toolCalls: 3, tools: [{ name: 'grep', count: 3 }] }),
]

const TODAY = '2026-12-12'
const ALL: Set<string> = new Set(['pa/m1', 'pa/m2', 'pb/m1'])

describe('口径', () => {
  it('modelKeyOf = provider/model', () => {
    expect(modelKeyOf({ provider: 'pa', model: 'm1' })).toBe('pa/m1')
  })

  it('token 总量 = input+output+cacheRead+cacheWrite；thinking = 字符数', () => {
    const t = aggregateStatsTotals(ROWS, '2026-12-10', '2026-12-12', ALL)
    expect(metricValue(t, 'tokens')).toBe(t.input + t.output + t.cacheRead + t.cacheWrite)
    expect(metricValue(t, 'thinking')).toBe(t.thinkingChars)
    expect(metricValue(t, 'duration')).toBe(t.durationMs)
    expect(metricValue(t, 'calls')).toBe(t.calls)
    expect(metricValue(t, 'tools')).toBe(t.toolCalls)
  })

  it('tools 用无原型对象承载，__proto__ 作工具名不污染原型', () => {
    const t = emptyStatsTotals()
    addStatsRowToTotals(t, row({ date: '2026-12-10', provider: 'p', model: 'm', tools: [{ name: '__proto__', count: 2 }, { name: 'read', count: 1 }] }))
    expect(Object.hasOwn(t.tools, '__proto__')).toBe(true)
    expect(t.tools['__proto__']).toBe(2)
    expect(({} as Record<string, unknown>)['__proto__']).toBe(Object.prototype)
  })
})

describe('区间与模型过滤', () => {
  it('未传 selectedModels = 全部；空 Set = 零值', () => {
    expect(aggregateStatsTotals(ROWS, '2026-12-10', '2026-12-12').calls).toBe(15)
    expect(aggregateStatsTotals(ROWS, '2026-12-10', '2026-12-12', new Set()).calls).toBe(0)
  })

  it('区间闭包 + 模型子集', () => {
    expect(aggregateStatsTotals(ROWS, '2026-12-11', '2026-12-11', ALL).calls).toBe(6)
    expect(aggregateStatsTotals(ROWS, '2026-12-10', '2026-12-12', new Set(['pa/m2'])).calls).toBe(9)
    expect(aggregateStatsTotals(ROWS, '2026-12-10', '2026-12-12', new Set(['pa/m2'])).toolCalls).toBe(3)
  })

  it('目录按 provider / 模型升序', () => {
    const c = listModelCatalog(ROWS)
    expect(c.providers).toEqual(['pa', 'pb'])
    expect(c.modelsByProvider.get('pa')).toEqual(['m1', 'm2'])
    expect(c.keys).toEqual(['pa/m1', 'pa/m2', 'pb/m1'])
  })

  it('默认模型 = 默认区间内调用 Top N（并列按目录顺序）', () => {
    expect([...defaultModelKeys(ROWS, TODAY)]).toEqual(['pa/m2', 'pb/m1'])
    expect([...defaultModelKeys(ROWS, TODAY, 1)]).toEqual(['pa/m2'])
    expect([...defaultModelKeys([], TODAY)]).toEqual([])
    expect(rankModelKeys(ROWS, '2026-12-11', '2026-12-11')).toEqual(['pa/m2', 'pa/m1'])
  })

  it('Provider 三态', () => {
    expect(providerSelectionState(['pa/m1', 'pa/m2'], undefined)).toBe('all')
    expect(providerSelectionState(['pa/m1', 'pa/m2'], new Set(['pa/m1', 'pa/m2']))).toBe('all')
    expect(providerSelectionState(['pa/m1', 'pa/m2'], new Set(['pa/m1']))).toBe('mixed')
    expect(providerSelectionState(['pa/m1', 'pa/m2'], new Set(['pb/m1']))).toBe('none')
    expect(providerSelectionState([], new Set())).toBe('none')
  })
})

describe('序列构造', () => {
  const base = { start: '2026-12-10', end: '2026-12-12', dimension: 'model' as const, selectedModels: ALL }

  it('model 维度：目录顺序、颜色按索引循环、hidden 不改变集合', () => {
    const c = buildComparison(ROWS, { ...base, hidden: new Set(['model:pa/m2']) }, 'calls')
    expect(c.series.map((s) => s.id)).toEqual(['pa/m1', 'pa/m2', 'pb/m1'])
    expect(c.xDates).toEqual(['2026-12-10', '2026-12-11', '2026-12-12'])
    expect(c.series[0]!.color).toBe('var(--chart-c1)')
    expect(c.series[1]!.color).toBe('var(--chart-c2)')
    expect(c.series.map((s) => s.hidden)).toEqual([false, true, false])
    expect(seriesKey(c.series[0]!)).toBe('model:pa/m1')
    expect(c.series[0]!.sub).toBe('pa')
    expect(valueAt(c.series[0]!, '2026-12-11', 'calls')).toBe(1)
    expect(valueAt(c.series[0]!, '2026-12-10', 'calls')).toBe(0)
  })

  it('provider 维度：provider 名升序，sub 为空', () => {
    const c = buildComparison(ROWS, { ...base, dimension: 'provider' }, 'duration')
    expect(c.series.map((s) => s.id)).toEqual(['pa', 'pb'])
    expect(c.series[0]!.totals.durationMs).toBe(10_000)
    expect(c.series[1]!.sub).toBe('')
  })

  it('date 维度：选中日期升序；空 = 区间全部日期', () => {
    const c = buildComparison(ROWS, { ...base, dimension: 'date', selectedDates: ['2026-12-12', '2026-12-10'] }, 'tokens')
    expect(c.series.map((s) => s.id)).toEqual(['2026-12-10', '2026-12-12'])
    expect(c.xDates).toEqual(['2026-12-10', '2026-12-12'])
    expect(c.series[0]!.label).toBe('12-10')
    const all = buildComparison(ROWS, { ...base, dimension: 'date' }, 'tokens')
    expect(all.series).toHaveLength(3)
  })

  it('selectedModels 收窄序列集合', () => {
    const c = buildComparison(ROWS, { ...base, selectedModels: new Set(['pb/m1']) }, 'calls')
    expect(c.series.map((s) => s.id)).toEqual(['pb/m1'])
    expect(c.series[0]!.totals.calls).toBe(5)
  })

  it('颜色超过调色板长度时循环', () => {
    const many = Array.from({ length: 14 }, (_, i) => row({ date: '2026-12-10', provider: 'p', model: `m${String(i).padStart(2, '0')}` }))
    const c = buildComparison(many, { ...base, selectedModels: undefined }, 'calls')
    expect(c.series).toHaveLength(14)
    expect(c.series[12]!.color).toBe(c.series[0]!.color)
    expect(c.series[13]!.color).toBe(c.series[1]!.color)
    expect(new Set(STATS_SERIES_COLORS).size).toBe(STATS_SERIES_COLORS.length)
  })
})

describe('热力与排序', () => {
  it('近 84 天各日 calls；窗口外不计', () => {
    const h = buildHeatmap([...ROWS, row({ date: '2026-01-01', provider: 'x', model: 'y', calls: 99 })], TODAY)
    expect(h).toHaveLength(HEATMAP_DAYS)
    expect(h[0]!.date).toBe('2026-09-20')
    expect(h.find((d) => d.date === '2026-12-11')!.calls).toBe(6)
    expect(h.find((d) => d.date === '2026-12-12')!.calls).toBe(6)
    expect(h.every((d) => d.date !== '2026-01-01')).toBe(true)
  })

  it('bucketLevel 边界', () => {
    expect(bucketLevel(0, 10)).toBe(0)
    expect(bucketLevel(1, 0)).toBe(0)
    expect(bucketLevel(2.5, 10)).toBe(1)
    expect(bucketLevel(2.6, 10)).toBe(2)
    expect(bucketLevel(5, 10)).toBe(2)
    expect(bucketLevel(7.5, 10)).toBe(3)
    expect(bucketLevel(10, 10)).toBe(4)
  })

  it('sortSeriesForTable：desc / asc，并列按原顺序', () => {
    const c = buildComparison(ROWS, { start: '2026-12-10', end: '2026-12-12', dimension: 'model', selectedModels: ALL }, 'calls')
    // calls: pa/m2=9, pb/m1=5, pa/m1=1；平均耗时全为 1000ms/次 → 并列保持原序
    expect(sortSeriesForTable(c.series, 'calls', 'desc').map((s) => s.id)).toEqual(['pa/m2', 'pb/m1', 'pa/m1'])
    expect(sortSeriesForTable(c.series, 'calls', 'asc').map((s) => s.id)).toEqual(['pa/m1', 'pb/m1', 'pa/m2'])
    expect(sortSeriesForTable(c.series, 'avgDuration', 'desc').map((s) => s.id)).toEqual(['pa/m1', 'pa/m2', 'pb/m1'])
    // tokens: pa/m1=165, pa/m2=330, pb/m1=330 → 330 并列按目录序（pa/m2 先）
    expect(sortSeriesForTable(c.series, 'tokens', 'asc').map((s) => s.id)).toEqual(['pa/m1', 'pa/m2', 'pb/m1'])
  })
})

describe('CSV', () => {
  it('BOM + 表头 + 列值 + 转义', () => {
    const c = buildComparison(ROWS, { start: '2026-12-10', end: '2026-12-12', dimension: 'model', selectedModels: ALL }, 'calls')
    const csv = buildStatsCsv(c.series, 'calls')
    expect(csv.startsWith('\uFEFF')).toBe(true)
    const lines = csv.slice(1).split('\r\n')
    expect(lines[0]).toBe('对象,类型,调用次数,总耗时(秒),平均耗时(秒),思考字符,工具调用,输入 Token,输出 Token,缓存 Token,Token 总量')
    // pa/m1: 1 call/1000ms; pa/m2: 5+4 calls/9000ms/3 tools; pb/m1: 3+2 calls/5000ms/3 tools
    expect(lines[1]).toBe('m1,模型,1,1.0,1.00,10,0,100,10,55,165')
    expect(lines[2]).toBe('m2,模型,9,9.0,1.00,10,3,200,20,110,330')
    expect(lines[3]).toBe('m1,模型,5,5.0,1.00,20,3,400,20,110,530')
    expect(lines.at(-1)).toBe('')
    expect(statsCsvFilename('2026-12-10', '2026-12-12')).toBe('taiji-stats-2026-12-10_2026-12-12.csv')
    expect(csvEscape('a,b')).toBe('"a,b"')
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""')
    expect(csvEscape('plain')).toBe('plain')
  })
})

describe('日期工具与格式化', () => {
  it('addDaysISO / datesInRange / clamp / prune', () => {
    expect(addDaysISO('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDaysISO('2026-03-01', -1)).toBe('2026-02-28')
    expect(datesInRange('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'])
    expect(datesInRange('2026-12-02', '2026-12-01')).toEqual([])
    expect(clampRange('2026-12-01', '2026-12-05', '2026-12-03', '2026-12-31')).toEqual({ start: '2026-12-03', end: '2026-12-05' })
    expect(pruneSelectedDates(['2026-12-01', '2026-12-03'], '2026-12-02', '2026-12-12')).toEqual(['2026-12-03'])
    expect(recentThreeDates('2026-12-01', '2026-12-05')).toEqual(['2026-12-03', '2026-12-04', '2026-12-05'])
    expect(defaultRange(TODAY)).toEqual({ start: '2026-11-29', end: TODAY })
  })

  it('环比区间紧邻其前且等长；delta 文案', () => {
    expect(previousRange('2026-12-10', '2026-12-12')).toEqual({ start: '2026-12-07', end: '2026-12-09' })
    expect(computeDeltaText(10, 0)).toBe('new')
    expect(computeDeltaText(0, 0)).toBeNull()
    expect(computeDeltaText(12, 10)).toBe('+20%')
    expect(computeDeltaText(8, 10)).toBe('-20%')
    expect(computeDeltaText(10.1, 10)).toBe('+1%')
  })

  it('格式化：整数 / 耗时 / compact', () => {
    expect(fmtIntCompact(12_345)).toBe('12.3K')
    expect(fmtIntCompact(1_234_567)).toBe('1.2M')
    expect(fmtIntCompact(999)).toBe('999')
    expect(fmtIntCompact(1500)).toBe('1.5K')
    expect(fmtDuration(1500)).toBe('1.5s')
    expect(fmtDurationCompact(500)).toBe('500ms')
    expect(fmtDurationCompact(61_000)).toBe('1m1s')
    expect(fmtDurationCompact(3_660_000)).toBe('1h1m')
    expect(weekdayShort('2026-12-14')).toBe('周一')
  })

  it('工具名映射：已知中文名，未知回退原名', () => {
    expect(toolDisplayName('bash')).toBe('执行命令')
    expect(toolDisplayName('read')).toBe('读文件')
    expect(toolDisplayName('mcp__foo__bar')).toBe('mcp__foo__bar')
    expect(toolDisplayName('__proto__')).toBe('__proto__')
  })
})
