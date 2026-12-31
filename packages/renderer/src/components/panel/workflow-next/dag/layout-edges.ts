/**
 * layout-edges.ts —— D-1 边几何编排（C3 + D-P 端点模型）。形态折点构造纯函数在
 * layout-shapes.ts（计算器分层：合法输入恒产合法折点）；本层负责编排：边分类消费 /
 * 超容量收编（D-P）/ 回边合并 / 端点分配（每端点至多 1 线、端点单向）/ 走廊与细道
 * 车道分配（向下边靠右、向上边靠左）/ 徽章锚槽位。自 24aa44a52~1 恢复并移除
 * loop-back / 自环 / 循环标注合并（现行解析器不产回边——零生产者形态不留死代码）。
 *
 * 装配序（确定性）：分类 → 收编 → 合并 → 端点分配 → 车道池分配（纵向跨度游程序）→
 * 逐边定型折点 → dag.edges 序输出。被合并/被收编边由主边承载几何。
 *
 * 编排按「变化原因」分块：每个语义块 = 一个文件内私有子函数，layoutEdges 只留装配序；
 * 形态分派走查表，新增形态 = 新增一个 handler + 一条表项。
 */
import type { WorkflowDagEdge, WorkflowStaticDag } from '@taiji/shared/workflow-next'
import { BADGE_BAND_ROW_H, CLUSTER_PAD_X, DAG_NODE_W, PREDICATE_BADGE_LINE_LIFT, PORT_OFFSETS, type DagLayout, type DagLayoutCluster, type DagLayoutNode } from './layout'
import { allocatePorts, type DagPort, type EdgePorts } from './layout-ports'
import type { DagPoint } from './geometry'
import {
  BUS_EDGE_OFFSET, GUTTER_LANE_STEP, SAME_COL_GUTTER_OFFSET,
  backBusPoints, backUPoints, bottomOf, buildBusSegments, forwardPoints, forwardSamePoints,
  forwardSkipPoints, roundedPath,
  type BusSegments,
} from './layout-shapes'
import type { BusEdgeFamily, DagEdgeShape } from './layout-topology'

/** 取半除数。 */
const HALF = 2
/** 同列回边 U 左细道车道容量（左带 2 车道，超出走底部总线）；右细道超车道在列右走廊内等分扩展。 */
const GUTTER_LANE_CAPACITY = 2
/** 收编进总线的最小边数（同族 ≥2 条边才有汇流意义；不足保留逐边路由）。 */
const BUS_FAMILY_MIN_EDGES = 2

/** 端点（D-P）：主体缘方位 + 缘上偏移（定义在 layout-ports.ts，此处重导出保留公开面）。 */
export type { DagPort } from './layout-ports'

/** 布局后的边几何：形态 + 端点 + 折点（严格轴对齐）+ 圆角 path + 徽章锚。 */
export interface DagLayoutEdge { // oe-exempt:20261230:framework:workflow-dag 路由产物数据形状（路由纯函数的输出契约）
  edge: WorkflowDagEdge
  /** 形态（C3 分类账定稿——几何检测按 shape 断言方向/端点不变量）。 */
  shape: DagEdgeShape
  /** 主干折点序列（相邻两点恒共享 x 或 y；bus 形态 = 首源桩 → 末目标桩主干）。 */
  points: DagPoint[]
  /** SVG path d 串（fill:none；折点处小半径圆弧过渡）。 */
  d: string
  /** 端点（D-P）：主干折点首末端点。 */
  fromPort: DagPort; toPort: DagPort
  /** 汇流总线连通线段集（bus 形态：两侧竖总线 + 主干 + 源/目标支段）。 */
  busSegments?: BusSegments
  /** 汇流总线收编边数（×N 徽章）。 */
  busCount?: number
  /** 汇流总线被收编的静态边 id（几何检测 noGeometry 豁免集；主边自身不在内）。 */
  absorbedEdgeIds?: string[]
  /** 被 (from,to) 合并的其余回边 id（几何检测 noGeometry 豁免集）。 */
  mergedEdgeIds?: string[]
  /** 谓词/总线徽章锚（conditional 或 bus 形态携带）。 */
  labelX?: number; labelY?: number
}

/** 走廊车道成员（竖线段池——游程序错开，向下靠右/向上靠左）。 */
type LaneMember = {
  yLo: number; yHi: number; down: boolean
  laneX: number; segKey: string
}

/** 边装配草稿（定型前中间形态）。 */
type Draft = {
  edge: WorkflowDagEdge; order: number; shape: DagEdgeShape; points: DagPoint[]
  fromPort: DagPort; toPort: DagPort
  busSegments?: BusSegments; busCount?: number
  absorbed?: string[]; mergedIds?: string[]
  labelX?: number; labelY?: number
}


