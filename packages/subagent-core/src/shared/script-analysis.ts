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
 * 判定口径：名字级、不模拟执行。R-F（禁 shadow）使名字级分析精确到作用域。
 * 动态形态（opts 预构、函数数组、嵌套 parallel 等）不是「尽力识别」，而是 R-C/R-A
 * 显式拒绝——方言外写法在 lint 红 / parser `unsupported` 显式失败，不静默错图。
 */

import * as acorn from "acorn";
import { parseResourceMeta } from "./meta-parser.ts";

/** 编排注入名（worker PRE 注入的全局；见 worker-script-builder 的 agent/parallel/pipeline/phase）。 */
export const ORCHESTRATION_NAMES: readonly string[] = ["agent", "parallel", "pipeline", "phase"] as const;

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
function childNodes(node: AcornNode): AcornNode[] {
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
function literalStringOf(node: AcornNode | undefined): string | undefined {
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
 * 原生链式签名 agent(name, persona) 的名字普遍带插值（实例名带轮次/序号，如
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

const isCallOf = (node: AcornNode, name: string): boolean => calleeName(node) === name;

/** 两字符串 agent 调用（原生链式签名的构造点形态；字符串形态含模板字面量，见 isStringArg）。 */
function isTwoStringAgentCall(node: AcornNode): boolean {
  if (!isCallOf(node, "agent")) return false;
  const args = node.arguments as AcornNode[];
  return args.length === 2 && isStringArg(args[0]) && isStringArg(args[1]);
}

/** `.ask(` 成员调用（含 optional chaining；computed 形态 `x["ask"](` 不认——方言不收）。 */
function isAskCall(node: AcornNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee as AcornNode;
  if (callee.type !== "MemberExpression" || (callee.computed as boolean) === true) return false;
  const prop = callee.property as AcornNode;
  return prop.type === "Identifier" && prop.name === "ask";
}

const isAnyFunction = (node: AcornNode): boolean =>
  node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";

// ── 方言规则表（唯一登记处；新增规则 = 在此追加条目 + 对应检测函数）──

export interface DialectRule { // oe-exempt:20261210:framework:workflow-dialect 方言规则数据形状——规则表条目（summary 为文档派生源），非抽象接口
  id: DialectRuleId;
  severity: "error" | "warning";
  /** 一句话说明（人读展示用；与 skill 文档各自维护，不互为派生）。 */
  summary: string;
}

/**
 * 规则清单（id ↔ 判据的机器落点在各 check 函数；本表是规则唯一登记处，
 * 机器门禁 .githooks/check-workflow-scripts.mjs 对拍）：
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

// ── 分析上下文 ──

interface AnalysisCtx { // oe-exempt:20261210:framework:workflow-dialect 分析器内部数据形状（非抽象接口），同 DialectRule 先例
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

function finding(ctx: AnalysisCtx, ruleId: DialectRuleId, severity: "error" | "warning", node: AcornNode, message: string, suggestion: string): void {
  ctx.findings.push({
    ruleId,
    severity,
    line: node.loc?.start.line ?? 0,
    message,
    suggestion,
  });
}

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

/** Identifier 是否处于「非引用」位置：MemberExpression / Property 的非 computed key。 */
function isNonReferenceIdent(node: AcornNode, parent: AcornNode | undefined): boolean {
  if (parent == null) return false;
  if (parent.type === "MemberExpression" && (parent.property as AcornNode) === node && !((parent.computed as boolean) === true)) return true;
  if (parent.type === "Property" && (parent.key as AcornNode) === node && !((parent.computed as boolean) === true)) return true;
  return false;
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

// ── 规则检测函数（规则表逐条的消费端）──

/** R-A：注入名 Identifier 出现在非 callee、非 execute 形参解构、非属性名的位置 → error。 */
function checkRABareCalleeOnly(ctx: AnalysisCtx): void {
  const visit = (node: AcornNode): void => {
    if (node.type === "Identifier" && typeof node.name === "string" && ORCHESTRATION_NAMES.includes(node.name)) {
      const parent = ctx.parents.get(node);
      const isCallee = parent != null && parent.type === "CallExpression" && (parent.callee as AcornNode) === node;
      if (!isCallee && !ctx.executeParamIdents.has(node) && !isNonReferenceIdent(node, parent)) {
        finding(ctx, "R-A", "error", node,
          `\`${node.name}\` 被当作值使用（注入的编排指令只能直接调用）。`,
          `\`${node.name}\` 只能写成立即执行的调用，如 \`${node.name}({...})\`；不要把它赋给变量、作为参数传递或放进对象。`);
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(ctx.program);
}

/** R-B：phase() 实参必须字符串字面量（重名分区天然去重，不报）。 */
function checkRBPhaseLiteral(ctx: AnalysisCtx): void {
  const visit = (node: AcornNode): void => {
    if (isCallOf(node, "phase")) {
      const args = node.arguments as AcornNode[];
      if (args.length === 0) {
        finding(ctx, "R-B", "error", node, "`phase()` 缺少分区名。", '写成 `phase("分区名")`，分区名用字符串字面量。');
      } else if (literalStringOf(args[0]) === undefined) {
        finding(ctx, "R-B", "error", node, "`phase()` 的分区名必须是字符串字面量（静态可见）。", "把变量/拼接改为写死的字符串，如 `phase(\"审查\")`。");
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(ctx.program);
}

/** parallel / pipeline 实参成员是否合法（非构造点直呼 agent，或体恰为单一直呼的箭头）。 */
function isLegalParallelMember(member: AcornNode): boolean {
  // 构造点（两字符串 agent 调用）不是派发——成员里组句柄等于不可见派发，拒。
  if (isCallOf(member, "agent")) return !isTwoStringAgentCall(member);
  if (member.type !== "ArrowFunctionExpression") return false;
  let agentDirect = 0;
  let bad = false;
  const walk = (n: AcornNode): void => {
    if (n !== member && isAnyFunction(n)) { bad = true; return; }
    if (isCallOf(n, "agent")) {
      // 成员体里出现构造点（两字符串）说明在组装句柄而非派发——不可见派发，拒。
      if (isTwoStringAgentCall(n)) bad = true;
      else agentDirect++;
    } else if (isCallOf(n, "parallel") || isCallOf(n, "pipeline") || isCallOf(n, "phase")) {
      bad = true;
    }
    for (const child of childNodes(n)) walk(child);
  };
  const body = member.body as AcornNode;
  if (body.type === "BlockStatement") {
    for (const stmt of body.body as AcornNode[]) {
      if (stmt.type !== "ReturnStatement") { bad = true; continue; }
      const arg = stmt.argument as AcornNode | undefined;
      if (arg != null) walk(arg);
    }
  } else {
    walk(body);
  }
  return !bad && agentDirect === 1;
}

/** R-C：parallel / pipeline 实参形态。 */
function checkRCParallelArgs(ctx: AnalysisCtx): void {
  const fail = (call: AcornNode, message: string, suggestion: string): void =>
    finding(ctx, "R-C", "error", call, message, suggestion);
  const visit = (node: AcornNode): void => {
    if (isCallOf(node, "parallel")) {
      const arg = (node.arguments as AcornNode[])[0];
      if (arg == null) {
        fail(node, "`parallel()` 缺少成员数组。", "写成 `parallel([agent({...}), agent({...})])` 或 `parallel(items.map((x) => agent({...})))`。");
      } else if (arg.type === "ArrayExpression") {
        for (const el of arg.elements as AcornNode[]) {
          if (el === null) { fail(node, "`parallel()` 数组含空位。", "移除空位，每个成员都是 `agent({...})` 或返回它的箭头。"); break; }
          if (el.type === "SpreadElement") { fail(node, "`parallel()` 数组不支持展开（`...`）。", "把成员直接写进数组字面量；动态长度请改用 `.map()` 链。"); break; }
          if (!isLegalParallelMember(el)) {
            fail(node, "`parallel()` 数组成员不是 `agent({...})` 调用（或返回它的箭头）。", "每个成员写成 `agent({...})`；预先构建的 opts 对象/函数引用请改为内联 `agent({...})`。");
            break;
          }
        }
      } else if (arg.type === "CallExpression") {
        const callee = arg.callee as AcornNode;
        const isMapChain =
          callee.type === "MemberExpression" && !((callee.computed as boolean) === true) &&
          (callee.property as AcornNode).type === "Identifier" && (callee.property as AcornNode).name === "map";
        if (isMapChain) {
          const mapper = (arg.arguments as AcornNode[])[0];
          if (mapper == null || mapper.type !== "ArrowFunctionExpression") {
            fail(node, "`.map()` 的回调必须是箭头函数且返回 `agent({...})`。", "写成 `items.map((x) => agent({...}))`。");
          } else if (!isLegalParallelMember(mapper)) {
            fail(node, "`.map()` 回调必须恰好返回一个 `agent({...})` 调用。", "回调体只写一个 `agent({...})`（可用回调参数构造字段），不要混杂其他编排调用。");
          }
        } else {
          fail(node, "`parallel()` 的实参是运行时构造的值，图上看不到派发点。", "改为内联数组 `parallel([agent({...}), ...])`，或 `.map()` 链 `parallel(items.map((x) => agent({...})))`。");
        }
      } else {
        fail(node, "`parallel()` 的实参是运行时构造的值，图上看不到派发点。", "改为内联数组 `parallel([agent({...}), ...])`，或 `.map()` 链 `parallel(items.map((x) => agent({...})))`。");
      }
    }
    if (isCallOf(node, "pipeline")) {
      const arg = (node.arguments as AcornNode[])[0];
      if (arg == null || arg.type !== "ArrayExpression") {
        fail(node, "`pipeline()` 的实参必须是内联数组。", "写成 `pipeline([(x) => agent({...}), ...])`，成员是返回 `agent({...})` 的箭头。");
      } else {
        for (const el of arg.elements as AcornNode[]) {
          const legal = el !== null && el.type !== "SpreadElement" &&
            el.type === "ArrowFunctionExpression" && (el.params as AcornNode[]).length <= 1 && isLegalParallelMember(el);
          if (!legal) { fail(node, "`pipeline()` 成员必须是体为 `agent({...})` 直呼的箭头（参数 ≤1）。", "把成员改写成 `(x) => agent({...})` 形态。"); break; }
        }
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(ctx.program);
}

/** R-D：`.ask(` 的 object 来源限定。 */
function checkRDChainedAsk(ctx: AnalysisCtx): void {
  const visit = (node: AcornNode): void => {
    if (isAskCall(node)) {
      const object = ((node.callee as AcornNode).object as AcornNode);
      const ok = isTwoStringAgentCall(object) ||
        (object.type === "Identifier" && typeof object.name === "string" && ctx.constructionByName.has(object.name));
      if (!ok) {
        finding(ctx, "R-D", "error", node,
          "`.ask()` 的调用者来历静态不可见（必须是 `agent(\"名字\", \"人设\")` 的直接结果或其 const 绑定）。",
          "写成 `agent(\"名字\", \"人设\").ask(\"提示词\")`，或先 `const h = agent(\"名字\", \"人设\")` 再 `h.ask(...)`。");
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(ctx.program);
}

/** R-F：注入名 shadow 声明（函数名 / 变量绑定 / 形参 / 解构形参；execute 形参解构例外）。 */
function checkRFNoShadow(ctx: AnalysisCtx): void {
  const report = (node: AcornNode, name: string, kind: string): void => {
    if (ctx.shadowReported.has(name)) return;
    ctx.shadowReported.add(name);
    finding(ctx, "R-F", "error", node,
      `\`${name}\` 被声明为${kind}，遮蔽了注入的编排指令。`,
      `换一个名字（如 \`${name}Fn\`）；注入名只能直接调用。`);
  };
  const visit = (node: AcornNode): void => {
    if (node.type === "FunctionDeclaration") {
      const id = node.id as AcornNode | undefined;
      if (id != null && id.type === "Identifier" && typeof id.name === "string" && ORCHESTRATION_NAMES.includes(id.name) && !ctx.executeParamIdents.has(id)) report(id, id.name, "函数");
      for (const param of node.params as AcornNode[]) {
        if (param.type === "Identifier" && typeof param.name === "string" && ORCHESTRATION_NAMES.includes(param.name) && !ctx.executeParamIdents.has(param)) report(param, param.name, "形参");
      }
      collectPatternInjectionIdentsShadow(node, ctx, report);
    }
    if (node.type === "VariableDeclarator") {
      const id = node.id as AcornNode | undefined;
      if (id != null && id.type === "Identifier" && typeof id.name === "string" && ORCHESTRATION_NAMES.includes(id.name)) report(id, id.name, "变量");
      // 解构声明 `const { phase } = opts` 同样遮蔽（id = ObjectPattern）
      if (id != null && id.type === "ObjectPattern") {
        for (const prop of id.properties as AcornNode[]) {
          if (prop.type !== "Property") continue;
          const value = prop.value as AcornNode;
          if (value.type === "Identifier" && typeof value.name === "string" && ORCHESTRATION_NAMES.includes(value.name)) report(value, value.name, "解构变量");
        }
      }
    }
    if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
      for (const param of node.params as AcornNode[]) {
        if (param.type === "Identifier" && typeof param.name === "string" && ORCHESTRATION_NAMES.includes(param.name) && !ctx.executeParamIdents.has(param)) report(param, param.name, "形参");
      }
      collectPatternInjectionIdentsShadow(node, ctx, report);
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(ctx.program);
}

/** 形参 ObjectPattern（非 execute 例外）中的注入名 → shadow。 */
function collectPatternInjectionIdentsShadow(fn: AcornNode, ctx: AnalysisCtx, report: (n: AcornNode, name: string, kind: string) => void): void {
  const visit = (node: AcornNode): void => {
    if (node.type === "ObjectPattern") {
      for (const prop of node.properties as AcornNode[]) {
        if (prop.type !== "Property") continue;
        const value = prop.value as AcornNode;
        if (value.type === "Identifier" && typeof value.name === "string" && ORCHESTRATION_NAMES.includes(value.name) && !ctx.executeParamIdents.has(value)) {
          report(value, value.name, "解构形参");
        }
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  for (const param of fn.params as AcornNode[]) visit(param);
}

/** R-G：派发 helper 调用点第一实参的显示名可取性（warning）。 */
function checkRGHelperDisplayName(ctx: AnalysisCtx): void {
  for (const site of ctx.dispatchSites) {
    if (site.kind !== "dispatch-helper-call") continue;
    const first = (site.callNode.arguments as AcornNode[])[0];
    const staticish =
      first != null &&
      (literalStringOf(first) !== undefined ||
        first.type === "TemplateLiteral" ||
        first.type === "Identifier");
    if (!staticish) {
      finding(ctx, "R-G", "warning", site.callNode,
        "派发 helper 的第一个实参不是字面量/模板/变量名，图上该节点将显示为匿名（`*`）。",
        "把显示名作为第一实参传入，如 dispatchReviewer(模板串, 其余参数)，或接受匿名显示。");
    }
  }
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

/**
 * 词法栈式遍历。`helperBodyStack` 维护「当前正处于哪些派发 helper 的体内」——
 * 栈非空时遇到的非构造点直呼 = helper 实现点，由 helper 调用点承载，不按词法位置收尾。
 * 进入函数节点：若是登记在册的 helper，压栈；退出时弹栈。嵌套函数体内的直呼同样被
 * 外层 helper 的栈覆盖（实现点整个归调用点——与 parser 的 closeUnit 语义一致）。
 */
function mainWalk(ctx: AnalysisCtx, helperBodyStack: AcornNode[], node: AcornNode): void {
  if (isAnyFunction(node)) {
    // 登记在册的 helper 函数（含 const 箭头形态——箭头自身无名字，按节点身份判定）进体前压栈：
    // 体内的非构造点直呼 = 实现点，由 helper 调用点承载。嵌套函数体内的直呼同样被外层
    // helper 的栈覆盖（实现点整个归调用点——与 parser 的 closeUnit 语义一致）。
    const pushed = ctx.helperFnNodes.has(node);
    if (pushed) helperBodyStack.push(node);
    for (const child of childNodes(node)) mainWalk(ctx, helperBodyStack, child);
    if (pushed) helperBodyStack.pop();
    return;
  }

  if (node.type === "VariableDeclarator") {
    const id = node.id as AcornNode | undefined;
    const init = node.init as AcornNode | undefined;
    if (id != null && id.type === "Identifier" && typeof id.name === "string" && init != null && isTwoStringAgentCall(init)) {
      registerConstruction(ctx, id.name, init);
    }
  }

  // 赋值形态（`let h; h = agent("n", "p")`——pr-lifecycle 的 aggAgent 写法）：绑定语义与
  // const 初始化同构（名字 = 构造点），R-D 的 const 绑定判定同样放行；同名重复赋值后者
  // 胜（与声明表同约定）。
  if (node.type === "AssignmentExpression" && (node.operator as string) === "=") {
    const left = node.left as AcornNode;
    const right = node.right as AcornNode;
    if (left.type === "Identifier" && typeof left.name === "string" && isTwoStringAgentCall(right)) {
      registerConstruction(ctx, left.name, right);
    }
  }

  if (node.type === "CallExpression") {
    const callee = node.callee as AcornNode;
    if (callee.type === "Identifier" && typeof callee.name === "string") {
      if (callee.name === "agent") {
        if (!isTwoStringAgentCall(node) && helperBodyStack.length === 0) {
          ctx.dispatchSites.push({
            kind: "direct",
            callNode: node,
            line: node.loc?.start.line ?? 0,
            column: (callee.loc?.start.column ?? -1) + 1,
          });
        }
      } else if (callee.name === "phase") {
        const lit = literalStringOf((node.arguments as AcornNode[])[0]);
        if (lit !== undefined) ctx.phaseLiterals.push(lit);
      } else if (ctx.dispatchHelpers.has(callee.name) && helperBodyStack.length === 0) {
        ctx.dispatchSites.push({
          kind: "dispatch-helper-call",
          callNode: node,
          line: node.loc?.start.line ?? 0,
          column: (callee.loc?.start.column ?? -1) + 1,
        });
      }
    }
    if (isAskCall(node) && helperBodyStack.length === 0) {
      ctx.dispatchSites.push({
        kind: "chained-ask",
        callNode: node,
        line: node.loc?.start.line ?? 0,
        column: (((node.callee as AcornNode).property as AcornNode).loc?.start.column ?? -1) + 1,
      });
    }
  }

  for (const child of childNodes(node)) mainWalk(ctx, helperBodyStack, child);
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
