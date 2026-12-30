/**
 * 对比统计纯函数域（stats-compare）——统计页对比卡 / 大盘 / 日历的全部计算。
 *
 * 输入 = 账本聚合输出的 `UsageStatsRow[]`（日 × provider × model × 来源）+ 页面状态，
 * 输出 = 序列 / 合计 / 热力 / CSV。零 IO、零 Vue 依赖、确定性：同一输入同一输出。
 *
 * 口径单源（写进代码而非文档，见 AGENTS.md「约定优先落在代码里」）：
 * - 模型选择键 = `${provider}/${model}`（裸 model 会让跨 provider 同名模型误命中）；
 * - Token 总量 = input + output + cacheRead + cacheWrite（不含 reasoning，与账本 totals 同源）；
 * - 思考指标 = 思考字符数（不是时长）；
 * - 工具名动态：`toolDisplayName` 对未知工具回退原名，词表不封闭；
 * - 热力固定近 84 天窗口；更早历史不展示。
 *
 * 单一事实来源原则：图表与详情表消费同一组 `StatsSeries`（含同一套颜色），图例隐藏
 * 只影响图表绘制，不改变序列集合。
 */
import type { UsageStatsRow } from '@taiji/shared'

// ── 类型 ─────────────────────────────────────────────────────────────────────

export type StatsDimension = 'model' | 'provider' | 'date'
export type StatsMetric = 'duration' | 'calls' | 'tokens' | 'tools' | 'thinking'
export type StatsChartType = 'bar' | 'line'
export type StatsSortKey = 'calls' | 'durationMs' | 'avgDuration' | 'thinkingChars' | 'toolCalls' | 'tokens'
export type StatsSortDir = 'asc' | 'desc'
export type StatsSeriesKind = 'model' | 'provider' | 'date'

export interface StatsTotals { // oe-exempt:20261218:framework:统计对比域数据契约（唯一声明处，跨 core/renderer 消费，非可替代实装）
  calls: number
  durationMs: number
  thinkingChars: number
  thinkingCount: number
  toolCalls: number
  tools: Record<string, number>
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUSD: number
}

export interface StatsSeries { // oe-exempt:20261218:framework:统计对比域数据契约（唯一声明处，跨 core/renderer 消费，非可替代实装）
  kind: StatsSeriesKind
  id: string
  label: string
  sub: string
  color: string
  totals: StatsTotals
  byDate: Map<string, StatsTotals>
  hidden: boolean
}

/** 对比卡状态（页面持有，函数消费；字段即语义）。 */
export interface StatsCompareState { // oe-exempt:20261218:framework:统计对比域数据契约（唯一声明处，跨 core/renderer 消费，非可替代实装）
  /** 区间起（含，YYYY-MM-DD）。 */
  start: string
  /** 区间止（含，YYYY-MM-DD）。 */
  end: string
  /** 维度。 */
  dimension: StatsDimension
  /** 选中模型键集合（`${provider}/${model}`）；undefined = 全部。 */
  selectedModels?: Set<string>
  /** 按日期维度时的选中日期；undefined/空 = 区间内全部日期。 */
  selectedDates?: string[]
  /** 图例隐藏的序列键（`seriesKey`）。 */
  hidden?: Set<string>
}

export interface StatsComparison { // oe-exempt:20261218:framework:统计对比域数据契约（唯一声明处，跨 core/renderer 消费，非可替代实装）
  series: StatsSeries[]
  xDates: string[]
  metric: StatsMetric
}

export interface StatsModelCatalog { // oe-exempt:20261218:framework:统计对比域数据契约（唯一声明处，跨 core/renderer 消费，非可替代实装）
  /** provider 名升序。 */
  providers: string[]
  /** provider → 模型名升序。 */
  modelsByProvider: Map<string, string[]>
  /** 全部模型键（provider 升序、模型升序）。 */
  keys: string[]
}

export type ProviderSelectionState = 'all' | 'mixed' | 'none'

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 热力日历固定窗口天数（含今天）。 */
export const HEATMAP_DAYS = 84
/** 默认区间天数（含今天）。 */
export const DEFAULT_RANGE_DAYS = 14
/** 默认选中的日期数（按日期维度）。 */
export const DEFAULT_SELECTED_DATES = 3
/** 默认模型数（默认区间内调用次数 Top N）。 */
export const DEFAULT_TOP_MODELS = 2

