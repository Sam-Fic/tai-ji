<!--
  WorkflowNextActionBar —— workflow-next run 操作条（B5 G5-4）。

  按钮集 = run.ops.*.allowed（runtime 投影算好的视图字段，§11 renderer 行「按 ops
  渲染按钮」，本组件零状态自推导）：terminal run 四操作全 disallowed → 不渲染任何
  操作钮；interrupted → resume / discard / setModel；running → stop / discard /
  setModel（均以 allowed 为准，词表见 shared WorkflowRunAction）。

  ownerAlive 'unknown' 显式标注（fail-closed 三态的可见化）：变更操作会被
  owner_unknown 拒绝，标注让「为什么没有可用操作 / 操作为何被拒」可读。

  派发通道：stop / discard / resume / setModel 四操作统一走 store.runAction（其内部经
  sendWorkflowNextAction 发 session.workflowAction RPC，并在 finally 后台触发 refresh
  重取真值、不阻塞动作回执 settle）。失败 inline 留痕（testid wf-next-op-error），
  不乐观翻状态：按钮集永远由 view.ops 决定。

  setModel 用 @taiji/ui Select 选择器：点开时惰性拉 config.listProviders 构建选项
  （provider.enabled !== false 且 model.enabled !== false，并按 scopedModels 白名单过滤）；
  选定即派发（model 只含 provider/modelId，thinkingLevel 缺省——派发侧四象限规则
  「仅模型 → 最高档」承接，UI 不代选档位）。
