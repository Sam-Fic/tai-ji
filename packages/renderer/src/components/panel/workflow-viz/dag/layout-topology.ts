/**
 * layout-topology.ts —— D-1 拓扑列式布局的序与分组层（设计 §2.5 C1/C2 + D-C）。
 *
 * 布局骨架由图结构推导（D-S：静态声明定骨架，运行时只挂实例永不重排）：
 * - C1 列序 = phase 图拓扑序（节点 = phase，边 a→b ⇔ ∃ 非 loop-back 边 u∈a→v∈b）；
 *   有环取最小反馈弧集——活跃 phase ≤ PHASE_ENUM_MAX 全排列穷举精确最小，否则
 *   DFS 三色破环（指向在栈节点的边判回边）；被破边标回边走底部总线。并列按静态
 *   声明序（dag.phases order）决胜。纯脚本空段（零节点分区）不参与 phase 图，
 *   按声明序插进活跃列之间（窄条列，C5）。
 * - C2 列内序 = 执行序：同列前向边（from 在 to 上方）与「最早实例 taskIndex 链」
 *   作硬约束跑确定性 Kahn 拓扑排序；无约束候选按 templateName 词法决胜（退化形态
 *   = 既有词法序）。静态边与实例事实序矛盾时实例序优先（事实驱动），该静态边
 *   改判逆序边（inverted，走回边形态——「同列向上」形态不存在的结构性保证）。
 * - D-C 并行组边收编：parallelGroup（|成员| ≥ 2）与组外的多对多/扇形连接边族
 *   收编为一条汇流总线（组→组 / N→1 / 1→N 全形态），成员间全连接不再逐边画出。
 *
 * 纯函数、零 IO、零 DOM；输入 = WorkflowDag + 展示键实例表，输出 = 列序 / 列内序 /
 * 边分类账（前向 / 回边 / 自环 / 总线 / 逆序）。
 */
import type { WorkflowDag, WorkflowDagEdge, WorkflowDagNode } from '@taiji/shared'

/** 精确最小反馈弧集的全排列穷举上限（活跃 phase 数；8! = 40320 排列 × O(E) 可承受）。 */
const PHASE_ENUM_MAX = 8

/** 比较器惯例语义（命名消 magic number）。 */
const ORDER_BEFORE = -1
const ORDER_AFTER = 1
/** 总线收编与形态判定的最小成员/跨度数（≥2 = 成组；跨 ≥2 列 = 需虚节点行）。 */
const GROUP_MIN_MEMBERS = 2
const SKIP_COLUMN_MIN_DELTA = 2

function lexicalCompare(a: string, b: string): number {
  if (a < b) return ORDER_BEFORE
  if (a > b) return ORDER_AFTER
  return 0
}

// ── 边分类账（布局与路由共用的方向/形态判定单源）──

/** 边形态（路由几何形态分类——检测器按 shape 断言 C4 与 V4-1 方向不变量）。 */
export type DagEdgeShape =
  | 'forward'      // 跨列前向（走廊竖线，相邻列）
  | 'forward-skip' // 跨列前向（虚节点行，跨 ≥ 2 列）
  | 'forward-same' // 同列前向（右缘细道，22 入 / 33 出）
  | 'back-bus'     // 回边（底部总线：loop-back + C1 破环边 + 同列逆序边跨列形态）
  | 'back-u'       // 回边（同列 U 形左细道）
  | 'self-loop'    // 自环（右缘 11 出 → 绕卡顶 → 顶边 104 入）
  | 'bus'          // 并行组汇流总线（D-C）

/**
 * 布局输入的边分类账：layoutEdges 消费（形态路由），检测器消费（shape 断言）。
 * `backEdgeIds` = 走回边形态的非 loop-back 边（C1 破环边 + 同列逆序边）；
 * loop-back 边恒走回边形态。
 */
