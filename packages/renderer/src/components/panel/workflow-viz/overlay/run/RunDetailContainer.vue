<!--
  RunDetailContainer —— 运行明细按需视图（overlay v2 重构，spec §4.5 / design F8）。

  三段子视图（实例 N / 事件流 N / 时间线）：实例 = RunTraceTable 全列复用（含未归属，
  结果列 = call.error ?? '—'、尝试 = attempts+1——组件内既有口径）；事件流 =
  RunEventStream 复用（错误二分/oversize/截断/重试——组件内既有分支）；时间线 =
  WorkflowVizGantt 复用（nowMs 由本容器注入——组件零时钟；游标 tick 仅「时间线段可见
  ∧ run running」时活跃，run 停止后游标由组件内 runStatus 冻结锚承接）。

  状态边界：activeTab / active（明细是否可见）由容器持有（core workspace per-run 明细
  状态），本组件受控展示 + 上抛切换；明细行点击 openAgent 上抛容器（与右栏联动——点
  实例行开对应 tab）。事件流拉取 = workflowStore 缓存（容器在挂载/切 run 时统一触发，
  与旧下区 dock 面板同链）。字号口径：新增 chrome 元数据 12px（--text-xs）。
-->
<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="run-detail">
    <!-- 二级段切换器（分段范式；role tablist/tab + aria-selected，design F3 a11y） -->
    <div class="flex shrink-0 items-center gap-2.5 border-b border-hairline px-3.5 py-2">
      <div
        class="inline-flex gap-0.5 rounded-md bg-bg-input p-[2px]"
        role="tablist"
        :aria-label="t('panel.workflowViz.detailAriaLabel')"
      >
        <Button
          v-for="page of DETAIL_TABS"
          :key="page"
          variant="ghost"
          size="sm"
          class="h-7 rounded-sm px-2.5 text-[length:var(--text-sm)]"
          :class="activeTab === page
            ? 'bg-surface-hover text-neutral-fg hover:bg-surface-hover'
            : 'text-neutral-dim hover:bg-transparent hover:text-neutral-fg'"
          role="tab"
          :aria-selected="activeTab === page ? 'true' : 'false'"
          :data-testid="`run-detail-tab-${page}`"
          @click="emit('setTab', page)"
        >
          {{ tabLabel(page) }}
        </Button>
      </div>
      <span class="ml-auto hidden shrink-0 text-[length:var(--text-xs)] text-neutral-dim md:inline">
        {{ t('panel.workflowViz.detailHint') }}
      </span>
    </div>

    <!-- 实例 trace（全列；行点击上抛 openAgent——右栏联动入口） -->
    <RunTraceTable
      v-if="activeTab === 'trace'"
      :calls="run.agentCalls"
      :run-status="run.status"
      :run-outcome="run.outcome"
      @open-agent="(call) => emit('openAgent', call)"
    />

    <!-- 事件流（与时间线共享同一份拉取/缓存分区） -->
    <RunEventStream
      v-else-if="activeTab === 'events'"
      :session-id="sessionId"
      :run-id="run.runId"
    />

    <!-- 时间线（分段派生 = 事件流 → 纯函数；nowMs 本容器注入，tick 门控见下方 watch） -->
    <div v-else class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <WorkflowVizGantt
        :segments="segments"
        :run-status="run.status"
        :run-outcome="run.outcome"
        :now-ms="nowMs"
        :call-labels="callLabels"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import RunTraceTable from '../../panel/RunTraceTable.vue'
import RunEventStream from '../../panel/RunEventStream.vue'
import WorkflowVizGantt from '../../gantt/WorkflowVizGantt.vue'
import { createMemoizedGanttSegments } from '../../gantt-segments'
import { useWorkflowStore } from '@/stores/workflow'
import type { WorkflowAgentCall, WorkflowRunRecord } from '@taiji/shared'

