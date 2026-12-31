<!--
  UsagePage · 统计页编排（入口路径不变，SettingsModal 按 view='usage' 挂载）。
  数据源单一：账本 usage.getAnalysis（getUsageAnalysis，rangeDays 0 全量）→ statsRows → core stats-compare。
  布局：页头（标题 / 描述 + 导出 CSV / 重置）→ 卡片一（大盘指标 + 日历）→ 卡片二（对比）→ 页脚工具区。
  状态、默认值与联动规则全部在 use-stats-page-state.ts；本文件只做加载态 / 错误重试 / 空态 / 导出与事件接线。
-->
<template>
  <div class="flex flex-col" data-testid="usage-page">
    <div class="page-head flex-wrap">
      <div class="head-text">
        <h1 class="title">{{ t('settings.menu.usage') }}</h1>
        <p class="desc">{{ t('settings.menu.usageDesc') }}</p>
      </div>
      <div v-if="ready && rows.length > 0" class="head-actions max-[420px]:w-full">
        <Button
          variant="secondary"
          data-testid="stats-export-csv"
          class="h-[32px] gap-[6px] px-[12px] text-[length:var(--text-sm)] max-[420px]:flex-1"
          @click="exportCsv"
        >
          <Download class="size-[14px]" />
          {{ t('settings.usage.exportCsv') }}
        </Button>
        <Button
          variant="ghost"
          data-testid="stats-reset"
          :title="t('settings.usage.resetDesc')"
          class="h-[32px] px-[12px] text-[length:var(--text-sm)] text-neutral-mid max-[420px]:flex-1"
          @click="model.reset()"
        >
          {{ t('settings.usage.reset') }}
        </Button>
      </div>
    </div>

    <div
      v-if="error"
      data-testid="usage-error-state"
      role="alert"
      class="flex flex-col gap-3 rounded-[var(--radius)] border border-[var(--danger-soft)] bg-[var(--danger-soft)] p-4"
    >
      <p class="text-[length:var(--text-sm)] text-danger">{{ error }}</p>
      <Button
        variant="secondary"
        data-testid="usage-retry-btn"
        class="h-[32px] w-fit px-[12px] text-[length:var(--text-sm)]"
        @click="model.load()"
      >
        {{ t('settings.usage.retry') }}
      </Button>
    </div>

    <div v-else-if="loading && !ready" class="flex items-center gap-2 py-8 text-[length:var(--text-sm)] text-neutral-mid" role="status">
      <Loader2 class="size-4 animate-spin" />
      <span>{{ t('settings.usage.loading') }}</span>
    </div>

    <div
      v-else-if="ready && rows.length === 0"
      data-testid="usage-empty-state"
      class="flex flex-col items-center px-[16px] py-[40px] text-center"
    >
      <div class="mb-[12px] grid size-[64px] place-items-center rounded-full border-[1.5px] border-dashed border-[var(--border-strong)] text-neutral-mid">
        <BarChart3 class="size-[26px]" />
      </div>
      <p class="text-[length:var(--text-base)] font-semibold text-neutral-fg">{{ t('settings.usage.emptyTitle') }}</p>
      <p class="mt-[6px] max-w-[360px] text-[length:var(--text-sm)] text-neutral-mid">{{ t('settings.usage.emptyDesc') }}</p>
      <StatsUtilityFooter v-if="data" class="w-full" :generated-at="data.generatedAt" :ingest="data.ingest" @cleared="model.load()" />
    </div>

    <template v-else-if="ready">
      <GroupCard data-testid="stats-overview-card">
        <template #head>
          <div class="gc-head-text">
            <h3 class="gc-title">{{ t('settings.usage.overviewTitle') }}</h3>
            <div class="gc-sub">{{ t('settings.usage.calendarHint') }}</div>
          </div>
        </template>
        <div class="grid gap-[16px] px-[16px] py-[12px] lg:grid-cols-[minmax(0,1fr)_auto]">
          <StatsOverview
            :totals="totals"
            :prev-totals="prevTotals"
            :start="state.start"
            :end="state.end"
            :today="today"
            @quick-range="model.setQuickRange($event)"
          />
          <StatsCalendar :heat="heatmap" :range="{ start: state.start, end: state.end }" :today="today" :max="heatmapMax" @select="model.setRange($event.start, $event.end)" />
        </div>
      </GroupCard>

      <StatsCompareCard
        :series="comparison.series"
        :x-dates="comparison.xDates"
        :metric="state.metric"
        :chart-type="state.chartType"
        :dimension="state.dimension"
        :catalog="catalog"
        :selected-models="state.selectedModels"
        :provider-states="providerStates"
        :range-dates="rangeDates"
        :selected-dates="state.selectedDates"
        :table-rows="tableRows"
        :sort-key="state.sortKey"
        :sort-dir="state.sortDir"
        :expanded="state.expanded"
        @update:dimension="model.setDimension"
        @update:metric="model.setMetric"
        @update:chart-type="model.setChartType"
        @toggle-hidden="model.toggleHidden"
        @set-sort="model.setSort"
        @toggle-expand="model.toggleExpand"
        @toggle-model="model.toggleModel"
        @set-provider="model.setProvider($event.provider, $event.on)"
        @select-all-models="model.selectAllModels"
        @clear-models="model.clearModels"
        @toggle-date="model.toggleDate"
        @select-all-dates="model.selectAllDates"
        @clear-dates="model.clearDates"
      />

      <StatsBehaviorCard :rows="rows" :start="state.start" :end="state.end" />

      <StatsModelTimelineCard :rows="rows" :start="state.start" :end="state.end" />

      <StatsUtilityFooter v-if="data" :generated-at="data.generatedAt" :ingest="data.ingest" @cleared="model.load()" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Download, Loader2, BarChart3 } from '@lucide/vue'
import { GroupCard } from '@taiji/ui/features/settings'
import { statsCsvFilename } from '@taiji/core'
import { Button } from '@/components/ui/button'
import { useToast } from '@/composables/useToast'
import StatsBehaviorCard from './StatsBehaviorCard.vue'
import StatsModelTimelineCard from './StatsModelTimelineCard.vue'
import StatsCalendar from './StatsCalendar.vue'
import StatsCompareCard from './StatsCompareCard.vue'
import StatsOverview from './StatsOverview.vue'
import StatsUtilityFooter from './StatsUtilityFooter.vue'
import { useStatsPageState } from './use-stats-page-state'

const { t } = useI18n()
const { info: toastInfo, error: toastError } = useToast()

const model = useStatsPageState()
const {
  state, data, loading, error, today, rows, catalog, totals, prevTotals, comparison, tableRows, heatmap, heatmapMax, rangeDates, providerStates,
} = model

const ready = computed(() => data.value !== null)

onMounted(() => {
  void model.load()
})

/** 导出当前比较表（core buildStatsCsv 已带 BOM）：Blob + 下载锚点 + toast；失败显式提示。 */
function exportCsv(): void {
  try {
    const blob = new Blob([model.buildCsv()], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = statsCsvFilename(state.start, state.end)
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
    toastInfo(t('settings.usage.csvExported'))
  } catch (e) {
    toastError(t('settings.usage.csvFailed', { message: e instanceof Error ? e.message : String(e) }))
  }
}
</script>
