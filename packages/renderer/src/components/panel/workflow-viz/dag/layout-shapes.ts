/**
 * layout-shapes.ts —— D-1 边形态折点构造纯函数（设计 §2.5 C3 五形态）。输入 =
 * 端点几何（节点坐标 + 已分配端点偏移）与布局常量，输出 = 折点序列（严格轴对齐）
 * + 可选桩段。零状态、零 DOM——layout-edges 编排消费；形态几何的正确性由编排层
 * 的端点分配与车道分配保证，本层只做忠实映射（计算器分层：合法输入恒产合法折点）。
 *
 * 形态清单（D-P 端点模型 / D-B 自环 / D-C 汇流总线 / A15 回边总线）：
 * - forward：相邻列前向——右出 → 走廊车道竖线 → 左入（三段折线；同 y 退化直线）。
 * - forward-skip：跨 ≥2 列前向——右出 → 走廊车道 → 虚节点行横段（逐中间列）→ 左入。
 * - forward-same：同列前向——右缘 33 出 → 列右细道 → 右缘 22 入（中继卡两端点）。
 * - back-bus：跨列回边——底边中点出/入 + 底部总线（两端下方无堆叠四折点；被挡
 *   回退侧向细道 + 贴边横行，A15 形态保留）。
 * - back-u：同列回边——底边中点进出 + 列左 U 细道（与右细道分居两侧）。
 * - self-loop：右缘 11 出 → 侧细道上升 → 绕卡顶横段 → 顶边 104 入（D-B 跨边环）。
 * - bus：汇流总线——源桩 → 竖总线 → 干线（跨列经虚行）→ 竖总线 → 目标桩 + ×N 徽章。
 */
import { COINCIDE_EPS, type DagPoint } from './geometry'
import { DAG_NODE_W, PORT_OFFSETS, TOP_PORT_OFFSET, type DagLayoutNode } from './layout'

/** 折点圆角半径（px；实际半径按相邻段长收敛）。 */
export const CORNER_RADIUS = 6
/** 回边底部总线相对全图最深底的深度。 */
export const LOOP_DROP = 28
/** 回边贴边横行相对节点底边的下移间隙（落在底边与分区底界空隙带内）。 */
export const LOOP_APPROACH_DROP = 5
/** 同列前向右细道偏移（节点右缘外；CLUSTER_PAD_X 带内）。 */
export const SAME_COL_GUTTER_OFFSET = 8
/** 同列回边左细道偏移（节点左缘外）。 */
export const BACK_U_SIDE_OFFSET = 8
/** 细道车道步进（同列左/右带各容 2 车道，超出走总线）。 */
export const GUTTER_LANE_STEP = 6
/** 自环侧细道偏移与绕顶横段上升量（D-B）。 */
export const SELF_LOOP_SIDE_OFFSET = 8
export const SELF_LOOP_RISE = 14
/** 汇流总线与列缘的距离。 */
export const BUS_EDGE_OFFSET = 10

/** 取半除数。 */
const HALF = 2

/** 折点序列 → 圆角 path d 串（内部折点二次贝塞尔过渡，半径收敛段长一半）。 */
export function roundedPath(points: readonly DagPoint[]): string {
  const MIN_PATH_POINTS = 2
  if (points.length < MIN_PATH_POINTS) return ''
  let d = `M ${points[0].x} ${points[0].y}`
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1]
    const cur = points[i]
    const next = points[i + 1]
    const inLen = Math.hypot(cur.x - prev.x, cur.y - prev.y)
    const outLen = Math.hypot(next.x - cur.x, next.y - cur.y)
    const r = Math.min(CORNER_RADIUS, inLen / HALF, outLen / HALF)
    const t1 = r / (inLen || 1)
    const t2 = r / (outLen || 1)
    const p1 = { x: cur.x + (prev.x - cur.x) * t1, y: cur.y + (prev.y - cur.y) * t1 }
    const p2 = { x: cur.x + (next.x - cur.x) * t2, y: cur.y + (next.y - cur.y) * t2 }
    d += ` L ${p1.x} ${p1.y} Q ${cur.x} ${cur.y} ${p2.x} ${p2.y}`
  }
  const last = points[points.length - 1]
  d += ` L ${last.x} ${last.y}`
  return d
}

/** 节点总占位底（主体 + 实例卡区——回边底锚从最底元素下方走）。 */
export function bottomOf(ln: DagLayoutNode): number {
  return ln.y + ln.h + ln.zoneH
}

