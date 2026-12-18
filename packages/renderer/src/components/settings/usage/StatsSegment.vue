<!--
  StatsSegment · 统计页分段单选（维度 / 图型 / 指标三处共用）。
  role=radiogroup + 每项 role=radio aria-checked：选中态不只靠颜色（字重 + aria）。
  选中样式 = 设置页工具栏分段范式（surface-hover 底 + semibold）。
-->
<template>
  <div
    role="radiogroup"
    :aria-label="label"
    class="inline-flex shrink-0 items-center gap-[2px] rounded-md border border-hairline bg-bg-input p-[2px]"
  >
    <Button
      v-for="o in options"
      :key="o.value"
      variant="ghost"
      role="radio"
      :aria-checked="o.value === modelValue"
      :data-testid="`${testPrefix}-${o.value}`"
      class="h-[26px] whitespace-nowrap rounded-[var(--radius-sm)] px-[10px] text-[length:var(--text-xs)] hover:bg-transparent"
      :class="o.value === modelValue ? 'bg-surface-hover font-semibold text-neutral-fg' : 'text-neutral-mid'"
      @click="emit('update:modelValue', o.value)"
    >
      {{ o.label }}
    </Button>
  </div>
</template>

<script setup lang="ts">
import { Button } from '@/components/ui/button'

export interface StatsSegmentOption {
  value: string
  label: string
}

defineProps<{
  options: readonly StatsSegmentOption[]
  modelValue: string
  /** 分组无障碍名称（渲染到 role=radiogroup 的 aria-label）。 */
  label: string
  /** data-testid 前缀：`${testPrefix}-${value}`。 */
  testPrefix: string
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()
</script>
