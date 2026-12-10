/**
 * blueprint-match.ts —— 蓝图-实例匹配规则纯函数（DAG 可视化阶段 3 渲染事实化，
 * 设计 §2.4：匹配来源只认运行时事实，删除词法猜路径）。
 *
 * 蓝图节点 = 调用点（解析器产物，id 内嵌 `agent-L<line>-C<col>` 调用点坐标）；运行时
 * 实例 = WorkflowAgentCall（agent-started 事件的派生视图）。两级路径：
 *
 * - tier 0（运行时事实，新 record 主路径）：实例 `dispatchChain` 逐帧（内 → 外）按
 *   `(line, column)` 与静态节点调用点坐标**精确相等**判定。零容差的依据：阶段 0 V0-3
 *   真机确认两宿主（Node / Bun）列号语义零偏移——`callSite.column ≡ acorn callee
 *   起始列 + 1`、节点 `col` 同基（证据存档 .tmp/plans/taiji-workflow-dag-packages-re/
 *   v0-evidence-rerun/）——帧列恒等于 callee 起始列，「跨度
 *   包含取最小」退化为起点精确相等；且 (line, col) 二元组唯一索引节点，多候结构性
 *   不可能。链中任何一帧命中即挂接（取最内层命中帧——helper 实现点帧不登记节点，
 *   沿链向外找到派发调用点帧）。未命中 → **运行时派生节点**（kind 'runtime'，id
 *   `rt-L<line>-C<col>` 帧坐标，phase = 实例运行时 phase 事实，templateName `*`，
 *   label = 首实例 agent 名）：实例如实呈现，不再为词法猜路径服务。tier 0 路径
 *   永不产生未匹配（V3-2 验收：11 产物 + 真 record 未匹配实例数 = 0）。
 * - legacy 路径（旧 record 回退：无 `dispatchChain` 字段时，随记录保留期消亡）：
 *   ① tier 1「且」判据——先 phase（实例 phase 等于调用点静态 phase），再模板正则
 *   命中（节点 matchPattern）；② tier 2 名称族回落——tier 1 零候选时跨 phase 按模板
 *   正则匹配；多命中按「字面段总长降序」取更具体者，并列歧义进未匹配分组不静默择一；
 *   零命中实例进未匹配分组（不静默丢弃）。
 *
 * 纯函数零 IO；正则编译失败（传输损坏等防御机制）该节点按零命中处理，不拖垮整表。
 */
import { WORKFLOW_DAG_DEFAULT_PHASE, type WorkflowAgentCall, type WorkflowDag, type WorkflowDagNode } from '@taiji/shared'

/**
 * 模板字面段总长（具体性度量）：templateName 剥 `${…}` 变量段后的字符总长。字面段越长
 * 模板越具体（legacy 多命中裁决依据）。变量段标记 = u1 解析器产物形态 `${…}`（合成标记，
 * 非源码原文——按精确串切分，不用状态机扫 `$`/`{`：字面段自身含 `${...}` 原文时不误吞）；
 * 整段 `*`（无字面段的全通配模板）字面总长为 0。
 */
export function templateLiteralLength(templateName: string): number {
  if (templateName === '*') return 0
  let length = 0
  for (const literal of templateName.split('${…}')) length += literal.length
  return length
}

/** 未挂接实例条目（仅 legacy 路径产生：零命中 / 歧义；D2⑥ 不静默丢弃——phase 分区下「未匹配实例」分组的数据源）。 */
export interface WorkflowUnmatchedInstance { // oe-exempt:20261002:framework:workflow-viz 分段视图模型/派生契约类型——类型契约先行、单实现常态
  call: WorkflowAgentCall
  /** 正则与 phase 判据合计命中调用点数（0 = 零命中）。 */
  hitCount: number
  /** true = 命中 ≥ 2 且字面段总长并列（歧义，D2③ 不静默择一）。 */
  ambiguous: boolean
}

export interface WorkflowInstanceMatchResult { // oe-exempt:20261002:framework:workflow-viz 分段视图模型/派生契约类型——类型契约先行、单实现常态
  /** nodeId → 挂接实例列表（taskIndex 升序；含静态命中与派生节点挂接，legacy 零命中/歧义进 unmatched）。 */
  byNode: Map<string, WorkflowAgentCall[]>
  /** tier 0 未命中的运行时派生节点（帧坐标键控；首现序 = 事件流序）。展示层经 deriveDisplayDag 并入 DAG。 */
  derivedNodes: WorkflowDagNode[]
  /** 未挂接实例（事件流序；仅 legacy 路径产生——tier 0 未命中一律落派生节点）。 */
  unmatched: WorkflowUnmatchedInstance[]
}

/** 运行时派生节点 id 前缀（帧坐标键 `rt-L<line>-C<col>`；与解析器 `agent-L-C` 键空间不相交）。 */
const RUNTIME_NODE_ID_PREFIX = 'rt'

