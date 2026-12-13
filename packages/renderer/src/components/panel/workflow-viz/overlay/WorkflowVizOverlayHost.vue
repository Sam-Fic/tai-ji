<!--
  WorkflowVizOverlayHost —— overlay 容器装配（workflow-visualization U6）。

  结构：Guard（D10 装载失败回落边界，u4 产出）包壳（u4 WorkflowVizOverlay）包实况面板
  （u5 WorkflowLivePanel，slot 填充位）。本组件是 u4 壳注释中「挂载方」与 u5 面板注释中
  「overlay 容器」的落点：

  - 数据源：开合/当前内容读 core/domain/overlay（SSOT，u-w1-core 迁移——workflow-viz-overlay
    的 overlayOpen/overlayCurrent 已退役）；DAG 解析态（overlayDag/overlayDagError）与
    一级 tab 展示态（overlayTab，scheduler 整合 2026-10-06）留
    renderer 控制器 workflow-viz-overlay.ts；本容器壳承载 workflow / scheduler / canvas
    三类内容（「是否打开」判定按注册表派生 kind 集合，core/domain/overlay 的
    content-slots（deriveOverlayHostedKinds）单点；browser 由 BrowserOverlay 承载，三壳互斥；plugin 载体由本组件的独立浮层内容位
    承载，§6.8——不进 workflow 壳标签条）；scheduler 内容下 run 相关 props 按无 run
    形态透传（run/dag/dagError = null，「运行」tab 由壳按派生 openableWithoutData 数据驱动禁用）；
    run
    派生视图从 workflowStore 分区按 runId 选中（recordsOf 响应式读，workflowUpdate 信号触发
    的重新拉取经 store 自动到达）；节点七态/当前 phase/已用时长在本容器单处派生后经
    props 透传（壳与面板均为已派生输入，不自行判定）。
  - D10 回落动作序列（[2026-10-19] drawer workflow tab 删除，回落载体不再存在）：
    Guard emit fallback → 关 overlay（清瞬态）。重开 overlay（入口每次点击）即重试
    （Guard :key 重挂复位 failed）。
  - 每次点击均重试的构造性保证：Guard 的 failed 置位后本实例不再渲染 slot——重开 overlay
    时经 :key="guardEpoch" 重挂全新 Guard 实例（failed 复位），叠加 overlay 关闭态壳
    v-if 不渲染，关闭态 DOM 零痕迹。
  - agent 钻取（[2026-10-19] demo 形态）：实例 trace 行点击（面板 open-agent 上抛）→
    右侧 AgentStreamDrawer.openAgent（多 tab agent 对话流，抽屉挂载随 workflow 内容
    开合 v-if 消亡，tab 集构造性清空）。
  - 已用时长（壳 header 槽，设计 §3.1-1）：D9 停走口径（terminal = completedAt、
    interrupted = health.lastProgressAt 缺省回 startedAt、running = 当前时刻），1s tick
    仅在 workflow 内容 open 态运行（内容切走/关闭即停，[U4] kind 门控）；D2 单 header
    终态（workflow-overlay-refine）：面板无 header 行，已用时长由壳 header 单点呈现
    （派生单源 deriveWorkflowRunElapsedMs 不变，双 header 形态已废止）。
