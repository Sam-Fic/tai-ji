/**
 * layout.ts —— D-1 拓扑列式布局主函数（设计 §2.5 C1-C6）：版面骨架由图结构推导
 *（D-S：静态声明定骨架，运行时只挂实例、永不重排），渲染时一次算出、零时间平抑。
 *
 * 输入 = 展示 DAG（blueprint-attribution deriveDisplayDag 产物）+ 实例卡区高度表
 * + 最早实例序表，输出 = 画布几何（分区矩形 / 节点坐标 / 边分类账 / 虚节点行表 /
 * 汇流总线族 / 画布尺寸）。纯函数零 IO、零 DOM——构建者白盒测试对象。
 *
 * 序（C1/C2 单源 layout-topology.ts）：
 * - C1 列序 = phase 图拓扑序 + 最小反馈弧集（破环边 → 回边走底部总线）；并列按
 *   静态声明序决胜；纯脚本空段按声明序插进活跃列之间。
 * - C2 列内序 = 执行序：同列前向边 + 最早实例 taskIndex 链作硬约束的确定性拓扑
 *   排序，无约束候选 templateName 词法决胜——「同列前向边的目标恒在源下方」构造
 *   性成立；实例事实序与静态边矛盾时实例序优先、静态边改判回边形态。
 *
 * 形态（C3 路由在 layout-edges.ts，C3-② 虚节点行分配在 layout-skip-lanes.ts；
 * 端点模型 D-P）：
 * - 端点 PORT_OFFSETS = [11, 22, 33]（每边 3 端点，22 = 主体高中点）+ 顶边
 *   TOP_PORT_OFFSET（自环入）；端点单向、每端点至多 1 线，由分配表构造保证。
 * - 跨 ≥ 2 列前向边走虚节点行：中间列空行带取横行 y（skipLanes 表），无空行带
 *   则列底扩虚行——「任何段不穿节点障碍盒」构造性成立，通道避让补丁退役。
 * - 并行组全连接（D-C）收编为汇流总线（busFamilies，路由层画桩-总线-干线-×N）。
 *
 * 表层（C5/C6）：
 * - C5 纯脚本段折叠 28px 窄条；0 节点 run 不渲染分区（clusters 空，D12 修复）。
 * - C6 分区标题截断到分区宽 − 24（titleText 常显截短，悬停全文由渲染层 title）。
 * - 条件谓词徽章带（A4 保留原则）：同列/跳列条件边的徽章走分区头徽章带，带行数
 *   按列内条件边数按需增行（14px/行）——同列共顶、跳列同列对互叠结构性消失（A9）。
 * - A7 调整：窄条保留虚线 + 序号 + 悬停全名；A13 组框不画保留（总线表达并行语义）。
 */
import { displayKeyOf, replicatedNodeIds } from '../blueprint-attribution'
import { estimateTextWidth } from './geometry'
import { WORKFLOW_DAG_DEFAULT_PHASE, type WorkflowDag, type WorkflowDagEdge, type WorkflowDagNode, type WorkflowDagPhase } from '@taiji/shared'
import { assignSkipLanes } from './layout-skip-lanes'
import {
  classifyEdgeShapes, collectBusFamilies, emptyEdgeLedger, orderColumnNodes, topologicalColumnOrder,
  type BusEdgeFamily, type DagEdgeShape, type EdgeLedger,
} from './layout-topology'

/** 节点卡片尺寸（px，画布坐标系）。 */
export const DAG_NODE_W = 156
export const DAG_NODE_H = 44

/** 端点 y 偏移值（D-P 裁决数值）：上四分位 / 中点 / 下四分位。 */
export const PORT_OFFSET_UPPER = 11
export const PORT_OFFSET_MID = 22
export const PORT_OFFSET_LOWER = 33
/** 端点模型（D-P）：每边 3 端点（主体缘 y 偏移；中点档）+ 顶边第 4 端点（自环入）。 */
export const PORT_OFFSETS = [PORT_OFFSET_UPPER, PORT_OFFSET_MID, PORT_OFFSET_LOWER] as const
/** 顶边端点 x 偏移（自环入锚；与右缘上四分位出锚拉开环体横向跨度）。 */
export const TOP_PORT_OFFSET = 104