/** 总线收编族注册表（D-C 族 + 超容量 ad-hoc 族）：laneKey 唯一族键 + 按边 O(1) 反查所属族。 */
type BusRegistry = {
  busEdgeIds: Set<string>
  entryByEdge: Map<string, { laneKey: string; family: BusEdgeFamily }>
}

/**
 * 计算边几何（C3 全形态）。端点引用缺失的边不产出（防御解析器缺口，不抛）。
 * 装配序 = 装配上下文（定位表）→ 总线收编/回边合并（承载边裁决）→ 端点分配 →
 * 车道池收集与分配 → 逐边定型查表分派 → dag.edges 序输出。
 */
export function layoutEdges(dag: WorkflowStaticDag, layout: DagLayout): DagLayoutEdge[] {
  const assembly = buildEdgeAssembly(dag, layout)
  const registry = buildBusRegistry(dag, layout)
  const mergedOf = mergeBackEdges(dag, layout, registry.busEdgeIds)
  const absorbedEdgeIdSet = new Set<string>()
  for (const list of mergedOf.values()) for (const id of list) absorbedEdgeIdSet.add(id)
  const ports = allocatePorts(dag, layout, assembly.byId, registry.busEdgeIds)
  const pools = collectLaneSegments(dag, layout, assembly, ports, registry, absorbedEdgeIdSet)
  const ctx: ShapeContext = {
    ...assembly, ports,
    corridorLane: allocateCorridorLanes(pools.corridors, assembly.corridorCenter),
    gutterLane: allocateGutterLanes(pools.gutterSegs, layout),
    busEntryByEdge: registry.entryByEdge, mergedOf, absorbedEdgeIdSet,
  }
  const badge = createBadgeAllocator(layout.clusters)
  const drafts: Draft[] = []
  for (const e of dag.edges) {
    const draft = shapeEdge(e, ctx, badge)
    if (draft !== null) drafts.push(draft)
  }
  return finalizeDrafts(drafts)
}

// ── 装配上下文（layoutEdges 第一阶段：定位表 + 序位 + 走廊中心）──

/** 装配上下文（各阶段共享的派生表；分段/定型两阶段只读）。 */
type EdgeAssembly = {
  layout: DagLayout; clusters: DagLayoutCluster[]; nodes: DagLayoutNode[]
  /** 节点索引：byId 取末副本、colOfNode 取首副本（对复制节点基不一致）；不可达前提 =
   * 解析器边只连 single 节点——放宽边规则时需同步此选择。 */
  byId: Map<string, DagLayoutNode>
  colOfNode: Map<string, number>; deepestBottom: number
  /** 边 → dag.edges 序位（输出排序键）。 */
  orderOf: Map<string, number>
  /** 走廊中心 x（相邻列对；车道分配与 forward 兜底共用）。 */
  corridorCenter: Map<number, number>
}

/** 逐边定型上下文（装配上下文 + 分配表 + 收编/合并产物）。 */
type ShapeContext = EdgeAssembly & {
  ports: Map<string, EdgePorts>
  corridorLane: Map<string, number>; gutterLane: Map<string, number>
  busEntryByEdge: ReadonlyMap<string, { laneKey: string; family: BusEdgeFamily }>
  mergedOf: Map<string, string[]>; absorbedEdgeIdSet: Set<string>
}

/** 装配上下文构建（定位表各走一遍确定性扫描）。 */
function buildEdgeAssembly(dag: WorkflowStaticDag, layout: DagLayout): EdgeAssembly {
  const byId = new Map<string, DagLayoutNode>()
  for (const ln of layout.nodes) byId.set(ln.node.id, ln)
  let deepestBottom = 0
  for (const ln of layout.nodes) deepestBottom = Math.max(deepestBottom, bottomOf(ln))
  const orderOf = new Map<string, number>(); dag.edges.forEach((e, i) => orderOf.set(e.id, i))
  return {
    layout, clusters: layout.clusters, nodes: layout.nodes, byId,
    colOfNode: columnOfNode(layout.nodes, layout.clusters), deepestBottom, orderOf,
    corridorCenter: corridorCenterOf(layout.clusters),
  }
}

/** 节点 → 所在非 scriptOnly 列（首副本胜出——语义见 EdgeAssembly.byId 注释）。 */
function columnOfNode(nodes: DagLayoutNode[], clusters: DagLayoutCluster[]): Map<string, number> {
  const colOfNode = new Map<string, number>()
  for (const ln of nodes) {
    const col = clusters.findIndex((c) => c.phase === ln.node.phase && !c.scriptOnly)
    if (col >= 0 && !colOfNode.has(ln.node.id)) colOfNode.set(ln.node.id, col)
  }
  return colOfNode
}

/** 走廊中心 x（相邻列对：前列右缘 + 后列左缘取中）。 */
function corridorCenterOf(clusters: DagLayoutCluster[]): Map<number, number> {
  const corridorCenter = new Map<number, number>()
  for (let c = 0; c + 1 < clusters.length; c++) {
    const l = clusters[c]; const r = clusters[c + 1]
    corridorCenter.set(c, (l.x + l.width + r.x) / HALF)
  }
  return corridorCenter
}