-->
<template>
  <WorkflowVizOverlayGuard :key="guardEpoch" @fallback="onFallback">
    <WorkflowVizOverlay
      :open="isOverlayShellOpen"
      :run="runRecord"
      :dag="displayDag"
      :dag-error="overlayDagError"
      :skeleton="overlaySkeleton"
      :tab="overlayTab"
      :scheduler-session-id="overlaySessionId"
      :node-states="nodeStates"
      :active-phase="activePhase"
      :elapsed-ms="elapsedMs"
      :unmatched="unmatchedInstances"
      :instances-by-node="display?.instancesByNode"
      :model-display="runModelDisplay"
      :model-switching="modelSwitching"
      @close="closeWorkflowVizOverlay"
      @select="onSelect"
      @retry-dag="retryDagParse"
      @update:tab="setOverlayTab"
      @select-model="onSelectModel"
      @open-agent="openAgentCall"
    >
      <WorkflowLivePanel
        v-if="panelInput"
        ref="panelRef"
        :key="panelInput.runId"
        :session-id="panelInput.sessionId"
        :run="panelInput.run"
        :gantt-component="WorkflowVizGantt"
        @open-agent="agentDrawerRef?.openAgent($event)"
      />
      <!-- workflow agent 抽屉（[2026-11-08 载体裁决）：挂 u4 壳 #agent-drawer 具名
           slot（absolute 贴壳右缘——overlay 内部 drawer，非全局）；随 workflow 内容
           开合挂载/消亡（tab 集构造性清空）。DrawerGuard = errorCaptured 边界（渲染
           失败静默退出，不连坐 D10 壳回落关 overlay——原「置于 Guard 外」语义的
           slot 内等价物）。 -->
      <template #agent-drawer>
        <AgentStreamDrawerGuard>
          <AgentStreamDrawer
            v-if="isWorkflowOpen && panelInput"
            ref="agentDrawerRef"
            :key="panelInput.runId"
            :session-id="panelInput.sessionId"
            :run="panelInput.run"
          />
        </AgentStreamDrawerGuard>
      </template>
    </WorkflowVizOverlay>
  </WorkflowVizOverlayGuard>
  <!-- 浮层浏览器内容（display-containers §7.4，u-w2-browser-mount）：单例换内容——
       当前内容是 browser 时由 BrowserOverlay 的 OverlayShell 承载（workflow 壳同期门控
       只在 workflow 内容时开，两壳互斥不叠显）。Guard 只包 workflow 内容（回落语义
       归属 workflow），browser 内容不进回落链。 -->
  <BrowserOverlay />
  <!-- 插件内容浮层（容器扩展点统一 §6.8 插件载体）：独立浮层内容显示（不进 workflow 壳
       标签条——那是「同一会话三种视角」，与插件内容类型不同维度）。壳复用 OverlayShell
       （两通道关闭/焦点陷阱）；与 workflow 壳互斥（内容 kind 互斥，单焦点陷阱槽不冲突）。
       contentId = 声明 id = ViewHost viewId（同名路由契约，bootstrap registerMountPoints；
       插件推树按 (sessionId, viewId) 分区，本位消费同一分区即得内容）。 -->
  <OverlayShell
    :open="isPluginOverlayOpen"
    :label="t('panel.workflowViz.overlayPluginTitle')"
    :close-label="t('panel.workflowViz.overlayClose')"
    @close="closeWorkflowVizOverlay"
  >
    <div
      class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
      data-testid="wfvz-overlay-plugin-pane"
    >
      <ViewHost
        v-if="pluginContent !== null"
        :view-id="pluginContent.contentId"
        :scope="{ kind: 'session', sessionId: pluginContent.sessionId }"
        empty="hidden"
      />
    </div>
  </OverlayShell>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkflowAgentCall, WorkflowDag, WorkflowRunRecord } from '@taiji/shared'
import WorkflowVizOverlay from './WorkflowVizOverlay.vue'
import WorkflowVizOverlayGuard from './WorkflowVizOverlayGuard.vue'
import OverlayShell from './OverlayShell.vue'
import { ViewHost } from '@taiji/ui/extension-host'
import BrowserOverlay from '@/components/panel/BrowserOverlay.vue'
import WorkflowLivePanel from '../panel/WorkflowLivePanel.vue'
import AgentStreamDrawer from '../panel/AgentStreamDrawer.vue'
import AgentStreamDrawerGuard from '../panel/AgentStreamDrawerGuard.vue'
import WorkflowVizGantt from '../gantt/WorkflowVizGantt.vue'
import { matchInstancesToNodes } from '../blueprint-match'
import { deriveDisplayDag, displayKeyOf, replicatedNodeIds } from '../blueprint-attribution'
import type { WorkflowInstanceMatchResult } from '../blueprint-match'
import { deriveNodeStatus } from '../gantt-segments'
import type { WorkflowVizDagNodeStatus } from '../dag/types'
import type { WorkflowVizDagClickPayload } from '../dag/types'
import { useOverlayControl } from '@taiji/core/domain/overlay'
import type { OverlayKind } from '@taiji/core/domain/overlay'
import { deriveOverlayHostedKinds } from '@taiji/core/domain/overlay'
import {
  closeWorkflowVizOverlay,
  overlayDag,
  overlayDagError,
  overlaySkeleton,
  overlayTab,
  retryDagParse,
  setOverlayTab,
} from './workflow-viz-overlay'
import { useWorkflowStore, deriveWorkflowRunElapsedMs } from '@/stores/workflow'
import { resolveSubagentModelDisplay, useSubagentModel } from '@/composables/features/subagent/useSubagentModel'
import { useToast } from '@/composables/useToast'
import { canonicalizeModelRef } from '@/components/panel/model-picker-data'
import { getSettingsStore } from '@taiji/core'
import type { ProviderId } from '@taiji/shared'

