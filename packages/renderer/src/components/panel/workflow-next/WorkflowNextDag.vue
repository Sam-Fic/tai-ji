<!--
  WorkflowNextDag —— workflow-next 运行详情 DAG 视图（D-1 拓扑列式布局，动静结合）。

  数据 = 静态蓝图（view.dag，scriptSource 一次解析产物）+ 运行实例（steps 经
  dispatchChain 逐帧精确挂接；老 run 无 dispatchChain 走 phase+名称 legacy 匹配）。
  版面骨架由静态声明推导：C1 phase 拓扑列 + 破环回边总线、C2 列内执行序、D-C 并行组
  （Promise.all）汇流总线、跨列虚节点行——运行时只挂实例永不重排。节点信息诚实：
  实例小卡不显示模型名、未结算不显示时长、<1s 显示 `<1s`、attempt>1 角标保留。

  交互：实例/有实例节点点击选中（再点或点空白取消）；选中沿静态边高亮上下游闭包；
  effect 节点同样可选中。视口 = fit/free 二态（滚轮以光标为中心缩放、空白区拖拽平移、
  切 run 重置 fit；缩放下限 0.35）；缩放监听只挂画布 svg，不劫持面板滚动。
-->
<template>
  <div
    class="relative min-h-0 flex-1 cursor-grab overflow-hidden bg-surface-2"
    :class="panning ? 'cursor-grabbing' : ''"
    data-testid="wf-next-dag"
    role="group"
    :aria-label="t('panel.workflowNext.detailDagAria')"
    :style="DAG_DOTGRID_STYLE"
  >
    <!-- 缩放工具条 -->
    <div
      class="pointer-events-auto absolute right-2 top-2 z-10 flex items-center gap-1 rounded-sm border border-hairline bg-surface px-1 py-0.5"
      data-testid="wf-next-dag-toolbar"
    >
      <Button
        variant="ghost"
        size="icon"
        class="size-[var(--ctl-h-sm)] rounded-sm text-neutral-dim hover:text-neutral-fg"
        :aria-label="t('panel.workflowNext.dagZoomOut')"
        data-testid="wf-next-dag-zoom-out"
        @click="zoomBy(ZOOM_BUTTON_FACTOR_OUT)"
      >
        <ZoomOut class="size-3" stroke-width="1.8" aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="h-[var(--ctl-h-sm)] min-w-10 rounded-sm px-1 font-mono text-[length:var(--text-xs)] text-neutral-mid hover:text-neutral-fg"
        :aria-label="t('panel.workflowNext.dagFit')"
        :title="t('panel.workflowNext.dagFit')"
        data-testid="wf-next-dag-zoom-value"
        @click="backToFit"
      >{{ zoomPercent }}%</Button>
      <Button
        variant="ghost"
        size="icon"
        class="size-[var(--ctl-h-sm)] rounded-sm text-neutral-dim hover:text-neutral-fg"
        :aria-label="t('panel.workflowNext.dagZoomIn')"
        data-testid="wf-next-dag-zoom-in"
        @click="zoomBy(ZOOM_BUTTON_FACTOR_IN)"
      >
        <ZoomIn class="size-3" stroke-width="1.8" aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="h-[var(--ctl-h-sm)] rounded-sm px-2 text-[length:var(--text-xs)] text-neutral-mid hover:text-neutral-fg"
        :aria-label="t('panel.workflowNext.dagFit')"
        data-testid="wf-next-dag-fit"
        @click="fitBothView"
      >
        {{ t('panel.workflowNext.dagFit') }}
      </Button>
    </div>

    <!-- 画布：缩放平移只作用于本 svg（滚轮 preventDefault 不出画布区域） -->
    <svg
      ref="svgRef"
      class="absolute left-0 top-0 h-full w-full select-none"
      role="img"
      :aria-label="t('panel.workflowNext.detailDagAria')"
      data-testid="wf-next-dag-svg"
      @pointerdown="wrapPointerDown"
      @pointermove="onPointerMove"
      @pointerup="wrapPointerUp"
      @lostpointercapture="wrapLostCapture"
      @wheel.prevent="onWheel"
    >
      <defs>
        <marker
          id="wf-dag-arrow"
          viewBox="0 0 10 10"
          refX="10"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto"
          markerUnits="userSpaceOnUse"
          data-testid="wf-next-dag-arrow-def"
        >
          <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
        </marker>
      </defs>
      <g
        :transform="`translate(${vp.tx},${vp.ty}) scale(${vp.k})`"
        data-testid="wf-next-dag-viewport"
      >
        <!-- phase 分区背景列（普通分区实线；纯脚本段虚线窄条竖排） -->
        <g
          v-for="c in layout.clusters"
          :key="c.phase"
          :data-wf-dag-cluster="c.phase"
          :data-script-only="c.scriptOnly ? 'true' : undefined"
          :data-testid="`wf-next-dag-cluster-${c.phase}`"
        >
          <rect
            :class="[
              'stroke-border-strong [rx:var(--radius-sm)]',
              c.scriptOnly ? 'fill-transparent [stroke-dasharray:5_4]' : 'fill-surface',
            ]"
            :x="c.x"
            :y="c.y"
            :width="c.width"
            :height="c.height"
          />
          <text
            class="fill-neutral-mid text-[length:var(--text-2xs)] font-medium tracking-[0.03em]"
            :x="c.x + CLUSTER_TITLE_INSET"
            :y="c.y + CLUSTER_TITLE_H_BASE"
            :transform="c.scriptOnly ? `rotate(90 ${c.x + 18} ${c.y + 10})` : undefined"
            :data-testid="`wf-next-dag-cluster-title-${c.phase}`"
          ><title>{{ phaseDisplayName(c.phase) }}</title>{{ c.phase === WORKFLOW_DAG_DEFAULT_PHASE ? phaseDisplayName(c.phase) : c.titleText }}</text>
          <text
            class="fill-neutral-faint text-[length:var(--text-3xs)] font-mono"
            :x="c.x + CLUSTER_TITLE_INSET"
            :y="c.y + CLUSTER_TITLE_H_BASE + CLUSTER_SUB_BASELINE_DROP"
            :transform="c.scriptOnly ? `rotate(90 ${c.x + 18} ${c.y + 10})` : undefined"
            :data-testid="`wf-next-dag-cluster-sub-${c.phase}`"
          >{{
            c.scriptOnly
              ? t('panel.workflowNext.dagClusterStageScript', { order: formatStageOrder(c.order) })
              : t('panel.workflowNext.dagClusterStageSub', { order: formatStageOrder(c.order), count: c.nodeCount })
          }}</text>
        </g>

        <!-- 边：kind 着色（sequence 灰 / dataflow 深 / conditional 中性虚线）；闭包高亮 accent。
             bus 形态主 path = 主横干线（终点落目标侧竖总线非卡片端口），不带 marker-end；
             汇入箭头由目标支段各自携带（见下方 bus-target 组）。 -->
        <path
          v-for="le in edges"
          :key="le.edge.id"
          class="fill-none"
          :class="isEdgeHighlighted(le) ? 'stroke-accent [stroke-width:1.8]' : EDGE_KIND_CLASS[le.edge.kind]"
          :d="le.d"
          :marker-end="le.shape === 'bus' ? undefined : 'url(#wf-dag-arrow)'"
          :data-testid="`wf-next-dag-edge-${le.edge.id}`"
          :data-highlighted="isEdgeHighlighted(le) ? 'true' : undefined"
        />
        <!-- 汇流总线连通段（主干 = 主 path）：两侧竖总线 + 源支段（中性，随高亮变色）；
             目标支段单独组带 marker-end（箭头落在目标左端口）。 -->
        <path
          v-for="(seg, si) in neutralBusSegments"
          :key="`bus-neutral-${si}`"
          class="fill-none"
          :class="seg.highlighted ? 'stroke-accent [stroke-width:1.8]' : 'stroke-neutral-faint [stroke-width:1.2]'"
          :d="seg.d"
          :data-highlighted="seg.highlighted ? 'true' : undefined"
          :data-testid="`wf-next-dag-bus-neutral-${si}`"
        />
        <!-- 目标支段：终点 = 目标左端口，各自带 marker-end 箭头（一眼看出汇入哪张卡） -->
        <path
          v-for="(seg, ti) in targetBusSegments"
          :key="`bus-target-${ti}`"
          class="fill-none"
          :class="seg.highlighted ? 'stroke-accent [stroke-width:1.8]' : EDGE_KIND_CLASS[seg.kind]"
          :d="seg.d"
          marker-end="url(#wf-dag-arrow)"
          :data-highlighted="seg.highlighted ? 'true' : undefined"
          data-to-target="true"
          :data-testid="`wf-next-dag-bus-target-${seg.edgeId}-${seg.index}`"
        />
        <!-- 总线 ×N 徽章 -->
        <text
          v-for="le in busEdges"
          :key="`bus-${le.edge.id}`"
          class="fill-[var(--neutral-mid)] text-[length:var(--text-3xs)] font-mono"
          :x="le.labelX ?? 0"
          :y="le.labelY ?? 0"
          text-anchor="middle"
          :data-testid="`wf-next-dag-bus-badge-${le.edge.id}`"
        >×{{ le.busCount ?? 0 }}</text>
        <!-- 条件边谓词徽章 -->
        <g
          v-for="le in conditionalEdges"
          :key="`label-${le.edge.id}`"
          :data-testid="`wf-next-dag-edge-label-${le.edge.id}`"
        >
          <title>{{ le.edge.predicate }}</title>
          <rect
            class="fill-[var(--surface)] stroke-[var(--border-strong)] [rx:3]"
            :x="(le.labelX ?? 0) - badgeWidth(le.edge.predicate) / HALF"
            :y="(le.labelY ?? 0) - PREDICATE_BADGE_H + TEXT_BASELINE_DROP"
            :width="badgeWidth(le.edge.predicate)"
            :height="PREDICATE_BADGE_H"
          />
          <text
            class="fill-[var(--neutral-mid)] text-[length:var(--text-3xs)] font-mono"
            :x="le.labelX ?? 0"
            :y="le.labelY ?? 0"
            text-anchor="middle"
          >{{ truncate(le.edge.predicate ?? '', PREDICATE_MAX_CHARS) }}</text>
        </g>

        <!-- 节点卡片（per-node 边界：单节点渲染失败不挂整画布） -->
        <g
          v-for="ln in layout.nodes"
          :key="ln.key"
          :transform="`translate(${ln.x},${ln.y})`"
          :data-wf-dag-node="ln.node.id"
          :data-wf-dag-key="ln.key"
          :data-wf-dag-phase="ln.node.phase"
          :data-selected="isNodeSelected(ln) ? 'true' : undefined"
          :data-testid="`wf-next-dag-node-${ln.node.id}`"
        >
          <WorkflowDagNodeCard
            :node="ln.node"
            :status="nodeState(ln)"
            :stop-tone="stopTone"
            :instances="nodeInstances(ln)"
          />
        </g>
      </g>
    </svg>

    <!-- 零调用点 run（纯门禁脚本）：空画布 + 居中摘要提示 -->
    <div
      v-if="isEmptyDag"
      class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1"
      data-testid="wf-next-dag-empty"
    >
      <p class="text-[length:var(--text-xs)] text-neutral-mid">{{ t('panel.workflowNext.dagNoCallPoints') }}</p>
      <p class="text-[length:var(--text-3xs)] text-neutral-dim">{{ t('panel.workflowNext.dagNoCallPointsHint') }}</p>
    </div>

    <!-- free 态右下角「回到全景」；fit 态该位置为操作提示角标 -->
    <Button
      v-if="viewMode === 'free'"
      variant="secondary"
      size="dense"
      class="absolute bottom-2 right-3 h-6 gap-1 rounded-sm px-2 text-[length:var(--text-2xs)]"
      data-testid="wf-next-dag-back-to-fit"
      @click="backToFit"
    >{{ t('panel.workflowNext.dagBackToFit') }}</Button>
    <span
      v-else
      class="pointer-events-none absolute bottom-2 right-3 text-[length:var(--text-3xs)] text-neutral-faint"
      data-testid="wf-next-dag-hint"
    >{{ t('panel.workflowNext.dagZoomHint') }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ZoomIn, ZoomOut } from '@lucide/vue'
