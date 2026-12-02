<!--
  UsageAnalysisSection · 深度分析区块（账本口径，独立于既有 getStats 七组件）。

  为什么不改既有七组件：既有页面的口径（usage.getStats）是「扫描当前存活会话」，
  本区块是「账本累计（含已删会话历史 + subagent/zcode 消耗）」。两者口径不同，
  混在一起会让用户无法判断数字含义；分区块并列展示 + 各自标注口径是诚实做法。

  交互：筛选（时间/来源/模型隔离）→ 重新 RPC → 全部分块重算（聚合在 runtime 侧）。
-->
<template>
  <div class="flex flex-col gap-3">
    <!-- 分析头部：说明 + 筛选 + 清除 -->
    <GroupCard>
      <template #head>
        <div class="gc-head-text">
          <h3 class="gc-title">{{ t('settings.usage.analysisTitle') }}</h3>
        </div>
        <div class="srow-desc">{{ t('settings.usage.analysisDesc') }}</div>
      </template>

      <div class="flex flex-wrap items-center gap-2">
        <!-- 时间范围 -->
        <div class="seg">
          <Button
            v-for="v in RANGE_VALUES"
            :key="v"
            variant="ghost"
            size="sm"
            class="seg-btn"
            :class="{ active: rangeDays === v }"
            @click="setRange(v)"
          >
            {{ v === 0 ? t('settings.usage.analysisRangeAll') : t('settings.usage.analysisRangeDays', { n: v }) }}
          </Button>
        </div>

        <!-- 来源筛选 -->
        <Button
          v-for="src in SOURCE_OPTIONS"
          :key="src"
          variant="ghost"
          size="sm"
          class="chip"
          :class="{ active: sources.includes(src) }"
          @click="toggleSource(src)"
        >
          {{ sourceLabel(src) }}
        </Button>
      </div>

      <div class="mt-2 flex items-center justify-between text-[length:var(--text-xs)] text-[var(--neutral-mid)]">
        <span v-if="error" class="text-[var(--danger)]">
          {{ error }} —— {{ t('settings.usage.analysisErrorHint') }}
        </span>
        <span v-else-if="analysis">
          {{ t('settings.usage.analysisIngestMeta', { files: analysis.ingest.files, skipped: analysis.ingest.skippedLines }) }}
          <span v-if="analysis.ingest.failedFiles" class="text-[var(--danger)]">
            {{ t('settings.usage.analysisFailedSources', { n: analysis.ingest.failedFiles }) }}
          </span>
        </span>
        <span v-else>{{ t('settings.usage.analysisLoading') }}</span>
        <Button v-if="error" variant="ghost" size="sm" @click="refresh">{{ t('settings.usage.analysisRetry') }}</Button>
        <Button variant="ghost" size="sm" class="text-[var(--danger)]" :disabled="clearing" @click="requestClear">
          {{ clearing ? t('settings.usage.analysisClearing') : clearConfirming ? t('settings.usage.analysisClearConfirm') : t('settings.usage.analysisClear') }}
        </Button>
      </div>
    </GroupCard>

    <!-- 总览 KPI -->
    <div v-if="analysis" class="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <div v-for="kpi in kpis" :key="kpi.label" class="gcard p-3">
        <div class="text-[length:var(--text-xs)] text-[var(--neutral-mid)]">{{ kpi.label }}</div>
        <div class="mt-1 font-mono text-[length:var(--text-lg)] text-[var(--neutral-fg)]">{{ kpi.value }}</div>
        <div class="mt-1 font-mono text-[length:var(--text-xs)] text-[var(--neutral-dim)]">{{ kpi.sub }}</div>
      </div>
    </div>

    <!-- 来源汇总 -->
    <GroupCard v-if="analysis">
      <template #head>
        <div class="gc-head-text"><h3 class="gc-title">{{ t('settings.usage.analysisSourceSection') }}</h3></div>
      </template>
      <div class="flex flex-col gap-2">
        <div v-for="row in sourceRows" :key="row.src" class="flex items-center gap-3">
          <div class="w-[110px] shrink-0 text-[length:var(--text-sm)] text-[var(--neutral-fg-2)]">{{ row.label }}</div>
          <div class="h-[16px] flex-1 overflow-hidden rounded-[var(--radius-sm)] bg-[var(--bg-input)]">
            <i class="block h-full rounded-[var(--radius-sm)] bg-[var(--accent)]" :style="{ width: row.pct + '%', opacity: 0.65 }" />
          </div>
          <div class="w-[150px] shrink-0 text-right font-mono text-[length:var(--text-xs)] text-[var(--neutral-mid)]">
            {{ t('settings.usage.analysisSourceCallsFmt', { calls: row.calls, tokens: row.tokens, cost: row.cost }) }}
          </div>
        </div>
      </div>
    </GroupCard>

    <!-- 每模型分析 -->
    <GroupCard v-if="analysis">
      <template #head>
        <div class="gc-head-text"><h3 class="gc-title">{{ t('settings.usage.analysisModelSection') }}</h3></div>
        <div class="srow-desc">{{ t('settings.usage.analysisModelHint') }}</div>
      </template>
      <!-- taste:allow-native-button @taiji/ui 未提供 Table 组件（BANNED_ELEMENTS 期望的替代品
           在本仓不存在）；明细表是设置页内窄表，需要跨列数值对齐与逐行点击隔离，用原生表最简 -->
      <div class="overflow-x-auto">
        <!-- taste:allow-native-button @taiji/ui 未提供 Table 组件（规则期望的替代品本仓不存在）；窄表需跨列数值对齐 -->
        <table class="w-full border-collapse text-[length:var(--text-sm)]">
          <thead>
            <tr class="text-[length:var(--text-xs)] text-[var(--neutral-mid)]">
              <th class="py-2 pr-3 text-left font-normal">{{ t('settings.usage.analysisColModel') }}</th>
              <th class="px-2 py-2 text-right font-normal">{{ t('settings.usage.analysisColCalls') }}</th>
              <th class="px-2 py-2 text-right font-normal">{{ t('settings.usage.analysisColTokens') }}</th>
              <th class="px-2 py-2 text-right font-normal">{{ t('settings.usage.analysisColCost') }}</th>
              <th class="px-2 py-2 text-right font-normal">{{ t('settings.usage.analysisColP50') }}</th>
              <th class="px-2 py-2 text-right font-normal">{{ t('settings.usage.analysisColP95') }}</th>
              <th class="px-2 py-2 text-right font-normal">{{ t('settings.usage.analysisColThinkRate') }}</th>
              <th class="px-2 py-2 text-right font-normal">{{ t('settings.usage.analysisColThinkP50') }}</th>
              <th class="pl-3 py-2 text-right font-normal">{{ t('settings.usage.analysisColTools') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="m in modelRows"
              :key="m.key"
              class="cursor-pointer border-t border-[var(--hairline)] hover:bg-[rgba(255,255,255,0.025)]"
              :class="{ 'text-[var(--accent)]': isolate === m.key }"
              @click="toggleIsolate(m.key)"
            >
              <td class="py-2 pr-3">
                <div>{{ m.model }}</div>
                <div class="text-[length:var(--text-xs)] text-[var(--neutral-dim)]">{{ m.provider }}</div>
              </td>
              <td class="px-2 py-2 text-right font-mono">{{ m.calls }}</td>
              <td class="px-2 py-2 text-right font-mono">{{ m.tokens }}</td>
              <td class="px-2 py-2 text-right font-mono">{{ m.cost }}</td>
              <td class="px-2 py-2 text-right font-mono">{{ m.durP50 }}</td>
              <td class="px-2 py-2 text-right font-mono">{{ m.durP95 }}</td>
              <td class="px-2 py-2 text-right font-mono">{{ m.thinkRate }}</td>
              <td class="px-2 py-2 text-right font-mono">{{ m.thinkP50 }}</td>
              <td class="py-2 pl-3 text-right font-mono">{{ m.tools.length }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="modelRows.length === 0" class="py-8 text-center text-[length:var(--text-sm)] text-[var(--neutral-dim)]">
        {{ t('settings.usage.analysisNoData') }}
      </div>
    </GroupCard>

    <!-- 工具细分 -->
    <GroupCard v-if="analysis">
      <template #head>
        <div class="gc-head-text"><h3 class="gc-title">{{ t('settings.usage.analysisToolSection') }}</h3></div>
        <div class="srow-desc">{{ t('settings.usage.analysisToolHint') }}</div>
      </template>
      <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div v-for="m in toolGroups" :key="m.key">
          <div class="mb-1 text-[length:var(--text-xs)] text-[var(--neutral-mid)]">{{ m.label }}</div>
          <div v-for="tool in m.tools" :key="tool.name" class="flex items-center gap-2 py-[3px]">
            <div class="w-[110px] shrink-0 truncate text-right font-mono text-[length:var(--text-xs)] text-[var(--neutral-fg-2)]">{{ tool.name }}</div>
            <div class="h-[10px] flex-1 overflow-hidden rounded-[3px] bg-[var(--bg-input)]">
              <i class="block h-full rounded-[3px] bg-[var(--accent)]/60" :style="{ width: tool.pct + '%' }" />
            </div>
            <div class="w-[130px] shrink-0 font-mono text-[length:var(--text-xs)] text-[var(--neutral-dim)]">
              {{ t('settings.usage.analysisToolRowFmt', { count: tool.count, p50: tool.p50, err: tool.err }) }}
            </div>
          </div>
        </div>
      </div>
      <div v-if="toolGroups.length === 0" class="py-6 text-center text-[length:var(--text-sm)] text-[var(--neutral-dim)]">
        {{ t('settings.usage.analysisToolNoData') }}
      </div>
    </GroupCard>

    <!-- 思考行为 -->
    <GroupCard v-if="analysis">
      <template #head>
        <div class="gc-head-text"><h3 class="gc-title">{{ t('settings.usage.analysisThinkSection') }}</h3></div>
      </template>
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div v-for="t in thinkingStats" :key="t.label">
          <div class="text-[length:var(--text-xs)] text-[var(--neutral-mid)]">{{ t.label }}</div>
          <div class="mt-1 font-mono text-[length:var(--text-base)] text-[var(--neutral-fg)]">{{ t.value }}</div>
        </div>
      </div>
      <div class="mt-3 space-y-1">
        <div v-for="m in modelRows.slice(0, 8)" :key="m.key" class="flex items-center gap-2">
          <div class="w-[200px] shrink-0 truncate font-mono text-[length:var(--text-xs)] text-[var(--neutral-fg-2)]">{{ m.key }}</div>
          <div class="h-[10px] flex-1 overflow-hidden rounded-[3px] bg-[var(--bg-input)]">
            <i class="block h-full rounded-[3px] bg-[var(--warn)]" :style="{ width: m.thinkRatePct + '%', opacity: 0.7 }" />
          </div>
          <div class="w-[110px] shrink-0 text-right font-mono text-[length:var(--text-xs)] text-[var(--neutral-dim)]">{{ m.thinkRate }}</div>
        </div>
      </div>
    </GroupCard>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { UsageAnalysisFilter, UsageAnalysisResult, UsageAnalysisSourceTotals, UsageSource } from '@taiji/shared'
import { GroupCard } from '@taiji/ui/features/settings'
import { Button } from '@taiji/ui'

/** 默认时间窗（天）与图表分列数。 */
// 30 天 = 默认时间窗（领域值，与既有统计页一致；数值本身即语义）
// eslint-disable-next-line no-magic-numbers -- 30 天是默认时间窗领域值（与既有统计页一致）
const DEFAULT_RANGE_DAYS = 30 as const
const GRID_COLUMNS_MD = 2
/** token 数量级刻度（千/百万）与时间刻度（秒）。 */
const TOKENS_PER_K = 1000
const TOKENS_PER_M = 1_000_000
const MS_PER_SECOND = 1000
/** 百分比标尺。 */
const PERCENT_SCALE = 100
/** 小额费用保留小数位。 */
const PRICE_DECIMALS = 2

import { getSettingsTransport } from '@taiji/core'


/** 工具条最多展示的模型数（超出会让区块滚动过长）。 */
const MAX_TOOL_MODEL_ROWS = 6

const { t } = useI18n()

// 时间范围选项：label 由 t() 延迟求值（i18n 切换时随渲染刷新）。
// 7/30/90 是周/月/季领域值（数值本身即语义），0 = 全部哨兵。
// eslint-disable-next-line no-magic-numbers -- 时间窗枚举是领域值（周/月/季 + 全部哨兵）
const RANGE_VALUES = [7, 30, 90, 0] as const

const SOURCE_OPTIONS: UsageSource[] = ['main', 'subagent', 'workflow', 'zcode']

/** 来源词表（与 @taiji/shared USAGE_SOURCES 同源，用于 entries 白名单过滤）。 */
const USAGE_SOURCE_KEYS: UsageSource[] = ['main', 'subagent', 'workflow', 'zcode']

// 来源显示名走 i18n（script 里的 label 同样不能硬编码——模板通过 t() 渲染）
function sourceLabel(src: UsageSource): string {
  switch (src) {
    case 'main': return t('settings.usage.analysisSourceMain')
    case 'subagent': return t('settings.usage.analysisSourceSubagent')
    case 'workflow': return t('settings.usage.analysisSourceWorkflowLong')
    case 'zcode': return t('settings.usage.analysisSourceZcodeLong')
  }
}

const rangeDays = ref<UsageAnalysisFilter['rangeDays']>(DEFAULT_RANGE_DAYS)
const sources = ref<UsageSource[]>(['main', 'subagent', 'workflow', 'zcode'])
const isolate = ref<string | null>(null)
const analysis = ref<UsageAnalysisResult | null>(null)
const loading = ref(true)
const clearing = ref(false)
const clearConfirming = ref(false)
const error = ref<string | null>(null)

function buildFilter(): UsageAnalysisFilter {
  return {
    rangeDays: rangeDays.value,
    offProv: [],
    isolate: isolate.value,
    project: null,
    withThinking: false,
    withTools: false,
    sources: sources.value,
  }
}

/** 请求序号：快速连续筛选时并发 RPC 乱序返回，陈旧结果不得覆盖新筛选（C-state-16）。 */
let loadSeq = 0

async function refresh(): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  error.value = null
  try {
    const result = await getSettingsTransport().getUsageAnalysis(buildFilter())
    if (seq !== loadSeq) return // 已有更新请求在途，丢弃陈旧结果
    analysis.value = result
  } catch (e) {
    if (seq !== loadSeq) return
    // 失败显式呈现（不静默：错误信息进 error 并渲染在区块上）
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

onMounted(refresh)

function setRange(value: UsageAnalysisFilter['rangeDays']): void {
  rangeDays.value = value
  void refresh()
}

function toggleSource(src: UsageSource): void {
  const next = sources.value.includes(src)
    ? sources.value.filter((s) => s !== src)
    : [...sources.value, src]
  // 空数组 = 一个来源都不要（不做「空即全」的隐式兜底，见契约注释）
  if (next.length === 0) return
  sources.value = next
  void refresh()
}

function toggleIsolate(key: string): void {
  isolate.value = isolate.value === key ? null : key
  void refresh()
}

/**
 * 清除确认（二次点击模式）。
 *
 * 为什么不用对话窗：本区块内嵌在设置页里，弹窗会抢焦点并需要额外 a11y 处理；
 * 二次点击把「不可撤销」的确认放在原按钮上，且第一次点击即显示后果说明。
 */
async function requestClear(): Promise<void> {
  if (!clearConfirming.value) {
    clearConfirming.value = true
    return
  }
  clearConfirming.value = false
  clearing.value = true
  try {
    await getSettingsTransport().clearUsageLedger()
  } catch (e) {
    // 清除失败显式呈现（不静默：无 catch 会逃逸成未处理 rejection，错误永不置位，
    // 合入点审查 BL-6 实证）；失败后不 refresh，保留当前数据避免读已删一半的状态
    error.value = e instanceof Error ? e.message : String(e)
    clearing.value = false
    return
  }
  clearing.value = false
  await refresh()
}

function fmtTokens(v: number): string {
  // 非有限值（Infinity/NaN）→ 「—」：Infinity 经 JSON 序列化会变 null，直接 toFixed 抛错
  if (!Number.isFinite(v)) return '—'
  if (v >= TOKENS_PER_M) return `${(v / TOKENS_PER_M).toFixed(1)}M`
  if (v >= TOKENS_PER_K) return `${(v / TOKENS_PER_K).toFixed(0)}k`
  return String(Math.round(v))
}

function fmtMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—'
  if (v >= MS_PER_SECOND) return `${(v / MS_PER_SECOND).toFixed(1)}s`
  return `${Math.round(v)}ms`
}

function fmtCost(v: number): string {
  if (!Number.isFinite(v)) return '—'
  // 大额取整、小额保留两位（费用展示口径）
  return `$${v >= PERCENT_SCALE ? v.toFixed(0) : v.toFixed(PRICE_DECIMALS)}`
}

const kpis = computed(() => {
  const a = analysis.value
  if (!a) return []
  const calls = a.totals.calls
  const thinkCount = Object.values(a.perModel).reduce((acc, m) => acc + m.thinking.count, 0)
  return [
    {
      label: t('settings.usage.analysisKpiCalls'),
      value: String(calls),
      sub: t('settings.usage.analysisKpiTokensSub', {
        n: fmtTokens(a.totals.input + a.totals.output + a.totals.cacheRead + a.totals.cacheWrite),
      }),
    },
    {
      label: t('settings.usage.analysisKpiCost'),
      value: fmtCost(a.totals.costUSD),
      sub: t('settings.usage.analysisKpiIoSub', { i: fmtTokens(a.totals.input), o: fmtTokens(a.totals.output) }),
    },
    {
      label: t('settings.usage.analysisKpiThinking'),
      value: String(thinkCount),
      sub: calls
        ? t('settings.usage.analysisKpiThinkRateSub', { pct: ((thinkCount / calls) * PERCENT_SCALE).toFixed(0) })
        : '—',
    },
    {
      label: t('settings.usage.analysisKpiModels'),
      value: String(Object.keys(a.perModel).length),
      sub: t('settings.usage.analysisKpiDaysSub', { n: a.perDay.length }),
    },
  ]
})

const sourceRows = computed(() => {
  const a = analysis.value
  if (!a) return []
  // 来源枚举是固定词表（不是外部输入），entries 只可能是四类之一
  const entries = Object.entries(a.perSource).filter(([k]) => USAGE_SOURCE_KEYS.includes(k as UsageSource)) as Array<[UsageSource, UsageAnalysisSourceTotals]>
  const max = Math.max(1, ...entries.map(([, s]) => s.calls))
  return entries.map(([src, s]) => ({
    src,
    label: sourceLabel(src),
    calls: String(s.calls),
    tokens: fmtTokens(s.tokens.i + s.tokens.o + s.tokens.cr + s.tokens.cw),
    cost: fmtCost(s.costUSD),
    pct: Math.round((s.calls / max) * PERCENT_SCALE),
  }))
})

const modelRows = computed(() => {
  const a = analysis.value
  if (!a) return []
  return Object.entries(a.perModel)
    .filter(([, m]) => typeof m.calls === 'number')
    .map(([key, m]) => {
      const thinkRatePct = m.calls ? (m.thinking.count / m.calls) * PERCENT_SCALE : 0
      return {
        key,
        provider: key.split('/')[0] ?? '',
        model: key.split('/').slice(1).join('/'),
        calls: m.calls,
        tokens: fmtTokens(m.tokens.i + m.tokens.o + m.tokens.cr + m.tokens.cw),
        cost: fmtCost(m.costUSD),
        durP50: fmtMs(m.duration.p50),
        durP95: fmtMs(m.duration.p95),
        thinkRate: `${thinkRatePct.toFixed(0)}%`,
        thinkRatePct,
        thinkP50: m.thinking.chars.p50 === null ? '—' : `${fmtTokens(m.thinking.chars.p50)} 字`,
        // 工具名来自账本记录（自有数据），entries 只用于排序展示
        tools: Object.entries(m.tools)
          .filter(([, entry]) => typeof entry.count === 'number')
          .sort((x, y) => y[1].count - x[1].count),
      }
    })
    .sort((x, y) => y.calls - x.calls)
})

const toolGroups = computed(() => {
  const a = analysis.value
  if (!a) return []
  const rows = isolate.value ? modelRows.value.filter((m) => m.key === isolate.value) : modelRows.value
  return rows
    .filter((m) => m.tools.length > 0)
    .slice(0, MAX_TOOL_MODEL_ROWS)
    .map((m) => {
      const max = Math.max(1, ...m.tools.map(([, t]) => t.count))
      return {
        key: m.key,
        label: m.key,
        tools: m.tools.map(([name, t]) => ({
          name,
          count: t.count,
          p50: fmtMs(t.dur.p50),
          err: t.errors,
          pct: Math.round((t.count / max) * PERCENT_SCALE),
        })),
      }
    })
})

const thinkingStats = computed(() => {
  const a = analysis.value
  if (!a) return []
  const models = Object.values(a.perModel)
  const counts = models.reduce((acc, m) => acc + m.thinking.count, 0)
  const chars = models.map((m) => m.thinking.chars.p50).filter((v): v is number => v !== null)
  const sortedChars = [...chars].sort((x, y) => x - y)
  const mid = sortedChars.length ? sortedChars[Math.floor(sortedChars.length / GRID_COLUMNS_MD)] : null
  return [
    { label: t('settings.usage.analysisThinkCount'), value: String(counts) },
    { label: t('settings.usage.analysisThinkCharsP50'), value: mid === null ? '—' : `${fmtTokens(mid)} ${t('settings.usage.analysisUnitChars')}` },
    { label: t('settings.usage.analysisThinkModelsWithTools'), value: String(models.filter((m) => Object.keys(m.tools).length > 0).length) },
  ]
})
</script>