/** 列内节点行距（节点间空隙，px；步进 = 节点高 + 实例卡区高 + 行距）。 */
const NODE_GAP = 18
/** 分区内边距：左右各 20（左带容同列回边 U 细道 2 车道——设计 §6.3 关键机制 2）。 */
export const CLUSTER_PAD_X = 20
/** 分区顶带高（单行徽章带基准）：标题 18 + 副标题 14 + 谓词徽章带 14（A4 专属带）。 */
export const CLUSTER_PAD_TOP = 44
/** 分区底内边距（列高 = 内容底 + 本值；layout-skip-lanes 列底扫描/扩行同消费）。 */
export const CLUSTER_PAD_BOTTOM = 12
/** 分区标题行高。 */
export const CLUSTER_TITLE_H = 18
/** 徽章带单行高（px；分区头专属带按需增行的步进）。 */
export const BADGE_BAND_ROW_H = 14
/** 徽章带基线与行底/首行卡顶的间隙（现行裁决口径：行 0 基线 = 首行卡顶 − 4）。 */
export const BADGE_BAND_BASELINE_LIFT = 4
/** 分区列间水平间距（基础值；相邻列条件边按谓词徽章宽自适应拉开）。 */
const CLUSTER_GAP_X = 32
/** 纯脚本段窄条宽（C5，A7 调整：merge.js 空段 82% 死空间收口）。 */
export const SCRIPT_ONLY_W = 28
/** 零节点 run 的最小占位尺寸（渲染层居中摘要提示的底板）。 */
const EMPTY_DAG_MIN_W = 240
const EMPTY_DAG_MIN_H = 96
/** 中点除数（矩形中心 = 左上 + 尺寸/2）。 */
const HALF = 2
/** 自环绕卡顶横段的头部预留（D-B：右 11 出 → 绕卡顶 → 顶 104 入；列首行自环节点
 *  的头顶被徽章带占据，该列顶带增高本值给环体横段留净空）。 */
export const SELF_LOOP_HEADROOM = 16
/** 分区标题截断余量（C6：截断到分区宽 − 24）。 */
const TITLE_TRUNCATE_INSET = 24
/** 分区标题字号宽估算参数（text-2xs = 11px mono，tracking 0.03em ≈ 0.33px/字）。 */
const TITLE_CJK_W = 11
const TITLE_ASCII_W = 6.6
const TITLE_TRACKING = 0.33
/** 省略号（ASCII 半宽档）。 */
const ELLIPSIS = '…'
const ELLIPSIS_W = TITLE_ASCII_W

// ── 实例小卡（节点主体下方的独立边框小卡，方案 C demo §3.3/§6 形态）几何 ──

/** 实例小卡高（px）：独立 rect 卡（状态点 + 实例 agent 名 + 状态染边框）。 */
export const INSTANCE_CHIP_H = 24
/** 相邻实例小卡间距（px；步进 = 卡高 + 间距）。 */
export const INSTANCE_CHIP_GAP = 4
/** 0 实例占位卡高（px；虚线「未触发 · 0 实例」——不伪造运行实例名）。 */
export const INSTANCE_PLACEHOLDER_H = 18
/** 实例卡区与节点主体的上间隙（px；卡区画在主体 rect 之外下方）。 */
export const INSTANCE_ZONE_TOP_GAP = 4

/**
 * 实例卡区总高（按挂接实例数，方案 C 三层结构）：≥1 实例每实例一张独立小卡；
 * 0 实例一行虚线占位卡。主体高恒 DAG_NODE_H——端点锚用主体缘偏移。
 */
export function instanceZoneHeight(instanceCount: number): number {
  if (instanceCount <= 0) return INSTANCE_ZONE_TOP_GAP + INSTANCE_PLACEHOLDER_H
  return INSTANCE_ZONE_TOP_GAP + instanceCount * (INSTANCE_CHIP_H + INSTANCE_CHIP_GAP) - INSTANCE_CHIP_GAP
}

// ── fit-to-view（默认打开时全图居中自适应）──

/** fit 四周留白（px，用户裁决：主体居中、四周空 ~20px）。 */
export const FIT_PAD_PX = 20
/** fit 缩放下限（与画布手动缩放共用同一可读性下限）。 */
export const ZOOM_MIN = 0.35
/** fit 缩放上上限：内容比视口小不放大（k 封顶 1，保持文字原生渲染不虚）。 */
const FIT_MAX_K = 1

/** 视口变换（k 缩放 + tx/ty 平移，画布 viewport 的 transform 三元组）。 */
export interface FitTransform { // oe-exempt:20261002:framework:workflow-viz 布局产物数据形状类型——布局纯函数的输出契约（数据形状非抽象接口，layout 单源）
  k: number
  tx: number
  ty: number
}