export type EdgeLedger = {
  /** 每条边的形态（layoutEdges 产出的 DagLayoutEdge.shape 数据源）。 */
  shapeOf: Map<string, DagEdgeShape>
  /** C1 最小反馈弧集破掉的静态边 id（回边判定的事实源，含于 shapeOf 的 back 形态）。 */
  brokenEdgeIds: Set<string>
  /** 实例事实序与静态方向矛盾的逆序同列边 id（走 back-u，同列向上形态不存在）。 */
  invertedEdgeIds: Set<string>
}

/** 空 ledger（零边 DAG / 防御形态）。 */
export function emptyEdgeLedger(): EdgeLedger {
  return { shapeOf: new Map(), brokenEdgeIds: new Set(), invertedEdgeIds: new Set() }
}

// ── C1：phase 图 + 最小反馈弧集 ──

/**
 * phase 图拓扑列序。返回有序 phase 名序列（活跃拓扑列 + 空段按声明序插入）与
 * 破环边集。输入 dag.phases 缺失分区时由调用方（layout.ts expandPhases）先补全。
 */
export function topologicalColumnOrder(dag: WorkflowDag): { columnOrder: string[]; brokenEdgeIds: Set<string> } {
  const declarationRank = new Map(dag.phases.map((p, i) => [p.name, i] as const))
  const phaseOfNode = new Map(dag.nodes.map((n) => [n.id, n.phase] as const))
  const support = buildPhaseSupport(dag, phaseOfNode)
  const activeOrdered = collectActivePhases(dag, support, declarationRank)
  const rank = new Map(activeOrdered.map((p, i) => [p, i] as const))
  const { activeOrder, brokenEdgeIds } = activeOrdered.length <= PHASE_ENUM_MAX
    ? orderActiveByExactMinFeedbackArc(activeOrdered, support, rank)
    : orderActiveByDfsCycleBreaking(activeOrdered, support, rank)
  return { columnOrder: interleaveEmptySegments(activeOrder, dag.phases, declarationRank), brokenEdgeIds }
}

/** C1 破环策略产物：活跃 phase 拓扑序 + 被破静态边 id 集（支撑边随 phase 边同进退）。 */
type ActivePhaseOrder = { activeOrder: string[]; brokenEdgeIds: Set<string> }

/** 活跃 phase 对（phase 级有向边）与其支撑静态边组，ai/bi 为 rank 索引。 */
type PhasePair = { ai: number; bi: number; ids: string[] }

/**
 * phase 邻接（loop-back 不参与；同 phase 内部边不成 phase 边）；并记录支撑边——
 * 破环判定按「删除哪些静态边后 phase 图无环」粒度进行，支撑边集用于把「phase 级
 * 回边」映射回具体静态边（同对 phase 边的全部支撑边一起破，避免半破半留的歧义）。
 */
function buildPhaseSupport(dag: WorkflowDag, phaseOfNode: Map<string, string>): Map<string, Map<string, string[]>> {
  const support = new Map<string, Map<string, string[]>>() // fromPhase → toPhase → edgeIds
  for (const e of dag.edges) {
    if (e.kind === 'loop-back') continue
    const fp = phaseOfNode.get(e.from)
    const tp = phaseOfNode.get(e.to)
    if (fp === undefined || tp === undefined || fp === tp) continue
    pushSupportEdge(support, fp, tp, e.id)
  }
  return support
}

/** 同对 phase 边的支撑边归并进同一桶（就地追加，保持边声明序）。 */
function pushSupportEdge(
  support: Map<string, Map<string, string[]>>,
  fromPhase: string,
  toPhase: string,
  edgeId: string,
): void {
  let inner = support.get(fromPhase)
  if (!inner) { inner = new Map(); support.set(fromPhase, inner) }
  const ids = inner.get(toPhase)
  if (ids) ids.push(edgeId)
  else inner.set(toPhase, [edgeId])
}