import type { RunStatus, WorkflowDagEdgeKind, WorkflowDagNode, WorkflowInstanceAttribution, WorkflowStaticDag, WorkflowStepView } from '@taiji/shared/workflow-next'
import { WORKFLOW_DAG_DEFAULT_PHASE } from '@taiji/shared/workflow-next'
import { Button } from '@/components/ui/button'
import {
  instanceZoneHeight, layoutDag, PREDICATE_MAX_CHARS, predicateBadgeWidth,
  ZOOM_MIN, type DagLayout,
} from './dag/layout'
import { layoutEdges, type DagLayoutEdge } from './dag/layout-edges'
import { busNeutralSegments, busTargetSegments } from './dag/bus-segment-view'
import { deriveDisplayDag, materializeAttribution } from './dag/instance-model'
import { useDagViewport, ZOOM_MAX } from './dag/use-dag-viewport'
import WorkflowDagNodeCard from './dag/WorkflowDagNodeCard.vue'

const props = defineProps<{
  /** 静态蓝图（view.dag；解析失败缺席时父层不挂本组件）。 */
  dag: WorkflowStaticDag
  /** 运行实例（view.steps；dispatchChain 精确挂接 / legacy 名称匹配）。 */
  steps: readonly WorkflowStepView[]
  /** run 级状态（终局 run 的零实例节点淡化 skipped）。 */
  runStatus: RunStatus
  /** 选中实例键（`${stepIndex}:${attempt}`；null = 无选中）。 */
  selectedKey?: string | null
  /**
   * runtime view-ready 实例归属（view.instanceAttribution；S-1-3：匹配只在 runtime 算，
   * 此处只消费。缺席 = 视图未携带（旧视图形状），按零挂接渲染不猜匹配）。
   */
  instanceAttribution?: WorkflowInstanceAttribution | null
}>()

