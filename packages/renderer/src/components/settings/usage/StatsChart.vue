<!--
  StatsChart · 对比图（内联 SVG，宽随容器、高 360 / 窄屏 300）。
  - 4 等分网格（5 条线）；y 轴 niceMax 取 1/2/4/8/10×10^k；y 标签 compact。
  - 柱状：分组柱，条宽按带宽与序列数分摊（最窄 1.5px），值为 0 不画；折线：线宽 2.25 + 带底色描边圆点，
    只有一个点的序列只画圆点（按日期维度 + 折线的既定语义）。
  - x 标签抽稀（柱 56px / 折线 64px 最密），末标签与前标签 < 46px 时省略。
  - 悬停：竖条高亮 + 容器内提示框（日期完整 + 各可见序列名称/指标值，自动避让，pointer-events none）。
  - 可见序列 = 未在图例隐藏的序列；全部隐藏时隐藏 svg 显示「全部隐藏」空状态（图例由父级保留）。
  - role=img + aria-label；ResizeObserver 触发重绘，宽度不设下限（375 视口无横向滚动）。
-->
<template>
  <div ref="containerEl" class="relative w-full" data-testid="stats-chart">
    <div
      v-if="allHidden"
      class="flex flex-col items-center justify-center rounded-[var(--radius)] border border-dashed border-[var(--border-strong)] px-[16px] py-[32px] text-center"
      data-testid="stats-chart-empty"
    >
      <p class="text-[length:var(--text-base)] font-semibold text-neutral-fg">{{ t('settings.usage.chartAllHiddenTitle') }}</p>
      <p class="mt-[4px] max-w-[360px] text-[length:var(--text-sm)] text-neutral-mid">{{ t('settings.usage.chartAllHiddenDesc') }}</p>
    </div>
    <svg
      v-else
      :width="width"
      :height="height"
      role="img"
      :aria-label="ariaLabel"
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
      <template v-if="chartType === 'bar'">
        <rect
          v-for="b in g.bars"
          :key="b.key"
          :x="b.x"
          :y="b.y"
          :width="b.w"
          :height="b.h"
          :rx="Math.min(b.w / 2, BAR_RADIUS)"
          :style="{ fill: b.color }"
        />
      </template>
      <template v-else>
        <template v-for="l in g.lines" :key="l.key">
          <polyline
            v-if="!l.pointsOnly"
            :points="l.points"
            fill="none"
            :stroke-width="LINE_WIDTH"
            stroke-linejoin="round"
            stroke-linecap="round"
            :style="{ stroke: l.color }"
          />
          <circle
            v-for="p in l.pts"
            :key="`${l.key}-${p.x}`"
            :cx="p.x"
            :cy="p.y"
            :r="POINT_RADIUS"
            :stroke-width="POINT_STROKE"
            :style="{ fill: l.color, stroke: 'var(--bg-card)' }"
          />
        </template>
      </template>
    </svg>
    <div
      v-if="hoverIndex !== null && !allHidden"
      class="pointer-events-none absolute top-0 z-10 min-w-[160px] rounded-[var(--radius-sm)] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-[10px] py-[8px] shadow-[var(--shadow-2)]"
      :style="tooltipStyle"
      data-testid="stats-chart-tooltip"
    >
      <div class="font-mono text-[length:var(--text-2xs)] text-neutral-dim">{{ hoverDate }}</div>
      <div
        v-for="s in visible"
        :key="s.kind + ':' + s.id"
        class="mt-[4px] flex items-center gap-[6px] font-mono text-[length:var(--text-xs)] text-neutral-fg"
      >
        <span class="size-[8px] shrink-0 rounded-[2px]" :style="{ background: s.color }" aria-hidden="true" />
        <span class="max-w-[160px] truncate">{{ s.label }}</span>
        <span class="ml-auto tabular-nums">{{ fmtValue(valueAt(s, hoverDateKey, metric)) }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  fmtChars,
  fmtCharsCompact,
  fmtDuration,
  fmtDurationCompact,
  fmtInt,
  fmtIntCompact,
  fmtTokens,
  fmtTokensCompact,
  shortDate,
  valueAt,
  type StatsChartType,
  type StatsMetric,
  type StatsSeries,
} from '@taiji/core'
import { formatDateFull } from './stats-date-format'