/** 活跃 phase = 有节点或参与 phase 边；按声明序输出（并列决胜基准）。 */
function collectActivePhases(
  dag: WorkflowDag,
  support: Map<string, Map<string, string[]>>,
  declarationRank: Map<string, number>,
): string[] {
  const active = new Set<string>()
  for (const n of dag.nodes) active.add(n.phase)
  for (const [fp, inner] of support) { active.add(fp); for (const tp of inner.keys()) active.add(tp) }
  return [...active].sort((a, b) => (declarationRank.get(a) ?? 0) - (declarationRank.get(b) ?? 0))
}

/** 精确最小反馈弧集策略（活跃 ≤ PHASE_ENUM_MAX）：全排列穷举取违反边数最小排列。 */
function orderActiveByExactMinFeedbackArc(
  activeOrdered: string[],
  support: Map<string, Map<string, string[]>>,
  rank: Map<string, number>,
): ActivePhaseOrder {
  // 精确最小反馈弧集：全排列（声明序字典序枚举——排列本身按索引升序生成，首个
  // 最优即声明序最优）取「违反排列的 phase 边数」最小者。支撑边随 phase 边一起
  // 破——同一 phase 对的边同进退（半破 = 环残留）。8! × O(E) 量级，毫秒级。
  const pairs = collectActivePhasePairs(support, new Set(activeOrdered), rank)
  const { orderIndices, broken } = permuteMinFeedbackArc(activeOrdered, pairs)
  const brokenEdgeIds = new Set<string>()
  for (const ids of broken) {
    for (const id of ids) brokenEdgeIds.add(id)
  }
  return { activeOrder: orderIndices.map((i) => activeOrdered[i]), brokenEdgeIds }
}

/** 活跃 phase 对收集（phase 图边只承载活跃对；rank 键集 = 活跃集）。 */
function collectActivePhasePairs(
  support: Map<string, Map<string, string[]>>,
  active: ReadonlySet<string>,
  rank: Map<string, number>,
): PhasePair[] {
  const pairs: PhasePair[] = []
  for (const [fp, inner] of support) {
    for (const [tp, ids] of inner) {
      if (active.has(fp) && active.has(tp)) pairs.push({ ai: rank.get(fp)!, bi: rank.get(tp)!, ids })
    }
  }
  return pairs
}

/** 全排列穷举本体：返回最优排列（activeOrdered 索引序）与被破 phase 边的支撑边组。 */
function permuteMinFeedbackArc(activeOrdered: string[], pairs: PhasePair[]): { orderIndices: number[]; broken: string[][] } {
  let best: number[] | null = null
  let bestBroken: string[][] | null = null
  let bestBrokenCount = Number.POSITIVE_INFINITY
  const perm: number[] = []
  const used = new Array<boolean>(activeOrdered.length).fill(false)
  const evaluate = (): void => {
    // 违反边数 = 排列中 pos[a] > pos[b] 的 phase 边数；位置表由 perm 推出
    const posOf = new Array<number>(activeOrdered.length)
    perm.forEach((idx, pos) => { posOf[idx] = pos })
    const broken: string[][] = []
    let count = 0
    for (const p of pairs) {
      if (posOf[p.ai] > posOf[p.bi]) { count += p.ids.length; broken.push(p.ids) }
    }
    if (count < bestBrokenCount) {
      bestBrokenCount = count
      best = [...perm]
      bestBroken = broken
    }
  }
  const recurse = (depth: number): void => {
    if (depth === activeOrdered.length) { evaluate(); return }
    for (let i = 0; i < activeOrdered.length; i++) {
      if (used[i]) continue
      used[i] = true
      perm.push(i)
      recurse(depth + 1)
      perm.pop()
      used[i] = false
    }
  }
  recurse(0)
  // 闭包内赋值不被 TS 窄化追踪——显式收窄到本类型
  const bestList: number[] | null = best
  const brokenList: string[][] = bestBroken ?? []
  return { orderIndices: bestList ?? activeOrdered.map((_, i) => i), broken: brokenList }
}

