/**
 * layout-ports.ts —— D-P 端点模型与端点分配表（layout-edges.ts 的端点分配段）。
 *
 * 抽自 layout-edges.ts（文件行数上限 500 的拆分）：纯函数，输入 = 静态边集 +
 * 布局产物 + 节点索引 + 总线收编边集，输出 = 每边端点对（分配序固定保证确定性；
 * 每端点至多 1 线由占用表构造保证；表外形态（back-bus/back-u）= 回边底部锚）。
 */
import type { WorkflowDagEdge, WorkflowStaticDag } from '@taiji/shared/workflow-next'
import { DAG_NODE_H, PORT_OFFSETS, type DagLayout, type DagLayoutNode } from './layout'
import type { DagEdgeShape } from './layout-topology'

/** 取半除数。 */
const HALF = 2

/** 端点（D-P）：主体缘方位 + 缘上偏移。left/right ∈ PORT_OFFSETS；bottom ∈ {中点}（回边底锚）。 */
export interface DagPort { // oe-exempt:20261230:framework:workflow-dag 路由产物数据形状（端点模型，非抽象接口）
  side: 'left' | 'right' | 'bottom'
  offset: number
}

/** 端点对（边的两端——分配表按边落位）。 */
export type EdgePorts = { from: DagPort; to: DagPort }

/** 端点占用表（right = 出桩侧、left = 入桩侧）。 */
type PortTables = {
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
  'forward-same': (e, tables) => {
    // 同列前向：出优先 33、入优先 22（中继卡两端点）；同列扇入 2 时入顺延 33/11
    const fo = takeOffset(tables.rightUsed, e.from, [PORT_OFFSETS[2], PORT_OFFSETS[1], PORT_OFFSETS[0]])
    const fi = takeOffset(tables.rightUsed, e.to, [PORT_OFFSETS[1], PORT_OFFSETS[2], PORT_OFFSETS[0]])
    return { from: { side: 'right', offset: fo }, to: { side: 'right', offset: fi } }
  },
  'forward': assignDirectionalPorts,
  'forward-skip': assignDirectionalPorts,
}

function assignDirectionalPorts(e: WorkflowDagEdge, tables: PortTables, byId: ReadonlyMap<string, DagLayoutNode>): EdgePorts {
  // 方向化端点序（D6 桩段错位配套）：下行边升序取（11/22/33）、上行边降序取
  //（33/22/11）——跨向边的桩段 y 结构性错开，走廊内「出桩 × 入桩」同 y 交叠构造性不存在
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

export function allocatePorts(dag: WorkflowStaticDag, layout: DagLayout, byId: ReadonlyMap<string, DagLayoutNode>, busEdgeIds: ReadonlySet<string>): Map<string, EdgePorts> {
  const tables: PortTables = { rightUsed: new Map(), leftUsed: new Map() }; const ports = new Map<string, EdgePorts>()
  for (const e of dag.edges) {
    const shape = layout.ledger.shapeOf.get(e.id)
    if (shape === undefined || busEdgeIds.has(e.id)) continue
    ports.set(e.id, (PORT_ASSIGNERS[shape] ?? assignBottomPorts)(e, tables, byId))
  }
  return ports
}