/**
 * 计算 fit-to-view 变换：内容缩放到两侧各留 pad 空隙后居中。
 * 容器某轴无布局环境（jsdom clientWidth/Height 缺失 = 0）时该轴不参与缩放约束、
 * 偏移取 0；两轴均缺失 → k=1 平移 0。
 */
export function computeFitTransform(
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number,
): FitTransform {
  if (contentW <= 0 || contentH <= 0) return { k: 1, tx: 0, ty: 0 }
  let k = FIT_MAX_K
  if (containerW > 0) k = Math.min(k, (containerW - FIT_PAD_PX * HALF) / contentW)
  if (containerH > 0) k = Math.min(k, (containerH - FIT_PAD_PX * HALF) / contentH)
  k = Math.max(ZOOM_MIN, Math.min(FIT_MAX_K, k))
  return {
    k,
    tx: containerW > 0 ? (containerW - contentW * k) / HALF : 0,
    ty: containerH > 0 ? (containerH - contentH * k) / HALF : 0,
  }
}

/** 布局后的节点几何（x/y = 主体左上角，h = 主体高恒 DAG_NODE_H）。 */
export interface DagLayoutNode { // oe-exempt:20261002:framework:workflow-viz 布局产物数据形状类型——列式布局纯函数的输出契约（数据形状非抽象接口，layout 单源）
  node: WorkflowDagNode
  /** 渲染键（展示键）：单分区节点 = node.id；复制节点 = `<nodeId>@<phase>`（单源 blueprint-attribution）。 */
  key: string
  x: number
  y: number
  h: number
  /** 实例卡区总高（含与主体的上间隙；回边总线底锚与穿卡障碍盒消费）。 */
  zoneH: number
}

/** 布局后的 phase 分区矩形（背景分区列）。 */
export interface DagLayoutCluster { // oe-exempt:20261002:framework:workflow-viz 布局产物数据形状类型——列式布局纯函数的输出契约（数据形状非抽象接口，layout 单源）
  phase: string
  x: number
  y: number
  width: number
  height: number
  /**
   * 纯脚本段（C5 窄条）：无归属调用点的非 default 分区。渲染层出虚线边框 +
   * 窄条竖排序号；空 default 分区（解析器缺省兜底名）整体消隐不占列。
   */
  scriptOnly: boolean
  /** 分区展示序号（1 起，执行序）。渲染层副标题消费。 */
  order: number
  /** 分区归属调用点数（副标题「n 调用点」数据源）。 */
  nodeCount: number
  /** 谓词徽章带行数（≥1；列内条件边按需增行——A9 修复的槽位分配）。 */
  badgeBandRows: number
  /** 徽章带行 0 基线 y（行 k 基线 = 本值 − BADGE_BAND_ROW_H×k；渲染与路由徽章锚单源）。 */
  badgeBandBaseY: number
  /** C6 标题常显文本（截断到分区宽 − TITLE_TRUNCATE_INSET；窄条不截断，渲染层竖排）。 */
  titleText: string
}

/** 布局产物：分区矩形 + 节点几何 + 边分类账 + 虚节点行表 + 汇流总线族。 */
export interface DagLayout { // oe-exempt:20261002:framework:workflow-viz 布局产物数据形状类型——列式布局纯函数的输出契约（数据形状非抽象接口，layout 单源）
  clusters: DagLayoutCluster[]
  nodes: DagLayoutNode[]
  width: number
  height: number
  /** 边分类账（C1/C2/D-C 单源构建；layoutEdges 与几何检测器消费）。 */
  ledger: EdgeLedger
  /** 汇流总线族（D-C 收编的并行组边；layoutEdges 画桩-总线-干线-×N）。 */
  busFamilies: BusEdgeFamily[]
  /** 虚节点行表：边 id（bus 族取首边 id 加前缀）→ 各中间列横行 y（列升序）。 */
  skipLanes: Map<string, number[]>
}

/** 节点实例卡区高度表（展示键 → zoneH；缺省键按 0 实例占位卡高）。 */
export type DagNodeZoneMap = Map<string, number>
/** 最早实例序表（展示键 → 最早实例 taskIndex；C2 列内执行序约束源）。 */
export type DagInstanceOrderMap = Map<string, number>