/** 贪心破环策略（活跃 > PHASE_ENUM_MAX，精确穷举不可承受）：DFS 三色取确定性拓扑序。 */
function orderActiveByDfsCycleBreaking(
  activeOrdered: string[],
  support: Map<string, Map<string, string[]>>,
  rank: Map<string, number>,
): ActivePhaseOrder {
  // 贪心（活跃 > 8）：DFS 三色破环——指向在栈（灰）节点的边判回边，随其支撑边
  // 一起破。确定性：起点与邻接序均按声明序。
  const adj = buildActiveAdjacency(activeOrdered, support, rank)
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<string, number>(activeOrdered.map((p) => [p, WHITE] as const))
  const brokenEdgeIds = new Set<string>()
  const order: string[] = []
  const visit = (p: string): void => {
    color.set(p, GRAY)
    for (const q of adj.get(p) ?? []) {
      const c = color.get(q)
      if (c === GRAY) {
        const ids = support.get(p)?.get(q)
        if (ids) for (const id of ids) brokenEdgeIds.add(id)
      } else if (c === WHITE) {
        visit(q)
      }
    }
    color.set(p, BLACK)
    order.push(p)
  }
  for (const p of activeOrdered) {
    if (color.get(p) === WHITE) visit(p)
  }
  // visit 后序完成序 = 逆拓扑序——反转为拓扑序
  return { activeOrder: order.reverse(), brokenEdgeIds }
}

/** 活跃 phase 邻接表（邻接按 rank 升序 = 声明序，保证 DFS 确定性）。 */
function buildActiveAdjacency(
  activeOrdered: string[],
  support: Map<string, Map<string, string[]>>,
  rank: Map<string, number>,
): Map<string, string[]> {
  const adj = new Map<string, string[]>()
  for (const p of activeOrdered) adj.set(p, [])
  for (const [fp, inner] of support) {
    for (const tp of inner.keys()) {
      if (rank.has(fp) && rank.has(tp)) adj.get(fp)?.push(tp)
    }
  }
  for (const list of adj.values()) list.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0))
  return adj
}

/**
 * 空段插入：活跃列按拓扑序输出；空段按声明序插到「声明序在其之前的活跃全部
 * 输出之后、下一个活跃之前」（窄条夹在相邻活跃列之间的声明位；空段间保持声明序）。
 */
function interleaveEmptySegments(
  activeOrder: string[],
  phases: WorkflowDag['phases'],
  declarationRank: Map<string, number>,
): string[] {
  const allOrdered = [...phases].sort((a, b) => (declarationRank.get(a.name) ?? 0) - (declarationRank.get(b.name) ?? 0))
  const activeSet = new Set(activeOrder)
  const segs = allOrdered.filter((p) => !activeSet.has(p.name)).map((p) => p.name)
  const result: string[] = []
  let segCursor = 0
  for (const activeName of activeOrder) {
    while (
      segCursor < segs.length
      && (declarationRank.get(segs[segCursor]) ?? 0) < (declarationRank.get(activeName) ?? 0)
    ) {
      result.push(segs[segCursor])
      segCursor += 1
    }
    result.push(activeName)
  }
  while (segCursor < segs.length) {
    result.push(segs[segCursor])
    segCursor += 1
  }
  return result
}

// ── D-C：并行组边收编为汇流总线 ──

/** 总线边族（D-C）：源成员集 → 目标成员集的多对多连接收编为一条总线。 */
export type BusEdgeFamily = {
  /** 收编的静态边 id 集（这些边不再逐边路由）。 */
  edgeIds: string[]
  /** 源成员节点 id（桩出，按列内序）。 */
  sourceIds: string[]
  /** 目标成员节点 id（桩入，按列内序）。 */
  targetIds: string[]
}

