/**
 * blueprint-attribution.ts —— 展示 DAG 派生纯函数（DAG 可视化阶段 3 渲染事实化，
 * 设计 §2.4 + 裁决 D-S：版面骨架由静态声明决定，运行时只挂实例、永不重排）。
 *
 * 输入 = 静态 DAG（解析器产物：分区清单 metaPhases → phaseLiterals 首现序已定）+
 * 匹配产物（matchInstancesToNodes：byNode + derivedNodes）；输出 = 展示用 WorkflowDag
 *（新对象，输入不 mutate）+ 展示键实例表。节点 phase 归属只来自静态声明，运行时事实
 * 只决定「节点出现在哪些分区、各分区挂哪些实例」：
 *
 * - 分区清单序 = 静态声明序（dag.phases 原序，渲染不再重排）；运行时新增 phase
 *  （派生节点实例携带、静态清单没有）按节点首现序补尾。
 * - 节点分区集（sound-or-multi 消费）：
 *   · phaseCertainty 'multi'/'dynamic' → 在 possiblePhases 全部分区各呈现一次（静态
 *     骨架完整呈现可能面）；实例 phase 事实落在 possiblePhases 之外时如实并入（事实
 *     优先于静态声明，V2-2 断言其常态为空集）。
 *   · 'single' / 无 phaseCertainty（legacy 数据）→ 静态 phase 分区。
 *   · 'unphase' → 解析器缺省桶分区（WORKFLOW_DAG_DEFAULT_PHASE）。
 *   · kind 'runtime'（tier 0 派生节点）→ 实例 phase 事实集（无静态声明可依）。
 * - 实例分区过滤：复制节点在每个分区的实例列表 = 该节点实例中 phase 等于分区名者
 *  （V3-2「各分区实例列表互不混淆」）；单分区节点挂全量实例。
 * - 展示键（复制节点的消费侧键）：节点 id 在展示 DAG 中唯一时键 = node.id（与既有
 *   byNode/nodeStates 键空间兼容）；复制节点键 = `<nodeId>@<phase>`（节点身份不变，
 *   渲染键与实例/状态表按展示键区分分区副本）。
 *
 * 消费链：WorkflowVizOverlayHost 单处派生（matchResult 之后）→ 画布（WorkflowVizDag
 * 经 displayKeyOf 查实例/状态表、经 DagLayoutNode.key 作渲染键）/图例/点击语义。
 */
import type { WorkflowAgentCall, WorkflowDag, WorkflowDagNode } from '@taiji/shared'
import type { WorkflowInstanceMatchResult } from './blueprint-match'

/** 展示键分隔符（节点 id 键空间 `agent-L-C` / `rt-L-C` 与 phase 名不含 `@`——键可逆）。 */
const DISPLAY_KEY_SEPARATOR = '@'

/**
 * 复制节点 id 集：展示 DAG 中同一节点 id 出现 >1 次者（multi/dynamic 分区复制产物）。
 * 画布与布局据此判定展示键形态——单源本模块，消费方不得各自计数。
 */
export function replicatedNodeIds(dag: Pick<WorkflowDag, 'nodes'>): Set<string> {
  const counts = new Map<string, number>()
  for (const node of dag.nodes) counts.set(node.id, (counts.get(node.id) ?? 0) + 1)
  const out = new Set<string>()
  for (const [id, count] of counts) {
    if (count > 1) out.add(id)
  }
  return out
}

/**
 * 节点展示键：复制节点 = `<nodeId>@<phase>`（分区副本各自成键）；单分区节点 = node.id
 *（保持既有 nodeStates / instancesByNode 键空间——零迁移）。
 */
export function displayKeyOf(
  node: Pick<WorkflowDagNode, 'id' | 'phase'>,
  replicated: ReadonlySet<string>,
): string {
  return replicated.has(node.id) ? `${node.id}${DISPLAY_KEY_SEPARATOR}${node.phase}` : node.id
}

