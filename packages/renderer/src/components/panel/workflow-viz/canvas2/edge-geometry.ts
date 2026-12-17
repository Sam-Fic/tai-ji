/**
 * canvas2 SVG 连线几何层（demo 几何契约移植——纯函数零 DOM）。
 *
 * 规则权威源 = demo 渲染器（`.tmp/workflow-canvas-cases.html` 的 edgePath / busPath /
 * backPath / assignSkipLanes / assignBackLanes），常量与路径形态逐条对齐；canvas2 侧的
 * 三点适配（各有注释标注）：
 * - 跨列判定：demo 用像素阈值 COL_SPAN_SKIP（2×列距−1）；canvas2 列距 flex 不定宽，
 *   判据改用派生层给出的列序跨度 `spanCols >= 2`（与画布边界裁决「判据写死」同源）；
 * - 回边通道：demo 在绝对画布上按障碍抬升通道 y；canvas2 泳道为流式堆叠 + 泳道底部
 *   预留垫高（`lanePadBottom` 由宿主落到泳道 section 的 paddingBottom），通道 y =
 *   泳道内容底 + 分层偏移，构造性不穿任何节点盒——demo 的障碍扫描在垫高形态下不可达，
 *   不移植；分层序保留 demo 语义（loopNest 降序，外层占最深通道）；
 * - 总线干线 / 虚行走廊竖段：demo 列距余量充足（固定 260px 栅格）；canvas2 列间隙
 *   由 flex 决定（约 26px），竖段离卡偏移按实际间隙比例压缩（gutter-aware），保持
 *   「竖段不进卡面」的同一约束。
 *
 * 坐标系 = 画布滚动内容包裹层（WorkflowVizEdges 测量 DOM 后换算），本文件零 DOM。
 * 全部可见文本产出（通道标注）零 `*` 零 `L<行>:<列>`（T013 契约，测试锁定）。
 */
import {
  SKIP_SPAN_THRESHOLD,
  type DerivedEdgeDeclaration,
  type DerivedEdgePort,
  type EdgeRouteKind,
} from '@zhushanwen/extension-protocol/workflow-canvas'

// 跨列虚节点行判据与边路由词表归共享派生单源（E31：拓扑数据侧唯一实现下沉
// extension-protocol/workflow-canvas；本层按几何路由消费，re-export 保持既有 API；
// 声明边端口词表与 provenance 契约同源直通）。
export { SKIP_SPAN_THRESHOLD, type EdgeRouteKind, type DerivedEdgePort, type DerivedEdgeDeclaration }

// ── 端点模型（demo PORT_OFFSETS 三档 + 自环顶边第 4 专用端点）────────────────
// mid 端点在变高卡上锚头行中心（GeoNode.headY，测量产物），无常量；upper/lower 见下。
export const PORT_UPPER = 11
export const PORT_LOWER = 33
export const SELF_LOOP_TOP_GAP = 24
export const SELF_LOOP_X_INSET = 52

// ── 虚节点行（demo R-S1 / assignSkipLanes）───────────────────────────────────
export const SKIP_LANE_TOP_GAP = 16
export const SKIP_LANE_MIN_CLEARANCE = 10
export const SKIP_CORRIDOR_BASE = 14
export const SKIP_CORRIDOR_STEP = 12
export const SKIP_LANE_TOP_MIN = 12

// ── 回边通道（demo R-B2 / assignBackLanes）──────────────────────────────────
export const BACK_CHANNEL_BASE_GAP = 30
export const BACK_CHANNEL_STEP = 24
export const BACK_CHANNEL_LABEL_SPACE = 22

// ── 同列右细道（case 33；车道容量 3 档语义保留，派生线性链通常单车道）─────────
export const SAME_COL_LANE_BASE = 10
export const SAME_COL_LANE_STEP = 6

// ── 汇流总线（demo R-B1 / busPath）──────────────────────────────────────────
export const BUS_TRUNK_INSET = 22

// gutter 压缩形态的竖段最小离卡距离与比例（间隙 < 常量档 2 倍时启用）
const GUTTER_MIN_INSET = 5
const CORRIDOR_CLAMP = 12

