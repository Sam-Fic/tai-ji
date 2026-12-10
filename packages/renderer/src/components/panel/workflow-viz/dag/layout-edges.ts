/**
 * layout-edges.ts —— D-1 边几何编排（设计 §2.5 C3 + D-P 端点模型）。形态折点构造
 * 纯函数在 layout-shapes.ts（计算器分层：合法输入恒产合法折点）；本层负责编排：
 * 边分类消费 / 超容量收编（D-P）/ 回边合并（D8）/ 端点分配（每端点至多 1 线、
 * 端点单向）/ 走廊与细道车道分配（D6：向下边靠右、向上边靠左）/ 徽章锚槽位
 *（A4 头带 + A9 行分配）。
 *
 * 装配序（确定性）：分类 → 收编 → 合并 → 端点分配 → 车道池分配（纵向跨度游程序）→
 * 逐边定型折点 → dag.edges 序输出。被合并/被收编边由主边承载几何（mergedEdgeIds /
 * absorbedEdgeIds 供几何检测器 noGeometry 豁免）。
 */
import type { WorkflowDag, WorkflowDagEdge, WorkflowDagLoop } from '@taiji/shared'
import { BADGE_BAND_ROW_H, CLUSTER_PAD_X, DAG_NODE_H, DAG_NODE_W, PREDICATE_BADGE_LINE_LIFT, PORT_OFFSETS, TOP_PORT_OFFSET, type DagLayout, type DagLayoutCluster, type DagLayoutNode } from './layout'
import type { DagPoint } from './geometry'
import {
  BUS_EDGE_OFFSET, GUTTER_LANE_STEP, SAME_COL_GUTTER_OFFSET,
  backBusPoints, backUPoints, bottomOf, busMainPoints, busStubPoints, forwardPoints, forwardSamePoints,
  forwardSkipPoints, roundedPath, selfLoopPoints,
  type BusGeometry,
} from './layout-shapes'
import type { DagEdgeShape } from './layout-topology'

/** 取半除数。 */
const HALF = 2
/** 同列右细道与回边 U 细道的车道容量（D-P 左/右带各 2 车道，超出收编总线）。 */
const GUTTER_LANE_CAPACITY = 2

/** 端点（D-P）：主体缘方位 + 缘上偏移。left/right ∈ PORT_OFFSETS；top ∈
 *  {TOP_PORT_OFFSET}（自环入）；bottom ∈ {中点}（回边底锚）。 */
export interface DagPort {
  side: 'left' | 'right' | 'top' | 'bottom'
  offset: number
}

/** 布局后的边几何：形态 + 端点 + 折点（严格轴对齐）+ 圆角 path + 徽章锚。 */
export interface DagLayoutEdge { // oe-exempt:20261002:framework:workflow-viz 路由产物数据形状类型——路由纯函数的输出契约（数据形状非抽象接口，layout-edges 单源）
  edge: WorkflowDagEdge
  /** 形态（C3 分类账定稿——检测器按 shape 断言方向/端点不变量）。 */
  shape: DagEdgeShape
  /** 主干折点序列（相邻两点恒共享 x 或 y；bus 形态 = 首源桩 → 末目标桩主干）。 */
  points: DagPoint[]
  /** SVG path d 串（fill:none；折点处小半径圆弧过渡）。 */
  d: string
  /** 端点（D-P）：主干折点首末端点。 */
  fromPort: DagPort
  toPort: DagPort
  /** 汇流总线桩段（bus 形态：主干外的源/目标桩——渲染层逐段画 path）。 */
  stubs?: DagPoint[][]
  /** 汇流总线收编边数（×N 徽章）。 */
  busCount?: number
  /** 汇流总线被收编的静态边 id（检测器 noGeometry 豁免集；主边自身不在内）。 */
  absorbedEdgeIds?: string[]
  /** 合并回边的循环标注（loops[].label 合并——D8/D7 修复：循环条件可见）。 */
  mergedLabels?: string[]
  /** 被 (from,to) 合并的其余回边 id（检测器 noGeometry 豁免集）。 */
  mergedEdgeIds?: string[]
  /** 谓词/总线徽章锚（conditional 或 bus 形态携带）。 */
  labelX?: number
  labelY?: number
}

