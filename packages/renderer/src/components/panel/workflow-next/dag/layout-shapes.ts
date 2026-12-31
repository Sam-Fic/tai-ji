/**
 * layout-shapes.ts —— D-1 边形态折点构造纯函数（形态清单：forward / forward-skip /
 * forward-same / back-bus / back-u / bus）。自 24aa44a52~1 恢复并移除自环与 loop-back
 * 形态（现行解析器不产 loop-back 边、静态边词表无自环——零生产者的形态不保留死代码）。
 *
 * 输入 = 端点几何（节点坐标 + 已分配端点偏移）与布局常量，输出 = 折点序列（严格轴
 * 对齐）+ 可选桩段。零状态、零 DOM——layout-edges 编排消费；形态几何的正确性由编排
 * 层的端点分配与车道分配保证，本层只做忠实映射（合法输入恒产合法折点）。
 */
import { COINCIDE_EPS, type DagPoint } from './geometry'
import { DAG_NODE_W, type DagLayoutNode } from './layout'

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

/** 同列前向边折点（右缘出 → 细道车道 → 右缘入）。 */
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
 * 跨列回边折点（底部总线）：两端下方同列无堆叠节点时四折点直连（底中点垂直下探 →
 * 总线横行 → 底中点垂直上升）；任一端被挡 → 侧向细道 + 贴边横行的 8 折点形态。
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
    // 同列回边走总线（细道车道满的形态）：左右缘外细道下探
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
  const fromSideX = towardTo ? from.x - BACK_U_SIDE_OFFSET : from.x + DAG_NODE_W + BACK_U_SIDE_OFFSET
  const toSideX = towardTo ? to.x + DAG_NODE_W + BACK_U_SIDE_OFFSET : to.x - BACK_U_SIDE_OFFSET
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

/** 同列回边折点（U 形左细道，车道 idx 错开——嵌套回边分道）。 */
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

/**
 * 汇流总线「连通线段集」（树形总线几何单源）：源侧竖总线 + 目标侧竖总线 + 主横干线
 * （经 junctionY 交汇）+ 每源水平支段（不带箭头）+ 每目标水平支段（带箭头汇入卡片）。
 * 约定不变量（dag-bus-geometry 单测钉死）：每个源右端口沿段图可达每个目标左端口；
 * 无度数 1 的非端口悬空端点。
 */
export interface BusSegments { // oe-exempt:20261230:framework:workflow-dag 汇流总线连通线段集（几何输出契约，数据形状非抽象接口）
  /** 源侧竖总线段（x = busXs，y 覆盖所有源支段 y 与 junctionY）。 */
  sourceBar: DagPoint[]
  /** 目标侧竖总线段（x = busXt，y 覆盖所有目标支段 y 与 junctionY）。 */
  targetBar: DagPoint[]
  /** 主横干线（junctionY 上连接两侧竖总线；跨中间列走虚行正交折线）。 */
  trunk: DagPoint[]
  /** 源侧水平支段（源右端口 → 源竖总线；不带箭头）。 */
  sourceBranches: DagPoint[][]
  /** 目标侧水平支段（目标竖总线 → 目标左端口；渲染带 marker-end 箭头）。 */
  targetBranches: DagPoint[][]
  /** junctionY（主干横段高）。 */
  junctionY: number
}

/** 追加折点（去连续重复点——零长段会让圆角 path 产生退化控制点，正交折线不保留重复顶点）。 */
function pushDistinct(points: DagPoint[], p: DagPoint): void {
  const last = points[points.length - 1]
  if (last !== undefined && last.x === p.x && last.y === p.y) return
  points.push(p)
}

/**
 * 主横干线折点：x 单调不减推进的正交阶梯。trunkLanes[i] 是第 i 个中间列的安全横行 y，
 * 对应竖段走该中间列左/右走廊 x（trunkCorridorXs 给定走廊中心 x；未给时在 busXs..busXt
 * 间按序号等分严格递增 x_i）。每步先在当前走廊 x 竖移到 laneY[i]，再沿 laneY[i] 横移到
 * 下一走廊 x——竖段不压中间列卡体、横段落在该列空行带内；终点竖回 junctionY 后横到 busXt。
 * 对任意 trunkLanes（含空/重复/乱序 y 值）恒满足：首 (busXs,junctionY)、尾 (busXt,junctionY)、
 * 相邻点 dx===0 || dy===0、无零长段、x 单调不减。
 */
function trunkRoutePoints(
  busXs: number,
  busXt: number,
  junctionY: number,
  trunkLanes: readonly number[],
  trunkCorridorXs: readonly number[] | undefined,
): DagPoint[] {
  const trunk: DagPoint[] = []
  pushDistinct(trunk, { x: busXs, y: junctionY })
  const n = trunkLanes.length
  let curX = busXs
  for (let i = 0; i < n; i++) {
    const laneY = trunkLanes[i]
    const rawX = trunkCorridorXs !== undefined && trunkCorridorXs[i] !== undefined
      ? (trunkCorridorXs[i] as number)
      : busXs + ((busXt - busXs) * (i + 1)) / (n + 1)
    // x 夹在 [curX, busXt] 区间保证单调不减（右向干线 busXt >= busXs）且不越过目标侧总线
    const nextX = Math.min(busXt, Math.max(curX, rawX))
    pushDistinct(trunk, { x: curX, y: laneY })
    pushDistinct(trunk, { x: nextX, y: laneY })
    curX = nextX
  }
  pushDistinct(trunk, { x: curX, y: junctionY })
  pushDistinct(trunk, { x: busXt, y: junctionY })
  return trunk
}

/**
 * 构造总线族连通线段集。sources/targets 为成员端口几何（x/y 已折算到卡片缘端口）；
 * junctionY 由编排层按所有端口 y 的均值传入（保证落在两侧竖总线覆盖范围内）；
 * trunkLanes 为跨列虚行 y（每中间列一个；相邻列传空数组）；trunkCorridorXs 为各中间列
 * 右侧走廊的竖段车道 x（可选，缺省在 busXs..busXt 内等分）。
 */
export function buildBusSegments(
  sources: Array<{ x: number; y: number }>,
  targets: Array<{ x: number; y: number }>,
  busXs: number,
  busXt: number,
  junctionY: number,
  trunkLanes: readonly number[],
  trunkCorridorXs?: readonly number[],
): BusSegments {
  // 竖总线 = 多点共线折线，折点 = junction + 每个支段接入 y（排序去重）——每个支段
  // 端点都是 bar 的显式折点，段图端点共享（连通性硬单测依赖此形状）
  const sourceBarYs = [...new Set([...sources.map((s) => s.y), junctionY])].sort((a, b) => a - b)
  const targetBarYs = [...new Set([...targets.map((t) => t.y), junctionY])].sort((a, b) => a - b)
  const sourceBar: DagPoint[] = sourceBarYs.map((y) => ({ x: busXs, y }))
  const targetBar: DagPoint[] = targetBarYs.map((y) => ({ x: busXt, y }))
  const sourceBranches = sources.map((s) => [{ x: s.x, y: s.y }, { x: busXs, y: s.y }])
  const targetBranches = targets.map((t) => [{ x: busXt, y: t.y }, { x: t.x, y: t.y }])
  const trunk = trunkRoutePoints(busXs, busXt, junctionY, trunkLanes, trunkCorridorXs)
  return { sourceBar, targetBar, trunk, sourceBranches, targetBranches, junctionY }
}