const panelRef = ref<InstanceType<typeof WorkflowLivePanel> | null>(null)
const agentDrawerRef = ref<InstanceType<typeof AgentStreamDrawer> | null>(null)

// overlay 开合态读 core SSOT（u-w1-core 迁移：workflow-viz-overlay 的 overlayOpen/overlayCurrent
// 模块级 ref 已退役，开合态唯一权威 = core/domain/overlay）。
const { isOpen: overlayOpen, current: overlayContent } = useOverlayControl()

const { t } = useI18n()
const { info: toastInfo } = useToast()

/** workflow 内容开合（run 数据链门控：tick / AgentStreamDrawer / runRecord——壳承载集成员）。 */
const isWorkflowOpen = computed(() => overlayOpen.value && overlayContent.value?.kind === 'workflow')

/** 壳承载的内容 kind 集（§7.3 浮层宿主行「是否打开」判定改注册表派生）：内置三类经
 *  转换器产出（core/domain/overlay content-slots 单点）；browser 由 BrowserOverlay 专属壳
 *  承载（§7.4 互斥）、plugin 载体由独立浮层内容位承载（§6.8）——两者不在本集合。 */
const HOSTED_KINDS: ReadonlySet<OverlayKind> = deriveOverlayHostedKinds()

/** 壳开合（三类「是否打开」判定收敛为派生集合成员判定）：当前内容 kind ∈ 壳承载集。 */
const isOverlayShellOpen = computed(() => {
  const cur = overlayContent.value
  return overlayOpen.value && cur !== null && HOSTED_KINDS.has(cur.kind)
})

/** 当前插件内容载荷（§6.8 载体：contentId + 归属 sessionId——宿主注入，级联判据锚）。 */
const pluginContent = computed(() => {
  const cur = overlayContent.value
  return cur !== null && cur.kind === 'plugin' ? cur.payload : null
})

/** 插件内容浮层开合（独立浮层内容位，§6.8：不进 workflow 壳标签条）。 */
const isPluginOverlayOpen = computed(() => overlayOpen.value && pluginContent.value !== null)

/** 当前内容所属会话（workflow/scheduler 两类载荷持 sessionId；canvas 跨 session 无会话归属
 *  ——空串。scheduler tab 的 ViewHost per-session 分区键；canvas tab body 无会话数据需求）。 */
const overlaySessionId = computed(() => {
  const cur = overlayContent.value
  if (cur === null || cur.kind === 'canvas') return ''
  return cur.payload.sessionId
})

/** 当前 workflow run 派生视图（core OverlayContent → Host 的 run 选择形状；非 workflow 内容 = null）。 */
const overlayRun = computed<{ sessionId: string; runId: string } | null>(() => {
  const cur = overlayContent.value
  return cur !== null && cur.kind === 'workflow' ? cur.payload : null
})

/** Guard 重挂代际（fallback 后递增；下次 open 重挂全新 Guard 实例复位 failed——D10 每次点击均重试）。 */
const guardEpoch = ref(0)

// 本组件承载的内容（workflow / scheduler / canvas）开时递增（immediate 首挂同样建立递增基线，
// 保证 :key 稳定存在）。[U4 修复] 门控用 isOverlayShellOpen（本组件三类内容的 kind 判定）
// 而非裸 overlayOpen：开合态 SSOT 迁 core 后 isOpen kind 无关（browser 浮层开着时也是
// true），裸值会让 Guard 随 browser 开合无谓重挂、且错过「workflow → browser 换出再换回
// （isOpen 全程 true）」的重入重挂——fresh Guard 复位 failed 的语义对本组件两类内容都有
// 意义（D10 每次点击均重试；workflow fallback 后经 scheduler 直达打开同样需要 fresh Guard）。
watch(isOverlayShellOpen, (open) => {
  if (open) guardEpoch.value++
}, { immediate: true })

/** 当前 run 派生视图（workflowStore 分区按 runId 选中；信号触发的重新拉取经 store 响应式到达）。 */
const runRecord = computed<WorkflowRunRecord | null>(() => {
  const cur = overlayRun.value
  if (cur === null) return null
  const records = useWorkflowStore().recordsOf(cur.sessionId).value
  return records.find((w) => w.runId === cur.runId) ?? null
})

/** 面板输入（session + run 同时就绪才挂面板；run 记录被清理/分区清空时面板随之卸载）。 */
const panelInput = computed<{ sessionId: string; runId: string; run: WorkflowRunRecord } | null>(() => {
  const cur = overlayRun.value
  const run = runRecord.value
  return cur !== null && run !== null ? { sessionId: cur.sessionId, runId: cur.runId, run } : null
})