// ── 条件谓词徽章宽度估算（布局列距自适应与渲染徽章同源——SSOT 单处）──

/** 谓词徽章显示截断上限（完整原文走徽章 title 悬停；布局估宽与渲染显示共用）。 */
export const PREDICATE_MAX_CHARS = 40
/** 谓词徽章左右内边距合计（px，每侧 4）。 */
export const PREDICATE_BADGE_PAD_X = 8
/** 徽章与两侧卡片的最小净距（px，每侧——列距自适应的余量口径）。 */
export const PREDICATE_BADGE_CLEARANCE = 8
/** 跨列徽章基线相对边线 y 的上移量（px = 徽章底与线的净距 4 + 基线到徽章底下伸 3）。 */
export const PREDICATE_BADGE_LINE_LIFT = 7
/** 10px mono 单字符宽估算：CJK 全宽、ASCII 半宽。 */
const CJK_CHAR_W = 10
const ASCII_CHAR_W = 6
/** CJK 判定起点码点。 */
const CJK_START = 0x2e80

/** 谓词徽章宽估算（截短后文本逐字符宽累加 + 内边距；渲染画徽章 rect 同宽）。 */
export function predicateBadgeWidth(predicate: string): number {
  const text = predicate.length > PREDICATE_MAX_CHARS ? `${predicate.slice(0, PREDICATE_MAX_CHARS)}${ELLIPSIS}` : predicate
  let w = 0
  for (let i = 0; i < text.length; i++) {
    w += text.charCodeAt(i) > CJK_START ? CJK_CHAR_W : ASCII_CHAR_W
  }
  return w + PREDICATE_BADGE_PAD_X
}

/** 分区清单展开（声明序）+ 缺失分区防御补尾（节点不丢弃）。 */
function expandPhases(dag: WorkflowDag): WorkflowDagPhase[] {
  const known = new Set(dag.phases.map((p) => p.name))
  const ordered = [...dag.phases].sort((a, b) => a.order - b.order)
  const missing = [...new Set(dag.nodes.map((n) => n.phase).filter((p) => !known.has(p)))].sort()
  let nextOrder = ordered.length
  for (const phase of missing) {
    ordered.push({ name: phase, order: nextOrder })
    nextOrder += 1
  }
  return ordered
}

/** 分区标题截断（C6）：估算宽超分区宽 − TITLE_TRUNCATE_INSET 时截短 + 省略号。 */
function truncateTitle(text: string, boxWidth: number): string {
  const maxW = boxWidth - TITLE_TRUNCATE_INSET
  if (maxW <= 0) return text
  let w = 0
  for (let i = 0; i < text.length; i++) {
    const cw = text[i] === ELLIPSIS ? ELLIPSIS_W : estimateTextWidth(text[i], TITLE_CJK_W, TITLE_ASCII_W, TITLE_TRACKING)
    if (w + cw > maxW) {
      const TRUNCATE_BACKTRACK = 1 // 末字符换省略号（省略号自身占宽的回退位）
      return `${text.slice(0, Math.max(0, i - TRUNCATE_BACKTRACK))}${ELLIPSIS}`
    }
    w += cw
  }
  return text
}

/** 标题估算宽（C6 断言与渲染同口径——11px mono + 0.03em 字距）。 */
export function titleWidthPx(text: string): number {
  return estimateTextWidth(text, TITLE_CJK_W, TITLE_ASCII_W, TITLE_TRACKING)
}

/**
 * 计算 D-1 拓扑列式布局。零节点 run（纯门禁脚本）：clusters 空 + 最小占位——
 * C5「0 节点无分区」结构性成立（渲染层出空画布 + 居中摘要提示）。
 */
