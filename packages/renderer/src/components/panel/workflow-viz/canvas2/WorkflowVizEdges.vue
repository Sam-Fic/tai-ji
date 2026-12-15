<template>
  <!--
    WorkflowVizEdges —— canvas2 SVG 连线几何层（demo 几何契约移植，branch-canvas2 A2）。
    测量画布滚动内容包裹层内的列/卡盒 → deriveCanvasEdges 派生拓扑 → routeEdges 纯函数
    路由 → 绝对定位 SVG 覆盖层画边（pointer-events-none，不拦卡面交互；卡为后续兄弟
    节点自然叠于其上）。边语义见 derive-canvas-edges 头注释；几何规则 = edge-geometry
    （R-S1 虚节点行 / R-B1 汇流总线 / R-B2 回边通道，移植自 demo 渲染器）。可见文本
    （通道标注/收敛标注经宿主泳道头）零 `*` 零 `L<行>:<列>`。
  -->
  <div
    ref="rootRef"
    class="pointer-events-none absolute inset-0"
    aria-hidden="true"
    data-testid="wfvz-edges-layer"
  >
    <svg
      v-if="size.w > 0 && size.h > 0"
      :width="size.w"
      :height="size.h"
      class="absolute left-0 top-0 overflow-visible"
      data-testid="wfvz-edges"
    >
      <!-- 回边通道标注线（虚线暖色引导，与回边横段同一 y；case 36/49） -->
      <g v-for="ch in channels" :key="`ch-${ch.y}-${ch.x1}-${ch.x2}`">
        <line
          :x1="ch.x1"
          :y1="ch.y"
          :x2="ch.x2"
          :y2="ch.y"
          class="stroke-warn opacity-60"
          stroke-width="1"
          stroke-dasharray="7 5"
          data-testid="wfvz-back-channel"
        />
        <text
          :x="ch.x2"
          :y="ch.y + 13"
          text-anchor="end"
          class="fill-neutral-faint"
          font-size="10"
          data-testid="wfvz-back-channel-label"
        >{{ ch.label }}</text>
      </g>
      <!-- 边（kind 决定色；dashed 覆盖为 muted 虚线；structure = 静态顺序 muted 实线） -->
      <path
        v-for="r in routed"
        :key="r.edge.id"
        :d="r.d"
        class="fill-none"
        stroke-width="1.5"
        :class="strokeClass(r.edge)"
        :stroke-dasharray="r.edge.dashed ? '5 4' : undefined"
        :data-kind="r.edge.kind"
        :data-span-cols="r.edge.spanCols"
        :data-structure="r.edge.structure ? 'true' : undefined"
        :data-declaration-role="r.edge.declaration?.role"
        :data-declaration-taken="r.edge.declaration !== undefined ? String(r.edge.declaration.taken) : undefined"
        data-testid="wfvz-edge"
      />
      <!-- branch 声明边标签（region label · armId；已走臂 accent、候选 muted——api.md §D
           声明拓扑合成：候选边显示 region label 与臂标签；零 * 零 L:col 契约由派生层保证） -->
      <text
        v-for="r in labeledEdges"
        :key="`dl-${r.edge.id}`"
        :x="r.labelAnchor?.x"
        :y="r.labelAnchor?.y"
        text-anchor="middle"
        dominant-baseline="middle"
        font-size="9.5"
        :class="r.edge.declaration?.taken ? 'fill-accent' : 'fill-neutral-faint'"
        :data-testid="'wfvz-edge-label'"
        :data-arm-id="r.edge.declaration?.armId"
      >{{ edgeLabelText(r.edge) }}</text>
      <!-- 汇流锚点（视觉锚：标示汇流点，R-B1） -->
      <circle
        v-for="(j, i) in junctions"
        :key="`j-${i}-${j.x}-${j.y}`"
        :cx="j.x"
        :cy="j.y"
        r="3"
        class="fill-accent"
        data-testid="wfvz-bus-junction"
      />
      <!-- 未归属分组虚线引导（case 41：仅「画布外框 → 分组框」的 muted 虚线，不连任何节点） -->
      <template v-if="unboundLead !== null">
        <path
          :d="unboundLead.d"
          class="fill-none stroke-neutral-faint"
          stroke-width="1.2"
          stroke-dasharray="5 4"
          data-testid="wfvz-unattributed-lead"
        />
        <circle
          :cx="unboundLead.anchorX"
          :cy="unboundLead.anchorY"
          r="4"
          class="fill-none stroke-neutral-faint"
          stroke-width="1.2"
          stroke-dasharray="3 3"
          data-testid="wfvz-unattributed-anchor"
        />
      </template>
    </svg>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { HALF_DIVISOR, routeEdges, type EdgeChannel, type GeoEdge, type GeoNode, type RoutedEdge } from './edge-geometry'
