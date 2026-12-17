<!--
  InstanceHeader —— 工作流实例页页头（overlay v2 重构，spec §4.4 / design F6）。

  结构：第一行 46px（运行 pill / elapsed / errorCode / 五态图例 / 运行明细开关）
  + 第二行 run 级模型/思考控件挂载位（并行任务 M 的 overlay/model/RunModelControls.vue，
  经组件 prop 注入——ganttComponent 同款先例：容器持有装配权，本组件不反向 import
  未落盘模块；未注入或 runId 缺省时零 DOM）。

  纯展示分工：elapsed = deriveWorkflowRunElapsedMs 派生输入（interrupted 停走口径单源在
  workflowStore），nowMs 由容器注入（tick 仅实例页可见且 run running 时活跃，容器门控）；
  本组件零定时器、零 store 依赖。字号口径：新增 chrome 元数据 12px（--text-xs），
  不出现 10-11px（design G2/F4）。
-->
<template>
  <div class="flex flex-col" data-testid="instance-header">
    <!-- 第一行：46px 页头（demo-v2 .run-head 档） -->
    <div class="flex h-[46px] shrink-0 items-center justify-between gap-3 border-b border-hairline px-4">
      <div class="flex min-w-0 items-center gap-2.5">
        <span
          v-if="run"
          class="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 font-mono text-[length:var(--text-xs)] font-semibold"
          :class="pillClass"
          data-testid="instance-run-pill"
          :data-status="run.status"
        >
          <span class="size-1.5 rounded-full" :class="pillDotClass" aria-hidden="true" />
          {{ pillLabel }}
        </span>
        <span
          v-if="elapsedMs !== null"
          class="shrink-0 font-mono text-[length:var(--text-xs)] text-neutral-mid"
          data-testid="instance-elapsed"
        >{{ formatDuration(elapsedMs) }}</span>
        <span
          v-if="run?.status === 'done' && run.errorCode"
          class="max-w-[260px] shrink-0 truncate rounded-[var(--radius-xs)] border border-danger-ring bg-danger-soft px-1.5 py-0.5 font-mono text-[length:var(--text-xs)] text-danger-text"
          data-testid="instance-error-code"
          :title="run.errorCode"
        >{{ run.errorCode }}</span>
      </div>
      <div class="flex shrink-0 items-center gap-3">
        <!-- 五态图例（dot 与 DAG 实例行同色语言；收进页头一行替代旧 DAG 浮动图例盒，design F24） -->
        <div class="flex items-center gap-3" data-testid="instance-legend" :aria-label="t('panel.workflowViz.legendAriaLabel')">
          <span
            v-for="item of LEGEND_ITEMS"
            :key="item.status"
            class="inline-flex items-center gap-1.5 whitespace-nowrap text-[length:var(--text-xs)] text-neutral-mid"
          >
            <span class="size-1.5 rounded-full" :class="item.dotClass" aria-hidden="true" />
            {{ item.label }}
          </span>
        </div>
        <!-- 运行明细开关（aria-pressed + 文案随态切换：关 = 打开明细的动作词，开 = 返回 DAG 的动作词） -->
        <Button
          variant="secondary"
          size="sm"
          class="h-7 gap-1.5 px-2.5 text-[length:var(--text-xs)]"
          :aria-pressed="detailOn ? 'true' : 'false'"
          data-testid="instance-detail-toggle"
          @click="emit('toggleDetail')"
        >
          <component :is="detailOn ? WorkflowIcon : ListIcon" class="size-3.5 shrink-0" aria-hidden="true" />
          {{ detailOn ? t('panel.workflowViz.instanceDetailOn') : t('panel.workflowViz.instanceDetailOff') }}
        </Button>
      </div>
    </div>
    <!-- 第二行：run 级模型/思考控件挂载位（RunModelControls 自带 runId/sessionId 消费，
         组件由容器注入；未注入（M 未整合 / runId 缺省）零 DOM） -->
    <div v-if="modelControls !== undefined && runId !== ''" class="flex shrink-0 items-center justify-end border-b border-hairline px-4 py-1">
      <component :is="modelControls" :run-id="runId" :session-id="sessionId" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, type Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { List, Workflow as WorkflowIcon } from '@lucide/vue'