// ── 派生输入（容器单处派生，壳/面板均消费已派生 props）────────────────────────

/** D2 匹配单源（byNode + 派生节点 + 未匹配列表一次派生；节点七态 / 未匹配分组 / 点击钻取共用）。 */
const matchResult = computed<WorkflowInstanceMatchResult | null>(() => {
  const dag = overlayDag.value
  const run = runRecord.value
  if (dag === null || run === null) return null
  return matchInstancesToNodes(dag, run.agentCalls)
})

/**
 * 展示 DAG 派生单处（阶段 3 渲染事实化）：静态声明定骨架（分区序不重排）+ tier0 挂接
 * 实例 + multi/dynamic 节点按 possiblePhases 分区复制。画布/图例/点击语义消费本视图；
 * DAG 未就绪时 null = 壳出解析中/降级形态。匹配数据未就绪（matchResult null）时仍
 * 产出——零实例静态落位不依赖实例流。
 */
const display = computed(() => {
  const dag = overlayDag.value
  if (dag === null) return null
  return deriveDisplayDag(dag, matchResult.value ?? undefined)
})

const displayDag = computed<WorkflowDag | null>(() => display.value?.dag ?? null)

/**
 * 节点七态映射（展示键派生——复制节点按分区副本各自七态：分区零实例副本在终局后
 * skipped、有实例副本按本分区实例派生；DAG 未就绪时 undefined = 画布解析中）。
 */
const nodeStates = computed<Record<string, WorkflowVizDagNodeStatus> | undefined>(() => {
  const dag = display.value?.dag
  const run = runRecord.value
  if (dag === null || dag === undefined || run === null) return undefined
  const replicated = replicatedNodeIds(dag)
  const out: Record<string, WorkflowVizDagNodeStatus> = {}
  for (const node of dag.nodes) {
    const key = displayKeyOf(node, replicated)
    if (key in out) continue
    out[key] = deriveNodeStatus({ runStatus: run.status, calls: display.value?.instancesByNode.get(key) ?? [] })
  }
  return out
})

/** 未匹配实例（D2⑥：仅 legacy record 可能非空——tier0 路径未命中一律落派生节点）。 */
const unmatchedInstances = computed(() => matchResult.value?.unmatched ?? [])

/** 当前 phase 分区（运行中最后一个未收束 phase——phases 折叠单行快照，§3.1-2④ 口径）。 */
const activePhase = computed<string | null>(() => {
  const run = runRecord.value
  if (run === null || run.status !== 'running') return null
  const phases = run.phases ?? []
  for (let i = phases.length - 1; i >= 0; i--) {
    if (phases[i].settledAt === undefined) return phases[i].phase
  }
  return null
})

// 已用时长 tick（仅 workflow 内容 open 态运行——scheduler 内容无 run 数据无需时长；
// 内容切走（browser 换入 / scheduler 换入）或关闭即停，不留常驻定时器。[U4 修复] kind
// 门控同 guardEpoch watch——isOpen 本身 kind 无关）
const OPEN_TICK_INTERVAL_MS = 1000
const now = ref(Date.now())
let openTickTimer: ReturnType<typeof setInterval> | null = null
watch(isWorkflowOpen, (open) => {
  if (open) {
    now.value = Date.now()
    // 先清旧 handle 再启新：open 态下 watch 重入（同一开合被批处理多轮排空）时，
    // 直接覆盖槽位会把旧 handle 泄漏成永久活跃定时器（2026-10-22 overlay-host
    // 活跃集合断言实测暴露）；幂等重启保证「同一时刻至多一个活跃 tick」。
    if (openTickTimer !== null) clearInterval(openTickTimer)
    openTickTimer = setInterval(() => { now.value = Date.now() }, OPEN_TICK_INTERVAL_MS)
  } else if (openTickTimer !== null) {
    clearInterval(openTickTimer)
    openTickTimer = null
  }
})
onUnmounted(() => {
  if (openTickTimer !== null) clearInterval(openTickTimer)
})

/** 已用时长 ms（D9 停走口径单点 = workflowStore 的 deriveWorkflowRunElapsedMs——与面板 header 共用同一派生）。 */
const elapsedMs = computed<number | undefined>(() => {
  const run = runRecord.value
  if (run === null) return undefined
  return deriveWorkflowRunElapsedMs(run, now.value) ?? undefined
})