const emit = defineEmits<{
  /** 点击上抛：实例/有实例节点 = 末位实例；空白/零实例节点 = null（取消选中）。 */
  select: [step: WorkflowStepView | null]
}>()

const { t } = useI18n()

/** 边 kind → Tailwind 着色类（每分支给全 stroke 色——同名工具类并存时胜负取决于发射序）。 */
const EDGE_KIND_CLASS: Record<WorkflowDagEdgeKind, string> = {
  sequence: 'stroke-neutral-faint [stroke-width:1.2]',
  dataflow: 'stroke-neutral-ico [stroke-width:1.3]',
  conditional: 'stroke-neutral-dim [stroke-width:1.2] [stroke-dasharray:5_4]',
}

/** 画布点阵背景（行内 style——radial-gradient 含逗号的任意值类挂 JIT 生成风险）。 */
const DAG_DOTGRID_STYLE = {
  backgroundImage: 'radial-gradient(circle at 1px 1px, color-mix(in oklch, var(--neutral-fg) 9%, transparent) 1px, transparent 0)',
  backgroundSize: '18px 18px',
} as const
const CLUSTER_TITLE_INSET = 12
const CLUSTER_TITLE_H_BASE = 20
/** 分区副标题与分区标题的基线落差（px）。 */
const CLUSTER_SUB_BASELINE_DROP = 14
/** 谓词徽章高（px）。 */
const PREDICATE_BADGE_H = 14
/** 文字基线到徽章底边的下伸量（px）。 */
const TEXT_BASELINE_DROP = 3
/** 取半除数。 */
const HALF = 2
/** 工具条缩放按钮的倍率（放大 / 缩小）。 */
const ZOOM_BUTTON_FACTOR_IN = 1.15
const ZOOM_BUTTON_FACTOR_OUT = 1 / ZOOM_BUTTON_FACTOR_IN
/** 缩放百分比换算基数（k → %）。 */
const PERCENT_SCALE = 100
/** 分区展示序号补零位数（「执行段 01」两位序）。 */
const STAGE_ORDER_PAD = 2