// ── 路径形状与判据细分常量（demo 契约的变高卡适配；全部有语义名，零魔法数）────
/** lower 端口 = 卡高的下四分位（变高卡按比例适配 demo 固定偏移 33）。 */
export const PORT_LOWER_FRACTION = 0.75
/** upper 端口在头行带内的上移余量（变高卡钳到头行带）。 */
export const PORT_UPPER_HEAD_INSET = 6
/** 中点/半宽除数。 */
export const HALF_DIVISOR = 2
/** 自环右缘出桩水平段长度。 */
export const SELF_LOOP_EXIT_STUB = 16
/** 压缩态走廊最小离卡距离 / 间隙比例 / 错开步距（间隙 < 常量档 2 倍时启用）。 */
export const SKIP_CORRIDOR_COMPACT_MIN = 4
export const SKIP_CORRIDOR_COMPACT_FACTOR = 0.25
export const SKIP_CORRIDOR_COMPACT_STEP = 3
/** 间隙 ≥ 常量档×此值 → 用 demo 常量，否则按比例压缩。 */
export const GUTTER_FULL_INSET_FACTOR = 2
export const GUTTER_COMPRESS_FACTOR = 0.35
/** 同列右细道车道容量档（demo 车道 0/1/2，超容收编总线的派生层语义）。 */
export const SAME_COL_LANE_CAPACITY = 3

export type EdgePort = 'upper' | 'mid' | 'lower'

/** 几何节点（测量产物；memberRows = 成员行中心 y，≥1 条——待触发卡回退头行中心）。 */
export interface GeoNode { // oe-exempt:20261216:framework:wire 形状契约（测量层 × 派生层 × 路由层 × 测试多方共享，单实现常态）
  key: string
  x: number
  y: number
  w: number
  h: number
  /** 头行（卡名行）中心 y——upper/mid 端口的锚点。 */
  headY: number
  memberRows: number[]
  loopNest: number
  pending: boolean
}

/** 派生边（derive-canvas-edges 产出；本文件按几何路由）。 */
export interface GeoEdge { // oe-exempt:20261216:framework:wire 形状契约（派生层 × 路由层 × 测试三方共享，单实现常态）
  id: string
  kind: EdgeRouteKind
  from: string
  to: string
  /** 列序跨度（同列 0；跨 ≥2 列走虚节点行）。 */
  spanCols: number
  /** 归属 cycle 泳道（回边通道分组与标注）。 */
  lane: number
  dashed: boolean
  /** 两端全待触发 → 结构边（muted；case 57 静态顺序边）。 */
  structure: boolean
  loopNest: number
  fromPort?: EdgePort
  toPort?: EdgePort
  /** 声明拓扑 provenance（E32 方案 iii：branch region 派生边；undefined = 非声明边）。 */
  declaration?: DerivedEdgeDeclaration
}

/** 回边通道标注线（虚线引导 + 标签；与回边横段同一 y）。 */
export interface EdgeChannel { // oe-exempt:20261216:framework:wire 形状契约（路由产物 × 渲染组件 × 测试三方共享，单实现常态）
  x1: number
  x2: number
  y: number
  label: string
}

export interface RoutedEdge { // oe-exempt:20261216:framework:wire 形状契约（路由产物 × 渲染组件 × 测试三方共享，单实现常态）
  edge: GeoEdge
  /** SVG path data（可含多个 M 子路径——总线形态）。 */
  d: string
  junctions: Array<{ x: number; y: number }>
  channel?: EdgeChannel
  /** 声明边标签锚点（渲染层在锚点落 region label · armId 文本；非声明边 = undefined）。 */
  labelAnchor?: { x: number; y: number }
}

export interface RouteResult { // oe-exempt:20261216:framework:wire 形状契约（路由产物 × 渲染组件 × 测试三方共享，单实现常态）
  routed: RoutedEdge[]
  /** cycle 泳道序 → 泳道底部预留高度（回边通道空间；0 = 该泳道无回边）。 */
  lanePadBottom: Record<number, number>
  /** 顶部建议预留（虚节点行越顶时 > 0；宿主常态已按 hasSkipLanes 预留，此值仅兜底信号）。 */
  padTop: number
}

