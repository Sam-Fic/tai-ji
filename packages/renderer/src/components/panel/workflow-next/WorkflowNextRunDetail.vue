<!--
  WorkflowNextRunDetail —— workflow-next 单 run 详情（蓝图 DAG + 半屏对话流）。

  数据 = store.runViewOf(sessionId, runId)（byRun 写时索引读；视图字段零推导零重算）。
  展示面：头部（返回 / workflowName / 状态 pill / run 级模型控件 WorkflowRunModelControl /
  已用时长）→ 事实行（ownerAlive 三态含 unknown 显式标注、interruptedReason）→ 操作条
  （stop / discard / resume，WorkflowNextActionBar；setModel 入口在头部模型控件）→ 步骤区
  （DAG / 列表切换；有静态蓝图默认 DAG，无蓝图（scriptSource 缺席/解析失败/零调用点）
  段控整体隐藏恒列表；列表分支 agent 行可点开半屏对话流，effect 行只读）+ agent 步骤半屏对话流（WorkflowStepConversationPane）→ 终局
  信息（error / 结果 / 结果溢出指针）。

  DAG = 静态蓝图画布（view.dag，dag/ 布局：左→右 phase 列、静态调用点卡 + 实例小卡、
  fork/join 总线、fit-width 缩放）；点 agent 实例小卡/调用点卡 = 闭包高亮 + 打开半屏
  对话流；effect/纯脚本节点只高亮不打开对话。选中 key = `${stepIndex}:${attempt}`
  （resume 重派 attempt 变化即 key 变化），view.steps 变化后失配自动回落 null；切 run
  重置选中与视图模式。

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

      <!-- 步骤区 + 半屏对话流：视图切换（DAG / 列表）+ agent 步骤半屏对话。
           无静态蓝图的 run（无 scriptSource / 解析失败 / 零调用点）段控整体隐藏——
           不给伪可点的 DAG 项，视图态与正文恒一致。 -->
      <div class="flex min-h-0 flex-1 border-t border-hairline">
        <div class="flex min-w-0 flex-1 flex-col" data-testid="wf-next-detail-steps">
          <div v-if="hasDagTopology" class="flex flex-none items-center gap-2 border-b border-hairline px-2 py-1.5">
            <SegmentedControl
              :model-value="viewMode"
              :options="viewModeOptions"
              :label="t('panel.workflowNext.viewModeAria')"
              size="compact"
              test-id="wf-next-detail-view-mode"
              :option-attrs="viewModeOptionAttrs"
              @update:model-value="onViewModeUpdate"
            />
          </div>
          <!-- DAG 分支：蓝图拓扑画布（选中实例闭包高亮） -->
          <div v-if="viewMode === 'dag' && staticDag !== null" class="flex min-h-0 flex-1" data-testid="wf-next-detail-dag">
            <WorkflowNextDag
              :key="view.runId"
              class="min-h-0 flex-1"
              :dag="staticDag"
              :steps="view.steps"
              :run-status="view.status"
              :selected-key="selectedKey"
              :instance-attribution="view.instanceAttribution"
              @select="onSelectStep"
            />
          </div>
          <div v-else class="flex min-h-0 flex-1 flex-col overflow-auto">
            <div
              v-for="step in view.steps"
              :key="`${step.stepIndex}-${step.attempt}`"
              class="flex flex-col gap-1 border-b border-hairline px-2 py-2 text-[length:var(--text-xs)]"
              :data-testid="`wf-next-step-${step.stepIndex}`"
              v-bind="step.kind === 'agent' ? listRowInteractiveAttrs : {}"
              :class="step.kind === 'agent' ? 'cursor-pointer' : undefined"
              @click="step.kind === 'agent' ? onSelectStep(step) : undefined"
              @keydown.enter.prevent="step.kind === 'agent' ? onSelectStep(step) : undefined"
              @keydown.space.prevent="step.kind === 'agent' ? onSelectStep(step) : undefined"
            >
              <div class="flex items-center gap-2">
                <StatusDot :tone="workflowNextStatusTone(stepStatusTone(step.status))" size="sm" />
                <span class="font-mono text-neutral-dim">{{ step.stepIndex }}</span>
                <span class="min-w-0 flex-1 truncate text-neutral-fg">
                  {{ step.name }}
                  <span class="ml-1 text-[length:var(--text-xs)] text-neutral-dim">{{ t(`panel.workflowNext.kind.${step.kind}`) }} · a{{ step.attempt }}</span>
                </span>
                <span class="flex-none text-neutral-mid" :data-testid="`wf-next-step-status-${step.stepIndex}`">
                  {{ t(`panel.workflowNext.stepStatus.${step.status}`) }}
                </span>
                <!-- 模型名仅 agent 行显示；effect 行展示 phase（或 kind 兜底），不挂误导模型信息 -->
                <span
                  v-if="step.kind === 'agent'"
                  class="max-w-[180px] flex-none truncate font-mono text-neutral-mid"
                  :title="modelText(step.model)"
                >{{ modelText(step.model) }}</span>
                <span
                  v-else
                  class="max-w-[180px] flex-none truncate text-neutral-mid"
                  :title="step.phase"
                >{{ step.phase ?? t('panel.workflowNext.kind.effect') }}</span>
              </div>
              <p
                v-if="stepErrorText(step) !== null"
                class="break-words text-danger"
                :data-testid="`wf-next-step-error-${step.stepIndex}`"
              >
                {{ stepErrorText(step) }}
              </p>
              <p
                v-if="stepSpillText(step) !== null"
                class="break-words font-mono text-neutral-mid"
                :data-testid="`wf-next-step-spill-${step.stepIndex}`"
              >
                {{ stepSpillText(step) }}
              </p>
            </div>
            <EmptyState
              v-if="view.steps.length === 0"
              :icon="ListChecks"
              :title="t('panel.workflowNext.emptySteps')"
              variant="page"
              test-id="wf-next-detail-steps-empty"
            />
          </div>
        </div>
        <!-- 半屏对话流：agent 步骤选中时出现（effect/纯脚本节点不打开对话） -->
        <WorkflowStepConversationPane
          v-if="conversationStep !== null"
          class="w-1/2 min-w-[320px] max-w-[640px] shrink-0"
          :session-id="sessionId"
          :step="conversationStep"
          @close="closeConversation"
        />
      </div>

      <!-- 终局信息：error / 结果（纯文本插值禁 v-html）/ 结果溢出指针。
           限高滚动：结果 JSON 常驻会挤压上方 flex-1 的 DAG/列表区（真机实测画布被压到
           ~150px 高 → 初始 fit 缩到 40% 不可读）；块内滚动看全文，画布拿回高度。 -->
      <div v-if="view.error !== undefined || view.result !== undefined || view.resultSpill !== undefined" class="flex max-h-56 flex-none flex-col gap-1 overflow-auto border-t border-hairline px-2 py-2 text-[length:var(--text-xs)]" data-testid="wf-next-detail-outcome">
        <p v-if="view.error !== undefined" class="break-words text-danger" data-testid="wf-next-detail-error">
          {{ view.error }}
        </p>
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
import { AlertCircle, ArrowLeft, ListChecks, Loader2 } from '@lucide/vue'
import type { ModelSelection, RunStatus, StepStatus, WorkflowStepView } from '@taiji/shared/workflow-next'
import { Button } from '@/components/ui/button'
import { EmptyState, SegmentedControl, StatusDot, StatusPill, type SegmentedOption } from '@taiji/ui'
import WorkflowNextActionBar from './WorkflowNextActionBar.vue'
import WorkflowNextDag from './WorkflowNextDag.vue'
import WorkflowRunModelControl from './WorkflowRunModelControl.vue'
import WorkflowStepConversationPane from './WorkflowStepConversationPane.vue'
import { stepNodeKey } from './dag/instance-model'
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

