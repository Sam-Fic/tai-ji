<!--
  StatsCalendar · 近 12 周（84 天）调用热力日历，兼作区间选择器。
  - 周一在上、周日在底；左侧一/三/五/日标签；13px 格 + 3px 间距 + 3px 圆角；5 级强度（core bucketLevel）。
  - 区间描边（端点加粗）、今天标记（格下 accent 短线）。
  - 交互：pointerdown 起锚 → move 扩选 → up 提交（父级 setRange）；Shift 从区间起点扩选；
    键盘 方向键/Home/End 移动焦点（roving tabindex，只有一个 tab 停靠点）、Enter/Space 选择。
  - 拖选只改选中态 class：格子集合只依赖 today（窗口），区间变化不重建 DOM，焦点自然保持。
-->
<template>
  <div class="flex min-w-0 flex-col gap-[6px]" data-testid="stats-calendar">
    <h3 class="text-[length:var(--text-base)] font-semibold text-neutral-fg">{{ t('settings.usage.calendarTitle') }}</h3>
    <div class="flex gap-[6px]">
      <div
        class="grid grid-rows-[repeat(7,13px)] gap-y-[3px] pr-[2px] text-right font-mono text-[length:var(--text-3xs)] text-neutral-dim"
        aria-hidden="true"
      >
        <span v-for="(lbl, i) in weekdayLabels" :key="i" class="leading-[13px]">{{ lbl }}</span>
      </div>
      <div
        ref="gridEl"
        class="grid grid-flow-col grid-rows-[repeat(7,13px)] gap-[3px] touch-none select-none"
        role="group"
        :aria-label="t('settings.usage.calendarTitle')"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      >
        <div v-for="i in pad" :key="`pad-${i}`" aria-hidden="true" />
        <div
          v-for="c in cells"
          :key="c.date"
          :data-date="c.date"
          data-testid="stats-cal-cell"
          role="button"
          :tabindex="c.date === focusDate ? 0 : -1"
          :aria-pressed="inSelection(c.date)"
          :aria-label="cellAria(c)"
          class="relative size-[13px] cursor-pointer rounded-[3px] transition-colors duration-[var(--duration-fast)] ease-[var(--ease)]"
          :class="[levelClass(c.level), selectionClass(c.date)]"
          @pointerdown="onPointerDown($event, c.date)"
          @keydown="onKeydown($event, c.date)"
          @focus="focusDate = c.date"
        >
          <span
            v-if="c.date === today"
            class="absolute bottom-[-3px] left-1/2 h-[2px] w-[5px] -translate-x-1/2 rounded-[1px] bg-[var(--accent)]"
            aria-hidden="true"
          />
        </div>
      </div>
    </div>
    <div class="flex items-center justify-between gap-[8px]">
      <div class="flex items-center gap-[3px] font-mono text-[length:var(--text-3xs)] text-neutral-dim">
        <span>{{ t('settings.usage.calLess') }}</span>
        <span v-for="l in HEAT_LEVELS" :key="l" class="size-[10px] rounded-[2px]" :class="levelClass(l - 1)" />
        <span>{{ t('settings.usage.calMore') }}</span>
        <span class="ml-[6px] inline-block h-[2px] w-[5px] rounded-[1px] bg-[var(--accent)]" aria-hidden="true" />
        <span>{{ t('settings.usage.calToday') }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { bucketLevel } from '@taiji/core'
import { formatDateFull, weekdayIndexMonday } from './stats-date-format'

interface HeatCell {
  date: string
  calls: number
}

const props = defineProps<{
  /** 近 84 天各日调用次数（core buildHeatmap，升序，含今天）。 */
  heat: readonly HeatCell[]
  range: { start: string; end: string }
  today: string
  /** 窗口内单日最大调用次数（强度分母）。 */
  max: number
}>()

const emit = defineEmits<{
  (e: 'select', range: { start: string; end: string }): void
}>()

const { t, locale } = useI18n()

/** 强度 5 档：level 0..4 → --heat-0..4（token 由主题定义，暗/亮/预设自适应）。 */
const HEAT_LEVEL_COUNT = 5
const HEAT_LEVELS: readonly number[] = Array.from({ length: HEAT_LEVEL_COUNT }, (_, i) => i + 1)
const LEVEL_CLASSES = ['bg-[var(--heat-0)]', 'bg-[var(--heat-1)]', 'bg-[var(--heat-2)]', 'bg-[var(--heat-3)]', 'bg-[var(--heat-4)]'] as const
const DAYS_PER_WEEK = 7
const RANGE_OUTLINE = 'shadow-[inset_0_0_0_1px_var(--accent)]'
const RANGE_ENDPOINT = 'shadow-[inset_0_0_0_1.5px_var(--accent)]'

const weekdayLabels = computed(() => [
  t('settings.usage.calDayMon'), '', t('settings.usage.calDayWed'), '', t('settings.usage.calDayFri'), '', t('settings.usage.calDaySun'),
])

const cells = computed(() => props.heat.map((h) => ({ date: h.date, calls: h.calls, level: bucketLevel(h.calls, props.max) })))
const first = computed(() => props.heat[0])
const pad = computed(() => (first.value ? weekdayIndexMonday(first.value.date) : 0))

function levelClass(level: number): string {
  return LEVEL_CLASSES[level] ?? LEVEL_CLASSES[0]!
}

// ── 拖选 ───────────────────────────────────────────────────────────────────
const gridEl = ref<HTMLElement | null>(null)
const focusDate = ref(props.today)
const anchorDate = ref<string | null>(null)
const dragDate = ref<string | null>(null)
const dragging = ref(false)

/** 拖选中的预览区间；未拖选时 null（显示父级已提交的区间）。 */
const preview = computed(() => {
  if (!dragging.value || !anchorDate.value || !dragDate.value) return null
  const a = anchorDate.value
  const b = dragDate.value
  return a < b ? { start: a, end: b } : { start: b, end: a }
})

function inSelection(date: string): boolean {
  const r = preview.value ?? props.range
  return date >= r.start && date <= r.end
}

function selectionClass(date: string): string {
  if (!inSelection(date)) return ''
  const r = preview.value ?? props.range
  return date === r.start || date === r.end ? RANGE_ENDPOINT : RANGE_OUTLINE
}

function cellAria(c: HeatCell): string {
  const base = t('settings.usage.calCellAria', { date: formatDateFull(c.date, locale.value), calls: c.calls })
  return inSelection(c.date) ? `${base}${t('settings.usage.calCellSelected')}` : base
}

/** 捕获失败一次（合成事件 / 环境不支持）后不再尝试，退化为仅在容器内移动时扩选。 */
let captureSupported = true

function capture(pointerId: number): void {
  if (!captureSupported) return
  try {
    gridEl.value?.setPointerCapture(pointerId)
  } catch {
    captureSupported = false
  }
}

function release(pointerId: number): void {
  if (!captureSupported) return
  try {
    if (gridEl.value?.hasPointerCapture(pointerId)) gridEl.value.releasePointerCapture(pointerId)
  } catch {
    captureSupported = false
  }
}

function onPointerDown(e: PointerEvent, date: string): void {
  if (e.button !== 0) return
  e.preventDefault()
  anchorDate.value = e.shiftKey ? props.range.start : date
  dragDate.value = date
  dragging.value = true
  focusDate.value = date
  capture(e.pointerId)
}

function onPointerMove(e: PointerEvent): void {
  if (!dragging.value) return
  const under = document.elementFromPoint?.(e.clientX, e.clientY)
  const date = under?.closest?.('[data-date]')?.getAttribute('data-date')
  if (date) dragDate.value = date
}

function onPointerUp(e: PointerEvent): void {
  if (!dragging.value) return
  const r = preview.value
  dragging.value = false
  anchorDate.value = null
  dragDate.value = null
  release(e.pointerId)
  if (r) emit('select', r)
}

// ── 键盘 ───────────────────────────────────────────────────────────────────

function commitSelect(start: string, end: string): void {
  emit('select', start < end ? { start, end } : { start: end, end: start })
}

function onKeydown(e: KeyboardEvent, date: string): void {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    commitSelect(e.shiftKey ? props.range.start : date, date)
    return
  }
  const list = cells.value
  const idx = list.findIndex((c) => c.date === date)
  let next: number
  switch (e.key) {
    case 'ArrowLeft': next = idx - 1; break
    case 'ArrowRight': next = idx + 1; break
    case 'ArrowUp': next = idx - DAYS_PER_WEEK; break
    case 'ArrowDown': next = idx + DAYS_PER_WEEK; break
    case 'Home': next = 0; break
    case 'End': next = list.length - 1; break
    default: return
  }
  e.preventDefault()
  const target = list[next]?.date
  if (!target) return
  focusDate.value = target
  void nextTick(() => (gridEl.value?.querySelector(`[data-date="${target}"]`) as HTMLElement | null)?.focus())
}

// 数据重载（today 变化）后窗口格子换新：焦点日期不在窗口内则回到今天，保证仍有一个 tab 停靠点。
watch(
  () => props.today,
  (today) => {
    if (!cells.value.some((c) => c.date === focusDate.value)) focusDate.value = today
  },
)
</script>