/** 回边通道标注文本（零 `*` 零 L:col）。 */
export function backChannelLabel(lane: number): string {
  return `回边通道 · Cycle ${lane}`
}

/** 泳道底部预留高度（回边通道空间；宿主落到泳道 section paddingBottom）。 */
export function laneReservedBottom(backCount: number): number {
  if (backCount <= 0) return 0
  return BACK_CHANNEL_BASE_GAP + BACK_CHANNEL_STEP * (backCount - 1) + BACK_CHANNEL_LABEL_SPACE
}

/** 端口 y（变高卡对 demo 固定偏移的适配：upper/mid 锚头行带，lower 锚下四分位）。 */
function portY(n: GeoNode, port: EdgePort | undefined): number {
  if (port === 'lower') return n.y + Math.max(PORT_LOWER, Math.round(n.h * PORT_LOWER_FRACTION))
  if (port === 'upper') return Math.min(n.headY, n.y + PORT_UPPER + PORT_UPPER_HEAD_INSET)
  return n.headY
}

/** gutter 压缩：间隙充裕用 demo 常量档，紧张按比例收（竖段不进卡面）。 */
function trunkInset(aRight: number, bLeft: number, fullInset: number): number {
  const gutter = Math.max(0, bLeft - aRight)
  return gutter >= fullInset * GUTTER_FULL_INSET_FACTOR ? fullInset : Math.max(GUTTER_MIN_INSET, Math.round(gutter * GUTTER_COMPRESS_FACTOR))
}

/** 同列判定（demo：|Δx| < 1）。 */
function isSameColumn(a: GeoNode, b: GeoNode): boolean {
  return Math.abs(a.x - b.x) < 1
}

// ── 虚节点行分配（R-S1 移植）────────────────────────────────────────────────

interface SkipPlan { // oe-exempt:20261216:framework:路由内部产物形状（assignSkipLanes × skipPath × 测试三方共享，单实现常态）
  laneY: number
  xIn: number
  xOut: number
}

/** skip 边确定性序：源 y → 目标 y → 源 id 字典序（lane 分配可重放）。 */
function compareSkipEdges(skips: GeoEdge[], nodes: Readonly<Record<string, GeoNode>>): GeoEdge[] {
  return [...skips].sort((p, q) => {
    const a1 = nodes[p.from]
    const a2 = nodes[q.from]
    const dy = (a1?.y ?? 0) - (a2?.y ?? 0)
    if (dy !== 0) return dy
    const b1 = nodes[p.to]
    const b2 = nodes[q.to]
    return (b1?.y ?? 0) - (b2?.y ?? 0) || (p.from < q.from ? -1 : 1)
  })
}

/** 横跨区间内节点最高顶（空区间回退两端 y 较小值）。 */
function spanTop(all: readonly GeoNode[], x1: number, x2: number, fallback: number): number {
  let top = Number.POSITIVE_INFINITY
  for (const n of all) {
    if (n.x + n.w > x1 && n.x < x2 && n.y < top) top = n.y
  }
  return top === Number.POSITIVE_INFINITY ? fallback : top
}

/** 与已用虚行净距不足则逐级上移，至无碰撞。 */
function nextFreeLaneY(top: number, usedLaneY: readonly number[]): number {
  let laneY = top - SKIP_LANE_TOP_GAP
  let collided = true
  while (collided) {
    collided = false
    for (const used of usedLaneY) {
      if (Math.abs(used - laneY) < SKIP_LANE_MIN_CLEARANCE) {
        laneY = used - SKIP_LANE_MIN_CLEARANCE
        collided = true
        break
      }
    }
  }
  return laneY
}

/** 走廊 x 偏移：间隙充裕用基线 + 全步距错开，紧张按比例压缩 + 减半步距。 */
function corridorOffset(gutter: number, k: number): number {
  return gutter >= SKIP_CORRIDOR_BASE * GUTTER_FULL_INSET_FACTOR
    ? SKIP_CORRIDOR_BASE + SKIP_CORRIDOR_STEP * k
    : Math.max(SKIP_CORRIDOR_COMPACT_MIN, Math.round(gutter * SKIP_CORRIDOR_COMPACT_FACTOR)) + SKIP_CORRIDOR_COMPACT_STEP * k
}

