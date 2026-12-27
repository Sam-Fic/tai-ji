<!--
  WorkflowNextRunDetail —— workflow-next 单 run 详情（DAG + 半屏对话流）。

  数据 = store.runViewOf(sessionId, runId)（byRun 写时索引读；视图字段零推导零重算）。
  展示面：头部（返回 / workflowName / 状态 pill / run 级模型控件 / 已用时长）→ 事实行
  （ownerAlive 三态含 unknown 显式标注、interruptedReason）→ 操作条（stop/discard/resume，
  WorkflowNextActionBar）→ error 行 → body（左 DAG 图 / 右半屏对话流）→ 终局结果块。

  DAG 布局现场由 steps 时间区间推导（无 callSiteId、不静态解析脚本）；点击 agent 节点
  打开右侧半屏对话流（effect 节点不可点）。选中 key = `${stepIndex}:${attempt}`（resume
  重派 attempt 变化即 key 变化），找不到自动回落 null；切 run 重置选中。

  返回动作 = 切 workspace workflow 段固定列表 tab（switchL2；run tab 保留在 L2，
  可再点回）——run 开合锚单一事实源 = core overlay workspace。

  view 未拉到（byRun 缺失——刷新在途 / run 不在册）显示加载态，不猜测状态。
-->
<template>
  <div class="flex min-h-0 flex-1 flex-col" data-testid="wf-next-detail">
    <template v-if="view !== null">
      <!-- 头部：返回 + 名称 + 状态 + 模型控件 + 时长 -->
      <div class="flex min-w-0 items-center gap-2 border-b border-hairline px-2 py-2">
        <Button
          variant="ghost"
          size="icon"
          class="size-[var(--ctl-h-sm)] shrink-0 rounded-sm text-neutral-dim hover:text-neutral-fg"
          :aria-label="t('panel.workflowNext.backToList')"
          data-testid="wf-next-detail-back"
          @click="backToList"
        >
          <ArrowLeft class="size-3" stroke-width="1.8" aria-hidden="true" />
        </Button>
        <span class="min-w-0 truncate text-[length:var(--text-sm)] font-semibold text-neutral-fg" data-testid="wf-next-detail-name">
          {{ view.workflowName }}
        </span>
        <StatusPill
          variant="badge"
          :tone="workflowNextStatusTone(view.status)"
          dot
          :label="t(`panel.workflowNext.status.${view.status}`)"
          test-id="wf-next-detail-status"
          class="shrink-0"
        />
        <WorkflowRunModelControl class="min-w-0 flex-1" :session-id="sessionId" :run="view" />
        <span class="ml-auto flex-none font-mono text-[length:var(--text-xs)] text-neutral-mid" data-testid="wf-next-detail-elapsed">
          {{ elapsedText(view.elapsed) }}
        </span>
      </div>

      <!-- 事实行（视图字段直读） -->
      <div class="flex flex-col gap-1 px-2 py-2 text-[length:var(--text-xs)] text-neutral-mid">
        <span class="flex items-center gap-2" data-testid="wf-next-owner-alive">
          <span>{{ t('panel.workflowNext.ownerAliveLabel') }}</span>
          <span :class="ownerAliveClass">{{ t(`panel.workflowNext.ownerAlive.${view.ownerAlive}`) }}</span>
        </span>
        <span v-if="view.status === 'interrupted' && view.interruptedReason !== undefined" class="flex items-center gap-2" data-testid="wf-next-interrupted-reason">
          <span>{{ t('panel.workflowNext.interruptedReasonLabel') }}</span>
          <span>{{ t(`panel.workflowNext.reason.${view.interruptedReason}`) }}</span>
        </span>
      </div>

      <!-- 操作条（stop / discard / resume；setModel 入口在头部模型控件） -->
      <div class="px-2 pb-2">
        <WorkflowNextActionBar :session-id="sessionId" :run="view" />
      </div>

      <!-- run 级错误（纯文本插值） -->
      <p
        v-if="view.error !== undefined"
        class="border-t border-hairline px-2 py-2 text-[length:var(--text-xs)] break-words text-danger"
        data-testid="wf-next-detail-error"
      >
        {{ view.error }}
      </p>

      <!-- body：左 DAG（可滚动）/ 右半屏对话流（选中 agent 节点时出现） -->
      <div class="flex min-h-0 flex-1 border-t border-hairline">
        <div class="flex min-w-0 flex-1" data-testid="wf-next-detail-dag">
          <WorkflowNextDag
            class="min-w-0 flex-1"
            :steps="view.steps"
            :selected-key="selectedKey"
            @select="onSelectStep"
          />
        </div>
        <WorkflowStepConversationPane
          v-if="selectedStep !== null"
          class="w-1/2 min-w-[320px] max-w-[640px] shrink-0"
          :session-id="sessionId"
          :step="selectedStep"
          @close="closeConversation"
        />
      </div>

      <!-- 终局结果（纯文本插值禁 v-html；与步骤事件列表无关，保留 run 结果可读性） -->
      <div
        v-if="view.result !== undefined || view.resultSpill !== undefined"
        class="flex flex-col gap-1 border-t border-hairline px-2 py-2 text-[length:var(--text-xs)]"
        data-testid="wf-next-detail-outcome"
      >
        <div v-if="view.result !== undefined" class="flex flex-col gap-1">
          <span class="text-neutral-mid">{{ t('panel.workflowNext.resultLabel') }}</span>
          <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-sm bg-bg-input p-2 font-mono text-neutral-fg" data-testid="wf-next-detail-result">{{ formattedResult }}</pre>
        </div>
        <p v-if="view.resultSpill !== undefined" class="break-words font-mono text-neutral-mid" data-testid="wf-next-detail-spill">
          {{ t('panel.workflowNext.resultSpillNote', { ref: `${view.artifactsDir}/${view.resultSpill.ref}` }) }}
        </p>
      </div>
    </template>
    <EmptyState
      v-else-if="loadError !== null"
      :icon="AlertCircle"
      :title="t('panel.workflowNext.listError')"
      :description="loadError"
      variant="page"
      kind="error"
      test-id="wf-next-detail-load-error"
    >
      <Button variant="secondary" size="sm" data-testid="wf-next-detail-retry" @click="retryLoad">
        {{ t('panel.workflowNext.retry') }}
      </Button>
    </EmptyState>
    <EmptyState
      v-else
      :icon="Loader2"
      :title="t('common.loading')"
      variant="page"
      kind="loading"
      icon-class="animate-spin text-neutral-dim"
      test-id="wf-next-detail-loading"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, ArrowLeft, Loader2 } from '@lucide/vue'
