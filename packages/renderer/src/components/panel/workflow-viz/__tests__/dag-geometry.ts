/**
 * dag-geometry.ts —— workflow DAG 几何检测器（白盒测试资产，D-1 阶段 4 检测器
 * 入仓）。消费 layoutDag + layoutEdges 纯函数产物，断言设计 §2.5 C4 / V4 不变量：
 *
 * - 零穿卡：任何边任何段（含总线桩段）不与节点障碍盒（主体 + 实例卡区）内部相交。
 * - 端点合法（D-P）：每边端点 side/offset 落在合法值域（left/right ∈ PORT_OFFSETS、
 *   top ∈ {TOP_PORT_OFFSET}、bottom ∈ {中点}）。
 * - 端点唯一：每端点至多 1 条线（端点单向由键唯一性断言——被合并/被收编边豁免）。
 * - 零共线：任何两段非共端点重叠 = 缺陷（总线桩-总线交汇、锚点干段按共享端点豁免）。
 * - 徽章三零：谓词/总线徽章不压卡、不压线、不互叠。
 * - 无几何归零：DAG 每条边要么有几何、要么被主边承载（absorbedEdgeIds /
 *   mergedEdgeIds 覆盖）——自环有几何（D-B），不静默丢边。
 * - 方向不变量（V4-1）：前向形态边 colDelta ≥ 0 且同列时 rowDelta ≥ 0——「回跳」
 *   与「同列向上」形态在拓扑列式布局下结构性不存在。
 * - 表层（C5/C6）：0 节点无分区；窄条宽 28；标题常显宽 ≤ 分区宽 − 24。
 *
 * 检测原语（segHitsBox / collinearOverlap 等）与被检测对象同源（dag/geometry.ts），
 * 防检测口径漂移。
 */
import type { WorkflowDag, WorkflowDagEdge } from '@taiji/shared'
import { DAG_NODE_W, PORT_OFFSETS, TOP_PORT_OFFSET, DAG_NODE_H, SCRIPT_ONLY_W, titleWidthPx, type DagLayout, type DagLayoutNode } from '../dag/layout'
import type { DagLayoutEdge } from '../dag/layout-edges'
import { boxesOverlap, collinearOverlap, COINCIDE_EPS, obstacleBox, segHitsBox, segmentsOf, type Box, type DagPoint, type Seg } from '../dag/geometry'

/** 检测缺陷清单（全空 = 全绿）。 */
export type GeometryReport = {
  /** 穿卡段（边 × 节点）。 */
  pierces: Array<{ edgeId: string; nodeId: string; kind: 'endpoint' | 'other' }>
  /** 端点值域非法。 */
  portIllegal: Array<{ edgeId: string; side: 'from' | 'to'; detail: string }>
  /** 端点冲突（同端点 ≥2 线）。 */
  portConflicts: Array<{ key: string; edges: string[] }>
  /** 非共端点共线重叠段对。 */
  collinear: Array<{ a: string; b: string; len: number }>
  /** 徽章压卡 / 压线 / 互叠。 */
  badgeOverCard: string[]
  badgeOverLine: string[]
  badgeOverBadge: string[]
  /** 无几何且未被主边承载的边。 */
  noGeometry: string[]
  /** 前向形态边的回跳 / 同列向上。 */
  backwardEdges: string[]
  sameColumnUpward: string[]
  /** 表层：0 节点分区残留 / 窄条宽度错 / 标题溢出。 */
  zeroNodeClusters: boolean
  scriptOnlyWidthWrong: string[]
  titleOverflow: string[]
}

/** 汇总判定（测试断言入口：expect(report.ok).toBe(true)）。 */
export function reportOk(r: GeometryReport): boolean {
  return r.pierces.length === 0
    && r.portIllegal.length === 0
    && r.portConflicts.length === 0
    && r.collinear.length === 0
    && r.badgeOverCard.length === 0
    && r.badgeOverLine.length === 0
    && r.badgeOverBadge.length === 0
    && r.noGeometry.length === 0
    && r.backwardEdges.length === 0
    && r.sameColumnUpward.length === 0
    && !r.zeroNodeClusters
    && r.scriptOnlyWidthWrong.length === 0
    && r.titleOverflow.length === 0
}