-->
<template>
  <div class="flex flex-col gap-2" data-testid="wf-next-action-bar">
    <!-- ownerAlive unknown 显式标注（fail-closed：操作将被 owner_unknown 拒绝） -->
    <div
      v-if="ownerUnknown"
      class="flex items-center gap-2 text-[length:var(--text-xs)] text-warn"
      data-testid="wf-next-owner-unknown"
    >
      <TriangleAlert class="size-3 shrink-0" stroke-width="1.8" aria-hidden="true" />
      <span>{{ t('panel.workflowNext.ownerAliveUnknownHint') }}</span>
    </div>
    <div v-if="visibleOps.length > 0" class="flex flex-wrap items-center gap-2">
      <Button
        v-for="op in directOps"
        :key="op"
        variant="secondary"
        size="sm"
        :disabled="pendingOp !== null"
        :data-testid="`wf-next-op-${op}`"
        @click="dispatch(op, undefined)"
      >
        {{ t(`panel.workflowNext.op.${op}`) }}
      </Button>
      <!-- setModel：触发钮 + 内联 @taiji/ui Select 选择器 -->
      <Button
        v-if="hasSetModel"
        variant="secondary"
        size="sm"
        :disabled="pendingOp !== null"
        data-testid="wf-next-op-setModel"
        @click="toggleModelSelect"
      >
        {{ t('panel.workflowNext.op.setModel') }}
      </Button>
      <Select
        v-if="modelSelectOpen"
        v-model="selectedModelIndex"
        :disabled="pendingOp !== null"
      >
        <SelectTrigger
          class="h-[28px] w-[220px] text-[length:var(--text-xs)]"
          :aria-label="t('panel.workflowNext.op.setModel')"
          data-testid="wf-next-setmodel-trigger"
        >
          <SelectValue
            :placeholder="modelOptions.length > 0
              ? t('panel.workflowNext.setModelPlaceholder')
              : t('panel.workflowNext.setModelUnavailable')"
          />
        </SelectTrigger>
        <SelectContent>
          <SelectItem
            v-for="(option, index) in modelOptions"
            :key="option.key"
            :value="String(index)"
            :data-testid="`wf-next-setmodel-option-${index}`"
          >
            {{ option.label }}
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
    <p
      v-if="actionError !== null"
      class="text-[length:var(--text-xs)] text-danger"
      data-testid="wf-next-op-error"
    >
      {{ t('panel.workflowNext.opFailed', { error: actionError }) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { TriangleAlert } from '@lucide/vue'
import {
  WORKFLOW_RUN_ACTIONS,
  type ModelSelection,
  type WorkflowRunAction,
  type WorkflowRunView,
} from '@taiji/shared/workflow-next'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { config } from '@/api'
import { selectModelCandidates } from '@taiji/shared'
import { useWorkflowNextStore } from '@/stores/workflow-next'

const props = defineProps<{
  /** 操作归属 session（run 所在会话；派发与重取目标）。 */
  sessionId: string
  /** runtime 投影下发的 run 视图（ops 只读消费，零推导）。 */
  run: WorkflowRunView
}>()

const { t } = useI18n()
const store = useWorkflowNextStore()

/** allowed 的操作子集（保持冻结词表顺序，UI 顺序稳定）。 */
const visibleOps = computed<WorkflowRunAction[]>(() =>
  WORKFLOW_RUN_ACTIONS.filter((op) => props.run.ops[op].allowed),
)

/** 直派操作（stop / resume / discard——无选择器的一钮操作）。 */
const directOps = computed<WorkflowRunAction[]>(() => visibleOps.value.filter((op) => op !== 'setModel'))

const hasSetModel = computed(() => props.run.ops.setModel.allowed)

const ownerUnknown = computed(() => props.run.ownerAlive === 'unknown')

// ── 派发（inline 错误呈现；单飞锁防并发重复派发）────────────────────────────

const pendingOp = ref<WorkflowRunAction | null>(null)
const actionError = ref<string | null>(null)
let dispatchSeq = 0

async function dispatch(op: WorkflowRunAction, model?: ModelSelection): Promise<void> {
  if (pendingOp.value !== null) return
  const seq = ++dispatchSeq
  const targetRunId = props.run.runId
  pendingOp.value = op
  actionError.value = null
  try {
    await store.runAction(props.sessionId, op, targetRunId, model)
    if (op === 'setModel' && seq === dispatchSeq) modelSelectOpen.value = false
  } catch (e) {
    if (seq === dispatchSeq) actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === dispatchSeq) pendingOp.value = null
  }
}

// ── setModel 选择器（惰性拉模型目录）────────────────────────────────────────

const modelSelectOpen = ref(false)
const selectedModelIndex = ref('')
/** 已加载的模型选项（provider × model 扁平表；value = 下标字符串，选中映射回 ModelSelection）。 */
const modelOptions = ref<Array<{ key: string; label: string; model: ModelSelection }>>([])
/** 选项已加载锚（重开不重复拉；失败经 actionError 呈现，下次开重试）。 */
let optionsLoaded = false

async function toggleModelSelect(): Promise<void> {
  if (pendingOp.value !== null) return
  modelSelectOpen.value = !modelSelectOpen.value
  if (!modelSelectOpen.value || optionsLoaded) return
  try {
    const { providers, scopedModels } = await config.listProviders()
    // 候选过滤/排序单源 = shared selectModelCandidates（与 runtime model 聚合同调一份）
    modelOptions.value = selectModelCandidates(providers, scopedModels).map(({ key, provider, model }) => ({
      key,
      label: `${provider.name} / ${model.name ?? model.id}`,
      model: { provider: provider.id, modelId: model.id },
    }))
    optionsLoaded = true
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  }
}

// 切 run（未走 :key 重建的同实例 setProps 路径）不残留上一 run 的错误、在途锁与选择器态
watch(() => props.run.runId, () => {
  dispatchSeq += 1
  pendingOp.value = null
  actionError.value = null
  modelSelectOpen.value = false
  selectedModelIndex.value = ''
  modelOptions.value = []
  optionsLoaded = false
})

/** Select 选中（v-model 到达）→ 下标映射回 ModelSelection 派发 setModel；选中后复位空值使重选同一项可再触发。 */
watch(selectedModelIndex, (value) => {
  if (value === '') return
  selectedModelIndex.value = ''
  const option = modelOptions.value[Number(value)]
  if (option) void dispatch('setModel', option.model)
})
</script>
