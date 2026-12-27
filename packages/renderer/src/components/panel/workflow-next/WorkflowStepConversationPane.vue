<!--
  WorkflowStepConversationPane —— 运行详情右侧半屏对话流（选中 agent 节点后展示）。

  复用现成 subagent 三段式虚拟 id 管线（useSubagentTabData + MessageStream，与 drawer
  SubagentTab 同一套拉历史 / 流式订阅 / entry 投影），独立 streamScope 防与 drawer 订阅
  互踩。step.subagentId 未绑定（step.bound 尚未到达）时显示等待态，绑定就绪后 watch
  virtualId 自动加载；切换步骤 / 卸载时先停旧订阅再加载新会话，避免跨代理串流。
-->
<template>
  <div
    class="flex min-h-0 flex-col overflow-hidden border-l border-hairline bg-surface"
    data-testid="wf-next-conv-pane"
  >
    <!-- 头部 meta：状态点 + 名称 + phase + 状态 + 模型/思考 + 时长/tokens + 关闭 -->
    <div class="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-hairline px-2 py-1.5 text-[length:var(--text-xs)]">
      <StatusDot
        :tone="workflowStepStatusTone(step.status)"
        size="sm"
        :label="t(`panel.workflowNext.stepStatus.${step.status}`)"
      />
      <span
        class="min-w-0 max-w-[40%] truncate font-medium text-neutral-fg"
        data-testid="wf-next-conv-name"
        :title="step.name"
      >{{ step.name }}</span>
      <span v-if="step.phase !== undefined" class="shrink-0 text-neutral-dim">{{ step.phase }}</span>
      <span class="shrink-0 text-neutral-mid" data-testid="wf-next-conv-status">
        {{ t(`panel.workflowNext.stepStatus.${step.status}`) }}
      </span>
      <span
        class="min-w-0 max-w-full truncate font-mono text-neutral-mid"
        data-testid="wf-next-conv-model"
        :title="modelLine"
      >{{ modelLine }}</span>
      <span v-if="step.durationMs !== undefined" class="shrink-0 font-mono text-neutral-dim">
        {{ durationText(step.durationMs) }}
      </span>
      <span v-if="(step.totalTokens ?? 0) > 0" class="shrink-0 font-mono text-neutral-dim">
        {{ formatTokens(step.totalTokens ?? 0, 'tokens') }}
      </span>
      <Button
        variant="ghost"
        size="icon"
        class="ml-auto size-[var(--ctl-h-sm)] shrink-0 rounded-sm text-neutral-dim hover:text-neutral-fg"
        :aria-label="t('panel.workflowNext.conversationClose')"
        data-testid="wf-next-conv-close"
        @click="emit('close')"
      >
        <X class="size-3" stroke-width="1.8" aria-hidden="true" />
      </Button>
    </div>

    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <EmptyState
        v-if="loadError !== null"
        :icon="AlertCircle"
        :title="t('panel.workflowNext.conversationLoadFailed')"
        :description="loadError"
        variant="page"
        kind="error"
        test-id="wf-next-conv-error"
      >
        <Button variant="secondary" size="sm" data-testid="wf-next-conv-retry" @click="retry">
          {{ t('panel.workflowNext.retry') }}
        </Button>
      </EmptyState>
      <EmptyState
        v-else-if="virtualId === null"
        :icon="Loader2"
        :title="t('panel.workflowNext.conversationWaiting')"
        variant="page"
        kind="loading"
        icon-class="animate-spin text-neutral-dim"
        test-id="wf-next-conv-waiting"
      />
      <MessageStream v-else :session-id="virtualId" :key="virtualId" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Loader2, X } from '@lucide/vue'
import type { WorkflowStepView } from '@taiji/shared/workflow-next'
import { subagentVirtualId } from '@taiji/shared'
import { getSettingsStore } from '@taiji/core'
import { Button, EmptyState, StatusDot } from '@taiji/ui'
import MessageStream from '@/components/panel/MessageStream.vue'
import { useSubagentTabData } from '@/composables/panel/useSubagentTabData'
import { useSubagentStore } from '@/stores/subagent'
import { workflowStepStatusTone } from './workflow-next-status'
import { formatModelWithThinking } from './workflow-model-display'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'
import { formatTokens } from '@/lib/token-format'

const props = defineProps<{
  sessionId: string
  step: WorkflowStepView
}>()

const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const subagentStore = useSubagentStore()
const settingsStore = getSettingsStore()
const providers = computed(() => settingsStore.providers.value)

/** 独立订阅 scope：运行详情与其他 subagent 消费方（drawer / 旧 agent tab）互不踩订阅。 */
const STREAM_SCOPE = 'wf-next:step-conversation'

const virtualId = computed<string | null>(() => {
  const subagentId = props.step.subagentId
  return subagentId === undefined ? null : subagentVirtualId(props.sessionId, subagentId)
})

const { loadError, loadSubagentData, stopSubagentStream } = useSubagentTabData({
  currentRecord: computed(() => {
    const subagentId = props.step.subagentId
    if (subagentId === undefined) return null
    return subagentStore.getRecordsBySession(props.sessionId).find((r) => r.subagentId === subagentId) ?? null
  }),
  noOutcomeText: () => t('panel.sideDrawer.subagentNoOutcome'),
  streamScope: STREAM_SCOPE,
})

function loadIfBound(vid: string | null): void {
  if (vid !== null) void loadSubagentData(vid)
}

onMounted(() => {
  loadIfBound(virtualId.value)
})

// 切换步骤（或 subagentId 就绪）：先停旧订阅再加载新会话，不泄漏上一代理的流
watch(virtualId, (vid) => {
  stopSubagentStream()
  loadIfBound(vid)
})

onUnmounted(() => {
  stopSubagentStream()
})

const modelLine = computed(() => formatModelWithThinking(props.step.model, providers.value, t))

function durationText(ms: number): string {
  return formatCompactDuration(Math.floor(ms / MS_PER_SECOND), { hours: false })
}

function retry(): void {
  loadIfBound(virtualId.value)
}
</script>