/** 帧坐标键（`(line, column)` → 节点索引键；二元组唯一索引静态节点——解析器节点 id 即该键的 L/C 拼接）。 */
function frameKey(line: number, column: number): string {
  return `${line}:${column}`
}

/**
 * tier 0：dispatchChain 逐帧（内 → 外）精确命中静态节点。命中 = 帧 (line, column) 与
 * 节点 (line, col) 完全相等（V0-3 列零偏移，见文件头——无需跨度容差与最小跨度裁决）。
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
 * label = 首实例 agent 名），matchPattern 空串（可编译，派生节点永不参与匹配）。
 * 同帧坐标的多个实例共享同一派生节点（并行扇出的动态派发点形态）。
 */
function deriveRuntimeNode(
  call: WorkflowAgentCall,
  frame: { line: number; column: number },
): WorkflowDagNode {
  return {
    id: `${RUNTIME_NODE_ID_PREFIX}-L${frame.line}-C${frame.column}`,
    kind: 'runtime',
    templateName: '*',
    matchPattern: '',
    phase: call.phase ?? WORKFLOW_DAG_DEFAULT_PHASE,
    line: frame.line,
    col: frame.column,
    label: call.agent,
  }
}

/**
 * 主匹配入口：实例归属判定（tier 0 运行时事实精确挂接 + 未命中派生 rt 节点；legacy
 * 两级名称匹配只服务无 dispatchChain 的旧 record）。dag.nodes 为空（零调用点 run）时：
 * 带 dispatchChain 的实例全部落派生节点，legacy 实例进 unmatched。
 */
export function matchInstancesToNodes(
  dag: Pick<WorkflowDag, 'nodes'>,
  calls: readonly WorkflowAgentCall[],
): WorkflowInstanceMatchResult {
  const byNode = new Map<string, WorkflowAgentCall[]>()
  const derivedNodes: WorkflowDagNode[] = []
  const unmatched: WorkflowUnmatchedInstance[] = []
  const runtimeByFrame = new Map<string, WorkflowDagNode>()

  // legacy 节点正则预编译（匹配失败按零命中处理，不中断整表）
  const compiled = dag.nodes.map((node) => {
    let regex: RegExp | null = null
    try {
      regex = new RegExp(node.matchPattern)
    } catch {
      regex = null
    }
    return { node, regex }
  })

  /**
   * legacy 候选集内裁决（判据③）：多命中按字面段总长降序取更具体者；仍并列歧义返回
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

  const attach = (nodeId: string, call: WorkflowAgentCall): void => {
    const list = byNode.get(nodeId) ?? []
    list.push(call)
    byNode.set(nodeId, list)
  }

  for (const call of calls) {
    // ── tier 0：运行时事实（dispatchChain 存在即走事实路径，名称/phase 猜测不参与）──
    const chain = call.dispatchChain
    if (chain !== undefined && chain.length > 0) {
      const hit = findNodeByChain(dag.nodes, chain)
      if (hit !== undefined) {
        attach(hit.id, call)
        continue
      }
      // 未命中 → 运行时派生节点（帧坐标 = callSite，缺席回退链首帧——两字段同生同灭）
      const frame = call.callSite ?? chain[0]
      if (frame === undefined) {
        unmatched.push({ call, hitCount: 0, ambiguous: false })
        continue
      }
      const key = frameKey(frame.line, frame.column)
      let node = runtimeByFrame.get(key)
      if (node === undefined) {
        node = deriveRuntimeNode(call, frame)
        runtimeByFrame.set(key, node)
        derivedNodes.push(node)
      }
      attach(node.id, call)
      continue
    }

    // ── legacy：无 dispatchChain 的旧 record（tier 1 phase 等值 + tier 2 名称族回落）──
    if (call.phase === undefined) {
      unmatched.push({ call, hitCount: 0, ambiguous: false })
      continue
    }
    const regexMatches = ({ regex }: { regex: RegExp | null }): boolean =>
      regex !== null && call.agent !== undefined && regex.test(call.agent)
    const tier1 = compiled.filter((entry) => entry.node.phase === call.phase && regexMatches(entry))
    const pool = tier1.length > 0 ? tier1 : compiled.filter(regexMatches)

    if (pool.length === 0) {
      unmatched.push({ call, hitCount: 0, ambiguous: false })
      continue
    }

    const best = pickMostSpecific(pool)
    if (best === undefined) {
      unmatched.push({ call, hitCount: pool.length, ambiguous: true })
      continue
    }

    attach(best.node.id, call)
  }

  // 判据⑤：同节点实例按 taskIndex 升序（call.id = trace step 序号）
  for (const list of byNode.values()) {
    list.sort((a, b) => a.id - b.id)
  }
  return { byNode, derivedNodes, unmatched }
}