import { deriveCanvasEdges, nodeKey } from './derive-canvas-edges'
import type { RuntimeCanvas } from './derive-runtime-canvas'

const props = defineProps<{
  /** 画布派生产物（与宿主 WorkflowVizCanvas 同一 deriveRuntimeCanvas 实例）。 */
  canvas: RuntimeCanvas
}>()

// 测量锚点常量（demo 未归属虚线引导的画布左锚形态 + 头行中心回退偏移）
/** 待触发卡无实例行时，头行中心的回退偏移（卡顶 + 此值 ≈ 卡名行中心）。 */
const HEAD_FALLBACK_INSET = 14
/** 未归属虚线引导：画布左锚 x（demo 同款固定锚位）。 */
const UNBOUND_ANCHOR_X = 12
/** 未归属虚线引导：分组框顶到锚点纵段起点的偏移。 */
const UNBOUND_ANCHOR_Y_OFFSET = 20
/** 未归属虚线引导：锚点下方垂直下降段长度。 */
const UNBOUND_LEAD_DROP = 40
/** 未归属锚点圆心相对分组框顶的偏移。 */
const UNBOUND_DOT_OFFSET = 36

const rootRef = ref<HTMLElement | null>(null)
const size = ref<{ w: number; h: number }>({ w: 0, h: 0 })
const routed = ref<RoutedEdge[]>([])
const channels = ref<EdgeChannel[]>([])
const junctions = ref<Array<{ x: number; y: number }>>([])
const unboundLead = ref<{ d: string; anchorX: number; anchorY: number } | null>(null)

/** 边色（tone 单源与卡面状态色同语言：结构/弱化 = muted、前向/总线 = accent、回边 = warn）。
 * 声明边：已走臂实线 accent（declaration.taken → 不带 dashed 走 kind 分支），未走臂
 * dashed:true 走 muted 虚线（灰色候选）——线型语义归派生层的 dashed/taken，不另设色源。 */
function strokeClass(edge: GeoEdge): string {
  if (edge.structure) return 'stroke-neutral-dim'
  if (edge.dashed) return 'stroke-neutral-mid'
  switch (edge.kind) {
    case 'back':
      return 'stroke-warn'
    default:
      return 'stroke-accent'
  }
}

/** 带标签锚点的声明边子集（标签渲染只看声明边；其余边零文本）。 */
const labeledEdges = computed(() => routed.value.filter((r) => r.edge.declaration !== undefined && r.labelAnchor !== undefined))

/** 声明边标签文本（region label · armId——稳定 id 不改写；role 不改写文本，fork/arm/join
 * 都用同一形态，零 * 零 L:col 契约由派生层 label 保证）。 */
function edgeLabelText(edge: GeoEdge): string {
  const decl = edge.declaration
  if (decl === undefined) return ''
  return `${decl.regionLabel} · ${decl.armId}`
}

/** DOM 重测量 + 重路由（测量产物 → 纯函数路由，无第二套绑定）。 */
function recompute(): void {
  const root = rootRef.value
  const wrapper = root?.parentElement ?? null
  if (root === null || wrapper === null) return
  const origin = wrapper.getBoundingClientRect()

  const { nodes, laneBottoms } = measureNodes(wrapper, origin)

  const derivation = deriveCanvasEdges(props.canvas)
  const edges = derivation.edges.filter((e) => nodes[e.from] !== undefined && nodes[e.to] !== undefined)
  const result = routeEdges(nodes, edges, laneBottoms)
  routed.value = result.routed
  channels.value = result.routed.flatMap((r) => (r.channel !== undefined ? [r.channel] : []))
  junctions.value = result.routed.flatMap((r) => r.junctions)
  size.value = { w: wrapper.scrollWidth, h: wrapper.scrollHeight }

  unboundLead.value = unboundLeadOf(wrapper, origin)
}

/** 元素盒 → 画布坐标（相对 wrapper 原点）。 */
function boxOf(el: Element, origin: DOMRect): { x: number; y: number; w: number; h: number } {
  const r = el.getBoundingClientRect()
  return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height }
}

/** [recompute 拆分] 节点几何测量：cycle section × 列（occurrenceIndex）× 卡（callSiteId）→ 查表键。 */
function measureNodes(
  wrapper: HTMLElement,
  origin: DOMRect,
): { nodes: Record<string, GeoNode>; laneBottoms: Record<number, number> } {
  const nodes: Record<string, GeoNode> = {}
  const laneBottoms: Record<number, number> = {}
  for (const section of Array.from(wrapper.querySelectorAll('section[data-testid^="wfvz-cycle-"]'))) {
    const m = /^wfvz-cycle-(\d+)$/.exec(section.getAttribute('data-testid') ?? '')
    if (m === null) continue
    measureCycleColumns(section, Number(m[1]), origin, nodes, laneBottoms)
  }
  return { nodes, laneBottoms }
}

