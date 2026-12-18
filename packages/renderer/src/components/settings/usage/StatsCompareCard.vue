<!--
  StatsCompareCard · 对比卡（单卡编排：头部维度/图型分段 → 第二行指标分段 → 模型筛选 → 图表 → 图例 → 分隔 → 明细表）。
  单一事实来源：图表与明细表消费同一组序列（父级传入 comparison.series 与其排序视图 tableRows），
  图例隐藏只经 toggleHidden 交给父级，图表按 hidden 过滤、表格不过滤。
  三种空态：无模型选择（任意维度，按钮 全选模型）/ 按日期无选日期（按钮 全选区间日期）/ 区间内无可比对象（无按钮）；
  「全部隐藏」空态由 StatsChart 自承（图例仍在本卡显示）。
-->
<template>
  <GroupCard
    class="[&_.group-head]:flex-wrap [&_.head-right]:min-w-0 [&_.head-right]:flex-wrap [&_.head-right]:justify-end"
    data-testid="stats-compare-card"
  >
    <template #head>
      <div class="gc-head-text">
        <h3 class="gc-title">{{ t('settings.usage.compareTitle') }}</h3>
        <div class="gc-sub">{{ t('settings.usage.compareDesc') }}</div>
      </div>
    </template>
    <template #actions>
      <StatsSegment
        :options="DIMENSION_OPTIONS"
        :model-value="dimension"
        :label="t('settings.usage.dimLabel')"
        test-prefix="stats-dim"
        @update:model-value="emit('update:dimension', $event as StatsDimension)"
      />
      <StatsSegment
        :options="CHART_TYPE_OPTIONS"
        :model-value="chartType"
        :label="t('settings.usage.chartTypeLabel')"
        test-prefix="stats-charttype"
        @update:model-value="emit('update:chartType', $event as StatsChartType)"
      />
    </template>

    <div class="flex flex-col gap-[12px] px-[16px] py-[12px]">
      <div class="flex flex-wrap items-center gap-[8px]">
        <StatsSegment
          :options="METRIC_OPTIONS"
          :model-value="metric"
          :label="t('settings.usage.metricLabel')"
          test-prefix="stats-metric"
          @update:model-value="emit('update:metric', $event as StatsMetric)"
        />
      </div>

      <StatsModelFilter
        :catalog="catalog"
        :selected-models="selectedModels"
        :provider-states="providerStates"
        :dimension="dimension"
        :range-dates="rangeDates"
        :selected-dates="selectedDates"
        @toggle-model="emit('toggleModel', $event)"
        @set-provider="emit('setProvider', $event)"
        @select-all-models="emit('selectAllModels')"
        @clear-models="emit('clearModels')"
        @toggle-date="emit('toggleDate', $event)"
        @select-all-dates="emit('selectAllDates')"
        @clear-dates="emit('clearDates')"
      />

      <div
        v-if="empty"
        class="flex flex-col items-center rounded-[var(--radius)] border border-dashed border-[var(--border-strong)] px-[16px] py-[32px] text-center"
        data-testid="stats-compare-empty"
        role="status"
      >
        <p class="text-[length:var(--text-base)] font-semibold text-neutral-fg">{{ emptyTitle }}</p>
        <p v-if="emptyDesc" class="mt-[4px] max-w-[360px] text-[length:var(--text-sm)] text-neutral-mid">{{ emptyDesc }}</p>
        <Button
          v-if="emptyAction"
          variant="secondary"
          data-testid="stats-empty-action"
          class="mt-[12px] h-[28px] px-[12px] text-[length:var(--text-xs)]"
          @click="emptyAction()"
        >
          {{ emptyActionLabel }}
        </Button>
      </div>
      <template v-else>
        <StatsChart :series="series" :x-dates="xDates" :metric="metric" :chart-type="chartType" />
        <div class="flex flex-wrap items-center gap-[4px]" role="group" :aria-label="t('settings.usage.legendTitle')">
          <span class="mr-[4px] text-[length:var(--text-xs)] text-neutral-dim">{{ t('settings.usage.legendTitle') }}</span>
          <Button
            v-for="s in series"
            :key="seriesKey(s)"
            variant="ghost"
            :aria-pressed="!s.hidden"
            :aria-label="t('settings.usage.legendToggleAria', { name: s.label })"
            :data-series-key="seriesKey(s)"
            :data-testid="`stats-legend-${seriesKey(s)}`"
            class="h-[24px] gap-[6px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] hover:bg-transparent"
            :class="s.hidden ? 'opacity-[0.45] text-neutral-mid' : 'text-neutral-fg-2'"
            @click="emit('toggleHidden', seriesKey(s))"
          >
            <span class="size-[10px] shrink-0 rounded-[2px]" :style="{ background: s.color }" aria-hidden="true" />
            <span class="font-mono">{{ s.label }}</span>
            <span v-if="s.sub" class="font-mono text-neutral-dim">{{ s.sub }}</span>
          </Button>
        </div>
      </template>

      <div class="border-t border-hairline" aria-hidden="true" />

      <StatsDetailTable
        :rows="empty ? [] : tableRows"
        :sort-key="sortKey"
        :sort-dir="sortDir"
        :expanded="expanded"
        @sort="emit('setSort', $event)"
        @toggle-expand="emit('toggleExpand', $event)"
      />
    </div>
  </GroupCard>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { GroupCard } from '@taiji/ui/features/settings'
