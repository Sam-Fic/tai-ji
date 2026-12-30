<!--
  StatsBehaviorCard · 模型使用特征卡（独立于概览/对比两卡，不改动它们的指标）。
  展示与用量规模无关的模型行为画像：思考率、思考均长/波动（±标准差/CV）、工具使用率、Text 率、
  字符/Token 比、工具偏好（Top3 + Top1 集中度）、思考/正文比、单次并行工具数、工具错误率、缓存命中率；
  展开区另附回复形态四象限构成与工具功能族画像（非 zcode 回复口径）。
  区间跟随顶部大盘区间，模型跟随「特征模型」胶囊选择（与对比卡选择相互独立、不互相干扰）。
-->
<template>
  <GroupCard
    class="[&_.group-head]:flex-wrap [&_.head-right]:min-w-0"
    data-testid="stats-behavior-card"
  >
    <template #head>
      <div class="gc-head-text">
        <h3 class="gc-title">{{ t('settings.usage.behaviorTitle') }}</h3>
        <div class="gc-sub">{{ t('settings.usage.behaviorDesc') }}</div>
      </div>
    </template>

    <div class="flex flex-col gap-[12px] px-[16px] py-[12px]">
      <div class="flex flex-wrap items-center gap-[4px]" role="group" :aria-label="t('settings.usage.filterTitle')">
        <Button
          v-for="m in catalogModels"
          :key="m.key"
          variant="ghost"
          :aria-pressed="localSelected.has(m.key)"
          :data-testid="`stats-behavior-model-${m.key}`"
          class="h-[24px] gap-[6px] rounded-[var(--radius-sm)] px-[8px] font-mono text-[length:var(--text-xs)] hover:bg-transparent"
          :class="localSelected.has(m.key) ? 'text-neutral-fg bg-surface-hover' : 'text-neutral-dim opacity-60'"
          @click="toggleModel(m.key)"
        >
          <span class="size-[8px] shrink-0 rounded-[2px]" :style="{ background: colorOf(m.key) }" aria-hidden="true" />
          {{ m.model }}
          <span class="text-neutral-dim">{{ m.provider }}</span>
        </Button>
        <Button
          variant="ghost"
          data-testid="stats-behavior-select-all"
          class="ml-auto h-[24px] px-[8px] text-[length:var(--text-xs)] text-neutral-mid"
          @click="selectAll"
        >
          {{ t('settings.usage.selectAllModels') }}
        </Button>
      </div>

      <div
        v-if="profiles.length === 0"
        class="rounded-[var(--radius)] border border-dashed border-[var(--border-strong)] px-[16px] py-[24px] text-center text-[length:var(--text-sm)] text-neutral-dim"
        data-testid="stats-behavior-empty"
        role="status"
      >
        {{ t('settings.usage.behaviorEmpty') }}
      </div>

      <div v-else class="overflow-x-auto">
        <div class="min-w-[760px]">
          <div
            role="row"
            class="grid grid-cols-[minmax(130px,1.4fr)_repeat(5,minmax(76px,0.9fr))_minmax(140px,1.3fr)] items-center gap-x-[6px] border-b border-hairline px-[10px] py-[4px]"
          >
            <div role="columnheader" class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.usage.colObject') }}</div>
            <div
              v-for="c in SORT_COLUMNS"
              :key="c.key"
              role="columnheader"
              :aria-sort="ariaSort(c.key)"
              :title="t(c.hint)"
              class="flex justify-end"
            >
              <Button
                variant="ghost"
                :data-testid="`stats-behavior-sort-${c.key}`"
                class="h-[24px] gap-[2px] rounded-[var(--radius-sm)] px-[4px] text-[length:var(--text-xs)] hover:bg-transparent"
                :class="sortKey === c.key ? 'font-semibold text-neutral-fg' : 'text-neutral-mid'"
                @click="onSort(c.key)"
              >
                <span>{{ t(c.label) }}</span>
                <ChevronDown v-if="sortKey === c.key && sortDir === 'desc'" class="size-[12px]" />
                <ChevronUp v-else-if="sortKey === c.key" class="size-[12px]" />
              </Button>
            </div>
            <div role="columnheader" class="text-right text-[length:var(--text-xs)] text-neutral-mid">{{ t('settings.usage.behaviorToolPref') }}</div>
          </div>

          <template v-for="p in profiles" :key="p.key">
            <div
              role="row"
              data-testid="stats-behavior-row"
              :data-profile-key="p.key"
              class="grid cursor-pointer grid-cols-[minmax(130px,1.4fr)_repeat(5,minmax(76px,0.9fr))_minmax(140px,1.3fr)] items-center gap-x-[6px] border-b border-hairline px-[10px] py-[6px] hover:bg-surface-hover"
              :aria-expanded="expanded.has(p.key)"
              @click="toggleExpand(p.key)"
            >
              <div role="cell" class="flex min-w-0 items-center gap-[8px]">
                <span class="size-[10px] shrink-0 rounded-[2px]" :style="{ background: p.color }" aria-hidden="true" />
                <div class="min-w-0">
                  <div class="truncate text-[length:var(--text-sm)] text-neutral-fg">{{ p.model }}</div>
                  <div class="truncate font-mono text-[length:var(--text-2xs)] text-neutral-dim">{{ p.provider }} · {{ fmtInt(p.calls) }}</div>
                </div>
              </div>
              <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] font-semibold text-neutral-fg" :data-testid="`stats-behavior-thinkrate-${p.key}`">
                {{ fmtBehaviorPct(p.thinkRate) }}
              </div>
              <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-xs)] text-neutral-fg-2">
                <template v-if="p.thinkAvgChars !== null">{{ fmtChars(p.thinkAvgChars) }}<span class="text-neutral-dim"> ±{{ p.thinkStdChars !== null ? fmtChars(p.thinkStdChars) : '—' }}</span></template>
                <template v-else>—</template>
              </div>
              <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtBehaviorPct(p.toolTurnRate) }}</div>
              <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtBehaviorPct(p.textTurnRate) }}</div>
              <div role="cell" class="text-right font-mono tabular-nums text-[length:var(--text-sm)] text-neutral-fg-2">{{ fmtBehaviorRatio(p.charsPerToken) }}</div>
              <div role="cell" class="min-w-0 overflow-hidden whitespace-nowrap text-right text-[length:var(--text-2xs)]">
                <template v-if="p.topTools.length > 0">
                  <span v-for="(tool, i) in p.topTools" :key="tool.name" class="font-mono text-neutral-fg-2" :title="tool.name">
                    {{ toolDisplayName(tool.name) }}<span class="text-neutral-dim">{{ fmtBehaviorPct(tool.share) }}</span><span v-if="i < p.topTools.length - 1" class="text-neutral-dim"> ·</span>
                  </span>
                </template>
                <span v-else class="text-neutral-dim">—</span>
              </div>
            </div>

            <div
              v-if="expanded.has(p.key)"
              role="row"
              class="flex flex-col gap-[10px] border-b border-hairline bg-bg-input px-[12px] py-[8px]"
              :data-testid="`stats-behavior-detail-${p.key}`"
            >
              <div :data-testid="`stats-behavior-quadrants-${p.key}`" class="flex flex-col gap-[4px]">
                <div class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('settings.usage.behaviorReplyMix') }}</div>
                <span v-if="p.replyQuadrants === null" class="text-[length:var(--text-xs)] text-neutral-dim">—</span>
                <template v-else>
                  <div class="flex h-[8px] w-full overflow-hidden rounded-[var(--radius-sm)]">
                    <span
                      v-for="seg in quadrantSegments(p.replyQuadrants)"
                      :key="seg.key"
                      :data-quadrant="seg.key"
                      :style="{ width: seg.width, background: seg.background }"
                    />
                  </div>
                  <div class="flex flex-wrap gap-x-[12px] gap-y-[2px] text-[length:var(--text-2xs)]">
                    <span v-for="item in quadrantLegend(p.replyQuadrants)" :key="item.key" class="flex items-center gap-[4px]">
                      <span class="size-[8px] shrink-0 rounded-[2px]" :style="{ background: item.color }" aria-hidden="true" />
                      <span class="text-neutral-mid">{{ item.label }}</span>
                      <span class="font-mono tabular-nums text-neutral-fg-2">{{ item.pct }}</span>
                    </span>
                  </div>
                </template>
              </div>

              <div :data-testid="`stats-behavior-toolfamilies-${p.key}`" class="flex flex-col gap-[4px]">
                <div class="text-[length:var(--text-2xs)] text-neutral-mid">{{ t('settings.usage.behaviorToolFamilies') }}</div>
                <span v-if="p.toolFamilies.length === 0" class="text-[length:var(--text-xs)] text-neutral-dim">—</span>
                <template v-else>
                  <div class="flex h-[8px] w-full overflow-hidden rounded-[var(--radius-sm)]">
                    <span
                      v-for="seg in familySegments(p.toolFamilies)"
                      :key="seg.key"
                      :data-tool-family="seg.key"
                      :style="{ width: seg.width, background: seg.background }"
                    />
                  </div>
                  <div class="flex flex-wrap gap-x-[12px] gap-y-[2px] text-[length:var(--text-2xs)]">
                    <span v-for="item in familyLegend(p.toolFamilies)" :key="item.key" class="flex items-center gap-[4px]">
                      <span class="size-[8px] shrink-0 rounded-[2px]" :style="{ background: item.color }" aria-hidden="true" />
                      <span class="text-neutral-mid">{{ item.label }}</span>
                      <span class="font-mono tabular-nums text-neutral-fg-2">{{ item.pct }}</span>
                    </span>
                  </div>
                </template>
              </div>

              <dl class="grid grid-cols-1 gap-x-[24px] gap-y-[4px] text-[length:var(--text-xs)] sm:grid-cols-2 lg:grid-cols-3">
                <div v-for="item in detailItems(p)" :key="item.label" class="flex min-w-0 items-center justify-between gap-[8px] border-b border-hairline py-[3px]">
                  <dt class="min-w-0 truncate text-neutral-mid">{{ item.label }}</dt>
                  <dd class="shrink-0 font-mono tabular-nums text-neutral-fg-2">{{ item.value }}</dd>
                </div>
              </dl>
            </div>
          </template>
        </div>
      </div>

      <p class="text-[length:var(--text-2xs)] leading-relaxed text-neutral-dim">{{ t('settings.usage.behaviorFootnote') }}</p>
    </div>
  </GroupCard>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronUp } from '@lucide/vue'