// ── 步骤视图模式（默认：有静态蓝图时 DAG，否则扁平列表；手动切换后尊重用户选择）──

const staticDag = computed(() => view.value?.dag ?? null)
const hasDagTopology = computed(() => staticDag.value !== null && staticDag.value.nodes.length > 0)
const viewMode = ref<'dag' | 'list'>(hasDagTopology.value ? 'dag' : 'list')
const userTouchedMode = ref(false)
const selectedKey = ref<string | null>(null)

const viewModeOptions = computed<SegmentedOption[]>(() => [
  { value: 'dag', label: t('panel.workflowNext.viewDag') },
  { value: 'list', label: t('panel.workflowNext.viewList') },
])

function viewModeOptionAttrs(option: SegmentedOption): Record<string, string> {
  return { 'data-testid': `wf-next-detail-view-${option.value}` }
}

function defaultViewMode(): 'dag' | 'list' {
  return hasDagTopology.value ? 'dag' : 'list'
}

/** 列表分支 agent 行的交互属性（role/tabindex——点行/键盘激活与 DAG 同一选中逻辑；effect 行只读不绑）。 */
const listRowInteractiveAttrs = { role: 'button', tabindex: 0 } as const

function onViewModeUpdate(value: string): void {
  if (value !== 'dag' && value !== 'list') return
  // 无静态蓝图的 run 段控已隐藏（不可达分支，防御式保留：拒绝切 dag 防选中态与正文失配）。
  if (value === 'dag' && !hasDagTopology.value) return
  userTouchedMode.value = true
  viewMode.value = value
}

