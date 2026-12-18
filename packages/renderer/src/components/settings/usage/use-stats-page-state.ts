/**
 * 统计页状态与派生（UsagePage 编排用）。
 *
 * 职责边界：本文件只持有页面状态、联动规则与派生结果，全部计算委托
 * `@taiji/core` 的 stats-compare 纯函数域——组件里不重算任何口径。
 *
 * 联动规则（口径单源在此，UI 只发意图）：
 * - 默认值：区间 = 今天往前 13 天..今天；默认模型 = 默认区间调用 Top 2 复合键；
 *   默认日期 = 区间最近 3 天；维度 model / 指标 duration / 柱状 / 排序 calls desc。
 * - 区间变化：裁剪越界的选中日期；按日期维度且裁剪后为空时补回区间最近 3 天。
 * - 切维度：清空图例隐藏（序列键随维度失效）；切到按日期且无选中日期时补最近 3 天。
 * - 模型 / 日期序列被移出集合后，同步清掉它的图例隐藏键（防旧 key 复活）。
 * - 图例隐藏只影响图表：buildComparison 不改序列集合，详情表消费全部序列。
 *
 * 状态用 shallowReactive + 整体替换 Set/数组（不可变更新）：reactive 对 Set 的深度代理
 * 会把代理对象传进 core 纯函数，这里换成普通 Set 让纯函数拿到原始数据。
 */
import { computed, ref, shallowReactive, shallowRef, type ComputedRef, type Ref, type ShallowRef } from 'vue'
import { getSettingsTransport } from '@taiji/core'
import {
  addDaysISO,
  aggregateStatsTotals,
  buildComparison,
  buildHeatmap,
  buildStatsCsv,
  datesInRange,
  defaultModelKeys,
  defaultRange,
  listModelCatalog,
  previousRange,
  providerSelectionState,
  pruneSelectedDates,
  recentThreeDates,
  seriesKey,
  sortSeriesForTable,
  todayISO,
  type ProviderSelectionState,
  type StatsChartType,
  type StatsCompareState,
  type StatsComparison,
  type StatsDimension,
  type StatsMetric,
  type StatsModelCatalog,
  type StatsSeries,
  type StatsSortDir,
  type StatsSortKey,
  type StatsTotals,
} from '@taiji/core'
import { USAGE_SOURCES } from '@taiji/shared'
import type { UsageAnalysisFilter, UsageAnalysisResult, UsageStatsRow } from '@taiji/shared'

/** 页面固定拉全量账本（rangeDays 0），区间过滤在前端按 statsRows 做。 */
export const FULL_ANALYSIS_FILTER: UsageAnalysisFilter = {
  rangeDays: 0,
  offProv: [],
  isolate: null,
  project: null,
  withThinking: false,
  withTools: false,
  sources: [...USAGE_SOURCES],
}

/** 快捷区间（天）：一周 / 两周 / 一月 / 八周（按周显示文案的只有八周档）。 */
const QUICK_ONE_WEEK = 7
const QUICK_TWO_WEEKS = 14
const QUICK_ONE_MONTH = 30
const QUICK_EIGHT_WEEKS = 56
const WEEKS_IN_EIGHT_WEEK_RANGE = 8
export const QUICK_RANGE_DAYS: readonly number[] = [QUICK_ONE_WEEK, QUICK_TWO_WEEKS, QUICK_ONE_MONTH, QUICK_EIGHT_WEEKS]
export const QUICK_RANGE_WEEKS: ReadonlyMap<number, number> = new Map([[QUICK_EIGHT_WEEKS, WEEKS_IN_EIGHT_WEEK_RANGE]])

export interface StatsPageState { // oe-exempt:20261218:framework:统计对比页状态契约（composable 对外形状唯一声明处，非可替代实装）
  start: string
  end: string
  dimension: StatsDimension
  metric: StatsMetric
  chartType: StatsChartType
  /** 选中模型键集合（`${provider}/${model}`）。 */
  selectedModels: Set<string>
  /** 按日期维度时选中的日期（空 = 空态，由用户显式清空产生）。 */
  selectedDates: string[]
  /** 图例隐藏的序列键。 */
  hidden: Set<string>
  sortKey: StatsSortKey
  sortDir: StatsSortDir
  /** 详情表展开的序列键。 */
  expanded: Set<string>
}

