/**
 * Workflow 脚本方言分析器（设计 .tmp/plans/taiji-workflow-dag-packages-re/design.md §2.1）
 *
 * 对 workflow 脚本源码做**一次** acorn 解析，产出：
 * - 派发点清单（direct / dispatch-helper-call / chained-ask 三类）——workflow-dag-parser
 *   的节点来源（阶段 2 消费）；
 * - 两字符串构造点清单（原生链式签名 `agent("name","persona")` 的身份创建位置）——
 *   chained-ask 模板解析与 R-D 判定的回溯表；
 * - phase 字面量清单与 meta.phases——分区清单来源；
 * - 方言规则 findings（规则表见 `WORKFLOW_DIALECT_RULES`）——lint 与 parser 共同消费。
 *
 * 为什么方言规则落在分析器里而不是 lint 里：lint 与 parser 是同一棵 AST 的两个消费者，
 * 规则判据若各自实现必然漂移（历史教训：lint 正则版与 parser 词法版对同一脚本给出
 * 互相矛盾的结论）。规则单源 = 本文件 `WORKFLOW_DIALECT_RULES` + 机器检查
 * （.githooks/check-workflow-scripts.mjs pre-commit 门禁 + lint/parser 消费）；
 * `skill workflow-script-format` 的 API 节是独立人读材料，不承诺与规则表自动同步。
 *
 * 方言的核心不变量（lint 全绿 ⇒ 的定理，T1 完整性）：
 * 每个运行时派发必经一个已登记的派发点。成立条件：
 * ① agent 只能作裸 callee（R-A）——作值传递即红灯，因此「派发」语法上只能出现在
 *    直呼点、派发 helper 体内、`.ask(` 链三类位置；
 * ② 三类位置的全部调用点都被本分析器登记（helper 判定是名字级且 R-F 禁 shadow，
 *    名字 = 作用域，无漏网）；
 * ③ phase 实参恒字面量（R-B），静态分区清单 sound。
 *
 * 文件分工：本文件持有规则登记表、收集主遍历与入口；契约类型与底层 AST 判定工具
 * （AcornNode / AnalysisCtx / finding / childNodes 等）在 script-analysis-ast.ts
 * 共享词汇契约层（本文件 re-export，外部消费方 import 面不变），各规则的判据实现
 * （check 函数族）在 script-analysis-rule-checks.ts，经入口统一消费。
 *
 * 判定口径：名字级、不模拟执行。R-F（禁 shadow）使名字级分析精确到作用域。
 * 动态形态（opts 预构、函数数组、嵌套 parallel 等）不是「尽力识别」，而是 R-C/R-A
 * 显式拒绝——方言外写法在 lint 红 / parser `unsupported` 显式失败，不静默错图。
 */

import * as acorn from "acorn";
import { parseResourceMeta } from "./meta-parser.ts";
import {
  ORCHESTRATION_NAMES,
  type AcornNode,
  type AnalysisCtx,
  type ConstructionSite,
  type DialectFinding,
  type DialectRuleId,
  type DispatchSite,
  childNodes,
  isAnyFunction,
  isAskCall,
  isCallOf,
  isTwoStringAgentCall,
  literalStringOf,
} from "./script-analysis-ast.ts";
import {
  checkRABareCalleeOnly,
  checkRBPhaseLiteral,
  checkRCParallelArgs,
  checkRDChainedAsk,
  checkRFNoShadow,
  checkRGHelperDisplayName,
} from "./script-analysis-rule-checks.ts";

// 共享词汇契约层单点在 script-analysis-ast.ts；经本文件 re-export 保持外部消费方 import 面不变。
export {
  ORCHESTRATION_NAMES,
  childNodes,
  finding,
  isAnyFunction,
  isAskCall,
  isCallOf,
  isTwoStringAgentCall,
  literalStringOf,
} from "./script-analysis-ast.ts";
export type {
  AcornNode,
  AnalysisCtx,
  ConstructionSite,
  DialectFinding,
  DialectRuleId,
  DispatchSite,
} from "./script-analysis-ast.ts";

