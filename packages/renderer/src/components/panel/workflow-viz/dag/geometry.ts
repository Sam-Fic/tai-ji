/**
 * geometry.ts —— DAG 布局/路由/检测器共享的纯几何原语（轴对齐线段 × 矩形判定、
 * 共线重叠、真交叉、路径分段）。D-1 拓扑列式布局（设计 §2.5）后，路由形态由图
 * 结构构造性推导（端点模型 + 虚节点行 + 底部回边总线），零穿卡不再是「避让搜索」
 * 的结果而是构造保证——本模块的原语同时被两方消费：
 * - 布局侧：虚节点行空行带查找的障碍判定（layout.ts）；
 * - 检测侧：仓内几何检测器（__tests__/dag-geometry.ts）以同一谓词断言 C4 不变量
 *   （零穿卡 / 共线 / 徽章叠）——判定与被判定对象同源，防检测口径漂移。
 *
 * 坐标系 = 画布坐标（px）。障碍盒 = 节点主体 + 实例卡区（方案 C 三层结构：实例
 * 小卡画在主体下方，边穿过卡区同样压卡）。全部判定用开区间（贴边 / 端点相触
 * 不算）——锚定边贴卡片边缘是合法形态。
 */

/** 取半除数（矩形中心 / 中点；具名以过 no-magic-numbers）。 */
export const HALF = 2

/** 坐标重合 / 开区间判定容差（浮点容差；与既有 COINCIDE_EPS 同口径）。 */
export const COINCIDE_EPS = 0.5

/** 画布坐标点。 */
export type DagPoint = {
  x: number
  y: number
}

/** 轴对齐矩形（x0 ≤ x1，y0 ≤ y1）。 */
export type Box = {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** 布局产物节点的最小消费面（layout.ts DagLayoutNode 的几何子集——避免反向依赖）。 */
export type NodeGeom = {
  x: number
  y: number
  h: number
  zoneH: number
}

/** 节点障碍盒 = 主体 + 实例卡区（边从卡区穿过同样压卡）。 */
export function obstacleBox(n: NodeGeom, nodeW: number): Box {
  return { x0: n.x, y0: n.y, x1: n.x + nodeW, y1: n.y + n.h + n.zoneH }
}

/** 轴对齐线段与矩形的严格内部相交（开区间；贴边 / 端点相触不算穿）。 */
export function segHitsBox(p: DagPoint, q: DagPoint, b: Box): boolean {
  const sx0 = Math.min(p.x, q.x)
  const sx1 = Math.max(p.x, q.x)
  const sy0 = Math.min(p.y, q.y)
  const sy1 = Math.max(p.y, q.y)
  const xHit = Math.max(sx0, b.x0) < Math.min(sx1, b.x1)
  const yHit = sy0 === sy1
    ? b.y0 < sy0 && sy0 < b.y1
    : Math.max(sy0, b.y0) < Math.min(sy1, b.y1)
  return xHit && yHit
}

/** 两矩形严格相交（开区间）。 */
export function boxesOverlap(a: Box, b: Box): boolean {
  return Math.max(a.x0, b.x0) < Math.min(a.x1, b.x1) && Math.max(a.y0, b.y0) < Math.min(a.y1, b.y1)
}

/** 折点序列的相邻分段（带边 id 与段序——共线 / 穿卡归因到边）。 */
export type Seg = {
  a: DagPoint
  b: DagPoint
  edgeId: string
  idx: number
}

/** 折点序列 → 分段序列（相邻两点恒共享 x 或 y——轴对齐不变量由路由侧保证）。 */
export function segmentsOf(edgeId: string, points: readonly DagPoint[]): Seg[] {
  const out: Seg[] = []
  for (let i = 0; i + 1 < points.length; i++) {
    out.push({ a: points[i], b: points[i + 1], edgeId, idx: i })
  }
  return out
}

/** 曼哈顿长度（正交路径分段长）。几何原语族与被测对象同源（阶段 4 设计）：生产消费方 = 路由车道度量，测试消费方 = 检测器；oe-assert 只扫生产引用，test 豁免登记消费面。 */
export function segLen(s: Seg): number { // oe-exempt:20261210:test:__tests__/dag-geometry.ts 检测器消费（与生产路由同源原语，检测器独立性是设计决策）
  return Math.abs(s.a.x - s.b.x) + Math.abs(s.a.y - s.b.y)
}

/** 折点序列的总曼哈顿长。 */
export function pathLen(points: readonly DagPoint[]): number { // oe-exempt:20261210:test:__tests__/dag-geometry.ts 检测器消费（同源原语）
  let l = 0
  for (let i = 1; i < points.length; i++) {
    l += Math.abs(points[i].x - points[i - 1].x) + Math.abs(points[i].y - points[i - 1].y)
  }
  return l
}

/** 曼哈顿距离。 */
export function manhattan(p: DagPoint, q: DagPoint): number { // oe-exempt:20261210:test:__tests__/dag-geometry.ts 检测器消费（同源原语）
  return Math.abs(p.x - q.x) + Math.abs(p.y - q.y)
}

/** 两段共线重叠长度（平行且同线上的重叠区间长；非共线或零重叠返回 0）。 */
export function collinearOverlap(a: Seg, b: Seg): number {
  const aH = a.a.y === a.b.y
  const bH = b.a.y === b.b.y
  if (aH !== bH) return 0
  if (aH) {
    if (Math.abs(a.a.y - b.a.y) > COINCIDE_EPS) return 0
    return Math.min(Math.max(a.a.x, a.b.x), Math.max(b.a.x, b.b.x))
      - Math.max(Math.min(a.a.x, a.b.x), Math.min(b.a.x, b.b.x))
  }
  if (Math.abs(a.a.x - b.a.x) > COINCIDE_EPS) return 0
  return Math.min(Math.max(a.a.y, a.b.y), Math.max(b.a.y, b.b.y))
    - Math.max(Math.min(a.a.y, a.b.y), Math.min(b.a.y, b.b.y))
}

/** 两轴对齐线段的真交叉（一横一竖、交点在两者内部——共线不算）。 */
export function properCrossing(a: Seg, b: Seg): boolean { // oe-exempt:20261210:test:__tests__/dag-geometry.ts 穿卡检测消费（同源原语）
  const aH = a.a.y === a.b.y
  const bH = b.a.y === b.b.y
  if (aH === bH) return false
  const h = aH ? a : b
  const v = aH ? b : a
  const y = h.a.y
  const x = v.a.x
  const hx0 = Math.min(h.a.x, h.b.x) + COINCIDE_EPS
  const hx1 = Math.max(h.a.x, h.b.x) - COINCIDE_EPS
  const vy0 = Math.min(v.a.y, v.b.y) + COINCIDE_EPS
  const vy1 = Math.max(v.a.y, v.b.y) - COINCIDE_EPS
  return x > hx0 && x < hx1 && y > vy0 && y < vy1
}

/** 文本宽估算（mono 口径：CJK 全宽 / ASCII 半宽 + 每字符字距）。 */
export function estimateTextWidth(text: string, cjkW: number, asciiW: number, tracking = 0): number {
  const CJK_START = 0x2e80
  let w = 0
  for (let i = 0; i < text.length; i++) {
    w += (text.charCodeAt(i) > CJK_START ? cjkW : asciiW) + tracking
  }
  return w
}