export function layoutDag(
  dag: WorkflowDag,
  nodeZones: DagNodeZoneMap = new Map(),
  instanceOrder: DagInstanceOrderMap = new Map(),
): DagLayout {
  if (dag.nodes.length === 0) {
    return {
      clusters: [], nodes: [], width: EMPTY_DAG_MIN_W, height: EMPTY_DAG_MIN_H,
      ledger: emptyEdgeLedger(), busFamilies: [], skipLanes: new Map(),
    }
  }
  // 缺失分区防御补尾（节点 phase 不在声明清单时不丢列）——补全后的 DAG 供拓扑与分组
  const expanded: WorkflowDag = { ...dag, phases: expandPhases(dag) }
  const replicated = replicatedNodeIds(expanded)
  const displayKey = (node: WorkflowDagNode): string => displayKeyOf(node, replicated)

  // C1：拓扑列序（含空段窄条位）+ 破环边集
  const { columnOrder, brokenEdgeIds } = topologicalColumnOrder(expanded)

  // 可见列（空 default 消隐；0 节点已提前返回）与列索引表
  const { visiblePhases, colOfPhase, colOfNode } = buildColumnIndices(dag, columnOrder)

  // D-C 汇流总线族（并行组边收编——这些边不再逐边路由）
  const busFamilies = collectBusFamilies(dag)
  const busEdgeIds = collectBusEdgeIds(busFamilies)

  // 自环节点集（D-B：每卡至多 1 自环——同 (from,to) 回边由路由层合并）
  const selfLoopHeadIds = collectSelfLoopHeadIds(dag)

  // C2：列内执行序（每分区独立约束求解；逆序边在此产出）
  const membersByPhase = groupMembersByPhase(dag)
  const { orderedKeysByPhase, invertedEdgeIds } = orderPhaseColumns(
    dag, visiblePhases, membersByPhase, colOfPhase, colOfNode, instanceOrder, displayKey,
  )

  // 边形态分类（破环 / 逆序 / 总线 / 列关系初分类）
  const shapeOf = classifyEdgeShapes(dag, colOfNode, brokenEdgeIds, invertedEdgeIds, busEdgeIds)
  const ledger: EdgeLedger = { shapeOf, brokenEdgeIds, invertedEdgeIds }

  // 徽章带行数（A9 槽位分配）：同列 + 跳列条件边走分区头带，按列计数增行
  const badgeRows = countBadgeRows(dag, shapeOf, colOfNode, busFamilies)

  // 相邻列条件边谓词徽章列距自适应（A4：徽章骑线平铺在列间隙内不跨卡片）
  const gapExtra = computeBadgeGapExtra(dag, colOfNode)

  // 分区几何（窄条宽 / 徽章带行 / 标题截断）+ 节点坐标（C2 序定行）
  const columns = layoutClusterColumns(
    visiblePhases, membersByPhase, orderedKeysByPhase, selfLoopHeadIds,
    badgeRows, gapExtra, nodeZones, displayKey,
  )

  // 虚节点行分配（C3-②：forward-skip 与跨列 bus 的中介列横行 y；可能扩列高）
  const skipLanes = assignSkipLanes(dag, colOfNode, columns.colNodes, columns.clusters, ledger, busFamilies)

  // 画布高 = 分区高度最大值（列底扩虚行抬高列高后取终值）
  let height = 0
  for (const cluster of columns.clusters) height = Math.max(height, cluster.height)

  return {
    clusters: columns.clusters,
    nodes: columns.nodes,
    width: columns.width,
    height,
    ledger,
    busFamilies,
    skipLanes,
  }
}

// ── layoutDag 编排的私有子函数（文件内不导出；顺序 = 编排序）──

/** 每分区节点计数（phase → 节点数；空 default 消隐判据的数据源）。 */
function phaseMemberCounts(nodes: WorkflowDagNode[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const n of nodes) counts.set(n.phase, (counts.get(n.phase) ?? 0) + 1)
  return counts
}

/** 可见列与列索引表：空 default 消隐出 visiblePhases；colOfNode 取首副本。 */
function buildColumnIndices(
  dag: WorkflowDag,
  columnOrder: string[],
): { visiblePhases: string[]; colOfPhase: Map<string, number>; colOfNode: Map<string, number> } {
  // memberCount 读 dag.nodes——expanded 是浅拷贝只换 phases，nodes 数组同引用
  const memberCount = phaseMemberCounts(dag.nodes)
  const visiblePhases = columnOrder.filter((name) => !isHiddenEmptyDefault(name, memberCount.get(name) ?? 0))
  const colOfPhase = new Map(visiblePhases.map((name, i) => [name, i] as const))
  // colOfNode 取首副本（对复制节点与 layout-edges byId 末副本基不一致）；不可达前提 =
  // 解析器边只连 single 节点——放宽边规则时需同步此选择。
  const colOfNode = new Map<string, number>()
  for (const n of dag.nodes) {
    const col = colOfPhase.get(n.phase)
    if (col !== undefined && !colOfNode.has(n.id)) colOfNode.set(n.id, col)
  }
  return { visiblePhases, colOfPhase, colOfNode }
}

