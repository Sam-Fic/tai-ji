<template>
  <!--
    RunTraceTable —— workflow 实况面板的实例 trace 表（设计 §3.1-2：agentCalls 表，列 =
    taskIndex/agentName/phase/attempt/状态/起止/耗时/token/结果；workflow tab 与 phase tab
    共用，D9 派生状态在本表消费——「DAG 与 trace 逐行一致」S2 构造性一致的数据范围）。
    表格形态 = div 网格行列表（仓内表格先例；taste/no-native-html-elements 禁原生 table）。
    行点击上抛 openAgent（pending / sessionId 与 memberSubagentId 双缺失行 no-op——宿主
    右栏容器 openAgentCall 同款守卫，未归属实例可进对话）。
  -->
  <div class="min-w-0 flex-1 overflow-y-auto" data-testid="wf-viz-trace-table">
    <!-- 列头行 -->
    <div
      class="grid items-center gap-x-2 px-2 py-[4px] sticky top-0 z-10 border-b border-hairline bg-bg text-[length:var(--text-2xs)] text-neutral-dim"
      :style="traceGridStyle"
    >
      <span>#</span>
      <span>{{ t('panel.workflowViz.traceColAgent') }}</span>
      <span>{{ t('panel.workflowViz.traceColPhase') }}</span>
      <span>{{ t('panel.workflowViz.traceColAttempt') }}</span>
      <!-- [perf:animation] 2026-11：全表只保留这 1 个旋转指示（HTML 环 + translateZ(0) 可合成）。
           原实现每个 live running call 一个 <svg> Loader2 animate-spin，workflow 并发 5~10 时同屏
           5~10 个 SVG 旋转（Chromium 不合成 SVG transform）+ 叠加全屏 backdrop-blur 被连带计费。
           实测单 14px SVG spinner 即 9.3% GPU helper；translateZ(0) 后 2.7%。 -->
      <span class="flex items-center gap-1">
        {{ t('panel.workflowViz.traceColStatus') }}
        <span
          v-if="hasLiveRunning"
          data-testid="wf-viz-trace-live-indicator"
          class="block size-[7px] shrink-0 [transform:translateZ(0)]"
          aria-hidden="true"
        >
          <!-- translateZ(0) 与 animate-spin 分层：同元素时 keyframes 隐式 from = translateZ(0)，
               插值到 rotate(360deg) 两端同为单位矩阵 → 不转（分支审查 business-logic 探针实测） -->
          <span class="block size-full animate-spin rounded-full border-[1.5px] border-accent" />
        </span>
      </span>
      <span>{{ t('panel.workflowViz.traceColStarted') }}</span>
      <span class="text-right">{{ t('panel.workflowViz.traceColDuration') }}</span>
      <span class="text-right">{{ t('panel.workflowViz.traceColTokens') }}</span>
      <span>{{ t('panel.workflowViz.traceColResult') }}</span>
    </div>
    <!-- 空态（StateBlock compact 档，方案 C G8） -->
    <EmptyState
      v-if="calls.length === 0"
      :icon="Users"
      :title="t('panel.workflowViz.traceEmpty')"
      variant="compact"
      test-id="wf-viz-trace-empty"
    />
    <!-- 数据行 -->
    <div
      v-for="row of rows"
      :key="row.call.id"
      class="grid select-none items-center gap-x-2 px-2 py-[4px] cursor-pointer border-b border-hairline text-[length:var(--text-2xs)] transition-colors hover:bg-surface-hover"
      :style="traceGridStyle"
      :class="row.call.status === 'pending' ? 'opacity-40' : ''"
      :data-testid="`wf-viz-trace-row-${row.call.id}`"
      :title="row.call.status === 'pending' ? t('panel.sideDrawer.workflowPending') : undefined"
      @click="onRowClick(row.call)"
    >
      <span class="font-mono text-neutral-dim">{{ row.call.id }}</span>
      <span class="truncate font-mono font-medium text-neutral-fg" :title="row.call.agent">{{ row.call.agent }}</span>
      <span class="truncate font-mono text-neutral-dim" :title="row.call.phase">{{ row.call.phase ?? '—' }}</span>
      <!-- attempt 列 = 当前尝试序号（与 record 帧 attempt 载荷同名同义；attempts 为失败累计，+1 得当前序号，无重试 = 1） -->
      <span class="font-mono text-neutral-dim">{{ row.call.attempts === undefined ? 1 : row.call.attempts + 1 }}</span>
      <!-- 状态：D9 派生词（retrying = 重试窗口内可见，非仅事后；stoppedInFlight = run 已
           停止的在途行——叠加停止着色不显示蓝脉冲（spinner 静态不旋转，旋转动效本身是
           「还在跑」的视觉信号），着色随 run 终局 outcome） -->
      <span class="flex items-center gap-1" :data-testid="`wf-viz-trace-status-${row.call.id}`" :data-status="row.view.status">
        <!-- [perf:animation] 2026-11 行内不再旋转：live running/retrying 行改静态 accent 点
             （「在跑」由色 + 状态词 + 表头唯一旋转指示承担），停止在途行仍落中性/失败色点。 -->
        <span class="size-1.5 shrink-0 rounded-full" :class="row.dotClass" />
        <span class="font-mono" :class="row.stoppedColorClass">{{ statusLabel(row.view.status) }}</span>
      </span>
      <span class="truncate font-mono text-neutral-dim" :title="row.call.startedAt">{{ formatTime(row.call.startedAt) }}</span>
      <span class="text-right font-mono text-neutral-dim">{{ formatCallDuration(row.call) }}</span>
      <span class="text-right font-mono text-neutral-dim">{{ formatCallTokens(row.call) }}</span>
      <span class="truncate" :class="row.call.status === 'failed' ? 'text-danger' : 'text-neutral-faint'" :title="row.call.error">
        {{ row.call.error ?? '—' }}
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Users } from '@lucide/vue'
import { EmptyState } from '@taiji/ui'
import { deriveCallView } from '../gantt-segments'
import type { WorkflowAgentCall, WorkflowRunStatus, WorkflowRunOutcome } from '@taiji/shared'
import { formatTokens } from '@/lib/token-format'
import { formatCompactDuration, MS_PER_SECOND } from '@/lib/duration-format'
import { useToast } from '@/composables/useToast'