// ── 总线收编注册表 + 回边合并（承载边裁决）──

/**
 * 总线收编注册表（D-C 族 + 超容量 ad-hoc）：共用 claimedEdgeIds 保证一条静态边最多被一族
 * 吸收（D-C 内置族先注册，ad-hoc 后注册）。ad-hoc 族按 (方向 out/in、hub、源列、目标列)
 * 分组建星形族——hub 只在一侧端点集中（不会同时出现在同族 sourceIds 与 targetIds），
 * 同族源列/目标列同质使两侧竖总线与水平支段对该族所有支段成立、支段不跨列穿卡。
 */
function buildBusRegistry(dag: WorkflowStaticDag, layout: DagLayout): BusRegistry {
  const busByLane = new Map<string, BusEdgeFamily>()
  const claimed = new Set<string>()
  const byId = new Map(dag.edges.map((e) => [e.id, e] as const))
  for (const f of layout.busFamilies) {
    const edges = f.edgeIds.map((id) => byId.get(id)).filter((e): e is WorkflowDagEdge => e !== undefined && !claimed.has(e.id))
    if (edges.length === 0) continue
    registerBusFamily(busByLane, edges, `bus:${f.edgeIds[0]}`, claimed)
  }
  const usage = scanEndpointUsage(dag, layout)
  registerAdhocBusFamilies(overCapacityNodeIds(usage), dag, layout, busByLane, claimed)
  const busEdgeIds = new Set<string>()
  const entryByEdge = new Map<string, { laneKey: string; family: BusEdgeFamily }>()
  for (const [laneKey, family] of busByLane) {
    for (const id of family.edgeIds) {
      busEdgeIds.add(id)
      if (!entryByEdge.has(id)) entryByEdge.set(id, { laneKey, family })
    }
  }
  return { busEdgeIds, entryByEdge }
}

/**
 * 族注册：只收未被 claimed 的边并登记 claimed；sourceIds/targetIds 从实际收编边 from/to
 * 派生（去重保序），从构造上保证「sourceIds 覆盖全部被吸收边 from、不多收无关节点」。
 * laneKey 用不复用的族语义键；键已存在时合并同时并集 edgeIds/sourceIds/targetIds。
 */
function registerBusFamily(
  busByLane: Map<string, BusEdgeFamily>,
  edges: readonly WorkflowDagEdge[],
  laneKey: string,
  claimed: Set<string>,
): void {
  const fresh = edges.filter((e) => !claimed.has(e.id))
  if (fresh.length === 0) return
  for (const e of fresh) claimed.add(e.id)
  const existing = busByLane.get(laneKey)
  if (existing) {
    existing.edgeIds = [...new Set([...existing.edgeIds, ...fresh.map((e) => e.id)])]
    existing.sourceIds = [...new Set([...existing.sourceIds, ...fresh.map((e) => e.from)])]
    existing.targetIds = [...new Set([...existing.targetIds, ...fresh.map((e) => e.to)])]
    return
  }
  busByLane.set(laneKey, {
    edgeIds: [...new Set(fresh.map((e) => e.id))],
    sourceIds: [...new Set(fresh.map((e) => e.from))],
    targetIds: [...new Set(fresh.map((e) => e.to))],
  })
}

/** 端点占用扫描产物（同列细道占用集 + 跨列出/入端点计数）。 */
type EndpointUsage = {
  sameColOut: Set<string>; sameColIn: Set<string>; outCount: Map<string, number>; inCount: Map<string, number>
}

function scanEndpointUsage(dag: WorkflowStaticDag, layout: DagLayout): EndpointUsage {
  const sameColOut = new Set<string>(); const sameColIn = new Set<string>()
  const outCount = new Map<string, number>(); const inCount = new Map<string, number>()
  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined) continue
    if (shape === 'forward-same') { sameColOut.add(e.from); sameColIn.add(e.to); continue }
    if (shape !== 'forward' && shape !== 'forward-skip') continue
    outCount.set(e.from, (outCount.get(e.from) ?? 0) + 1); inCount.set(e.to, (inCount.get(e.to) ?? 0) + 1)
  }
  return { sameColOut, sameColIn, outCount, inCount }
}

/** 跨列出/入超容量节点集（3 端点 − 同列占用（出下四分位 / 入中点））。 */
function overCapacityNodeIds(usage: EndpointUsage): Set<string> {
  const overNodes = new Set<string>()
  for (const [id, n] of usage.outCount) {
    if (n > PORT_OFFSETS.length - (usage.sameColOut.has(id) ? 1 : 0)) overNodes.add(id)
  }
  for (const [id, n] of usage.inCount) {
    if (n > PORT_OFFSETS.length - (usage.sameColIn.has(id) ? 1 : 0)) overNodes.add(id)
  }
  return overNodes
}