export interface WorkflowDisplayDag { // oe-exempt:20261210:framework:workflow-viz 展示派生契约类型——派生视图输出契约（数据形状非抽象接口，attribution 单源）
  /** 展示用 DAG（multi/dynamic 节点按分区复制；分区清单静态序 + 运行时补尾）。 */
  dag: WorkflowDag
  /**
   * 展示键 → 分区实例列表（taskIndex 升序）。键 = displayKeyOf（复制节点
   * `<nodeId>@<phase>`，单分区节点 node.id）；复制节点各分区列表已按实例 phase 过滤
   * （互不混淆）。仅含非空列表；缺键 = 该展示节点零实例。
   */
  instancesByNode: Map<string, WorkflowAgentCall[]>
}

/** 实例 phase 事实集（保序去重；phase 缺失的实例不参与分区判定）。 */
function instancePhases(calls: readonly WorkflowAgentCall[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const call of calls) {
    if (call.phase === undefined || seen.has(call.phase)) continue
    seen.add(call.phase)
    out.push(call.phase)
  }
  return out
}

/**
 * 节点分区集（见文件头规则表）。possiblePhases 缺空 / 实例事实皆缺时兜底静态 phase
 * 分区——节点永不因分区集为空而消失。
 */
function partitionSetOf(node: WorkflowDagNode, calls: readonly WorkflowAgentCall[]): string[] {
  const runtime = instancePhases(calls)
  let set: string[]
  if (node.kind === 'runtime') {
    set = runtime.length > 0 ? runtime : [node.phase]
  } else if (node.phaseCertainty === 'multi' || node.phaseCertainty === 'dynamic') {
    set = [...(node.possiblePhases ?? [])]
    for (const phase of runtime) {
      if (!set.includes(phase)) set.push(phase)
    }
  } else {
    set = [node.phase]
  }
  if (set.length === 0) set = [node.phase]
  return set
}

/**
 * 展示 DAG 派生主入口：静态 DAG + 匹配产物 → 展示用 DAG + 展示键实例表。
 *
 * @param dag 静态蓝图（session.getWorkflowDag 成功臂；分区清单 = 解析器静态声明序）
 * @param matchResult 匹配产物（matchInstancesToNodes 结果；缺省 = 无实例数据——全部
 *   节点按静态声明落位，零实例复制节点如实呈现可能面）
 */
export function deriveDisplayDag(
  dag: WorkflowDag,
  matchResult?: Pick<WorkflowInstanceMatchResult, 'byNode' | 'derivedNodes'>,
): WorkflowDisplayDag {
  const nodes = [...dag.nodes, ...(matchResult?.derivedNodes ?? [])]
  const byNode = matchResult?.byNode ?? new Map<string, WorkflowAgentCall[]>()

  // 分区清单：静态声明序（dag.phases 原序，order 升序防御性稳定）→ 运行时新增 phase
  // 按节点首现序补尾（节点序 = 静态序 + 派生节点事件流序，首现序稳定）
  const phases = [...dag.phases].sort((a, b) => a.order - b.order)
  const knownPhases = new Set(phases.map((p) => p.name))
  const addPhase = (name: string): void => {
    if (knownPhases.has(name)) return
    knownPhases.add(name)
    phases.push({ name, order: phases.length })
  }

  // 节点 → 分区副本（新对象只改 phase；id/模板/坐标等身份字段原样——节点身份不变）。
  // 展示键与消费方（画布/布局经 replicatedNodeIds(displayDag)）同一规则对账：副本数
  // >1 的节点用 `<id>@<phase>`，单分区节点用 node.id。
  const replicas: WorkflowDagNode[] = []
  const instancesByNode = new Map<string, WorkflowAgentCall[]>()
  for (const node of nodes) {
    const calls = byNode.get(node.id) ?? []
    const partitionSet = partitionSetOf(node, calls)
    for (const phase of partitionSet) addPhase(phase)
    const replicated = partitionSet.length > 1
    for (const phase of partitionSet) {
      const replica = replicated ? { ...node, phase } : node
      replicas.push(replica)
      const key = replicated ? `${node.id}${DISPLAY_KEY_SEPARATOR}${phase}` : node.id
      const partitionCalls = replicated ? calls.filter((c) => c.phase === phase) : calls
      if (partitionCalls.length > 0) instancesByNode.set(key, partitionCalls)
    }
  }
  return {
    dag: {
      nodes: replicas,
      edges: dag.edges,
      phases,
      parallelGroups: dag.parallelGroups,
      loops: dag.loops,
    },
    instancesByNode,
  }
}