/** 走廊车道成员（竖线段池——游程序错开，向下靠右/向上靠左）。 */
interface LaneMember {
  yLo: number
  yHi: number
  down: boolean
  laneX: number
  segKey: string
}

/** 边装配草稿（定型前中间形态）。 */
interface Draft {
  edge: WorkflowDagEdge
  order: number
  shape: DagEdgeShape
  points: DagPoint[]
  fromPort: DagPort
  toPort: DagPort
  stubs?: DagPoint[][]
  busCount?: number
  absorbed?: string[]
  mergedIds?: string[]
  mergedLabels?: string[]
  labelX?: number
  labelY?: number
}

/** 徽章带行 k 基线 y（layout.badgeBandBaseY 单源——行 0 基线 − k×行高）。 */
function badgeBandY(cluster: DagLayoutCluster, row: number): number {
  return cluster.badgeBandBaseY - BADGE_BAND_ROW_H * row
}

/**
 * 计算边几何（C3 全形态）。端点引用缺失的边不产出（防御解析器缺口，不抛）。
 */
export function layoutEdges(dag: WorkflowDag, layout: DagLayout): DagLayoutEdge[] {
  const nodes = layout.nodes
  // byId 取末副本（对复制节点与下方 colOfNode 首副本基不一致）；不可达前提 = 解析器边只连
  // single 节点（复制节点不作边端点）——放宽边规则时需同步此选择。
  const byId = new Map<string, DagLayoutNode>()
  for (const ln of nodes) byId.set(ln.node.id, ln)
  const clusters = layout.clusters
  const colOfNode = new Map<string, number>()
  for (const ln of nodes) {
    const col = clusters.findIndex((c) => c.phase === ln.node.phase && !c.scriptOnly)
    if (col >= 0 && !colOfNode.has(ln.node.id)) colOfNode.set(ln.node.id, col)
  }
  let deepestBottom = 0
  for (const ln of nodes) deepestBottom = Math.max(deepestBottom, bottomOf(ln))
  const orderOf = new Map<string, number>()
  dag.edges.forEach((e, i) => orderOf.set(e.id, i))
  const loopLabels = loopLabelByEdge(dag.loops)

  // ── 总线收编集 + 回边合并（模块级纯函数——D-C 族/超容量 ad-hoc + 同对合并）──
  const { busEdgeIds, busByLane } = buildBusRegistry(dag, layout)
  const mergedOf = mergeBackEdges(dag, layout, busEdgeIds)
  // absorbed 集（值展开）：这些边由主边承载几何，装配时跳过
  const absorbedEdgeIdSet = new Set<string>()
  for (const list of mergedOf.values()) {
    for (const id of list) absorbedEdgeIdSet.add(id)
  }

  // ── 端点分配表（D-P：分配序固定保证确定性；每端点至多 1 线由占用表构造保证）──
  const rightUsed = new Map<string, Set<number>>()
  const leftUsed = new Map<string, Set<number>>()
  const usedOf = (table: Map<string, Set<number>>, nodeId: string): Set<number> => {
    const set = table.get(nodeId) ?? new Set<number>()
    table.set(nodeId, set)
    return set
  }
  const takeOffset = (table: Map<string, Set<number>>, nodeId: string, candidates: readonly number[]): number => {
    const set = usedOf(table, nodeId)
    for (const o of candidates) {
      if (!set.has(o)) { set.add(o); return o }
    }
    return candidates[candidates.length - 1]
  }
  const ports = new Map<string, { from: DagPort; to: DagPort }>()
  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined || busEdgeIds.has(e.id)) continue
    if (shape === 'self-loop') {
      takeOffset(rightUsed, e.from, [PORT_OFFSETS[0]])
      ports.set(e.id, { from: { side: 'right', offset: PORT_OFFSETS[0] }, to: { side: 'top', offset: TOP_PORT_OFFSET } })
      continue
    }
    if (shape === 'forward-same') {
      // 同列前向：出优先 33、入优先 22（D-P 中继卡两端点）；同列扇入 2 时入顺延 33/11
      const fo = takeOffset(rightUsed, e.from, [PORT_OFFSETS[2], PORT_OFFSETS[1], PORT_OFFSETS[0]])
      const fi = takeOffset(rightUsed, e.to, [PORT_OFFSETS[1], PORT_OFFSETS[2], PORT_OFFSETS[0]])
      ports.set(e.id, { from: { side: 'right', offset: fo }, to: { side: 'right', offset: fi } })
      continue
    }
    if (shape === 'forward' || shape === 'forward-skip') {
      // 方向化端点序（D6 桩段错位配套）：下行边升序取（11/22/33）、上行边降序取
      //（33/22/11）——跨向边的桩段 y 结构性错开（同行的 down 出桩与 up 出桩差 22px），
      // 走廊内「出桩 × 入桩」同 y 交叠构造性不存在
      const srcNode = byId.get(e.from)
      const dstNode = byId.get(e.to)
      const downward = (dstNode?.y ?? 0) >= (srcNode?.y ?? 0)
      const cands = downward ? PORT_OFFSETS : [...PORT_OFFSETS].reverse()
      const fo = takeOffset(rightUsed, e.from, cands)
      const fi = takeOffset(leftUsed, e.to, cands)
      ports.set(e.id, { from: { side: 'right', offset: fo }, to: { side: 'left', offset: fi } })
      continue
    }
    const bottom: DagPort = { side: 'bottom', offset: DAG_NODE_H / HALF }
    ports.set(e.id, { from: bottom, to: bottom })
  }

  // ── 车道池收集（走廊竖线段按段序；同列右细道段）──
  const corridorCenter = new Map<number, number>()
  for (let c = 0; c + 1 < clusters.length; c++) {
    const l = clusters[c]
    const r = clusters[c + 1]
    corridorCenter.set(c, (l.x + l.width + r.x) / HALF)
  }
  const corridors = new Map<number, LaneMember[]>()
  const gutterSegs = new Map<number, Array<{ yLo: number; yHi: number; segKey: string }>>()
  const segKeyOf = (edgeId: string, k: number): string => (k === 0 ? edgeId : `${edgeId}#k${k}`)
  const addCorridor = (col: number, yLo: number, yHi: number, segKey: string): void => {
    const list = corridors.get(col) ?? []
    list.push({ yLo: Math.min(yLo, yHi), yHi: Math.max(yLo, yHi), down: yHi > yLo, laneX: 0, segKey })
    corridors.set(col, list)
  }
  const busLaneKeyOf = (edgeId: string): string | undefined =>
    [...busByLane.entries()].find(([, f]) => f.edgeIds.includes(edgeId))?.[0]
  const busFamilyEdgesOf = (edgeId: string): string[] | undefined =>
    [...busByLane.values()].find((f) => f.edgeIds.includes(edgeId))?.edgeIds

  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined || busEdgeIds.has(e.id) || absorbedEdgeIdSet.has(e.id)) continue
    const p = ports.get(e.id)
    const from = byId.get(e.from)
    const to = byId.get(e.to)
    if (!p || !from || !to) continue
    if (shape === 'forward') {
      addCorridor(colOfNode.get(e.from) ?? 0, from.y + p.from.offset, to.y + p.to.offset, e.id)
    } else if (shape === 'forward-skip') {
      const srcCol = colOfNode.get(e.from) ?? 0
      const laneYs = layout.skipLanes.get(e.id) ?? []
      let curY = from.y + p.from.offset
      for (let k = 0; k <= laneYs.length; k++) {
        const nextY = k < laneYs.length ? laneYs[k] : to.y + p.to.offset
        addCorridor(srcCol + k, curY, nextY, segKeyOf(e.id, k))
        curY = nextY
      }
    } else if (shape === 'forward-same') {
      const col = colOfNode.get(e.from) ?? 0
      const list = gutterSegs.get(col) ?? []
      const y1 = from.y + p.from.offset
      const y2 = to.y + p.to.offset
      list.push({ yLo: Math.min(y1, y2), yHi: Math.max(y1, y2), segKey: e.id })
      gutterSegs.set(col, list)
    }
  }
  // 相邻列总线干线竖线段入池（跨列总线干线走虚行，不占走廊竖线）
  for (const [laneKey, family] of busByLane) {
    void laneKey
    if (family.sourceIds.length === 0 || family.targetIds.length === 0) continue
    const srcCol = Math.min(...family.sourceIds.map((id) => colOfNode.get(id) ?? 0))
    const tgtCol = Math.max(...family.targetIds.map((id) => colOfNode.get(id) ?? 0))
    if (tgtCol - srcCol !== 1) continue
    const srcNode = family.sourceIds.map((id) => byId.get(id)).find((n): n is DagLayoutNode => n !== undefined)
    const tgtNode = family.targetIds.map((id) => byId.get(id)).find((n): n is DagLayoutNode => n !== undefined)
    if (!srcNode || !tgtNode) continue
    addCorridor(srcCol, srcNode.y + PORT_OFFSETS[1], tgtNode.y + PORT_OFFSETS[1], `bus:${family.edgeIds[0]}`)
  }

  // ── 车道分配（D6：向下边靠右、向上边靠左；纵向跨度游程序铺开）──
  const corridorLane = new Map<string, number>()
  for (const [col, list] of corridors) {
    const center = corridorCenter.get(col) ?? 0
    const runsOf = (pool: LaneMember[]): LaneMember[][] => {
      const sorted = [...pool].sort((a, b) => a.yLo - b.yLo || a.yHi - b.yHi)
      const out: LaneMember[][] = []
      const maxHi: number[] = []
      for (const m of sorted) {
        const fit = out.findIndex((_, i) => m.yLo > maxHi[i])
        if (fit === -1) { out.push([m]); maxHi.push(m.yHi) } else { out[fit].push(m); maxHi[fit] = Math.max(maxHi[fit], m.yHi) }
      }
      return out
    }
    const down = runsOf(list.filter((m) => m.down))
    const up = runsOf(list.filter((m) => !m.down))
    down.forEach((run, ri) => {
      for (const m of run) { m.laneX = center + GUTTER_LANE_STEP / HALF + ri * GUTTER_LANE_STEP; corridorLane.set(m.segKey, m.laneX) }
    })
    up.forEach((run, ri) => {
      for (const m of run) { m.laneX = center - GUTTER_LANE_STEP / HALF - ri * GUTTER_LANE_STEP; corridorLane.set(m.segKey, m.laneX) }
    })
  }
  // 同列右细道车道（2 档游程；第 3 游程 lane = −1 → 收编列右外总线）
  const gutterLane = new Map<string, number>()
  for (const list of gutterSegs.values()) {
    const sorted = [...list].sort((a, b) => a.yLo - b.yLo || a.yHi - b.yHi)
    const runHi: number[] = []
    for (const m of sorted) {
      const fit = runHi.findIndex((hi) => m.yLo > hi)
      let lane: number
      if (fit === -1) { lane = runHi.length; runHi.push(m.yHi) } else { lane = fit; runHi[fit] = Math.max(runHi[fit], m.yHi) }
      gutterLane.set(m.segKey, lane < GUTTER_LANE_CAPACITY ? lane : -1)
    }
  }

  // ── 逐边定型 ──
  const gutterXOf = (col: number, lane: number): number =>
    clusters[col].x + CLUSTER_PAD_X + DAG_NODE_W + SAME_COL_GUTTER_OFFSET + lane * GUTTER_LANE_STEP
  const drafts: Draft[] = []
  // 头带徽章行分配（按 dag.edges 序逐列计数——与 layout.badgeBandRows 计数序一致）
  const badgeRowCursor = new Map<number, number>()
  const nextBadgeRow = (col: number): number => {
    const k = badgeRowCursor.get(col) ?? 0
    badgeRowCursor.set(col, k + 1)
    return k
  }
  // 同列 back-u 车道计数器（装配作用域内逐列递增——闭包状态，无跨调用泄漏）
  const backUCounter = new Map<number, number>()
  const nextBackULane = (col: number): number => {
    const k = backUCounter.get(col) ?? 0
    backUCounter.set(col, k + 1)
    return k
  }
  /** 头带徽章锚（同列/跳列/回边 conditional 与总线 ×N：目标列或源列头带槽位）。 */
  const bandAnchor = (col: number): { labelX?: number; labelY?: number } => {
    const cluster = clusters[col]
    if (cluster === undefined) return {}
    const k = nextBadgeRow(col)
    return { labelX: cluster.x + cluster.width / HALF, labelY: badgeBandY(cluster, k) }
  }

  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined) continue
    const from = byId.get(e.from)
    const to = byId.get(e.to)
    if (!from || !to) continue
    const mergedIds = mergedOf.get(e.id) ?? []
    const labels = collectLabels(e.id, mergedIds, loopLabels)
    const base = {
      edge: e,
      order: orderOf.get(e.id) ?? 0,
      shape,
      fromPort: ports.get(e.id)?.from ?? { side: 'bottom' as const, offset: 0 },
      toPort: ports.get(e.id)?.to ?? { side: 'bottom' as const, offset: 0 },
      mergedIds,
      mergedLabels: labels,
    }

    // 汇流总线（族首边承载几何；同族其余边 absorbed）
    const family = busFamilyEdgesOf(e.id)
    if (family !== undefined) {
      const laneKey = busLaneKeyOf(e.id)
      if (laneKey === undefined || family[0] !== e.id) continue
      const geo = busGeometryOf(laneKey, busByLane.get(laneKey), byId, colOfNode, clusters, layout)
      if (!geo) continue
      const tgtCol = Math.max(...busByLane.get(laneKey)?.targetIds.map((id) => colOfNode.get(id) ?? 0) ?? [0])
      const anchor = bandAnchor(tgtCol)
      drafts.push({
        ...base,
        shape: 'bus',
        fromPort: { side: 'right', offset: PORT_OFFSETS[1] },
        toPort: { side: 'left', offset: PORT_OFFSETS[1] },
        points: busMainPoints(geo),
        stubs: busStubPoints(geo),
        busCount: family.length,
        absorbed: family.filter((id) => id !== e.id),
        mergedIds: base.mergedIds,
        mergedLabels: base.mergedLabels,
        labelX: anchor.labelX ?? (geo.busXs + geo.busXt) / HALF,
        labelY: anchor.labelY,
      })
      continue
    }
    if (absorbedEdgeIdSet.has(e.id)) continue
    const p = ports.get(e.id)
    if (!p) continue

    if (shape === 'self-loop') {
      drafts.push({ ...base, points: selfLoopPoints(from) })
      continue
    }
    if (shape === 'back-bus') {
      drafts.push({ ...base, points: backBusPoints(from, to, deepestBottom, nodes) })
      continue
    }
    if (shape === 'back-u') {
      // 同列回边左细道分 2 车道（列序计数）；第 3 条起走底部总线形态
      const col = colOfNode.get(e.from) ?? 0
      const laneIdx = nextBackULane(col)
      if (laneIdx >= GUTTER_LANE_CAPACITY) {
        drafts.push({ ...base, points: backBusPoints(from, to, deepestBottom, nodes) })
        continue
      }
      const anchor = e.predicate !== undefined ? bandAnchor(col) : {}
      drafts.push({ ...base, points: backUPoints(from, to, laneIdx), ...anchor })
      continue
    }
    if (shape === 'forward-same') {
      const col = colOfNode.get(e.from) ?? 0
      const lane = gutterLane.get(e.id) ?? 0
      if (lane < 0) {
        // 细道车道满（D-P 超容量）→ 列右外迷你总线（桩-总线-桩，N=1）
        const cluster = clusters[col]
        const busX = cluster.x + cluster.width + BUS_EDGE_OFFSET
        const geo: BusGeometry = {
          sources: [{ node: from, y: from.y + p.from.offset }],
          targets: [{ node: to, y: to.y + p.to.offset }],
          busXs: busX,
          busXt: busX,
          trunkMids: [{ x: busX, y: (from.y + p.from.offset + to.y + p.to.offset) / HALF }],
        }
        drafts.push({
          ...base,
          shape: 'bus',
          fromPort: { side: 'right', offset: p.from.offset },
          toPort: { side: 'left', offset: p.to.offset },
          points: busMainPoints(geo),
        })
        continue
      }
      const anchor = e.predicate !== undefined ? bandAnchor(colOfNode.get(e.to) ?? col) : {}
      drafts.push({ ...base, points: forwardSamePoints(from, to, p.from.offset, p.to.offset, gutterXOf(col, lane)), ...anchor })
      continue
    }
    if (shape === 'forward') {
      const col = colOfNode.get(e.from) ?? 0
      const laneX = corridorLane.get(e.id)
      const points = forwardPoints(from, to, p.from.offset, p.to.offset, laneX ?? corridorCenter.get(col) ?? from.x + DAG_NODE_W)
      const anchor = e.predicate !== undefined
        ? { labelX: (from.x + DAG_NODE_W + to.x) / HALF, labelY: (from.y + p.from.offset + to.y + p.to.offset) / HALF - PREDICATE_BADGE_LINE_LIFT }
        : {}
      drafts.push({ ...base, points, ...anchor })
      continue
    }
    // forward-skip：竖线段车道按段序取；conditional 徽章走目标列头带
    const srcCol = colOfNode.get(e.from) ?? 0
    const laneYs = layout.skipLanes.get(e.id) ?? []
    const laneXs: number[] = []
    for (let k = 0; k <= laneYs.length; k++) {
      laneXs.push(corridorLane.get(segKeyOf(e.id, k)) ?? corridorCenter.get(srcCol + k) ?? from.x + DAG_NODE_W)
    }
    const anchor = e.predicate !== undefined ? bandAnchor(colOfNode.get(e.to) ?? srcCol) : {}
    drafts.push({ ...base, points: forwardSkipPoints(from, to, p.from.offset, p.to.offset, laneXs, laneYs), ...anchor })
  }

  return drafts
    .sort((a, b) => a.order - b.order)
    .map((d) => ({
      edge: d.edge,
      shape: d.shape,
      points: d.points,
      d: roundedPath(d.points),
      fromPort: d.fromPort,
      toPort: d.toPort,
      stubs: d.stubs,
      busCount: d.busCount,
      absorbedEdgeIds: d.absorbed,
      mergedLabels: d.mergedLabels,
      mergedEdgeIds: d.mergedIds,
      labelX: d.labelX,
      labelY: d.labelY,
    }))

}