// ── run 级执行模型全切（[2026-10-19] 自 drawer WorkflowTab 平移——demo 裁决归宿 = 标题栏）──
// 展示态四分支合成与切换动作单点沿用 subagent-model-switch §7.1 既有实现（useSubagentModel）；
// 标签显示权威 = 首个非 pending 成员（run 级覆盖分发全成员，聚合面不取单一值）。

const { setSubagentModel, memberDisplayOf } = useSubagentModel()
/** 切换中（ModelSelectPopover switching 门——触发器转圈 + 禁开合；回执写状态在 composable，禁乐观写）。 */
const modelSwitching = ref(false)

const runModelDisplay = computed<{ label?: string; overridden: boolean } | undefined>(() => {
  const wf = runRecord.value
  if (wf === null) return undefined
  const authoritative = wf.agentCalls.find((c) => c.status !== 'pending') ?? wf.agentCalls[0]
  if (authoritative === undefined) return { label: undefined, overridden: false }
  // 成员回执态经 memberDisplayOf 按 (runId, memberRecordId) 键域读取（详情载荷 memberRecordId
  // 透出，单源锚）；session id（pi uuidv7）与 call.id（taskIndex）都不在该键域，仅作缺省兜底
  const memberRunId = authoritative.memberRecordId ?? authoritative.sessionId ?? String(authoritative.id)
  const display = resolveSubagentModelDisplay({
    display: memberDisplayOf(wf.runId, memberRunId),
    stampedModel: authoritative.model,
    modelOverride: authoritative.modelOverride?.model,
    recentEffectiveModel: authoritative.recentEffectiveModel,
    recordStatus: authoritative.status,
  })
  // 盖章值是引擎原生 ref 的模型段拼写（runtime 增强只反翻 provider 段），触发器文本与
  // 下拉选中态同源，统一按清单行归一到 pi 行原生 id（canonicalize 对已是 pi 拼写的
  // 分支恒等，见 model-picker-data 注释）
  const label =
    display.label !== undefined
      ? canonicalizeModelRef(display.label, getSettingsStore().models.value)
      : undefined
  return { ...display, label }
})

/** 模型全切（壳上抛选择；已终局 run 的切换由 runtime fail-fast 报「run 已终局」，错误经 toast 承载）。 */
async function onSelectModel(payload: { modelId: string; provider: ProviderId }): Promise<void> {
  const wf = runRecord.value
  if (wf === null || modelSwitching.value) return
  modelSwitching.value = true
  try {
    await setSubagentModel({
      runId: wf.runId,
      provider: payload.provider,
      modelId: payload.modelId,
    })
  } finally {
    modelSwitching.value = false
  }
}

// ── 事件接线 ─────────────────────────────────────────────────────────────────

/** DAG 点击（[2026-11-08] 图上钻取恢复，推翻 [2026-10-19] 收编）：agent 语义 =
 *  实例小卡/有实例调用点点击（run.agentCalls 反查 call——画布只传 callId 不复制投影）
 *  → AgentStreamDrawer.openAgent（已开 tab 仅激活——「再点切回」）；phase 语义 =
 *  零实例节点/分区点击 → 开 phase tab。不可开的 call（pending / sessionId 缺失）
 *  不再静默——toast 反馈（RunTraceTable 行点击守卫同款文案），杜绝「点了没反应」。 */
function onSelect(payload: WorkflowVizDagClickPayload): void {
  if (payload.semantic === 'agent') {
    const call = runRecord.value?.agentCalls.find((c) => c.id === payload.callId)
    if (call !== undefined) openAgentCall(call)
    return
  }
  panelRef.value?.openPhaseTab(payload.phase)
}

/**
 * 实例钻取单点（旧 DAG select 的 agent 分支与 [B12] 双层画布 open-agent 事件共用）：
 * pending / sessionId 缺失 toast 反馈不静默；其余接 AgentStreamDrawer.openAgent。
 */
function openAgentCall(call: WorkflowAgentCall): void {
  if (call.status === 'pending') toastInfo(t('panel.workflowViz.agentCallPendingHint'))
  else if (!call.sessionId && !call.memberRecordId) toastInfo(t('panel.workflowViz.agentCallNoSessionHint'))
  else agentDrawerRef.value?.openAgent(call)
}

/** D10 回落动作序列（[2026-10-19] drawer workflow tab 删除，回落载体不再存在）：
 *  关 overlay（清瞬态）；重开 overlay（入口每次点击）即重试（Guard 重挂复位）。 */
function onFallback(): void {
  closeWorkflowVizOverlay()
}
</script>
