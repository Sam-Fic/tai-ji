<!--
  WorkflowListPage —— 工作流列表页（overlay 重构 L2 固定列表 tab 的内容，design G3/F5）。

  数据（design G3 契约）：workflowStore.recordsOf(sessionId)（getWorkflows 拉取 +
  workflowUpdate 信号驱动重拉）；实例数口径 = agentCalls.length（不拉 DAG 骨架）。
  行字段：状态点 / scriptName / slug / N 实例 / 开始时间 / 状态 pill / 耗时；
  startedAt 倒序；running 行耗时 1s tick（仅本页挂载且有 running 行时活跃——无周期
  轮询，除该展示 tick）。点击行调 openWorkflowVizOverlay（已开 tab 激活 / 未开新建）。

  四态（design G3）：loading（首拉在途）/ error（loadError 分区 + 重试）/ empty
  （已加载且分区空）/ oversize（列表不可用降级提示）。挂载与会话变化时补拉一次
  （幂等，分区为空的窗口兜底——信号驱动的常规重拉不在本页）。
-->
<template>
  <!-- 方案 C G7/G8/G12：ListPageScaffold 标题壳（px --panel-pad / pt-20 / pb-28，4px 栅格）
       + 四态 StateBlock page 档 + ListRow 56px 显式行高（旧 ov-list-page/ov-row 死类名、
       min-h-14 隐性缩放、mt-[18px]/gap-[14px] 魔数、裸文字空态全部退役） -->
  <ListPageScaffold :title="t('panel.workflowViz.workflowListTitle')" :desc="t('panel.workflowViz.workflowListDesc')" test-id="workflow-list" title-test-id="workflow-list-title">
    <!-- 四态（互斥分形：loading / error / oversize / empty / 行列表；StateBlock page 档） -->
    <EmptyState
      v-if="loading && rows.length === 0"
      :icon="Loader2"
      :title="t('common.loading')"
      variant="page"
      kind="loading"
      icon-class="animate-spin text-neutral-dim"
      test-id="workflow-list-loading"
    />
    <EmptyState
      v-else-if="loadError !== null && rows.length === 0"
      :icon="AlertCircle"
      :title="t('panel.workflowViz.workflowListLoadFailed')"
      :description="loadError"
      variant="page"
      kind="error"
      test-id="workflow-list-error"
    >
      <Button variant="secondary" size="sm" data-testid="workflow-list-retry" @click="reload">
        {{ t('panel.workflowViz.retry') }}
      </Button>
    </EmptyState>
    <EmptyState
      v-else-if="oversize"
      :icon="TriangleAlert"
      :title="t('panel.workflowViz.workflowListOversize')"
      :description="t('panel.workflowViz.workflowListOversizeHint')"
      variant="page"
      test-id="workflow-list-oversize"
    />
    <EmptyState
      v-else-if="rows.length === 0"
      :icon="Workflow"
      :title="t('panel.workflowViz.workflowListEmpty')"
      variant="page"
      test-id="workflow-list-empty"
    />
    <div v-else class="mt-[20px] flex flex-col border-t border-hairline" data-testid="workflow-list-rows">
      <ListRow
        v-for="row in rowViews"
        :key="row.runId"
        :data-status="row.status"
        :data-testid="`workflow-list-row-${row.runId}`"
        :on-click="() => open(row.runId)"
      >
        <span class="flex min-w-0 flex-1 flex-col gap-1">
          <span class="flex min-w-0 items-center gap-2 text-[length:var(--text-sm)] font-semibold text-neutral-fg">
            <StatusDot :tone="row.dotTone" size="sm" />
            <span class="min-w-0 truncate">{{ row.scriptName }}</span>
            <span v-if="row.slug" class="font-mono text-[length:var(--text-xs)] font-normal text-neutral-mid">{{ row.slug }}</span>
          </span>
          <span class="block truncate text-[length:var(--text-xs)] text-neutral-mid">
            {{ t('panel.workflowViz.instanceCount', { n: row.instanceCount }) }} · {{ t('panel.workflowViz.startedAtLabel') }} {{ row.startedAtText }}
          </span>
        </span>
        <span class="flex flex-none items-center gap-[10px] font-mono text-[length:var(--text-xs)] text-neutral-mid">
          <StatusPill
            variant="badge"
            :tone="row.pillTone"
            dot
            :label="row.pillLabel"
            test-id="workflow-list-row-status"
          />
          <span data-testid="workflow-list-row-elapsed">{{ row.elapsedText }}</span>
        </span>
      </ListRow>
    </div>
  </ListPageScaffold>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Loader2, TriangleAlert, Workflow } from '@lucide/vue'