/** 总线收编族（laneKey → 族边集 + 桩成员）。 */
interface BusRegistry {
  busEdgeIds: Set<string>
  busByLane: Map<string, { edgeIds: string[]; sourceIds: string[]; targetIds: string[] }>
}

/**
 * 总线收编注册表（D-C 族 + 超容量 ad-hoc）：并行组族先注册；跨列出/入端点超容量
 *（3 端点 − 同列占用 − 自环占用）的节点，其跨列边收编为 ad-hoc 族（laneKey 取族内
 * 首个携带虚行的边——干线横段复用其虚行 y）。
 */
function buildBusRegistry(
  dag: WorkflowDag,
  layout: DagLayout,
): BusRegistry {
  const busByLane = new Map<string, { edgeIds: string[]; sourceIds: string[]; targetIds: string[] }>()
  const addBusFamily = (edgeIds: string[], sourceIds: string[], targetIds: string[], laneKey: string): void => {
    const existing = busByLane.get(laneKey)
    if (existing) {
      for (const id of edgeIds) if (!existing.edgeIds.includes(id)) existing.edgeIds.push(id)
      return
    }
    busByLane.set(laneKey, { edgeIds, sourceIds, targetIds })
  }
  for (const f of layout.busFamilies) {
    addBusFamily(f.edgeIds, f.sourceIds, f.targetIds, `bus:${f.edgeIds[0]}`)
  }
  const busEdgeIds = new Set<string>()
  const selfLoopNodeIds = new Set<string>()
  for (const e of dag.edges) {
    if (e.kind === 'loop-back' && e.from === e.to) selfLoopNodeIds.add(e.from)
  }
  const sameColOut = new Set<string>()
  const sameColIn = new Set<string>()
  const outCount = new Map<string, number>()
  const inCount = new Map<string, number>()
  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined) continue
    if (shape === 'forward-same') { sameColOut.add(e.from); sameColIn.add(e.to); continue }
    if (shape !== 'forward' && shape !== 'forward-skip') continue
    outCount.set(e.from, (outCount.get(e.from) ?? 0) + 1)
    inCount.set(e.to, (inCount.get(e.to) ?? 0) + 1)
  }
  // 跨列出/入容量 = 3 端点 − 同列占用（出下四分位 / 入中点）− 自环占用（出上四分位）
  const overNodes = new Set<string>()
  for (const [id, n] of outCount) {
    if (n > PORT_OFFSETS.length - (sameColOut.has(id) ? 1 : 0) - (selfLoopNodeIds.has(id) ? 1 : 0)) overNodes.add(id)
  }
  for (const [id, n] of inCount) {
    if (n > PORT_OFFSETS.length - (sameColIn.has(id) ? 1 : 0)) overNodes.add(id)
  }
  for (const nodeId of overNodes) {
    const family = dag.edges.filter((e) => {
      const shape = layout.ledger.shapeOf.get(e.id)
      if (shape !== 'forward' && shape !== 'forward-skip') return false
      return e.from === nodeId || e.to === nodeId
    })
    if (family.length === 0) continue
    const laneEdge = family.find((e) => layout.skipLanes.has(e.id)) ?? family[0]
    addBusFamily(family.map((e) => e.id), [...new Set(family.map((e) => e.from))], [...new Set(family.map((e) => e.to))], laneEdge.id)
  }
  for (const family of busByLane.values()) {
    for (const id of family.edgeIds) busEdgeIds.add(id)
  }
  return { busEdgeIds, busByLane }
}

