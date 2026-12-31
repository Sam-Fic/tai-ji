/**
 * workflow-next 实例归属投影（蓝图的「动」半边：运行时实例挂接静态调用点——
 * runtime view-ready 派生，随 `WorkflowRunView.instanceAttribution` 下发；renderer
 * 只消费不重算第二套匹配。数据源治理登记 = docs/architecture/data-source-registry.md #9）。
 *
 * 自 renderer dag/instance-model.ts 迁入（S-1-3：派生归 runtime/core 一处），匹配
 * 语义逐条保持：
 *
 * 两级匹配路径：
 * - tier 0（运行时事实，新 run 主路径）：实例 `dispatchChain` 逐帧（内 → 外）按
 *   `(line, column)` 与静态节点调用点坐标精确相等判定。零容差的依据：帧列恒等于
 *   callee 起始列（worker 探针 + acorn 对拍实证，见 dag/dispatch-frames.ts）。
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
  workflowStepKeyOf,
  type WorkflowDagNode,
  type WorkflowInstanceAttribution,
  type WorkflowStaticDag,
  type WorkflowStepView,
} from "@zhushanwen/extension-protocol/workflow-contract";

/**
 * 模板字面段总长（具体性度量）：templateName 剥 `${…}` 变量段后的字符总长。字面段越长
 * 模板越具体（legacy 多命中裁决依据）。变量段标记 = 解析器合成形态（精确串切分）；
 * 整段 `*`（无字面段的全通配模板）字面总长为 0。
 */
function templateLiteralLength(templateName: string): number {
  if (templateName === "*") return 0;
  let length = 0;
  for (const literal of templateName.split(WORKFLOW_DAG_VAR_MARKER)) length += literal.length;
  return length;
}

/** 未匹配实例条目（仅 legacy 路径产生：零命中 / 歧义——不静默丢弃；wire 形态 = 步骤键 + 诊断计数）。 */
interface UnmatchedEntry { // oe-exempt:20261230:framework:workflow-dag 实例归属投影内部记录（wire 前中间形状，非抽象接口）
  step: WorkflowStepView;
  /** 正则与 phase 判据合计命中调用点数（0 = 零命中）。 */
  hitCount: number;
  /** true = 命中 ≥ 2 且字面段总长并列（歧义，不静默择一）。 */
  ambiguous: boolean;
}

/** 运行时派生节点 id 前缀（帧坐标键 `rt-L<line>-C<col>`；与解析器 `agent/effect-L-C` 键空间不相交）。 */
const RUNTIME_NODE_ID_PREFIX = "rt";
/** legacy 未匹配实例的派生桶前缀（按 phase 聚桶，一桶一节点多实例）。 */
const LEGACY_BUCKET_PREFIX = "rt-legacy";

/** 帧坐标键（`(line, column)` → 节点索引键；二元组唯一索引静态节点）。 */
function frameKey(line: number, column: number): string {
  return `${line}:${column}`;
}

/** 步骤是否携带 dispatchChain 事实链（存在且非空 = tier 0 事实路径）。 */
function hasDispatchChain(step: WorkflowStepView): boolean {
  return Array.isArray(step.dispatchChain) && step.dispatchChain.length > 0;
}

/**
 * tier 0：dispatchChain 逐帧（内 → 外）精确命中静态节点。命中 = 帧 (line, column) 与
 * 节点 (line, col) 完全相等（列零偏移实证——无需跨度容差与最小跨度裁决）。
 */
function findNodeByChain(
  nodes: readonly WorkflowDagNode[],
  chain: ReadonlyArray<{ line: number; column: number }>,
): WorkflowDagNode | undefined {
  const byFrame = new Map<string, WorkflowDagNode>();
  for (const node of nodes) {
    if (node.col === undefined) continue;
    byFrame.set(frameKey(node.line, node.col), node);
  }
  for (const frame of chain) {
    const hit = byFrame.get(frameKey(frame.line, frame.column));
    if (hit !== undefined) return hit;
  }
  return undefined;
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
    kind: "runtime",
    templateName: "*",
    matchPattern: "",
    phase: step.phase ?? WORKFLOW_DAG_DEFAULT_PHASE,
    line: frame.line,
    col: frame.column,
    label: step.name,
  };
}

/** legacy 未匹配实例的 phase 派生桶节点（同 phase 多实例共享一桶，不丢实例）。 */
function deriveLegacyBucketNode(phase: string, first: WorkflowStepView): WorkflowDagNode {
  return {
    id: `${LEGACY_BUCKET_PREFIX}-${phase}`,
    kind: "runtime",
    templateName: "*",
    matchPattern: "",
    phase,
    line: 0,
    label: first.name,
  };
}

/**
 * 主匹配入口：实例归属判定（tier 0 运行时事实精确挂接 + 未命中派生 rt 节点；legacy
 * 两级名称匹配只服务无 dispatchChain 的老 run）。dag.nodes 为空（零调用点 run）时：
 * 带 dispatchChain 的实例全部落派生节点，legacy 实例进未匹配派生桶。
 *
 * 产出为 view-ready wire 形态（WorkflowInstanceAttribution）：挂接表以步骤键
 * （workflowStepKeyOf）引用 view.steps，renderer 按键反查步骤视图即可，步骤本体
 * 不在本载荷内重复（不下发膨胀）。
 */