import { GroupCard } from '@taiji/ui/features/settings'
import { Button } from '@/components/ui/button'
import {
  buildBehaviorProfiles,
  fmtBehaviorPct,
  fmtBehaviorRatio,
  fmtChars,
  fmtInt,
  modelColorMap,
  toolDisplayName,
  type BehaviorProfile,
  type BehaviorQuadrants,
  type BehaviorSortDir,
  type BehaviorSortKey,
  type BehaviorToolFamilyItem,
  type ToolFamily,
} from '@taiji/core'
import type { UsageStatsRow } from '@taiji/shared'

const props = defineProps<{
  rows: readonly UsageStatsRow[]
  start: string
  end: string
}>()

const { t } = useI18n()

const SORT_COLUMNS: readonly { key: BehaviorSortKey; label: string; hint: string }[] = [
  { key: 'thinkRate', label: 'settings.usage.behaviorThinkRate', hint: 'settings.usage.behaviorThinkRateHint' },
  { key: 'thinkAvgChars', label: 'settings.usage.behaviorThinkLen', hint: 'settings.usage.behaviorThinkLenHint' },
  { key: 'toolTurnRate', label: 'settings.usage.behaviorToolRate', hint: 'settings.usage.behaviorToolRateHint' },
  { key: 'textTurnRate', label: 'settings.usage.behaviorTextRate', hint: 'settings.usage.behaviorTextRateHint' },
  { key: 'charsPerToken', label: 'settings.usage.behaviorCharsPerToken', hint: 'settings.usage.behaviorCharsPerTokenHint' },
]