/** D-C 总线族收编边集（这些边不再逐边路由）。 */
function collectBusEdgeIds(busFamilies: BusEdgeFamily[]): Set<string> {
  const ids = new Set<string>()
  for (const f of busFamilies) for (const id of f.edgeIds) ids.add(id)
  return ids
}

/** 自环节点集（D-B：每卡至多 1 自环——同 (from,to) 回边由路由层合并）。 */
function collectSelfLoopHeadIds(dag: WorkflowDag): Set<string> {
  const ids = new Set<string>()
  for (const e of dag.edges) {
    if (e.kind === 'loop-back' && e.from === e.to) ids.add(e.from)
  }
  return ids
}

/** 分区成员分组（phase → 节点清单，按声明序追加）。 */
function groupMembersByPhase(dag: WorkflowDag): Map<string, WorkflowDagNode[]> {
  const membersByPhase = new Map<string, WorkflowDagNode[]>()
  for (const n of dag.nodes) {
    const list = membersByPhase.get(n.phase) ?? []
    list.push(n)
    membersByPhase.set(n.phase, list)
  }
  return membersByPhase
}

/** 最早实例 taskIndex 按 node.id 收集（C2 排序的硬约束源）。 */
function idInstanceOrderOf(
  members: WorkflowDagNode[],
  instanceOrder: DagInstanceOrderMap,
  displayKey: (node: WorkflowDagNode) => string,
): Map<string, number> {
  const byId = new Map<string, number>()
  for (const m of members) {
    const io = instanceOrder.get(displayKey(m))
    if (io !== undefined) byId.set(m.id, io)
  }
  return byId
}

/** C2 列内执行序（每分区独立约束求解；逆序边在此产出）。 */
function orderPhaseColumns(
  dag: WorkflowDag,
  visiblePhases: string[],
  membersByPhase: Map<string, WorkflowDagNode[]>,
  colOfPhase: Map<string, number>,
  colOfNode: Map<string, number>,
  instanceOrder: DagInstanceOrderMap,
  displayKey: (node: WorkflowDagNode) => string,
): { orderedKeysByPhase: Map<string, string[]>; invertedEdgeIds: Set<string> } {
  const orderedKeysByPhase = new Map<string, string[]>()
  const invertedEdgeIds = new Set<string>()
  for (const phase of visiblePhases) {
    const members = membersByPhase.get(phase) ?? []
    if (members.length === 0) continue
    const phaseCol = colOfPhase.get(phase)
    const sameColEdges = dag.edges.filter(
      (e) => colOfNode.get(e.from) === phaseCol && colOfNode.get(e.to) === phaseCol,
    )
    const idInstanceOrder = idInstanceOrderOf(members, instanceOrder, displayKey)
    const { orderedIds, invertedEdgeIds: inv } = orderColumnNodes(members, sameColEdges, idInstanceOrder)
    for (const id of inv) invertedEdgeIds.add(id)
    const keyOfId = new Map(members.map((m) => [m.id, displayKey(m)] as const))
    orderedKeysByPhase.set(phase, orderedIds.map((id) => keyOfId.get(id) ?? id))
  }
  return { orderedKeysByPhase, invertedEdgeIds }
}

/** 徽章带行数（A9 槽位分配）：同列 + 跳列条件边走分区头带，按列计数增行。 */
function countBadgeRows(
  dag: WorkflowDag,
  shapeOf: Map<string, DagEdgeShape>,
  colOfNode: Map<string, number>,
  busFamilies: BusEdgeFamily[],
): Map<number, number> {
  const badgeRows = new Map<number, number>()
  countConditionalBadgeRows(dag, shapeOf, colOfNode, badgeRows)
  countBusBadgeRows(busFamilies, colOfNode, badgeRows)
  return badgeRows
}

/** 列内条件边徽章计数：逆序/破环条件边（回边形态，罕见）徽章同样走头带（源列）。 */
function countConditionalBadgeRows(
  dag: WorkflowDag,
  shapeOf: Map<string, DagEdgeShape>,
  colOfNode: Map<string, number>,
  badgeRows: Map<number, number>,
): void {
  const countBadge = (col: number): void => {
    badgeRows.set(col, (badgeRows.get(col) ?? 0) + 1)
  }
  for (const e of dag.edges) {
    const col = conditionalBadgeCol(e, shapeOf, colOfNode)
    if (col !== null) countBadge(col)
  }
}