/**
 * 跨 ≥2 列前向边取独立虚行 y（demo assignSkipLanes 同款）：候选 = 横跨区间内节点
 * 最高顶 − TOP_GAP，与已用虚行净距不足 CLEARANCE 则逐级上移；走廊 x 按同源列同方向
 * 已用数错开（间隙紧张时按比例压缩 + 步距减半）。
 *
 * 结构：排序 / 区间扫顶 / 碰撞上移 / 走廊偏移各自具名 helper，主循环只做状态累积。
 */
function assignSkipLanes(skips: GeoEdge[], nodes: Readonly<Record<string, GeoNode>>): { plans: Map<string, SkipPlan>; padTop: number } {
  const plans = new Map<string, SkipPlan>()
  if (skips.length === 0) return { plans, padTop: 0 }
  const sorted = compareSkipEdges(skips, nodes)
  const all = Object.values(nodes)
  const usedLaneY: number[] = []
  const usedCorridor: Record<string, number> = {}
  for (const edge of sorted) {
    const a = nodes[edge.from]
    const b = nodes[edge.to]
    if (a === undefined || b === undefined) continue
    const x1 = Math.min(a.x, b.x)
    const x2 = Math.max(a.x + a.w, b.x + b.w)
    const laneY = nextFreeLaneY(spanTop(all, x1, x2, Math.min(a.y, b.y)), usedLaneY)
    usedLaneY.push(laneY)
    // 走廊 x：同源列 + 同方向计数错开；canvas2 间隙紧张时压缩比例 + 减半步距
    const dir = b.x >= a.x ? 1 : -1
    const key = `${Math.round(a.x)}:${dir > 0 ? 'R' : 'L'}`
    const k = usedCorridor[key] ?? 0
    usedCorridor[key] = k + 1
    const gutter = Math.max(0, dir > 0 ? b.x - (a.x + a.w) : a.x - (b.x + b.w))
    const offset = corridorOffset(gutter, k)
    const xIn = (dir > 0 ? a.x + a.w : a.x) + dir * offset
    const xOut = (dir > 0 ? b.x : b.x + b.w) - dir * offset
    plans.set(edge.id, { laneY, xIn, xOut })
  }
  const minLane = Math.min(...usedLaneY)
  const padTop = Math.max(0, SKIP_LANE_TOP_MIN - minLane)
  return { plans, padTop }
}

// ── 回边通道分层（R-B2 移植）───────────────────────────────────────────────

/**
 * 同泳道回边分层：偏移随 loopNest 递增（内层浅道贴内容、外层深道在其下——case 47
 * 规则「通道 y = 泳道底 + 24 × loopNest」；demo 渲染器代码排序与其自身规则文本相反，
 * 此处以规则文本为准），同 loopNest 按源底 y 降序。通道 y = 泳道内容底 + 偏移
 * （宿主已按 laneReservedBottom 预留垫高，构造性不穿盒）。
 * 返回 = 每边通道标注 + 每泳道底部预留高度。
 */