/**
 * 并行组总线收编（D-C：3×3 / N→1 / 1→N 全形态走汇流总线，不画组框）。判定：
 * 对每个 |成员| ≥ 2 的 parallelGroup，组外某节点连到组内 ≥ 2 成员的边族收编
 * （组外节点可为多个——3×3 时两侧各按目标/源聚合为一条总线）；组内互连不收编
 * （并行成员间无序）。同一静态边只归属一族。
 */
export function collectBusFamilies(dag: WorkflowDag): BusEdgeFamily[] {
  const families: BusEdgeFamily[] = []
  const consumed = new Set<string>()
  const byId = new Map(dag.nodes.map((n) => [n.id, n] as const))
  for (const group of dag.parallelGroups) {
    if (group.nodeIds.length < GROUP_MIN_MEMBERS) continue
    const members = new Set(group.nodeIds.filter((id) => byId.has(id)))
    if (members.size < GROUP_MIN_MEMBERS) continue
    // 入边族：组外 u → 组内 ≥2 成员（按 u 聚合，全部 u 合为一条总线——3×3 形态）
    const inFamily = collectBusFamilySide(dag.edges, members, consumed, 'in')
    if (inFamily) families.push({ edgeIds: inFamily.edgeIds, sourceIds: inFamily.externalIds, targetIds: inFamily.innerIds })
    // 出边族：组内 → 组外 v ≥2 成员（按 v 聚合，全部 v 合为一条总线）
    const outFamily = collectBusFamilySide(dag.edges, members, consumed, 'out')
    if (outFamily) families.push({ edgeIds: outFamily.edgeIds, sourceIds: outFamily.innerIds, targetIds: outFamily.externalIds })
  }
  return families
}

/** 单侧边族产物：收编边 id + 组外端序（词法）+ 组内端去重集。 */
type BusFamilySide = { edgeIds: string[]; externalIds: string[]; innerIds: string[] }

/**
 * 单侧跨组边族收集（'in' = 组外 → 组内；'out' = 组内 → 组外）：组外端聚合，
 * ≥ GROUP_MIN_MEMBERS 条成族；族按组外端 id 词法序；成族边 id 收编进 consumed。
 * 未成族返回 null。
 */
function collectBusFamilySide(
  edges: WorkflowDagEdge[],
  members: ReadonlySet<string>,
  consumed: Set<string>,
  direction: 'in' | 'out',
): BusFamilySide | null {
  const byExternal = new Map<string, WorkflowDagEdge[]>()
  for (const e of edges) {
    const external = externalEndpointOf(e, members, consumed, direction)
    if (external === null) continue
    const list = byExternal.get(external) ?? []
    list.push(e)
    byExternal.set(external, list)
  }
  const qualified = [...byExternal.entries()]
    .filter(([, list]) => list.length >= GROUP_MIN_MEMBERS)
    .sort((a, b) => lexicalCompare(a[0], b[0]))
  if (qualified.length === 0) return null
  const edgeIds: string[] = []
  const innerIds = new Set<string>()
  for (const [, list] of qualified) {
    for (const e of list) { edgeIds.push(e.id); consumed.add(e.id); innerIds.add(innerEndpointOf(e, direction)) }
  }
  return { edgeIds, externalIds: qualified.map(([endpoint]) => endpoint), innerIds: [...innerIds] }
}

/** 跨组方向判定：非 loop-back、未收编、一端在组内另一端在组外时返回组外端，否则 null。 */
function externalEndpointOf(
  e: WorkflowDagEdge,
  members: ReadonlySet<string>,
  consumed: ReadonlySet<string>,
  direction: 'in' | 'out',
): string | null {
  if (consumed.has(e.id) || e.kind === 'loop-back') return null
  const innerEnd = innerEndpointOf(e, direction)
  const externalEnd = direction === 'in' ? e.from : e.to
  if (!members.has(innerEnd) || members.has(externalEnd)) return null
  return externalEnd
}

/** 方向取组内端：入边族（'in'）的组内端 = to；出边族（'out'）= from。 */
function innerEndpointOf(e: WorkflowDagEdge, direction: 'in' | 'out'): string {
  return direction === 'in' ? e.to : e.from
}

