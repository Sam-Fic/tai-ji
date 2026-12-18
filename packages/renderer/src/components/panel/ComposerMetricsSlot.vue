<!-- 右簇指标槽：仅主通道指标组（TTFT/速度/缓存/容量），
     密度聚合同规则（expanded/aggregated/absent）由外层 density 驱动。
     子代理通道不渲染任何指标/统计行（T015 裁决③：维持改造前现状——子代理 composer 无统计行），
     外层对 subagent 恒传 metricsSlot='absent'，本槽位不占位。 -->
<template>
  <div
    v-if="sessionId && metricsSlot !== 'absent'"
    :class="metricsSlot === 'aggregated' ? AGGREGATE_GROUP_CLASS : EXPANDED_GROUP_CLASS"
  >
    <ComposerMetricsAggregate v-if="metricsSlot === 'aggregated'" :session-id="sessionId" :model-id="currentModelId" />
    <template v-else>
      <GenStatsTriggers :session-id="sessionId" :model-id="currentModelId" />
      <ContextCapacityPopover :session-id="sessionId" :model-id="currentModelId" />
    </template>
  </div>
</template>

<script setup lang="ts">
import { AGGREGATE_GROUP_CLASS, EXPANDED_GROUP_CLASS } from '@/components/panel/tray/use-composer-bar-density'
import ComposerMetricsAggregate from './ComposerMetricsAggregate.vue'
import GenStatsTriggers from './GenStatsTriggers.vue'
import ContextCapacityPopover from './ContextCapacityPopover.vue'

defineProps<{
  sessionId: string | null
  metricsSlot: 'expanded' | 'aggregated' | 'absent'
  currentModelId: string
}>()
</script>