// ── 静态蓝图 × 运行实例 → 展示派生（单处派生链：wire 归属消费 → displayDag → layout → edges）──

const matchResult = computed(() => materializeAttribution(props.instanceAttribution, props.steps))
const display = computed(() => deriveDisplayDag(props.dag, matchResult.value))

/** 节点实例卡区高度表（展示键 → zoneH；复制节点按分区副本各自实例数增高）。 */
const instanceZones = computed(() => {
  const zones = new Map<string, number>()
  for (const [key, list] of display.value.instancesByNode) {
    zones.set(key, instanceZoneHeight(list.length))
  }
  return zones
})

/** 最早实例 stepIndex 序（展示键 → min stepIndex）——C2 列内执行序的约束源。 */
const instanceOrder = computed(() => {
  const m = new Map<string, number>()
  for (const [key, list] of display.value.instancesByNode) {
    let min = Number.POSITIVE_INFINITY
    for (const s of list) min = Math.min(min, s.stepIndex)
    if (Number.isFinite(min)) m.set(key, min)
  }
  return m
})

const layout = computed<DagLayout>(() => layoutDag(display.value.dag, instanceZones.value, instanceOrder.value))
const edges = computed(() => layoutEdges(display.value.dag, layout.value))
const busEdges = computed(() => edges.value.filter((le) => le.shape === 'bus'))
const conditionalEdges = computed(() => edges.value.filter((le) => le.edge.kind === 'conditional' && le.edge.predicate))
const isEmptyDag = computed(() => display.value.dag.nodes.length === 0)

