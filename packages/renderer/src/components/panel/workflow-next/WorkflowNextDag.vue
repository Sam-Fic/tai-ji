<!--
  WorkflowNextDag —— workflow-next 运行详情 DAG 视图。

  数据 = 父 pane 传入的 steps（按 stepIndex 升序的扁平视图）；布局由纯函数
  deriveWorkflowDagLayout 现场推导（时间区间重叠 → 同波，相邻波全连），不静态解析
  脚本、不新增视图字段。节点 = 运行步骤：agent 节点可点（emit select，父 pane 打开
  半屏对话流），effect 节点非交互（无会话流可展示）。selectedKey 仅做选中态强调，
  选中权归父 pane（`${stepIndex}:${attempt}`，resume 重派 attempt 变化即 key 变化）。
-->
<template>
  <div
    class="relative min-h-0 flex-1 overflow-auto"
    data-testid="wf-next-dag"
    role="group"
    :aria-label="t('panel.workflowNext.detailDagAria')"
  >
    <EmptyState
      v-if="steps.length === 0"
      :icon="ListChecks"
      :title="t('panel.workflowNext.emptySteps')"
      variant="page"
      test-id="wf-next-dag-empty"
    />
    <div
      v-else
      class="relative"
      :style="canvasStyle"
      data-testid="wf-next-dag-canvas"
    >
      <!-- 边层：SVG 绝对定位铺满画布，pointer-events-none 不抢节点交互 -->
      <svg
        class="pointer-events-none absolute inset-0"
        :width="layout.width"
        :height="layout.height"
        aria-hidden="true"
      >
        <g v-for="edge in layout.edges" :key="edge.key">
          <path :d="edge.path" fill="none" stroke="var(--border-strong)" stroke-width="1.5" />
          <path :d="edge.arrowPath" fill="var(--border-strong)" />
        </g>
      </svg>

      <!-- 节点层：absolute 定位，坐标 = 布局纯函数产出 -->
      <div
        v-for="node in layout.nodes"
        :key="node.key"
        :data-testid="`wf-next-dag-node-${node.step.stepIndex}`"
        :data-step-status="node.step.status"
        :role="node.step.kind === 'agent' ? 'button' : undefined"
        :tabindex="node.step.kind === 'agent' ? 0 : undefined"
        class="absolute flex flex-col gap-0.5 overflow-hidden rounded-sm border px-2 py-1.5 text-[length:var(--text-xs)] leading-4 text-neutral-fg outline-none focus-visible:ring-2 focus-visible:ring-accent"
        :class="nodeClass(node.step)"
        :style="nodeStyle(node)"
        :title="node.step.name"
        @click="onActivate(node.step)"
        @keydown.enter="onKeydown($event, node.step)"
        @keydown.space="onKeydown($event, node.step)"
      >
        <!-- 首行：状态点 + 名称 + attempt（>1 时显示重派次数） -->
        <div class="flex min-w-0 items-center gap-1.5">
          <StatusDot
            :tone="workflowStepStatusTone(node.step.status)"
            size="sm"
            :label="t(`panel.workflowNext.stepStatus.${node.step.status}`)"
          />
          <span class="min-w-0 flex-1 truncate font-medium">{{ node.step.name }}</span>
          <span
            v-if="node.step.attempt > 1"
            class="shrink-0 rounded-xs bg-bg-input px-1 font-mono text-neutral-mid"
          >a{{ node.step.attempt }}</span>
        </div>

        <!-- 次行：kind 徽标 + phase chip + 失败标记 -->
        <div class="flex min-w-0 items-center gap-1.5 text-neutral-mid">
          <span class="inline-flex shrink-0 items-center gap-1 rounded-xs bg-bg-input px-1">
            <component
              :is="node.step.kind === 'agent' ? Bot : Zap"
              class="size-3 shrink-0"
              :stroke-width="1.8"
              aria-hidden="true"
            />
            <span>{{ t(`panel.workflowNext.kind.${node.step.kind}`) }}</span>
          </span>
          <span v-if="node.step.phase !== undefined" class="min-w-0 truncate">{{ node.step.phase }}</span>
          <AlertCircle
            v-if="isFailed(node.step)"
            class="ml-auto size-3 shrink-0 text-danger"
            :stroke-width="1.8"
            aria-hidden="true"
          />
        </div>

        <!-- 模型 + 思考等级（缺省按宿主解析规则派生，不留空） -->
        <span
          class="block truncate font-mono text-neutral-mid"
          :data-testid="`wf-next-dag-node-model-${node.step.stepIndex}`"
          :title="modelLine(node.step)"
        >{{ modelLine(node.step) }}</span>

        <!-- 时长 / token 合计（有则显示） -->
        <div
          v-if="node.step.durationMs !== undefined || (node.step.totalTokens ?? 0) > 0"
          class="flex min-w-0 items-center gap-2 font-mono text-neutral-dim"
        >
          <span v-if="node.step.durationMs !== undefined">{{ durationText(node.step.durationMs) }}</span>
          <span v-if="(node.step.totalTokens ?? 0) > 0">{{ formatTokens(node.step.totalTokens ?? 0, 'tokens') }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Bot, ListChecks, Zap } from '@lucide/vue'