/** 默认状态（重置与首次加载共用同一派生，保证「重置回同一动态默认」）。 */
export function createDefaultStatsState(rows: readonly UsageStatsRow[], today: string): StatsPageState {
  const range = defaultRange(today)
  return {
    start: range.start,
    end: range.end,
    dimension: 'model',
    metric: 'duration',
    chartType: 'bar',
    selectedModels: defaultModelKeys(rows, today),
    selectedDates: recentThreeDates(range.start, range.end),
    hidden: new Set(),
    sortKey: 'calls',
    sortDir: 'desc',
    expanded: new Set(),
  }
}

export interface StatsPageModel { // oe-exempt:20261218:framework:统计对比页状态契约（composable 对外形状唯一声明处，非可替代实装）
  state: StatsPageState
  data: ShallowRef<UsageAnalysisResult | null>
  loading: Ref<boolean>
  error: Ref<string | null>
  today: Ref<string>
  rows: ShallowRef<readonly UsageStatsRow[]>
  catalog: ComputedRef<StatsModelCatalog>
  totals: ComputedRef<StatsTotals>
  prevTotals: ComputedRef<StatsTotals>
  comparison: ComputedRef<StatsComparison>
  /** 详情表行（已排序，含图例隐藏的序列）。 */
  tableRows: ComputedRef<StatsSeries[]>
  heatmap: ComputedRef<{ date: string; calls: number }[]>
  heatmapMax: ComputedRef<number>
  rangeDates: ComputedRef<string[]>
  providerStates: ComputedRef<Map<string, ProviderSelectionState>>
  /** 选择面为空（无选中模型，或按日期维度无选中日期）：页面空态，导出只剩表头。 */
  selectionEmpty: ComputedRef<boolean>
  load: () => Promise<void>
  setRange: (start: string, end: string) => void
  setQuickRange: (days: number) => void
  setDimension: (d: StatsDimension) => void
  setMetric: (m: StatsMetric) => void
  setChartType: (c: StatsChartType) => void
  toggleModel: (key: string) => void
  setProvider: (provider: string, on: boolean) => void
  selectAllModels: () => void
  clearModels: () => void
  toggleDate: (date: string) => void
  selectAllDates: () => void
  clearDates: () => void
  toggleHidden: (key: string) => void
  setSort: (key: StatsSortKey) => void
  toggleExpand: (key: string) => void
  reset: () => void
  buildCsv: () => string
}