const inRangeCatalog = computed(() => {
  const acc = new Map<string, { key: string; provider: string; model: string; calls: number }>()
  for (const r of props.rows) {
    if (r.date < props.start || r.date > props.end) continue
    const key = `${r.provider}/${r.model}`
    const cur = acc.get(key) ?? { key, provider: r.provider, model: r.model, calls: 0 }
    cur.calls += r.calls
    acc.set(key, cur)
  }
  return [...acc.values()]
    .filter((m) => m.calls > 0)
    .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
})

const catalogModels = computed(() => inRangeCatalog.value)

const localSelected = ref<Set<string>>(new Set())
const userTouched = ref(false)

watch(
  inRangeCatalog,
  (list) => {
    if (!userTouched.value) {
      localSelected.value = new Set(list.map((m) => m.key))
      return
    }
    // 区间变化后剔除已不在区间内的键；用户手动清空时不自动回填
    const valid = new Set(list.map((m) => m.key))
    localSelected.value = new Set([...localSelected.value].filter((k) => valid.has(k)))
  },
  { immediate: true }
)

const colorMap = computed(() => modelColorMap(props.rows))

function colorOf(key: string): string {
  return colorMap.value.get(key) ?? 'var(--chart-c1)'
}

const sortKey = ref<BehaviorSortKey>('calls')
const sortDir = ref<BehaviorSortDir>('desc')
const expanded = ref<Set<string>>(new Set())