function assignBackChannels(
  backs: GeoEdge[],
  nodes: Readonly<Record<string, GeoNode>>,
  laneBottoms: Readonly<Record<number, number>>,
): { channels: Map<string, EdgeChannel>; lanePadBottom: Record<number, number> } {
  const channels = new Map<string, EdgeChannel>()
  const lanePadBottom: Record<number, number> = {}
  const byLane = new Map<number, GeoEdge[]>()
  for (const edge of backs) {
    const list = byLane.get(edge.lane) ?? []
    list.push(edge)
    byLane.set(edge.lane, list)
  }
  for (const [lane, list] of byLane) {
    const sorted = [...list].sort((p, q) => {
      const dn = (p.loopNest || 1) - (q.loopNest || 1) // 内层（loopNest 小）在前 → 占浅道
      if (dn !== 0) return dn
      const a1 = nodes[p.from]
      const a2 = nodes[q.from]
      return ((a2?.y ?? 0) + (a2?.h ?? 0)) - ((a1?.y ?? 0) + (a1?.h ?? 0))
    })
    const laneBottom = laneBottoms[lane] ?? Math.max(...sorted.map((e) => {
      const a = nodes[e.from]
      const b = nodes[e.to]
      return Math.max((a?.y ?? 0) + (a?.h ?? 0), (b?.y ?? 0) + (b?.h ?? 0))
    }))
    sorted.forEach((edge, rank) => {
      const a = nodes[edge.from]
      const b = nodes[edge.to]
      if (a === undefined || b === undefined) return
      const y = laneBottom + BACK_CHANNEL_BASE_GAP + BACK_CHANNEL_STEP * rank
      channels.set(edge.id, {
        x1: Math.min(a.x + Math.round(a.w / HALF_DIVISOR), b.x + Math.round(b.w / HALF_DIVISOR)),
        x2: Math.max(a.x + Math.round(a.w / HALF_DIVISOR), b.x + Math.round(b.w / HALF_DIVISOR)),
        y,
        label: backChannelLabel(lane),
      })
    })
    lanePadBottom[lane] = laneReservedBottom(sorted.length)
  }
  return { channels, lanePadBottom }
}

// ── 路径构建（demo edgePath / busPath / backPath / topoCard 邻接几何的移植）──

/** 同列前向：右缘细道（源端口出 → 右车道 → 目标端口入，目标右缘入；声明边消费端口）。 */
function sameColumnPath(a: GeoNode, b: GeoNode, laneIndex: number, fromPort: EdgePort | undefined, toPort: EdgePort | undefined): string {
  const laneX = a.x + a.w + SAME_COL_LANE_BASE + Math.min(laneIndex, SAME_COL_LANE_CAPACITY - 1) * SAME_COL_LANE_STEP
  const sy = portY(a, fromPort ?? 'lower')
  const ty = portY(b, toPort ?? 'mid')
  return `M${a.x + a.w},${sy} H${laneX} V${ty} H${b.x + b.w}`
}

/** 相邻列前向：走廊竖线 x = 两卡间距中点（确定性），目标左缘入（case 34）。 */
function corridorPath(a: GeoNode, b: GeoNode, fromPort: EdgePort | undefined, toPort: EdgePort | undefined): string {
  const sx = a.x + a.w
  const sy = portY(a, fromPort ?? 'mid')
  const tx = b.x
  const ty = portY(b, toPort ?? 'mid')
  const mid = Math.round((sx + tx) / HALF_DIVISOR)
  const lo = Math.min(sx, tx) + CORRIDOR_CLAMP
  const hi = Math.max(sx, tx) - CORRIDOR_CLAMP
  const via = lo <= hi ? Math.max(lo, Math.min(hi, mid)) : mid
  return `M${sx},${sy} H${via} V${ty} H${tx}`
}

/** 跨列前向（虚节点行）：源端口出 → 本边专属走廊 x → 本边专属虚行 y → 横越 → 目标端口入。 */
function skipPath(a: GeoNode, b: GeoNode, plan: SkipPlan, fromPort: EdgePort | undefined, toPort: EdgePort | undefined): string {
  const sx = a.x + a.w
  const sy = portY(a, fromPort ?? 'mid')
  const tx = b.x
  const ty = portY(b, toPort ?? 'mid')
  return `M${sx},${sy} H${plan.xIn} V${plan.laneY} H${plan.xOut} V${ty} H${tx}`
}

/** 自环固定形态（case 39）：右缘头行带出 → 绕卡顶 → 顶边（右边 − INSET）入。 */
function selfPath(a: GeoNode): string {
  const x1 = a.x + a.w
  const y1 = Math.min(a.headY, a.y + PORT_UPPER + PORT_UPPER_HEAD_INSET)
  const y2 = a.y - SELF_LOOP_TOP_GAP
  const x3 = a.x + a.w - SELF_LOOP_X_INSET
  return `M${x1},${y1} H${x1 + SELF_LOOP_EXIT_STUB} V${y2} H${x3} V${a.y}`
}