export interface WorkflowScriptAnalysis { // oe-exempt:20261210:framework:workflow-dialect 分析器产物数据形状——lint 与 parser 两个消费者共享的契约类型（非抽象接口），同 DialectRule 先例
  dispatchSites: DispatchSite[];
  constructions: ConstructionSite[];
  /** phase("lit") 直呼的字面量首现序（R-B 违规调用不入列——不 sound 的名字不登记）。 */
  phaseLiterals: string[];
  /** @pi-meta 的 phases 声明（作者声明的分区序骨架；无 meta 块则缺席）。 */
  metaPhases?: string[];
  /** 派发 helper 名集合（测试对拍与 parser 的 kind 标注用）。 */
  dispatchHelperNames: string[];
  findings: DialectFinding[];
  /** 存在 error 级 finding——parser 据此返回 unsupported，lint 据此 valid=false。 */
  unsupported: boolean;
}

export type WorkflowScriptAnalysisResult = // oe-exempt:20261210:framework:workflow-dialect 分析器结果判别联合（parse_failed 错误臂），非抽象接口
  | { ok: true; analysis: WorkflowScriptAnalysis }
  | { ok: false; code: "parse_failed"; message: string };

// ── 方言规则表（唯一登记处；新增规则 = 在此追加条目 + 对应检测函数）──

export interface DialectRule { // oe-exempt:20261210:framework:workflow-dialect 方言规则数据形状——规则表条目（summary 为文档派生源），非抽象接口
  id: DialectRuleId;
  severity: "error" | "warning";
  /** 一句话说明（人读展示用；与 skill 文档各自维护，不互为派生）。 */
  summary: string;
}

/**
 * 规则清单（id ↔ 判据的机器落点在各 check 函数，实现于 script-analysis-rule-checks.ts；
 * 本表是规则唯一登记处，机器门禁 .githooks/check-workflow-scripts.mjs 对拍）：
 * - R-A：四个注入名只许作裸 callee（`execute` 形参解构除外）——作值传递 / 简写属性 /
 *   computed 成员即「派发对 DAG 不可见」，error。
 * - R-B：`phase()` 实参恒为字符串字面量（含零表达式模板）；零参 error——动态分区名
 *   使静态分区清单不 sound。
 * - R-C：`parallel(x)` 的 x 必须是数组字面量（成员 = agent 直呼 / 返回它的单表达式箭头）
 *   或 `.map(箭头)` 链；嵌套 parallel / 构造点混入成员 error。`pipeline(arr)` 成员必须是
 *   体为 agent 直呼的箭头（参数 ≤1）。opts 预构数组 / 函数引用等运行时形态 error
 *   （引擎接受但静态不可见——样本矩阵 #9 的封堵）。
 * - R-D：`.ask(` 的 object 必须是两字符串 `agent()` 直接链，或绑定到两字符串 `agent()`
 *   调用的 const 标识符——其他来源（函数返回值、成员链）的句柄来历静态不可见。
 * - R-F：禁止对四个注入名做 shadow 声明（函数名 / 形参 / 变量绑定 / 解构形参；
 *   `execute` 形参解构除外）——使名字级分析 = 作用域级精确，是 R-A/R-C/R-D 名字判定
 *   的前提。
 * - R-G：派发 helper 调用点第一实参既非字面量/模板也非标识符时，节点显示名将记 `*`
 *   ——warning 提示（不阻断）。
 */