/** 节点单侧跨列边（dir='out' 该节点为源 / 'in' 为汇；forward/forward-skip 且非自环）。 */
function crossFamilyEdgesOf(
  dag: WorkflowStaticDag,
  layout: DagLayout,
  nodeId: string,
  dir: 'out' | 'in',
): WorkflowDagEdge[] {
  return dag.edges.filter((e) => {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape !== 'forward' && shape !== 'forward-skip') return false
    if (e.from === e.to) return false
    return dir === 'out' ? e.from === nodeId : e.to === nodeId
  })
}

/** 单个超容量 hub 单侧 ad-hoc 收编：按 (源列, 目标列) 分桶，桶内去 claimed 后 ≥2 条才成族。 */
function registerAdhocHubSide(
  hubId: string,
  dir: 'out' | 'in',
  dag: WorkflowStaticDag,
  layout: DagLayout,
  colOfNode: ReadonlyMap<string, number>,
  busByLane: Map<string, BusEdgeFamily>,
  claimed: Set<string>,
): void {
  const buckets = new Map<string, { srcCol: number; tgtCol: number; edges: WorkflowDagEdge[] }>()
  for (const e of crossFamilyEdgesOf(dag, layout, hubId, dir)) {
    if (claimed.has(e.id)) continue
    const sc = colOfNode.get(e.from)
    const tc = colOfNode.get(e.to)
    if (sc === undefined || tc === undefined || sc >= tc) continue
    const key = `${sc}->${tc}`
    const bucket = buckets.get(key) ?? { srcCol: sc, tgtCol: tc, edges: [] }
    bucket.edges.push(e)
    buckets.set(key, bucket)
  }
  const groups = [...buckets.values()].sort((a, b) => a.srcCol - b.srcCol || a.tgtCol - b.tgtCol)
  for (const g of groups) {
    const fresh = g.edges.filter((e) => !claimed.has(e.id))
    if (fresh.length < BUS_FAMILY_MIN_EDGES) continue
    registerBusFamily(busByLane, fresh, `bus:adhoc:${dir}:${hubId}:${g.srcCol}->${g.tgtCol}`, claimed)
  }
}

/** 超容量节点 ad-hoc 收编：hub 集合排序后按出方向、入方向顺序建族，方向间不混编。 */
function registerAdhocBusFamilies(
  overNodes: ReadonlySet<string>,
  dag: WorkflowStaticDag,
  layout: DagLayout,
  busByLane: Map<string, BusEdgeFamily>,
  claimed: Set<string>,
): void {
  const colOfNode = columnOfNode(layout.nodes, layout.clusters)
  const hubs = [...overNodes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const hubId of hubs) {
    registerAdhocHubSide(hubId, 'out', dag, layout, colOfNode, busByLane, claimed)
    registerAdhocHubSide(hubId, 'in', dag, layout, colOfNode, busByLane, claimed)
  }
}

/**
 * 回边合并：同 (from,to) 的 back 形态边合并为一条主边，其余边 absorbed
 *（几何检测 noGeometry 豁免）。
 */
function mergeBackEdges(dag: WorkflowStaticDag, layout: DagLayout, busEdgeIds: ReadonlySet<string>): Map<string, string[]> {
  const backGroups = new Map<string, WorkflowDagEdge[]>()
  for (const e of dag.edges) {
    if (busEdgeIds.has(e.id)) continue
    const shape = layout.ledger.shapeOf.get(e.id)
    const isBack = shape === 'back-bus' || shape === 'back-u'
    if (!isBack) continue
    const key = `${e.from}\u0000${e.to}`
    const list = backGroups.get(key) ?? []; list.push(e); backGroups.set(key, list)
  }
  const mergedOf = new Map<string, string[]>()
  for (const list of backGroups.values()) {
    for (let i = 1; i < list.length; i++) {
      const primary = mergedOf.get(list[0].id) ?? []; primary.push(list[i].id); mergedOf.set(list[0].id, primary)
    }
  }
  return mergedOf
}

// ── 车道池收集（走廊竖线段按段序；同列右细道段）──

/** 同列右细道段（车道容量超出转 −1 → 收编列右外总线）。 */
type GutterSeg = { yLo: number; yHi: number; segKey: string }

/** 走廊/细道分段池（车道分配的输入）。 */
type LaneSegmentPool = {
  corridors: Map<number, LaneMember[]>; gutterSegs: Map<number, GutterSeg[]>
}

/** 待分段边装配（端口已定、端点节点已解析）。 */
type SegmentedEdge = {
  e: WorkflowDagEdge; p: EdgePorts
  from: DagLayoutNode; to: DagLayoutNode
}

/** 分段收集上下文（走廊/细道两池 + 定位表）。 */
type SegmentContext = {
  layout: DagLayout; colOfNode: Map<string, number>
  corridors: Map<number, LaneMember[]>; gutterSegs: Map<number, GutterSeg[]>
}

