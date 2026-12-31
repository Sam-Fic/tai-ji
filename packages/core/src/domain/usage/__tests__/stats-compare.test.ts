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
  seriesColor,
} from '../stats-compare'
import {
  MODEL_TIMELINE_FEATURES,
  buildModelTimeline,
  buildTimelineBuckets,
  rankInRangeModels,
} from '../stats-model-timeline'
import {
  TOOL_FAMILY_ORDER,
  buildBehaviorProfiles,
  fmtBehaviorPct,
  fmtBehaviorRatio,
  sortBehaviorProfiles,
  stdFromMoments,
  toolFamilyOf,
} from '../stats-behavior'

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

/**
 * stats-behavior 纯函数域单测：思考率（非空思考口径）、思考均长/标准差二阶矩合并、
 * 工具使用率与 Text 率互补、字符/Token 观测子集配对、工具偏好 Top3 与集中度、
 * 不可知 null 不产假 0、排序 null 恒末尾、跨卡同色与分类色板无重复。
 */

const behaviorRow = (over: Partial<UsageStatsRow> & Pick<UsageStatsRow, 'provider' | 'model'>): UsageStatsRow => ({
  date: '2026-12-20', src: 'main', calls: 0, durationMs: 0, thinkingChars: 0, thinkingCount: 0, toolCalls: 0,
  tools: [], input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0,
  thinkTurns: 0, thinkingCharsSq: 0, toolCallTurns: 0, toolErrors: 0,
  textCalls: 0, textChars: 0, textThinkChars: 0, textTokens: 0,
  replyTextOnly: 0, replyThinkOnly: 0, replyToolOnly: 0, replyThinkTool: 0, ...over,
})

const BEHAVIOR_RANGE = { start: '2026-12-01', end: '2026-12-31' }