/** 回边（R-B2）：源底边中点出 → 泳道底部通道 y → 目标底边中点入。 */
function backPath(a: GeoNode, b: GeoNode, y: number): string {
  const sx = a.x + Math.round(a.w / HALF_DIVISOR)
  const sy = a.y + a.h
  const tx = b.x + Math.round(b.w / HALF_DIVISOR)
  const ty = b.y + b.h
  return `M${sx},${sy} V${y} H${tx} V${ty}`
}

/** 汇流总线（R-B1）：源成员行短桩 → 源侧竖干线 → 横主干 → 目标侧竖干线 → 成员短桩入。 */
function busPath(a: GeoNode, targets: GeoNode[]): { d: string; junctions: Array<{ x: number; y: number }> } {
  const srcYs = a.memberRows.length > 0 ? a.memberRows : [a.headY]
  const first = targets[0]
  const inset = trunkInset(a.x + a.w, first.x, BUS_TRUNK_INSET)
  const xIn = a.x + a.w + inset
  const parts: string[] = []
  for (const y of srcYs) parts.push(`M${a.x + a.w},${y} H${xIn}`)
  const sTop = srcYs[0]
  const sBot = srcYs[srcYs.length - 1]
  parts.push(`M${xIn},${sTop} V${sBot}`)
  const junctions: Array<{ x: number; y: number }> = [{ x: xIn, y: Math.round((sTop + sBot) / HALF_DIVISOR) }]
  for (const b of targets) {
    const dstYs = b.memberRows.length > 0 ? b.memberRows : [b.headY]
    const xOut = b.x - inset
    const dTop = dstYs[0]
    const dBot = dstYs[dstYs.length - 1]
    // 主干 y：两干线 y 区间重叠取重叠区中点，否则取两区间中点（demo 同款）
    const lo = Math.max(sTop, dTop)
    const hi = Math.min(sBot, dBot)
    const y = lo <= hi ? Math.round((lo + hi) / HALF_DIVISOR) : Math.round((Math.min(sBot, dBot) + Math.max(sTop, dTop)) / HALF_DIVISOR)
    parts.push(`M${xIn},${y} H${xOut}`)
    parts.push(`M${xOut},${dTop} V${dBot}`)
    for (const yy of dstYs) parts.push(`M${xOut},${yy} H${b.x}`)
    junctions.push({ x: xOut, y })
  }
  return { d: parts.join(''), junctions }
}

/** 自环段（同节点重入；派生层仅在单卡泳道回边时产出）。 */
function routeSelfEdges(usable: readonly GeoEdge[], nodes: Readonly<Record<string, GeoNode>>): RoutedEdge[] {
  const routed: RoutedEdge[] = []
  for (const edge of usable) {
    if (edge.kind !== 'self' || edge.from !== edge.to) continue
    const a = nodes[edge.from]
    if (a === undefined) continue
    routed.push({ edge, d: selfPath(a), junctions: [] })
  }
  return routed
}

/** 回边段：分层通道 + 通道标注线（通道分配同时产出 lanePadBottom）。 */
function routeBackEdges(
  usable: readonly GeoEdge[],
  nodes: Readonly<Record<string, GeoNode>>,
  laneBottoms: Readonly<Record<number, number>>,
): { routed: RoutedEdge[]; backPads: Record<number, number> } {
  const routed: RoutedEdge[] = []
  const backs = usable.filter((e) => e.kind === 'back')
  const { channels, lanePadBottom: backPads } = assignBackChannels(backs, nodes, laneBottoms)
  for (const edge of backs) {
    const a = nodes[edge.from]
    const b = nodes[edge.to]
    const channel = channels.get(edge.id)
    if (a === undefined || b === undefined || channel === undefined) continue
    routed.push({ edge, d: backPath(a, b, channel.y), junctions: [], channel })
  }
  return { routed, backPads }
}