// ── C2：列内执行序 ──

/**
 * 列内执行序（C2）。约束 = 同列前向静态边（from 在上）∪ 最早实例 taskIndex 链
 *（有实例节点全序）；静态边与实例序矛盾时实例序优先、该边标逆序（inverted，
 * 由调用方转回边形态——「同列向上」形态不存在的结构性保证）。确定性 Kahn：
 * 零入度候选按 templateName 词法 + id 决胜（退化形态 = 既有词法序）；约束环
 * 兜底按同一决胜键强制出列（不抛错、不静默丢节点）。
 *
 * @param members 本分区节点（调用方保证同一分区内 id 唯一——复制节点单分区单副本）
 * @param sameColumnEdges 两端都在本分区的静态边（调用方已筛）
 * @param instanceOrder 节点 id → 最早实例 taskIndex
 * @returns 列内有序节点 id + 逆序边 id 集（走 back-u 形态）
 */
export function orderColumnNodes(
  members: WorkflowDagNode[],
  sameColumnEdges: WorkflowDagEdge[],
  instanceOrder: Map<string, number>,
): { orderedIds: string[]; invertedEdgeIds: Set<string> } {
  const inverted = new Set<string>()
  const idSet = new Set(members.map((n) => n.id))
  const graph = createConstraintGraph(members, idSet)
  addInstanceChainConstraints(members, instanceOrder, graph)
  applySameColumnStaticEdges(sameColumnEdges, idSet, instanceOrder, inverted, graph)
  return { orderedIds: drainByDeterministicKahn(idSet, graph, members), invertedEdgeIds: inverted }
}

/** 列内约束图（C2）：succ 邻接 + indeg 入度 + 去重加边入口（端点越界 / 重复边为 no-op）。 */
type ConstraintGraph = {
  succ: Map<string, Set<string>>
  indeg: Map<string, number>
  addConstraint: (from: string, to: string) => void
}

function createConstraintGraph(members: WorkflowDagNode[], idSet: ReadonlySet<string>): ConstraintGraph {
  // 节点副本：multi/dynamic 复制节点 id 重复（同 id 同列多副本不在列内约束范围——
  // 复制节点与复制节点之间无静态边，按展示键处理）
  const succ = new Map<string, Set<string>>()
  const indeg = new Map<string, number>()
  for (const n of members) { succ.set(n.id, new Set()); indeg.set(n.id, 0) }
  const addConstraint = (from: string, to: string): void => {
    const list = succ.get(from)
    if (!list || !idSet.has(to)) return
    if (list.has(to)) return
    list.add(to)
    indeg.set(to, (indeg.get(to) ?? 0) + 1)
  }
  return { succ, indeg, addConstraint }
}

/** 实例链约束（有实例节点按最早 taskIndex 全序——事实驱动，优先于静态边）。 */
function addInstanceChainConstraints(
  members: WorkflowDagNode[],
  instanceOrder: Map<string, number>,
  graph: ConstraintGraph,
): void {
  const withInstance = members
    .filter((n) => instanceOrder.has(n.id))
    .sort((a, b) => (instanceOrder.get(a.id) ?? 0) - (instanceOrder.get(b.id) ?? 0))
  for (let i = 1; i < withInstance.length; i++) graph.addConstraint(withInstance[i - 1].id, withInstance[i].id)
}

/** 同列前向静态边落约束（与实例序矛盾 → 记逆序边、不加约束——实例序优先）。 */
function applySameColumnStaticEdges(
  sameColumnEdges: WorkflowDagEdge[],
  idSet: ReadonlySet<string>,
  instanceOrder: Map<string, number>,
  inverted: Set<string>,
  graph: ConstraintGraph,
): void {
  for (const e of sameColumnEdges) {
    if (e.kind === 'loop-back') continue
    if (!idSet.has(e.from) || !idSet.has(e.to)) continue
    const fi = instanceOrder.get(e.from)
    const ti = instanceOrder.get(e.to)
    if (fi !== undefined && ti !== undefined && fi > ti) {
      inverted.add(e.id)
      continue
    }
    graph.addConstraint(e.from, e.to)
  }
}

