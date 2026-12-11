/**
 * Workflow 方言分析的共享词汇契约层（AST 形态 + 分析上下文 + 底层判定工具）。
 *
 * 从 script-analysis.ts 迁出的完整语义族：契约类型（AcornNode / DialectRuleId /
 * DialectFinding / DispatchSite / ConstructionSite / AnalysisCtx）、finding 构造与
 * 底层 AST 判定工具（childNodes / literalStringOf / isCallOf / isTwoStringAgentCall /
 * isAskCall / isAnyFunction / ORCHESTRATION_NAMES）。本文件是 script-analysis.ts（收集
 * 主遍历与入口）与 script-analysis-rule-checks.ts（规则判据实现）的共同依赖单点——
 * 两文件各自单向依赖本层，包内值依赖图无环（C-data-27）。全部符号逐字自 script-analysis.ts
 * 搬迁，零语义变化；外部消费方经 script-analysis.ts 的 re-export 使用，不直接 import 本文件。
 */

/** 编排注入名（worker PRE 注入的全局；见 worker-script-builder 的 agent/parallel/pipeline/phase）。 */
export const ORCHESTRATION_NAMES: readonly string[] = ["agent", "parallel", "pipeline", "phase"] as const;

/** 两字符串 agent 构造调用的实参数（原生链式签名 `agent("name", "persona")` 的 arity）。 */
const TWO_STRING_AGENT_ARITY = 2;

/** 方言规则 id（finding.ruleId 的闭集；parser 按它判 unsupported 归因）。 */
export type DialectRuleId = "R-A" | "R-B" | "R-C" | "R-D" | "R-F" | "R-G";

/** 方言 finding（lint 的 LintFinding 之上多 ruleId——机器归因与测试断言的键）。 */
export interface DialectFinding { // oe-exempt:20261210:framework:workflow-dialect 分析器产物数据形状——lint 与 parser 消费的 finding 契约（非抽象接口），同 DialectRule 先例
  ruleId: DialectRuleId;
  severity: "error" | "warning";
  line: number;
  message: string;
  suggestion: string;
}

/** 派发点（用户代码发起一次 agent 执行的语法位置；三类见 kind 注释）。 */
export interface DispatchSite { // oe-exempt:20261210:framework:workflow-dialect 分析器产物数据形状——lint 与 parser 两个消费者共享的契约类型（非抽象接口），同 DialectRule 先例
  /** direct = 裸 agent(...) 直呼；dispatch-helper-call = 派发 helper 的调用点；chained-ask = `.ask(` 派发点。 */
  kind: "direct" | "dispatch-helper-call" | "chained-ask";
  /** 调用点 CallExpression 节点（acorn AST 引用，parser 提取模板/实参用）。 */
  callNode: AcornNode;
  /** callee 起点行（1-based，与运行时帧坐标同文本同基）。 */
  line: number;
  /** callee 起点列（1-based，与 V8 CallSite.getColumnNumber() 同基——两宿主列号语义经阶段 0 V0-3 真机确认零偏移）。 */
  column: number;
}

/**
 * 两字符串构造点（`agent("name", "persona")` 原生链式签名的身份对象创建位置）。
 * 构造点不是派发点（派发发生在 `.ask(`）；登记它只为两件事：
 * ① chained-ask 派发点的模板名解析（经绑定名或直接链回溯到构造点第一实参）；
 * ② R-D 判定（`.ask(` 的 object 必须能按名字解析到构造点）。
 */
export interface ConstructionSite { // oe-exempt:20261210:framework:workflow-dialect 分析器产物数据形状——chained-ask 模板解析与 R-D 判定的回溯表条目（非抽象接口），同 DialectRule 先例
  /** 绑定名（`const h = agent(...)` 时有；直接链形态无绑定名）。 */
  bindingName?: string;
  /** 构造点第一实参：纯字面量时 = 字符串值；模板字面量（含插值）时 = 源文本切片（含反引号与 ${...}，parser 显示层的原始形态）。 */
  nameLiteral: string;
  line: number;
  column: number;
}

// ── 最小 AST 形态（宽松局部接口，同 workflow-dag-parser 的模式——不引入 @types/estree）──

export interface AcornNode { // oe-exempt:20261210:framework:workflow-dialect 分析器内部数据形状（非抽象接口），同 DialectRule 先例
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

/**
 * 字符串形态实参：StringLiteral，或任意 TemplateLiteral（含插值）。
 * 原生链式签名 agent(name, persona) 的名字普遍带插值（实例名带回合/序号，如
 * `dmg-reviewer-${dim}-r${round}`）——插值只影响名字的显示值，不影响「这是字符串实参」
 * 的形态事实；构造点判定（isTwoStringAgentCall）按形态，不要求静态求值（那是 R-B
 * 对 phase 分区名的更高要求——分区清单必须 sound）。显示值取源文本（见 constructions 登记）。
 */
function isStringArg(node: AcornNode | undefined): boolean {
  if (node == null) return false;
  return (node.type === "Literal" && typeof node.value === "string") || node.type === "TemplateLiteral";
}

const calleeName = (node: AcornNode): string | undefined => {
  if (node.type !== "CallExpression") return undefined;
  const callee = node.callee as AcornNode;
  return callee.type === "Identifier" && typeof callee.name === "string" ? callee.name : undefined;
};

export const isCallOf = (node: AcornNode, name: string): boolean => calleeName(node) === name;

/** 两字符串 agent 调用（原生链式签名的构造点形态；字符串形态含模板字面量，见 isStringArg）。 */
export function isTwoStringAgentCall(node: AcornNode): boolean {
  if (!isCallOf(node, "agent")) return false;
  const args = node.arguments as AcornNode[];
  return args.length === TWO_STRING_AGENT_ARITY && isStringArg(args[0]) && isStringArg(args[1]);
}

/** `.ask(` 成员调用（含 optional chaining；computed 形态 `x["ask"](` 不认——方言不收）。 */
export function isAskCall(node: AcornNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee as AcornNode;
  if (callee.type !== "MemberExpression" || (callee.computed as boolean) === true) return false;
  const prop = callee.property as AcornNode;
  return prop.type === "Identifier" && prop.name === "ask";
}

export const isAnyFunction = (node: AcornNode): boolean =>
  node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";

// ── 分析上下文 ──

export interface AnalysisCtx { // oe-exempt:20261210:framework:workflow-dialect 分析器内部数据形状（非抽象接口），同 DialectRule 先例
  program: AcornNode;
  /** 原始源文本（模板名构造点的 nameLiteral 源文本切片用）。 */
  source: string;
  findings: DialectFinding[];
  dispatchSites: DispatchSite[];
  constructions: ConstructionSite[];
  phaseLiterals: string[];
  /** 名字 → 构造点（R-D 的绑定回溯表；同名重复绑定后者胜——R-F 视角下名字应唯一，防御性取后者）。 */
  constructionByName: Map<string, ConstructionSite>;
  /** 派发 helper：名字 → 函数节点。 */
  dispatchHelpers: Map<string, AcornNode>;
  /** R-A/R-F 例外：`module.exports.execute`（或 exports.execute）函数的 ObjectPattern 形参中的注入名 Identifier 节点。 */
  executeParamIdents: Set<AcornNode>;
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
