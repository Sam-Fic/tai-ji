<!--
  WorkflowVizOverlay —— workflow 内容浮层（workflow-visualization 设计 §3.1-1/2，
  U4 单元；display-containers W2 起为 OverlayShell 内的内容层）。SearchModal 范式参照
  新写（D8：它是搜索功能组件、无 slot，不做组件级复用——只参照其「close 后不再调度
  查询」的资源清理手法）。

  结构与分层（display-containers §6.5/§7.3）：面板 + 遮罩 + 两通道关闭（点遮罩 /
  按钮）+ Tab 焦点陷阱注册 + IME 检查 + 焦点契约（打开 focus 面板 / 关闭回 composer）
  全部归 OverlayShell；本组件是挂进壳标题栏 slot 与 body 的 workflow 内容层。
  header 三态（scheduler 整合一级 tab，2026-10-06 用户裁决；canvas 画布 tab，
  problem-solve-canvas §3.1(3)；容器扩展点统一 §7.3 三段标题/内容分支改注册表派生——
  段集与元数据单点 core/domain/overlay 的 content-slots（deriveOverlayTabSegments），
  runs 保留显式内置分支不做 v-else 兜底）：tab=runs = 六元素行
  （图标 + workflow 名 + slug + 状态 pill + errorCode + 已用时长，关闭钮归壳不计入
  元素数；v5 终裁参数信息不进 header——workflow-overlay-refine D2）；tab=scheduler =
  Clock + 定时任务标题；tab=canvas = 画布图标 + 画布标题（run 元素整体让位，同
  scheduler 形态）。body 顶部一级 tab 条（TraceViewToggle 分段范式；「运行」tab
  按 run 缺省禁用——scheduler 直达打开本浮层可以没有 run 数据），tab=runs 时 body
  纵向两段（workflow-overlay-refine D1，份额 1.6:1）：上区 DAG（WorkflowVizCanvas
  画布 / DAG 不可得降级列表 / 解析中 / 未匹配实例分组 + 左下角 D4 状态图例（仅画布
  就绪时在场，dot 类与节点同源 dag/tone.ts、pointer-events-none 不拦截画布交互），
  全宽）+ 下区 dock（slot——U5 多级 tab 面板填充位，全宽）；tab=canvas 时 body 已挂
  CanvasPane 真实组件（挂载分支归 u-canvas-pane，defineAsyncComponent 异步导入与壳主
  chunk 解耦，canvasId 读 core 开合态单例、空载荷不挂载——本单元提供 tab 壳与开合态）；
  tab=scheduler 时 body =
  ViewHost（消费 scheduler-manager 插件推树，viewId 单源 SCHEDULER_MODAL_VIEW_ID；
  树未到 empty=hidden 零 DOM）。tab 是受控 prop
  （SSOT 在控制器 workflow-viz-overlay.ts，Host 透传 + update:tab 写回），壳纯展示
  不持有开合态。

  **ESC 不在本壳链路监听**（display-containers §6.7 唯一属主 = 栈序编排器）：关闭通道
  只有两路（点遮罩 / 右上关闭按钮，均走 OverlayShell 的 close 事件 → 本层 close() 上抛）。

  单例语义：壳自身无实例状态残留——「开新 run 切内容」由挂载方保持单实例并切换
  props（run/skeleton）。D10 回落：本壳**不内置** Guard——Guard（WorkflowVizOverlayGuard）
  由挂载方包在壳外（errorCaptured 只捕获后代错误，壳自身 render 帧的错误只有父层能捕）；
  壳经 emits 暴露回落链所需语义（close），fallback 动作序列的接线归 U6（WorkflowVizOverlayHost）。

  数据边界（u4 与 u5 的派生单处分工）：已用时长（elapsedMs，含 D9 中断停走口径）
  为已派生输入——单点实现在 workflowStore（deriveWorkflowRunElapsedMs），本壳纯展示
  不自行判定；骨架不可得的降级形态（原因码提示）在本壳实现（上区行为）。

  纵向份额（D1 常量口径）：上区 flex-[1.6] / 下区 flex-1 = 61.5% / 38.5%（分母 =
  面板内容高）；下 dock 低于最小可用高度时 dock 内部滚动（overflow-y-auto 既有链），
  不压缩 DAG 区份额。未匹配实例分组 max-h-[35%] 的分母随容器变为上区高度（D1
  E4 口径变更点，类值不变）。
