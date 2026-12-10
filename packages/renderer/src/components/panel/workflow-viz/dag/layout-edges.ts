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
 *
 * 编排按「变化原因」分块：每个语义块 = 一个文件内私有子函数，layoutEdges 只留装配序；
 * 形态分派走查表（PORT_ASSIGNERS / SEGMENT_COLLECTORS / EDGE_SHAPERS），新增形态 =
 * 新增一个 handler + 一条表项。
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
import type { BusEdgeFamily, DagEdgeShape } from './layout-topology'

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
  fromPort: DagPort; toPort: DagPort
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
  labelX?: number; labelY?: number
}

/** 走廊车道成员（竖线段池——游程序错开，向下靠右/向上靠左）。 */
interface LaneMember {
  yLo: number; yHi: number; down: boolean
  laneX: number; segKey: string
}

/** 边装配草稿（定型前中间形态）。 */
interface Draft {
  edge: WorkflowDagEdge; order: number; shape: DagEdgeShape; points: DagPoint[]
  fromPort: DagPort; toPort: DagPort
  stubs?: DagPoint[][]; busCount?: number
  absorbed?: string[]; mergedIds?: string[]; mergedLabels?: string[]
  labelX?: number; labelY?: number
}

/** 端点对（边的两端——分配表按边落位）。 */
interface EdgePorts { from: DagPort; to: DagPort }

/** 总线收编族注册表（D-C 族 + 超容量 ad-hoc 族，laneKey 索引）。 */
interface BusRegistry {
  busEdgeIds: Set<string>; busByLane: Map<string, BusEdgeFamily>
}

/**
 * 计算边几何（C3 全形态）。端点引用缺失的边不产出（防御解析器缺口，不抛）。
 * 装配序 = 装配上下文（定位表）→ 总线收编/回边合并（承载边裁决）→ 端点分配 →
 * 车道池收集与分配 → 逐边定型查表分派 → dag.edges 序输出。
 */
export function layoutEdges(dag: WorkflowDag, layout: DagLayout): DagLayoutEdge[] {
  const assembly = buildEdgeAssembly(dag, layout)
  // ── 总线收编集 + 回边合并（模块级纯函数——D-C 族/超容量 ad-hoc + 同对合并）──
  const registry = buildBusRegistry(dag, layout)
  const mergedOf = mergeBackEdges(dag, layout, registry.busEdgeIds)
  // absorbed 集（值展开）：这些边由主边承载几何，装配时跳过
  const absorbedEdgeIdSet = new Set<string>()
  for (const list of mergedOf.values()) for (const id of list) absorbedEdgeIdSet.add(id)
  const ports = allocatePorts(dag, layout, assembly.byId, registry.busEdgeIds)
  const pools = collectLaneSegments(dag, layout, assembly, ports, registry, absorbedEdgeIdSet)
  const ctx: ShapeContext = {
    ...assembly, ports,
    corridorLane: allocateCorridorLanes(pools.corridors, assembly.corridorCenter),
    gutterLane: allocateGutterLanes(pools.gutterSegs),
    busByLane: registry.busByLane, mergedOf, absorbedEdgeIdSet,
  }
  const badge = createBadgeAllocator(layout.clusters)
  const drafts: Draft[] = []
  for (const e of dag.edges) {
    const draft = shapeEdge(e, ctx, badge)
    if (draft !== null) drafts.push(draft)
  }
  return finalizeDrafts(drafts)
}

// ── 装配上下文（layoutEdges 第一阶段：定位表 + 序位 + 循环标注 + 走廊中心）──

/** 装配上下文（各阶段共享的派生表；分段/定型两阶段只读）。 */
interface EdgeAssembly {
  layout: DagLayout; clusters: DagLayoutCluster[]; nodes: DagLayoutNode[]
  /** 节点索引：byId 取末副本、colOfNode 取首副本（对复制节点基不一致）；不可达前提 = 解析器边只连
   * single 节点（复制节点不作边端点）——放宽边规则时需同步此选择。 */
  byId: Map<string, DagLayoutNode>
  colOfNode: Map<string, number>; deepestBottom: number
  /** 边 → dag.edges 序位（输出排序键）。 */
  orderOf: Map<string, number>; loopLabels: Map<string, string[]>
  /** 走廊中心 x（相邻列对；车道分配与 forward 兜底共用）。 */
  corridorCenter: Map<number, number>
}

