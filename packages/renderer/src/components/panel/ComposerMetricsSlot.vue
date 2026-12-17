<!-- 右簇指标槽：主通道指标组（TTFT/速度/缓存/容量）与 subagent 通道统计行（身份+耗时），
     密度聚合同规则（expanded/aggregated/absent）由外层 density 驱动。 -->
<template>
  <div
    v-if="sessionId && !subagent && metricsSlot !== 'absent'"
    :class="metricsSlot === 'aggregated' ? AGGREGATE_GROUP_CLASS : EXPANDED_GROUP_CLASS"
  >
    <ComposerMetricsAggregate v-if="metricsSlot === 'aggregated'" :session-id="sessionId" :model-id="currentModelId" />
    <template v-else>
      <GenStatsTriggers :session-id="sessionId" :model-id="currentModelId" />
      <ContextCapacityPopover :session-id="sessionId" :model-id="currentModelId" />
    </template>
  </div>
  <div
    v-else-if="subagent && sessionId && metricsSlot !== 'absent'"
    :class="metricsSlot === 'aggregated' ? AGGREGATE_GROUP_CLASS : EXPANDED_GROUP_CLASS"
  >
    <SubagentChannelStats :session-id="sessionId" :aggregated="metricsSlot === 'aggregated'" />
  </div>
</template>

<script setup lang="ts">
import { AGGREGATE_GROUP_CLASS, EXPANDED_GROUP_CLASS } from '@/components/panel/tray/use-composer-bar-density'
import ComposerMetricsAggregate from './ComposerMetricsAggregate.vue'
import GenStatsTriggers from './GenStatsTriggers.vue'
import ContextCapacityPopover from './ContextCapacityPopover.vue'
import SubagentChannelStats from './SubagentChannelStats.vue'

defineProps<{
  sessionId: string | null
  subagent: boolean
  metricsSlot: 'expanded' | 'aggregated' | 'absent'
  currentModelId: string
}>()
</script>
