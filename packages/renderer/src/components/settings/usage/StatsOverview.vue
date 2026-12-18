<!--
  StatsOverview · 大盘指标区（第一张卡片的左半）。
  区间文案 + 快捷区间按钮 + 6 项指标（调用次数 / 总耗时 / Token 用量 / 工具调用 / 思考字符 / 成本合计）
  与环比上一周期（等长紧邻区间）。数值全部来自父级传入的 stats-compare 合计，本组件只格式化。
  响应式：≥768 六列一行；≤767 两列。
-->
<template>
  <div class="flex min-w-0 flex-col gap-[12px]" data-testid="stats-overview">
    <div class="flex flex-wrap items-start justify-between gap-[8px]">
      <p class="min-w-0 font-mono text-[length:var(--text-xs)] text-neutral-mid" data-testid="stats-range-text">
        {{ rangeText }}
      </p>
      <div class="flex flex-wrap gap-[4px]" role="group" :aria-label="t('settings.usage.overviewTitle')">
        <Button
          v-for="d in QUICK_RANGE_DAYS"
          :key="d"
          variant="ghost"
          :aria-pressed="isQuickActive(d)"
          :data-testid="`stats-quick-${d}`"
          class="h-[24px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] hover:bg-transparent"
          :class="isQuickActive(d) ? 'bg-surface-hover font-semibold text-neutral-fg' : 'text-neutral-mid'"
          @click="emit('quickRange', d)"
        >
          {{ quickLabel(d) }}
        </Button>
      </div>
    </div>

    <div class="grid grid-cols-2 gap-[8px] md:grid-cols-6">
      <div
        v-for="m in metrics"
        :key="m.metric"
        class="rounded-[var(--radius)] bg-bg-input px-[10px] py-[8px]"
        :data-testid="`stats-overview-${m.metric}`"
      >
        <div class="truncate text-[length:var(--text-2xs)] text-neutral-mid">{{ m.label }}</div>
        <div class="mt-[2px] font-mono text-[length:var(--text-lg)] tabular-nums text-neutral-fg">{{ m.value }}</div>
        <div class="mt-[2px] flex items-center gap-[4px] font-mono text-[length:var(--text-2xs)]">
          <span class="text-neutral-dim">{{ t('settings.usage.deltaLabel') }}</span>
          <span class="tabular-nums" :class="m.delta === null ? 'text-neutral-dim' : 'text-neutral-fg-2'" :data-testid="`stats-delta-${m.metric}`">
            {{ m.deltaText }}
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import {
  addDaysISO,
  computeDeltaText,
  fmtCharsCompact,
  fmtDurationCompact,
  fmtInt,
  fmtTokensCompact,
  metricValue,
  rangeDays,
  cnDate,
  type StatsMetric,
  type StatsTotals,
} from '@taiji/core'
import { QUICK_RANGE_DAYS, QUICK_RANGE_WEEKS } from './use-stats-page-state'

const props = defineProps<{
  totals: StatsTotals
  prevTotals: StatsTotals
  start: string
  end: string
  today: string
}>()

const emit = defineEmits<{
  (e: 'quickRange', days: number): void
}>()

const { t } = useI18n()

/** 概要区指标 = stats-compare 五指标 + 成本合计（cost 不入 StatsMetric：图表/CSV 不按成本切换，仅概要展示）。 */
type OverviewMetric = StatsMetric | 'cost'

const OVERVIEW_METRICS: readonly OverviewMetric[] = ['calls', 'duration', 'tokens', 'tools', 'thinking', 'cost']

const METRIC_LABEL_KEY: Record<OverviewMetric, string> = {
  calls: 'settings.usage.metricCalls',
  duration: 'settings.usage.metricDuration',
  tokens: 'settings.usage.overviewTokens',
  tools: 'settings.usage.metricTools',
  thinking: 'settings.usage.metricThinking',
  cost: 'settings.usage.overviewCost',
}

function fmt(metric: StatsMetric, value: number): string {
  switch (metric) {
    case 'calls': return fmtInt(value)
    case 'duration': return fmtDurationCompact(value)
    case 'tokens': return fmtTokensCompact(value)
    case 'tools': return fmtInt(value)
    case 'thinking': return fmtCharsCompact(value)
  }
}

const COST_COMPACT_THRESHOLD = 100
const COST_DECIMALS = 2

/** 费用展示口径：大额取整、小额保留两位。 */
function fmtCost(value: number): string {
  if (!Number.isFinite(value)) return '—'
  return `$${value >= COST_COMPACT_THRESHOLD ? value.toFixed(0) : value.toFixed(COST_DECIMALS)}`
}

function overviewValue(totals: StatsTotals, metric: OverviewMetric): number {
  return metric === 'cost' ? totals.costUSD : metricValue(totals, metric)
}

const metrics = computed(() => OVERVIEW_METRICS.map((metric) => {
  const cur = overviewValue(props.totals, metric)
  const prev = overviewValue(props.prevTotals, metric)
  const delta = computeDeltaText(cur, prev)
  return {
    metric,
    label: t(METRIC_LABEL_KEY[metric]),
    value: metric === 'cost' ? fmtCost(cur) : fmt(metric, cur),
    delta,
    deltaText: delta === null ? '—' : delta === 'new' ? t('settings.usage.deltaNew') : delta,
  }
}))

const rangeText = computed(() => t('settings.usage.overviewRange', {
  start: cnDate(props.start),
  end: cnDate(props.end),
  days: rangeDays(props.start, props.end),
}))

function isQuickActive(days: number): boolean {
  return props.end === props.today && props.start === addDaysISO(props.today, -(days - 1))
}

function quickLabel(days: number): string {
  const weeks = QUICK_RANGE_WEEKS.get(days)
  return weeks === undefined ? t('settings.usage.quickDays', { n: days }) : t('settings.usage.quickWeeks', { n: weeks })
}
</script>