describe('模型特征画像口径', () => {
  it('思考率用 thinkTurns（非空思考回复）而非 thinkingCount（空块不计），均长与总体标准差精确', () => {
    // 4 次回复，其中 2 次有非空思考（字符 100、300；平方和 10000+90000=100000），1 次空 thinking 块 tc=1 th=0，1 次未思考
    const profiles = buildBehaviorProfiles([
      behaviorRow({ provider: 'pa', model: 'm1', calls: 4, thinkTurns: 2, thinkingChars: 400, thinkingCharsSq: 100_000, thinkingCount: 3 }),
    ], BEHAVIOR_RANGE)
    const p = profiles[0]!
    expect(p.thinkRate).toBeCloseTo(0.5, 10)
    expect(p.blockThinkRate).toBeCloseTo(0.75, 10) // 块存在口径 3/4，含 1 个空 thinking 块
    expect(p.thinkAvgChars).toBe(200)
    expect(p.thinkStdChars).toBeCloseTo(100, 10) // sqrt(100000/2 - 200²) = 100
  })

  it('跨桶二阶矩合并标准差 = 原始样本直接计算的总体标准差', () => {
    const values = [10, 120, 300, 450]
    const mean = values.reduce((s, v) => s + v, 0) / values.length
    const expected = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length)
    const profiles = buildBehaviorProfiles([
      behaviorRow({ provider: 'pa', model: 'm1', date: '2026-12-10', calls: 2, thinkTurns: 2, thinkingChars: 130, thinkingCharsSq: 14_500 }),
      behaviorRow({ provider: 'pa', model: 'm1', date: '2026-12-11', calls: 2, thinkTurns: 2, thinkingChars: 750, thinkingCharsSq: 292_500 }),
    ], BEHAVIOR_RANGE)
    expect(profiles[0]!.thinkAvgChars).toBeCloseTo(mean, 10)
    expect(profiles[0]!.thinkStdChars).toBeCloseTo(expected, 8)
    expect(stdFromMoments(100, 10, 1)).toBeNull()
  })

  it('工具使用率 + Text 率 = 100%；并行工具数、错误率、缓存命中率与工具 Top3/集中度正确', () => {
    const p = buildBehaviorProfiles([
      behaviorRow({
        provider: 'pa', model: 'm1', calls: 10, toolCallTurns: 8,
        toolCalls: 20, toolErrors: 2,
        tools: [{ name: 'bash', count: 10 }, { name: 'read', count: 6 }, { name: 'edit', count: 3 }, { name: 'grep', count: 1 }],
        input: 200, cacheRead: 700, cacheWrite: 100,
      }),
    ], BEHAVIOR_RANGE)[0]!
    expect(p.toolTurnRate).toBeCloseTo(0.8)
    expect(p.textTurnRate).toBeCloseTo(0.2)
    expect(p.toolTurnRate! + p.textTurnRate!).toBeCloseTo(1)
    expect(p.toolsPerToolTurn).toBeCloseTo(2.5)
    expect(p.toolErrorRate).toBeCloseTo(0.1)
    expect(p.cacheHitRate).toBeCloseTo(0.7)
    expect(p.topToolShare).toBeCloseTo(0.5)
    expect(p.topTools.map((t) => t.name)).toEqual(['bash', 'read', 'edit'])
  })

  it('字符/Token 与思考/正文比只用配对观测子集（无 tx 记录的历史行不混进分母）', () => {
    // 观测子集：2 次回复，正文字符 400 + 思考 600，输出 token 250 → chars/token = 1000/250 = 4，思考/正文 = 1.5
    // 另有 3 次未观测回复（textCalls 未加）不应拉低比值
    const p = buildBehaviorProfiles([
      behaviorRow({
        provider: 'pa', model: 'm1', calls: 5,
        textCalls: 2, textChars: 400, textThinkChars: 600, textTokens: 250,
        output: 900,
      }),
    ], BEHAVIOR_RANGE)[0]!
    expect(p.charsPerToken).toBeCloseTo(4)
    expect(p.thinkTextRatio).toBeCloseTo(1.5)
  })

  it('无样本 / 分母为 0 时全给 null（不产假 0），格式化输出 —', () => {
    expect(buildBehaviorProfiles([behaviorRow({ provider: 'pa', model: 'm1', calls: 0 })], BEHAVIOR_RANGE)).toEqual([])

    const q = buildBehaviorProfiles([
      behaviorRow({ provider: 'pa', model: 'm1', calls: 3, thinkTurns: 0, toolCallTurns: 0, toolCalls: 0, textCalls: 0 }),
    ], BEHAVIOR_RANGE)[0]!
    expect(q.thinkRate).toBe(0) // 思考率分母 = calls = 3，真 0 就是 0%
    expect(q.thinkAvgChars).toBeNull()
    expect(q.thinkStdChars).toBeNull()
    expect(q.toolTurnRate).toBe(0)
    expect(q.textTurnRate).toBe(1)
    expect(q.charsPerToken).toBeNull()
    expect(q.toolErrorRate).toBeNull()
    expect(q.topToolShare).toBeNull()
    expect(fmtBehaviorPct(q.charsPerToken === null ? null : 0.5)).toBe('—')
    expect(fmtBehaviorRatio(null)).toBe('—')
    expect(fmtBehaviorPct(0.625, 1)).toBe('62.5%')
  })

  it('区间过滤、selectedModels 过滤、排序 null 恒末尾、颜色前 12 个不重复且不受排序影响', () => {
    const rows = [
      behaviorRow({ provider: 'pa', model: 'b', date: '2026-12-05', calls: 10, thinkTurns: 5 }),
      behaviorRow({ provider: 'pa', model: 'a', date: '2026-12-05', calls: 5, thinkTurns: 0, toolCallTurns: 5, textCalls: 0 }),
      behaviorRow({ provider: 'pa', model: 'out', date: '2026-11-30', calls: 100 }),
    ]
    const all = buildBehaviorProfiles(rows, BEHAVIOR_RANGE, undefined, 'charsPerToken', 'desc')
    expect(all.map((p) => p.key)).toEqual(['pa/a', 'pa/b']) // 两个 charsPerToken 都 null → key 升序
    expect(all[0]!.color).toBe('var(--chart-c1)')
    expect(all[1]!.color).toBe('var(--chart-c2)')

    // null 恒排末尾：用 thinkAvgChars，a 无思考为 null，b 有思考应排前
    const sorted = sortBehaviorProfiles(buildBehaviorProfiles(rows, BEHAVIOR_RANGE), 'thinkAvgChars', 'asc')
    expect(sorted.map((p) => p.key)).toEqual(['pa/b', 'pa/a'])
    // 排序后模型颜色保持不变（pa/b 目录顺序第 2 → c2）
    expect(sorted[0]!.color).toBe('var(--chart-c2)')

    const filtered = buildBehaviorProfiles(rows, BEHAVIOR_RANGE, new Set(['pa/b']))
    expect(filtered.map((p) => p.key)).toEqual(['pa/b'])
    // 过滤后模型颜色不变（pa/b 仍是目录第 2 的 c2，而非子集第 1 的 c1）
    expect(filtered[0]!.color).toBe('var(--chart-c2)')

    // 分类色板 12 色全不同且不使用灰阶旧色
    expect(new Set(STATS_SERIES_COLORS).size).toBe(12)
    expect(STATS_SERIES_COLORS.every((c) => c.startsWith('var(--chart-c'))).toBe(true)
  })

  it('zcode 来源思考文本与历史工具标记不可观测：比率指标给 null 不产假 0，工具偏好/缓存仍给值', () => {
    const rows = [
      behaviorRow({ src: 'zcode', provider: 'z', model: '(unknown)', calls: 10, thinkTurns: 0, thinkingCount: 0, toolCallTurns: 0, toolCalls: 5, toolErrors: 1, tools: [{ name: 'read', count: 5 }], cacheRead: 50, input: 50 }),
      behaviorRow({ src: 'main', provider: 'z', model: 'pi-m', calls: 4, thinkTurns: 3, thinkingChars: 300, thinkingCharsSq: 30_000, toolCallTurns: 2 }),
      // zcode 行混进同一模型键时也不进入 pi 比率分母
      behaviorRow({ src: 'zcode', provider: 'z', model: 'pi-m', calls: 6, thinkTurns: 0, thinkingCount: 0, toolCallTurns: 0 }),
    ]
    const profiles = buildBehaviorProfiles(rows, BEHAVIOR_RANGE)
    const zOnly = profiles.find((p) => p.key === 'z/(unknown)')!
    expect(zOnly.thinkRate).toBeNull()
    expect(zOnly.toolTurnRate).toBeNull()
    expect(zOnly.textTurnRate).toBeNull()
    expect(zOnly.toolsPerToolTurn).toBeNull()
    expect(zOnly.toolErrorRate).toBeCloseTo(0.2)
    expect(zOnly.topTools[0]!.name).toBe('read')
    // 四象限与功能族同口径：zcode 行不计入（纯 zcode 模型给 null / 空数组）
    expect(zOnly.replyQuadrants).toBeNull()
    expect(zOnly.toolFamilies).toEqual([])
    expect(zOnly.delegateRate).toBeNull()

    const mixed = profiles.find((p) => p.key === 'z/pi-m')!
    expect(mixed.thinkRate).toBeCloseTo(3 / 4) // 分母只含非 zcode 的 4 次回复，不是 10 次
  })
})

