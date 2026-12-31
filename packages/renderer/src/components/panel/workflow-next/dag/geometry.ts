/**
 * DAG 布局/路由/测试共享的纯几何原语（轴对齐线段 × 矩形判定、共线重叠、真交叉、
 * 路径分段）。自 24aa44a52~1 workflow-viz/dag/geometry.ts 恢复。
 *
 * D-1 拓扑列式布局后，路由形态由图结构构造性推导（端点模型 + 虚节点行 + 底部回边
 * 总线），零穿卡不再是「避让搜索」的结果而是构造保证——本模块的原语同时被两方消费：
 * - 布局侧：虚节点行空行带查找的障碍判定（layout.ts / layout-skip-lanes.ts）；
 * - 检测侧：布局单测以同一谓词断言「边不穿卡」不变量——判定与被判定对象同源，
 *   防检测口径漂移。
 *
 * 坐标系 = 画布坐标（px）。障碍盒 = 节点主体 + 实例卡区（实例小卡画在主体下方，
 * 边穿过卡区同样压卡）。全部判定用开区间（贴边 / 端点相触不算）——锚定边贴卡片
 * 边缘是合法形态。
 */

/** 取半除数（矩形中心 / 中点）。 */
export const HALF = 2

/** 二次贝塞尔中项系数（B(t) = (1-t)²P0 + 2(1-t)tP1 + t²P2）。 */
const QUAD_BEZIER_MID_COEFF = 2

/** 二次贝塞尔曲线默认采样步数（覆盖 6px 圆角弧的偏离量）。 */
const BEZIER_SAMPLE_STEPS = 4

/** 坐标重合 / 开区间判定容差（浮点容差）。 */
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

/** 布局产物节点的最小消费面（DagLayoutNode 的几何子集——避免反向依赖）。 */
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
export function boxesOverlap(a: Box, b: Box): boolean { // oe-exempt:20261230:wip:布局↔单测同源检测原语（盒相交判定），检测断言扩展接线前登记；退役 = 检测断言接线或删除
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
export function segmentsOf(edgeId: string, points: readonly DagPoint[]): Seg[] { // oe-exempt:20261230:wip:布局↔单测同源检测原语（采样段提取），检测断言扩展接线前登记；退役 = 检测断言接线或删除
  const out: Seg[] = []
  for (let i = 0; i + 1 < points.length; i++) {
    out.push({ a: points[i], b: points[i + 1], edgeId, idx: i })
  }
  return out
}

/** 两段共线重叠长度（平行且同线上的重叠区间长；非共线或零重叠返回 0）。 */
export function collinearOverlap(a: Seg, b: Seg): number { // oe-exempt:20261230:wip:布局↔单测同源检测原语（共线重叠判定），检测断言扩展接线前登记；退役 = 检测断言接线或删除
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

/** 文本宽估算（mono 口径：CJK 全宽 / ASCII 半宽 + 每字符字距）。 */
export function estimateTextWidth(text: string, cjkW: number, asciiW: number, tracking = 0): number {
  const CJK_START = 0x2e80
  let w = 0
  for (let i = 0; i < text.length; i++) {
    w += (text.charCodeAt(i) > CJK_START ? cjkW : asciiW) + tracking
  }
  return w
}

/**
 * SVG path d 串 → 采样点序列（直线段端点 + 二次贝塞尔按 t 均匀采样）。
 * 消费方 = 「曲线采样点不落入非端点卡片矩形」断言——roundedPath 产出的圆角
 * 二次贝塞尔近似采样（步数足够覆盖 6px 圆角弧的偏离量）。
 */
export function samplePathD(d: string, curveSteps = BEZIER_SAMPLE_STEPS): DagPoint[] {
  const tokens = d.split(/\s+/).filter((t) => t.length > 0)
  const out: DagPoint[] = []
  let i = 0
  let cur: DagPoint | null = null
  const num = (): number => Number(tokens[i++])
  while (i < tokens.length) {
    const cmd = tokens[i]
    if (cmd === 'M') {
      i += 1
      cur = { x: num(), y: num() }
      out.push(cur)
    } else if (cmd === 'L') {
      i += 1
      cur = { x: num(), y: num() }
      out.push(cur)
    } else if (cmd === 'Q') {
      i += 1
      const cx = num()
      const cy = num()
      const end = { x: num(), y: num() }
      const start = cur ?? { x: cx, y: cy }
      for (let s = 1; s <= curveSteps; s++) {
        const t = s / curveSteps
        const mt = 1 - t
        out.push({
          x: mt * mt * start.x + QUAD_BEZIER_MID_COEFF * mt * t * cx + t * t * end.x,
          y: mt * mt * start.y + QUAD_BEZIER_MID_COEFF * mt * t * cy + t * t * end.y,
        })
      }
      cur = end
    } else {
      i += 1
    }
  }
  return out
}