/** 虚节点行段（跨 ≥2 列前向边；lane 分配同时产出 padTop）。 */
function routeSkipEdges(
  usable: readonly GeoEdge[],
  nodes: Readonly<Record<string, GeoNode>>,
): { routed: RoutedEdge[]; padTop: number } {
  const routed: RoutedEdge[] = []
  const skips = usable.filter((e) => e.kind === 'forward' && e.spanCols >= SKIP_SPAN_THRESHOLD)
  const { plans, padTop } = assignSkipLanes(skips, nodes)
  for (const edge of skips) {
    const a = nodes[edge.from]
    const b = nodes[edge.to]
    const plan = plans.get(edge.id)
    if (a === undefined || b === undefined || plan === undefined) continue
    routed.push({ edge, d: skipPath(a, b, plan, edge.fromPort, edge.toPort), junctions: [] })
  }
  return { routed, padTop }
}

/** 汇流总线段（R-B1）。 */
function routeBusEdges(usable: readonly GeoEdge[], nodes: Readonly<Record<string, GeoNode>>): RoutedEdge[] {
  const routed: RoutedEdge[] = []
  for (const edge of usable) {
    if (edge.kind !== 'bus') continue
    const a = nodes[edge.from]
    const b = nodes[edge.to]
    if (a === undefined || b === undefined) continue
    const { d, junctions } = busPath(a, [b])
    routed.push({ edge, d, junctions })
  }
  return routed
}

/** 常规前向段：同列细道（车道按列计数错开）/ 相邻列走廊。 */
function routePlainForwardEdges(usable: readonly GeoEdge[], nodes: Readonly<Record<string, GeoNode>>): RoutedEdge[] {
  const routed: RoutedEdge[] = []
  const laneCounter = new Map<string, number>()
  for (const edge of usable) {
    if (edge.kind !== 'forward' || edge.spanCols >= SKIP_SPAN_THRESHOLD) continue
    const a = nodes[edge.from]
    const b = nodes[edge.to]
    if (a === undefined || b === undefined) continue
    let labelAnchor: RoutedEdge['labelAnchor']
    if (edge.declaration !== undefined) {
      // 声明边标签锚点 = 两端点的几何中点（走廊/细道形态下都落在边身附近；确定性、
      // 零测量——文本渲染归连线组件）。
      labelAnchor = {
        x: Math.round((a.x + a.w + b.x) / HALF_DIVISOR),
        y: Math.round((portY(a, edge.fromPort) + portY(b, edge.toPort)) / HALF_DIVISOR),
      }
    }
    if (isSameColumn(a, b)) {
      const key = `${Math.round(a.x)}:${Math.round(a.y + a.h)}`
      const laneIndex = laneCounter.get(key) ?? 0
      laneCounter.set(key, laneIndex + 1)
      routed.push({ edge, d: sameColumnPath(a, b, laneIndex, edge.fromPort, edge.toPort), junctions: [], labelAnchor })
    } else {
      routed.push({ edge, d: corridorPath(a, b, edge.fromPort, edge.toPort), junctions: [], labelAnchor })
    }
  }
  return routed
}

/**
 * 全量路由。边序 = 调用方传入序（派生层确定性序）；处理分段：自环 → 回边通道 →
 * 虚节点行 → 总线 → 常规前向（同列细道 / 相邻列走廊）。
 *
 * 结构：每段一个具名 route 分段函数（routeXxxEdges），本函数只做段序编排与
 * lanePadBottom 合成。
 */
export function routeEdges(
  nodes: Readonly<Record<string, GeoNode>>,
  edges: readonly GeoEdge[],
  laneBottoms: Readonly<Record<number, number>>,
): RouteResult {
  const usable = edges.filter((e) => nodes[e.from] !== undefined && nodes[e.to] !== undefined)
  const { routed: backRouted, backPads } = routeBackEdges(usable, nodes, laneBottoms)
  const { routed: skipRouted, padTop } = routeSkipEdges(usable, nodes)
  const routed = [
    ...routeSelfEdges(usable, nodes),
    ...backRouted,
    ...skipRouted,
    ...routeBusEdges(usable, nodes),
    ...routePlainForwardEdges(usable, nodes),
  ]
  const lanePadBottom: Record<number, number> = { ...backPads }
  return { routed, lanePadBottom, padTop }
}