import type { WorkflowStepView } from '@taiji/shared/workflow-next'
import { getSettingsStore } from '@taiji/core'
import { EmptyState, StatusDot } from '@taiji/ui'
import { deriveWorkflowDagLayout, type WorkflowDagNode } from './workflow-dag-layout'
import { workflowStepStatusTone } from './workflow-next-status'
import { formatModelWithThinking } from './workflow-model-display'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'
import { formatTokens } from '@/lib/token-format'

const props = defineProps<{
  steps: readonly WorkflowStepView[]
  selectedKey?: string | null
}>()

const emit = defineEmits<{ select: [step: WorkflowStepView] }>()

const { t } = useI18n()
const settingsStore = getSettingsStore()
const providers = computed(() => settingsStore.providers.value)

const layout = computed(() => deriveWorkflowDagLayout(props.steps))

const canvasStyle = computed(() => ({
  width: `${layout.value.width}px`,
  height: `${layout.value.height}px`,
  minWidth: `${layout.value.width}px`,
  minHeight: `${layout.value.height}px`,
}))

function nodeStyle(node: WorkflowDagNode): Record<string, string> {
  return {
    left: `${node.x}px`,
    top: `${node.y}px`,
    width: `${node.width}px`,
    height: `${node.height}px`,
  }
}

function isFailed(step: WorkflowStepView): boolean {
  return step.status === 'failed' || (step.result !== undefined && !step.result.ok)
}

function isSelected(step: WorkflowStepView): boolean {
  return props.selectedKey === `${step.stepIndex}:${step.attempt}`
}

function nodeClass(step: WorkflowStepView): string[] {
  return [
    step.kind === 'agent' ? 'cursor-pointer hover:border-accent' : 'cursor-default',
    isSelected(step)
      ? 'border-accent ring-1 ring-accent-ring'
      : isFailed(step) ? 'border-danger' : 'border-border-strong',
    isFailed(step) ? 'bg-danger-soft' : 'bg-bg-card',
  ]
}

function modelLine(step: WorkflowStepView): string {
  return formatModelWithThinking(step.model, providers.value, t)
}

function durationText(ms: number): string {
  return formatCompactDuration(Math.floor(ms / MS_PER_SECOND), { hours: false })
}

/** 仅 agent 节点可选中（effect 节点无子代理会话流可展示）。 */
function onActivate(step: WorkflowStepView): void {
  if (step.kind !== 'agent') return
  emit('select', step)
}

function onKeydown(event: KeyboardEvent, step: WorkflowStepView): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  onActivate(step)
}
</script>
