/**
 * 实例归属消费 + 展示派生（蓝图的「动」半边的 renderer 侧）。
 *
 * 职责边界（S-1-3 数据源治理后）：实例归属匹配（tier0 dispatchChain 帧坐标挂接 /
 * legacy 名称匹配 / 派生与未匹配桶合成）已上移 runtime view-ready 投影——
 * subagent-core `workflow/application/instance-attribution.ts` 随
 * `WorkflowRunView.instanceAttribution` 下发，本文件只做 wire 消费
 * （materializeAttribution：步骤键反查步骤视图）与纯展示派生（分区副本 / 展示键）。
 * 匹配语义的判定逻辑不在本文件，禁止在此重算第二套匹配。
 *
 * 历史自 24aa44a52~1 的 blueprint-attribution.ts 恢复，实例载体为 workflow-next 的
 * WorkflowStepView（id = stepIndex、名字 = name）。纯函数零 IO。
 */
import {
  WORKFLOW_DAG_DEFAULT_PHASE,
  workflowStepKeyOf,
  type WorkflowDagNode,
  type WorkflowInstanceAttribution,
  type WorkflowStaticDag,
  type WorkflowStepView,
} from '@taiji/shared/workflow-next'

/** 步骤标识单源委托：`${stepIndex}:${attempt}` 键格式 SSOT 在 workflow-contract。 */
export function stepNodeKey(step: Pick<WorkflowStepView, 'stepIndex' | 'attempt'>): string {
  return workflowStepKeyOf(step)
}

/** wire 实例归属 → 展示消费形态（步骤键反查 view.steps；键失配的步骤静默跳过——视图同源键恒一致）。 */
export interface MaterializedAttribution { // oe-exempt:20261230:framework:workflow-dag 展示派生消费契约类型（数据形状非抽象接口）
  /** nodeId → 挂接实例列表（stepIndex 升序；runtime 侧已排序，反查保序）。 */
  byNode: Map<string, WorkflowStepView[]>
  /** runtime 侧派生节点（tier 0 未命中 rt 节点 + legacy phase 桶；首现序）。 */
  derivedNodes: WorkflowDagNode[]
}

export function materializeAttribution(
  attribution: WorkflowInstanceAttribution | undefined | null,
  steps: readonly WorkflowStepView[],
): MaterializedAttribution {
  const byKey = new Map(steps.map((s) => [stepNodeKey(s), s] as const))
  const byNode = new Map<string, WorkflowStepView[]>()
  if (attribution != null) {
    for (const [nodeId, keys] of Object.entries(attribution.byNode)) {
      const list: WorkflowStepView[] = []
      for (const key of keys) {
        const step = byKey.get(key)
        if (step !== undefined) list.push(step)
      }
      if (list.length > 0) byNode.set(nodeId, list)
    }
  }
  return { byNode, derivedNodes: attribution?.derivedNodes ?? [] }
}

// ── 展示派生（attribution）──

/** 展示键分隔符（节点 id 键空间与 phase 名不含 `@`——键可逆）。 */
const DISPLAY_KEY_SEPARATOR = '@'

/**
 * 复制节点 id 集：展示 DAG 中同一节点 id 出现 >1 次者（multi/dynamic 分区复制产物）。
 * 画布与布局据此判定展示键形态——单源本模块，消费方不得各自计数。
 */
export function replicatedNodeIds(dag: Pick<WorkflowStaticDag, 'nodes'>): Set<string> {
  const counts = new Map<string, number>()
  for (const node of dag.nodes) counts.set(node.id, (counts.get(node.id) ?? 0) + 1)
  const out = new Set<string>()
  for (const [id, count] of counts) {
    if (count > 1) out.add(id)
  }
  return out
}

/**
 * 节点展示键：复制节点 = `<nodeId>@<phase>`（分区副本各自成键）；单分区节点 = node.id。
 */
export function displayKeyOf(
  node: Pick<WorkflowDagNode, 'id' | 'phase'>,
  replicated: ReadonlySet<string>,
): string {
  return replicated.has(node.id) ? `${node.id}${DISPLAY_KEY_SEPARATOR}${node.phase}` : node.id
}