/** 检测器入口：dag + 布局产物 + 边几何 → 缺陷清单。 */
export function checkGeometry(dag: WorkflowDag, layout: DagLayout, edges: DagLayoutEdge[]): GeometryReport {
  const report: GeometryReport = {
    pierces: [], portIllegal: [], portConflicts: [], collinear: [],
    badgeOverCard: [], badgeOverLine: [], badgeOverBadge: [],
    noGeometry: [], backwardEdges: [], sameColumnUpward: [],
    zeroNodeClusters: false, scriptOnlyWidthWrong: [], titleOverflow: [],
  }
  const obstacles = layout.nodes.map((ln) => ({ ln, box: obstacleBox(ln, DAG_NODE_W) }))
  const drawn = new Map<string, DagLayoutEdge>()
  for (const le of edges) drawn.set(le.edge.id, le)

  // 无几何归零（被收编/被合并边由主边承载）
  const covered = new Set<string>(edges.map((le) => le.edge.id))
  for (const le of edges) {
    for (const id of le.absorbedEdgeIds ?? []) covered.add(id)
    for (const id of le.mergedEdgeIds ?? []) covered.add(id)
  }
  for (const e of dag.edges) {
    if (!covered.has(e.id)) report.noGeometry.push(e.id)
  }

  // C5 表层
  if (dag.nodes.length === 0 && layout.clusters.length > 0) report.zeroNodeClusters = true
  for (const c of layout.clusters) {
    if (c.scriptOnly && c.width !== SCRIPT_ONLY_W) report.scriptOnlyWidthWrong.push(c.phase)
    if (!c.scriptOnly && titleWidthPx(c.titleText) > c.width - 24 + COINCIDE_EPS) report.titleOverflow.push(c.phase)
  }

  // 全部分段（含总线桩段）
  const allSegs: Seg[] = []
  for (const le of edges) {
    allSegs.push(...segmentsOf(le.edge.id, le.points))
    const stubs = le.stubs ?? []
    stubs.forEach((stub, i) => allSegs.push(...segmentsOf(`${le.edge.id}#stub${i}`, stub)))
  }

  // 端点合法 + 唯一 + 方向不变量
  const portOwners = new Map<string, Set<string>>()
  const colOf = columnOf(layout)
  const rowOf = rowIndexOf(layout)
  const shapeOf = new Map(edges.map((le) => [le.edge.id, le.shape] as const))
  for (const e of dag.edges) {
    const shape = shapeOf.get(e.id)
    if (shape === undefined) continue // 被收编/被合并：几何由主边承载
    const le = drawn.get(e.id)
    if (!le) continue
    checkPort(report, e, 'from', le.fromPort)
    checkPort(report, e, 'to', le.toPort)
    for (const [side, port] of [['from', le.fromPort], ['to', le.toPort]] as const) {
      const node = side === 'from' ? e.from : e.to
      const key = `${node}|${port.side}|${port.offset}`
      const owners = portOwners.get(key) ?? new Set<string>()
      owners.add(e.id)
      portOwners.set(key, owners)
    }
    // 方向不变量：非 loop-back 静态边的前向形态必须 colDelta ≥ 0；同列前向 rowDelta ≥ 0
    if (e.kind !== 'loop-back' && (shape === 'forward' || shape === 'forward-skip' || shape === 'forward-same')) {
      const fc = colOf.get(e.from)
      const tc = colOf.get(e.to)
      if (fc !== undefined && tc !== undefined) {
        if (tc < fc) report.backwardEdges.push(e.id)
        if (tc === fc) {
          const rf = rowOf.get(e.from)
          const rt = rowOf.get(e.to)
          if (rf !== undefined && rt !== undefined && rt < rf) report.sameColumnUpward.push(e.id)
        }
      }
    }
  }
  for (const [key, owners] of portOwners) {
    if (owners.size > 1) report.portConflicts.push({ key, edges: [...owners] })
  }

  // 零穿卡（锚定端点卡贴边不算——开区间谓词内建）
  for (const seg of allSegs) {
    const ownerEdge = drawn.get(seg.edgeId.split('#')[0]) ?? drawn.get(seg.edgeId)
    const endpointIds = ownerEdge ? [ownerEdge.edge.from, ownerEdge.edge.to] : []
    for (const { ln, box } of obstacles) {
      if (!segHitsBox(seg.a, seg.b, box)) continue
      report.pierces.push({
        edgeId: seg.edgeId,
        nodeId: ln.node.id,
        kind: endpointIds.includes(ln.node.id) ? 'endpoint' : 'other',
      })
    }
  }

  // 零共线（共享任一端点的重叠豁免——锚点干段 / 桩-总线交汇）
  for (let i = 0; i < allSegs.length; i++) {
    for (let j = i + 1; j < allSegs.length; j++) {
      const a = allSegs[i]
      const b = allSegs[j]
      const ov = collinearOverlap(a, b)
      if (ov <= COINCIDE_EPS) continue
      if (shareEndpoint(a, b)) continue
      report.collinear.push({ a: a.edgeId, b: b.edgeId, len: Math.round(ov) })
    }
  }

  // 徽章三零（conditional 谓词徽章 + bus ×N 徽章）
  const badgeBoxes: Array<{ id: string; box: Box }> = []
  for (const le of edges) {
    if (le.labelX === undefined || le.labelY === undefined) continue
    if (le.edge.kind !== 'conditional' && le.shape !== 'bus') continue
    const text = badgeText(le)
    const w = badgeWidth(text)
    badgeBoxes.push({ id: le.edge.id, box: { x0: le.labelX - w / 2, x1: le.labelX + w / 2, y0: le.labelY - 11, y1: le.labelY + 3 } })
  }
  for (const b of badgeBoxes) {
    for (const { ln, box } of obstacles) {
      if (boxesOverlap(b.box, box)) { report.badgeOverCard.push(`${b.id}:${ln.node.id}`); break }
    }
    for (const seg of allSegs) {
      const owner = seg.edgeId.split('#')[0]
      if (drawn.has(owner) && drawn.get(owner)?.edge.id === b.id) continue
      if (segHitsBox(seg.a, seg.b, b.box)) { report.badgeOverLine.push(`${b.id}:${seg.edgeId}`); break }
    }
  }
  for (let i = 0; i < badgeBoxes.length; i++) {
    for (let j = i + 1; j < badgeBoxes.length; j++) {
      if (boxesOverlap(badgeBoxes[i].box, badgeBoxes[j].box)) report.badgeOverBadge.push(`${badgeBoxes[i].id}~${badgeBoxes[j].id}`)
    }
  }
  return report
}