/** 实例步骤键（`${stepIndex}:${attempt}`）→ 展示键（选中态反查用）。 */
const stepKeyToDisplayKey = computed(() => {
  const m = new Map<string, string>()
  for (const [key, list] of display.value.instancesByNode) {
    for (const s of list) m.set(`${s.stepIndex}:${s.attempt}`, key)
  }
  return m
})

const selectedDisplayKey = computed(() =>
  props.selectedKey ? (stepKeyToDisplayKey.value.get(props.selectedKey) ?? null) : null,
)

/** 展示键 → 节点（选中实例反查静态节点 id）。 */
const nodeByDisplayKey = computed(() => {
  const m = new Map<string, WorkflowDagNode>()
  for (const ln of layout.value.nodes) m.set(ln.key, ln.node)
  return m
})

/**
 * 选中节点的上下游闭包边集：沿静态边 BFS（双向），bus 族被收编边命中时高亮其主边
 * （几何由主边承载）。非只亮直接一条——依赖链归因一眼可读。
 */
const highlightEdgeIds = computed<Set<string>>(() => {
  const out = new Set<string>()
  const selectedKey = selectedDisplayKey.value
  if (selectedKey === null) return out
  const node = nodeByDisplayKey.value.get(selectedKey)
  if (node === undefined) return out
  const dag = display.value.dag
  const absorbedBy = new Map<string, string>()
  for (const le of edges.value) {
    for (const id of le.absorbedEdgeIds ?? []) absorbedBy.set(id, le.edge.id)
  }
  const forward = new Map<string, Array<{ to: string; edgeId: string }>>()
  const backward = new Map<string, Array<{ to: string; edgeId: string }>>()
  for (const e of dag.edges) {
    const target = absorbedBy.get(e.id) ?? e.id
    pushAdjacency(forward, e.from, e.to, target)
    pushAdjacency(backward, e.to, e.from, target)
  }
  const visited = new Set<string>([node.id])
  const queue = [node.id]
  while (queue.length > 0) {
    const cur = queue.shift() as string
    for (const next of [...(forward.get(cur) ?? []), ...(backward.get(cur) ?? [])]) {
      out.add(next.edgeId)
      if (!visited.has(next.to)) {
        visited.add(next.to)
        queue.push(next.to)
      }
    }
  }
  return out
})

/** 邻接表追加（缺桶建桶）。 */
function pushAdjacency(
  m: Map<string, Array<{ to: string; edgeId: string }>>,
  from: string,
  to: string,
  edgeId: string,
): void {
  const list = m.get(from)
  if (list !== undefined) list.push({ to, edgeId })
  else m.set(from, [{ to, edgeId }])
}

function isEdgeHighlighted(le: DagLayoutEdge): boolean {
  return highlightEdgeIds.value.has(le.edge.id) || (le.absorbedEdgeIds ?? []).some((id) => highlightEdgeIds.value.has(id))
}

// ── 节点状态与实例查找 ──

const runTerminal = computed(() => props.runStatus !== 'running' && props.runStatus !== 'interrupted')

/** 节点状态：run 终局后零实例 = skipped（淡化虚线）；其余 pending（状态语义归实例小卡）。 */
function nodeState(ln: { key: string }): 'pending' | 'skipped' {
  return runTerminal.value && !display.value.instancesByNode.has(ln.key) ? 'skipped' : 'pending'
}

function nodeInstances(ln: { key: string }): WorkflowStepView[] | undefined {
  return display.value.instancesByNode.get(ln.key)
}

function isNodeSelected(ln: { key: string }): boolean {
  return selectedDisplayKey.value === ln.key
}

