<!--
  WorkflowNextActionBar —— workflow-next run 操作条（stop / discard / resume）。

  按钮集 = run.ops.*.allowed（runtime 投影算好的视图字段，按 ops 渲染按钮，本组件零状态
  自推导）：terminal run 全 disallowed → 不渲染任何操作钮；interrupted → resume / discard；
  running → stop / discard（均以 allowed 为准）。setModel 入口已迁至 run 头部
  WorkflowRunModelControl（打开全局单例 WorkflowSetModelPopover 浮卡），操作条只承载
  直派动作，不再内联模型选择器。

  ownerAlive 'unknown' 显式标注（fail-closed 三态的可见化）：变更操作会被 owner_unknown
  拒绝，标注让「为什么没有可用操作 / 操作为何被拒」可读。

  派发通道：统一走 store.runAction（内部经 sendWorkflowNextAction 发 session.workflowAction
  RPC，并在 finally 后台触发 refresh 重取真值、不阻塞动作回执 settle）。失败 inline 留痕
  （testid wf-next-op-error），不乐观翻状态：按钮集永远由 view.ops 决定。本地 pendingOp
  单飞锁防并发重复派发。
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
        v-for="op in visibleOps"
        :key="op"
        variant="secondary"
        size="sm"
        :disabled="pendingOp !== null"
        :data-testid="`wf-next-op-${op}`"
        @click="dispatch(op)"
      >
        {{ t(`panel.workflowNext.op.${op}`) }}
      </Button>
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
  type WorkflowRunAction,
  type WorkflowRunView,
} from '@taiji/shared/workflow-next'
import { Button } from '@/components/ui/button'
import { useWorkflowNextStore } from '@/stores/workflow-next'

const props = defineProps<{
  /** 操作归属 session（run 所在会话；派发与重取目标）。 */
  sessionId: string
  /** runtime 投影下发的 run 视图（ops 只读消费，零推导）。 */
  run: WorkflowRunView
}>()

const { t } = useI18n()
const store = useWorkflowNextStore()

/** allowed 的直派操作子集（保持冻结词表顺序，UI 顺序稳定；setModel 不在操作条渲染）。 */
const visibleOps = computed<WorkflowRunAction[]>(() =>
  WORKFLOW_RUN_ACTIONS.filter((op) => op !== 'setModel' && props.run.ops[op].allowed),
)

const ownerUnknown = computed(() => props.run.ownerAlive === 'unknown')

// ── 派发（inline 错误呈现；单飞锁防并发重复派发）────────────────────────────

const pendingOp = ref<WorkflowRunAction | null>(null)
const actionError = ref<string | null>(null)
let dispatchSeq = 0

async function dispatch(op: WorkflowRunAction): Promise<void> {
  if (pendingOp.value !== null) return
  const seq = ++dispatchSeq
  const targetRunId = props.run.runId
  pendingOp.value = op
  actionError.value = null
  try {
    await store.runAction(props.sessionId, op, targetRunId)
  } catch (e) {
    if (seq === dispatchSeq) actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === dispatchSeq) pendingOp.value = null
  }
}

// 切 run（未走 :key 重建的同实例 setProps 路径）不残留上一 run 的错误与在途锁
watch(() => props.run.runId, () => {
  dispatchSeq += 1
  pendingOp.value = null
  actionError.value = null
})
</script>