/** 相邻列前向边折点（laneX = 已分配走廊车道；同 y 退化为直线 2 折点）。 */
export function forwardPoints(
  from: DagLayoutNode, to: DagLayoutNode,
  outOffset: number, inOffset: number, laneX: number,
): DagPoint[] {
  const x1 = from.x + DAG_NODE_W
  const y1 = from.y + outOffset
  const x2 = to.x
  const y2 = to.y + inOffset
  if (Math.abs(y1 - y2) < COINCIDE_EPS) return [{ x: x1, y: y1 }, { x: x2, y: y2 }]
  return [
    { x: x1, y: y1 },
    { x: laneX, y: y1 },
    { x: laneX, y: y2 },
    { x: x2, y: y2 },
  ]
}

/**
 * 跨列前向边折点（虚节点行）：竖线段在走廊车道 x 上（laneXs 与竖线段一一对应，
 * 长度 = 中间列数 + 1），横行段走 layout.skipLanes 供给的中间列空行 y（laneYs，
 * 长度 = 中间列数）——构造性零穿卡。
 */
export function forwardSkipPoints(
  from: DagLayoutNode, to: DagLayoutNode,
  outOffset: number, inOffset: number,
  laneXs: number[], laneYs: number[],
): DagPoint[] {
  const x1 = from.x + DAG_NODE_W
  const y1 = from.y + outOffset
  const x2 = to.x
  const y2 = to.y + inOffset
  const points: DagPoint[] = [{ x: x1, y: y1 }]
  let curY = y1
  for (let k = 0; k < laneYs.length; k++) {
    const lxLeft = laneXs[k] ?? (x1 + x2) / HALF
    const lxRight = laneXs[k + 1] ?? lxLeft
    points.push({ x: lxLeft, y: curY })
    points.push({ x: lxLeft, y: laneYs[k] })
    points.push({ x: lxRight, y: laneYs[k] })
    curY = laneYs[k]
  }
  const lastLx = laneXs[laneYs.length] ?? (x1 + x2) / HALF
  points.push({ x: lastLx, y: curY })
  points.push({ x: lastLx, y: y2 })
  points.push({ x: x2, y: y2 })
  return points
}

/** 同列前向边折点（右缘 33 出 → 细道车道 → 右缘 22 入；D-P 中继卡两端点）。 */
export function forwardSamePoints(
  from: DagLayoutNode, to: DagLayoutNode,
  outOffset: number, inOffset: number, gutterX: number,
): DagPoint[] {
  return [
    { x: from.x + DAG_NODE_W, y: from.y + outOffset },
    { x: gutterX, y: from.y + outOffset },
    { x: gutterX, y: to.y + inOffset },
    { x: to.x + DAG_NODE_W, y: to.y + inOffset },
  ]
}

/**
 * 跨列回边折点（底部总线，A15 保留）：两端下方同列无堆叠节点时四折点直连
 *（底中点垂直下探 → 总线横行 → 底中点垂直上升）；任一端被挡 → 侧向细道 + 贴边
 * 横行的 8 折点形态。
 */
export function backBusPoints(
  from: DagLayoutNode, to: DagLayoutNode,
  deepestBottom: number, allNodes: readonly DagLayoutNode[],
): DagPoint[] {
  const fromBottom = bottomOf(from)
  const toBottom = bottomOf(to)
  const bx1 = from.x + DAG_NODE_W / HALF
  const bx2 = to.x + DAG_NODE_W / HALF
  if (Math.abs(bx1 - bx2) < COINCIDE_EPS) {
    // 同列回边走总线（细道车道满的第 3 条形态）：左右缘外细道下探
    const busY = Math.max(deepestBottom, fromBottom, toBottom) + LOOP_DROP
    const sx = Math.min(from.x, to.x) - BACK_U_SIDE_OFFSET - GUTTER_LANE_STEP
    return [
      { x: bx1, y: fromBottom },
      { x: bx1, y: fromBottom + LOOP_APPROACH_DROP },
      { x: sx, y: fromBottom + LOOP_APPROACH_DROP },
      { x: sx, y: busY },
      { x: bx2 + GUTTER_LANE_STEP, y: busY },
      { x: bx2 + GUTTER_LANE_STEP, y: toBottom + LOOP_APPROACH_DROP },
      { x: bx2, y: toBottom + LOOP_APPROACH_DROP },
      { x: bx2, y: toBottom },
    ]
  }
  const busY = Math.max(deepestBottom, fromBottom, toBottom) + LOOP_DROP
  const columnBlocked = (n: DagLayoutNode): boolean =>
    allNodes.some((o) => o !== n && Math.abs(o.x - n.x) < COINCIDE_EPS && o.y > n.y)
  if (!columnBlocked(from) && !columnBlocked(to)) {
    return [
      { x: bx1, y: fromBottom },
      { x: bx1, y: busY },
      { x: bx2, y: busY },
      { x: bx2, y: toBottom },
    ]
  }
  const towardTo = from.x > to.x
  const fromSideX = towardTo ? from.x - BACK_U_SIDE_OFFSET : from.x + DAG_NODE_W + SELF_LOOP_SIDE_OFFSET
  const toSideX = towardTo ? to.x + DAG_NODE_W + SELF_LOOP_SIDE_OFFSET : to.x - BACK_U_SIDE_OFFSET
  return [
    { x: bx1, y: fromBottom },
    { x: bx1, y: fromBottom + LOOP_APPROACH_DROP },
    { x: fromSideX, y: fromBottom + LOOP_APPROACH_DROP },
    { x: fromSideX, y: busY },
    { x: toSideX, y: busY },
    { x: toSideX, y: toBottom + LOOP_APPROACH_DROP },
    { x: bx2, y: toBottom + LOOP_APPROACH_DROP },
    { x: bx2, y: toBottom },
  ]
}