/**
 * 回边合并（D8）：同 (from,to) 的 back 形态边（含 self-loop 同卡）合并为一条主边，
 * 其余边 absorbed（检测器 noGeometry 豁免；loops[].label 由主边并集承载）。
 */
function mergeBackEdges(
  dag: WorkflowDag,
  layout: DagLayout,
  busEdgeIds: ReadonlySet<string>,
): Map<string, string[]> {
  const backGroups = new Map<string, WorkflowDagEdge[]>()
  for (const e of dag.edges) {
    if (busEdgeIds.has(e.id)) continue
    const shape = layout.ledger.shapeOf.get(e.id)
    const isBack = shape === 'back-bus' || shape === 'back-u' || shape === 'self-loop'
    if (!isBack) continue
    const key = `${e.from}\u0000${e.to}`
    const list = backGroups.get(key) ?? []
    list.push(e)
    backGroups.set(key, list)
  }
  const mergedOf = new Map<string, string[]>()
  for (const list of backGroups.values()) {
    for (let i = 1; i < list.length; i++) {
      const primary = mergedOf.get(list[0].id) ?? []
      primary.push(list[i].id)
      mergedOf.set(list[0].id, primary)
    }
  }
  return mergedOf
}

/** bus 族几何输入装配（桩 y 升序 / 总线 x / 干线折点——跨列经虚行）。 */
function busGeometryOf(
  laneKey: string,
  family: { edgeIds: string[]; sourceIds: string[]; targetIds: string[] } | undefined,
  byId: Map<string, DagLayoutNode>,
  colOfNode: Map<string, number>,
  clusters: DagLayoutCluster[],
  layout: DagLayout,
): BusGeometry | null {
  if (family === undefined) return null
  const srcNodes = family.sourceIds.map((id) => byId.get(id)).filter((n): n is DagLayoutNode => n !== undefined)
  const tgtNodes = family.targetIds.map((id) => byId.get(id)).filter((n): n is DagLayoutNode => n !== undefined)
  if (srcNodes.length === 0 || tgtNodes.length === 0) return null
  const srcCol = Math.min(...srcNodes.map((n) => colOfNode.get(n.node.id) ?? 0))
  const tgtCol = Math.max(...tgtNodes.map((n) => colOfNode.get(n.node.id) ?? 0))
  const srcCluster = clusters[srcCol]
  const tgtCluster = clusters[tgtCol]
  if (srcCluster === undefined || tgtCluster === undefined) return null
  const busXs = srcCluster.x + srcCluster.width + BUS_EDGE_OFFSET
  const busXt = tgtCluster.x - BUS_EDGE_OFFSET
  const sources = [...srcNodes]
    .sort((a, b) => a.y - b.y)
    .map((n) => ({ node: n, y: n.y + PORT_OFFSETS[1] }))
  const targets = [...tgtNodes]
    .sort((a, b) => a.y - b.y)
    .map((n) => ({ node: n, y: n.y + PORT_OFFSETS[1] }))
  // 干线横行：族 laneKey 命中的虚行 → 族内任意边的虚行（ad-hoc 收编形态）→ 中点单段
  const lanes = layout.skipLanes.get(laneKey)
    ?? family.edgeIds.map((id) => layout.skipLanes.get(id)).find((l): l is number[] => l !== undefined)
    ?? []
  const trunkMids: DagPoint[] = []
  if (lanes.length === 0) {
    const midY = (sources[0].y + targets[targets.length - 1].y) / HALF
    trunkMids.push({ x: busXs, y: midY }, { x: busXt, y: midY })
  } else {
    for (const laneY of lanes) trunkMids.push({ x: busXs, y: laneY }, { x: busXt, y: laneY })
  }
  return { sources, targets, busXs, busXt, trunkMids }
}

/** loops[].label 按 backEdgeId 索引（合并回边的循环标注收集）。 */
function loopLabelByEdge(loops: WorkflowDagLoop[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const loop of loops) {
    if (loop.label === undefined) continue
    const list = out.get(loop.backEdgeId) ?? []
    list.push(loop.label)
    out.set(loop.backEdgeId, list)
  }
  return out
}

/** 主边 + 被合并边的循环标注并集（去重保序）。 */
function collectLabels(edgeId: string, mergedEdges: string[], loopLabels: Map<string, string[]>): string[] {
  const out: string[] = []
  for (const id of [edgeId, ...mergedEdges]) {
    for (const label of loopLabels.get(id) ?? []) {
      if (!out.includes(label)) out.push(label)
    }
  }
  return out
}