/**
 * 系列配色：按序列索引循环取 `--chart-c1..c12` 分类色板（12 个独立色相，明暗主题两套值）。
 *
 * 不复用旧的 5 档灰阶墨色系：相邻模型全是深浅灰，且旧表在索引 6–9 重复引用灰阶，
 * 前几条模型颜色几乎无法区分。
 */
export const STATS_SERIES_COLORS: readonly string[] = [
  'var(--chart-c1)',
  'var(--chart-c2)',
  'var(--chart-c3)',
  'var(--chart-c4)',
  'var(--chart-c5)',
  'var(--chart-c6)',
  'var(--chart-c7)',
  'var(--chart-c8)',
  'var(--chart-c9)',
  'var(--chart-c10)',
  'var(--chart-c11)',
  'var(--chart-c12)',
]

const MS_PER_SECOND = 1000
const K = 1000
const M = K * K
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const DAY_MS = HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND
const ISO_PAD_WIDTH = 2
const PERCENT_SCALE = 100
const DATES_LOOP_GUARD = 4000
const CSV_AVG_DECIMALS = 2
const HEAT_QUARTER = 0.25
const HEAT_HALF = 0.5
const HEAT_THREE_QUARTER = 0.75
const HEAT_LEVEL_FAINT = 2
const HEAT_LEVEL_MID = 3
const HEAT_LEVEL_FULL = 4

// ── 日期工具 ─────────────────────────────────────────────────────────────────

/** 本地日 ISO（`YYYY-MM-DD`，本机时区；禁止 UTC 切日，与账本 `d` 冻结口径一致）。 */
export function isoOf(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(ISO_PAD_WIDTH, '0')
  const d = String(date.getDate()).padStart(ISO_PAD_WIDTH, '0')
  return `${y}-${m}-${d}`
}

/** ISO 日加减 n 天（本地时区，自动处理跨月/跨年）。 */
export function addDaysISO(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const date = new Date(y!, (m ?? 1) - 1, d ?? 1)
  date.setDate(date.getDate() + n)
  return isoOf(date)
}

/** `[start, end]` 的全部日期（含两端，升序）；start > end 时返回空数组。 */
export function datesInRange(start: string, end: string): string[] {
  if (start > end) return []
  const out: string[] = []
  let cur = start
  // 上限守卫：区间超过 10 年视为非法输入，防止死循环
  for (let i = 0; i < DATES_LOOP_GUARD && cur <= end; i++) {
    out.push(cur)
    cur = addDaysISO(cur, 1)
  }
  return out
}

/** 今天（本机时区）。 */
export function todayISO(now: Date = new Date()): string {
  return isoOf(now)
}

/** `M月D日`（默认区间文案等中文口径使用）。 */
export function cnDate(iso: string): string {
  const [, m, d] = iso.split('-').map(Number)
  return `${m}月${d}日`
}

/** `MM-DD`。 */
export function shortDate(iso: string): string {
  const [, m, d] = iso.split('-')
  return `${m}-${d}`
}

/** 周几（`周一`..`周日`）。 */
export function weekdayShort(iso: string): string {
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const [y, m, d] = iso.split('-').map(Number)
  return names[new Date(y!, (m ?? 1) - 1, d ?? 1).getDay()] ?? ''
}

/** 默认区间：今天往前 13 天..今天（共 14 天）。 */
export function defaultRange(today: string = todayISO()): { start: string; end: string } {
  return { start: addDaysISO(today, -(DEFAULT_RANGE_DAYS - 1)), end: today }
}

/**
 * 把区间钳到 `[min, max]`。两端都在外时返回空区间（start > end），调用方据空区间
 * 显示空态而不是钳到一天伪造数据。
 */
export function clampRange(start: string, end: string, min: string, max: string): { start: string; end: string } {
  if (start > end) return { start, end }
  if (max < min) return { start, end }
  if (end < min || start > max) return { start: end, end: start } // 翻转 = 空区间标记
  return { start: start < min ? min : start, end: end > max ? max : end }
}

/** 裁剪越界日期：只保留区间内的选中日期；区间内日期数 ≤ 1 时只留那一个。 */
export function pruneSelectedDates(selected: readonly string[], start: string, end: string): string[] {
  return selected.filter((d) => d >= start && d <= end)
}

/** 区间内最近 n 天（升序）。 */
export function recentThreeDates(start: string, end: string): string[] {
  const all = datesInRange(start, end)
  return all.slice(Math.max(0, all.length - DEFAULT_SELECTED_DATES))
}

// ── 合计 ─────────────────────────────────────────────────────────────────────

