#!/usr/bin/env npx tsx
/**
 * 统计页重构 · 对比纯函数域探针：确定性 statsRows 驱动 core `stats-compare`，断言
 * Provider 三态 / 区间与模型过滤 / 默认模型 / 序列顺序与配色 / 指标值 / 排序 / CSV（BOM、列、转义、
 * 文件名）/ 热力分级 / 格式化 / 日期工具 / 环比 / 空状态。
 *
 * 末行打印 `stats-compare-ok`，失败 exit 1。运行：npx tsx scripts/probes/statistic-page/stats-compare-math.mjs
 */
const mod = await import('../../../packages/core/src/domain/usage/stats-compare.ts')
const {
  DEFAULT_RANGE_DAYS,
  HEATMAP_DAYS,
  STATS_CSV_BOM,
  STATS_SERIES_COLORS,
  activeDaysOf,
  addDaysISO,
  aggregateStatsTotals,
  buildComparison,
  buildHeatmap,
  buildStatsCsv,
  bucketLevel,
  clampRange,
  cnDate,
  computeDeltaText,
  csvEscape,
  dailyAvgCalls,
  datesInRange,
  defaultModelKeys,
  defaultRange,
  emptyStatsTotals,
  fmtChars,
  fmtCharsCompact,
  fmtDuration,
  fmtDurationCompact,
  fmtInt,
  fmtIntCompact,
  fmtTokens,
  fmtTokensCompact,
  listModelCatalog,
  metricValue,
  modelColorMap,
  modelKeyOf,
  previousRange,
  providerSelectionState,
  pruneSelectedDates,
  rangeDays,
  recentThreeDates,
  seriesKey,
  shortDate,
  sortSeriesForTable,
  statsCsvFilename,
  tokenTotal,
  toolDisplayName,
  valueAt,
  weekdayShort,
} = mod

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`ok   ${name}`)
  else {
    console.log(`FAIL ${name}${detail !== '' ? ` -- ${JSON.stringify(detail)}` : ''}`)
    failures++
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ── 夹具：两 provider / 三模型 / 默认区间内外 ───────────────────────────────
const TODAY = '2026-12-18'
const D = (n) => addDaysISO(TODAY, -n)
const row = (o) => ({
  src: 'main', calls: 0, durationMs: 0, thinkingChars: 0, thinkingCount: 0, toolCalls: 0, tools: [],
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0,
  replyTextOnly: 0, replyThinkOnly: 0, replyToolOnly: 0, replyThinkTool: 0, ...o,
})
const ROWS = [
  row({ date: D(0), provider: 'pa', model: 'm1', calls: 5, durationMs: 5000, thinkingChars: 300, thinkingCount: 2, toolCalls: 3, tools: [{ name: 'bash', count: 2 }, { name: 'read', count: 1 }], input: 1000, output: 100, cacheRead: 500, cacheWrite: 50 }),
  row({ date: D(1), provider: 'pa', model: 'm1', calls: 2, durationMs: 2000, input: 400, output: 40, cacheRead: 100 }),
  row({ date: D(20), provider: 'pa', model: 'm1', calls: 50, durationMs: 9000 }),
  row({ date: D(0), provider: 'pb', model: 'm1', calls: 3, durationMs: 3000, toolCalls: 1, tools: [{ name: 'grep', count: 1 }], input: 300, output: 30 }),
  row({ date: D(2), provider: 'pa', model: 'm2', calls: 1, durationMs: 1000 }),
]
const TOP2 = new Set(['pa/m1', 'pb/m1'])
const range = defaultRange(TODAY)

// ── 目录 / 模型键 / Provider 三态 ──────────────────────────────────────────
check('modelKeyOf = provider/model', modelKeyOf({ provider: 'pa', model: 'm1' }) === 'pa/m1')
const catalog = listModelCatalog(ROWS)
check('目录 provider 升序 + 模型升序', eq(catalog.providers, ['pa', 'pb']) && eq(catalog.keys, ['pa/m1', 'pa/m2', 'pb/m1']), catalog.keys)
check('默认区间 = 今天往前 13 天..今天（14 天）', range.start === D(DEFAULT_RANGE_DAYS - 1) && range.end === TODAY, range)
const defaults = defaultModelKeys(ROWS, TODAY)
check('默认模型 = 默认区间调用 Top2 复合键', eq([...defaults].sort(), ['pa/m1', 'pb/m1']), [...defaults])
check('默认区间无调用时回退全量 Top', eq([...defaultModelKeys([ROWS[2]], TODAY)], ['pa/m1']))
const paKeys = ['pa/m1', 'pa/m2']
check('Provider 三态 mixed', providerSelectionState(paKeys, new Set(['pa/m1'])) === 'mixed')
check('Provider 三态 all', providerSelectionState(paKeys, new Set(paKeys)) === 'all' && providerSelectionState(paKeys, undefined) === 'all')
check('Provider 三态 none', providerSelectionState(paKeys, new Set()) === 'none' && providerSelectionState([], new Set()) === 'none')

// ── 区间合计 / 过滤 ─────────────────────────────────────────────────────────
const totals = aggregateStatsTotals(ROWS, range.start, range.end, TOP2)
check('区间合计过滤掉区间外与未选模型', totals.calls === 10 && totals.durationMs === 10000 && totals.toolCalls === 4 && totals.thinkingChars === 300, totals)
check('Token 四维分别累计', totals.input === 1700 && totals.output === 170 && totals.cacheRead === 600 && totals.cacheWrite === 50 && tokenTotal(totals) === 2520)
check('空 Set = 零值合计（≠ 全部）', aggregateStatsTotals(ROWS, range.start, range.end, new Set()).calls === 0)
check('未传 selectedModels = 全部模型（仍受区间过滤）', aggregateStatsTotals(ROWS, range.start, range.end).calls === 11)
check('tools 计数跨行累加', eq(aggregateStatsTotals(ROWS, D(1), D(0), new Set(['pa/m1'])).tools, { bash: 2, read: 1 }))
check('工具名 __proto__ 不污染原型', (() => {
  const t = emptyStatsTotals()
  const r = row({ date: D(0), provider: 'x', model: 'y', calls: 1, tools: [{ name: '__proto__', count: 3 }] })
  mod.addStatsRowToTotals(t, r)
  return Object.prototype.hasOwnProperty.call(t.tools, '__proto__') && t.tools['__proto__'] === 3 && ({}).count === undefined
})())

// ── 序列构造 ────────────────────────────────────────────────────────────────
const base = { start: range.start, end: range.end, selectedModels: TOP2 }
const cmpModel = buildComparison(ROWS, { ...base, dimension: 'model' }, 'duration')
check('model 维度序列 = 选中模型按目录顺序', eq(cmpModel.series.map((s) => s.id), ['pa/m1', 'pb/m1']))
const modelColors = modelColorMap(ROWS)
// model 维度色绑定模型键（全量 rows 目录序，跨卡同色）：目录 = [pa/m1, pa/m2, pb/m1]，pa/m1 占 0 → c1，pb/m1 被 pa/m2 占去 1 → 落 2 → c3
check('序列配色绑定模型键（modelColorMap 目录序，非序列索引）', cmpModel.series[0].color === modelColors.get('pa/m1') && cmpModel.series[0].color === STATS_SERIES_COLORS[0] && cmpModel.series[1].color === modelColors.get('pb/m1') && cmpModel.series[1].color === STATS_SERIES_COLORS[2])
check('过滤后同一模型颜色不变（只留 pb/m1 仍是目录序色）', (() => {
  const cmpOnlyPb = buildComparison(ROWS, { ...base, dimension: 'model', selectedModels: new Set(['pb/m1']) }, 'duration')
  return cmpOnlyPb.series.length === 1 && cmpOnlyPb.series[0].color === modelColors.get('pb/m1')
})())
check('seriesKey = kind:id', seriesKey(cmpModel.series[0]) === 'model:pa/m1')
check('xDates = 区间全部日期（14 天升序）', cmpModel.xDates.length === 14 && cmpModel.xDates[0] === D(13) && cmpModel.xDates[13] === TODAY)
check('valueAt 按日期取值 / 无数据 0', valueAt(cmpModel.series[0], D(0), 'calls') === 5 && valueAt(cmpModel.series[0], D(5), 'calls') === 0)
check('序列 sub = provider', cmpModel.series[0].sub === 'pa' && cmpModel.series[0].label === 'm1')
const cmpHidden = buildComparison(ROWS, { ...base, dimension: 'model', hidden: new Set(['model:pa/m1']) }, 'duration')
check('hidden 只标记不改变序列集合', cmpHidden.series.length === 2 && cmpHidden.series[0].hidden === true && cmpHidden.series[1].hidden === false)
const cmpProv = buildComparison(ROWS, { ...base, dimension: 'provider' }, 'duration')
check('provider 维度按 provider 名升序，合计只含选中模型', eq(cmpProv.series.map((s) => s.id), ['pa', 'pb']) && cmpProv.series[0].totals.calls === 7 && cmpProv.series[1].totals.calls === 3)
const cmpProvAll = buildComparison(ROWS, { ...base, dimension: 'provider', selectedModels: undefined }, 'duration')
check('provider 维度未选模型 = 全部（仍受区间过滤）', cmpProvAll.series[0].totals.calls === 8)
const cmpDate = buildComparison(ROWS, { ...base, dimension: 'date', selectedDates: [D(0), D(1)] }, 'duration')
check('date 维度 selectedDates 升序且 xDates = 选中日期', eq(cmpDate.series.map((s) => s.id), [D(1), D(0)]) && eq(cmpDate.xDates, [D(1), D(0)]))
check('date 维度序列聚合当天全部选中模型', cmpDate.series[1].totals.calls === 8 && cmpDate.series[0].totals.calls === 2 && cmpDate.series[1].label === shortDate(D(0)) && cmpDate.series[1].sub === weekdayShort(D(0)))
const cmpDateAll = buildComparison(ROWS, { ...base, dimension: 'date', selectedDates: [] }, 'duration')
check('date 维度空 selectedDates = 区间全部日期', cmpDateAll.series.length === 14 && cmpDateAll.xDates.length === 14)
const cmpDatePruned = buildComparison(ROWS, { ...base, dimension: 'date', selectedDates: [D(1), D(40)] }, 'duration')
check('date 维度越界日期被过滤', eq(cmpDatePruned.series.map((s) => s.id), [D(1)]))

// ── 指标 ───────────────────────────────────────────────────────────────────
const s0 = cmpModel.series[0]
check('metricValue 五指标', metricValue(s0.totals, 'calls') === 7 && metricValue(s0.totals, 'duration') === 7000 && metricValue(s0.totals, 'tokens') === 2190 && metricValue(s0.totals, 'tools') === 3 && metricValue(s0.totals, 'thinking') === 300)
check('computeDeltaText：负增长 / 新增 / 不可比 / 持平', computeDeltaText(10, 50) === '-80%' && computeDeltaText(5, 0) === 'new' && computeDeltaText(0, 0) === null && computeDeltaText(5, 5) === '0%' && computeDeltaText(15, 10) === '+50%')

// ── 排序 ───────────────────────────────────────────────────────────────────
check('排序 calls desc 首位 pa/m1', eq(sortSeriesForTable(cmpModel.series, 'calls', 'desc').map((s) => s.id), ['pa/m1', 'pb/m1']))
check('排序 calls asc 反转', eq(sortSeriesForTable(cmpModel.series, 'calls', 'asc').map((s) => s.id), ['pb/m1', 'pa/m1']))
check('排序并列按原顺序稳定（avgDuration 同为 1000ms）', eq(sortSeriesForTable(cmpModel.series, 'avgDuration', 'desc').map((s) => s.id), ['pa/m1', 'pb/m1']))
check('排序 thinkingChars', eq(sortSeriesForTable(cmpModel.series, 'thinkingChars', 'desc').map((s) => s.id), ['pa/m1', 'pb/m1']))

// ── CSV ────────────────────────────────────────────────────────────────────
const csv = buildStatsCsv(cmpModel.series, 'duration')
const lines = csv.slice(STATS_CSV_BOM.length).split('\r\n')
check('CSV 以 BOM 开头、CRLF 行尾、表头 + 每序列一行', csv.startsWith(STATS_CSV_BOM) && csv.endsWith('\r\n') && lines.length === 4 && lines[3] === '')
check('CSV 表头 11 列', lines[0] === '对象,类型,调用次数,总耗时(秒),平均耗时(秒),思考字符,工具调用,输入 Token,输出 Token,缓存 Token,Token 总量', lines[0])
check('CSV 行值：耗时 1 位 / 平均 2 位 / 其余整数 / 缓存 = 读+写', lines[1] === 'm1,模型,7,7.0,1.00,300,3,1400,140,650,2190', lines[1])
check('CSV Provider 类型标签', buildStatsCsv(cmpProv.series, 'duration').includes(',Provider,'))
check('CSV 字段转义', csvEscape('a,b"c') === '"a,b""c"' && csvEscape('plain') === 'plain')
check('CSV 文件名', statsCsvFilename(range.start, range.end) === `taiji-stats-${range.start}_${range.end}.csv`)
check('CSV 转义进列（含逗号的模型名）', buildStatsCsv([{ ...s0, label: 'x,y' }], 'calls').includes('"x,y",模型,'))

// ── 热力 / 分级 / 格式化 / 日期 ────────────────────────────────────────────
const heat = buildHeatmap(ROWS, TODAY)
check('热力固定近 84 天且含今天', heat.length === HEATMAP_DAYS && heat[0].date === D(HEATMAP_DAYS - 1) && heat[83].date === TODAY && heat[83].calls === 8 && heat.reduce((a, h) => a + h.calls, 0) === 61)
check('bucketLevel 0/25/50/75/100 分级', [0, 2, 3, 5, 6, 8, 10].map((v) => bucketLevel(v, 10)).join('') === '0122344' && bucketLevel(1, 0) === 0)
check('格式化：整数千分位 / compact / 时长 / 字符', fmtInt(1234567) === '1,234,567' && fmtIntCompact(2520) === '2.5K' && fmtTokensCompact(1_500_000) === '1.5M' && fmtTokens(2190) === '2,190' && fmtChars(300) === '300' && fmtCharsCompact(950) === '950')
check('格式化：时长 compact 档位', fmtDurationCompact(500) === '500ms' && fmtDurationCompact(45000) === '45s' && fmtDurationCompact(61000) === '1m1s' && fmtDurationCompact(3600000) === '1h0m' && fmtDuration(1000) === '1.0s')
check('日期工具：区间 / 裁剪 / 最近 3 天 / 天数 / 环比区间', eq(datesInRange(D(0), D(1)), []) && datesInRange(D(2), D(0)).length === 3 && eq(pruneSelectedDates([D(0), D(20), D(3)], range.start, range.end), [D(0), D(3)]) && eq(recentThreeDates(range.start, range.end), [D(2), D(1), D(0)]) && rangeDays(range.start, range.end) === 14 && (() => { const p = previousRange(range.start, range.end); return p.start === D(27) && p.end === D(14) })())
check('日期工具：clamp / 文案', (() => { const c = clampRange(D(30), D(5), D(13), D(0)); return c.start === D(13) && c.end === D(5) })() && cnDate('2026-12-05') === '12月5日' && shortDate('2026-12-05') === '12-05' && weekdayShort('2026-12-18') === '周五')
check('工具名映射：已知中文名 / 未知回退原名', toolDisplayName('bash') === '执行命令' && toolDisplayName('custom_tool') === 'custom_tool')

// ── 空状态 / 展开行派生 ────────────────────────────────────────────────────
const empty = buildComparison([], { ...base, dimension: 'model' }, 'duration')
check('空 rows → 序列空、xDates 仍为区间', empty.series.length === 0 && empty.xDates.length === 14)
check('活跃天数 / 日均调用（0 活跃天 → null）', activeDaysOf(s0) === 2 && dailyAvgCalls(s0.totals, 2) === 3.5 && dailyAvgCalls(emptyStatsTotals(), 0) === null)

console.log(failures === 0 ? 'stats-compare-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