const props = defineProps<{
  /** 实例列表（workflow tab = 全部 agentCalls；phase tab = 本 phase 归属实例）。 */
  calls: WorkflowAgentCall[]
  /** run 派生视图状态（D9 stoppedInFlight 与 retrying 派生的 run 级输入）。 */
  runStatus: WorkflowRunStatus
  /** run 终局形态（停止着色映射输入；可缺省 = 未终局/旧派生视图）。 */
  runOutcome?: WorkflowRunOutcome
}>()

const emit = defineEmits<{
  openAgent: [call: WorkflowAgentCall]
}>()

const { t } = useI18n()
const { info: toastInfo } = useToast()

/**
 * 网格列宽单源（列头行与数据行共用同一 grid 模板——两处漂移即错位）：
 * # / agent(弹性) / phase / attempt / 状态 / 起止 / 耗时 / token / 结果(弹性)。
 */
const TRACE_GRID_TEMPLATE =
  '2.5rem minmax(6rem,1.2fr) minmax(4rem,0.8fr) 3.5rem 5.5rem 4.5rem 4rem 4.5rem minmax(4rem,1fr)'

/** 列头/数据行共用的动态网格样式（列宽模板 Tailwind 无法表达，:style 内联注入） */
const traceGridStyle = { gridTemplateColumns: TRACE_GRID_TEMPLATE }

interface TraceRow {
  call: WorkflowAgentCall
  view: ReturnType<typeof deriveCallView>
  isLiveRunning: boolean
  dotClass: string
  stoppedColorClass: string
}

/**
 * 停止着色映射（D9 口径）：failed → 失败色系（退役词经 default 臂同落失败族）；done/cancelled/
 * partially_succeeded/undefined → 中性停止色；interrupted（暂停态，无 outcome）→
 * 中性停止色。非停止在途 = accent 蓝脉冲（不叠加）。
 * [subagent-observability §3.3.8] partially_succeeded 是 run 级聚合形态（成员交付债
 * 结算集合的派生物，run 级 outcome 五值之一，本表 :run-outcome 输入即 run.outcome）：
 * 本表着色对象是 call 级行，run 级部分成功不是该行的失败形态，落中性档。该输入可达——
 * run 已终局而成员行无 settled 帧时投影保持 running（stoppedInFlight 判据只看
 * runStatus + call.status），着色输入即 run 级 outcome。
 */
function stoppedColorOf(runStatus: WorkflowRunStatus, outcome: WorkflowRunOutcome | undefined): string {
  if (runStatus === 'interrupted') return 'text-neutral-mid'
  switch (outcome) {
    case 'failed':
      return 'text-danger'
    case 'done':
    case 'cancelled':
    case 'partially_succeeded':
    case undefined:
      return 'text-neutral-mid'
    default:
      // 退役词形态防御兜底：落失败族（D9 口径 failed/time_limited → 失败色系）
      return 'text-danger'
  }
}

/**
 * 派生态 → 状态点着色（[perf:animation] 2026-11 起全部状态都落 dot：活态 running/retrying
 * 用 accent 点（旋转收敛到表头唯一指示），停止在途用中性/失败色点。cancelled（run 终局
 * 收尾在途成员，§3.3.8）= 中性档，与 pending 同灰系（D9 中性灰先例）。
 */
const STATUS_DOT_CLASS: Record<Exclude<TraceRow['view']['status'], 'running' | 'retrying'>, string> = {
  done: 'bg-success',
  failed: 'bg-danger',
  cancelled: 'bg-neutral-dim opacity-40',
  pending: 'bg-neutral-dim opacity-40',
}