const props = defineProps<{
  /** 全部序列（含图例隐藏的，hidden 字段决定是否绘制）。 */
  series: StatsSeries[]
  xDates: string[]
  metric: StatsMetric
  chartType: StatsChartType
}>()

const { t, locale } = useI18n()

// ── 几何常量 ───────────────────────────────────────────────────────────────
const GRID_TICKS = 5
const PAD_LEFT = 44
const PAD_RIGHT = 12
const PAD_TOP = 12
const PAD_BOTTOM = 28
const X_LABEL_BASELINE = 8
const Y_LABEL_GAP = 6
const NARROW_WIDTH = 560
const HEIGHT = 360
const HEIGHT_NARROW = 300
const BAR_FILL_RATIO = 0.72
const BAR_MAX_WIDTH = 24
const BAR_MIN_WIDTH = 1.5
const BAR_RADIUS = 2
const LINE_WIDTH = 2.25
const POINT_RADIUS = 2.75
const POINT_STROKE = 1.5
const MIN_LABEL_GAP_BAR = 56
const MIN_LABEL_GAP_LINE = 64
const LAST_LABEL_GAP = 46
const TOOLTIP_GAP = 10
/** nice 刻度候选（× 10^k）：1 / 2 / 4 / 8 / 10。 */
const NICE_ONE = 1
const NICE_TWO = 2
const NICE_FOUR = 4
const NICE_EIGHT = 8
const NICE_TEN = 10
const NICE_FRACTIONS = [NICE_ONE, NICE_TWO, NICE_FOUR, NICE_EIGHT, NICE_TEN]
const DECIMAL_BASE = 10
const HALF = 0.5
const METRIC_LABEL_KEY: Record<StatsMetric, string> = {
  calls: 'metricCalls',
  duration: 'metricDuration',
  tokens: 'metricTokens',
  tools: 'metricTools',
  thinking: 'metricThinking',
}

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

const visible = computed(() => props.series.filter((s) => !s.hidden))
const allHidden = computed(() => props.series.length > 0 && visible.value.length === 0)

function fmtAxis(v: number): string {
  switch (props.metric) {
    case 'duration': return fmtDurationCompact(v)
    case 'tokens': return fmtTokensCompact(v)
    case 'thinking': return fmtCharsCompact(v)
    default: return fmtIntCompact(v)
  }
}

function fmtValue(v: number): string {
  switch (props.metric) {
    case 'duration': return fmtDuration(v)
    case 'tokens': return fmtTokens(v)
    case 'thinking': return fmtChars(v)
    default: return fmtInt(v)
  }
}

function niceMax(raw: number): number {
  if (!(raw > 0)) return 1
  const base = Math.pow(DECIMAL_BASE, Math.floor(Math.log10(raw)))
  const frac = raw / base
  const nice = NICE_FRACTIONS.find((f) => f >= frac) ?? NICE_FRACTIONS[NICE_FRACTIONS.length - 1]!
  return nice * base
}

// ── 几何构建（拆函数：单函数圈复杂度 ≤ 15，metrics-gate 门槛）──────────────

interface ChartBar { key: string; x: number; y: number; w: number; h: number; color: string }
interface ChartLine { key: string; color: string; pts: { x: number; y: number; v: number }[]; pointsOnly: boolean; points: string }
interface ChartLabel { i: number; x: number; text: string }

function computeRawMax(series: StatsSeries[], xDates: string[], metric: StatsMetric): number {
  let rawMax = 0
  for (const s of series) for (const d of xDates) rawMax = Math.max(rawMax, valueAt(s, d, metric))
  return rawMax
}

