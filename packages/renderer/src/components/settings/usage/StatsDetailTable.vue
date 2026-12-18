<!--
  StatsDetailTable · 明细比较表（div 网格，不用原生 table）。
  列：对象（色块 + 名称 + 副标题 + 展开钮）/ 调用次数 / 总耗时 / 平均耗时 / 思考字符 / 工具调用 / Token 总量。
  - 数值列右对齐 + tabular-nums；表头按钮排序（aria-sort + ▲▼ 图标；首次点击降序，再点切换——由父级裁决）。
  - 展开行占满宽度：左「工具调用分布」（中文名 / 比例条 / 次数 / 百分比，最小 4%），右「构成与拆分」
    （思考触发率 / 平均思考字符 / 输入·输出·缓存 Token / 活跃天数 / 日均调用）。
  - 图例隐藏不影响本表（父级传全部序列）；空集合显示文案。
  - data-sort / data-expand 稳定标识供焦点恢复与探针定位；≤767 容器内横向滚动。
-->
<template>
  <div class="flex flex-col" data-testid="stats-table">
    <div v-if="rows.length === 0" class="py-[24px] text-center text-[length:var(--text-sm)] text-neutral-dim" data-testid="stats-table-empty">
      {{ t('settings.usage.tableEmpty') }}
    </div>
    <div v-else class="overflow-x-auto">
      <div class="min-w-[720px]">
        <div
          role="row"
          class="grid grid-cols-[minmax(160px,1.6fr)_repeat(6,minmax(88px,1fr))] items-center gap-x-[8px] border-b border-hairline px-[10px] py-[4px]"
        >
          <div role="columnheader" class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.usage.colObject') }}</div>
          <div
            v-for="c in SORT_COLUMNS"
            :key="c.key"
            role="columnheader"
            :aria-sort="ariaSort(c.key)"
            class="flex justify-end"
          >
            <Button
              variant="ghost"
              :data-testid="`stats-sort-${c.key}`"
              :data-sort="c.key"
              class="h-[24px] gap-[2px] rounded-[var(--radius-sm)] px-[4px] text-[length:var(--text-xs)] hover:bg-transparent"
              :class="sortKey === c.key ? 'font-semibold text-neutral-fg' : 'text-neutral-mid'"
              @click="emit('sort', c.key)"
            >
              <span>{{ t(c.label) }}</span>
              <ChevronDown v-if="sortKey === c.key && sortDir === 'desc'" class="size-[12px]" />
              <ChevronUp v-else-if="sortKey === c.key" class="size-[12px]" />
            </Button>
          </div>
        </div>

        <template v-for="s in rows" :key="seriesKey(s)">
          <div
            role="row"
            class="grid grid-cols-[minmax(160px,1.6fr)_repeat(6,minmax(88px,1fr))] items-center gap-x-[8px] border-b border-hairline px-[10px] py-[6px]"
            :data-series-key="seriesKey(s)"
            data-testid="stats-row"
          >
            <div role="cell" class="flex min-w-0 items-center gap-[8px]">
              <span class="size-[10px] shrink-0 rounded-[2px]" :style="{ background: s.color }" aria-hidden="true" />
              <div class="min-w-0">
                <div class="truncate text-[length:var(--text-sm)] text-neutral-fg">{{ s.label }}</div>
                <div v-if="s.sub" class="truncate font-mono text-[length:var(--text-2xs)] text-neutral-dim">{{ s.sub }}</div>
              </div>
              <Button
                variant="ghost"
                :data-testid="`stats-expand-${seriesKey(s)}`"
                :data-expand="seriesKey(s)"
                :aria-expanded="expanded.has(seriesKey(s))"
                :aria-label="expandLabel(s)"
                class="ml-auto size-[24px] shrink-0 rounded-[var(--radius-sm)] text-neutral-mid"
                @click="emit('toggleExpand', seriesKey(s))"
              >
                <ChevronDown class="size-[14px] transition-transform duration-[var(--duration-fast)] ease-[var(--ease)]" :class="expanded.has(seriesKey(s)) ? 'rotate-180' : ''" />
              </Button>
            </div>
            <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtInt(s.totals.calls) }}</div>
            <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtDuration(s.totals.durationMs) }}</div>
            <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ avgDuration(s) }}</div>
            <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtChars(s.totals.thinkingChars) }}</div>
            <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtInt(s.totals.toolCalls) }}</div>
            <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtTokens(tokenTotal(s.totals)) }}</div>
          </div>

          <div
            v-if="expanded.has(seriesKey(s))"
            role="row"
            class="border-b border-hairline bg-bg-input"
            :data-testid="`stats-expanded-${seriesKey(s)}`"
          >
            <div class="grid gap-[16px] px-[10px] py-[10px] md:grid-cols-2">
              <div class="min-w-0">
                <div class="text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t('settings.usage.toolsTitle') }}</div>
                <p v-if="toolsOf(s).length === 0" class="mt-[4px] text-[length:var(--text-sm)] text-neutral-dim">{{ t('settings.usage.noTools') }}</p>
                <div v-for="tool in toolsOf(s)" :key="tool.name" class="mt-[4px] flex items-center gap-[8px]">
                  <span class="w-[110px] shrink-0 truncate text-right font-mono text-[length:var(--text-xs)] text-neutral-fg-2" :title="tool.name">{{ toolDisplayName(tool.name) }}</span>
                  <span class="h-[6px] flex-1 overflow-hidden rounded-[var(--radius-sm)] bg-bg-card" aria-hidden="true">
                    <span class="block h-full rounded-[var(--radius-sm)]" :style="{ width: `${tool.pct}%`, background: s.color, opacity: 0.75 }" />
                  </span>
                  <span class="w-[110px] shrink-0 font-mono text-[length:var(--text-xs)] tabular-nums text-neutral-mid">{{ tool.count }} · {{ tool.pct }}%</span>
                </div>
              </div>
              <div class="min-w-0">
                <div class="text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t('settings.usage.compositionTitle') }}</div>
                <dl class="mt-[4px] grid grid-cols-[auto_1fr] gap-x-[12px] gap-y-[3px] text-[length:var(--text-xs)]">
                  <dt class="text-neutral-mid">{{ t('settings.usage.thinkRate') }}</dt>
                  <dd class="font-mono tabular-nums text-neutral-fg-2">{{ thinkRate(s) }}</dd>
                  <dt class="text-neutral-mid">{{ t('settings.usage.avgThinkChars') }}</dt>
                  <dd class="font-mono tabular-nums text-neutral-fg-2">{{ avgThinkChars(s) }}</dd>
                  <dt class="text-neutral-mid">{{ t('settings.usage.inputTokens') }}</dt>
                  <dd class="font-mono tabular-nums text-neutral-fg-2">{{ fmtTokensCompact(s.totals.input) }}</dd>
                  <dt class="text-neutral-mid">{{ t('settings.usage.outputTokens') }}</dt>
                  <dd class="font-mono tabular-nums text-neutral-fg-2">{{ fmtTokensCompact(s.totals.output) }}</dd>
                  <dt class="text-neutral-mid">{{ t('settings.usage.cacheTokens') }}</dt>
                  <dd class="font-mono tabular-nums text-neutral-fg-2">{{ fmtTokensCompact(s.totals.cacheRead + s.totals.cacheWrite) }}</dd>
                  <dt class="text-neutral-mid">{{ t('settings.usage.activeDays') }}</dt>
                  <dd class="font-mono tabular-nums text-neutral-fg-2">{{ activeDaysOf(s) }}</dd>
                  <dt class="text-neutral-mid">{{ t('settings.usage.dailyAvgCalls') }}</dt>
                  <dd class="font-mono tabular-nums text-neutral-fg-2">{{ dailyAvg(s) }}</dd>
                </dl>
              </div>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronUp } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import {
  activeDaysOf,
  dailyAvgCalls,
  fmtChars,
  fmtDuration,
  fmtInt,
  fmtTokens,
  fmtTokensCompact,
  seriesKey,
  tokenTotal,
  toolDisplayName,
  type StatsSeries,
  type StatsSortDir,
  type StatsSortKey,
} from '@taiji/core'