const rows = computed<TraceRow[]>(() =>
  props.calls.map((call) => {
    const view = deriveCallView(call, props.runStatus)
    const stoppedColor = view.stoppedInFlight ? stoppedColorOf(props.runStatus, props.runOutcome) : ''
    const status = view.status
    // 活态 = 状态在跑 **且** run 本身未终局：run 停止后在途成员（stoppedInFlight）虽投影仍 running，
    // 但已不会有任何帧推进——若仍计入，表头唯一旋转指示会在已停止的 run 上永转（分支审查
    // data-governance S5 补断言时发现，属「无终点等待态」同族）。
    const isLiveRunning = (status === 'running' || status === 'retrying') && !view.stoppedInFlight
    // [perf:animation] 活态行改静态 accent 点（原为 '' 表示「走 Loader2 旋转分支」，旋转现收敛到表头）。
    // 停止在途行（run 已终局、成员行仍 running/retrying）沿用 D9 着色：失败系 danger / 其余中性——
    // 这两档状态不在 STATUS_DOT_CLASS 内（该表只登记终态词），故此处单独给色不走查表。
    const stoppedInFlightDotClass = stoppedColor === 'text-danger' ? 'bg-danger opacity-90' : 'bg-neutral-dim opacity-70'
    // 三档互斥：① 活态（run 进行中的 running/retrying）accent 点；② 停止在途（run 已终局、成员行
    // 仍投影 running/retrying）按 D9 着色；③ 已终态行查表——STATUS_DOT_CLASS 只登记终态词，
    // running/retrying 不在表内，此处经 isLiveRunning/stoppedInFlight 两道排除后收窄类型。
    const isRunningLike = status === 'running' || status === 'retrying'
    const settledDotClass = isRunningLike ? stoppedInFlightDotClass : STATUS_DOT_CLASS[status]
    const dotClass = isLiveRunning ? 'bg-accent' : view.stoppedInFlight ? stoppedInFlightDotClass : settledDotClass
    return { call, view, isLiveRunning, dotClass, stoppedColorClass: stoppedColor }
  }),
)

/** 是否存在活态行（表头唯一旋转指示的显示判据；无活态 = 零旋转） */
const hasLiveRunning = computed(() => rows.value.some((row) => row.isLiveRunning))

/** 状态文案（D9 派生词表；停止叠加的语义说明由 title 承载——列宽有限不折行）。 */
function statusLabel(status: TraceRow['view']['status']): string {
  switch (status) {
    case 'pending': return t('panel.sideDrawer.workflowPending')
    case 'running': return t('panel.sideDrawer.workflowRunning')
    case 'retrying': return t('panel.workflowViz.statusRetrying')
    case 'done': return t('panel.workflowViz.statusDone')
    case 'failed': return t('panel.workflowViz.statusFailed')
    case 'cancelled': return t('panel.workflowViz.statusCancelled')
    default: {
      const exhaustive: never = status
      throw new Error(`unreachable derived status: ${String(exhaustive)}`)
    }
  }
}

/** 起止列：startedAt ISO → HH:mm:ss（title 全文 ISO；完成时刻语义并入耗时列，不双列）。 */
function formatTime(iso: string | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

/** 耗时列：durationMs；running call 无 duration → '—'（已执行时长槽归 header 面，不双轨）。 */
function formatCallDuration(call: WorkflowAgentCall): string {
  if (call.durationMs === undefined) return '—'
  return formatCompactDuration(Math.floor(call.durationMs / MS_PER_SECOND), { hours: false })
}

/** token 列 = input+output 单列总量（增量表裁决：分项数据进协议、展示单列）。 */
function formatCallTokens(call: WorkflowAgentCall): string {
  const total = (call.inputTokens ?? 0) + (call.outputTokens ?? 0)
  return total > 0 ? formatTokens(total, 'tokens') : '—'
}

/**
 * 行点击 → openAgent；pending / sessionId 与 memberSubagentId 双缺失行不再静默——守卫处
 * toast 反馈（原静默 no-op 曾让「点了没反应」无从归因）。守卫口径与 Host/右栏容器
 * 一致（B8 未归属实例可进对话：仅无 sessionId 但有 memberSubagentId 的成员——fold 关联
 * 帧透传——可进对话，不再被单看 sessionId 拦截）。可开时宿主容器 openAgentCall 同款
 * 守卫二次兜底。
 */
function onRowClick(call: WorkflowAgentCall): void {
  if (call.status === 'pending') {
    toastInfo(t('panel.workflowViz.agentCallPendingHint'))
    return
  }
  if (!call.sessionId && !call.memberSubagentId) {
    toastInfo(t('panel.workflowViz.agentCallNoSessionHint'))
    return
  }
  emit('openAgent', call)
}
</script>