export interface WorkflowDisplayDag { // oe-exempt:20261230:framework:workflow-dag 展示派生契约类型（派生视图输出契约，数据形状非抽象接口）
  /** 展示用 DAG（multi/dynamic 节点按分区复制；分区清单静态序 + 运行时补尾）。 */
  dag: WorkflowStaticDag
  /**
   * 展示键 → 分区实例列表（stepIndex 升序）。复制节点各分区列表已按实例 phase 过滤
   * （互不混淆）。仅含非空列表；缺键 = 该展示节点零实例。
   */
  instancesByNode: Map<string, WorkflowStepView[]>
}

/** 实例的分区键：phase 缺失（undefined）统一归缺省分区常量——partitionSet 与过滤共用此函数保证自洽。 */
function partitionKeyOfCall(call: Pick<WorkflowStepView, 'phase'>): string {
  return call.phase ?? WORKFLOW_DAG_DEFAULT_PHASE
}

/**
 * 节点分区键集（保序去重）：kind 'runtime' → 实例分区键集；multi/dynamic → possiblePhases
 * ∪ 全部实例分区键；其余 → 静态 phase。最后统一并入所有实例的 partitionKeyOfCall 结果
 * ——任何实例的分区键都必在集合中，配合按 partitionKeyOfCall 过滤使每个实例恰好落入一个
 * 副本，从构造上保证无遗漏、无重复计数。
 */
function partitionSetOf(node: WorkflowDagNode, steps: readonly WorkflowStepView[]): string[] {
  const set: string[] = []
  const add = (key: string): void => {
    if (!set.includes(key)) set.push(key)
  }
  if (node.kind === 'runtime') {
    for (const s of steps) add(partitionKeyOfCall(s))
    if (set.length === 0) add(node.phase)
  } else if (node.phaseCertainty === 'multi' || node.phaseCertainty === 'dynamic') {
    for (const p of node.possiblePhases ?? []) add(p)
  } else {
    add(node.phase)
  }
  for (const s of steps) add(partitionKeyOfCall(s))
  if (set.length === 0) add(node.phase)
  return set
}

/**
 * 展示 DAG 派生主入口：静态 DAG + 实例归属消费产物 → 展示用 DAG + 展示键实例表。
 *
 * @param dag 静态蓝图（WorkflowRunView.dag；分区清单 = 解析器静态声明序）
 * @param matchResult 实例归属消费产物（materializeAttribution 结果；缺省 = 无实例数据
 *   ——全部节点按静态声明落位，零实例复制节点如实呈现可能面）
 */
export function deriveDisplayDag(
  dag: WorkflowStaticDag,
  matchResult?: Pick<MaterializedAttribution, 'byNode' | 'derivedNodes'>,
): WorkflowDisplayDag {
  const nodes = [...dag.nodes, ...(matchResult?.derivedNodes ?? [])]
  const byNode = matchResult?.byNode ?? new Map<string, WorkflowStepView[]>()

  // 分区清单：静态声明序（order 升序防御性稳定）→ 运行时新增 phase 按节点首现序补尾
  const phases = [...dag.phases].sort((a, b) => a.order - b.order)
  const knownPhases = new Set(phases.map((p) => p.name))
  const addPhase = (name: string): void => {
    if (knownPhases.has(name)) return
    knownPhases.add(name)
    phases.push({ name, order: phases.length })
  }

  // 节点 → 分区副本（新对象只改 phase；id/模板/坐标等身份字段原样——节点身份不变）。
  const replicas: WorkflowDagNode[] = []
  const instancesByNode = new Map<string, WorkflowStepView[]>()
  for (const node of nodes) {
    const calls = byNode.get(node.id) ?? []
    const partitionSet = partitionSetOf(node, calls)
    for (const phase of partitionSet) addPhase(phase)
    const replicated = partitionSet.length > 1
    for (const phase of partitionSet) {
      const replica = { ...node, phase }
      replicas.push(replica)
      const key = replicated ? `${node.id}${DISPLAY_KEY_SEPARATOR}${phase}` : node.id
      const partitionCalls = calls.filter((c) => partitionKeyOfCall(c) === phase)
      if (partitionCalls.length > 0) instancesByNode.set(key, partitionCalls)
    }
  }
  return {
    dag: {
      nodes: replicas,
      edges: dag.edges,
      phases,
      parallelGroups: dag.parallelGroups,
    },
    instancesByNode,
  }
}
