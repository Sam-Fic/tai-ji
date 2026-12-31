/**
 * 蓝图-实例匹配与展示派生（蓝图的「动」半边：运行时实例挂接静态调用点）。
 * 自 24aa44a52~1 的 blueprint-match.ts + blueprint-attribution.ts 恢复，实例载体从
 * WorkflowAgentCall 换成 workflow-next 的 WorkflowStepView（id = stepIndex、名字 =
 * name——与解析器 opts.name 模板同源，legacy 名称匹配同基）。
 *
 * 两级匹配路径：
 * - tier 0（运行时事实，新 run 主路径）：实例 `dispatchChain` 逐帧（内 → 外）按
 *   `(line, column)` 与静态节点调用点坐标精确相等判定。零容差的依据：帧列恒等于
 *   callee 起始列（worker 探针 + acorn 对拍实证，见 subagent-core dag/dispatch-frames.ts）。
 *   链中任何一帧命中即挂接（取最内层命中帧——helper 实现点帧不登记节点，沿链向外
 *   找到派发调用点帧）。未命中 → 运行时派生节点（kind 'runtime'，id `rt-L<行>-C<列>`
 *   帧坐标，phase = 实例运行时 phase）：实例如实呈现，永不丢弃实例。
 * - legacy 路径（老 run 回退：无 dispatchChain 字段时，随记录保留期消亡）：
 *   ① tier 1「且」判据——先 phase（实例 phase 等于调用点静态 phase），再模板正则
 *   命中（节点 matchPattern 对实例 name）；② tier 2 名称族回落——tier 1 零候选时
 *   跨 phase 按模板正则匹配；多命中按「字面段总长降序」取更具体者，并列歧义进
 *   未匹配派生桶不静默择一。
 *
 * 纯函数零 IO；正则编译失败（传输损坏等）该节点按零命中处理，不拖垮整表。
 */
import {
  WORKFLOW_DAG_DEFAULT_PHASE,
  WORKFLOW_DAG_VAR_MARKER,
  type WorkflowDagNode,
  type WorkflowStaticDag,
  type WorkflowStepView,
} from '@taiji/shared/workflow-next'

/**
 * 模板字面段总长（具体性度量）：templateName 剥 `${…}` 变量段后的字符总长。字面段越长
 * 模板越具体（legacy 多命中裁决依据）。变量段标记 = 解析器合成形态（精确串切分）；
 * 整段 `*`（无字面段的全通配模板）字面总长为 0。
 */
export function templateLiteralLength(templateName: string): number {
  if (templateName === '*') return 0
  let length = 0
  for (const literal of templateName.split(WORKFLOW_DAG_VAR_MARKER)) length += literal.length
  return length
}

/** 步骤标识单源：`${stepIndex}:${attempt}`（resume 重派 attempt 变化即 key 变化）。 */
export function stepNodeKey(step: Pick<WorkflowStepView, 'stepIndex' | 'attempt'>): string {
  return `${step.stepIndex}:${step.attempt}`
}

/** 未挂接实例条目（仅 legacy 路径产生：零命中 / 歧义——不静默丢弃）。 */
export interface WorkflowUnmatchedInstance { // oe-exempt:20261230:framework:workflow-dag 匹配产物数据形状（渲染层派生契约，非抽象接口）
  step: WorkflowStepView
  /** 正则与 phase 判据合计命中调用点数（0 = 零命中）。 */
  hitCount: number
  /** true = 命中 ≥ 2 且字面段总长并列（歧义，不静默择一）。 */
  ambiguous: boolean
}

export interface WorkflowInstanceMatchResult { // oe-exempt:20261230:framework:workflow-dag 匹配产物数据形状（渲染层派生契约，非抽象接口）
  /** nodeId → 挂接实例列表（stepIndex 升序；含静态命中与派生节点挂接）。 */
  byNode: Map<string, WorkflowStepView[]>
  /** tier 0 未命中的运行时派生节点 + legacy 未匹配派生桶（首现序）。 */
  derivedNodes: WorkflowDagNode[]
  /** 未挂接实例（事件流序；仅 legacy 路径产生——tier 0 未命中一律落派生节点）。 */
  unmatched: WorkflowUnmatchedInstance[]
}