/** DAG 点击上抛：选中实例（再点同一实例取消）；空白/零实例上抛 null 清空选中。
 *  effect 实例同样可选中（闭包高亮），是否开对话流由 conversationStep 门控。 */
function onSelectStep(step: WorkflowStepView | null): void {
  if (step === null) {
    selectedKey.value = null
    return
  }
  const key = stepNodeKey(step)
  selectedKey.value = selectedKey.value === key ? null : key
}

watch(
  [() => props.runId, () => view.value?.runId],
  () => {
    userTouchedMode.value = false
    selectedKey.value = null
    viewMode.value = defaultViewMode()
  },
)

watch(
  () => view.value?.steps,
  () => {
    if (!userTouchedMode.value) viewMode.value = defaultViewMode()
  },
)

// ── DAG 选中态 → 半屏对话流（key = stepIndex:attempt；视图里找不到自动为 null）──

/** 选中 key 反查视图步骤：view.steps 刷新后（resume 重派 attempt 变化）失配自动回落 null。 */
const selectedStep = computed<WorkflowStepView | null>(() => {
  const current = view.value
  const key = selectedKey.value
  if (current === null || key === null) return null
  return current.steps.find((step) => stepNodeKey(step) === key) ?? null
})

/** 半屏对话流仅 agent 步骤可开：effect/纯脚本节点无会话流，选中只做闭包高亮。 */
const conversationStep = computed<WorkflowStepView | null>(() => {
  const step = selectedStep.value
  return step !== null && step.kind === 'agent' ? step : null
})

function closeConversation(): void {
  selectedKey.value = null
}

/**
 * step 状态 → 圆点 tone 的状态词对齐：step 词表比 run 词表多 'done'（settled 成功），
 * 映射到语义相同的 'completed'；其余四词两表同值直通。
 */
function stepStatusTone(status: StepStatus): RunStatus {
  return status === 'done' ? 'completed' : status
}

/** 失败步骤错误信息：StepOutcomeEnvelope 失败分支的 error.code + error.message（视图无 step.error 字段）。 */
function stepErrorText(step: WorkflowStepView): string | null {
  if (step.result && !step.result.ok) return `${step.result.error.code}: ${step.result.error.message}`
  return null
}

function formatResultValue(value: unknown): string {
  if (typeof value === 'string') return value
  const serialized = JSON.stringify(value, null, JSON_INDENT_SPACES)
  return serialized ?? String(value)
}

/** step 失败且结果外置 spill（无内联 step.result）→ 展示 spill 文件绝对路径提示行。 */
function stepSpillText(step: WorkflowStepView): string | null {
  const current = view.value
  if (!current || step.status !== 'failed' || step.result || !step.spill) return null
  return t('panel.workflowNext.resultSpillNote', { ref: `${current.artifactsDir}/${step.spill.ref}` })
}

/** run result 是脚本原始返回值（非 StepOutcomeEnvelope）：字符串直显、其余 pretty JSON 原样保留全部字段。 */
const formattedResult = computed(() => {
  const current = view.value
  return current && current.result !== undefined ? formatResultValue(current.result) : ''
})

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
