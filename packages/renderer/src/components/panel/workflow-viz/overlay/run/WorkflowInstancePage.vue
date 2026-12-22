<!--
  WorkflowInstancePage —— 工作流实例页容器（overlay v2 重构，spec §4.4-4.6 / design
  F6-F9 / E11+E12+E13 落点）。壳层按激活 run tab 挂载本组件（props 契约固定为
  { sessionId, runId }，不得偏离；非激活 run 不挂载——切 run = 整页卸载）。

  容器职责（api.md「per-run 骨架缓存与活跃 run」节）：
  - 活跃 run 编排接管（旧下区 dock 面板删除后的迁移落点）：挂载/
    切 run 时 setActiveWorkflowRun + loadWorkflowRunEvents，切走/卸载时
    releaseActiveWorkflowRun（store 内仅 isActiveRun 时清——幂等）；
  - DAG 骨架触发与消费：骨架缓存本体在控制器 workflow-viz-overlay.ts（任务 D），
    本容器挂载/切 run 触发 loadRunDag（幂等，缓存命中即显示），按 per-run 缓存态
    推导 loading/skeleton/error 传 WorkflowDagPane（本容器不持缓存副本）；
  - elapsed tick 门控：仅本页可见（挂载态由壳层 v-if 保证）且 run.status === 'running'
    时活跃；无周期轮询（除该 1s 展示 tick）；
  - 明细/右栏状态读写 core workspace（detailMode/detailTab/agentByRun——单一权威，
    本容器零本地 tab 状态），实例钻取守卫 + toast 反馈（pending / 无 sessionId 且无
    memberSubagentId / memberSubagentId 未建立三档，与 RunTraceTable 行点击守卫同口径）。
-->
<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="workflow-instance-page">
    <InstanceHeader
      :run="runRecord"
      :session-id="sessionId"
      :run-id="runId ?? ''"
      :now-ms="nowMs"
      :detail-on="detailOn"
      :model-controls="RunModelControls"
      @toggle-detail="toggleDetail"
    />

    <!-- 主体：左（DAG / 运行明细，v-show 切换——隐藏 DAG 保留滚动位置）+ 右（对话栏，
         打开时固定宽列推开左侧，见 AgentPane scoped 布局） -->
    <div class="relative flex min-h-0 min-w-0 flex-1">
      <WorkflowDagPane
        v-show="!detailOn"
        :run="runRecord"
        :skeleton="dagSkeleton"
        :dag-error="dagError"
        :loading="dagLoading"
        @open-agent="openAgentCall"
      />
      <RunDetailContainer
        v-if="runRecord !== null"
        v-show="detailOn"
        :session-id="sessionId"
        :run="runRecord"
        :active-tab="detailTab"
        :active="detailOn"
        @set-tab="commitDetailTab"
        @open-agent="openAgentCall"
      />
      <AgentPane :session-id="sessionId" :run-id="runId" :run="runRecord" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import InstanceHeader from './InstanceHeader.vue'
import WorkflowDagPane from './WorkflowDagPane.vue'
import RunDetailContainer from './RunDetailContainer.vue'
import AgentPane from './AgentPane.vue'
// [seam-M] 并行任务 M 的 run 级模型/思考控件（overlay/model/RunModelControls.vue，props
// { runId, sessionId }）——M 未落盘时本 import 悬空，整合时随 M 落盘自动接通。
import RunModelControls from '../model/RunModelControls.vue'
// [seam-D] DAG 骨架缓存的控制器接缝（缓存本体 = 任务 D 的 workflow-viz-overlay.ts per-run
// Map）：loadRunDag(sessionId, runId) 幂等触发（缓存命中即显示）；runDagStateOf(sessionId,
// runId) → { loading: boolean; skeleton: VizSkeleton | null; error: WorkflowVizDagLoadError | null }
// 响应式读。任务 D 未落盘时本 import 悬空，整合时随 D 落盘自动接通。
import { loadRunDag, runDagStateOf } from '../workflow-viz-overlay'
import { subagentVirtualId, type WorkflowAgentCall, type WorkflowRunRecord } from '@taiji/shared'
import {
  getWorkspaceState,
  openAgentTab,
  setDetailMode,
  setDetailTab as commitDetailTab,
} from '@taiji/core/domain/overlay'
import { useWorkflowStore } from '@/stores/workflow'
import { useToast } from '@/composables/useToast'
import type { RunDetailTab } from './RunDetailContainer.vue'

const props = defineProps<{
  /** 归属 session（壳层按激活 run tab 挂载；实例数据与对话虚拟 id 的命名空间锚）。 */
  sessionId: string
  /** 激活 runId（null = 未选中实例——壳层列表页态，本页按未就绪降级渲染）。 */
  runId: string | null
}>()

const { t } = useI18n()
const { info: toastInfo } = useToast()
const store = useWorkflowStore()

// ── run 记录（workflowStore 分区按 runId 选中；workflowUpdate 信号重拉经 store 响应式到达）──

