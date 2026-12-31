/**
 * Workflow 静态 DAG 方言分析 · 共享词汇契约层（AST 形态 + 分析上下文 + 底层判定工具）。
 *
 * 自 24aa44a52~1 的 shared/script-analysis-ast.ts 恢复并适配 workflow2 方言：
 * - 编排注入名 = agent / effect / phase（workflow2 无 parallel/pipeline/.ask，
 *   并发用 Promise.all 表达——旧 R-C/R-D 判据随之退役）；
 * - 派发点 kind 增 'effect-direct'（effect(...) 直呼是图节点，取第一实参字面量为名）；
 * - 两字符串构造点 / chained-ask 机制整体移除（workflow2 agent 只收单 opts 对象）。
 *
 * 依赖方向：script-analysis.ts（收集主遍历）与 dialect-rules.ts（规则判据）各自单向
 * 依赖本文件，包内值依赖图无环。
 */

/** 编排注入名（worker 沙箱注入、且派发对 DAG 可见性相关的最小集合；log/signal/fs 等不产步）。 */
export const ORCHESTRATION_NAMES: readonly string[] = ["agent", "effect", "phase"] as const;

/** 方言规则 id（finding.ruleId 的闭集；parser 按它判 unsupported 归因）。 */
export type DialectRuleId = "R-A" | "R-B" | "R-F" | "R-G";

/** 方言 finding（parser 的 unsupported 摘要与 lint 消费）。 */
export interface DialectFinding { // oe-exempt:20261230:framework:workflow-dag 静态蓝图方言分析契约（数据形状非抽象接口，lint 与 parser 双消费）
  ruleId: DialectRuleId;
  severity: "error" | "warning";
  line: number;
  message: string;
  suggestion: string;
}

/** 派发点（用户代码发起一次 agent/effect 执行的语法位置）。 */
export interface DispatchSite { // oe-exempt:20261230:framework:workflow-dag 静态蓝图方言分析契约（数据形状非抽象接口）
  /** direct = 裸 agent(...)；effect-direct = 裸 effect(...)；dispatch-helper-call = 派发 helper 的调用点。 */
  kind: "direct" | "effect-direct" | "dispatch-helper-call";
  /** 调用点 CallExpression 节点（acorn AST 引用，parser 提取模板/实参用）。 */
  callNode: AcornNode;
  /** callee 起点行（1-based，与运行时 dispatchChain 帧坐标同文本同基）。 */
  line: number;
  /** callee 起点列（1-based，与 V8 CallSite.getColumnNumber() 同基——帧列 = 本列，真机探针实证零偏移）。 */
  column: number;
}

// ── 最小 AST 形态（宽松局部接口——不引入 @types/estree）──

export interface AcornNode { // oe-exempt:20261230:framework:workflow-dag 静态蓝图方言分析契约（数据形状非抽象接口）
  type: string;
  start: number;
  end: number;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } };
  [key: string]: unknown;
}

const isNode = (v: unknown): v is AcornNode =>
  typeof v === "object" && v !== null && typeof (v as AcornNode).type === "string";

/** 按源码序收集直接子节点（遍历序 = 词法序）。 */
export function childNodes(node: AcornNode): AcornNode[] {
  const out: AcornNode[] = [];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push(item);
    } else if (isNode(value)) {
      out.push(value);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 字面串提取：StringLiteral，或无表达式的 TemplateLiteral（cooked 值）。 */
export function literalStringOf(node: AcornNode | undefined): string | undefined {
  if (node == null) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && (node.expressions as unknown[]).length === 0) {
    const quasi = (node.quasis as AcornNode[])[0];
    const cooked = quasi?.value as { cooked?: unknown } | undefined;
    return typeof cooked?.cooked === "string" ? cooked.cooked : undefined;
  }
  return undefined;
}

export const isAnyFunction = (node: AcornNode): boolean =>
  node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";

const calleeName = (node: AcornNode): string | undefined => {
  if (node.type !== "CallExpression") return undefined;
  const callee = node.callee as AcornNode;
  return callee.type === "Identifier" && typeof callee.name === "string" ? callee.name : undefined;
};

export const isCallOf = (node: AcornNode, name: string): boolean => calleeName(node) === name;

// ── 分析上下文 ──

export interface AnalysisCtx { // oe-exempt:20261230:framework:workflow-dag 静态蓝图方言分析契约（数据形状非抽象接口）
  program: AcornNode;
  /** 原始源文本（模板名构造点的源文本切片用）。 */
  source: string;
  findings: DialectFinding[];
  dispatchSites: DispatchSite[];
  phaseLiterals: string[];
  /** 派发 helper：名字 → 函数节点。 */
  dispatchHelpers: Map<string, AcornNode>;
  /** R-F 已报名单（同名多命中去重）。 */
  shadowReported: Set<string>;
  /** Identifier → 父节点（R-A 的位置判定需要；入口构建一次）。 */
  parents: Map<AcornNode, AcornNode>;
  /** 登记为派发 helper 的函数节点集合（const 箭头形态无名字，栈压入按节点身份判定）。 */
  helperFnNodes: Set<AcornNode>;
}

export function finding(ctx: AnalysisCtx, ruleId: DialectRuleId, severity: "error" | "warning", node: AcornNode, message: string, suggestion: string): void {
  ctx.findings.push({
    ruleId,
    severity,
    line: node.loc?.start.line ?? 0,
    message,
    suggestion,
  });
}