describe('回复形态四象限 / 工具功能族 / 思考 CV 指纹', () => {
  it('toolFamilyOf 按优先级裁决（委派>联网>规划>执行>改码>探查），词表外归 other', () => {
    expect(toolFamilyOf('bash')).toBe('exec')
    expect(toolFamilyOf('read')).toBe('explore')
    expect(toolFamilyOf('grep')).toBe('explore')
    expect(toolFamilyOf('edit')).toBe('edit')
    expect(toolFamilyOf('write')).toBe('edit')
    expect(toolFamilyOf('apply_patch')).toBe('edit')
    expect(toolFamilyOf('web_search')).toBe('web') // 联网在探查前（search 也是探查词）
    expect(toolFamilyOf('web_fetch')).toBe('web')
    expect(toolFamilyOf('subagent_start')).toBe('delegate')
    expect(toolFamilyOf('workflow_run')).toBe('delegate') // workflow 优先于 run(exec)
    expect(toolFamilyOf('todo')).toBe('plan')
    expect(toolFamilyOf('todo_write')).toBe('plan') // 规划在改码前（write 也是改码词）
    expect(toolFamilyOf('codemode')).toBe('other')
    expect(toolFamilyOf('ask_user')).toBe('other')
    expect(toolFamilyOf('totally_unknown')).toBe('other')
    expect(toolFamilyOf('Web_Search')).toBe('web') // 大小写不敏感
    expect(TOOL_FAMILY_ORDER).toEqual(['explore', 'edit', 'exec', 'web', 'delegate', 'plan', 'other'])
  })

  it('四象限：互斥四类占比和为 1；zcode 行不进分母；纯 zcode 为 null', () => {
    const p = buildBehaviorProfiles([
      behaviorRow({
        provider: 'pa', model: 'm1', calls: 10, thinkTurns: 6, toolCallTurns: 6,
        replyTextOnly: 2, replyThinkOnly: 2, replyToolOnly: 2, replyThinkTool: 4,
      }),
    ], BEHAVIOR_RANGE)[0]!
    expect(p.replyQuadrants).toEqual({ textOnly: 0.2, thinkOnly: 0.2, toolOnly: 0.2, thinkTool: 0.4 })
    const q = p.replyQuadrants!
    expect(q.textOnly + q.thinkOnly + q.toolOnly + q.thinkTool).toBeCloseTo(1)

    // 混入 zcode 行：其四象限计数不进占比（分母只含非 zcode 的 4 次回复）
    const mixed = buildBehaviorProfiles([
      behaviorRow({ provider: 'z', model: 'm', src: 'zcode', calls: 10, replyTextOnly: 10 }),
      behaviorRow({ provider: 'z', model: 'm', calls: 4, thinkTurns: 2, toolCallTurns: 2, replyTextOnly: 1, replyThinkOnly: 1, replyToolOnly: 1, replyThinkTool: 1 }),
    ], BEHAVIOR_RANGE).find((x) => x.key === 'z/m')!
    expect(mixed.replyQuadrants).toEqual({ textOnly: 0.25, thinkOnly: 0.25, toolOnly: 0.25, thinkTool: 0.25 })

    const zOnly = buildBehaviorProfiles([
      behaviorRow({ provider: 'z', model: 'solo', src: 'zcode', calls: 8, replyTextOnly: 8 }),
    ], BEHAVIOR_RANGE)[0]!
    expect(zOnly.replyQuadrants).toBeNull()
  })

  it('工具族：按 TOOL_FAMILY_ORDER 过滤零并 share 正确，读:写比 / 委派率派生；无工具为 []/null', () => {
    const p = buildBehaviorProfiles([
      behaviorRow({
        provider: 'pa', model: 'm1', calls: 6,
        tools: [
          { name: 'read', count: 4 }, { name: 'bash', count: 2 }, { name: 'edit', count: 2 },
          { name: 'web_search', count: 1 }, { name: 'subagent_start', count: 1 },
          { name: 'todo_write', count: 1 }, { name: 'codemode', count: 1 },
        ],
      }),
    ], BEHAVIOR_RANGE)[0]!
    // 探查 4 / 改码 2 / 执行 2 / 联网 1 / 委派 1 / 规划 1 / 其他 1，共 12 次工具调用
    expect(p.toolFamilies.map((f) => f.family)).toEqual(['explore', 'edit', 'exec', 'web', 'delegate', 'plan', 'other'])
    expect(p.toolFamilies.map((f) => f.count)).toEqual([4, 2, 2, 1, 1, 1, 1])
    expect(p.toolFamilies.every((f) => Math.abs(f.share - f.count / 12) < 1e-12)).toBe(true)
    expect(p.readWriteRatio).toBeCloseTo(2)
    expect(p.delegateRate).toBeCloseTo(1 / 12)

    const noTools = buildBehaviorProfiles([behaviorRow({ provider: 'pa', model: 'm2', calls: 3 })], BEHAVIOR_RANGE)[0]!
    expect(noTools.toolFamilies).toEqual([])
    expect(noTools.readWriteRatio).toBeNull()
    expect(noTools.delegateRate).toBeNull()

    // 只有探查族（无改码调用）→ 读:写比不可知为 null；委派 0 是真 0 不是 null
    const exploreOnly = buildBehaviorProfiles([behaviorRow({ provider: 'pa', model: 'm3', calls: 2, tools: [{ name: 'grep', count: 3 }] })], BEHAVIOR_RANGE)[0]!
    expect(exploreOnly.toolFamilies.map((f) => f.family)).toEqual(['explore'])
    expect(exploreOnly.readWriteRatio).toBeNull()
    expect(exploreOnly.delegateRate).toBeCloseTo(0)
  })

  it('思考 CV = 标准差 ÷ 均长；单样本不可知为 null；等值样本为 0', () => {
    const p = buildBehaviorProfiles([
      behaviorRow({ provider: 'pa', model: 'm1', calls: 2, thinkTurns: 2, thinkingChars: 400, thinkingCharsSq: 100_000 }),
    ], BEHAVIOR_RANGE)[0]!
    expect(p.thinkAvgChars).toBe(200)
    expect(p.thinkStdChars).toBe(100)
    expect(p.thinkCv).toBeCloseTo(0.5)

    const single = buildBehaviorProfiles([
      behaviorRow({ provider: 'pa', model: 'm2', calls: 1, thinkTurns: 1, thinkingChars: 50, thinkingCharsSq: 2_500 }),
    ], BEHAVIOR_RANGE)[0]!
    expect(single.thinkStdChars).toBeNull()
    expect(single.thinkCv).toBeNull()

    const flat = buildBehaviorProfiles([
      behaviorRow({ provider: 'pa', model: 'm3', calls: 2, thinkTurns: 2, thinkingChars: 200, thinkingCharsSq: 20_000 }),
    ], BEHAVIOR_RANGE)[0]!
    expect(flat.thinkStdChars).toBe(0)
    expect(flat.thinkCv).toBe(0)
  })
})

