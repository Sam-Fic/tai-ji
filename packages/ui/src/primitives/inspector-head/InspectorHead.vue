<script setup lang="ts">
/**
 * InspectorHead —— 检查器头行统一原语（overlay-drawer 方案 C，spec §4.1-11）。
 *
 * 继承 PaneHead 高度与内边距（44px = --panel-head-h / --panel-pad / 底 hairline），
 * 内置 ‹ › 步进（28px 命中钮）与徽标 / 定位文本槽位；复制等收尾动作经 actions 槽由
 * 消费方挂载（复制回显态归消费方持有）。
 *
 * 替换对象：TraceInspector 与 ToolCallDetailPanel 两处同节奏自建头行（旧 ~30px px-3.5
 * 形态退役）。既有登记 testid（trace-inspector-prev/-next/-badge/-position 等）经
 * prevTestId/nextTestId/badgeTestId/positionTestId 透传保留。
 */
import { ChevronLeft, ChevronRight } from '@lucide/vue'
import { Button } from '../button'

withDefaults(
  defineProps<{
    /** 类型徽标文本（11px mono，如 entry kind） */
    badge?: string
    /** 徽标配色类（消费方按 kind 传入语义色组） */
    badgeClass?: string
    badgeTestId?: string
    /** 定位文本（11px mono，如「3 / 12」或序号） */
    position?: string
    positionTestId?: string
    canPrev?: boolean
    canNext?: boolean
    prevLabel?: string
    nextLabel?: string
    prevTestId?: string
    nextTestId?: string
    /** 根元素 testid 覆盖（缺省 inspector-head） */
    testId?: string
  }>(),
  {
    badge: undefined,
    badgeClass: '',
    badgeTestId: undefined,
    position: undefined,
    positionTestId: undefined,
    canPrev: false,
    canNext: false,
    prevLabel: undefined,
    nextLabel: undefined,
    prevTestId: undefined,
    nextTestId: undefined,
    testId: undefined,
  },
)

const emit = defineEmits<{
  prev: []
  next: []
}>()
</script>

<template>
  <div
    :data-testid="testId ?? 'inspector-head'"
    class="flex h-[var(--panel-head-h)] shrink-0 items-center gap-1.5 border-b border-hairline px-[var(--panel-pad)]"
  >
    <slot name="leading" />
    <span
      v-if="badge"
      class="shrink-0 rounded px-1.5 py-px font-mono text-[length:var(--text-2xs)]"
      :class="badgeClass"
      :data-testid="badgeTestId ?? 'inspector-head-badge'"
    >{{ badge }}</span>
    <span
      v-if="position"
      class="min-w-0 truncate font-mono text-[length:var(--text-2xs)] text-neutral-fg"
      :data-testid="positionTestId ?? 'inspector-head-position'"
    >{{ position }}</span>
    <slot />
    <span class="min-w-0 flex-1" />
    <Button
      variant="ghost"
      size="icon"
      class="h-7 w-7 shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg disabled:opacity-40"
      :disabled="!canPrev"
      :title="prevLabel"
      :aria-label="prevLabel"
      :data-testid="prevTestId ?? 'inspector-head-prev'"
      @click="emit('prev')"
    >
      <ChevronLeft class="size-3.5" />
    </Button>
    <Button
      variant="ghost"
      size="icon"
      class="h-7 w-7 shrink-0 rounded-[var(--radius-sm)] p-0 text-neutral-dim hover:text-neutral-fg disabled:opacity-40"
      :disabled="!canNext"
      :title="nextLabel"
      :aria-label="nextLabel"
      :data-testid="nextTestId ?? 'inspector-head-next'"
      @click="emit('next')"
    >
      <ChevronRight class="size-3.5" />
    </Button>
    <slot name="actions" />
  </div>
</template>