const runRecord = computed<WorkflowRunRecord | null>(() => {
  if (props.runId === null) return null
  return store.recordsOf(props.sessionId).value.find((w) => w.runId === props.runId) ?? null
})

// ── 活跃 run 编排（setActive / loadEvents / release；切 run、关 tab（卸载）两路释放）──

/** 当前活跃锚（runId 变化 → watch 先释放旧锚再登记新锚；卸载 → 释放尾锚）。 */
const activeAnchor = computed<{ sessionId: string; runId: string } | null>(() =>
  props.runId === null ? null : { sessionId: props.sessionId, runId: props.runId },
)

watch(
  activeAnchor,
  (next, prev) => {
    // immediate 首拍 prev = undefined（非 null）——首拍无旧锚，只登记不释放
    if (prev !== null && prev !== undefined && (next === null || next.sessionId !== prev.sessionId || next.runId !== prev.runId)) {
      store.releaseActiveWorkflowRun(prev.sessionId, prev.runId)
    }
    if (next !== null) {
      store.setActiveWorkflowRun(next.sessionId, next.runId)
      void store.loadWorkflowRunEvents(next.sessionId, next.runId)
      // DAG 骨架触发（幂等：per-run 缓存命中即显示，在途去重归控制器单点）
      loadRunDag(next.sessionId, next.runId)
    }
  },
  { immediate: true },
)
onUnmounted(() => {
  const anchor = activeAnchor.value
  if (anchor !== null) store.releaseActiveWorkflowRun(anchor.sessionId, anchor.runId)
})

// ── elapsed tick（仅本页可见且 run running 时活跃；停走口径派生单源在 workflowStore）────

const ELAPSED_TICK_MS = 1000
const nowMs = ref(Date.now())
let elapsedTimer: ReturnType<typeof setInterval> | null = null

watch(
  () => runRecord.value?.status === 'running',
  (active) => {
    if (active) {
      nowMs.value = Date.now()
      // 先清旧 handle 再启新（幂等重启——watch 重入时覆盖槽位会泄漏旧 handle 成永久定时器）
      if (elapsedTimer !== null) clearInterval(elapsedTimer)
      elapsedTimer = setInterval(() => { nowMs.value = Date.now() }, ELAPSED_TICK_MS)
    } else if (elapsedTimer !== null) {
      clearInterval(elapsedTimer)
      elapsedTimer = null
    }
  },
  { immediate: true },
)
onUnmounted(() => {
  if (elapsedTimer !== null) clearInterval(elapsedTimer)
})

// ── DAG 骨架缓存消费（per-run 态推导，缓存本体在控制器） ─────────────────────

const dagState = computed(() => (props.runId === null ? null : runDagStateOf(props.sessionId, props.runId)))
// 无条目（runId null）= 加载态；条目态契约 = overlay/types.ts WorkflowRunDagState（status 三值，seam-D 单源）
const dagLoading = computed(() => dagState.value === null || dagState.value.status === 'loading')
const dagSkeleton = computed(() => dagState.value?.skeleton ?? null)
const dagError = computed(() => dagState.value?.error ?? null)

// ── 明细/右栏状态（core workspace 直读 + 转移写；零本地副本） ────────────────

const detailOn = computed(() => getWorkspaceState().detailMode === 'detail')
const detailTab = computed<RunDetailTab>(() => getWorkspaceState().detailTab)

/** 运行明细开关（页头上抛）：开 = 进明细（隐藏 DAG），关 = 回 DAG（滚动位置由 v-show 保留）。 */
function toggleDetail(): void {
  setDetailMode(detailOn.value ? 'dag' : 'detail')
}

// ── 实例钻取单点（DAG 实例行 / 未归属分组 / 明细 trace 行共用；守卫 = Host 同口径）──

/**
 * 打开右栏对话 tab：pending → toast（尚未开始）；无 sessionId 且无 memberSubagentId →
 * toast（无可查看对话）；memberSubagentId 未建立（run 推送窗口）→ toast 等待自愈；
 * 其余按三段式虚拟 id（subagent:<mainSid>:<memberSubagentId>）写 core openAgentTab
 * （幂等——已存在仅激活；未归属实例 = 无 sessionId 有 memberSubagentId，同通道可达）。
 */
function openAgentCall(call: WorkflowAgentCall): void {
  if (props.runId === null) return
  if (call.status === 'pending') {
    toastInfo(t('panel.workflowViz.agentCallPendingHint'))
    return
  }
  if (!call.sessionId && !call.memberSubagentId) {
    toastInfo(t('panel.workflowViz.agentCallNoSessionHint'))
    return
  }
  if (call.memberSubagentId === undefined) {
    toastInfo(t('panel.workflowViz.agentTabWaiting'))
    return
  }
  openAgentTab(props.runId, subagentVirtualId(props.sessionId, call.memberSubagentId))
}
</script>