/** 边折点段的走廊内唯一键（skip 形态按段序派生子键）。 */
const segKeyOf = (edgeId: string, k: number): string => (k === 0 ? edgeId : `${edgeId}#k${k}`)

/** 走廊竖线段入池（yLo/yHi 归一 + down 方向标记）。 */
function addCorridorMember(corridors: Map<number, LaneMember[]>, col: number, yLo: number, yHi: number, segKey: string): void {
  const list = corridors.get(col) ?? []
  list.push({ yLo: Math.min(yLo, yHi), yHi: Math.max(yLo, yHi), down: yHi > yLo, laneX: 0, segKey })
  corridors.set(col, list)
}

function collectForwardSegments(seg: SegmentedEdge, ctx: SegmentContext): void {
  addCorridorMember(ctx.corridors, ctx.colOfNode.get(seg.e.from) ?? 0, seg.from.y + seg.p.from.offset, seg.to.y + seg.p.to.offset, seg.e.id)
}

function collectSkipSegments(seg: SegmentedEdge, ctx: SegmentContext): void {
  const srcCol = ctx.colOfNode.get(seg.e.from) ?? 0
  const laneYs = ctx.layout.skipLanes.get(seg.e.id) ?? []
  let curY = seg.from.y + seg.p.from.offset
  for (let k = 0; k <= laneYs.length; k++) {
    const nextY = k < laneYs.length ? laneYs[k] : seg.to.y + seg.p.to.offset
    addCorridorMember(ctx.corridors, srcCol + k, curY, nextY, segKeyOf(seg.e.id, k))
    curY = nextY
  }
}

function collectGutterSegment(seg: SegmentedEdge, ctx: SegmentContext): void {
  const col = ctx.colOfNode.get(seg.e.from) ?? 0
  const list = ctx.gutterSegs.get(col) ?? []
  const y1 = seg.from.y + seg.p.from.offset; const y2 = seg.to.y + seg.p.to.offset
  list.push({ yLo: Math.min(y1, y2), yHi: Math.max(y1, y2), segKey: seg.e.id })
  ctx.gutterSegs.set(col, list)
}

/** 分段收集查表（形态 → 收集器；back/bus 不产走廊竖线段）。 */
const SEGMENT_COLLECTORS: Partial<Record<DagEdgeShape, (seg: SegmentedEdge, ctx: SegmentContext) => void>> = {
  'forward': collectForwardSegments,
  'forward-skip': collectSkipSegments,
  'forward-same': collectGutterSegment,
}

function collectLaneSegments(dag: WorkflowStaticDag, layout: DagLayout, assembly: EdgeAssembly, ports: ReadonlyMap<string, EdgePorts>, registry: BusRegistry, absorbedEdgeIdSet: ReadonlySet<string>): LaneSegmentPool {
  const corridors = new Map<number, LaneMember[]>(); const gutterSegs = new Map<number, GutterSeg[]>()
  const ctx: SegmentContext = { layout, colOfNode: assembly.colOfNode, corridors, gutterSegs }
  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined || registry.busEdgeIds.has(e.id) || absorbedEdgeIdSet.has(e.id)) continue
    const from = assembly.byId.get(e.from); const to = assembly.byId.get(e.to); const p = ports.get(e.id)
    if (!p || !from || !to) continue
    SEGMENT_COLLECTORS[shape]?.({ e, p, from, to }, ctx)
  }
  return { corridors, gutterSegs }
}

// ── 车道分配（D6：向下边靠右、向上边靠左；纵向跨度游程序铺开）──

/** 纵向跨度游程分箱（yLo 升序贪心：能塞进现有游程则塞，否则开新游程）。 */
function laneRunsOf(pool: LaneMember[]): LaneMember[][] {
  const sorted = [...pool].sort((a, b) => a.yLo - b.yLo || a.yHi - b.yHi)
  const out: LaneMember[][] = []; const maxHi: number[] = []
  for (const m of sorted) {
    const fit = out.findIndex((_, i) => m.yLo > maxHi[i])
    if (fit === -1) { out.push([m]); maxHi.push(m.yHi) } else { out[fit].push(m); maxHi[fit] = Math.max(maxHi[fit], m.yHi) }
  }
  return out
}

function allocateCorridorLanes(corridors: ReadonlyMap<number, LaneMember[]>, corridorCenter: ReadonlyMap<number, number>): Map<string, number> {
  const corridorLane = new Map<string, number>()
  for (const [col, list] of corridors) {
    const center = corridorCenter.get(col) ?? 0
    const down = laneRunsOf(list.filter((m) => m.down))
    const up = laneRunsOf(list.filter((m) => !m.down))
    down.forEach((run, ri) => { for (const m of run) { m.laneX = center + GUTTER_LANE_STEP / HALF + ri * GUTTER_LANE_STEP; corridorLane.set(m.segKey, m.laneX) } })
    up.forEach((run, ri) => { for (const m of run) { m.laneX = center - GUTTER_LANE_STEP / HALF - ri * GUTTER_LANE_STEP; corridorLane.set(m.segKey, m.laneX) } })
  }
  return corridorLane
}

