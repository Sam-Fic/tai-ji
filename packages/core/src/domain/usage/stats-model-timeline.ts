/**
 * 单模型特征趋势纯函数域（stats-model-timeline）——单模型多特征时间序列。
 *
 * 输入 = 账本聚合的 `UsageStatsRow[]` + 模型键 + 区间 + 粒度 + 勾选特征，
 * 输出 = 时间桶 + 每个特征一条值序列（与桶对齐）。零 IO、零 Vue 依赖、确定性。
 *
 * 口径单源（字段即约束）：
 * - 时间桶：日 = 自然日；周 = 周一起始自然周（区间边缘裁剪到区间内）；月 = 自然月；
 * - 用量类特征（调用/耗时/Token/工具/思考字符/成本）= 桶内行累加；
 * - 行为类特征（思考率/工具率/Text 率/思考均长/字符 Token 比/工具错误率/缓存命中/
 *   单次工具调用数/委派率）复用 `stats-behavior` 的画像口径，按桶内行单独求值；
 * - 无样本桶：用量类为 0（可累加事实），行为类为 null（不可知不产假 0）；
 * - 未勾选特征不产出序列；序列按 `features` 传入顺序输出。
 */
import type { UsageStatsRow } from '@taiji/shared'
import { addDaysISO, aggregateStatsTotals, datesInRange, modelKeyOf, seriesColor, shortDate, tokenTotal } from './stats-compare'
import { buildBehaviorProfiles, type BehaviorProfile } from './stats-behavior'

export type ModelTimelineGranularity = 'day' | 'week' | 'month'

export type ModelTimelineFeature =
  | 'calls'
  | 'tokens'
  | 'duration'
  | 'toolCalls'
  | 'thinkingChars'
  | 'cost'
  | 'thinkRate'
  | 'toolTurnRate'
  | 'textTurnRate'
  | 'thinkAvgChars'
  | 'charsPerToken'
  | 'toolErrorRate'
  | 'cacheHitRate'
  | 'toolsPerToolTurn'
  | 'delegateRate'

export type ModelTimelineUnit = 'count' | 'duration' | 'tokens' | 'chars' | 'percent' | 'ratio' | 'cost'

/** 用量类特征（桶内可累加计数/金额）。 */
export const MODEL_TIMELINE_USAGE_FEATURES: readonly ModelTimelineFeature[] = [
  'calls',
  'tokens',
  'duration',
  'toolCalls',
  'thinkingChars',
  'cost',
]

/** 行为类特征（复用 stats-behavior 画像口径，无样本为 null）。 */
export const MODEL_TIMELINE_BEHAVIOR_FEATURES: readonly ModelTimelineFeature[] = [
  'thinkRate',
  'toolTurnRate',
  'textTurnRate',
  'thinkAvgChars',
  'charsPerToken',
  'toolErrorRate',
  'cacheHitRate',
  'toolsPerToolTurn',
  'delegateRate',
]

export const MODEL_TIMELINE_FEATURES: readonly ModelTimelineFeature[] = [
  ...MODEL_TIMELINE_USAGE_FEATURES,
  ...MODEL_TIMELINE_BEHAVIOR_FEATURES,
]

/** 每个特征的单位（展示层按单位格式化数值与 y 轴）。 */
export const MODEL_TIMELINE_FEATURE_UNITS: Record<ModelTimelineFeature, ModelTimelineUnit> = {
  calls: 'count',
  tokens: 'tokens',
  duration: 'duration',
  toolCalls: 'count',
  thinkingChars: 'chars',
  cost: 'cost',
  thinkRate: 'percent',
  toolTurnRate: 'percent',
  textTurnRate: 'percent',
  thinkAvgChars: 'chars',
  charsPerToken: 'ratio',
  toolErrorRate: 'percent',
  cacheHitRate: 'percent',
  toolsPerToolTurn: 'ratio',
  delegateRate: 'percent',
}

/** 行为特征 → BehaviorProfile 字段（null 语义原样透传）。 */
const BEHAVIOR_FIELD: Partial<Record<ModelTimelineFeature, keyof BehaviorProfile>> = {
  thinkRate: 'thinkRate',
  toolTurnRate: 'toolTurnRate',
  textTurnRate: 'textTurnRate',
  thinkAvgChars: 'thinkAvgChars',
  charsPerToken: 'charsPerToken',
  toolErrorRate: 'toolErrorRate',
  cacheHitRate: 'cacheHitRate',
  toolsPerToolTurn: 'toolsPerToolTurn',
  delegateRate: 'delegateRate',
}

export interface ModelTimelineBucket { // oe-exempt:20261231:framework:趋势时间桶契约（唯一声明处，跨 core/renderer 消费）
  /** 桶键：日 = 日期；周 = 周一日期；月 = `YYYY-MM-01`。 */
  key: string
  /** 桶在区间内的首日（含）。 */
  start: string
  /** 桶在区间内的末日（含）。 */
  end: string
  /** x 轴短标签。 */
  label: string
}

export interface ModelTimelineSeries { // oe-exempt:20261231:framework:趋势序列契约（唯一声明处，跨 core/renderer 消费）
  feature: ModelTimelineFeature
  unit: ModelTimelineUnit
  /** 与 buckets 一一对齐；行为特征无样本桶为 null。 */
  values: (number | null)[]
  /** 分类色（按特征在 MODEL_TIMELINE_FEATURES 的固定序取色，勾选变化不改色）。 */
  color: string
}