function checkPort(
  report: GeometryReport,
  e: WorkflowDagEdge,
  side: 'from' | 'to',
  port: { side: string; offset: number },
): void {
  if (port.side === 'left' || port.side === 'right') {
    if (!(PORT_OFFSETS as readonly number[]).includes(port.offset)) {
      report.portIllegal.push({ edgeId: e.id, side, detail: `${port.side}:${port.offset}` })
    }
    return
  }
  if (port.side === 'top') {
    if (port.offset !== TOP_PORT_OFFSET) report.portIllegal.push({ edgeId: e.id, side, detail: `top:${port.offset}` })
    return
  }
  if (port.side === 'bottom') {
    if (port.offset !== DAG_NODE_H / 2) report.portIllegal.push({ edgeId: e.id, side, detail: `bottom:${port.offset}` })
    return
  }
  report.portIllegal.push({ edgeId: e.id, side, detail: `unknown:${port.side}` })
}

function shareEndpoint(a: Seg, b: Seg): boolean {
  const same = (p: DagPoint, q: DagPoint): boolean => Math.abs(p.x - q.x) < COINCIDE_EPS && Math.abs(p.y - q.y) < COINCIDE_EPS
  return same(a.a, b.a) || same(a.a, b.b) || same(a.b, b.a) || same(a.b, b.b)
}

/** 列号（节点 x 聚类升序）。 */
function columnOf(layout: DagLayout): Map<string, number> {
  const xs = [...new Set(layout.nodes.map((ln) => ln.x))].sort((a, b) => a - b)
  const out = new Map<string, number>()
  for (const ln of layout.nodes) out.set(ln.node.id, xs.indexOf(ln.x))
  return out
}

/** 列内行号（同列按 y 升序）。 */
function rowIndexOf(layout: DagLayout): Map<string, number> {
  const out = new Map<string, number>()
  const byX = new Map<number, DagLayoutNode[]>()
  for (const ln of layout.nodes) {
    const list = byX.get(ln.x) ?? []
    list.push(ln)
    byX.set(ln.x, list)
  }
  for (const [, list] of byX) {
    ;[...list].sort((a, b) => a.y - b.y).forEach((ln, i) => out.set(ln.node.id, i))
  }
  return out
}

/** 徽章显示文本（谓词截 40 / 总线 ×N——渲染侧同口径的估宽输入）。 */
function badgeText(le: DagLayoutEdge): string {
  if (le.shape === 'bus') return `×${le.busCount ?? 0}`
  const predicate = le.edge.predicate ?? ''
  return predicate.length > 40 ? `${predicate.slice(0, 40)}…` : predicate
}

/** 徽章宽估算（与 layout.predicateBadgeWidth 同口径：CJK 10 / ASCII 6 + pad 8）。 */
function badgeWidth(text: string): number {
  let w = 0
  for (let i = 0; i < text.length; i++) w += text.charCodeAt(i) > 0x2e80 ? 10 : 6
  return w + 8
}