/**
 * 同列右细道车道 x 分配（forward-same 全程右缘进出）：同列卡片右缘 x 相同，右细道全部落在
 * 「本列卡右缘」与「下一列卡左缘」（末列取画布宽）之间的外侧走廊带内；车道数超 2 条时在
 * 该走廊带内等分铺开——竖段 x 恒大于本列全部卡右缘、恒小于下一列卡左缘，水平桩段从卡右缘
 * 向右出到车道 x，构造性不穿任何卡体，也无需把溢出边转成反向总线。
 */
function allocateGutterLanes(gutterSegs: ReadonlyMap<number, GutterSeg[]>, layout: DagLayout): Map<string, number> {
  const gutterLane = new Map<string, number>()
  for (const [col, list] of gutterSegs) {
    const cluster = layout.clusters[col]
    if (cluster === undefined) continue
    const nodeRight = cluster.x + CLUSTER_PAD_X + DAG_NODE_W
    let nextNodeLeft = layout.width
    for (const ln of layout.nodes) {
      if (ln.x > nodeRight && ln.x < nextNodeLeft) nextNodeLeft = ln.x
    }
    const lo = nodeRight + SAME_COL_GUTTER_OFFSET
    const hi = Math.max(lo + 1, nextNodeLeft - SAME_COL_GUTTER_OFFSET / HALF)
    const sorted = [...list].sort((a, b) => a.yLo - b.yLo || a.yHi - b.yHi || (a.segKey < b.segKey ? -1 : a.segKey > b.segKey ? 1 : 0))
    const n = sorted.length
    sorted.forEach((m, i) => {
      // 每车道占走廊带等分子区间的中点——相邻车道间距最大化且恒在 [lo, hi] 内
      gutterLane.set(m.segKey, lo + ((hi - lo) * (i + HALF)) / n)
    })
  }
  return gutterLane
}

// ── 逐边定型（徽章锚槽位 + 形态查表分派）──

/** 徽章带行与同列 back-u 车道的装配期计数器（闭包状态，作用域限单次装配）。 */
type BadgeAllocator = {
  /** 头带徽章行分配（按 dag.edges 序逐列计数——与 layout.badgeBandRows 计数序一致）。 */
  nextBadgeRow(col: number): number
  /** 同列 back-u 车道计数器（装配作用域内逐列递增）。 */
  nextBackULane(col: number): number
  /** 头带徽章锚（同列/跳列/回边 conditional 与总线 ×N：目标列或源列头带槽位）。 */
  bandAnchor(col: number): { labelX?: number; labelY?: number }
}

function createBadgeAllocator(clusters: DagLayoutCluster[]): BadgeAllocator {
  const badgeRowCursor = new Map<number, number>()
  const backUCounter = new Map<number, number>()
  const nextBadgeRow = (col: number): number => { const k = badgeRowCursor.get(col) ?? 0; badgeRowCursor.set(col, k + 1); return k }
  const nextBackULane = (col: number): number => { const k = backUCounter.get(col) ?? 0; backUCounter.set(col, k + 1); return k }
  const bandAnchor = (col: number): { labelX?: number; labelY?: number } => {
    const cluster = clusters[col]
    if (cluster === undefined) return {}
    const k = nextBadgeRow(col)
    return { labelX: cluster.x + cluster.width / HALF, labelY: cluster.badgeBandBaseY - BADGE_BAND_ROW_H * k }
  }
  return { nextBadgeRow, nextBackULane, bandAnchor }
}

/** 逐边定型公共基底（分类账已定稿的边级元数据）。 */
type DraftBase = Pick<Draft, 'edge' | 'order' | 'shape' | 'fromPort' | 'toPort' | 'mergedIds'>

/** 草稿基底装配（合并回边展开 + 端口缺省底部锚）。 */
function buildDraftBase(e: WorkflowDagEdge, shape: DagEdgeShape, ctx: ShapeContext): DraftBase {
  const mergedIds = ctx.mergedOf.get(e.id) ?? []
  return {
    edge: e, order: ctx.orderOf.get(e.id) ?? 0, shape,
    fromPort: ctx.ports.get(e.id)?.from ?? { side: 'bottom', offset: 0 },
    toPort: ctx.ports.get(e.id)?.to ?? { side: 'bottom', offset: 0 },
    mergedIds,
  }
}