/** [measureNodes 拆分] 单 cycle section 内逐列逐卡测量。 */
function measureCycleColumns(
  section: Element,
  cycleIndex: number,
  origin: DOMRect,
  nodes: Record<string, GeoNode>,
  laneBottoms: Record<number, number>,
): void {
  for (const col of Array.from(section.querySelectorAll('[data-occurrence-index]'))) {
    const occ = Number(col.getAttribute('data-occurrence-index'))
    for (const card of Array.from(col.querySelectorAll('[data-testid^="wfvz-card-"][data-call-site-id]'))) {
      measureCard(card, occ, cycleIndex, origin, nodes, laneBottoms)
    }
  }
}

/** [measureNodes 拆分] 单卡 → GeoNode（siteId 非有限跳过；title 实测头线，实例行实测中线）。 */
function measureCard(
  card: Element,
  occ: number,
  cycleIndex: number,
  origin: DOMRect,
  nodes: Record<string, GeoNode>,
  laneBottoms: Record<number, number>,
): void {
  const siteId = Number(card.getAttribute('data-call-site-id'))
  if (!Number.isFinite(occ) || !Number.isFinite(siteId)) return
  const box = boxOf(card, origin)
  const headY = cardHeadYOf(card, box, origin)
  const memberRows = cardMemberRowsOf(card, origin)
  const node: GeoNode = {
    key: nodeKey(cycleIndex, occ, siteId),
    ...box,
    headY,
    memberRows: memberRows.length > 0 ? memberRows : [headY],
    loopNest: Number(card.getAttribute('data-loop-nest') ?? 0) || 0,
    pending: card.getAttribute('data-pending') === 'true',
  }
  nodes[node.key] = node
  laneBottoms[cycleIndex] = Math.max(laneBottoms[cycleIndex] ?? 0, box.y + box.h)
}

/** [measureCard 拆分] 头线 y（title 元素实测垂直中点；缺失回退盒顶 + 兜底 inset）。 */
function cardHeadYOf(
  card: Element,
  box: { x: number; y: number; w: number; h: number },
  origin: DOMRect,
): number {
  const title = card.querySelector('[data-testid="wfvz-card-title"]')
  const titleBox = title !== null ? title.getBoundingClientRect() : null
  return titleBox !== null ? titleBox.top - origin.top + titleBox.height / HALF_DIVISOR : box.y + HEAD_FALLBACK_INSET
}

/** [measureCard 拆分] 实例行中线 y 列表（逐行实测）。 */
function cardMemberRowsOf(card: Element, origin: DOMRect): number[] {
  return (Array.from(card.querySelectorAll('[data-testid^="wfvz-instance-"]')) as Element[]).map((row) => {
    const r = row.getBoundingClientRect()
    return r.top - origin.top + r.height / HALF_DIVISOR
  })
}

/** [recompute 拆分] 未归属分组虚线引导（demo：画布左锚 → 分组框左缘中点，muted 虚线 = 非骨架关系）。 */
function unboundLeadOf(wrapper: HTMLElement, origin: DOMRect): { d: string; anchorX: number; anchorY: number } | null {
  const unbound = wrapper.querySelector('[data-testid="wfvz-canvas-unattributed"]')
  if (unbound === null) return null
  const box = boxOf(unbound, origin)
  const anchorY = box.y + UNBOUND_ANCHOR_Y_OFFSET
  return {
    d: `M${UNBOUND_ANCHOR_X},${anchorY + UNBOUND_LEAD_DROP} V${anchorY} H${box.x}`,
    anchorX: UNBOUND_ANCHOR_X,
    anchorY: anchorY + UNBOUND_DOT_OFFSET,
  }
}

// 布局变化（列宽/卡展开/泳道垫高）→ rAF 幂等重测；jsdom（无 rAF/RO）直退化为挂载时单次
let rafId = 0
let observer: ResizeObserver | undefined
function scheduleRecompute(): void {
  if (rafId !== 0) return
  if (typeof requestAnimationFrame !== 'function') {
    recompute()
    return
  }
  rafId = requestAnimationFrame(() => {
    rafId = 0
    recompute()
  })
}

watch(
  () => props.canvas,
  () => scheduleRecompute(),
)
onMounted(() => {
  scheduleRecompute()
  const wrapper = rootRef.value?.parentElement
  if (wrapper !== null && wrapper !== undefined && typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => scheduleRecompute())
    observer.observe(wrapper)
  }
})
onBeforeUnmount(() => {
  if (rafId !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
  observer?.disconnect()
})
</script>