-->
<template>
  <OverlayShell
    :open="open"
    :label="t('panel.workflowViz.overlayTitle')"
    :close-label="t('panel.workflowViz.overlayClose')"
    @close="close"
  >
    <!-- 标题栏 slot：runs = 图标 + workflow 名 + slug + 状态 pill + errorCode + 已用时长
         （关闭按钮归壳，恒在最右；D2 v5 终裁不展示 args）——runs 保留显式内置分支
         （§7.3 不做 v-else 兜底：六元素行服务 run 数据，宿主实现）。其余段（scheduler/
         canvas…）按注册表派生段渲染：icon + 文案从内置内容视图派生（段集外 tab 值零渲染），
         run 元素整体让位——run 数据不属这些内容。 -->
    <template #title>
      <template v-if="tab === 'runs'">
        <Workflow class="size-[15px] shrink-0 text-neutral-dim" aria-hidden="true" />
        <span class="min-w-0 shrink-0 font-mono text-[length:var(--text-xs)] font-semibold text-neutral-fg">{{ run?.scriptName ?? '' }}</span>
        <span
          v-if="run?.slug"
          class="shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-dim"
          data-testid="wfvz-overlay-slug"
        >{{ run.slug }}</span>
        <span
          v-if="run"
          class="inline-flex shrink-0 items-center gap-[5px] rounded-full border py-px px-2 font-mono text-[length:var(--text-3xs)] font-semibold"
          :class="pillClass"
          data-testid="wfvz-overlay-run-pill"
          :data-status="run.status"
        >
          <span class="size-1.5 rounded-full" :class="pillDotClass" />
          {{ pillLabel }}
        </span>
        <span
          v-if="run?.status === 'done' && run.errorCode"
          class="max-w-[200px] shrink-0 truncate font-mono text-[length:var(--text-3xs)] text-danger"
          data-testid="wfvz-overlay-error-code"
          :title="run.errorCode"
        >{{ run.errorCode }}</span>
        <span
          v-if="elapsedMs !== undefined"
          class="shrink-0 font-mono text-[length:var(--text-3xs)] text-neutral-mid"
          data-testid="wfvz-overlay-elapsed"
        >{{ formatDuration(elapsedMs) }}</span>
        <!-- run 级执行模型全切入口（demo 裁决归宿 = 标题栏 runs 态，与 run 元素同进退：
             scheduler/canvas 态 run 元素让位时入口随之消失；run 为 null（数据未就绪）不渲染。
             展示态/切换动作由宿主注入与承接（壳纯展示分工）。 -->
        <ModelSelectPopover
          v-if="run !== null && modelDisplay !== undefined"
          :selected="modelDisplay.label ?? ''"
          :switching="modelSwitching"
          @select="(payload) => emit('select-model', payload)"
        >
          <template #trigger>
            <PopoverTrigger as-child>
              <Button
                variant="ghost"
                class="flex shrink-0 items-center gap-1 rounded-sm px-1 font-mono text-[length:var(--text-3xs)] text-neutral-dim transition-colors hover:text-neutral-fg"
                :title="t('panel.modelSelect.switchModel')"
                data-testid="wfvz-overlay-model-trigger"
              >
                <span v-if="modelDisplay.label" class="max-w-[140px] truncate">{{ modelDisplay.label }}</span>
                <span
                  v-if="modelDisplay.overridden"
                  class="shrink-0 rounded-sm border border-[color-mix(in_oklch,var(--accent)_40%,transparent)] px-1 text-[length:var(--text-3xs)] text-accent"
                  data-testid="wfvz-overlay-model-override-badge"
                >{{ t('panel.sideDrawer.subagentOverrideBadge') }}</span>
                <ChevronDown class="size-3 shrink-0 opacity-60" />
              </Button>
            </PopoverTrigger>
          </template>
        </ModelSelectPopover>
      </template>
      <!-- 注册表派生段标题（§7.3 标题分支改派生）：icon + 文案从内置内容视图派生
           （core/domain/overlay content-slots 单点）；testid 沿用 per-segment 形态
           （wfvz-overlay-scheduler-title / -canvas-title），e2e 与单测锚点不变。 -->
      <template v-else-if="activeSegment !== null">
        <component :is="segmentIconComponent(activeSegment)" class="size-[15px] shrink-0 text-neutral-dim" aria-hidden="true" />
        <span
          class="min-w-0 shrink-0 font-mono text-[length:var(--text-xs)] font-semibold text-neutral-fg"
          :data-testid="`wfvz-overlay-${activeSegment.value}-title`"
        >{{ segmentLabel(activeSegment) }}</span>
      </template>
    </template>

    <!-- 一级 tab 条（scheduler 整合 2026-10-06；容器扩展点统一 §7.3 改注册表派生）：
         TraceViewToggle 分段范式（凹陷槽 bg-bg-input + active 浮起 bg-surface-hover solid
         hover tone，2026-10-14 全族迁移旧 bg-bg-elevated 退役）。分段元数据从内置内容视图
         派生（core/domain/overlay content-slots 单点）；禁用判据数据驱动（§6.15）：声明
         openableWithoutData=false 且当前无数据 → 灰置（runs 段既有规则的派生形态）；
         tab SSOT 在控制器（Host 受控透传），壳只上抛切换意图 -->
    <nav
      class="ml-3 mt-2 flex flex-none items-center gap-0.5 self-start rounded-md bg-bg-input p-[2px]"
      data-testid="wfvz-overlay-tabs"
      role="tablist"
    >
      <Button
        v-for="seg in tabSegments"
        :key="seg.value"
        variant="ghost"
        size="sm"
        class="h-[18px] gap-1 rounded-sm px-2.5 text-[length:var(--text-2xs)]"
        :class="tab === seg.value
          ? 'bg-surface-hover text-neutral-fg hover:bg-surface-hover'
          : 'text-neutral-dim hover:bg-transparent hover:text-neutral-fg'"
        :disabled="!seg.openableWithoutData && !segmentHasData(seg)"
        :aria-selected="tab === seg.value"
        :data-testid="`wfvz-overlay-tab-${seg.value}`"
        @click="onTabClick(seg.value)"
      >
        <component :is="seg.icon" class="size-3 shrink-0" aria-hidden="true" />
        {{ seg.label }}
      </Button>
    </nav>

      <!-- body tab=runs（显式内置分支，§7.3 不做 v-else 兜底）：上区画布（纵向主视图，全宽）
           + 下区实况面板 dock（slot），份额 1.6:1。
           [cleanup-legacy] 双层画布唯一分支：WorkflowVizCanvas（静态骨架 + 运行实例双层，
           零 unsupported 拒绝页）。旧 DAG 链（legacy run 分支 / 蓝图伴生模块 / 不支持页）
           已随旧引擎退役；骨架缺失（拉取失败/未就绪）走错误提示或加载态。
           -->
      <div v-if="tab === 'runs'" class="flex min-h-0 flex-1 flex-col">
        <aside
          class="relative flex min-h-0 flex-[1.6] flex-col"
          data-testid="wfvz-overlay-dag-pane"
        >
          <template v-if="skeleton !== null && skeleton !== undefined">
          <WorkflowVizCanvas
            :run="run ?? emptyRunView"
            :skeleton="skeleton"
            @open-agent="(call) => emit('open-agent', call)"
          />
          </template>
          <!-- 骨架不可得（journal 缺失/路径拒绝/无首帧源码/通道错误）：错误提示单点。 -->
          <div
            v-else-if="dagError"
            class="flex flex-col gap-2 overflow-y-auto p-3"
            data-testid="wfvz-overlay-dag-fallback"
          >
            <p class="text-[length:var(--text-xs)] text-neutral-fg" data-testid="wfvz-overlay-dag-error">
              {{ dagErrorLabel }}
            </p>
            <div
              class="font-mono text-[length:var(--text-3xs)] text-neutral-dim"
              data-testid="wfvz-overlay-dag-error-code"
            >
              {{ dagError.code }}
            </div>
          </div>
          <!-- 解析中 -->
          <div
            v-else
            class="flex items-center justify-center py-8 text-[length:var(--text-xs)] text-neutral-dim"
            data-testid="wfvz-overlay-dag-loading"
          >
            {{ t('panel.workflowViz.dagLoading') }}
          </div>
        </aside>

        <section class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="wfvz-overlay-live-pane">
          <slot />
        </section>
      </div>
      <!-- tab=canvas（派生段 kind 分派）：问题解决画布（problem-solve-canvas §3.1(3)）。
           CanvasPane 异步导入（defineAsyncComponent，与 workflow 壳主 chunk 解耦）；canvasId
           读 core 开合态单例（当前内容 kind='canvas' 的载荷——SSOT 在 core/domain/overlay，
           本壳纯透传）。空载荷防御：canvasId 缺席不挂载（Tab 切换瞬态无内容帧零 DOM） -->
      <template v-else-if="activeSegment !== null">
        <div
          v-if="activeSegment.kind === 'canvas'"
          class="flex min-h-0 flex-1 flex-col"
          data-testid="wfvz-overlay-canvas-pane"
        >
          <CanvasPane
            v-if="canvasPaneId"
            :key="canvasPaneId"
            :canvas-id="canvasPaneId"
            :session-id="canvasPaneSessionId"
          />
        </div>
        <!-- 派生段 scheduler：定时任务面板（viewId 单源常量 = 控制器 SCHEDULER_MODAL_VIEW_ID，
             树未到 = hidden 零 DOM，容器仍锚定内容区形态）。canvas/scheduler 渲染器分派 =
             宿主内置分支（§6.8：内置内容的开合/渲染由壳显式分支承载；runs 段的宿主渲染项
             登记（core builtinOverlayTypeViews renderer host/WorkflowVizCanvas，§6.5/U10 层 4）
             是数据面事实，渲染路径仍走本壳显式分支——登记不改变渲染分派）；
             段集外 tab 值零渲染（无 v-else 兜底，§7.3） -->
        <div
          v-else-if="activeSegment.kind === 'scheduler'"
          class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
          data-testid="wfvz-overlay-scheduler-pane"
        >
          <ViewHost :view-id="SCHEDULER_MODAL_VIEW_ID" :scope="{ kind: 'session', sessionId: schedulerSessionId ?? '' }" empty="hidden" />
        </div>
      </template>

      <!-- agent 对话流抽屉挂载位（[2026-11-08 载体裁决：抽屉属 overlay 内部——absolute
           贴壳右缘、随壳 overflow-hidden 裁剪，不再 fixed 贴视口呈「全局 drawer」观感）：
           宿主填 AgentStreamDrawer（抽屉失败边界由宿主侧 DrawerGuard 包住，不进 D10 壳
           回落链）；absolute 层不占 body 布局流 -->
      <slot name="agent-drawer" />
  </OverlayShell>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LucideIcon } from '@lucide/vue'