/** 逐边定型上下文（装配上下文 + 三张分配表 + 收编/合并产物）。 */
interface ShapeContext extends EdgeAssembly {
  ports: Map<string, EdgePorts>
  corridorLane: Map<string, number>; gutterLane: Map<string, number>
  busByLane: Map<string, BusEdgeFamily>
  mergedOf: Map<string, string[]>; absorbedEdgeIdSet: Set<string>
}

/** 装配上下文构建（定位表各走一遍确定性扫描）。 */
function buildEdgeAssembly(dag: WorkflowDag, layout: DagLayout): EdgeAssembly {
  const byId = new Map<string, DagLayoutNode>()
  for (const ln of layout.nodes) byId.set(ln.node.id, ln)
  let deepestBottom = 0
  for (const ln of layout.nodes) deepestBottom = Math.max(deepestBottom, bottomOf(ln))
  const orderOf = new Map<string, number>(); dag.edges.forEach((e, i) => orderOf.set(e.id, i))
  return {
    layout, clusters: layout.clusters, nodes: layout.nodes, byId,
    colOfNode: columnOfNode(layout.nodes, layout.clusters), deepestBottom, orderOf,
    loopLabels: loopLabelByEdge(dag.loops), corridorCenter: corridorCenterOf(layout.clusters),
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

// ── 总线收编注册表 + 回边合并 + 族查询（承载边裁决）──

/**
 * 总线收编注册表（D-C 族 + 超容量 ad-hoc）：并行组族先注册；跨列出/入端点超容量
 *（3 端点 − 同列占用 − 自环占用）的节点，其跨列边收编为 ad-hoc 族（laneKey 取族内
 * 首个携带虚行的边——干线横段复用其虚行 y）。
 */
function buildBusRegistry(dag: WorkflowDag, layout: DagLayout): BusRegistry {
  const busByLane = new Map<string, BusEdgeFamily>()
  // 并行组声明族先注册（laneKey = bus:<族首边>）
  for (const f of layout.busFamilies) registerBusFamily(busByLane, f.edgeIds, f.sourceIds, f.targetIds, `bus:${f.edgeIds[0]}`)
  const usage = scanEndpointUsage(dag, layout)
  const selfLoopNodeIds = new Set<string>()
  for (const e of dag.edges) if (e.kind === 'loop-back' && e.from === e.to) selfLoopNodeIds.add(e.from)
  registerAdhocBusFamilies(overCapacityNodeIds(usage, selfLoopNodeIds), dag, layout, busByLane)
  // 族边集展开（全部 laneKey 族 → busEdgeIds 豁免集）
  const busEdgeIds = new Set<string>()
  for (const family of busByLane.values()) for (const id of family.edgeIds) busEdgeIds.add(id)
  return { busEdgeIds, busByLane }
}

/** 族注册（laneKey 已存在 = 族合并：边集去重并入，桩成员取首注册侧）。 */
function registerBusFamily(busByLane: Map<string, BusEdgeFamily>, edgeIds: string[], sourceIds: string[], targetIds: string[], laneKey: string): void {
  const existing = busByLane.get(laneKey)
  if (existing) {
    for (const id of edgeIds) if (!existing.edgeIds.includes(id)) existing.edgeIds.push(id)
    return
  }
  busByLane.set(laneKey, { edgeIds, sourceIds, targetIds })
}

/** 端点占用扫描产物（同列细道占用集 + 跨列出/入端点计数）。 */
interface EndpointUsage {
  sameColOut: Set<string>; sameColIn: Set<string>; outCount: Map<string, number>; inCount: Map<string, number>
}

function scanEndpointUsage(dag: WorkflowDag, layout: DagLayout): EndpointUsage {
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

/** 跨列出/入超容量节点集（3 端点 − 同列占用（出下四分位 / 入中点）− 自环占用（仅出端上四分位））。 */
function overCapacityNodeIds(usage: EndpointUsage, selfLoopNodeIds: ReadonlySet<string>): Set<string> {
  const overNodes = new Set<string>()
  for (const [id, n] of usage.outCount) {
    if (n > PORT_OFFSETS.length - (usage.sameColOut.has(id) ? 1 : 0) - (selfLoopNodeIds.has(id) ? 1 : 0)) overNodes.add(id)
  }
  for (const [id, n] of usage.inCount) {
    if (n > PORT_OFFSETS.length - (usage.sameColIn.has(id) ? 1 : 0)) overNodes.add(id)
  }
  return overNodes
}

/** 节点的跨列边族（forward/forward-skip 且该节点为出/入端）。 */
function crossFamilyEdgesOf(dag: WorkflowDag, layout: DagLayout, nodeId: string): WorkflowDagEdge[] {
  return dag.edges.filter((e) => {
    const shape = layout.ledger.shapeOf.get(e.id)
    return (shape === 'forward' || shape === 'forward-skip') && (e.from === nodeId || e.to === nodeId)
  })
}

/** 超容量节点 ad-hoc 收编（laneKey 取族内首个携带虚行的边——干线横段复用其虚行 y）。 */
function registerAdhocBusFamilies(overNodes: ReadonlySet<string>, dag: WorkflowDag, layout: DagLayout, busByLane: Map<string, BusEdgeFamily>): void {
  for (const nodeId of overNodes) {
    const family = crossFamilyEdgesOf(dag, layout, nodeId)
    if (family.length === 0) continue
    const laneEdge = family.find((e) => layout.skipLanes.has(e.id)) ?? family[0]
    registerBusFamily(busByLane, family.map((e) => e.id), [...new Set(family.map((e) => e.from))], [...new Set(family.map((e) => e.to))], laneEdge.id)
  }
}

/** 边所在总线族条目 [laneKey, family]（未收编边 → undefined）。 */
function busFamilyEntryOf(edgeId: string, busByLane: ReadonlyMap<string, BusEdgeFamily>): [string, BusEdgeFamily] | undefined {
  return [...busByLane.entries()].find(([, f]) => f.edgeIds.includes(edgeId))
}

/**
 * 回边合并（D8）：同 (from,to) 的 back 形态边（含 self-loop 同卡）合并为一条主边，
 * 其余边 absorbed（检测器 noGeometry 豁免；loops[].label 由主边并集承载）。
 */
function mergeBackEdges(dag: WorkflowDag, layout: DagLayout, busEdgeIds: ReadonlySet<string>): Map<string, string[]> {
  const backGroups = new Map<string, WorkflowDagEdge[]>()
  for (const e of dag.edges) {
    if (busEdgeIds.has(e.id)) continue
    const shape = layout.ledger.shapeOf.get(e.id)
    const isBack = shape === 'back-bus' || shape === 'back-u' || shape === 'self-loop'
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

// ── 端点分配表（D-P：分配序固定保证确定性；每端点至多 1 线由占用表构造保证）──

/** 端点占用表（right = 出桩侧、left = 入桩侧）。 */
interface PortTables {
  rightUsed: Map<string, Set<number>>; leftUsed: Map<string, Set<number>>
}

/** 依候选序占该节点首个空闲端点（全占回落末位候选——端点单向不挤占）。 */
function takeOffset(table: Map<string, Set<number>>, nodeId: string, candidates: readonly number[]): number {
  const set = table.get(nodeId) ?? new Set<number>(); table.set(nodeId, set)
  for (const o of candidates) {
    if (!set.has(o)) { set.add(o); return o }
  }
  return candidates[candidates.length - 1]
}

/** 端点分配器（形态 → 分配器；表外形态（back-bus/back-u）= 回边底部锚）。 */
type PortAssigner = (e: WorkflowDagEdge, tables: PortTables, byId: ReadonlyMap<string, DagLayoutNode>) => EdgePorts

const PORT_ASSIGNERS: Partial<Record<DagEdgeShape, PortAssigner>> = {
  'self-loop': (e, tables) => {
    takeOffset(tables.rightUsed, e.from, [PORT_OFFSETS[0]])
    return { from: { side: 'right', offset: PORT_OFFSETS[0] }, to: { side: 'top', offset: TOP_PORT_OFFSET } }
  },
  'forward-same': (e, tables) => {
    // 同列前向：出优先 33、入优先 22（D-P 中继卡两端点）；同列扇入 2 时入顺延 33/11
    const fo = takeOffset(tables.rightUsed, e.from, [PORT_OFFSETS[2], PORT_OFFSETS[1], PORT_OFFSETS[0]])
    const fi = takeOffset(tables.rightUsed, e.to, [PORT_OFFSETS[1], PORT_OFFSETS[2], PORT_OFFSETS[0]])
    return { from: { side: 'right', offset: fo }, to: { side: 'right', offset: fi } }
  },
  'forward': assignDirectionalPorts,
  'forward-skip': assignDirectionalPorts,
}

function assignDirectionalPorts(e: WorkflowDagEdge, tables: PortTables, byId: ReadonlyMap<string, DagLayoutNode>): EdgePorts {
  // 方向化端点序（D6 桩段错位配套）：下行边升序取（11/22/33）、上行边降序取
  //（33/22/11）——跨向边的桩段 y 结构性错开（同行的 down 出桩与 up 出桩差 22px），
  // 走廊内「出桩 × 入桩」同 y 交叠构造性不存在
  const srcNode = byId.get(e.from)
  const dstNode = byId.get(e.to)
  const downward = (dstNode?.y ?? 0) >= (srcNode?.y ?? 0)
  const cands = downward ? PORT_OFFSETS : [...PORT_OFFSETS].reverse()
  const fo = takeOffset(tables.rightUsed, e.from, cands)
  const fi = takeOffset(tables.leftUsed, e.to, cands)
  return { from: { side: 'right', offset: fo }, to: { side: 'left', offset: fi } }
}

function assignBottomPorts(): EdgePorts {
  const bottom: DagPort = { side: 'bottom', offset: DAG_NODE_H / HALF }
  return { from: bottom, to: bottom }
}

function allocatePorts(dag: WorkflowDag, layout: DagLayout, byId: ReadonlyMap<string, DagLayoutNode>, busEdgeIds: ReadonlySet<string>): Map<string, EdgePorts> {
  const tables: PortTables = { rightUsed: new Map(), leftUsed: new Map() }; const ports = new Map<string, EdgePorts>()
  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined || busEdgeIds.has(e.id)) continue
    ports.set(e.id, (PORT_ASSIGNERS[shape] ?? assignBottomPorts)(e, tables, byId))
  }
  return ports
}

// ── 车道池收集（走廊竖线段按段序；同列右细道段）──

/** 同列右细道段（车道容量超出转 −1 → 收编列右外总线）。 */
interface GutterSeg { yLo: number; yHi: number; segKey: string }

/** 走廊/细道分段池（车道分配的输入）。 */
interface LaneSegmentPool {
  corridors: Map<number, LaneMember[]>; gutterSegs: Map<number, GutterSeg[]>
}

/** 待分段边装配（端口已定、端点节点已解析）。 */
interface SegmentedEdge {
  e: WorkflowDagEdge; p: EdgePorts
  from: DagLayoutNode; to: DagLayoutNode
}

/** 分段收集上下文（走廊/细道两池 + 定位表）。 */
interface SegmentContext {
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

/** 分段收集查表（形态 → 收集器；back/self-loop/bus 不产走廊竖线段）。 */
const SEGMENT_COLLECTORS: Partial<Record<DagEdgeShape, (seg: SegmentedEdge, ctx: SegmentContext) => void>> = {
  'forward': collectForwardSegments,
  'forward-skip': collectSkipSegments,
  'forward-same': collectGutterSegment,
}

/** 相邻列总线干线竖线段入池（跨列总线干线走虚行，不占走廊竖线）。 */
function collectBusTrunkSegments(busByLane: ReadonlyMap<string, BusEdgeFamily>, assembly: EdgeAssembly, corridors: Map<number, LaneMember[]>): void {
  for (const [, family] of busByLane) {
    if (family.sourceIds.length === 0 || family.targetIds.length === 0) continue
    const srcCol = Math.min(...family.sourceIds.map((id) => assembly.colOfNode.get(id) ?? 0))
    const tgtCol = Math.max(...family.targetIds.map((id) => assembly.colOfNode.get(id) ?? 0))
    if (tgtCol - srcCol !== 1) continue
    const srcNode = family.sourceIds.map((id) => assembly.byId.get(id)).find((n): n is DagLayoutNode => n !== undefined)
    const tgtNode = family.targetIds.map((id) => assembly.byId.get(id)).find((n): n is DagLayoutNode => n !== undefined)
    if (!srcNode || !tgtNode) continue
    addCorridorMember(corridors, srcCol, srcNode.y + PORT_OFFSETS[1], tgtNode.y + PORT_OFFSETS[1], `bus:${family.edgeIds[0]}`)
  }
}

function collectLaneSegments(dag: WorkflowDag, layout: DagLayout, assembly: EdgeAssembly, ports: ReadonlyMap<string, EdgePorts>, registry: BusRegistry, absorbedEdgeIdSet: ReadonlySet<string>): LaneSegmentPool {
  const corridors = new Map<number, LaneMember[]>(); const gutterSegs = new Map<number, GutterSeg[]>()
  const ctx: SegmentContext = { layout, colOfNode: assembly.colOfNode, corridors, gutterSegs }
  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined || registry.busEdgeIds.has(e.id) || absorbedEdgeIdSet.has(e.id)) continue
    const from = assembly.byId.get(e.from); const to = assembly.byId.get(e.to); const p = ports.get(e.id)
    if (!p || !from || !to) continue
    SEGMENT_COLLECTORS[shape]?.({ e, p, from, to }, ctx)
  }
  collectBusTrunkSegments(registry.busByLane, assembly, corridors)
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

/** 同列右细道车道（2 档游程；第 3 游程 lane = −1 → 收编列右外总线）。 */
function allocateGutterLanes(gutterSegs: ReadonlyMap<number, GutterSeg[]>): Map<string, number> {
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
  return gutterLane
}

// ── 逐边定型（徽章锚槽位 + 形态查表分派）──

/** 徽章带行与同列 back-u 车道的装配期计数器（闭包状态，作用域限单次装配）。 */
interface BadgeAllocator {
  /** 头带徽章行分配（按 dag.edges 序逐列计数——与 layout.badgeBandRows 计数序一致）。 */
  nextBadgeRow(col: number): number
  /** 同列 back-u 车道计数器（装配作用域内逐列递增——闭包状态，无跨调用泄漏）。 */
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
    // 徽章带行 k 基线 y（layout.badgeBandBaseY 单源——行 0 基线 − k×行高）
    return { labelX: cluster.x + cluster.width / HALF, labelY: cluster.badgeBandBaseY - BADGE_BAND_ROW_H * k }
  }
  return { nextBadgeRow, nextBackULane, bandAnchor }
}

/** 同列右细道车道 x（列左缘 + 内衬 + 卡宽 + 细道偏移 + 车道步进）。 */
const gutterXOf = (clusters: DagLayoutCluster[], col: number, lane: number): number =>
  clusters[col].x + CLUSTER_PAD_X + DAG_NODE_W + SAME_COL_GUTTER_OFFSET + lane * GUTTER_LANE_STEP

/** 逐边定型公共基底（分类账已定稿的边级元数据）。 */
type DraftBase = Pick<Draft, 'edge' | 'order' | 'shape' | 'fromPort' | 'toPort' | 'mergedIds' | 'mergedLabels'>

/** 草稿基底装配（合并回边展开 + 端口缺省底部锚 + 循环标注并集）。 */
function buildDraftBase(e: WorkflowDagEdge, shape: DagEdgeShape, ctx: ShapeContext): DraftBase {
  const mergedIds = ctx.mergedOf.get(e.id) ?? []
  return {
    edge: e, order: ctx.orderOf.get(e.id) ?? 0, shape,
    fromPort: ctx.ports.get(e.id)?.from ?? { side: 'bottom', offset: 0 },
    toPort: ctx.ports.get(e.id)?.to ?? { side: 'bottom', offset: 0 },
    mergedIds, mergedLabels: collectLabels(e.id, mergedIds, ctx.loopLabels),
  }
}

/** 汇流总线（族首边承载几何；同族其余边 absorbed）。 */
function shapeBusFamilyEdge(e: WorkflowDagEdge, base: DraftBase, laneKey: string, family: string[], ctx: ShapeContext, badge: BadgeAllocator): Draft | null {
  if (family[0] !== e.id) return null
  const geo = busGeometryOf(laneKey, ctx.busByLane.get(laneKey), ctx.byId, ctx.colOfNode, ctx.clusters, ctx.layout)
  if (!geo) return null
  const tgtCol = Math.max(...ctx.busByLane.get(laneKey)?.targetIds.map((id) => ctx.colOfNode.get(id) ?? 0) ?? [0])
  const anchor = badge.bandAnchor(tgtCol)
  return {
    ...base, shape: 'bus',
    fromPort: { side: 'right', offset: PORT_OFFSETS[1] }, toPort: { side: 'left', offset: PORT_OFFSETS[1] },
    points: busMainPoints(geo), stubs: busStubPoints(geo), busCount: family.length,
    absorbed: family.filter((id) => id !== e.id), mergedIds: base.mergedIds, mergedLabels: base.mergedLabels,
    labelX: anchor.labelX ?? (geo.busXs + geo.busXt) / HALF, labelY: anchor.labelY,
  }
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
  const lane = ctx.gutterLane.get(seg.e.id) ?? 0
  if (lane < 0) {
    // 细道车道满（D-P 超容量）→ 列右外迷你总线（桩-总线-桩，N=1）
    const cluster = ctx.clusters[col]
    const busX = cluster.x + cluster.width + BUS_EDGE_OFFSET
    const fromY = seg.from.y + seg.p.from.offset
    const toY = seg.to.y + seg.p.to.offset
    const geo: BusGeometry = {
      sources: [{ node: seg.from, y: fromY }], targets: [{ node: seg.to, y: toY }],
      busXs: busX, busXt: busX, trunkMids: [{ x: busX, y: (fromY + toY) / HALF }],
    }
    return {
      ...base, shape: 'bus',
      fromPort: { side: 'right', offset: seg.p.from.offset }, toPort: { side: 'left', offset: seg.p.to.offset }, points: busMainPoints(geo),
    }
  }
  const anchor = seg.e.predicate !== undefined ? badge.bandAnchor(ctx.colOfNode.get(seg.e.to) ?? col) : {}
  return { ...base, points: forwardSamePoints(seg.from, seg.to, seg.p.from.offset, seg.p.to.offset, gutterXOf(ctx.clusters, col, lane)), ...anchor }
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
  'self-loop': (seg, base) => ({ ...base, points: selfLoopPoints(seg.from) }),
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
  const busEntry = busFamilyEntryOf(e.id, ctx.busByLane)
  if (busEntry !== undefined) return shapeBusFamilyEdge(e, base, busEntry[0], busEntry[1].edgeIds, ctx, badge)
  if (ctx.absorbedEdgeIdSet.has(e.id)) return null
  const p = ctx.ports.get(e.id)
  if (!p) return null
  const seg: SegmentedEdge = { e, p, from, to }
  const shaper = EDGE_SHAPERS[shape]
  return shaper !== undefined ? shaper(seg, base, ctx, badge) : shapeForwardSkipEdge(seg, base, ctx, badge)
}

/** 草稿 → 输出契约（dag.edges 序 + path d 串 + 对外字段名）。 */
function finalizeDrafts(drafts: Draft[]): DagLayoutEdge[] {
  return drafts.sort((a, b) => a.order - b.order).map((d) => ({
    edge: d.edge, shape: d.shape, points: d.points, d: roundedPath(d.points),
    fromPort: d.fromPort, toPort: d.toPort, stubs: d.stubs, busCount: d.busCount,
    absorbedEdgeIds: d.absorbed, mergedLabels: d.mergedLabels, mergedEdgeIds: d.mergedIds,
    labelX: d.labelX, labelY: d.labelY,
  }))
}

/** bus 族几何输入装配（桩 y 升序 / 总线 x / 干线折点——跨列经虚行）。 */
function busGeometryOf(laneKey: string, family: BusEdgeFamily | undefined, byId: Map<string, DagLayoutNode>, colOfNode: Map<string, number>, clusters: DagLayoutCluster[], layout: DagLayout): BusGeometry | null {
  if (family === undefined) return null
  const srcNodes = family.sourceIds.map((id) => byId.get(id)).filter((n): n is DagLayoutNode => n !== undefined)
  const tgtNodes = family.targetIds.map((id) => byId.get(id)).filter((n): n is DagLayoutNode => n !== undefined)
  if (srcNodes.length === 0 || tgtNodes.length === 0) return null
  const srcCol = Math.min(...srcNodes.map((n) => colOfNode.get(n.node.id) ?? 0))
  const tgtCol = Math.max(...tgtNodes.map((n) => colOfNode.get(n.node.id) ?? 0))
  const srcCluster = clusters[srcCol]; const tgtCluster = clusters[tgtCol]
  if (srcCluster === undefined || tgtCluster === undefined) return null
  const busXs = srcCluster.x + srcCluster.width + BUS_EDGE_OFFSET; const busXt = tgtCluster.x - BUS_EDGE_OFFSET
  const sources = [...srcNodes].sort((a, b) => a.y - b.y).map((n) => ({ node: n, y: n.y + PORT_OFFSETS[1] }))
  const targets = [...tgtNodes].sort((a, b) => a.y - b.y).map((n) => ({ node: n, y: n.y + PORT_OFFSETS[1] }))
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
    const list = out.get(loop.backEdgeId) ?? []; list.push(loop.label); out.set(loop.backEdgeId, list)
  }
  return out
}

/** 主边 + 被合并边的循环标注并集（去重保序）。 */
function collectLabels(edgeId: string, mergedEdges: string[], loopLabels: Map<string, string[]>): string[] {
  const out: string[] = []
  for (const id of [edgeId, ...mergedEdges]) {
    for (const label of loopLabels.get(id) ?? []) if (!out.includes(label)) out.push(label)
  }
  return out
}