export interface ModelTimelineResult { // oe-exempt:20261231:framework:趋势结果契约（唯一声明处，跨 core/renderer 消费）
  modelKey: string
  granularity: ModelTimelineGranularity
  buckets: ModelTimelineBucket[]
  series: ModelTimelineSeries[]
}

export interface ModelTimelineOptions { // oe-exempt:20261231:framework:趋势入参契约（唯一声明处）
  modelKey: string
  start: string
  end: string
  granularity: ModelTimelineGranularity
  features: readonly ModelTimelineFeature[]
}

const DAYS_PER_WEEK = 7
const SUNDAY_TO_MONDAY_SHIFT = 6
const ISO_YEAR_MONTH_LENGTH = 7

function mondayOf(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const day = new Date(y!, (m ?? 1) - 1, d ?? 1).getDay()
  const offset = (day + SUNDAY_TO_MONDAY_SHIFT) % DAYS_PER_WEEK
  return addDaysISO(date, -offset)
}

function bucketKeyOf(date: string, granularity: ModelTimelineGranularity): string {
  switch (granularity) {
    case 'day': return date
    case 'week': return mondayOf(date)
    case 'month': return `${date.slice(0, ISO_YEAR_MONTH_LENGTH)}-01`
  }
}

function bucketLabelOf(key: string, granularity: ModelTimelineGranularity): string {
  return granularity === 'month' ? key.slice(0, ISO_YEAR_MONTH_LENGTH) : shortDate(key)
}

/** 区间内时间桶（升序；周/月在区间边缘裁剪为区间内的首末日）。 */
export function buildTimelineBuckets(
  start: string,
  end: string,
  granularity: ModelTimelineGranularity,
): ModelTimelineBucket[] {
  const buckets: ModelTimelineBucket[] = []
  for (const date of datesInRange(start, end)) {
    const key = bucketKeyOf(date, granularity)
    const last = buckets[buckets.length - 1]
    if (last && last.key === key) {
      last.end = date
    } else {
      buckets.push({ key, start: date, end: date, label: bucketLabelOf(key, granularity) })
    }
  }
  return buckets
}

function usageValueOf(feature: ModelTimelineFeature, totals: ReturnType<typeof aggregateStatsTotals>): number | null {
  switch (feature) {
    case 'calls': return totals.calls
    case 'tokens': return tokenTotal(totals)
    case 'duration': return totals.durationMs
    case 'toolCalls': return totals.toolCalls
    case 'thinkingChars': return totals.thinkingChars
    case 'cost': return totals.costUSD
    default: return null
  }
}

function behaviorValueOf(feature: ModelTimelineFeature, profile: BehaviorProfile | null): number | null {
  if (profile === null) return null
  const field = BEHAVIOR_FIELD[feature]
  if (field === undefined) return null
  const value = profile[field]
  return typeof value === 'number' ? value : null
}

function featureColorOf(feature: ModelTimelineFeature): string {
  return seriesColor(MODEL_TIMELINE_FEATURES.indexOf(feature))
}

/**
 * 单模型多特征时间序列。区间外 / 其他模型的行不参与；未选特征不产出序列。
 * 行为特征逐桶复用 `buildBehaviorProfiles`（分母 observedCalls 排除 zcode 行的口径自动一致）。
 */
export function buildModelTimeline(rows: readonly UsageStatsRow[], opts: ModelTimelineOptions): ModelTimelineResult {
  const buckets = buildTimelineBuckets(opts.start, opts.end, opts.granularity)
  const modelRows = rows.filter((r) => modelKeyOf(r) === opts.modelKey && r.date >= opts.start && r.date <= opts.end)
  const perBucket = buckets.map((bucket) => {
    const bucketRows = modelRows.filter((r) => r.date >= bucket.start && r.date <= bucket.end)
    const totals = aggregateStatsTotals(bucketRows, bucket.start, bucket.end)
    const profile = buildBehaviorProfiles(bucketRows, bucket, new Set([opts.modelKey]), 'calls', 'desc')[0] ?? null
    return { totals, profile }
  })
  const series: ModelTimelineSeries[] = opts.features.map((feature) => ({
    feature,
    unit: MODEL_TIMELINE_FEATURE_UNITS[feature],
    values: perBucket.map(({ totals, profile }) =>
      MODEL_TIMELINE_USAGE_FEATURES.includes(feature)
        ? usageValueOf(feature, totals)
        : behaviorValueOf(feature, profile),
    ),
    color: featureColorOf(feature),
  }))
  return { modelKey: opts.modelKey, granularity: opts.granularity, buckets, series }
}

/** 区间内模型按调用次数降序（并列按 provider/model 升序）；用于趋势卡默认模型与模型胶囊顺序。 */
export function rankInRangeModels(
  rows: readonly UsageStatsRow[],
  start: string,
  end: string,
): { key: string; provider: string; model: string; calls: number }[] {
  const acc = new Map<string, { key: string; provider: string; model: string; calls: number }>()
  for (const r of rows) {
    if (r.date < start || r.date > end) continue
    const key = modelKeyOf(r)
    const cur = acc.get(key) ?? { key, provider: r.provider, model: r.model, calls: 0 }
    cur.calls += r.calls
    acc.set(key, cur)
  }
  return [...acc.values()]
    .filter((m) => m.calls > 0)
    .sort((a, b) => b.calls - a.calls || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}