const props = defineProps<{
  rows: StatsSeries[]
  sortKey: StatsSortKey
  sortDir: StatsSortDir
  expanded: Set<string>
}>()

const emit = defineEmits<{
  (e: 'sort', key: StatsSortKey): void
  (e: 'toggleExpand', key: string): void
}>()

const { t } = useI18n()

const PERCENT_SCALE = 100
const MIN_TOOL_BAR_PERCENT = 4
const DAILY_AVG_DECIMALS = 1
const NOT_AVAILABLE = '—'

const SORT_COLUMNS: readonly { key: StatsSortKey; label: string }[] = [
  { key: 'calls', label: 'settings.usage.colCalls' },
  { key: 'durationMs', label: 'settings.usage.colDuration' },
  { key: 'avgDuration', label: 'settings.usage.colAvgDuration' },
  { key: 'thinkingChars', label: 'settings.usage.colThinking' },
  { key: 'toolCalls', label: 'settings.usage.colToolCalls' },
  { key: 'tokens', label: 'settings.usage.colTokens' },
]

function ariaSort(key: StatsSortKey): 'ascending' | 'descending' | 'none' {
  if (props.sortKey !== key) return 'none'
  return props.sortDir === 'desc' ? 'descending' : 'ascending'
}

function expandLabel(s: StatsSeries): string {
  const key = seriesKey(s)
  return props.expanded.has(key) ? t('settings.usage.collapseAria', { name: s.label }) : t('settings.usage.expandAria', { name: s.label })
}

function avgDuration(s: StatsSeries): string {
  return s.totals.calls > 0 ? fmtDuration(s.totals.durationMs / s.totals.calls) : NOT_AVAILABLE
}

function thinkRate(s: StatsSeries): string {
  return s.totals.calls > 0 ? `${Math.round((s.totals.thinkingCount / s.totals.calls) * PERCENT_SCALE)}%` : NOT_AVAILABLE
}

function avgThinkChars(s: StatsSeries): string {
  return s.totals.thinkingCount > 0 ? fmtInt(s.totals.thinkingChars / s.totals.thinkingCount) : NOT_AVAILABLE
}

function dailyAvg(s: StatsSeries): string {
  const v = dailyAvgCalls(s.totals, activeDaysOf(s))
  return v === null ? NOT_AVAILABLE : v.toFixed(DAILY_AVG_DECIMALS)
}

function toolsOf(s: StatsSeries): { name: string; count: number; pct: number }[] {
  const total = s.totals.toolCalls
  return Object.entries(s.totals.tools)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, count]) => ({
      name,
      count,
      pct: total > 0 ? Math.max(MIN_TOOL_BAR_PERCENT, Math.round((count / total) * PERCENT_SCALE)) : 0,
    }))
}
</script>