export function attributeInstances(
  dag: Pick<WorkflowStaticDag, "nodes">,
  steps: readonly WorkflowStepView[],
): WorkflowInstanceAttribution {
  const byNode = new Map<string, WorkflowStepView[]>();
  const derivedNodes: WorkflowDagNode[] = [];
  const unmatched: UnmatchedEntry[] = [];
  const runtimeByFrame = new Map<string, WorkflowDagNode>();
  const legacyBucketByPhase = new Map<string, WorkflowDagNode>();

  // legacy 节点正则预编译（匹配失败按零命中处理，不中断整表）。matchPattern 空串 = 无静态
  // 名字模板（helper 内层 name 不可静态确定等）——显式跳过名称匹配；若直接 new RegExp('')
  // 会编译成 /(?:)/ 匹配一切 step.name，制造全量假命中与歧义桶。
  const compiled = dag.nodes.map((node) => {
    let regex: RegExp | null = null;
    if (node.matchPattern !== "") {
      try {
        regex = new RegExp(node.matchPattern);
      } catch {
        regex = null;
      }
    }
    return { node, regex };
  });

  /**
   * legacy 候选集内裁决：多命中按字面段总长降序取更具体者；仍并列歧义返回
   * undefined（调用方进未匹配分组并标注命中数，不静默择一）。tier 1 / tier 2 共用。
   */
  const pickMostSpecific = (
    candidates: Array<{ node: WorkflowDagNode }>,
  ): { node: WorkflowDagNode } | undefined => {
    let best: { node: WorkflowDagNode; literalLength: number } | undefined;
    let bestCount = 0;
    for (const cand of candidates) {
      const literalLength = templateLiteralLength(cand.node.templateName);
      if (best === undefined || literalLength > best.literalLength) {
        best = { node: cand.node, literalLength };
        bestCount = 1;
      } else if (literalLength === best.literalLength) {
        bestCount += 1;
      }
    }
    return best !== undefined && bestCount === 1 ? { node: best.node } : undefined;
  };

  const attach = (nodeId: string, step: WorkflowStepView): void => {
    const list = byNode.get(nodeId) ?? [];
    list.push(step);
    byNode.set(nodeId, list);
  };

  const pushLegacyBucket = (step: WorkflowStepView, hitCount: number, ambiguous: boolean): void => {
    unmatched.push({ step, hitCount, ambiguous });
    const phase = step.phase ?? WORKFLOW_DAG_DEFAULT_PHASE;
    let node = legacyBucketByPhase.get(phase);
    if (node === undefined) {
      node = deriveLegacyBucketNode(phase, step);
      legacyBucketByPhase.set(phase, node);
      derivedNodes.push(node);
    }
    attach(node.id, step);
  };

  for (const step of steps) {
    // ── tier 0：运行时事实（dispatchChain 存在即走事实路径，名称/phase 猜测不参与）──
    if (hasDispatchChain(step)) {
      const chain = step.dispatchChain as ReadonlyArray<{ line: number; column: number }>;
      const hit = findNodeByChain(dag.nodes, chain);
      if (hit !== undefined) {
        attach(hit.id, step);
        continue;
      }
      // 未命中 → 运行时派生节点（帧坐标 = 链首帧——最内层脚本帧即派发调用点）
      const frame = chain[0] as { line: number; column: number };
      const key = frameKey(frame.line, frame.column);
      let node = runtimeByFrame.get(key);
      if (node === undefined) {
        node = deriveRuntimeNode(step, frame);
        runtimeByFrame.set(key, node);
        derivedNodes.push(node);
      }
      attach(node.id, step);
      continue;
    }

    // ── legacy：无 dispatchChain 的老 run（tier 1 phase 等值 + tier 2 名称族回落）──
    const regexMatches = ({ regex }: { regex: RegExp | null }): boolean =>
      regex !== null && regex.test(step.name);
    const tier1 = step.phase !== undefined
      ? compiled.filter((entry) => entry.node.phase === step.phase && regexMatches(entry))
      : [];
    const pool = tier1.length > 0 ? tier1 : compiled.filter(regexMatches);

    if (pool.length === 0) {
      pushLegacyBucket(step, 0, false);
      continue;
    }

    const best = pickMostSpecific(pool);
    if (best === undefined) {
      pushLegacyBucket(step, pool.length, true);
      continue;
    }

    attach(best.node.id, step);
  }

  // 同节点实例按 stepIndex 升序（trace 步序）
  for (const list of byNode.values()) {
    list.sort((a, b) => a.stepIndex - b.stepIndex);
  }

  // wire 形态合成：Map → Record（键序 = 首现序），步骤以键引用
  const byNodeWire: Record<string, string[]> = {};
  for (const [nodeId, list] of byNode) byNodeWire[nodeId] = list.map(workflowStepKeyOf);
  return {
    byNode: byNodeWire,
    derivedNodes,
    unmatched: unmatched.map((entry) => ({
      stepKey: workflowStepKeyOf(entry.step),
      hitCount: entry.hitCount,
      ambiguous: entry.ambiguous,
    })),
  };
}