import { Button } from '@/components/ui/button'
import {
  seriesKey,
  STATS_METRICS,
  type ProviderSelectionState,
  type StatsChartType,
  type StatsDimension,
  type StatsMetric,
  type StatsModelCatalog,
  type StatsSeries,
  type StatsSortDir,
  type StatsSortKey,
} from '@taiji/core'
import StatsChart from './StatsChart.vue'
import StatsDetailTable from './StatsDetailTable.vue'
import StatsModelFilter from './StatsModelFilter.vue'
import StatsSegment, { type StatsSegmentOption } from './StatsSegment.vue'

const props = defineProps<{
  series: StatsSeries[]
  xDates: string[]
  metric: StatsMetric
  chartType: StatsChartType
  dimension: StatsDimension
  catalog: StatsModelCatalog
  selectedModels: Set<string>
  providerStates: Map<string, ProviderSelectionState>
  rangeDates: string[]
  selectedDates: string[]
  tableRows: StatsSeries[]
  sortKey: StatsSortKey
  sortDir: StatsSortDir
  expanded: Set<string>
}>()

const emit = defineEmits<{
  (e: 'update:dimension', d: StatsDimension): void
  (e: 'update:metric', m: StatsMetric): void
  (e: 'update:chartType', c: StatsChartType): void
  (e: 'toggleHidden', key: string): void
  (e: 'setSort', key: StatsSortKey): void
  (e: 'toggleExpand', key: string): void
  (e: 'toggleModel', key: string): void
  (e: 'setProvider', payload: { provider: string; on: boolean }): void
  (e: 'selectAllModels'): void
  (e: 'clearModels'): void
  (e: 'toggleDate', date: string): void
  (e: 'selectAllDates'): void
  (e: 'clearDates'): void
}>()

const { t } = useI18n()

const METRIC_LABEL_KEY: Record<StatsMetric, string> = {
  calls: 'settings.usage.metricCalls',
  duration: 'settings.usage.metricDuration',
  tokens: 'settings.usage.metricTokens',
  tools: 'settings.usage.metricTools',
  thinking: 'settings.usage.metricThinking',
}
const DIMENSION_OPTIONS = computed<StatsSegmentOption[]>(() => [
  { value: 'model', label: t('settings.usage.dimModel') },
  { value: 'provider', label: t('settings.usage.dimProvider') },
  { value: 'date', label: t('settings.usage.dimDate') },
])
const CHART_TYPE_OPTIONS = computed<StatsSegmentOption[]>(() => [
  { value: 'bar', label: t('settings.usage.chartBar') },
  { value: 'line', label: t('settings.usage.chartLine') },
])
const METRIC_OPTIONS = computed<StatsSegmentOption[]>(() => STATS_METRICS.map((m) => ({ value: m, label: t(METRIC_LABEL_KEY[m]) })))

/** 空态归因：按选择状态区分三种，按钮只在前两种出现。模型选择为空与维度无关——清空模型在任何维度都是可恢复的选择面空态，不得误归因为「区间内无可比对象」。 */
const emptyKind = computed<'models' | 'dates' | 'none'>(() => {
  if (props.dimension === 'model' && props.selectedModels.size === 0) return 'models'
  if (props.dimension === 'date' && props.selectedDates.length === 0) return 'dates'
  if (props.dimension !== 'model' && props.selectedModels.size === 0) return 'models'
  return 'none'
})
const emptyTitle = computed(() => {
  switch (emptyKind.value) {
    case 'models': return t('settings.usage.emptyModelsTitle')
    case 'dates': return t('settings.usage.emptyDatesTitle')
    default: return t('settings.usage.chartNoSeriesTitle')
  }
})
const emptyDesc = computed(() => (emptyKind.value === 'none' ? t('settings.usage.chartNoSeriesDesc') : ''))
/** 空态判定：选择面为空（模型 / 日期）或区间内无可比序列（series 为空）。 */
const empty = computed(() => emptyKind.value !== 'none' || props.series.length === 0)
const emptyAction = computed(() => {
  switch (emptyKind.value) {
    case 'models': return () => emit('selectAllModels')
    case 'dates': return () => emit('selectAllDates')
    default: return null
  }
})
const emptyActionLabel = computed(() => (emptyKind.value === 'dates' ? t('settings.usage.selectAllDates') : t('settings.usage.selectAllModels')))
</script>