/** run 停止叠加（D9 两档只属于「被停止的 run」——正常完成与运行中无叠加）。 */
const stopTone = computed<'neutral' | 'failed' | null>(() => {
  if (props.runStatus === 'running' || props.runStatus === 'completed') return null
  return props.runStatus === 'failed' ? 'failed' : 'neutral'
})

// ── 视口（fit/free 状态机与 pan/zoom 手势单源在 use-dag-viewport）──

const panning = ref(false)

function wrapPointerDown(e: PointerEvent): void {
  panning.value = true
  onPointerDown(e)
}
function wrapPointerUp(): void {
  panning.value = false
  onPointerUp()
}
function wrapLostCapture(): void {
  panning.value = false
  onLostPointerCapture()
}

const {
  svgRef, vp, viewMode, backToFit, fitBothView,
  onPointerDown, onPointerMove, onPointerUp, onLostPointerCapture, onWheel,
} = useDagViewport({
  contentSize: () => ({ width: layout.value.width, height: layout.value.height }),
  runSignature: () => props.dag.nodes.map((n) => n.id).join('\u0000'),
  onCanvasClick: routeClick,
})

/** 工具条缩放（围绕视口中心；等比 clamp 到 [ZOOM_MIN, ZOOM_MAX]）。 */
function zoomBy(factor: number): void {
  // 手动按钮缩放同属用户接管：切 free 防 RO resize 把缩放值重 fit 冲掉
  viewMode.value = 'free'
  const rect = svgRef.value?.getBoundingClientRect()
  const cx = (rect?.width ?? 0) / HALF
  const cy = (rect?.height ?? 0) / HALF
  const k2 = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, vp.k * factor))
  if (k2 === vp.k) return
  vp.tx = cx - (cx - vp.tx) * (k2 / vp.k)
  vp.ty = cy - (cy - vp.ty) * (k2 / vp.k)
  vp.k = k2
}

const zoomPercent = computed(() => Math.round(vp.k * PERCENT_SCALE))

/**
 * 点击路由：实例小卡 = 选中该实例；调用点卡片 = 末位实例（「点抽象名看最近一次」）；
 * 零实例节点 / 分区 / 空白 = 取消选中。再点同一实例由父层 toggle 取消。
 */
function routeClick(target: EventTarget | null): void {
  const el = target as Element | null
  if (!el || typeof el.closest !== 'function') return
  const instanceEl = el.closest('[data-wf-dag-instance]')
  if (instanceEl !== null) {
    const stepIndex = Number(instanceEl.getAttribute('data-wf-dag-instance'))
    const step = props.steps.find((s) => s.stepIndex === stepIndex)
    emit('select', step ?? null)
    return
  }
  const nodeEl = el.closest('[data-wf-dag-node]')
  if (nodeEl !== null) {
    // 优先按展示键精确反查本副本（复制节点多副本共享 node.id，按 id 反查会恒中第一副本）
    const keyAttr = nodeEl.getAttribute('data-wf-dag-key')
    const id = nodeEl.getAttribute('data-wf-dag-node') ?? ''
    const key = keyAttr ?? layout.value.nodes.find((ln) => ln.node.id === id)?.key
    const instances = key !== undefined ? (display.value.instancesByNode.get(key) ?? []) : []
    const last = instances[instances.length - 1]
    emit('select', last ?? null)
    return
  }
  emit('select', null)
}

const neutralBusSegments = computed(() => busNeutralSegments(edges.value, highlightEdgeIds.value))
const targetBusSegments = computed(() => busTargetSegments(edges.value, highlightEdgeIds.value))

/** 谓词徽章宽（空谓词按 0 宽；单源 layout.predicateBadgeWidth）。 */
function badgeWidth(predicate: string | undefined): number {
  return predicate === undefined ? 0 : predicateBadgeWidth(predicate)
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 分区完整名展示（内部缺省桶常量不裸显——UI 标题与悬停 title 统一走 i18n 文案）。 */
function phaseDisplayName(phase: string): string {
  return phase === WORKFLOW_DAG_DEFAULT_PHASE ? t('panel.workflowNext.dagDefaultPhase') : phase
}

/** 分区展示序号格式化（1 → '01'）。 */
function formatStageOrder(order: number): string {
  return String(order).padStart(STAGE_ORDER_PAD, '0')
}
</script>
