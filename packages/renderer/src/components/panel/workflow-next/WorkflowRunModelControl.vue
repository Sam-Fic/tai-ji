<!--
  WorkflowRunModelControl —— run 级生效模型 + 思考等级展示与「改模型」入口。

  模型解析链（override > initialModel > 最高 stepIndex 的 step.model）与展示派生走
  workflow-model-display 单源；思考等级缺省按模型目录最高可用档显示，目录未知回落
  「默认」，不留空洞。ops.setModel.allowed 为 true 时渲染按钮开启全局单例改模型浮卡
  （WorkflowSetModelPopover，不另写选择器）；否则渲染非交互 span（terminal 时
  `wf-next-op-setModel` 不存在，模型文本仍可读）。
-->
<template>
  <div class="flex min-w-0 items-center gap-1.5" data-testid="wf-next-run-model-control">
    <Button
      v-if="canSetModel"
      variant="secondary"
      size="sm"
      class="min-w-0 max-w-full justify-start gap-1.5"
      :aria-label="t('panel.workflowNext.modelControlAria')"
      data-testid="wf-next-op-setModel"
      @click="openSetModel"
    >
      <span class="min-w-0 truncate font-mono" data-testid="wf-next-run-model">{{ modelText }}</span>
      <span
        v-if="run.modelOverride !== undefined"
        class="shrink-0 rounded-xs bg-accent-soft px-1 text-accent"
        data-testid="wf-next-run-model-override"
      >{{ t('panel.workflowNext.overrideBadge') }}</span>
    </Button>
    <span v-else class="inline-flex min-w-0 items-center gap-1.5">
      <span class="min-w-0 truncate font-mono text-neutral-mid" data-testid="wf-next-run-model">{{ modelText }}</span>
      <span
        v-if="run.modelOverride !== undefined"
        class="shrink-0 rounded-xs bg-accent-soft px-1 text-accent"
        data-testid="wf-next-run-model-override"
      >{{ t('panel.workflowNext.overrideBadge') }}</span>
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import { getSettingsStore } from '@taiji/core'
import { Button } from '@/components/ui/button'
import { useWorkflowSetModelStore } from '@/stores/workflow-set-model'
import { effectiveRunModel, formatModelWithThinking } from './workflow-model-display'

const props = defineProps<{
  sessionId: string
  run: WorkflowRunView
}>()

const { t } = useI18n()
const settingsStore = getSettingsStore()
const providers = computed(() => settingsStore.providers.value)

const canSetModel = computed(() => props.run.ops.setModel.allowed)

const modelText = computed(() => {
  const model = effectiveRunModel(props.run)
  if (model === undefined) return t('panel.workflowNext.setModelDialog.noModel')
  return formatModelWithThinking(model, providers.value, t)
})

function openSetModel(event: MouseEvent): void {
  const element = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  useWorkflowSetModelStore().openForRun(props.sessionId, props.run.runId, {
    rect: element === null ? null : element.getBoundingClientRect(),
    element,
  })
}
</script>