import { ChevronDown, Workflow } from '@lucide/vue'
import { WORKFLOW_RUN_OUTCOME_LABELS, type ProviderId, type WorkflowAgentCall, type WorkflowRunRecord } from '@taiji/shared'
import { Button } from '@/components/ui/button'
import { PopoverTrigger } from '@/components/ui/popover'
import ModelSelectPopover from '@/components/panel/ModelSelectPopover.vue'
import { ViewHost } from '@taiji/ui/extension-host'
import { useOverlayControl } from '@taiji/core/domain/overlay'
import { deriveOverlayTabSegments, type OverlayTabSegment } from '@taiji/core/domain/overlay'
import OverlayShell from './OverlayShell.vue'
import WorkflowVizCanvas from '../canvas2/WorkflowVizCanvas.vue'
import { formatDuration, segmentIconComponent, SCHEDULER_MODAL_VIEW_ID, type OverlayTab } from './workflow-viz-overlay'
import type { OverlayKind } from '@taiji/core/domain/overlay'
import type { VizSkeleton } from '../canvas2/derive-runtime-canvas'
import type { WorkflowVizDagLoadError } from './types'

// CanvasPane 异步导入（problem-solve-canvas §3.1(3)：画布主体与 workflow 壳主 chunk 解耦）
const CanvasPane = defineAsyncComponent(() => import('../../../canvas/CanvasPane.vue'))