/**
 * 条件边徽章计入的列（null = 不占头带）：相邻列骑线（列距自适应）不入；
 * 逆序/破环（back-bus / back-u）走源列，其余（同列/跳列）走目标列。
 */
function conditionalBadgeCol(
  e: WorkflowDagEdge,
  shapeOf: Map<string, DagEdgeShape>,
  colOfNode: Map<string, number>,
): number | null {
  if (e.kind !== 'conditional' || e.predicate === undefined) return null
  const shape = shapeOf.get(e.id)
  const fc = colOfNode.get(e.from)
  const tc = colOfNode.get(e.to)
  if (fc === undefined || tc === undefined) return null
  if (shape === 'forward' && Math.abs(fc - tc) === 1) return null // 相邻列骑线（列距自适应），不占头带
  return badgeColOf(shape, fc, tc)
}

/** 回边形态条件边的徽章列 = 源列；其余（同列/跳列）= 目标列。 */
function badgeColOf(shape: DagEdgeShape | undefined, fc: number, tc: number): number {
  return shape === 'back-bus' || shape === 'back-u' ? fc : tc
}

/** 汇流总线 ×N 徽章同样挂目标列头带（每族一行；目标列取族内最大）。 */
function countBusBadgeRows(
  busFamilies: BusEdgeFamily[],
  colOfNode: Map<string, number>,
  badgeRows: Map<number, number>,
): void {
  for (const f of busFamilies) {
    let tgtCol = -1
    for (const id of f.targetIds) {
      const c = colOfNode.get(id)
      if (c !== undefined) tgtCol = Math.max(tgtCol, c)
    }
    if (tgtCol >= 0) badgeRows.set(tgtCol, (badgeRows.get(tgtCol) ?? 0) + 1)
  }
}

/** 相邻列条件边谓词徽章列距自适应（A4：徽章骑线平铺在列间隙内不跨卡片）。 */
function computeBadgeGapExtra(dag: WorkflowDag, colOfNode: Map<string, number>): Map<number, number> {
  const gapExtra = new Map<number, number>()
  for (const e of dag.edges) {
    if (e.kind !== 'conditional' || e.predicate === undefined) continue
    const fc = colOfNode.get(e.from)
    const tc = colOfNode.get(e.to)
    if (fc === undefined || tc === undefined || Math.abs(fc - tc) !== 1) continue
    const between = Math.min(fc, tc)
    const needed = predicateBadgeWidth(e.predicate) + PREDICATE_BADGE_CLEARANCE * HALF - CLUSTER_PAD_X * HALF
    gapExtra.set(between, Math.max(gapExtra.get(between) ?? 0, needed))
  }
  return gapExtra
}

/** 列落位请求（layoutClusterColumns → layoutSingleColumn 的列级输入）。 */
interface ColumnLayoutRequest {
  /** 列序号（0 起；badgeRows / gapExtra / order 的键）。 */
  index: number
  /** 分区名（分区矩形与标题文本）。 */
  phase: string
  /** 分区成员（nodeCount 与展示键反查的数据源）。 */
  members: WorkflowDagNode[]
  /** C2 列内执行序（展示键序；落位与自环头部预留判定源）。 */
  orderedKeys: string[]
  /** 列左缘 x（本列全部几何的横向原点）。 */
  cursorX: number
  selfLoopHeadIds: Set<string>
  badgeRows: Map<number, number>
  gapExtra: Map<number, number>
  nodeZones: DagNodeZoneMap
  displayKey: (node: WorkflowDagNode) => string
}

/** 分区几何与节点坐标（列循环：窄条宽 / 徽章带行 / 标题截断 / C2 序定行）。 */
function layoutClusterColumns(
  visiblePhases: string[],
  membersByPhase: Map<string, WorkflowDagNode[]>,
  orderedKeysByPhase: Map<string, string[]>,
  selfLoopHeadIds: Set<string>,
  badgeRows: Map<number, number>,
  gapExtra: Map<number, number>,
  nodeZones: DagNodeZoneMap,
  displayKey: (node: WorkflowDagNode) => string,
): { clusters: DagLayoutCluster[]; nodes: DagLayoutNode[]; colNodes: Map<number, DagLayoutNode[]>; width: number } {
  const clusters: DagLayoutCluster[] = []
  const nodes: DagLayoutNode[] = []
  const colNodes = new Map<number, DagLayoutNode[]>()
  let cursorX = 0
  for (let i = 0; i < visiblePhases.length; i++) {
    const phase = visiblePhases[i]
    const column = layoutSingleColumn({
      index: i,
      phase,
      members: membersByPhase.get(phase) ?? [],
      orderedKeys: orderedKeysByPhase.get(phase) ?? [],
      cursorX,
      selfLoopHeadIds,
      badgeRows,
      gapExtra,
      nodeZones,
      displayKey,
    })
    clusters.push(column.cluster)
    colNodes.set(i, column.placed)
    nodes.push(...column.placed)
    cursorX += column.width
    if (i < visiblePhases.length - 1) cursorX += Math.max(CLUSTER_GAP_X, gapExtra.get(i) ?? 0)
  }
  return { clusters, nodes, colNodes, width: cursorX }
}