/** 决胜键序取候选最优者（eligible 不过滤者不参选）；无候选返回 null。 */
function pickBestByTie(
  remaining: ReadonlySet<string>,
  eligible: (id: string) => boolean,
  tie: (id: string) => string,
): string | null {
  let pick: string | null = null
  for (const id of remaining) {
    if (eligible(id) && (pick === null || tie(id) < tie(pick))) pick = id
  }
  return pick
}

/** 列内决胜键：templateName 词法 + id（\u0000 分隔防前缀粘连），退化形态 = 既有词法序。 */
function columnTieKey(members: WorkflowDagNode[], id: string): string {
  const n = members.find((m) => m.id === id)
  return `${n?.templateName ?? ''}\u0000${id}`
}

/**
 * 确定性 Kahn 出清（决胜键 templateName + id；环兜底 = 剩余中键最小者强制出列，
 * 不抛错、不静默丢节点）。
 */
function drainByDeterministicKahn(
  idSet: ReadonlySet<string>,
  graph: ConstraintGraph,
  members: WorkflowDagNode[],
): string[] {
  const tie = (id: string): string => columnTieKey(members, id)
  const remaining = new Set(idSet)
  const ordered: string[] = []
  while (remaining.size > 0) {
    let pick = pickBestByTie(remaining, (id) => (graph.indeg.get(id) ?? 0) === 0, tie)
    if (pick === null) pick = pickBestByTie(remaining, () => true, tie)
    if (pick === null) break
    remaining.delete(pick)
    ordered.push(pick)
    for (const to of graph.succ.get(pick) ?? []) {
      graph.indeg.set(to, (graph.indeg.get(to) ?? 1) - 1)
    }
  }
  return ordered
}

/**
 * 边形态分类（layout.ts 组装 ledger 用）：破环边 / 逆序边 → back 形态；loop-back →
 * 自环或 back；总线收编边 → bus；其余按列关系给初值（forward / forward-skip /
 * forward-same）。最终几何形态由 layoutEdges 按同一分类定稿路由。
 */
export function classifyEdgeShapes(
  dag: WorkflowDag,
  colOfNode: Map<string, number>,
  brokenEdgeIds: ReadonlySet<string>,
  invertedEdgeIds: ReadonlySet<string>,
  busEdgeIds: ReadonlySet<string>,
): Map<string, DagEdgeShape> {
  const shapeOf = new Map<string, DagEdgeShape>()
  for (const e of dag.edges) {
    if (busEdgeIds.has(e.id)) { shapeOf.set(e.id, 'bus'); continue }
    if (e.kind === 'loop-back') {
      if (e.from === e.to) { shapeOf.set(e.id, 'self-loop'); continue }
      const fc = colOfNode.get(e.from)
      const tc = colOfNode.get(e.to)
      shapeOf.set(e.id, fc !== undefined && fc === tc ? 'back-u' : 'back-bus')
      continue
    }
    if (brokenEdgeIds.has(e.id) || invertedEdgeIds.has(e.id)) {
      shapeOf.set(e.id, colOfNode.get(e.from) === colOfNode.get(e.to) ? 'back-u' : 'back-bus')
      continue
    }
    const fc = colOfNode.get(e.from)
    const tc = colOfNode.get(e.to)
    if (fc === undefined || tc === undefined) { shapeOf.set(e.id, 'forward'); continue }
    if (tc === fc) shapeOf.set(e.id, 'forward-same')
    else if (tc - fc >= SKIP_COLUMN_MIN_DELTA) shapeOf.set(e.id, 'forward-skip')
    else shapeOf.set(e.id, 'forward')
  }
  return shapeOf
}