/** 汇流总线（族首边承载几何；同族其余边 absorbed；主干与 busSegments.trunk 同一折点序列）。 */
function shapeBusFamilyEdge(
  e: WorkflowDagEdge,
  base: DraftBase,
  laneKey: string,
  familyMeta: BusEdgeFamily,
  ctx: ShapeContext,
  badge: BadgeAllocator,
): Draft | null {
  if (familyMeta.edgeIds[0] !== e.id) return null
  const ports = busPortsOf(familyMeta, ctx.byId, ctx.clusters)
  if (ports === null) return null
  const srcCol = Math.min(...familyMeta.sourceIds.map((id) => ctx.colOfNode.get(id) ?? 0))
  const tgtCol = Math.max(...familyMeta.targetIds.map((id) => ctx.colOfNode.get(id) ?? 0))
  const anchor = badge.bandAnchor(tgtCol)
  const lanes = ctx.layout.skipLanes.get(laneKey)
    ?? familyMeta.edgeIds.map((id) => ctx.layout.skipLanes.get(id)).find((l): l is number[] => l !== undefined)
    ?? []
  // 中间列各走廊 x（corridorCenter 键 c = 第 c 列与第 c+1 列之间走廊——laneLanes[i] 对应第 srcCol+1+i 列，其右侧走廊即 srcCol+1+i）
  const trunkCorridorXs: number[] = []
  for (let c = srcCol + 1; c < tgtCol; c++) {
    trunkCorridorXs.push(ctx.corridorCenter.get(c) ?? ports.busXs)
  }
  const segments = buildBusSegments(ports.sources, ports.targets, ports.busXs, ports.busXt, ports.junctionY, lanes, trunkCorridorXs)
  return {
    ...base, shape: 'bus',
    fromPort: { side: 'right', offset: PORT_OFFSETS[1] }, toPort: { side: 'left', offset: PORT_OFFSETS[1] },
    points: segments.trunk, busSegments: segments, busCount: familyMeta.edgeIds.length,
    absorbed: familyMeta.edgeIds.filter((id) => id !== e.id), mergedIds: base.mergedIds,
    labelX: anchor.labelX ?? (ports.busXs + ports.busXt) / HALF, labelY: anchor.labelY,
  }
}

/**
 * 总线族端口几何：源/目标端口坐标（右缘/左缘中点档）与两侧竖总线 x、junctionY
 * （全部端口 y 均值——落在两侧竖总线覆盖范围内，两侧支段与主横段必交汇）。
 * 成员节点缺定位时返回 null（防御解析器缺口，不产半截总线）。
 */
function busPortsOf(
  family: BusEdgeFamily,
  byId: ReadonlyMap<string, DagLayoutNode>,
  clusters: readonly DagLayoutCluster[],
): { sources: Array<{ x: number; y: number }>; targets: Array<{ x: number; y: number }>; busXs: number; busXt: number; junctionY: number } | null {
  const srcNodes = family.sourceIds.map((id) => byId.get(id)).filter((n): n is DagLayoutNode => n !== undefined)
  const tgtNodes = family.targetIds.map((id) => byId.get(id)).filter((n): n is DagLayoutNode => n !== undefined)
  if (srcNodes.length === 0 || tgtNodes.length === 0) return null
  const clusterOf = (node: DagLayoutNode): DagLayoutCluster | undefined =>
    clusters.find((c) => c.phase === node.node.phase && !c.scriptOnly)
  const srcCluster = clusterOf(srcNodes[0])
  const tgtCluster = clusterOf(tgtNodes[0])
  if (srcCluster === undefined || tgtCluster === undefined) return null
  const busXs = srcCluster.x + srcCluster.width + BUS_EDGE_OFFSET
  const busXt = tgtCluster.x - BUS_EDGE_OFFSET
  const sources = srcNodes.map((n) => ({ x: n.x + DAG_NODE_W, y: n.y + PORT_OFFSETS[1] }))
  const targets = tgtNodes.map((n) => ({ x: n.x, y: n.y + PORT_OFFSETS[1] }))
  const allYs = [...sources.map((s) => s.y), ...targets.map((t) => t.y)]
  return { sources, targets, busXs, busXt, junctionY: allYs.reduce((sum, y) => sum + y, 0) / allYs.length }
}

function shapeBackUEdge(seg: SegmentedEdge, base: DraftBase, ctx: ShapeContext, badge: BadgeAllocator): Draft {
  // 同列回边左细道分 2 车道（列序计数）；第 3 条起走底部总线形态
  const col = ctx.colOfNode.get(seg.e.from) ?? 0
  const laneIdx = badge.nextBackULane(col)
  if (laneIdx >= GUTTER_LANE_CAPACITY) return { ...base, points: backBusPoints(seg.from, seg.to, ctx.deepestBottom, ctx.nodes) }
  const anchor = seg.e.predicate !== undefined ? badge.bandAnchor(col) : {}
  return { ...base, points: backUPoints(seg.from, seg.to, laneIdx), ...anchor }
}

