<!--
  StatsModelTimelineCard · 单模型特征趋势卡（独立于概览 / 对比 / 特征画像三卡）。
  单模型选择（区间内有调用的模型胶囊，单选）+ 多特征勾选（用量特征 + 行为特征）+ 时间粒度
  （日 / 周 / 月）+ 纵轴模式（原始值 / 各自归一化）。每个勾选特征一条折线，同图展示。
  区间跟随页面顶部大盘区间；模型 / 特征选择为本卡局部状态，不影响其他卡片。
-->
<template>
  <GroupCard
    class="[&_.group-head]:flex-wrap [&_.head-right]:min-w-0 [&_.head-right]:flex-wrap [&_.head-right]:justify-end"
    data-testid="stats-model-timeline-card"
  >
    <template #head>
      <div class="gc-head-text">
        <h3 class="gc-title">{{ t('settings.usage.timelineTitle') }}</h3>
        <div class="gc-sub">{{ t('settings.usage.timelineDesc') }}</div>
      </div>
    </template>
    <template #actions>
      <StatsSegment
        :options="GRANULARITY_OPTIONS"
        :model-value="granularity"
        :label="t('settings.usage.timelineGranularityLabel')"
        test-prefix="stats-timeline-granularity"
        @update:model-value="granularity = $event as ModelTimelineGranularity"
      />
      <StatsSegment
        :options="SCALE_OPTIONS"
        :model-value="scaleMode"
        :label="t('settings.usage.timelineScaleLabel')"
        test-prefix="stats-timeline-scale"
        @update:model-value="scaleMode = $event as TimelineScaleMode"
      />
    </template>

    <div class="flex flex-col gap-[12px] px-[16px] py-[12px]">
      <div
        v-if="inRangeModels.length === 0"
        class="rounded-[var(--radius)] border border-dashed border-[var(--border-strong)] px-[16px] py-[24px] text-center text-[length:var(--text-sm)] text-neutral-dim"
        data-testid="stats-timeline-empty-models"
        role="status"
      >
        {{ t('settings.usage.timelineEmptyModels') }}
      </div>

      <template v-else>
        <div class="flex flex-wrap items-center gap-[4px]" role="group" :aria-label="t('settings.usage.timelineModelLabel')">
          <span class="mr-[4px] text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t('settings.usage.timelineModelLabel') }}</span>
          <Button
            v-for="m in inRangeModels"
            :key="m.key"
            variant="ghost"
            :aria-pressed="selectedModel === m.key"
            :data-testid="`stats-timeline-model-${m.key}`"
            class="h-[24px] gap-[6px] rounded-[var(--radius-sm)] px-[8px] font-mono text-[length:var(--text-xs)] hover:bg-transparent"
            :class="selectedModel === m.key ? 'text-neutral-fg bg-surface-hover' : 'text-neutral-dim opacity-60'"
            @click="selectModel(m.key)"
          >
            <span class="size-[8px] shrink-0 rounded-[2px]" :style="{ background: colorOf(m.key) }" aria-hidden="true" />
            {{ m.model }}
            <span class="text-neutral-dim">{{ m.provider }}</span>
          </Button>
        </div>

        <div
          v-for="group in FEATURE_GROUPS"
          :key="group.labelKey"
          class="flex flex-wrap items-center gap-[4px]"
          role="group"
          :aria-label="t(group.labelKey)"
        >
          <span class="mr-[4px] text-[length:var(--text-xs)] font-semibold text-neutral-fg-2">{{ t(group.labelKey) }}</span>
          <Button
            v-for="f in group.features"
            :key="f"
            variant="ghost"
            :aria-pressed="selectedFeatures.has(f)"
            :data-testid="`stats-timeline-feature-${f}`"
            class="h-[24px] gap-[6px] rounded-[var(--radius-sm)] px-[8px] text-[length:var(--text-xs)] hover:bg-transparent"
            :class="selectedFeatures.has(f) ? 'text-neutral-fg bg-surface-hover' : 'text-neutral-dim opacity-60'"
            @click="toggleFeature(f)"
          >
            <span class="size-[8px] shrink-0 rounded-[2px]" :style="{ background: featureColorOf(f) }" aria-hidden="true" />
            {{ t(FEATURE_LABEL_KEYS[f]) }}
          </Button>
        </div>

        <div
          v-if="selectedFeatures.size === 0"
          class="rounded-[var(--radius)] border border-dashed border-[var(--border-strong)] px-[16px] py-[24px] text-center text-[length:var(--text-sm)] text-neutral-dim"
          data-testid="stats-timeline-empty-features"
          role="status"
        >
          {{ t('settings.usage.timelineEmptyFeatures') }}
        </div>
        <div
          v-else-if="!hasAnyValue"
          class="rounded-[var(--radius)] border border-dashed border-[var(--border-strong)] px-[16px] py-[24px] text-center text-[length:var(--text-sm)] text-neutral-dim"
          data-testid="stats-timeline-empty-data"
          role="status"
        >
          {{ t('settings.usage.timelineEmptyData') }}
        </div>
        <template v-else>
          <StatsModelTimelineChart
            :buckets="timeline?.buckets ?? []"
            :series="chartSeries"
            :normalize="scaleMode === 'normalized'"
            :chart-aria="t('settings.usage.timelineChartAria', { model: selectedModel ?? '', n: chartSeries.length })"
          />
          <p class="text-[length:var(--text-2xs)] leading-relaxed text-neutral-dim">{{ t('settings.usage.timelineFootnote') }}</p>
        </template>
      </template>
    </div>
  </GroupCard>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { GroupCard } from '@taiji/ui/features/settings'