export function emptyStatsTotals(): StatsTotals {
  return {
    calls: 0, durationMs: 0, thinkingChars: 0, thinkingCount: 0, toolCalls: 0, tools: {},
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0,
  }
}

/** 累加一行到合计（tools 以无原型对象承载：工具名不可信，`__proto__` 不得污染）。 */
export function addStatsRowToTotals(t: StatsTotals, row: UsageStatsRow): StatsTotals {
  t.calls += row.calls
  t.durationMs += row.durationMs
  t.thinkingChars += row.thinkingChars
  t.thinkingCount += row.thinkingCount
  t.toolCalls += row.toolCalls
  for (const { name, count } of row.tools) {
    if (!Object.prototype.hasOwnProperty.call(t.tools, name)) {
      Object.defineProperty(t.tools, name, { value: 0, enumerable: true, writable: true, configurable: true })
    }
    t.tools[name] = (t.tools[name] ?? 0) + count
  }
  t.input += row.input
  t.output += row.output
  t.cacheRead += row.cacheRead
  t.cacheWrite += row.cacheWrite
  t.costUSD += row.costUSD
  return t
}

/** 模型选择键。 */
export function modelKeyOf(row: Pick<UsageStatsRow, 'provider' | 'model'>): string {
  return `${row.provider}/${row.model}`
}

function inRange(date: string, start: string, end: string): boolean {
  return date >= start && date <= end
}

function rowSelected(row: UsageStatsRow, selected: Set<string> | undefined): boolean {
  return selected === undefined || selected.has(modelKeyOf(row))
}

/**
 * 区间合计。selectedModels 未传 = 全部模型。
 * 空的 Set（size 0）与 undefined 语义不同：空集 = 一个模型都不选 = 零值合计。
 */
export function aggregateStatsTotals(
  rows: readonly UsageStatsRow[],
  start: string,
  end: string,
  selectedModels?: Set<string>
): StatsTotals {
  const totals = emptyStatsTotals()
  for (const row of rows) {
    if (!inRange(row.date, start, end)) continue
    if (!rowSelected(row, selectedModels)) continue
    addStatsRowToTotals(totals, row)
  }
  return totals
}

/** 模型目录（provider 升序、组内模型升序）。 */
export function listModelCatalog(rows: readonly UsageStatsRow[]): StatsModelCatalog {
  const byProvider = new Map<string, Set<string>>()
  for (const row of rows) {
    const set = byProvider.get(row.provider) ?? new Set<string>()
    set.add(row.model)
    byProvider.set(row.provider, set)
  }
  const providers = [...byProvider.keys()].sort(compareStr)
  const modelsByProvider = new Map<string, string[]>()
  const keys: string[] = []
  for (const p of providers) {
    const models = [...(byProvider.get(p) ?? [])].sort(compareStr)
    modelsByProvider.set(p, models)
    for (const m of models) keys.push(`${p}/${m}`)
  }
  return { providers, modelsByProvider, keys }
}

/**
 * 默认模型集合 = 默认区间内调用次数 Top N（并列按目录顺序；不足 N 取全部）。
 * 默认区间内无调用时回退全量区间，保证页面首次打开有可比对象。
 */
export function defaultModelKeys(
  rows: readonly UsageStatsRow[],
  today: string = todayISO(),
  topN: number = DEFAULT_TOP_MODELS
): Set<string> {
  const range = defaultRange(today)
  const ranked = rankModelKeys(rows, range.start, range.end)
  const pick = ranked.length > 0 ? ranked : rankModelKeys(rows, '', '9999-12-31')
  return new Set(pick.slice(0, Math.max(0, topN)))
}

/** 按区间内调用次数降序排列模型键（并列按目录顺序稳定）。 */
export function rankModelKeys(rows: readonly UsageStatsRow[], start: string, end: string): string[] {
  const calls = new Map<string, number>()
  for (const row of rows) {
    if (!inRange(row.date, start, end)) continue
    const key = modelKeyOf(row)
    calls.set(key, (calls.get(key) ?? 0) + row.calls)
  }
  const order = new Map(listModelCatalog(rows).keys.map((k, i) => [k, i]))
  return [...calls.keys()].sort((a, b) => (calls.get(b) ?? 0) - (calls.get(a) ?? 0) || (order.get(a) ?? 0) - (order.get(b) ?? 0))
}