import { WORKFLOW_RUN_OUTCOME_LABELS, type WorkflowRunRecord } from '@taiji/shared'
import { EmptyState, StatusDot, StatusPill, type StatusPillTone } from '@taiji/ui'
import ListPageScaffold from '@/components/panel/shared/ListPageScaffold.vue'
import ListRow from '@/components/panel/shared/ListRow.vue'
import { runDotTone } from '@/lib/status-tone'
import { openWorkflowVizOverlay } from '../workflow-viz-overlay'
import { useWorkflowStore, deriveWorkflowRunElapsedMs } from '@/stores/workflow'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format' 

/** running 行耗时展示 tick 周期（design G3：1s tick，仅挂载且有 running 行时活跃）。 */
const RUNNING_TICK_INTERVAL_MS = 1000

const props = defineProps<{
  /** 工作区归属会话（recordsOf 分区键；壳透传 workspace.sessionId）。 */
  sessionId: string
}>()

const { t } = useI18n()
const store = useWorkflowStore()

// 记录与加载态三件套（store 分区读——列表直读 store，不拉 DAG 骨架；loadState 三法
// 返回原始值，响应式靠分区 Map ref 深层跟踪，computed 内调用即建立依赖）
const records = computed(() => store.recordsOf(props.sessionId).value)
const loading = computed(() => store.isLoadingOf(props.sessionId))
const loadError = computed(() => store.loadErrorOf(props.sessionId))
const oversize = computed(() => store.oversizeOf(props.sessionId))

// 挂载 + 会话变化补拉一次（幂等；失败写 loadError 分区不抛——列表四态承接）
watch(() => props.sessionId, (sid) => {
  if (sid !== '') void store.loadWorkflows(sid)
}, { immediate: true })

function reload(): void {
  if (props.sessionId !== '') void store.loadWorkflows(props.sessionId)
}

// startedAt 倒序（ISO 字符串字典序 = 时序；空串兜底保持原位不前跳）
const rows = computed(() =>
  [...records.value].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '')),
)

// ── running 行耗时 1s tick（仅本页挂载且有 running 行时活跃；切走/终局即停——
//    停走口径派生单源 = workflowStore 的 deriveWorkflowRunElapsedMs）────────────────

const now = ref(Date.now())
let tickTimer: ReturnType<typeof setInterval> | null = null
watch(() => records.value.some((r) => r.status === 'running'), (active) => {
  if (active) {
    now.value = Date.now()
    if (tickTimer !== null) clearInterval(tickTimer)
    tickTimer = setInterval(() => { now.value = Date.now() }, RUNNING_TICK_INTERVAL_MS)
  } else if (tickTimer !== null) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}, { immediate: true })
onUnmounted(() => {
  if (tickTimer !== null) clearInterval(tickTimer)
})

// ── 行派生（状态点 / pill / 耗时——口径与实例页页头同源，本页纯映射）──────────────



function rowPillLabel(run: WorkflowRunRecord): string {
  if (run.status === 'running') return t('panel.workflowViz.runStatusRunning')
  if (run.status === 'interrupted') return t('panel.tray.workflowInterrupted')
  return run.outcome ? WORKFLOW_RUN_OUTCOME_LABELS[run.outcome] : t('panel.workflowViz.runStatusDone')
}

function rowPillTone(run: WorkflowRunRecord): StatusPillTone {
  if (run.status === 'running') return 'accent'
  if (run.outcome === 'done') return 'success'
  if (run.outcome === 'failed') return 'danger'
  return 'neutral'
}

function rowElapsed(run: WorkflowRunRecord): string {
  const ms = deriveWorkflowRunElapsedMs(run, now.value)
  if (ms === null) return '—'
  return formatCompactDuration(Math.floor(ms / MS_PER_SECOND), { hours: false })
}

const rowViews = computed(() =>
  rows.value.map((run) => ({
    runId: run.runId,
    scriptName: run.scriptName,
    slug: run.slug ?? '',
    status: run.status,
    instanceCount: run.agentCalls.length,
    startedAtText: run.startedAt !== '' ? new Date(run.startedAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—',
    dotTone: runDotTone(run.status, run.outcome),
    pillLabel: rowPillLabel(run),
    pillTone: rowPillTone(run),
    elapsedText: rowElapsed(run),
  })),
)

function open(runId: string): void {
  openWorkflowVizOverlay(props.sessionId, runId)
}
</script>
