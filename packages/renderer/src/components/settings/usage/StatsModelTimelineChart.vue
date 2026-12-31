<!--
  StatsModelTimelineChart · 单模型多特征折线图（内联 SVG，宽随容器、高 320 / 窄屏 280）。
  - 一条线一个特征；null（不可知）点不绘制且断开折线（不跨缺口连线）。
  - 归一化模式：每条线按自身非空峰值缩放到 0–100（跨单位特征可同图比走势）；
    原始模式：共享 y 轴（同单位特征可直接比数值）。tooltip 恒显示原始值。
  - 4 等分网格（5 条线）；悬停竖条高亮 + 容器内提示框（自动避让，pointer-events none）。
-->
<template>
  <div ref="containerEl" class="relative w-full" data-testid="stats-timeline-chart">
    <svg
      :width="width"
      :height="height"
      role="img"
      :aria-label="chartAria"
      class="block"
      @mousemove="onMove"
      @mouseleave="hoverIndex = null"
    >
      <g>
        <line
          v-for="i in GRID_TICKS"
          :key="`g${i}`"
          :x1="g.padL"
          :x2="g.padL + g.plotW"
          :y1="g.yFor(g.max * (i - 1) / (GRID_TICKS - 1))"
          :y2="g.yFor(g.max * (i - 1) / (GRID_TICKS - 1))"
          :style="{ stroke: 'var(--hairline)' }"
          stroke-width="1"
        />
        <text
          v-for="i in GRID_TICKS"
          :key="`y${i}`"
          :x="g.padL - Y_LABEL_GAP"
          :y="g.yFor(g.max * (i - 1) / (GRID_TICKS - 1))"
          text-anchor="end"
          dominant-baseline="middle"
          class="fill-[var(--neutral-dim)] font-mono text-[length:var(--text-3xs)]"
        >
          {{ fmtAxis(g.max * (i - 1) / (GRID_TICKS - 1)) }}
        </text>
        <text
          v-for="l in g.labels"
          :key="`x${l.i}`"
          :x="l.x"
          :y="height - X_LABEL_BASELINE"
          text-anchor="middle"
          class="fill-[var(--neutral-dim)] font-mono text-[length:var(--text-3xs)]"
        >
          {{ l.text }}
        </text>
      </g>
      <rect
        v-if="hoverIndex !== null"
        :x="g.padL + g.band * hoverIndex"
        :y="g.padT"
        :width="g.band"
        :height="g.plotH"
        :style="{ fill: 'var(--surface-hover)' }"
      />
      <g v-for="l in g.lines" :key="l.key" :data-testid="`stats-timeline-series-${l.key}`">
        <polyline
          v-for="(seg, si) in l.segments"
          :key="`${l.key}-${si}`"
          :points="seg"
          fill="none"
          :stroke-width="LINE_WIDTH"
          stroke-linejoin="round"
          stroke-linecap="round"
          :style="{ stroke: l.color }"
          :data-testid="`stats-timeline-line-${l.key}`"
        />
        <circle
          v-for="p in l.pts"
          :key="`${l.key}-${p.i}`"
          :cx="p.x"
          :cy="p.y"
          :r="POINT_RADIUS"
          :stroke-width="POINT_STROKE"
          :style="{ fill: l.color, stroke: 'var(--bg-card)' }"
          :data-testid="`stats-timeline-point-${l.key}`"
        />
      </g>
    </svg>
    <div
      v-if="hoverIndex !== null"
      class="pointer-events-none absolute top-0 z-10 min-w-[180px] rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-[10px] py-[8px] shadow-[var(--shadow-2)]"
      :style="tooltipStyle"
      data-testid="stats-timeline-tooltip"
    >
      <div class="font-mono text-[length:var(--text-2xs)] text-neutral-dim">{{ hoverTitle }}</div>
      <div
        v-for="s in series"
        :key="s.key"
        class="mt-[4px] flex items-center gap-[6px] font-mono text-[length:var(--text-xs)] text-neutral-fg"
      >
        <span class="size-[8px] shrink-0 rounded-[2px]" :style="{ background: s.color }" aria-hidden="true" />
        <span class="max-w-[160px] truncate">{{ s.label }}</span>
        <span class="ml-auto tabular-nums">{{ s.display[hoverIndex] ?? '—' }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ModelTimelineBucket } from '@taiji/core'
import { formatDateFull } from './stats-date-format'
import { fmtTimelineAxis } from './stats-timeline-format'

export interface TimelineChartSeries {
  key: string
  label: string
  color: string
  values: (number | null)[]
  display: (string | null)[]
}

const props = defineProps<{
  buckets: ModelTimelineBucket[]
  series: TimelineChartSeries[]
  normalize: boolean
  chartAria: string
}>()

const { locale } = useI18n()

const GRID_TICKS = 5
const PAD_LEFT = 44
const PAD_RIGHT = 12
const PAD_TOP = 12
const PAD_BOTTOM = 28
const X_LABEL_BASELINE = 8
const Y_LABEL_GAP = 6
const NARROW_WIDTH = 560
const HEIGHT = 320
const HEIGHT_NARROW = 280
const LINE_WIDTH = 2.25
const POINT_RADIUS = 2.75
const POINT_STROKE = 1.5
const MIN_LABEL_GAP = 56
const LAST_LABEL_GAP = 46
const TOOLTIP_GAP = 10
const NICE_ONE = 1
const NICE_TWO = 2
const NICE_FOUR = 4
const NICE_EIGHT = 8
const NICE_TEN = 10
const NICE_FRACTIONS = [NICE_ONE, NICE_TWO, NICE_FOUR, NICE_EIGHT, NICE_TEN]
const DECIMAL_BASE = 10
const HALF = 0.5
const MIN_SEGMENT_POINTS = 2
const NORMALIZED_MAX = 100