import type { WorkflowStepView } from '@taiji/shared/workflow-next'
import { Button } from '@/components/ui/button'
import { EmptyState, StatusPill } from '@taiji/ui'
import WorkflowNextActionBar from './WorkflowNextActionBar.vue'
import WorkflowNextDag from './WorkflowNextDag.vue'
import WorkflowRunModelControl from './WorkflowRunModelControl.vue'
import WorkflowStepConversationPane from './WorkflowStepConversationPane.vue'
import { workflowNextStatusTone } from './workflow-next-status'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'
import { switchL2, WORKFLOW_LIST_TAB_KEY } from '@taiji/core/domain/overlay'

const props = defineProps<{
  /** 详情归属 session（byRun 索引读 + 操作条派发目标）。 */
  sessionId: string
  /** 详情 run id。 */
  runId: string
}>()

const { t } = useI18n()
const store = useWorkflowNextStore()

const view = computed(() => store.runViewOf(props.sessionId, props.runId).value)
const loadError = computed(() => store.loadErrorOf(props.sessionId).value)

function retryLoad(): void {
  void store.refresh(props.sessionId)
}

const JSON_INDENT_SPACES = 2

const ownerAliveClass = computed(() =>
  view.value?.ownerAlive === 'unknown' ? 'text-warn' : 'text-neutral-fg',
)

function elapsedText(elapsedMs: number): string {
  return formatCompactDuration(Math.floor(elapsedMs / MS_PER_SECOND), { hours: true })
}

/** run result 是脚本原始返回值（非 StepOutcomeEnvelope）：字符串直显、其余 pretty JSON 原样保留全部字段。 */
function formatResultValue(value: unknown): string {
  if (typeof value === 'string') return value
  const serialized = JSON.stringify(value, null, JSON_INDENT_SPACES)
  return serialized ?? String(value)
}

const formattedResult = computed(() => {
  const current = view.value
  return current && current.result !== undefined ? formatResultValue(current.result) : ''
})

/** 返回列表：切 workflow 段固定列表 tab（workspace 单一事实源；run tab 不关）。 */
function backToList(): void {
  switchL2(WORKFLOW_LIST_TAB_KEY)
}

// ── DAG 选中态（key = stepIndex:attempt；run 切换重置；视图里找不到自动为 null）──

function stepKey(step: WorkflowStepView): string {
  return `${step.stepIndex}:${step.attempt}`
}

const selectedKey = ref<string | null>(null)

watch(() => props.runId, () => {
  selectedKey.value = null
})

const selectedStep = computed<WorkflowStepView | null>(() => {
  const current = view.value
  const key = selectedKey.value
  if (current === null || key === null) return null
  return current.steps.find((step) => stepKey(step) === key) ?? null
})

/** 仅 agent 节点触发选中（effect 节点在 DAG 侧已不可发 select，此处再兜一层）。 */
function onSelectStep(step: WorkflowStepView): void {
  if (step.kind !== 'agent') return
  selectedKey.value = stepKey(step)
}

function closeConversation(): void {
  selectedKey.value = null
}
</script>