/** 单列落位：分区矩形（y=0；高 = 内容底与单卡最小高的较大者）+ 列内节点 + 列宽。 */
function layoutSingleColumn(req: ColumnLayoutRequest): {
  cluster: DagLayoutCluster
  placed: DagLayoutNode[]
  width: number
} {
  const scriptOnly = req.members.length === 0
  const width = scriptOnly ? SCRIPT_ONLY_W : DAG_NODE_W + CLUSTER_PAD_X * HALF
  const byKey = new Map(req.members.map((m) => [req.displayKey(m), m] as const))
  const rows = Math.max(1, req.badgeRows.get(req.index) ?? 0)
  // D-B 自环头部预留：列首行（C2 序首位）为自环端点时顶带增高，给绕卡顶横段留净空
  const firstNodeId = req.orderedKeys.length > 0 ? byKey.get(req.orderedKeys[0])?.id : undefined
  const headroom = firstNodeId !== undefined && req.selfLoopHeadIds.has(firstNodeId) ? SELF_LOOP_HEADROOM : 0
  const padTop = CLUSTER_PAD_TOP + BADGE_BAND_ROW_H * (rows - 1) + headroom
  const topY = padTop + CLUSTER_TITLE_H
  const singleNodeMinHeight = topY + DAG_NODE_H + CLUSTER_PAD_BOTTOM
  const { placed, contentBottom } = placeColumnNodes(
    req.orderedKeys, byKey, req.cursorX, topY, singleNodeMinHeight, req.nodeZones,
  )
  const cluster: DagLayoutCluster = {
    phase: req.phase,
    x: req.cursorX,
    y: 0,
    width,
    height: Math.max(contentBottom, singleNodeMinHeight),
    scriptOnly,
    order: req.index + 1,
    nodeCount: req.members.length,
    badgeBandRows: rows,
    badgeBandBaseY: topY - BADGE_BAND_BASELINE_LIFT,
    titleText: scriptOnly ? req.phase : truncateTitle(req.phase, width),
  }
  return { cluster, placed, width }
}

/** 列内节点落位（C2 序定行：首行 topY 起，行步进 = 主体高 + 实例卡区高 + 行距）。 */
function placeColumnNodes(
  orderedKeys: string[],
  byKey: Map<string, WorkflowDagNode>,
  cursorX: number,
  topY: number,
  emptyBottom: number,
  nodeZones: DagNodeZoneMap,
): { placed: DagLayoutNode[]; contentBottom: number } {
  const placed: DagLayoutNode[] = []
  let cursorY = topY
  for (const key of orderedKeys) {
    const node = byKey.get(key)
    if (node === undefined) continue
    const zoneH = nodeZones.get(key) ?? nodeZones.get(node.id) ?? instanceZoneHeight(0)
    placed.push({ node, key, x: cursorX + CLUSTER_PAD_X, y: cursorY, h: DAG_NODE_H, zoneH })
    cursorY += DAG_NODE_H + zoneH + NODE_GAP
  }
  const last = placed[placed.length - 1]
  const contentBottom = last !== undefined
    ? last.y + last.h + last.zoneH + CLUSTER_PAD_BOTTOM
    : emptyBottom
  return { placed, contentBottom }
}

/** 空分区判据（空 default 消隐 = 方案 C；0 节点 run 的全消隐在 layoutDag 入口提前返回）。 */
function isHiddenEmptyDefault(name: string, count: number): boolean {
  return count === 0 && name === WORKFLOW_DAG_DEFAULT_PHASE
}

// re-export：路由层与检测器消费的类型（对外契约单处）
export type { BusEdgeFamily, DagEdgeShape, EdgeLedger } from './layout-topology'
