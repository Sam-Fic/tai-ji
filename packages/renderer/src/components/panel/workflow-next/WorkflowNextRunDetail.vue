<!--
  WorkflowNextRunDetail —— workflow-next 单 run 详情（B5 G5-4）。

  数据 = store.runViewOf(sessionId, runId)（byRun 写时索引读；视图字段零推导零重算）。
  展示面：头部（返回 / workflowName / 状态 pill / 已用时长）→ 事实行（ownerAlive
  三态含 unknown 显式标注、interruptedReason、modelOverride）→ 操作条（ops 驱动，
  WorkflowNextActionBar）→ 步骤列表（kind / name / status / attempt / model）→
  终局信息（error / 结果溢出指针）。

  返回动作 = 切 workspace workflow 段固定列表 tab（switchL2；run tab 保留在 L2，
  可再点回）——run 开合锚单一事实源 = core overlay workspace。

  view 未拉到（byRun 缺失——刷新在途 / run 不在册）显示加载态，不猜测状态。
-->
<template>
  <div class="flex min-h-0 flex-1 flex-col" data-testid="wf-next-detail">
    <template v-if="view !== null">
      <!-- 头部：返回 + 名称 + 状态 + 时长 -->
      <div class="flex items-center gap-2 border-b border-hairline px-2 py-2">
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
        />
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
        <span v-if="view.interruptedReason !== undefined" class="flex items-center gap-2" data-testid="wf-next-interrupted-reason">
          <span>{{ t('panel.workflowNext.interruptedReasonLabel') }}</span>
          <span>{{ t(`panel.workflowNext.reason.${view.interruptedReason}`) }}</span>
        </span>
        <span v-if="view.modelOverride !== undefined" class="flex items-center gap-2 font-mono" data-testid="wf-next-model-override">
          <span class="font-sans">{{ t('panel.workflowNext.modelOverrideLabel') }}</span>
          <span>{{ modelText(view.modelOverride) }}</span>
        </span>
      </div>

      <!-- 操作条（按钮集 = view.ops.*.allowed） -->
      <div class="px-2 pb-2">
        <WorkflowNextActionBar :session-id="sessionId" :run="view" />
      </div>

      <!-- 步骤列表 -->
      <div class="flex min-h-0 flex-1 flex-col border-t border-hairline" data-testid="wf-next-detail-steps">
        <div
          v-for="step in view.steps"
          :key="`${step.stepIndex}-${step.attempt}`"
          class="flex items-center gap-2 border-b border-hairline px-2 py-2 text-[length:var(--text-xs)]"
          :data-testid="`wf-next-step-${step.stepIndex}`"
        >
          <StatusDot :tone="workflowNextStatusTone(stepStatusTone(step.status))" size="sm" />
          <span class="font-mono text-neutral-dim">{{ step.stepIndex }}</span>
          <span class="min-w-0 flex-1 truncate text-neutral-fg">
            {{ step.name }}
            <span class="ml-1 text-[length:var(--text-xs)] text-neutral-dim">{{ step.kind }} · a{{ step.attempt }}</span>
          </span>
          <span class="flex-none font-mono text-neutral-mid">{{ modelText(step.model) }}</span>
        </div>
        <EmptyState
          v-if="view.steps.length === 0"
          :icon="ListChecks"
          :title="t('panel.workflowNext.emptySteps')"
          variant="page"
          test-id="wf-next-detail-steps-empty"
        />
      </div>

      <!-- 终局信息：error / 结果溢出指针 -->
      <div v-if="view.error !== undefined || view.resultSpill !== undefined" class="flex flex-col gap-1 border-t border-hairline px-2 py-2 text-[length:var(--text-xs)]">
        <p v-if="view.error !== undefined" class="break-words text-danger" data-testid="wf-next-detail-error">
          {{ view.error }}
        </p>
        <p v-if="view.resultSpill !== undefined" class="break-words font-mono text-neutral-mid" data-testid="wf-next-detail-spill">
          {{ t('panel.workflowNext.resultSpillNote', { ref: view.resultSpill.ref }) }}
        </p>
      </div>
    </template>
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
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowLeft, ListChecks, Loader2 } from '@lucide/vue'
import type { ModelSelection, RunStatus, StepStatus } from '@taiji/shared/workflow-next'
import { Button } from '@/components/ui/button'
import { EmptyState, StatusDot, StatusPill } from '@taiji/ui'
import WorkflowNextActionBar from './WorkflowNextActionBar.vue'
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

const ownerAliveClass = computed(() =>
  view.value?.ownerAlive === 'unknown' ? 'text-warn' : 'text-neutral-fg',
)

/**
 * step 状态 → 圆点 tone 的状态词对齐：step 词表比 run 词表多 'done'（settled 成功），
 * 映射到语义相同的 'completed'；其余四词两表同值直通。
 */
function stepStatusTone(status: StepStatus): RunStatus {
  return status === 'done' ? 'completed' : status
}

function elapsedText(elapsedMs: number): string {
  return formatCompactDuration(Math.floor(elapsedMs / MS_PER_SECOND), { hours: true })
}

/** 返回列表：切 workflow 段固定列表 tab（workspace 单一事实源；run tab 不关）。 */
function backToList(): void {
  switchL2(WORKFLOW_LIST_TAB_KEY)
}

/** 模型选择 → 单行文本（展示层拼接，非数据派生）。 */
function modelText(model: ModelSelection): string {
  return model.thinkingLevel !== undefined
    ? `${model.provider}/${model.modelId} (${model.thinkingLevel})`
    : `${model.provider}/${model.modelId}`
}
</script>