const props = withDefaults(
  defineProps<{
    open: boolean
    /** 当前 run 记录（getWorkflows 通道；null = 数据未就绪，header 出空骨架）。 */
    run: WorkflowRunRecord | null
    /** 骨架不可得归一错误（null = 通道正常）。 */
    dagError: WorkflowVizDagLoadError | null
    /**
     * 静态骨架（workflow2 run 的 getWorkflowDag reply 附加字段，经形状守卫窄化；
     * null = 未就绪——加载态接管）。
     */
    skeleton?: VizSkeleton | null
    /** 一级 tab 展示态（受控——SSOT 在控制器 workflow-viz-overlay.ts，Host 透传；壳纯展示不持有）。 */
    tab?: OverlayTab
    /** scheduler tab 内容的所属会话（ViewHost per-session 分区键；缺省 = 取不到树走 hidden 空态）。 */
    schedulerSessionId?: string
    /**
     * 已用时长 ms（已派生输入——D9「中断停走」口径由上层单处派生函数产出；
     * 缺省不渲染时长槽，本壳不做计时派生）。
     */
    elapsedMs?: number
    /**
     * run 级执行模型展示态（[2026-10-19] 标题栏全切入口，宿主派生注入——四分支合成
     * 单处在宿主，本壳纯展示；undefined = 不渲染入口）。
     */
    modelDisplay?: { label?: string; overridden: boolean }
    /** 模型切换中（宿主持有——触发器转圈 + 禁开合，回执写状态禁乐观写）。 */
    modelSwitching?: boolean
  }>(),
  { tab: 'runs', schedulerSessionId: undefined },
)