/** 明细段词表（trace 主干在前，沿用旧三子页序；字面 = core workspace detailTab 联合与 testid 后缀）。 */
const DETAIL_TABS = ['trace', 'events', 'timeline'] as const
export type RunDetailTab = (typeof DETAIL_TABS)[number]

const props = defineProps<{
  /** 归属 session（事件流拉取键）。 */
  sessionId: string
  /** 当前 run 记录（明细视图恒有 run——容器保证，v-if 门控）。 */
  run: WorkflowRunRecord
  /** 激活段（受控——core workspace detailTab，本组件只展示 + 上抛切换）。 */
  activeTab: RunDetailTab
  /** 明细视图当前可见（容器 detailMode === 'detail'——tick 门控的可见性输入）。 */
  active: boolean
}>()

const emit = defineEmits<{
  /** 段切换上抛（容器写 core workspace detailTab）。 */
  setTab: [tab: RunDetailTab]
  /** 实例行点击上抛（容器守卫 + 开右栏对应 tab）。 */
  openAgent: [call: WorkflowAgentCall]
}>()

const { t } = useI18n()
const store = useWorkflowStore()

/** 段标签（trace 带实例数、events 带事件行数、时间线无计数——「实例 N/事件流 N/时间线」规格形态）。 */
function tabLabel(page: RunDetailTab): string {
  switch (page) {
    case 'trace': return t('panel.workflowViz.instanceCount', { n: props.run.agentCalls.length })
    case 'events': return t('panel.workflowViz.eventsCount', { n: events.value?.length ?? 0 })
    case 'timeline': return t('panel.workflowViz.subpage_gantt')
    default: {
      const exhaustive: never = page
      throw new Error(`unreachable detail tab: ${String(exhaustive)}`)
    }
  }
}

/** 事件流缓存读（与时间线段共享同一份拉取；未拉取/失败时段派生输入为空）。 */
const events = computed(() => store.runEventsOf(props.run.runId)?.events)

// ── 时间线（记忆化派生 + nowMs 容器注入） ──────────────────────────────────

/** 记忆化分段派生（同事件流引用重复派生命中缓存——nowMs tick / 段切换 computed 重跑不重算）。 */
const memoizedGanttSegments = createMemoizedGanttSegments()
const segments = computed(() => memoizedGanttSegments.derive(events.value ?? []))

/** call 行标签（taskIndex → agent 名，来自事件流 agent-started 事件）。 */
const callLabels = computed(() => {
  const out: Record<number, string> = {}
  for (const entry of events.value ?? []) {
    if (entry.type === 'agent-started') out[entry.taskIndex] = entry.agentName
  }
  return out
})

/**
 * 时间线游标 tick（WorkflowVizGantt 零时钟——nowMs 由本容器注入）：仅在「明细可见 ∧
 * 时间线段激活 ∧ run running」时活跃；run 停止后游标位置由 runStatus 冻结锚（组件内
 * lastEventTs）承接，tick 停止不留常驻定时器；激活即赋值（游标不等首个 1s tick）。
 */
const nowMs = ref<number | undefined>(undefined)
const CURSOR_TICK_MS = 1000
let cursorTimer: ReturnType<typeof setInterval> | null = null

watch(
  () => props.active && props.activeTab === 'timeline' && props.run.status === 'running',
  (active) => {
    if (active) {
      nowMs.value = Date.now()
      // 先清旧 handle 再启新：watch 重入时直接覆盖槽位会泄漏旧 handle 成永久活跃定时器
      // （2026-10-22 overlay-host 活跃集合断言同款教训）；幂等重启保证同一时刻至多一个活跃 tick。
      if (cursorTimer !== null) clearInterval(cursorTimer)
      cursorTimer = setInterval(() => { nowMs.value = Date.now() }, CURSOR_TICK_MS)
    } else if (cursorTimer !== null) {
      clearInterval(cursorTimer)
      cursorTimer = null
    }
  },
  { immediate: true },
)
onUnmounted(() => {
  if (cursorTimer !== null) clearInterval(cursorTimer)
})
</script>
