<!--
  WorkflowDagPane —— 工作流实例页 DAG 容器（overlay v2 重构，spec §4.4 / design F7）。

  复用边界：画布本体 = WorkflowVizCanvas（内部经 deriveRuntimeCanvas 派生 + WorkflowVizEdges
  连线，共享派生逻辑零改动、零第二套绑定）；本组件只承担容器职责：
  - 骨架缓存结果按 props 接收（skeleton/dagError/loading——缓存本体在控制器
    workflow-viz-overlay.ts（任务 D），本组件只消费），渲染 加载 / 错误五码 / 画布 三态；
  - parsed:false 横幅由 WorkflowVizCanvas 内部承担（骨架不可用 + 纯运行态退化列）；
  - 未归属实例分组可点开对话：未归属行在 WorkflowVizCanvas 内非按钮形态——本组件经
    容器级事件委托（data-step-index 反查 call）上抛 openAgent，并以 scoped 后代选择器补
    hover/cursor 可点击语义（不改动 canvas2 文件——文件所有权边界）。

  容器契约：滚动位置保留由挂载方 v-show 承担（运行明细开关切换不卸载本组件）。
  字号口径：新增 chrome 元数据 12px（--text-xs），不出现 10-11px（design G2/F4）。
-->
<template>
  <section class="dag-pane flex min-h-0 min-w-0 flex-1 flex-col" data-testid="workflow-dag-pane" @click="onPaneClick">
    <!-- 骨架加载（StateBlock page loading 档，方案 C G8） -->
    <EmptyState
      v-if="loading"
      :icon="Loader2"
      :title="t('panel.workflowViz.dagLoading')"
      variant="page"
      kind="loading"
      icon-class="animate-spin text-neutral-dim"
      test-id="workflow-dag-loading"
    />
    <!-- 骨架不可得（StateBlock page error 档；错误五码：结构化领域回执四码 + channel 通道错误，
         归一形态见 overlay/types.ts；error code 以 meta 字样附属展示） -->
    <div v-else-if="dagError !== null" class="flex min-h-0 flex-1 flex-col" data-testid="workflow-dag-fallback">
      <EmptyState
        :icon="TriangleAlert"
        :title="dagErrorLabel"
        :description="dagError.code"
        variant="page"
        kind="error"
        test-id="workflow-dag-error"
      />
      <p class="px-[var(--panel-pad)] pb-2 text-center font-mono text-[length:var(--text-2xs)] text-neutral-dim" data-testid="workflow-dag-error-code">
        {{ dagError.code }}
      </p>
    </div>
    <!-- 画布（静态骨架层 + 运行实例层；parsed:false 横幅内部承担） -->
    <WorkflowVizCanvas
      v-else-if="skeleton !== null"
      :run="runView"
      :skeleton="skeleton"
      @open-agent="(call) => emit('openAgent', call)"
    />
    <!-- 防御兜底（loading=false 且无错误且无骨架——理论不可达，落加载语义不白屏） -->
    <EmptyState
      v-else
      :icon="Loader2"
      :title="t('panel.workflowViz.dagLoading')"
      variant="page"
      kind="loading"
      icon-class="animate-spin text-neutral-dim"
      test-id="workflow-dag-loading"
    />
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Loader2, TriangleAlert } from '@lucide/vue'
import { EmptyState } from '@taiji/ui'
import WorkflowVizCanvas from '../../canvas2/WorkflowVizCanvas.vue'
import type { CanvasRunView, VizSkeleton } from '../../canvas2/derive-runtime-canvas'
import type { WorkflowVizDagLoadError } from '../types'
import type { WorkflowAgentCall, WorkflowRunRecord } from '@taiji/shared'

const props = defineProps<{
  /** 当前 run 记录（null = 记录未就绪——画布以空运行视图渲染静态层）。 */
  run: WorkflowRunRecord | null
  /** 静态骨架（per-run 缓存结果；null = 未就绪——加载态接管）。 */
  skeleton: VizSkeleton | null
  /** 骨架不可得归一错误（null = 通道正常）。 */
  dagError: WorkflowVizDagLoadError | null
  /** 骨架在途/未命中（容器按缓存态推导）。 */
  loading: boolean
}>()

const emit = defineEmits<{
  /** 实例点击上抛（归属实例经画布、未归属实例经事件委托；守卫与开 tab 裁决归容器）。 */
  openAgent: [call: WorkflowAgentCall]
}>()

const { t } = useI18n()

/** 画布输入视图（记录未就绪窗口：空运行视图先画静态层，实例层随记录到达）。 */
const runView = computed<CanvasRunView>(() =>
  props.run ?? { status: 'running', agentCalls: [], usedTokens: 0 },
)

/** 错误五码文案（结构化领域回执四码 + channel 通道错误；未知历史码呈 message）。 */
const dagErrorLabel = computed(() => {
  const err = props.dagError
  if (!err) return ''
  switch (err.code) {
    case 'legacy_format_unsupported': return t('panel.workflowViz.dagErrorLegacyFormat')
    case 'no_script_source': return t('panel.workflowViz.dagErrorNoScriptSource')
    case 'record_not_found': return t('panel.workflowViz.dagErrorRecordNotFound')
    case 'path_rejected': return t('panel.workflowViz.dagErrorPathRejected')
    case 'channel': return t('panel.workflowViz.dagErrorChannel')
    default: return err.message
  }
})

/**
 * 未归属实例行点击（事件委托——未归属行在 WorkflowVizCanvas 内非按钮形态，本容器
 * 统一捕获）：data-step-index 反查 call 上抛 openAgent。归属实例行由画布自身 emit，
 * 不经本委托（两者互斥的 DOM 子树）。stepIndex = call.id（derive-runtime-canvas
 * 富实例回联契约），反查失败静默（陈旧 DOM 与新记录交叠窗口）。
 */
function onPaneClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return
  const row = target.closest('[data-testid="wfvz-unattributed-item"]')
  if (row === null) return
  const stepIndex = Number(row.getAttribute('data-step-index'))
  if (!Number.isInteger(stepIndex)) return
  const call = props.run?.agentCalls.find((c) => c.id === stepIndex)
  if (call === undefined) return
  emit('openAgent', call)
}
</script>

<style scoped>
/*
 * 未归属实例行可点击语义（escape-hatch 后代选择器）：行为层（点击上抛）在本容器，
 * hover/cursor 视觉语义以 :deep 补齐——不改 canvas2 文件（文件所有权边界）。
 * 选择器锚 = 画布稳定的 testid 契约锚（与事件委托同一锚，漂移同生共灭）。
 */
.dag-pane :deep([data-testid='wfvz-unattributed-item']) {
  cursor: pointer;
  border-radius: var(--radius-xs);
  min-height: 28px;
  padding: 0 6px;
  transition: background var(--duration-fast) var(--ease-out);
}
.dag-pane :deep([data-testid='wfvz-unattributed-item']):hover {
  background: var(--surface-hover);
}
</style>