import { WORKFLOW_RUN_OUTCOME_LABELS, type WorkflowRunRecord } from '@taiji/shared'
import { Button } from '@/components/ui/button'
import { deriveWorkflowRunElapsedMs } from '@/stores/workflow'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'

/** 明细开关切换图标（非响应式常量——模板静态引用别名）。 */
const ListIcon = List

const props = defineProps<{
  /** 当前 run 记录（null = 记录未就绪——pill/elapsed/errorCode 槽省略）。 */
  run: WorkflowRunRecord | null
  /** 归属 session（第二行模型控件 props 透传）。 */
  sessionId: string
  /** 归属 runId（第二行模型控件 props 透传；'' = 未就绪，第二行不渲染）。 */
  runId: string
  /** 当前时刻 ms（elapsed 派生输入；容器 tick 门控注入，本组件零时钟）。 */
  nowMs?: number
  /** 运行明细开关态（容器 per-run 明细状态，本组件只展示 + 上抛切换意图）。 */
  detailOn: boolean
  /**
   * run 级模型/思考控件（并行任务 M 的 overlay/model/RunModelControls.vue——容器注入；
   * 本组件只透传 props 契约 { runId, sessionId }，不感知其内部装配）。
   */
  modelControls?: Component
}>()

const emit = defineEmits<{
  /** 运行明细开关上抛（明细/构图切换裁决归容器）。 */
  toggleDetail: []
}>()

const { t } = useI18n()

/** ms → 耗时（无小时档口径；换算单点在 lib/duration-format，与旧壳 formatDuration 同源）。 */
function formatDuration(ms: number): string {
  return formatCompactDuration(Math.floor(ms / MS_PER_SECOND), { hours: false })
}

/** 已用时长 ms（停走口径单点 = deriveWorkflowRunElapsedMs；null = 槽省略）。 */
const elapsedMs = computed<number | null>(() => {
  const run = props.run
  if (run === null || props.nowMs === undefined) return null
  return deriveWorkflowRunElapsedMs(run, props.nowMs)
})

/** 五态图例（dot 类与 DAG 实例行 dot 同色语言：运行 accent / 成功 / 失败 / 取消中性 / 待运行灰）。 */
const LEGEND_ITEMS = computed(() => [
  { status: 'running', dotClass: 'bg-accent', label: t('panel.workflowViz.runStatusRunning') },
  { status: 'done', dotClass: 'bg-success', label: t('panel.workflowViz.statusDone') },
  { status: 'failed', dotClass: 'bg-danger', label: t('panel.workflowViz.statusFailed') },
  { status: 'cancelled', dotClass: 'bg-neutral-dim opacity-50', label: t('panel.workflowViz.statusCancelled') },
  { status: 'pending', dotClass: 'bg-neutral-dim opacity-40', label: t('panel.sideDrawer.workflowPending') },
])

// ── 状态 pill（与旧壳 header 同款分支——文案沿用既有 key 与 shared 终态标签单源）──

const pillLabel = computed(() => {
  const run = props.run
  if (!run) return ''
  if (run.status === 'running') return t('panel.workflowViz.runStatusRunning')
  if (run.status === 'interrupted') return t('panel.tray.workflowInterrupted')
  return run.outcome ? WORKFLOW_RUN_OUTCOME_LABELS[run.outcome] : t('panel.workflowViz.runStatusDone')
})

const pillDotClass = computed(() => {
  const run = props.run
  if (!run) return ''
  if (run.status === 'running') return 'bg-accent'
  if (run.status === 'interrupted') return 'bg-neutral-dim opacity-50'
  if (run.outcome === 'done') return 'bg-success'
  if (run.outcome === 'failed') return 'bg-danger'
  return 'bg-neutral-dim opacity-50'
})

/**
 * pill 着色整组条件切换（基类 + 状态覆盖会被发射序反杀——旧壳同款口径，不做合并）。
 */
const pillClass = computed(() => {
  const run = props.run
  if (!run) return ''
  if (run.status === 'running') return 'border-accent bg-accent-soft text-accent'
  if (run.status === 'interrupted') return 'border-hairline text-neutral-mid'
  if (run.outcome === 'done') return 'border-success bg-success-soft text-success'
  if (run.outcome === 'failed') return 'border-danger bg-danger-soft text-danger'
  return 'border-hairline text-neutral-mid'
})
</script>