function shapeForwardSameEdge(seg: SegmentedEdge, base: DraftBase, ctx: ShapeContext, badge: BadgeAllocator): Draft {
  const col = ctx.colOfNode.get(seg.e.from) ?? 0
  const gutterX = ctx.gutterLane.get(seg.e.id)
    ?? (seg.from.x + DAG_NODE_W + SAME_COL_GUTTER_OFFSET)
  const anchor = seg.e.predicate !== undefined ? badge.bandAnchor(ctx.colOfNode.get(seg.e.to) ?? col) : {}
  return { ...base, points: forwardSamePoints(seg.from, seg.to, seg.p.from.offset, seg.p.to.offset, gutterX), ...anchor }
}

function shapeForwardEdge(seg: SegmentedEdge, base: DraftBase, ctx: ShapeContext): Draft {
  const col = ctx.colOfNode.get(seg.e.from) ?? 0
  const laneX = ctx.corridorLane.get(seg.e.id)
  const points = forwardPoints(seg.from, seg.to, seg.p.from.offset, seg.p.to.offset, laneX ?? ctx.corridorCenter.get(col) ?? seg.from.x + DAG_NODE_W)
  const anchor = seg.e.predicate !== undefined
    ? { labelX: (seg.from.x + DAG_NODE_W + seg.to.x) / HALF, labelY: (seg.from.y + seg.p.from.offset + seg.to.y + seg.p.to.offset) / HALF - PREDICATE_BADGE_LINE_LIFT }
    : {}
  return { ...base, points, ...anchor }
}

/** forward-skip：竖线段车道按段序取；conditional 徽章走目标列头带。 */
function shapeForwardSkipEdge(seg: SegmentedEdge, base: DraftBase, ctx: ShapeContext, badge: BadgeAllocator): Draft {
  const srcCol = ctx.colOfNode.get(seg.e.from) ?? 0
  const laneYs = ctx.layout.skipLanes.get(seg.e.id) ?? []
  const laneXs: number[] = []
  for (let k = 0; k <= laneYs.length; k++) {
    laneXs.push(ctx.corridorLane.get(segKeyOf(seg.e.id, k)) ?? ctx.corridorCenter.get(srcCol + k) ?? seg.from.x + DAG_NODE_W)
  }
  const anchor = seg.e.predicate !== undefined ? badge.bandAnchor(ctx.colOfNode.get(seg.e.to) ?? srcCol) : {}
  return { ...base, points: forwardSkipPoints(seg.from, seg.to, seg.p.from.offset, seg.p.to.offset, laneXs, laneYs), ...anchor }
}

/** 形态 → 折点定型器查表（表外形态按 forward-skip 处理——bus 形态被族分支先拦截，不可达）。 */
const EDGE_SHAPERS: Partial<Record<DagEdgeShape, (seg: SegmentedEdge, base: DraftBase, ctx: ShapeContext, badge: BadgeAllocator) => Draft>> = {
  'back-bus': (seg, base, ctx) => ({ ...base, points: backBusPoints(seg.from, seg.to, ctx.deepestBottom, ctx.nodes) }),
  'back-u': shapeBackUEdge,
  'forward-same': shapeForwardSameEdge,
  'forward': shapeForwardEdge,
  'forward-skip': shapeForwardSkipEdge,
}

/** 单边定型（族拦截 → absorbed/端口守卫 → 形态查表分派）。 */
function shapeEdge(e: WorkflowDagEdge, ctx: ShapeContext, badge: BadgeAllocator): Draft | null {
  const shape = ctx.layout.ledger.shapeOf.get(e.id)
  if (shape === undefined) return null
  const from = ctx.byId.get(e.from); const to = ctx.byId.get(e.to)
  if (!from || !to) return null
  const base = buildDraftBase(e, shape, ctx)
  // 汇流总线（族首边承载几何；同族其余边 absorbed）
  const busEntry = ctx.busEntryByEdge.get(e.id)
  if (busEntry !== undefined) return shapeBusFamilyEdge(e, base, busEntry.laneKey, busEntry.family, ctx, badge)
  if (ctx.absorbedEdgeIdSet.has(e.id)) return null
  const p = ctx.ports.get(e.id)
  if (!p) return null
  const seg: SegmentedEdge = { e, p, from, to }
  const shaper = EDGE_SHAPERS[shape]
  return shaper !== undefined ? shaper(seg, base, ctx, badge) : shapeForwardSkipEdge(seg, base, ctx, badge)
}

/** 草稿 → 输出契约（dag.edges 序 + path d 串）。 */
function finalizeDrafts(drafts: Draft[]): DagLayoutEdge[] {
  return drafts.sort((a, b) => a.order - b.order).map((d) => ({
    edge: d.edge, shape: d.shape, points: d.points, d: roundedPath(d.points),
    fromPort: d.fromPort, toPort: d.toPort, busSegments: d.busSegments, busCount: d.busCount,
    absorbedEdgeIds: d.absorbed, mergedEdgeIds: d.mergedIds,
    labelX: d.labelX, labelY: d.labelY,
  }))
}