describe('单模型特征趋势（stats-model-timeline）', () => {
  const TL_RANGE = { start: '2026-12-01', end: '2026-12-03' }

  it('时间桶划分：日桶逐日；周桶周一起始且区间边缘裁剪；月桶自然月', () => {
    expect(buildTimelineBuckets('2026-12-01', '2026-12-03', 'day').map((b) => b.key)).toEqual([
      '2026-12-01', '2026-12-02', '2026-12-03',
    ])

    // 2026-12-02 是周三 → 周一为 11-30；跨周 12-07、12-14
    const weeks = buildTimelineBuckets('2026-12-02', '2026-12-15', 'week')
    expect(weeks.map((b) => b.key)).toEqual(['2026-11-30', '2026-12-07', '2026-12-14'])
    expect(weeks[0]).toMatchObject({ start: '2026-12-02', end: '2026-12-06' })
    expect(weeks[1]).toMatchObject({ start: '2026-12-07', end: '2026-12-13' })
    expect(weeks[2]).toMatchObject({ start: '2026-12-14', end: '2026-12-15' })

    const months = buildTimelineBuckets('2026-11-20', '2026-12-10', 'month')
    expect(months.map((b) => b.key)).toEqual(['2026-11-01', '2026-12-01'])
    expect(months[0]).toMatchObject({ start: '2026-11-20', end: '2026-11-30', label: '2026-11' })
    expect(months[1]).toMatchObject({ start: '2026-12-01', end: '2026-12-10', label: '2026-12' })
  })

  it('用量特征桶内累加；行为特征逐桶重算；无样本桶用量 0 / 行为 null', () => {
    const rows = [
      behaviorRow({
        provider: 'pa', model: 'm1', date: '2026-12-01', calls: 4, durationMs: 4000,
        thinkTurns: 2, toolCallTurns: 3, toolCalls: 6, input: 100, output: 50, cacheRead: 50,
        costUSD: 0.4, tools: [{ name: 'bash', count: 3 }, { name: 'read', count: 1 }, { name: 'subagent_start', count: 2 }],
      }),
      behaviorRow({
        provider: 'pa', model: 'm1', date: '2026-12-03', calls: 2, durationMs: 2000,
        thinkTurns: 0, toolCallTurns: 1, toolCalls: 2, input: 100, output: 50, costUSD: 0.1,
        tools: [{ name: 'edit', count: 2 }],
      }),
      behaviorRow({ provider: 'pb', model: 'm2', date: '2026-12-01', calls: 99, durationMs: 9900 }),
    ]
    const result = buildModelTimeline(rows, {
      modelKey: 'pa/m1', ...TL_RANGE, granularity: 'day',
      features: ['calls', 'tokens', 'duration', 'toolCalls', 'thinkingChars', 'cost', 'thinkRate', 'toolTurnRate', 'textTurnRate', 'delegateRate'],
    })
    expect(result.buckets.map((b) => b.key)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    const byFeature = new Map(result.series.map((s) => [s.feature, s.values]))
    expect(byFeature.get('calls')).toEqual([4, 0, 2])
    expect(byFeature.get('tokens')).toEqual([200, 0, 150])
    expect(byFeature.get('duration')).toEqual([4000, 0, 2000])
    expect(byFeature.get('toolCalls')).toEqual([6, 0, 2])
    expect(byFeature.get('thinkingChars')).toEqual([0, 0, 0])
    expect(byFeature.get('cost')).toEqual([0.4, 0, 0.1])
    expect(byFeature.get('thinkRate')![0]).toBeCloseTo(0.5)
    expect(byFeature.get('thinkRate')![1]).toBeNull()
    expect(byFeature.get('thinkRate')![2]).toBe(0)
    expect(byFeature.get('toolTurnRate')![0]).toBeCloseTo(0.75)
    expect(byFeature.get('textTurnRate')![0]).toBeCloseTo(0.25)
    expect(byFeature.get('delegateRate')![0]).toBeCloseTo(2 / 6)
  })

  it('只统计目标模型；特征按传入顺序输出且颜色按特征固定序（勾选变化不改色）', () => {
    const rows = [
      behaviorRow({ provider: 'pa', model: 'm1', date: '2026-12-01', calls: 4 }),
      behaviorRow({ provider: 'pb', model: 'm2', date: '2026-12-01', calls: 99 }),
    ]
    const result = buildModelTimeline(rows, {
      modelKey: 'pa/m1', ...TL_RANGE, granularity: 'day', features: ['thinkRate', 'calls'],
    })
    expect(result.series.map((s) => s.feature)).toEqual(['thinkRate', 'calls'])
    expect(result.series[0]!.color).toBe(seriesColor(MODEL_TIMELINE_FEATURES.indexOf('thinkRate')))
    expect(result.series[1]!.color).toBe(seriesColor(MODEL_TIMELINE_FEATURES.indexOf('calls')))
    expect(result.series[1]!.values[0]).toBe(4)
  })

  it('zcode 行：用量照常累加，行为率因无观测样本为 null', () => {
    const zrows = [behaviorRow({ provider: 'pz', model: 'zm', date: '2026-12-01', src: 'zcode', calls: 3, thinkTurns: 0, toolCallTurns: 0 })]
    const result = buildModelTimeline(zrows, {
      modelKey: 'pz/zm', ...TL_RANGE, granularity: 'day', features: ['calls', 'thinkRate', 'toolTurnRate'],
    })
    expect(result.series[0]!.values).toEqual([3, 0, 0])
    expect(result.series[1]!.values).toEqual([null, null, null])
    expect(result.series[2]!.values).toEqual([null, null, null])
  })

  it('区间模型排名：按区间内调用次数降序，并列按模型键升序，只收 calls>0', () => {
    const ranked = rankInRangeModels([
      behaviorRow({ provider: 'pb', model: 'm1', date: '2026-12-01', calls: 2 }),
      behaviorRow({ provider: 'pa', model: 'm1', date: '2026-12-01', calls: 2 }),
      behaviorRow({ provider: 'pc', model: 'm3', date: '2026-12-01', calls: 5 }),
      behaviorRow({ provider: 'pd', model: 'm4', date: '2026-12-01', calls: 0 }),
      behaviorRow({ provider: 'pe', model: 'm5', date: '2026-11-01', calls: 99 }),
    ], '2026-12-01', '2026-12-03')
    expect(ranked.map((m) => m.key)).toEqual(['pc/m3', 'pa/m1', 'pb/m1'])
  })
})