/** Provider 三态：组内全部模型选中 = all，全部未选 = none，否则 mixed。 */
export function providerSelectionState(modelKeys: readonly string[], selected: Set<string> | undefined): ProviderSelectionState {
  if (modelKeys.length === 0) return 'none'
  if (selected === undefined) return 'all'
  const hits = modelKeys.filter((k) => selected.has(k)).length
  if (hits === 0) return 'none'
  if (hits === modelKeys.length) return 'all'
  return 'mixed'
}

// ── 指标 ─────────────────────────────────────────────────────────────────────

/** Token 总量（input + output + cacheRead + cacheWrite；不含 reasoning）。 */
export function tokenTotal(t: Pick<StatsTotals, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): number {
  return t.input + t.output + t.cacheRead + t.cacheWrite
}

export function metricValue(totals: StatsTotals, metric: StatsMetric): number {
  switch (metric) {
    case 'duration': return totals.durationMs
    case 'calls': return totals.calls
    case 'tokens': return tokenTotal(totals)
    case 'tools': return totals.toolCalls
    case 'thinking': return totals.thinkingChars
  }
}

export const STATS_METRICS: readonly StatsMetric[] = ['duration', 'calls', 'tokens', 'tools', 'thinking']

/** 序列在某个 x（日期或模型键/provider 名）上的指标值；无数据 = 0。 */
export function valueAt(series: StatsSeries, x: string, metric: StatsMetric): number {
  return metricValue(series.byDate.get(x) ?? emptyStatsTotals(), metric)
}

/** 环比文案（cur vs prev）；prev 为 0 时不可比，返回 null。 */
export function computeDeltaText(cur: number, prev: number): string | null {
  if (prev === 0) return cur === 0 ? null : 'new'
  const ratio = (cur - prev) / prev
  const pct = Math.round(ratio * PERCENT_SCALE)
  if (pct === 0) return '0%'
  return `${pct > 0 ? '+' : ''}${pct}%`
}

// ── 序列构造 ─────────────────────────────────────────────────────────────────