import { Button } from '@/components/ui/button'
import {
  MODEL_TIMELINE_BEHAVIOR_FEATURES,
  MODEL_TIMELINE_FEATURES,
  MODEL_TIMELINE_USAGE_FEATURES,
  buildModelTimeline,
  modelColorMap,
  rankInRangeModels,
  seriesColor,
  type ModelTimelineFeature,
  type ModelTimelineGranularity,
} from '@taiji/core'
import type { UsageStatsRow } from '@taiji/shared'
import StatsModelTimelineChart, { type TimelineChartSeries } from './StatsModelTimelineChart.vue'
import StatsSegment, { type StatsSegmentOption } from './StatsSegment.vue'
import { fmtTimelineValue } from './stats-timeline-format'

type TimelineScaleMode = 'raw' | 'normalized'

const props = defineProps<{
  rows: readonly UsageStatsRow[]
  start: string
  end: string
}>()

const { t } = useI18n()

const DEFAULT_FEATURES: readonly ModelTimelineFeature[] = ['thinkRate', 'toolTurnRate', 'textTurnRate']

const FEATURE_LABEL_KEYS: Record<ModelTimelineFeature, string> = {
  calls: 'settings.usage.timelineFeatureCalls',
  tokens: 'settings.usage.timelineFeatureTokens',
  duration: 'settings.usage.timelineFeatureDuration',
  toolCalls: 'settings.usage.timelineFeatureToolCalls',
  thinkingChars: 'settings.usage.timelineFeatureThinkingChars',
  cost: 'settings.usage.timelineFeatureCost',
  thinkRate: 'settings.usage.behaviorThinkRate',
  toolTurnRate: 'settings.usage.behaviorToolRate',
  textTurnRate: 'settings.usage.behaviorTextRate',
  thinkAvgChars: 'settings.usage.behaviorThinkLen',
  charsPerToken: 'settings.usage.behaviorCharsPerToken',
  toolErrorRate: 'settings.usage.behaviorToolErrorRate',
  cacheHitRate: 'settings.usage.behaviorCacheHitRate',
  toolsPerToolTurn: 'settings.usage.behaviorToolsPerTurn',
  delegateRate: 'settings.usage.behaviorDelegateRate',
}

const FEATURE_GROUPS: readonly { labelKey: string; features: readonly ModelTimelineFeature[] }[] = [
  { labelKey: 'settings.usage.timelineGroupUsage', features: MODEL_TIMELINE_USAGE_FEATURES },
  { labelKey: 'settings.usage.timelineGroupBehavior', features: MODEL_TIMELINE_BEHAVIOR_FEATURES },
]

const GRANULARITY_OPTIONS = computed<StatsSegmentOption[]>(() => [
  { value: 'day', label: t('settings.usage.timelineGranularityDay') },
  { value: 'week', label: t('settings.usage.timelineGranularityWeek') },
  { value: 'month', label: t('settings.usage.timelineGranularityMonth') },
])
const SCALE_OPTIONS = computed<StatsSegmentOption[]>(() => [
  { value: 'raw', label: t('settings.usage.timelineScaleRaw') },
  { value: 'normalized', label: t('settings.usage.timelineScaleNormalized') },
])

const granularity = ref<ModelTimelineGranularity>('day')
const scaleMode = ref<TimelineScaleMode>('raw')
const selectedModel = ref<string | null>(null)
const selectedFeatures = ref<Set<ModelTimelineFeature>>(new Set(DEFAULT_FEATURES))

const inRangeModels = computed(() => rankInRangeModels(props.rows, props.start, props.end))

watch(
  inRangeModels,
  (list) => {
    if (selectedModel.value !== null && list.some((m) => m.key === selectedModel.value)) return
    selectedModel.value = list[0]?.key ?? null
  },
  { immediate: true }
)

const colorMap = computed(() => modelColorMap(props.rows))
function colorOf(key: string): string {
  return colorMap.value.get(key) ?? seriesColor(0)
}

function featureColorOf(feature: ModelTimelineFeature): string {
  return seriesColor(MODEL_TIMELINE_FEATURES.indexOf(feature))
}

function selectModel(key: string): void {
  selectedModel.value = key
}

function toggleFeature(feature: ModelTimelineFeature): void {
  const next = new Set(selectedFeatures.value)
  if (next.has(feature)) next.delete(feature)
  else next.add(feature)
  selectedFeatures.value = next
}

const timeline = computed(() => {
  const modelKey = selectedModel.value
  if (modelKey === null) return null
  const features = MODEL_TIMELINE_FEATURES.filter((f) => selectedFeatures.value.has(f))
  return buildModelTimeline(props.rows, {
    modelKey,
    start: props.start,
    end: props.end,
    granularity: granularity.value,
    features,
  })
})

const hasAnyValue = computed(() => {
  const tl = timeline.value
  if (tl === null || tl.series.length === 0) return false
  return tl.series.some((s) => s.values.some((v) => v !== null))
})

const chartSeries = computed<TimelineChartSeries[]>(() => {
  const tl = timeline.value
  if (tl === null) return []
  return tl.series.map((s) => ({
    key: s.feature,
    label: t(FEATURE_LABEL_KEYS[s.feature]),
    color: s.color,
    values: s.values,
    display: s.values.map((v) => fmtTimelineValue(s.feature, v)),
  }))
})
</script>