/** 同列回边折点（U 形左细道，车道 idx 错开——嵌套回边分道，D8 修复）。 */
export function backUPoints(from: DagLayoutNode, to: DagLayoutNode, laneIdx: number): DagPoint[] {
  const fromBottom = bottomOf(from)
  const toBottom = bottomOf(to)
  const bx = from.x + DAG_NODE_W / HALF
  const sx = Math.min(from.x, to.x) - BACK_U_SIDE_OFFSET - laneIdx * GUTTER_LANE_STEP
  return [
    { x: bx, y: fromBottom },
    { x: bx, y: fromBottom + LOOP_APPROACH_DROP },
    { x: sx, y: fromBottom + LOOP_APPROACH_DROP },
    { x: sx, y: toBottom + LOOP_APPROACH_DROP },
    { x: bx, y: toBottom + LOOP_APPROACH_DROP },
    { x: bx, y: toBottom },
  ]
}

/** 自环折点（D-B）：右缘 11 出 → 侧细道上升 → 绕卡顶横段 → 顶边 104 入。 */
export function selfLoopPoints(from: DagLayoutNode): DagPoint[] {
  const x = from.x + DAG_NODE_W
  const yOut = from.y + PORT_OFFSETS[0]
  const topY = from.y - SELF_LOOP_RISE
  const inX = from.x + TOP_PORT_OFFSET
  return [
    { x, y: yOut },
    { x: x + SELF_LOOP_SIDE_OFFSET, y: yOut },
    { x: x + SELF_LOOP_SIDE_OFFSET, y: topY },
    { x: inX, y: topY },
    { x: inX, y: from.y },
  ]
}

/** 汇流总线几何输入（桩/总线 x 由编排层计算）。 */
export type BusGeometry = {
  /** 源成员（按桩 y 升序）：节点 + 桩端 y（右缘 22）。 */
  sources: Array<{ node: DagLayoutNode; y: number }>
  /** 目标成员（按桩 y 升序）。 */
  targets: Array<{ node: DagLayoutNode; y: number }>
  /** 源侧竖总线 x / 目标侧竖总线 x。 */
  busXs: number
  busXt: number
  /** 干线折点（跨列经虚行；相邻列 = 中点单段）。 */
  trunkMids: DagPoint[]
}

/** 汇流总线折点：主干 = 首源桩 → 源总线 → 干线 → 目标总线 → 末目标桩。 */
export function busMainPoints(g: BusGeometry): DagPoint[] {
  const first = g.sources[0]
  const last = g.targets[g.targets.length - 1]
  const points: DagPoint[] = [
    { x: first.node.x + DAG_NODE_W, y: first.y },
    { x: g.busXs, y: first.y },
  ]
  for (const mid of g.trunkMids) points.push(mid)
  points.push({ x: g.busXt, y: last.y })
  points.push({ x: last.node.x, y: last.y })
  return points
}

/** 汇流总线桩段（主干外的源桩 / 目标桩——渲染层逐段画 path）。 */
export function busStubPoints(g: BusGeometry): DagPoint[][] {
  const stubs: DagPoint[][] = []
  for (const s of g.sources.slice(1)) {
    stubs.push([{ x: s.node.x + DAG_NODE_W, y: s.y }, { x: g.busXs, y: s.y }])
  }
  for (const t of g.targets.slice(0, -1)) {
    stubs.push([{ x: g.busXt, y: t.y }, { x: t.node.x, y: t.y }])
  }
  return stubs
}
