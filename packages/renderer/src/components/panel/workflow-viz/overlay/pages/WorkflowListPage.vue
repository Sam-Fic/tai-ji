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
  <div class="ov-list-page flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-7 pt-5" data-testid="workflow-list">
    <span class="text-[length:var(--text-md)] font-semibold text-neutral-fg" data-testid="workflow-list-title">{{ t('panel.workflowViz.workflowListTitle') }}</span>
    <span class="mt-1 block text-[length:var(--text-sm)] text-neutral-mid">{{ t('panel.workflowViz.workflowListDesc') }}</span>

    <!-- 四态（互斥分形：loading / error / oversize / empty / 行列表） -->
    <div v-if="loading && rows.length === 0" class="flex flex-1 items-center justify-center text-[length:var(--text-sm)] text-neutral-dim" data-testid="workflow-list-loading">
      {{ t('common.loading') }}
    </div>
    <div v-else-if="loadError !== null && rows.length === 0" class="flex flex-1 flex-col items-center justify-center gap-2" data-testid="workflow-list-error">
      <p class="text-[length:var(--text-sm)] text-neutral-fg">{{ t('panel.workflowViz.workflowListLoadFailed') }}</p>
      <p class="max-w-[480px] truncate text-[length:var(--text-xs)] text-neutral-mid" :title="loadError">{{ loadError }}</p>
      <Button variant="secondary" size="sm" data-testid="workflow-list-retry" @click="reload">
        {{ t('panel.workflowViz.retry') }}
      </Button>
    </div>
    <div v-else-if="oversize" class="flex flex-1 flex-col items-center justify-center gap-1" data-testid="workflow-list-oversize">
      <p class="text-[length:var(--text-sm)] text-neutral-fg">{{ t('panel.workflowViz.workflowListOversize') }}</p>
      <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.workflowViz.workflowListOversizeHint') }}</p>
    </div>
    <div v-else-if="rows.length === 0" class="flex flex-1 items-center justify-center text-[length:var(--text-sm)] text-neutral-dim" data-testid="workflow-list-empty">
      {{ t('panel.workflowViz.workflowListEmpty') }}
    </div>
    <div v-else class="mt-[18px] flex flex-col border-t border-hairline" data-testid="workflow-list-rows">
      <Button
        v-for="row in rowViews"
        :key="row.runId"
        variant="ghost"
        class="ov-row min-h-14 w-full justify-start gap-[14px] rounded-none border-b border-hairline px-2 py-3 text-left font-normal normal-case hover:rounded-none"
        :data-status="row.status"
        :data-testid="`workflow-list-row-${row.runId}`"
        @click="open(row.runId)"
      >
        <span class="flex min-w-0 flex-1 flex-col gap-1">
          <span class="flex min-w-0 items-center gap-2 text-[length:var(--text-sm)] font-semibold text-neutral-fg">
            <span class="size-1.5 flex-none rounded-full" :class="row.dotClass" aria-hidden="true" />
            <span class="min-w-0 truncate">{{ row.scriptName }}</span>
            <span v-if="row.slug" class="font-mono text-[length:var(--text-xs)] font-normal text-neutral-mid">{{ row.slug }}</span>
          </span>
          <span class="block truncate text-[length:var(--text-xs)] text-neutral-mid">
            {{ t('panel.workflowViz.instanceCount', { n: row.instanceCount }) }} · {{ t('panel.workflowViz.startedAtLabel') }} {{ row.startedAtText }}
          </span>
        </span>
        <span class="flex flex-none items-center gap-[10px] font-mono text-[length:var(--text-xs)] text-neutral-mid">
          <span
            class="inline-flex items-center gap-[5px] rounded-full border py-px px-2 font-semibold"
            :class="row.pillClass"
            data-testid="workflow-list-row-status"
          >{{ row.pillLabel }}</span>
          <span data-testid="workflow-list-row-elapsed">{{ row.elapsedText }}</span>
        </span>
      </Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { WORKFLOW_RUN_OUTCOME_LABELS, type WorkflowRunRecord } from '@taiji/shared'
import { Button } from '@/components/ui/button'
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

function rowDotClass(run: WorkflowRunRecord): string {
  if (run.status === 'running') return 'bg-accent'
  if (run.outcome === 'done') return 'bg-success'
  if (run.outcome === 'failed') return 'bg-danger'
  return 'bg-neutral-dim opacity-50'
}

function rowPillLabel(run: WorkflowRunRecord): string {
  if (run.status === 'running') return t('panel.workflowViz.runStatusRunning')
  if (run.status === 'interrupted') return t('panel.tray.workflowInterrupted')
  return run.outcome ? WORKFLOW_RUN_OUTCOME_LABELS[run.outcome] : t('panel.workflowViz.runStatusDone')
}

function rowPillClass(run: WorkflowRunRecord): string {
  if (run.status === 'running') return 'border-accent bg-accent-soft text-accent'
  if (run.outcome === 'done') return 'border-success bg-success-soft text-success'
  if (run.outcome === 'failed') return 'border-danger bg-danger-soft text-danger'
  return 'border-hairline text-neutral-mid'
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
    dotClass: rowDotClass(run),
    pillLabel: rowPillLabel(run),
    pillClass: rowPillClass(run),
    elapsedText: rowElapsed(run),
  })),
)

function open(runId: string): void {
  openWorkflowVizOverlay(props.sessionId, runId)
}
</script>
