<!--
  StatsModelFilter · 比较对象选择面。
  - Provider 分组三态开关（role=checkbox，aria-checked true/false/mixed；组内全选 → 点击取消本组，
    否则 → 全选本组）；三态判定来自 core providerSelectionState（父级传入）。
  - 模型胶囊（aria-pressed，键 `${provider}/${model}`，显示模型名，组名 = provider）。
  - 计数「已选 N / M 个模型」+ 全选 / 清空模型。
  - 按日期维度时追加日期多选区（MM-DD + 星期）。
  - 稳定 data-provider / data-model / data-date 供重绘后焦点恢复与探针定位。
  响应式：≤767 Provider 组上下堆叠。
-->
<template>
  <div class="flex flex-col gap-[8px]" data-testid="stats-model-filter">
    <div class="flex flex-wrap items-center gap-[6px]">
      <span class="text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t('settings.usage.filterTitle') }}</span>
      <span class="font-mono text-[length:var(--text-xs)] text-neutral-mid" data-testid="stats-selected-models-count">
        {{ t('settings.usage.selectedModelsCount', { selected, total: catalog.keys.length }) }}
      </span>
      <Button
        variant="ghost"
        data-testid="stats-select-all-models"
        class="h-[24px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] text-neutral-mid"
        @click="emit('selectAllModels')"
      >
        {{ t('settings.usage.selectAllModels') }}
      </Button>
      <Button
        variant="ghost"
        data-testid="stats-clear-models"
        class="h-[24px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] text-neutral-mid"
        @click="emit('clearModels')"
      >
        {{ t('settings.usage.clearModels') }}
      </Button>
    </div>

    <div class="flex flex-col gap-[6px] md:flex-row md:flex-wrap">
      <div
        v-for="p in catalog.providers"
        :key="p"
        class="flex flex-wrap items-center gap-[4px] rounded-[var(--radius)] bg-bg-input px-[6px] py-[4px]"
        :data-provider="p"
        data-testid="stats-provider-group"
      >
        <Button
          variant="ghost"
          role="checkbox"
          :aria-checked="providerAria(p)"
          :aria-label="t('settings.usage.providerToggleAria', { provider: p, state: providerStateLabel(p) })"
          :data-provider="p"
          :data-testid="`stats-provider-${p}`"
          class="h-[24px] gap-[6px] rounded-[var(--radius-sm)] px-[6px] text-[length:var(--text-xs)] hover:bg-transparent"
          :class="providerState(p) === 'none' ? 'text-neutral-mid' : 'text-neutral-fg'"
          @click="emit('setProvider', { provider: p, on: providerState(p) !== 'all' })"
        >
          <span
            class="flex size-[14px] shrink-0 items-center justify-center rounded-[3px] border"
            :class="providerState(p) === 'none' ? 'border-border' : 'border-[var(--accent)] bg-[var(--accent)] text-[color:var(--accent-fg)]'"
            aria-hidden="true"
          >
            <Check v-if="providerState(p) === 'all'" class="size-[12px]" />
            <Minus v-else-if="providerState(p) === 'mixed'" class="size-[12px]" />
          </span>
          <span class="font-mono">{{ p }}</span>
        </Button>
        <Button
          v-for="m in catalog.modelsByProvider.get(p) ?? []"
          :key="m"
          variant="ghost"
          :aria-pressed="selectedModels.has(`${p}/${m}`)"
          :aria-label="t('settings.usage.modelToggleAria', { provider: p, model: m })"
          :data-provider="p"
          :data-model="m"
          :data-testid="`stats-model-${p}/${m}`"
          class="h-[24px] rounded-full px-[10px] font-mono text-[length:var(--text-xs)] hover:bg-transparent"
          :class="selectedModels.has(`${p}/${m}`) ? 'bg-accent-soft font-semibold text-accent' : 'text-neutral-mid'"
          @click="emit('toggleModel', `${p}/${m}`)"
        >
          {{ m }}
        </Button>
      </div>
    </div>

    <div v-if="dimension === 'date'" class="flex flex-col gap-[6px] border-t border-hairline pt-[8px]" data-testid="stats-date-filter">
      <div class="flex flex-wrap items-center gap-[6px]">
        <span class="text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t('settings.usage.datesTitle') }}</span>
        <span class="font-mono text-[length:var(--text-xs)] text-neutral-mid" data-testid="stats-selected-dates-count">
          {{ t('settings.usage.selectedDatesCount', { selected: selectedDates.length, total: rangeDates.length }) }}
        </span>
        <Button
          variant="ghost"
          data-testid="stats-select-all-dates"
          class="h-[24px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] text-neutral-mid"
          @click="emit('selectAllDates')"
        >
          {{ t('settings.usage.selectAllDates') }}
        </Button>
        <Button
          variant="ghost"
          data-testid="stats-clear-dates"
          class="h-[24px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] text-neutral-mid"
          @click="emit('clearDates')"
        >
          {{ t('settings.usage.clearDates') }}
        </Button>
      </div>
      <div class="flex flex-wrap gap-[4px]">
        <Button
          v-for="d in rangeDates"
          :key="d"
          variant="ghost"
          :aria-pressed="selectedDates.includes(d)"
          :data-date="d"
          :data-testid="`stats-date-${d}`"
          class="h-[24px] gap-[4px] rounded-full px-[8px] font-mono text-[length:var(--text-xs)] hover:bg-transparent"
          :class="selectedDates.includes(d) ? 'bg-accent-soft font-semibold text-accent' : 'text-neutral-mid'"
          @click="emit('toggleDate', d)"
        >
          <span>{{ shortDate(d) }}</span>
          <span class="font-sans">{{ formatWeekdayShort(d, locale) }}</span>
        </Button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Minus } from '@lucide/vue'
import { Button } from '@/components/ui/button'
import { shortDate, type ProviderSelectionState, type StatsDimension, type StatsModelCatalog } from '@taiji/core'
import { formatWeekdayShort } from './stats-date-format'

const props = defineProps<{
  catalog: StatsModelCatalog
  selectedModels: Set<string>
  providerStates: Map<string, ProviderSelectionState>
  dimension: StatsDimension
  rangeDates: string[]
  selectedDates: string[]
}>()

const emit = defineEmits<{
  (e: 'toggleModel', key: string): void
  (e: 'setProvider', payload: { provider: string; on: boolean }): void
  (e: 'selectAllModels'): void
  (e: 'clearModels'): void
  (e: 'toggleDate', date: string): void
  (e: 'selectAllDates'): void
  (e: 'clearDates'): void
}>()

const { t, locale } = useI18n()

const selected = computed(() => {
  let n = 0
  for (const key of props.catalog.keys) if (props.selectedModels.has(key)) n++
  return n
})

function providerState(provider: string): ProviderSelectionState {
  return props.providerStates.get(provider) ?? 'none'
}

function providerAria(provider: string): 'true' | 'false' | 'mixed' {
  const s = providerState(provider)
  return s === 'all' ? 'true' : s === 'none' ? 'false' : 'mixed'
}

function providerStateLabel(provider: string): string {
  const s = providerState(provider)
  return s === 'all' ? t('settings.usage.providerStateAll') : s === 'none' ? t('settings.usage.providerStateNone') : t('settings.usage.providerStateMixed')
}
</script>