export const WORKFLOW_DIALECT_RULES: readonly DialectRule[] = [
  { id: "R-A", severity: "error", summary: "agent/parallel/pipeline/phase 只能作为调用指令使用（裸调用），不能当作值传递、赋值或对象属性" },
  { id: "R-B", severity: "error", summary: "phase() 的实参必须是字符串字面量（写死的名字），不能用变量或表达式" },
  { id: "R-C", severity: "error", summary: "parallel() 的实参只能是内联数组（成员是 agent(...) 调用或返回它的箭头函数）或 .map(箭头) 链；不能传预先构建的变量" },
  { id: "R-D", severity: "error", summary: ".ask() 的调用者必须是 agent(\"名字\", \"人设\") 的直接调用结果，或绑定该结果的 const 变量" },
  { id: "R-F", severity: "error", summary: "禁止声明名为 agent/parallel/pipeline/phase 的函数、参数或变量（防止遮蔽注入的编排指令）" },
  { id: "R-G", severity: "warning", summary: "派发 helper 的第一个参数建议用字符串字面量、模板串或变量名，否则图上节点将显示为匿名" },
];

/**
 * 遍历函数「自身函数体」但跳过嵌套函数子树（helper 判定语义：askCommitter 嵌套在
 * runUnifiedCommit 内的形态，实现点归嵌套函数自己的 helper 判定）。
 */
function forEachOwnNode(fnNode: AcornNode, visit: (n: AcornNode) => void): void {
  const body = fnNode.body as AcornNode | undefined;
  if (body == null) return;
  const walk = (node: AcornNode): void => {
    if (node !== fnNode && isAnyFunction(node)) return;
    visit(node);
    for (const child of childNodes(node)) walk(child);
  };
  walk(body);
}

/** 函数节点是否为「派发 helper」：自身函数体（不含嵌套函数）含非构造点的直呼 agent。 */
function isDispatchHelper(fnNode: AcornNode): boolean {
  let has = false;
  forEachOwnNode(fnNode, (n) => {
    if (isCallOf(n, "agent") && !isTwoStringAgentCall(n)) has = true;
  });
  return has;
}

/** 函数具名提取（FunctionDeclaration 的 id，或 const/let/var 绑定的函数值）。 */
function namedFunctionOf(node: AcornNode): { name: string; fn: AcornNode } | undefined {
  if (node.type === "FunctionDeclaration") {
    const id = node.id as AcornNode | undefined;
    if (id != null && id.type === "Identifier" && typeof id.name === "string") return { name: id.name, fn: node };
    return undefined;
  }
  if (node.type === "VariableDeclarator") {
    const id = node.id as AcornNode | undefined;
    const init = node.init as AcornNode | undefined;
    if (
      id != null && id.type === "Identifier" && typeof id.name === "string" && init != null &&
      (init.type === "FunctionExpression" || init.type === "ArrowFunctionExpression")
    ) return { name: id.name, fn: init };
  }
  return undefined;
}

/**
 * `module.exports.execute = <fn>` / `exports.execute = <fn>` 赋值的函数形参解构中的
 * 注入名 Identifier（`function execute({ agent, parallel })`）——R-A/R-F 的唯一例外。
 * left 匹配两形态：三段 `module.exports.execute` 与两段 `exports.execute`。
 */
