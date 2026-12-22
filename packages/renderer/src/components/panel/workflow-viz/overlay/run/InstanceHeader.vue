<!--
  InstanceHeader —— 工作流实例页页头（overlay v2 重构 → overlay-drawer 方案 C 单行化）。

  结构（方案 C G10）：单行 44px（--panel-head-h，与面板 phead / overlay L1 栏同档，
  px-[var(--panel-pad)]）：运行 pill（StatusBadge 档）/ elapsed / errorCode ‖ run 级
  模型/思考控件（内联首行右簇，28px 触发器 / 无截断 / fit 降级——spec §4.1-9）‖
  五态图例 / 运行明细开关。旧「第二行 modelControls 挂载位」（py-1 + border-b，~40px）
  已删除——首屏高度减少 ≥ 32px（spec §4.4 阶段 1 验收锚）。

  纯展示分工：elapsed = deriveWorkflowRunElapsedMs 派生输入（interrupted 停走口径单源在
  workflowStore），nowMs 由容器注入（tick 仅实例页可见且 run running 时活跃，容器门控）；
  本组件零定时器、零 store 依赖。模型控件经组件 prop 注入（ganttComponent 同款先例：
  容器持有装配权，本组件不反向 import 未落盘模块；未注入或 runId 缺省时零 DOM）。
  状态圆点/pill 语义色映射单源 = lib/status-tone + StatusDot/StatusPill 桌面档
  （方案 C G8「同一域状态映射表只写一处」）。字号口径：chrome 元数据 12px（--text-xs），
  不出现 10-11px（design G2/F4）。
-->
<template>
  <div
    class="flex h-[var(--panel-head-h)] shrink-0 items-center justify-between gap-3 border-b border-hairline px-[var(--panel-pad)]"
    data-testid="instance-header"
  >
    <div class="flex min-w-0 items-center gap-2.5">
      <StatusPill
        v-if="run"
        variant="badge"
        :tone="pillTone"
        dot
        :label="pillLabel"
        test-id="instance-run-pill"
        :data-status="run.status"
      />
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
      <!-- run 级模型/思考控件（G10 内联首行右簇首位；shrink 允许 fit 降级实测回路生效） -->
      <div v-if="modelControls !== undefined && runId !== ''" class="flex min-w-0 shrink items-center">
        <component :is="modelControls" :run-id="runId" :session-id="sessionId" class="min-w-0" />
      </div>
      <!-- 五态图例（dot 与 DAG 实例行同色语言；收进页头一行替代旧 DAG 浮动图例盒，design F24；
           圆点 = StatusDot 桌面 tone 档，映射单源 lib/status-tone） -->
      <div class="flex items-center gap-3" data-testid="instance-legend" :aria-label="t('panel.workflowViz.legendAriaLabel')">
        <span
          v-for="item of LEGEND_ITEMS"
          :key="item.status"
          class="inline-flex items-center gap-1.5 whitespace-nowrap text-[length:var(--text-xs)] text-neutral-mid"
        >
          <StatusDot :tone="item.tone" size="sm" />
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
</template>

<script setup lang="ts">
import { computed, type Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { List, Workflow as WorkflowIcon } from '@lucide/vue'
import { StatusDot, StatusPill, type StatusPillTone } from '@taiji/ui'
import { WORKFLOW_RUN_OUTCOME_LABELS, type WorkflowRunRecord } from '@taiji/shared'
import { Button } from '@/components/ui/button'
import { runDotTone } from '@/lib/status-tone'
import { deriveWorkflowRunElapsedMs } from '@/stores/workflow'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'

/** 明细开关切换图标（非响应式常量——模板静态引用别名）。 */
const ListIcon = List

const props = defineProps<{
  /** 当前 run 记录（null = 记录未就绪——pill/elapsed/errorCode 槽省略）。 */
  run: WorkflowRunRecord | null
  /** 归属 session（内联模型控件 props 透传）。 */
  sessionId: string
  /** 归属 runId（内联模型控件 props 透传；'' = 未就绪，控件不渲染）。 */
  runId: string
  /** 当前时刻 ms（elapsed 派生输入；容器 tick 门控注入，本组件零时钟）。 */
  nowMs?: number
  /** 运行明细开关态（容器 per-run 明细状态，本组件只展示 + 上抛切换意图）。 */
  detailOn: boolean
  /**
   * run 级模型/思考控件（overlay/model/RunModelControls.vue——容器注入；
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

/** 五态图例（dot tone 与 DAG 实例行 dot 同源映射 lib/status-tone：运行 accent / 成功 / 失败 / 取消中性 50% / 待运行 40%）。 */
const LEGEND_ITEMS = computed(() => [
  { status: 'running', tone: runDotTone('running'), label: t('panel.workflowViz.runStatusRunning') },
  { status: 'done', tone: runDotTone('done', 'done'), label: t('panel.workflowViz.statusDone') },
  { status: 'failed', tone: runDotTone('done', 'failed'), label: t('panel.workflowViz.statusFailed') },
  { status: 'cancelled', tone: runDotTone('done', 'cancelled'), label: t('panel.workflowViz.statusCancelled') },
  { status: 'pending', tone: runDotTone('pending'), label: t('panel.sideDrawer.workflowPending') },
])

// ── 状态 pill（StatusBadge 档；文案沿用既有 key 与 shared 终态标签单源）──

const pillLabel = computed(() => {
  const run = props.run
  if (!run) return ''
  if (run.status === 'running') return t('panel.workflowViz.runStatusRunning')
  if (run.status === 'interrupted') return t('panel.tray.workflowInterrupted')
  return run.outcome ? WORKFLOW_RUN_OUTCOME_LABELS[run.outcome] : t('panel.workflowViz.runStatusDone')
})

/** pill 语义 tone（与圆点同源映射 lib/status-tone：running accent / interrupted 中性 / 终态成败 / 其余中性）。 */
const pillTone = computed<StatusPillTone>(() => {
  const run = props.run
  if (!run) return 'neutral'
  if (run.status === 'running') return 'accent'
  if (run.outcome === 'done') return 'success'
  if (run.outcome === 'failed') return 'danger'
  return 'neutral'
})
</script>