const emit = defineEmits<{
  /** 关闭动作统一出口（右上关闭按钮 / 点遮罩走 close；ESC 由栈序编排器直接关 core 开合态，不经本壳）。 */
  close: []
  /** 双层画布实例点击上抛（宿主接 AgentStreamDrawer.openAgent）。 */
  'open-agent': [call: WorkflowAgentCall]
  /** 一级 tab 切换上抛（受控模式：tab SSOT 在控制器，Host 写回 setOverlayTab）。 */
  'update:tab': [tab: OverlayTab]
  /** run 级执行模型全切上抛（标题栏入口；切换动作/回执/switching 门在宿主）。 */
  'select-model': [payload: { modelId: string; provider: ProviderId }]
}>()

const { t } = useI18n()

// 当前 canvas 内容载荷（core 开合态单例读——本壳只在 tab==='canvas' 时消费其 canvasId
// 与归属 sessionId，D4 会话隔离：CanvasPane 按归属会话分区取数）
const { current: overlayContent } = useOverlayControl()

const canvasPaneId = computed<string>(() => {
  const cur = overlayContent.value
  return cur !== null && cur.kind === 'canvas' ? cur.payload.canvasId : ''
})

const canvasPaneSessionId = computed<string>(() => {
  const cur = overlayContent.value
  return cur !== null && cur.kind === 'canvas' ? cur.payload.sessionId : ''
})

/** 画布空视图兜底（run 记录未就绪窗口——骨架先到时画布先画静态层，实例层随记录到达）。 */
const emptyRunView = computed(() => ({ status: 'running' as const, agentCalls: [], usedTokens: 0 }))