export function useStatsPageState(): StatsPageModel {
  const data = shallowRef<UsageAnalysisResult | null>(null)
  const rows = shallowRef<readonly UsageStatsRow[]>([])
  const today = ref(todayISO())
  const loading = ref(false)
  const error = ref<string | null>(null)
  const state = shallowReactive<StatsPageState>(createDefaultStatsState([], today.value))

  const compareState = computed<StatsCompareState>(() => ({
    start: state.start,
    end: state.end,
    dimension: state.dimension,
    selectedModels: state.selectedModels,
    selectedDates: state.selectedDates,
    hidden: state.hidden,
  }))

  const catalog = computed(() => listModelCatalog(rows.value))
  const totals = computed(() => aggregateStatsTotals(rows.value, state.start, state.end, state.selectedModels))
  const prevTotals = computed(() => {
    const prev = previousRange(state.start, state.end)
    return aggregateStatsTotals(rows.value, prev.start, prev.end, state.selectedModels)
  })
  const comparison = computed(() => buildComparison(rows.value, compareState.value, state.metric))
  const tableRows = computed(() => sortSeriesForTable(comparison.value.series, state.sortKey, state.sortDir))
  const heatmap = computed(() => buildHeatmap(rows.value, today.value))
  const heatmapMax = computed(() => heatmap.value.reduce((max, h) => (h.calls > max ? h.calls : max), 0))
  const rangeDates = computed(() => datesInRange(state.start, state.end))
  const providerStates = computed(() => {
    const map = new Map<string, ProviderSelectionState>()
    for (const provider of catalog.value.providers) {
      const keys = (catalog.value.modelsByProvider.get(provider) ?? []).map((m) => `${provider}/${m}`)
      map.set(provider, providerSelectionState(keys, state.selectedModels))
    }
    return map
  })

  const selectionEmpty = computed(
    () => state.selectedModels.size === 0 || (state.dimension === 'date' && state.selectedDates.length === 0),
  )

  /**
   * 当前序列键集合之外的隐藏键一并清理（模型/日期移出集合后旧 key 不得复活）。
   * 按日期维度清空日期时 buildComparison 回退为区间全部日期，但页面语义是「无选中日期 = 空态」，
   * 此时没有任何存活序列 → 隐藏集整体清空。
   */
  function pruneHidden(): void {
    if (state.hidden.size === 0) return
    if (state.dimension === 'date' && state.selectedDates.length === 0) {
      state.hidden = new Set()
      return
    }
    const live = new Set(comparison.value.series.map(seriesKey))
    const kept = [...state.hidden].filter((k) => live.has(k))
    if (kept.length !== state.hidden.size) state.hidden = new Set(kept)
  }

  /** 按日期维度且无选中日期时补区间最近 3 天（仅空集合触发）。 */
  function refillDatesIfDateDimension(): void {
    if (state.dimension === 'date' && state.selectedDates.length === 0) {
      state.selectedDates = recentThreeDates(state.start, state.end)
    }
  }

  function setRange(start: string, end: string): void {
    state.start = start
    state.end = end
    state.selectedDates = pruneSelectedDates(state.selectedDates, start, end)
    refillDatesIfDateDimension()
    pruneHidden()
  }

  function setQuickRange(days: number): void {
    setRange(addDaysISO(today.value, -(days - 1)), today.value)
  }

  function setDimension(dimension: StatsDimension): void {
    if (state.dimension === dimension) return
    state.dimension = dimension
    state.hidden = new Set()
    refillDatesIfDateDimension()
  }

  function setMetric(metric: StatsMetric): void {
    state.metric = metric
  }

  function setChartType(chartType: StatsChartType): void {
    state.chartType = chartType
  }

  function withSelectedModels(next: Set<string>): void {
    state.selectedModels = next
    pruneHidden()
  }

  function toggleModel(key: string): void {
    const next = new Set(state.selectedModels)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    withSelectedModels(next)
  }

  function setProvider(provider: string, on: boolean): void {
    const next = new Set(state.selectedModels)
    for (const m of catalog.value.modelsByProvider.get(provider) ?? []) {
      const key = `${provider}/${m}`
      if (on) next.add(key)
      else next.delete(key)
    }
    withSelectedModels(next)
  }

  function selectAllModels(): void {
    withSelectedModels(new Set(catalog.value.keys))
  }

  function clearModels(): void {
    withSelectedModels(new Set())
  }

  function toggleDate(date: string): void {
    const next = state.selectedDates.includes(date)
      ? state.selectedDates.filter((d) => d !== date)
      : [...state.selectedDates, date].sort()
    state.selectedDates = next
    pruneHidden()
  }

  function selectAllDates(): void {
    state.selectedDates = [...rangeDates.value]
  }

  function clearDates(): void {
    state.selectedDates = []
    pruneHidden()
  }

  function toggleHidden(key: string): void {
    const next = new Set(state.hidden)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    state.hidden = next
  }

  function setSort(key: StatsSortKey): void {
    if (state.sortKey === key) {
      state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc'
      return
    }
    state.sortKey = key
    state.sortDir = 'desc'
  }

  function toggleExpand(key: string): void {
    const next = new Set(state.expanded)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    state.expanded = next
  }

  function reset(): void {
    Object.assign(state, createDefaultStatsState(rows.value, today.value))
  }

  /** 请求序号：快速重试时并发 RPC 乱序返回，陈旧结果不得覆盖新结果。 */
  let loadSeq = 0

  async function load(): Promise<void> {
    const seq = ++loadSeq
    loading.value = true
    error.value = null
    try {
      const result = await getSettingsTransport().getUsageAnalysis(FULL_ANALYSIS_FILTER)
      if (seq !== loadSeq) return
      data.value = result
      rows.value = result.statsRows
      today.value = todayISO()
      reset()
    } catch (e) {
      if (seq !== loadSeq) return
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  }

  function buildCsv(): string {
    return buildStatsCsv(selectionEmpty.value ? [] : tableRows.value, state.metric)
  }

  return {
    state,
    data,
    loading,
    error,
    today,
    rows,
    catalog,
    totals,
    prevTotals,
    comparison,
    tableRows,
    heatmap,
    heatmapMax,
    rangeDates,
    providerStates,
    selectionEmpty,
    load,
    setRange,
    setQuickRange,
    setDimension,
    setMetric,
    setChartType,
    toggleModel,
    setProvider,
    selectAllModels,
    clearModels,
    toggleDate,
    selectAllDates,
    clearDates,
    toggleHidden,
    setSort,
    toggleExpand,
    reset,
    buildCsv,
  }
}
