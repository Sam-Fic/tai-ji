<!--
  SubagentChannelStats —— drawer subagent 通道只读行（G9/F21）。

  仅用于无 composer 分支（引擎不支持续聊 chatCapable≠true / agentcall 快照）：agent · engine ·
  只读 · 子代理为后台任务，同列诊断（停因词 / 轮收条失败分类 / 被接管）。已停止但 chatCapable
  的实例仍挂 composer（停发门在 lane.send），其诊断由 SubagentTab 的已停诊断行
  （drawer-subagent-stopped-diagnostics，复用 SubagentChannelDiagnostics）承接，不经本组件。
  子代理 composer 不渲染任何指标/统计行（T015 裁决③：维持改造前现状），故无 bar 形态。
-->
<template>
  <div
    class="flex shrink-0 flex-wrap items-center gap-x-1.5 px-3.5 pb-2 text-[length:var(--text-3xs)] text-neutral-mid"
    data-testid="drawer-subagent-readonly"
  >
    <span data-testid="drawer-subagent-readonly-text">{{ channel.agent.value }} · {{ channel.engine.value }} · {{ t('panel.sideDrawer.subagentReadonly') }}</span>
    <SubagentChannelDiagnostics :session-id="sessionId" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSubagentChannel } from '@/composables/panel/useSubagentChannel'
import SubagentChannelDiagnostics from './SubagentChannelDiagnostics.vue'

const props = defineProps<{ sessionId: string | null }>()

const { t } = useI18n()
const channel = useSubagentChannel(computed(() => props.sessionId))
</script>