/** 运行时派生节点 id 前缀（帧坐标键 `rt-L<line>-C<col>`；与解析器 `agent/effect-L-C` 键空间不相交）。 */
const RUNTIME_NODE_ID_PREFIX = 'rt'
/** legacy 未匹配实例的派生桶前缀（按 phase 聚桶，一桶一节点多实例）。 */
const LEGACY_BUCKET_PREFIX = 'rt-legacy'

/** 帧坐标键（`(line, column)` → 节点索引键；二元组唯一索引静态节点）。 */
function frameKey(line: number, column: number): string {
  return `${line}:${column}`
}

/** 步骤是否携带 dispatchChain 事实链（存在且非空 = tier 0 事实路径）。 */
function hasDispatchChain(step: WorkflowStepView): boolean {
  return Array.isArray(step.dispatchChain) && step.dispatchChain.length > 0
}

/**
 * tier 0：dispatchChain 逐帧（内 → 外）精确命中静态节点。命中 = 帧 (line, column) 与
 * 节点 (line, col) 完全相等（列零偏移实证——无需跨度容差与最小跨度裁决）。
 */
function findNodeByChain(
  nodes: readonly WorkflowDagNode[],
  chain: ReadonlyArray<{ line: number; column: number }>,
): WorkflowDagNode | undefined {
  const byFrame = new Map<string, WorkflowDagNode>()
  for (const node of nodes) {
    if (node.col === undefined) continue
    byFrame.set(frameKey(node.line, node.col), node)
  }
  for (const frame of chain) {
    const hit = byFrame.get(frameKey(frame.line, frame.column))
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * 运行时派生节点（tier 0 未命中）：kind 'runtime'，id = 帧坐标键，phase = 首实例运行时
 * phase（实例缺失 phase → legacy 缺省桶），templateName `*`（无静态模板——显示名走
 * label = 首实例 name），matchPattern 空串（可编译，派生节点永不参与匹配）。
 * 同帧坐标的多个实例共享同一派生节点（并行扇出的动态派发点形态）。
 */
function deriveRuntimeNode(
  step: WorkflowStepView,
  frame: { line: number; column: number },
): WorkflowDagNode {
  return {
    id: `${RUNTIME_NODE_ID_PREFIX}-L${frame.line}-C${frame.column}`,
    kind: 'runtime',
    templateName: '*',
    matchPattern: '',
    phase: step.phase ?? WORKFLOW_DAG_DEFAULT_PHASE,
    line: frame.line,
    col: frame.column,
    label: step.name,
  }
}

/** legacy 未匹配实例的 phase 派生桶节点（同 phase 多实例共享一桶，不丢实例）。 */
function deriveLegacyBucketNode(phase: string, first: WorkflowStepView): WorkflowDagNode {
  return {
    id: `${LEGACY_BUCKET_PREFIX}-${phase}`,
    kind: 'runtime',
    templateName: '*',
    matchPattern: '',
    phase,
    line: 0,
    label: first.name,
  }
}

/**
 * 主匹配入口：实例归属判定（tier 0 运行时事实精确挂接 + 未命中派生 rt 节点；legacy
 * 两级名称匹配只服务无 dispatchChain 的老 run）。dag.nodes 为空（零调用点 run）时：
 * 带 dispatchChain 的实例全部落派生节点，legacy 实例进未匹配派生桶。
 */
export function matchInstancesToNodes(
  dag: Pick<WorkflowStaticDag, 'nodes'>,
  steps: readonly WorkflowStepView[],
): WorkflowInstanceMatchResult {
  const byNode = new Map<string, WorkflowStepView[]>()
  const derivedNodes: WorkflowDagNode[] = []
  const unmatched: WorkflowUnmatchedInstance[] = []
  const runtimeByFrame = new Map<string, WorkflowDagNode>()
  const legacyBucketByPhase = new Map<string, WorkflowDagNode>()

  // legacy 节点正则预编译（匹配失败按零命中处理，不中断整表）。matchPattern 空串 = 无静态
  // 名字模板（helper 内层 name 不可静态确定等）——显式跳过名称匹配；若直接 new RegExp('')
  // 会编译成 /(?:)/ 匹配一切 step.name，制造全量假命中与歧义桶。
  const compiled = dag.nodes.map((node) => {
    let regex: RegExp | null = null
    if (node.matchPattern !== '') {
      try {
        regex = new RegExp(node.matchPattern)
      } catch {
        regex = null
      }
    }
    return { node, regex }
  })

  /**
   * legacy 候选集内裁决：多命中按字面段总长降序取更具体者；仍并列歧义返回
   * undefined（调用方进未匹配分组并标注命中数，不静默择一）。tier 1 / tier 2 共用。
   */
  const pickMostSpecific = (
    candidates: Array<{ node: WorkflowDagNode }>,
  ): { node: WorkflowDagNode } | undefined => {
    let best: { node: WorkflowDagNode; literalLength: number } | undefined
    let bestCount = 0
    for (const cand of candidates) {
      const literalLength = templateLiteralLength(cand.node.templateName)
      if (best === undefined || literalLength > best.literalLength) {
        best = { node: cand.node, literalLength }
        bestCount = 1
      } else if (literalLength === best.literalLength) {
        bestCount += 1
      }
    }
    return best !== undefined && bestCount === 1 ? { node: best.node } : undefined
  }

  const attach = (nodeId: string, step: WorkflowStepView): void => {
    const list = byNode.get(nodeId) ?? []
    list.push(step)
    byNode.set(nodeId, list)
  }

  const pushLegacyBucket = (step: WorkflowStepView, hitCount: number, ambiguous: boolean): void => {
    unmatched.push({ step, hitCount, ambiguous })
    const phase = step.phase ?? WORKFLOW_DAG_DEFAULT_PHASE
    let node = legacyBucketByPhase.get(phase)
    if (node === undefined) {
      node = deriveLegacyBucketNode(phase, step)
      legacyBucketByPhase.set(phase, node)
      derivedNodes.push(node)
    }
    attach(node.id, step)
  }

  for (const step of steps) {
    // ── tier 0：运行时事实（dispatchChain 存在即走事实路径，名称/phase 猜测不参与）──
    if (hasDispatchChain(step)) {
      const chain = step.dispatchChain as ReadonlyArray<{ line: number; column: number }>
      const hit = findNodeByChain(dag.nodes, chain)
      if (hit !== undefined) {
        attach(hit.id, step)
        continue
      }
      // 未命中 → 运行时派生节点（帧坐标 = 链首帧——最内层脚本帧即派发调用点）
      const frame = chain[0]
      const key = frameKey(frame.line, frame.column)
      let node = runtimeByFrame.get(key)
      if (node === undefined) {
        node = deriveRuntimeNode(step, frame)
        runtimeByFrame.set(key, node)
        derivedNodes.push(node)
      }
      attach(node.id, step)
      continue
    }

    // ── legacy：无 dispatchChain 的老 run（tier 1 phase 等值 + tier 2 名称族回落）──
    const regexMatches = ({ regex }: { regex: RegExp | null }): boolean =>
      regex !== null && regex.test(step.name)
    const tier1 = step.phase !== undefined
      ? compiled.filter((entry) => entry.node.phase === step.phase && regexMatches(entry))
      : []
    const pool = tier1.length > 0 ? tier1 : compiled.filter(regexMatches)

    if (pool.length === 0) {
      pushLegacyBucket(step, 0, false)
      continue
    }

    const best = pickMostSpecific(pool)
    if (best === undefined) {
      pushLegacyBucket(step, pool.length, true)
      continue
    }

    attach(best.node.id, step)
  }

  // 同节点实例按 stepIndex 升序（trace 步序）
  for (const list of byNode.values()) {
    list.sort((a, b) => a.stepIndex - b.stepIndex)
  }
  return { byNode, derivedNodes, unmatched }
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
 * 展示 DAG 派生主入口：静态 DAG + 匹配产物 → 展示用 DAG + 展示键实例表。
 *
 * @param dag 静态蓝图（WorkflowRunView.dag；分区清单 = 解析器静态声明序）
 * @param matchResult 匹配产物（matchInstancesToNodes 结果；缺省 = 无实例数据——全部
 *   节点按静态声明落位，零实例复制节点如实呈现可能面）
 */
export function deriveDisplayDag(
  dag: WorkflowStaticDag,
  matchResult?: Pick<WorkflowInstanceMatchResult, 'byNode' | 'derivedNodes'>,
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