function computeBars(
  vis: StatsSeries[],
  xDates: string[],
  metric: StatsMetric,
  barW: number,
  groupW: number,
  plotBottom: number,
  yFor: (v: number) => number,
  cx: (i: number) => number,
): ChartBar[] {
  const bars: ChartBar[] = []
  for (let si = 0; si < vis.length; si++) {
    const s = vis[si]
    if (!s) continue
    for (let i = 0; i < xDates.length; i++) {
      const v = valueAt(s, xDates[i] ?? '', metric)
      if (v <= 0) continue
      const y = yFor(v)
      bars.push({ key: `${si}-${i}`, x: cx(i) - groupW * HALF + barW * si, y, w: barW, h: plotBottom - y, color: s.color })
    }
  }
  return bars
}

function computeLines(
  vis: StatsSeries[],
  xDates: string[],
  metric: StatsMetric,
  yFor: (v: number) => number,
  cx: (i: number) => number,
): ChartLine[] {
  return vis.map((s) => {
    const pts = xDates.map((d, i) => {
      const v = valueAt(s, d, metric)
      return { x: cx(i), y: yFor(v), v }
    })
    const nonZero = pts.filter((p) => p.v > 0).length
    return {
      key: `${s.kind}:${s.id}`,
      color: s.color,
      pts,
      pointsOnly: pts.length <= 1 || nonZero <= 1,
      points: pts.map((p) => `${p.x},${p.y}`).join(' '),
    }
  })
}

function computeLabels(xDates: string[], band: number, chartType: StatsChartType, cx: (i: number) => number): ChartLabel[] {
  const minGap = chartType === 'bar' ? MIN_LABEL_GAP_BAR : MIN_LABEL_GAP_LINE
  const stride = band > 0 ? Math.max(1, Math.ceil(minGap / band)) : 1
  const labels: ChartLabel[] = []
  for (let i = 0; i < xDates.length; i += stride) labels.push({ i, x: cx(i), text: shortDate(xDates[i] ?? '') })
  const lastIdx = xDates.length - 1
  const prev = labels[labels.length - 1]
  if (lastIdx >= 0 && lastIdx % stride !== 0 && prev && cx(lastIdx) - prev.x >= LAST_LABEL_GAP) {
    labels.push({ i: lastIdx, x: cx(lastIdx), text: shortDate(xDates[lastIdx] ?? '') })
  }
  return labels
}

const g = computed(() => {
  const plotW = Math.max(0, width.value - PAD_LEFT - PAD_RIGHT)
  const plotH = Math.max(0, height.value - PAD_TOP - PAD_BOTTOM)
  const band = plotW / Math.max(1, props.xDates.length)
  const max = niceMax(computeRawMax(visible.value, props.xDates, props.metric))
  const yFor = (v: number): number => PAD_TOP + plotH - (v / max) * plotH
  const cx = (i: number): number => PAD_LEFT + band * i + band * HALF

  const vis = visible.value
  const k = Math.max(1, vis.length)
  const barW = Math.max(BAR_MIN_WIDTH, Math.min(BAR_MAX_WIDTH, (band * BAR_FILL_RATIO) / k))

  return {
    padL: PAD_LEFT,
    padT: PAD_TOP,
    plotW,
    plotH,
    band,
    max,
    yFor,
    bars: computeBars(vis, props.xDates, props.metric, barW, barW * k, PAD_TOP + plotH, yFor, cx),
    lines: computeLines(vis, props.xDates, props.metric, yFor, cx),
    labels: computeLabels(props.xDates, band, props.chartType, cx),
  }
})

const ariaLabel = computed(() => t('settings.usage.chartAria', {
  metric: t(`settings.usage.${METRIC_LABEL_KEY[props.metric]}`),
  n: visible.value.length,
}))

const hoverDateKey = computed(() => props.xDates[hoverIndex.value ?? 0] ?? '')
const hoverDate = computed(() => formatDateFull(hoverDateKey.value, locale.value))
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
  hoverIndex.value = i >= 0 && i < props.xDates.length ? i : null
}
</script>