function collectExecuteParamIdents(program: AcornNode, out: Set<AcornNode>): void {
  const isExportsName = (node: AcornNode): boolean =>
    node.type === "Identifier" && node.name === "exports";
  const isExecuteLeft = (left: AcornNode): boolean => {
    if (left.type !== "MemberExpression" || (left.computed as boolean) === true) return false;
    const prop = left.property as AcornNode;
    if (!(prop.type === "Identifier" && prop.name === "execute")) return false;
    const object = left.object as AcornNode;
    if (isExportsName(object)) return true;
    return object.type === "MemberExpression" && !((object.computed as boolean) === true) &&
      (object.object as AcornNode).type === "Identifier" && (object.object as AcornNode).name === "module" &&
      isExportsName(object.property as AcornNode);
  };
  const visit = (node: AcornNode): void => {
    if (node.type === "AssignmentExpression" && (node.operator as string) === "=") {
      const right = node.right as AcornNode;
      if (isExecuteLeft(node.left as AcornNode) && isAnyFunction(right)) {
        collectPatternInjectionIdents(right, out);
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
}

/** 函数形参里的 ObjectPattern 解构，收集值为注入名的 Identifier（默认值子树不深挖）。 */
function collectPatternInjectionIdents(fn: AcornNode, out: Set<AcornNode>): void {
  const visit = (node: AcornNode): void => {
    if (node.type === "ObjectPattern") {
      for (const prop of node.properties as AcornNode[]) {
        if (prop.type !== "Property") continue;
        const value = prop.value as AcornNode;
        if (value.type === "Identifier" && typeof value.name === "string" && ORCHESTRATION_NAMES.includes(value.name)) {
          out.add(value);
        }
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  for (const param of fn.params as AcornNode[]) visit(param);
}

/** Identifier → 父节点表（构建一次；数组共享节点不存在，首父即唯一父）。 */
function buildParentMap(program: AcornNode): Map<AcornNode, AcornNode> {
  const map = new Map<AcornNode, AcornNode>();
  const visit = (node: AcornNode): void => {
    for (const child of childNodes(node)) {
      if (!map.has(child)) map.set(child, node);
      visit(child);
    }
  };
  visit(program);
  return map;
}

/** 构造点登记（声明初始化与赋值两形态共用；nameLiteral 纯字面量取值、模板取源文本切片）。 */
function registerConstruction(ctx: AnalysisCtx, bindingName: string, call: AcornNode): void {
  const args = call.arguments as AcornNode[];
  const construction: ConstructionSite = {
    bindingName,
    nameLiteral: literalStringOf(args[0]) ?? ctx.source.slice((args[0] as AcornNode).start, (args[0] as AcornNode).end),
    line: call.loc?.start.line ?? 0,
    column: (call.loc?.start.column ?? -1) + 1,
  };
  ctx.constructions.push(construction);
  ctx.constructionByName.set(bindingName, construction);
}

// ── 主遍历：派发点 / 构造点 / phase 字面量收集 ──

/** 具名直呼调用点的登记 handler（分发表条目；键 = callee.name）。 */
type NamedCallSiteCheck = (ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode, callee: AcornNode) => void;

/** agent / phase 的固定名分发表（派发 helper 名是动态集合，由 recordCallSites 兜底判定）。 */
const NAMED_CALL_SITE_CHECKS: Record<string, NamedCallSiteCheck> = {
  agent: recordDirectAgentSite,
  phase: recordPhaseLiteral,
};

/**
 * 词法栈式遍历。`helperBodyStack` 维护「当前正处于哪些派发 helper 的体内」——
 * 栈非空时遇到的非构造点直呼 = helper 实现点，由 helper 调用点承载，不按词法位置收尾。
 * 进入函数节点：若是登记在册的 helper，压栈；退出时弹栈。嵌套函数体内的直呼同样被
 * 外层 helper 的栈覆盖（实现点整个归调用点——与 parser 的 closeUnit 语义一致）。
 */
function mainWalk(ctx: AnalysisCtx, helperBodyStack: AcornNode[], node: AcornNode): void {
  if (isAnyFunction(node)) {
    walkFunctionNode(ctx, helperBodyStack, node);
    return;
  }
  recordConstructionDeclarator(ctx, node);
  recordConstructionAssignment(ctx, node);
  if (node.type === "CallExpression") recordCallSites(ctx, helperBodyStack, node);
  for (const child of childNodes(node)) mainWalk(ctx, helperBodyStack, child);
}

/** 函数节点分支：登记在册的 helper 进体前压栈 / 退出弹栈，子树继续经 mainWalk 遍历。 */
function walkFunctionNode(ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode): void {
  // 登记在册的 helper 函数（含 const 箭头形态——箭头自身无名字，按节点身份判定）进体前压栈：
  // 体内的非构造点直呼 = 实现点，由 helper 调用点承载。嵌套函数体内的直呼同样被外层
  // helper 的栈覆盖（实现点整个归调用点——与 parser 的 closeUnit 语义一致）。
  const pushed = ctx.helperFnNodes.has(node);
  if (pushed) stack.push(node);
  for (const child of childNodes(node)) mainWalk(ctx, stack, child);
  if (pushed) stack.pop();
}

/** 声明初始化形态构造点（`const h = agent("n", "p")`）——绑定名 = 构造点。 */
function recordConstructionDeclarator(ctx: AnalysisCtx, node: AcornNode): void {
  if (node.type !== "VariableDeclarator") return;
  const id = node.id as AcornNode | undefined;
  const init = node.init as AcornNode | undefined;
  if (id != null && id.type === "Identifier" && typeof id.name === "string" && init != null && isTwoStringAgentCall(init)) {
    registerConstruction(ctx, id.name, init);
  }
}

/** 赋值形态构造点登记（绑定语义与 const 初始化同构；见注释）。 */
function recordConstructionAssignment(ctx: AnalysisCtx, node: AcornNode): void {
  if (node.type !== "AssignmentExpression" || (node.operator as string) !== "=") return;
  // 赋值形态（`let h; h = agent("n", "p")`——pr-lifecycle 的 aggAgent 写法）：绑定语义与
  // const 初始化同构（名字 = 构造点），R-D 的 const 绑定判定同样放行；同名重复赋值后者
  // 胜（与声明表同约定）。
  const left = node.left as AcornNode;
  const right = node.right as AcornNode;
  if (left.type === "Identifier" && typeof left.name === "string" && isTwoStringAgentCall(right)) {
    registerConstruction(ctx, left.name, right);
  }
}

/** CallExpression 分支：具名直呼查表分发 + 派发 helper 动态判定 + `.ask(` 链式点。 */
function recordCallSites(ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode): void {
  const callee = node.callee as AcornNode;
  const name = callee.type === "Identifier" && typeof callee.name === "string" ? callee.name : undefined;
  if (name != null) {
    const namedCheck = NAMED_CALL_SITE_CHECKS[name];
    if (namedCheck != null) namedCheck(ctx, stack, node, callee);
    else if (ctx.dispatchHelpers.has(name) && stack.length === 0) recordHelperCallSite(ctx, node, callee);
  }
  if (isAskCall(node) && stack.length === 0) recordChainedAskSite(ctx, node);
}

/** agent 直呼派发点（构造点除外；helper 体内 = 实现点，由 helper 调用点承载）。 */
function recordDirectAgentSite(ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode, callee: AcornNode): void {
  if (isTwoStringAgentCall(node) || stack.length !== 0) return;
  ctx.dispatchSites.push({
    kind: "direct",
    callNode: node,
    line: node.loc?.start.line ?? 0,
    column: (callee.loc?.start.column ?? -1) + 1,
  });
}

/** phase 字面量登记（R-B 放行的字面量首现序；helper 体内同样登记——原链位不判栈）。 */
function recordPhaseLiteral(ctx: AnalysisCtx, _stack: AcornNode[], node: AcornNode): void {
  const lit = literalStringOf((node.arguments as AcornNode[])[0]);
  if (lit !== undefined) ctx.phaseLiterals.push(lit);
}

/** 派发 helper 调用点（栈判定在 recordCallSites——helper 体内的调用不登记）。 */
function recordHelperCallSite(ctx: AnalysisCtx, node: AcornNode, callee: AcornNode): void {
  ctx.dispatchSites.push({
    kind: "dispatch-helper-call",
    callNode: node,
    line: node.loc?.start.line ?? 0,
    column: (callee.loc?.start.column ?? -1) + 1,
  });
}

/** `.ask(` 链式派发点（helper 体内不登记，与直呼同语义；列取 property 起点同基）。 */
function recordChainedAskSite(ctx: AnalysisCtx, node: AcornNode): void {
  ctx.dispatchSites.push({
    kind: "chained-ask",
    callNode: node,
    line: node.loc?.start.line ?? 0,
    column: (((node.callee as AcornNode).property as AcornNode).loc?.start.column ?? -1) + 1,
  });
}

// ── 入口 ──

/**
 * workflow 脚本源码的统一 acorn 解析（五参数对两消费者唯一：analyzeWorkflowScript 与
 * script-lint 的 legacy-* 遍历同源同参数必然同树，坐标可对拍）。语法错误抛出（acorn
 * 原生 SyntaxError 语义），由调用方决定 fail 形态。
 */
export function parseWorkflowScriptSource(source: string): AcornNode {
  return acorn.parse(source, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    locations: true,
  }) as unknown as AcornNode;
}

/**
 * 解析并分析 workflow 脚本（纯函数、零 IO）。acorn 语法错误返回 parse_failed；
 * 方言违规不是解析失败——findings 里带 ruleId，unsupported=true。
 */
export function analyzeWorkflowScript(source: string): WorkflowScriptAnalysisResult {
  let program: AcornNode;
  try {
    program = parseWorkflowScriptSource(source);
  } catch (err) {
    return { ok: false, code: "parse_failed", message: err instanceof Error ? err.message : String(err) };
  }

  const ctx: AnalysisCtx = {
    program,
    source,
    findings: [],
    dispatchSites: [],
    constructions: [],
    phaseLiterals: [],
    constructionByName: new Map(),
    dispatchHelpers: new Map(),
    executeParamIdents: new Set<AcornNode>(),
    shadowReported: new Set<string>(),
    parents: buildParentMap(program),
    helperFnNodes: new Set<AcornNode>(),
  };

  collectExecuteParamIdents(program, ctx.executeParamIdents);

  // 预收集：派发 helper（具名 + 自身体含非构造点直呼）。嵌套函数各自独立判定。
  const collectHelpers = (node: AcornNode): void => {
    const named = namedFunctionOf(node);
    if (named != null && !ctx.dispatchHelpers.has(named.name) && isDispatchHelper(named.fn)) {
      ctx.dispatchHelpers.set(named.name, named.fn);
    }
    for (const child of childNodes(node)) collectHelpers(child);
  };
  collectHelpers(program);
  for (const fn of ctx.dispatchHelpers.values()) ctx.helperFnNodes.add(fn);

  // 主遍历：派发点 / 构造点 / phase 字面量
  const helperBodyStack: AcornNode[] = [];
  mainWalk(ctx, helperBodyStack, program);

  // 规则检测（消费收集产物与 AST）
  checkRABareCalleeOnly(ctx);
  checkRBPhaseLiteral(ctx);
  checkRCParallelArgs(ctx);
  checkRDChainedAsk(ctx);
  checkRFNoShadow(ctx);
  checkRGHelperDisplayName(ctx);

  const analysis: WorkflowScriptAnalysis = {
    dispatchSites: ctx.dispatchSites,
    constructions: ctx.constructions,
    phaseLiterals: [...ctx.phaseLiterals],
    metaPhases: parseMetaPhases(source),
    dispatchHelperNames: [...ctx.dispatchHelpers.keys()],
    findings: ctx.findings,
    unsupported: ctx.findings.some((f) => f.severity === "error"),
  };
  return { ok: true, analysis };
}

/** @pi-meta 的 phases 声明（meta-parser 失败/缺席 → undefined；分析不因 meta 缺失失败）。 */
function parseMetaPhases(source: string): string[] | undefined {
  try {
    const meta = parseResourceMeta(source, "workflow");
    const phases = (meta as { phases?: unknown } | undefined)?.phases;
    if (Array.isArray(phases) && phases.every((p) => typeof p === "string")) return phases as string[];
    return undefined;
  } catch {
    return undefined;
  }
}
