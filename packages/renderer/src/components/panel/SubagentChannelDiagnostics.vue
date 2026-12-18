<!--
  SubagentChannelDiagnostics —— subagent 通道诊断行（停因词 / 轮收条失败分类 / 被接管）。
  消费面：SubagentChannelStats（只读行）+ SubagentTab 已停诊断行（已停 chatCapable 实例，
  composer 带上方）——数据源同源 useSubagentChannel。
-->
<template>
  <span class="flex min-w-0 items-center gap-1.5 font-mono text-[length:var(--text-3xs)]">
    <span
      v-if="channel.stopReason.value"
      class="shrink-0 text-neutral-dim opacity-70"
      :title="t('panel.sideDrawer.subagentStopReason')"
      data-testid="subagent-stop-reason"
    >{{ channel.stopReason.value }}</span>
    <span
      v-if="channel.failure.value"
      class="max-w-[180px] shrink-0 truncate"
      :class="channel.failure.value.toneClass"
      :title="channel.failure.value.title"
      data-testid="subagent-lastround-failure"
    >{{ channel.failure.value.text }}</span>
    <span
      v-if="channel.handled.value"
      class="shrink-0 text-neutral-dim opacity-70"
      :title="t('panel.sideDrawer.subagentHandledPrompt')"
      data-testid="subagent-lastround-handled"
    >handled</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSubagentChannel } from '@/composables/panel/useSubagentChannel'

const props = defineProps<{ sessionId: string | null }>()
const { t } = useI18n()
const channel = useSubagentChannel(computed(() => props.sessionId))
</script>