const containerEl = ref<HTMLElement | null>(null)
const width = ref(0)
const height = computed(() => (width.value > 0 && width.value < NARROW_WIDTH ? HEIGHT_NARROW : HEIGHT))
const hoverIndex = ref<number | null>(null)

let observer: ResizeObserver | null = null

onMounted(() => {
  const el = containerEl.value
  if (!el) return
  width.value = el.clientWidth
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry) width.value = entry.contentRect.width
    })
    observer.observe(el)
  }
})

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
})

function niceMax(raw: number): number {
  if (!(raw > 0)) return 1
  const base = Math.pow(DECIMAL_BASE, Math.floor(Math.log10(raw)))
  const frac = raw / base
  const nice = NICE_FRACTIONS.find((f) => f >= frac) ?? NICE_FRACTIONS[NICE_FRACTIONS.length - 1]!
  return nice * base
}

function maxOf(values: (number | null)[]): number {
  let max = 0
  for (const v of values) if (v !== null && v > max) max = v
  return max
}

/** 归一化后的绘图值（按各自峰值缩放到 0–100；全 0 序列映射为 0）。 */
function plotValue(series: TimelineChartSeries, raw: number | null): number | null {
  if (raw === null) return null
  if (!props.normalize) return raw
  const peak = maxOf(series.values)
  return peak > 0 ? (raw / peak) * NORMALIZED_MAX : 0
}

function computeMax(): number {
  if (props.normalize) return NORMALIZED_MAX
  let raw = 0
  for (const s of props.series) raw = Math.max(raw, maxOf(s.values))
  return niceMax(raw)
}

interface ChartPoint { i: number; x: number; y: number }
interface ChartLine { key: string; color: string; segments: string[]; pts: ChartPoint[] }
interface ChartLabel { i: number; x: number; text: string }

function computeLine(
  s: TimelineChartSeries,
  yFor: (v: number) => number,
  cx: (i: number) => number,
): ChartLine {
  const pts: ChartPoint[] = []
  const segments: string[] = []
  let run: ChartPoint[] = []
  const flush = (): void => {
    if (run.length >= MIN_SEGMENT_POINTS) segments.push(run.map((p) => `${p.x},${p.y}`).join(' '))
    run = []
  }
  props.buckets.forEach((_, i) => {
    const raw = s.values[i] ?? null
    const plotted = plotValue(s, raw)
    if (plotted === null) {
      flush()
      return
    }
    const p = { i, x: cx(i), y: yFor(plotted) }
    pts.push(p)
    run.push(p)
  })
  flush()
  return { key: s.key, color: s.color, segments, pts }
}

function computeLabels(band: number, cx: (i: number) => number): ChartLabel[] {
  const stride = band > 0 ? Math.max(1, Math.ceil(MIN_LABEL_GAP / band)) : 1
  const labels: ChartLabel[] = []
  for (let i = 0; i < props.buckets.length; i += stride) {
    labels.push({ i, x: cx(i), text: props.buckets[i]?.label ?? '' })
  }
  const lastIdx = props.buckets.length - 1
  const prev = labels[labels.length - 1]
  if (lastIdx >= 0 && lastIdx % stride !== 0 && prev && cx(lastIdx) - prev.x >= LAST_LABEL_GAP) {
    labels.push({ i: lastIdx, x: cx(lastIdx), text: props.buckets[lastIdx]?.label ?? '' })
  }
  return labels
}

const g = computed(() => {
  const plotW = Math.max(0, width.value - PAD_LEFT - PAD_RIGHT)
  const plotH = Math.max(0, height.value - PAD_TOP - PAD_BOTTOM)
  const band = plotW / Math.max(1, props.buckets.length)
  const max = computeMax()
  const yFor = (v: number): number => PAD_TOP + plotH - (v / max) * plotH
  const cx = (i: number): number => PAD_LEFT + band * i + band * HALF
  return {
    padL: PAD_LEFT,
    padT: PAD_TOP,
    plotW,
    plotH,
    band,
    max,
    yFor,
    lines: props.series.map((s) => computeLine(s, yFor, cx)),
    labels: computeLabels(band, cx),
  }
})

function fmtAxis(v: number): string {
  return fmtTimelineAxis(v, props.normalize)
}

const hoverBucket = computed(() => props.buckets[hoverIndex.value ?? 0] ?? null)
const hoverTitle = computed(() => {
  const b = hoverBucket.value
  if (!b) return ''
  return b.start === b.end ? formatDateFull(b.start, locale.value) : `${formatDateFull(b.start, locale.value)} – ${formatDateFull(b.end, locale.value)}`
})
const tooltipStyle = computed(() => {
  if (hoverIndex.value === null) return {}
  const x = g.value.padL + g.value.band * hoverIndex.value + g.value.band * HALF
  return x > width.value * HALF
    ? { right: `${width.value - x + TOOLTIP_GAP}px`, top: `${PAD_TOP}px` }
    : { left: `${x + TOOLTIP_GAP}px`, top: `${PAD_TOP}px` }
})

function onMove(e: MouseEvent): void {
  const rect = (e.currentTarget as SVGSVGElement | null)?.getBoundingClientRect()
  if (!rect) return
  const x = e.clientX - rect.left
  const i = Math.floor((x - g.value.padL) / g.value.band)
  hoverIndex.value = i >= 0 && i < props.buckets.length ? i : null
}
</script>