const profiles = computed(() =>
  buildBehaviorProfiles(
    props.rows,
    { start: props.start, end: props.end },
    localSelected.value,
    sortKey.value,
    sortDir.value
  )
)

function onSort(key: BehaviorSortKey): void {
  if (sortKey.value === key) sortDir.value = sortDir.value === 'desc' ? 'asc' : 'desc'
  else {
    sortKey.value = key
    sortDir.value = 'desc'
  }
}

function ariaSort(key: BehaviorSortKey): 'ascending' | 'descending' | 'none' {
  if (sortKey.value !== key) return 'none'
  return sortDir.value === 'desc' ? 'descending' : 'ascending'
}

function toggleModel(key: string): void {
  userTouched.value = true
  const next = new Set(localSelected.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  localSelected.value = next
}

function selectAll(): void {
  userTouched.value = true
  localSelected.value = new Set(inRangeCatalog.value.map((m) => m.key))
}

function toggleExpand(key: string): void {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}

/** 占比（0..1）→ 堆叠横条宽度字符串（小数位足够平滑，四段合计不因舍入产生可见缝隙）。 */
const PCT_WIDTH_SCALE = 100
const PCT_WIDTH_DECIMALS = 4
function pctWidth(share: number): string {
  return `${(share * PCT_WIDTH_SCALE).toFixed(PCT_WIDTH_DECIMALS)}%`
}

/** 堆叠横条段（width 已含 % 单位）。 */
interface StackSegment {
  key: string
  width: string
  background: string
}

/** 图例项（色点 + 中文名 + 百分比）。 */
interface StackLegendItem {
  key: string
  label: string
  color: string
  pct: string
}

/** 四象限展示序与分类色板固定映射（textOnly→c3 / thinkOnly→c4 / toolOnly→c2 / thinkTool→c1）。 */
const QUADRANT_META: readonly { key: keyof BehaviorQuadrants; labelKey: string; color: string }[] = [
  { key: 'textOnly', labelKey: 'settings.usage.behaviorReplyTextOnly', color: 'var(--chart-c3)' },
  { key: 'thinkOnly', labelKey: 'settings.usage.behaviorReplyThinkOnly', color: 'var(--chart-c4)' },
  { key: 'toolOnly', labelKey: 'settings.usage.behaviorReplyToolOnly', color: 'var(--chart-c2)' },
  { key: 'thinkTool', labelKey: 'settings.usage.behaviorReplyThinkTool', color: 'var(--chart-c1)' },
]

/** 功能族 → 分类色板固定映射（与四象限共用色板，同段不撞色）。 */
const FAMILY_META: Record<ToolFamily, { labelKey: string; color: string }> = {
  explore: { labelKey: 'settings.usage.behaviorFamilyExplore', color: 'var(--chart-c1)' },
  edit: { labelKey: 'settings.usage.behaviorFamilyEdit', color: 'var(--chart-c2)' },
  exec: { labelKey: 'settings.usage.behaviorFamilyExec', color: 'var(--chart-c3)' },
  web: { labelKey: 'settings.usage.behaviorFamilyWeb', color: 'var(--chart-c7)' },
  delegate: { labelKey: 'settings.usage.behaviorFamilyDelegate', color: 'var(--chart-c4)' },
  plan: { labelKey: 'settings.usage.behaviorFamilyPlan', color: 'var(--chart-c6)' },
  other: { labelKey: 'settings.usage.behaviorFamilyOther', color: 'var(--chart-c12)' },
}

function quadrantSegments(q: BehaviorQuadrants): StackSegment[] {
  return QUADRANT_META.map((m) => ({ key: m.key, width: pctWidth(q[m.key]), background: m.color }))
}

function quadrantLegend(q: BehaviorQuadrants): StackLegendItem[] {
  return QUADRANT_META.map((m) => ({ key: m.key, label: t(m.labelKey), color: m.color, pct: fmtBehaviorPct(q[m.key]) }))
}

function familySegments(items: readonly BehaviorToolFamilyItem[]): StackSegment[] {
  return items.map((f) => ({ key: f.family, width: pctWidth(f.share), background: FAMILY_META[f.family].color }))
}

function familyLegend(items: readonly BehaviorToolFamilyItem[]): StackLegendItem[] {
  return items.map((f) => ({ key: f.family, label: t(FAMILY_META[f.family].labelKey), color: FAMILY_META[f.family].color, pct: fmtBehaviorPct(f.share) }))
}

function detailItems(p: BehaviorProfile): { label: string; value: string }[] {
  return [
    { label: t('settings.usage.behaviorBlockThinkRate'), value: fmtBehaviorPct(p.blockThinkRate) },
    { label: t('settings.usage.behaviorThinkTextRatio'), value: fmtBehaviorRatio(p.thinkTextRatio) },
    { label: t('settings.usage.behaviorToolsPerTurn'), value: fmtBehaviorRatio(p.toolsPerToolTurn) },
    { label: t('settings.usage.behaviorToolErrorRate'), value: fmtBehaviorPct(p.toolErrorRate, 1) },
    { label: t('settings.usage.behaviorCacheHitRate'), value: fmtBehaviorPct(p.cacheHitRate) },
    { label: t('settings.usage.behaviorTopToolShare'), value: fmtBehaviorPct(p.topToolShare) },
    { label: t('settings.usage.behaviorThinkCv'), value: fmtBehaviorRatio(p.thinkCv) },
    { label: t('settings.usage.behaviorReadWriteRatio'), value: fmtBehaviorRatio(p.readWriteRatio) },
    { label: t('settings.usage.behaviorDelegateRate'), value: fmtBehaviorPct(p.delegateRate) },
  ]
}
</script>