// ── 一级 tab 条（注册表派生，容器扩展点统一 §7.3 浮层标签条行）──

// 派生段集（静态：内置内容视图不随运行时状态变化；序 = OVERLAY_REGISTRY 序 = 呈现序）。
const derivedSegments = deriveOverlayTabSegments()

/** 当前 tab 对应的派生段（null = tab 位不在派生段集——未知 tab 零渲染，无兜底）。 */
const activeSegment = computed<OverlayTabSegment | null>(() =>
  derivedSegments.find((seg) => seg.value === props.tab) ?? null)

/**
 * 段 icon 解析（§6.13 单一解析函数的浮层消费侧：resolveContributionIcon 归一化/白名单/
 * 错名 warn + 共享组件表换算——内置段 pluginId = taiji-host，contributionId = tab 位；
 * 本壳零本地映射表，未声明/错名落统一兜底）。
 */
/**
 * 段文案（§6.16④ 内置项恒走 labelKey；runs 段显式内置——workflow 注册表条目的 labelKey
 * 是浮层标题键而非 tab 标签键（条目语义 = 条目文本），runs 保留既有 tab 标签键）。
 */
function segmentLabel(seg: OverlayTabSegment): string {
  return seg.kind === 'workflow' ? t('panel.workflowViz.overlayTabRuns') : t(seg.labelKey)
}

/** tab 词条组装（文案解析 + 图标组件绑定；t() 保持 i18n 响应式）。 */
const tabSegments = computed<Array<{ value: OverlayTab; kind: OverlayKind; openableWithoutData: boolean; label: string; icon: LucideIcon }>>(() =>
  derivedSegments.map((seg) => ({
    value: seg.value,
    kind: seg.kind,
    openableWithoutData: seg.openableWithoutData,
    label: seg.kind === 'workflow' ? t('panel.workflowViz.overlayTabRuns') : t(seg.labelKey),
    icon: segmentIconComponent(seg),
  })))

/**
 * 段数据就绪判据（§6.15 可打开性的事实源）：workflow 段数据 = run 记录（无 run = 无数据）；
 * 其余内置段声明 openableWithoutData=true 恒可进（空态由内容侧承载）。
 */
function segmentHasData(seg: { kind: OverlayKind }): boolean {
  return seg.kind !== 'workflow' || props.run !== null
}

/** tab 点击（禁用判据在入口检查，不依赖浏览器对 disabled 按钮的点击抑制；§6.15 数据驱动）。 */
function onTabClick(value: OverlayTab): void {
  const seg = derivedSegments.find((s) => s.value === value)
  if (seg !== undefined && !seg.openableWithoutData && !segmentHasData(seg)) return
  emit('update:tab', value)
}


// ── 关闭通道（壳两通道：按钮/遮罩统一 close 事件上抛；ESC 归编排器）──

function close(): void {
  emit('close')
}

// ── header 状态 pill（文案单源：outcome 五值 = shared WORKFLOW_RUN_OUTCOME_LABELS；
// interrupted 复用 tray「已中断（可续跑）」词源；running/done 缺省为本域文案）──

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
 * 状态 pill 着色（Tailwind 类组：文字/边框/底色三元一致由同一分支给出——
 * border-hairline 是 extend 键、发射序在调色板色之后，与 border-accent 并存会
 * 反杀状态色，故不做「基类 + 状态覆盖」而整组条件切换）。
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

const dagErrorLabel = computed(() => {
  const err = props.dagError
  if (!err) return ''
  switch (err.code) {
    case 'legacy_format_unsupported': return t('panel.workflowViz.dagErrorLegacyFormat')
    case 'no_script_source': return t('panel.workflowViz.dagErrorNoScriptSource')
    case 'record_not_found': return t('panel.workflowViz.dagErrorRecordNotFound')
    case 'path_rejected': return t('panel.workflowViz.dagErrorPathRejected')
    case 'channel': return t('panel.workflowViz.dagErrorChannel')
    default: return err.message
  }
})

</script>