export function seriesKey(series: StatsSeries): string {
  return `${series.kind}:${series.id}`
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 构造对比：按区间 + selectedModels + 维度产出序列。
 * - model：每选中模型一条（目录顺序），id = 模型键；
 * - provider：按 provider 名升序，id = provider；
 * - date：selectedDates 升序（空 = 区间内全部日期），id = 日期。
 * xDates：date 维度 = 选中日期；其他 = 区间全部日期。
 * hidden 只从 state.hidden 按序列键继承，不改变序列集合。
 */
export function buildComparison(rows: readonly UsageStatsRow[], state: StatsCompareState, metric: StatsMetric): StatsComparison {
  const selected = state.selectedModels
  const inRangeRows = rows.filter((r) => inRange(r.date, state.start, state.end) && rowSelected(r, selected))
  const hidden = state.hidden ?? new Set<string>()

  const makeSeries = (kind: StatsSeriesKind, id: string, label: string, sub: string, match: (r: UsageStatsRow) => boolean): StatsSeries => {
    const totals = emptyStatsTotals()
    const byDate = new Map<string, StatsTotals>()
    for (const r of inRangeRows) {
      if (!match(r)) continue
      addStatsRowToTotals(totals, r)
      const day = byDate.get(r.date) ?? emptyStatsTotals()
      addStatsRowToTotals(day, r)
      byDate.set(r.date, day)
    }
    const series: StatsSeries = { kind, id, label, sub, color: '', totals, byDate, hidden: false }
    // color 只由 buildComparison 末尾按序列索引统一分配（此处先占位，禁在此赋色）
    series.hidden = hidden.has(seriesKey(series))
    return series
  }

  let series: StatsSeries[]
  let xDates: string[]
  switch (state.dimension) {
    case 'model': {
      const catalog = listModelCatalog(inRangeRows)
      series = catalog.keys.map((key) => {
        const slash = key.indexOf('/')
        const provider = key.slice(0, slash)
        const model = key.slice(slash + 1)
        return makeSeries('model', key, model, provider, (r) => r.provider === provider && r.model === model)
      })
      xDates = datesInRange(state.start, state.end)
      break
    }
    case 'provider': {
      const providers = [...new Set(inRangeRows.map((r) => r.provider))].sort(compareStr)
      series = providers.map((p) => makeSeries('provider', p, p, '', (r) => r.provider === p))
      xDates = datesInRange(state.start, state.end)
      break
    }
    case 'date': {
      const dates = (state.selectedDates ?? []).filter((d) => inRange(d, state.start, state.end)).slice().sort(compareStr)
      const list = dates.length > 0 ? dates : datesInRange(state.start, state.end)
      series = list.map((d) => makeSeries('date', d, shortDate(d), weekdayShort(d), (r) => r.date === d))
      xDates = list
      break
    }
  }
  // model 维度颜色绑定模型键（全量 rows 目录序，跨卡同色、过滤/重排不变色）；其他维度按序列索引分配
  const modelColors = modelColorMap(rows)
  series.forEach((s, i) => { s.color = s.kind === 'model' ? (modelColors.get(s.id) ?? seriesColor(i)) : seriesColor(i) })
  return { series, xDates, metric }
}

/**
 * 模型颜色唯一单源：按 `listModelCatalog`（provider asc / model asc 层级序）为每个模型键
 * 固定分配一个分类色。对比图、图例、明细表与模型使用特征卡共用此映射，保证同一模型
 * 在任何卡片、任何筛选与排序下颜色一致。
 */
export function modelColorMap(rows: readonly UsageStatsRow[]): Map<string, string> {
  return new Map(listModelCatalog(rows).keys.map((k, i) => [k, seriesColor(i)]))
}

/** 系列配色：按序列索引循环取（色随序列索引，同一目录顺序下同一模型跨卡同色）。 */
export function seriesColor(index: number): string {
  return STATS_SERIES_COLORS[index % STATS_SERIES_COLORS.length] ?? STATS_SERIES_COLORS[0]!
}

/** 热力：近 84 天各日调用次数（全量 rows，不随筛选收窄）。 */
export function buildHeatmap(rows: readonly UsageStatsRow[], today: string = todayISO()): { date: string; calls: number }[] {
  const start = addDaysISO(today, -(HEATMAP_DAYS - 1))
  const calls = new Map<string, number>()
  for (const d of datesInRange(start, today)) calls.set(d, 0)
  for (const row of rows) {
    const prev = calls.get(row.date)
    if (prev === undefined) continue
    calls.set(row.date, prev + row.calls)
  }
  return [...calls.entries()].map(([date, c]) => ({ date, calls: c }))
}

/** 热力强度分级：0 → 0；(0,25%] → 1；(25%,50%] → 2；(50%,75%] → 3；(75%,100%] → 4。 */
export function bucketLevel(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0
  const ratio = value / max
  if (ratio <= HEAT_QUARTER) return 1
  if (ratio <= HEAT_HALF) return HEAT_LEVEL_FAINT
  if (ratio <= HEAT_THREE_QUARTER) return HEAT_LEVEL_MID
  return HEAT_LEVEL_FULL
}

/** 表格排序：首次点击按 key 降序，再点切换；并列按 label 稳定。 */
export function sortSeriesForTable(series: readonly StatsSeries[], sortKey: StatsSortKey, dir: StatsSortDir): StatsSeries[] {
  const valueOf = (s: StatsSeries): number => {
    switch (sortKey) {
      case 'calls': return s.totals.calls
      case 'durationMs': return s.totals.durationMs
      case 'avgDuration': return s.totals.calls > 0 ? s.totals.durationMs / s.totals.calls : 0
      case 'thinkingChars': return s.totals.thinkingChars
      case 'toolCalls': return s.totals.toolCalls
      case 'tokens': return tokenTotal(s.totals)
    }
  }
  const sign = dir === 'desc' ? -1 : 1
  return series
    .map((s, i) => ({ s, i, v: valueOf(s) }))
    .sort((a, b) => (a.v - b.v) * sign || a.i - b.i)
    .map((x) => x.s)
}

// ── 格式化 ───────────────────────────────────────────────────────────────────

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

export function fmtIntCompact(n: number): string {
  return compact(n, '')
}

export function fmtTokens(n: number): string {
  return `${fmtInt(n)}`
}

export function fmtTokensCompact(n: number): string {
  return compact(n, '')
}

/** 毫秒 → 秒（1 位小数）。 */
export function fmtDuration(ms: number): string {
  return `${(ms / MS_PER_SECOND).toFixed(1)}s`
}

export function fmtDurationCompact(ms: number): string {
  const s = ms / MS_PER_SECOND
  if (s < 1) return `${Math.round(ms)}ms`
  if (s < SECONDS_PER_MINUTE) return `${trimZero(s.toFixed(1))}s`
  const minutes = Math.floor(s / SECONDS_PER_MINUTE)
  const seconds = Math.round(s - minutes * SECONDS_PER_MINUTE)
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m${seconds}s`
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  return `${hours}h${minutes % MINUTES_PER_HOUR}m`
}

export function fmtChars(n: number): string {
  return fmtInt(n)
}

export function fmtCharsCompact(n: number): string {
  return compact(n, '')
}

function compact(n: number, _unit: string): string {
  const abs = Math.abs(n)
  if (abs >= M) return `${trimZero((n / M).toFixed(1))}M`
  if (abs >= K) return `${trimZero((n / K).toFixed(1))}K`
  return String(Math.round(n))
}

function trimZero(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -'.0'.length) : s
}

// ── 工具名 ───────────────────────────────────────────────────────────────────

/** 已知工具的中文名；未知工具回退原名（词表不封闭，会话文件里的工具名是开放值域）。 */
const TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  bash: '执行命令',
  read: '读文件',
  write: '写文件',
  edit: '编辑文件',
  grep: '搜索内容',
  find: '查找文件',
  ls: '列目录',
  web_search: '网页搜索',
  web_fetch: '抓取网页',
  codemode: '代码模式',
  ask_user: '询问用户',
  todo: '待办清单',
})

export function toolDisplayName(name: string): string {
  const hit = Object.prototype.hasOwnProperty.call(TOOL_DISPLAY_NAMES, name) ? TOOL_DISPLAY_NAMES[name] : undefined
  return hit ?? name
}

// ── CSV ──────────────────────────────────────────────────────────────────────

export const STATS_CSV_BOM = '\uFEFF'
const STATS_CSV_COLUMNS = ['对象', '类型', '调用次数', '总耗时(秒)', '平均耗时(秒)', '思考字符', '工具调用', '输入 Token', '输出 Token', '缓存 Token', 'Token 总量'] as const
const CSV_TYPE_LABEL: Record<StatsSeriesKind, string> = { model: '模型', provider: 'Provider', date: '日期' }

/** CSV 字段转义：含 `,` `"` `\n` `\r` 时用双引号包裹并 doubling 内部引号。 */
export function csvEscape(field: string): string {
  return /[",\r\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field
}

/** 导出当前比较表：带 BOM、CRLF 行尾、11 列（耗时 1 位小数 / 平均 2 位 / 其余整数）。 */
export function buildStatsCsv(series: readonly StatsSeries[], metric: StatsMetric): string {
  const head = STATS_CSV_COLUMNS.join(',')
  const lines = series.map((s) => {
    const cache = s.totals.cacheRead + s.totals.cacheWrite
    const avg = s.totals.calls > 0 ? s.totals.durationMs / MS_PER_SECOND / s.totals.calls : 0
    return [
      csvEscape(s.label),
      CSV_TYPE_LABEL[s.kind],
      String(Math.round(s.totals.calls)),
      (s.totals.durationMs / MS_PER_SECOND).toFixed(1),
      avg.toFixed(CSV_AVG_DECIMALS),
      String(Math.round(s.totals.thinkingChars)),
      String(Math.round(s.totals.toolCalls)),
      String(Math.round(s.totals.input)),
      String(Math.round(s.totals.output)),
      String(Math.round(cache)),
      String(Math.round(tokenTotal(s.totals))),
    ].join(',')
  })
  // metric 参数保留在签名里：导出的是当前比较表（全部固定列），不随图表指标变列
  void metric
  return `${STATS_CSV_BOM}${[head, ...lines].join('\r\n')}\r\n`
}

/** 文件名 `taiji-stats-<start>_<end>.csv`。 */
export function statsCsvFilename(start: string, end: string): string {
  return `taiji-stats-${start}_${end}.csv`
}

/** 环比区间：与当前区间等长、紧邻其前。 */
export function previousRange(start: string, end: string): { start: string; end: string } {
  const len = datesInRange(start, end).length
  const prevEnd = addDaysISO(start, -1)
  return { start: addDaysISO(prevEnd, -(len - 1)), end: prevEnd }
}

/** 日均调用（calls / 活跃天数；活跃天数 0 → null，显示「—」）。 */
export function dailyAvgCalls(totals: StatsTotals, activeDays: number): number | null {
  return activeDays > 0 ? totals.calls / activeDays : null
}

/** 区间内该序列有调用的日期数。 */
export function activeDaysOf(series: StatsSeries): number {
  let n = 0
  for (const t of series.byDate.values()) if (t.calls > 0) n++
  return n
}

/** 区间天数（含两端）。 */
export function rangeDays(start: string, end: string): number {
  return start > end ? 0 : Math.round((Date.parse(end) - Date.parse(start)) / DAY_MS) + 1
}
