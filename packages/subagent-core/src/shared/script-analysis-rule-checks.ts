/**
 * Workflow 方言规则检测函数族（R-A / R-B / R-C / R-D / R-F / R-G 的判据机器落点）。
 *
 * 从 script-analysis.ts 迁出的完整语义族：规则 id ↔ 判据的登记处在 script-analysis.ts
 * 的 WORKFLOW_DIALECT_RULES（唯一登记处，pre-commit 门禁对拍），各 check 函数在本文件
 * 逐条实现。lint 与 parser 经 analyzeWorkflowScript 统一消费，不直接 import 本文件——
 * 导出面只服务 analyzeWorkflowScript 的组装。分析上下文与底层 AST 判定工具
 * （AcornNode / AnalysisCtx / finding / childNodes / literalStringOf / isCallOf /
 * isTwoStringAgentCall / isAskCall / isAnyFunction / ORCHESTRATION_NAMES）由
 * script-analysis-ast.ts 共享词汇契约层单点持有（本文件与 script-analysis.ts 各自
 * 单向依赖它，包内值依赖图无环，C-data-27）。
 */

import {
  ORCHESTRATION_NAMES,
  type AcornNode,
  type AnalysisCtx,
  childNodes,
  finding,
  isAskCall,
  isAnyFunction,
  isCallOf,
  isTwoStringAgentCall,
  literalStringOf,
} from "./script-analysis-ast.ts";

/** Identifier 是否处于「非引用」位置：MemberExpression / Property 的非 computed key。 */
function isNonReferenceIdent(node: AcornNode, parent: AcornNode | undefined): boolean {
  if (parent == null) return false;
  if (parent.type === "MemberExpression" && (parent.property as AcornNode) === node && !((parent.computed as boolean) === true)) return true;
  if (parent.type === "Property" && (parent.key as AcornNode) === node && !((parent.computed as boolean) === true)) return true;
  return false;
}

// ── 规则检测函数（规则表逐条的消费端）──

/** R-A：注入名 Identifier 出现在非 callee、非 execute 形参解构、非属性名的位置 → error。 */
export function checkRABareCalleeOnly(ctx: AnalysisCtx): void {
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
export function checkRBPhaseLiteral(ctx: AnalysisCtx): void {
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

/** R-C fail 转发回调形态（parallel / pipeline 子检查函数签名共用）。 */
type RcFail = (call: AcornNode, message: string, suggestion: string) => void;

/** parallel 数组成员逐个检查（首个违规即报即停——单次裁决语义）。 */
function checkParallelArrayMembers(node: AcornNode, arg: AcornNode, fail: RcFail): void {
  for (const el of arg.elements as AcornNode[]) {
    if (el === null) {
      fail(node, "`parallel()` 数组含空位。", "移除空位，每个成员都是 `agent({...})` 或返回它的箭头。");
      break;
    }
    if (el.type === "SpreadElement") {
      fail(node, "`parallel()` 数组不支持展开（`...`）。", "把成员直接写进数组字面量；动态长度请改用 `.map()` 链。");
      break;
    }
    if (!isLegalParallelMember(el)) {
      fail(node, "`parallel()` 数组成员不是 `agent({...})` 调用（或返回它的箭头）。", "每个成员写成 `agent({...})`；预先构建的 opts 对象/函数引用请改为内联 `agent({...})`。");
      break;
    }
  }
}

/** parallel 实参的调用链形态：`.map(箭头)` 合法，其余运行时构造拒。 */
function checkParallelCallChainArg(node: AcornNode, arg: AcornNode, fail: RcFail): void {
  const callee = arg.callee as AcornNode;
  const isMapChain =
    callee.type === "MemberExpression" && !((callee.computed as boolean) === true) &&
    (callee.property as AcornNode).type === "Identifier" && (callee.property as AcornNode).name === "map";
  if (!isMapChain) {
    fail(node, "`parallel()` 的实参是运行时构造的值，图上看不到派发点。", "改为内联数组 `parallel([agent({...}), ...])`，或 `.map()` 链 `parallel(items.map((x) => agent({...})))`。");
    return;
  }
  const mapper = (arg.arguments as AcornNode[])[0];
  if (mapper == null || mapper.type !== "ArrowFunctionExpression") {
    fail(node, "`.map()` 的回调必须是箭头函数且返回 `agent({...})`。", "写成 `items.map((x) => agent({...}))`。");
  } else if (!isLegalParallelMember(mapper)) {
    fail(node, "`.map()` 回调必须恰好返回一个 `agent({...})` 调用。", "回调体只写一个 `agent({...})`（可用回调参数构造字段），不要混杂其他编排调用。");
  }
}

/** parallel 实参形态三分：缺参 / 数组字面量 / 调用链 / 其余运行时构造值。 */
function checkParallelCallArg(node: AcornNode, fail: RcFail): void {
  const arg = (node.arguments as AcornNode[])[0];
  if (arg == null) {
    fail(node, "`parallel()` 缺少成员数组。", "写成 `parallel([agent({...}), agent({...})])` 或 `parallel(items.map((x) => agent({...})))`。");
  } else if (arg.type === "ArrayExpression") {
    checkParallelArrayMembers(node, arg, fail);
  } else if (arg.type === "CallExpression") {
    checkParallelCallChainArg(node, arg, fail);
  } else {
    fail(node, "`parallel()` 的实参是运行时构造的值，图上看不到派发点。", "改为内联数组 `parallel([agent({...}), ...])`，或 `.map()` 链 `parallel(items.map((x) => agent({...})))`。");
  }
}

/** pipeline 成员合法性：非空位、非展开、体为 agent 直呼的箭头（参数 ≤1）。 */
function isLegalPipelineMember(el: AcornNode | null): boolean {
  return el !== null && el.type !== "SpreadElement" &&
    el.type === "ArrowFunctionExpression" && (el.params as AcornNode[]).length <= 1 && isLegalParallelMember(el);
}

/** pipeline 实参检查：必须内联数组，成员逐个检查（首个违规即报即停）。 */
function checkPipelineCallArg(node: AcornNode, fail: RcFail): void {
  const arg = (node.arguments as AcornNode[])[0];
  if (arg == null || arg.type !== "ArrayExpression") {
    fail(node, "`pipeline()` 的实参必须是内联数组。", "写成 `pipeline([(x) => agent({...}), ...])`，成员是返回 `agent({...})` 的箭头。");
    return;
  }
  for (const el of arg.elements as AcornNode[]) {
    if (!isLegalPipelineMember(el)) {
      fail(node, "`pipeline()` 成员必须是体为 `agent({...})` 直呼的箭头（参数 ≤1）。", "把成员改写成 `(x) => agent({...})` 形态。");
      break;
    }
  }
}

/** R-C：parallel / pipeline 实参形态。 */
export function checkRCParallelArgs(ctx: AnalysisCtx): void {
  const fail: RcFail = (call, message, suggestion): void =>
    finding(ctx, "R-C", "error", call, message, suggestion);
  const visit = (node: AcornNode): void => {
    if (isCallOf(node, "parallel")) checkParallelCallArg(node, fail);
    if (isCallOf(node, "pipeline")) checkPipelineCallArg(node, fail);
    for (const child of childNodes(node)) visit(child);
  };
  visit(ctx.program);
}

/** R-D：`.ask(` 的 object 来源限定。 */
export function checkRDChainedAsk(ctx: AnalysisCtx): void {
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

/** 注入名 Identifier 判定（R-F 各分支共用；类型守卫收窄 name 为 string）。 */
function isOrchestrationIdent(node: AcornNode | undefined): node is AcornNode & { name: string } {
  return node != null && node.type === "Identifier" && typeof node.name === "string" && ORCHESTRATION_NAMES.includes(node.name);
}

/** shadow 报告回调形态（同名去重与 finding 转发集中在 checkRFNoShadow 的 report）。 */
type ShadowReport = (node: AcornNode, name: string, kind: string) => void;

/** shadow 节点检查 handler（分发表条目；键 = node.type）。 */
type ShadowNodeCheck = (node: AcornNode, ctx: AnalysisCtx, report: ShadowReport) => void;

/** 形参 shadow（Identifier 形参 + 解构形参；execute 形参解构例外）——函数声明与函数表达式/箭头共用。 */
function checkShadowFunctionParams(node: AcornNode, ctx: AnalysisCtx, report: ShadowReport): void {
  for (const param of node.params as AcornNode[]) {
    if (isOrchestrationIdent(param) && !ctx.executeParamIdents.has(param)) report(param, param.name, "形参");
  }
  collectPatternInjectionIdentsShadow(node, ctx, report);
}

/** 函数声明的 shadow 面：函数名 + 形参段。 */
function checkShadowFunctionDeclaration(node: AcornNode, ctx: AnalysisCtx, report: ShadowReport): void {
  const id = node.id as AcornNode | undefined;
  if (isOrchestrationIdent(id) && !ctx.executeParamIdents.has(id)) report(id, id.name, "函数");
  checkShadowFunctionParams(node, ctx, report);
}

/** 变量声明的 shadow 面：绑定名 + 解构声明。 */
function checkShadowVariableDeclarator(node: AcornNode, ctx: AnalysisCtx, report: ShadowReport): void {
  const id = node.id as AcornNode | undefined;
  if (isOrchestrationIdent(id)) report(id, id.name, "变量");
  // 解构声明 `const { phase } = opts` 同样遮蔽（id = ObjectPattern）
  if (id == null || id.type !== "ObjectPattern") return;
  for (const prop of id.properties as AcornNode[]) {
    if (prop.type !== "Property") continue;
    const value = prop.value as AcornNode;
    if (isOrchestrationIdent(value)) report(value, value.name, "解构变量");
  }
}

/** R-F 节点检查分发表（键 = node.type；FunctionExpression 与箭头共用形参 handler）。 */
const SHADOW_NODE_CHECKS: Record<string, ShadowNodeCheck> = {
  FunctionDeclaration: checkShadowFunctionDeclaration,
  VariableDeclarator: checkShadowVariableDeclarator,
  FunctionExpression: checkShadowFunctionParams,
  ArrowFunctionExpression: checkShadowFunctionParams,
};

/** R-F：注入名 shadow 声明（函数名 / 变量绑定 / 形参 / 解构形参；execute 形参解构例外）。 */
export function checkRFNoShadow(ctx: AnalysisCtx): void {
  const report: ShadowReport = (node, name, kind): void => {
    if (ctx.shadowReported.has(name)) return;
    ctx.shadowReported.add(name);
    finding(ctx, "R-F", "error", node,
      `\`${name}\` 被声明为${kind}，遮蔽了注入的编排指令。`,
      `换一个名字（如 \`${name}Fn\`）；注入名只能直接调用。`);
  };
  const visit = (node: AcornNode): void => {
    SHADOW_NODE_CHECKS[node.type]?.(node, ctx, report);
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
export function checkRGHelperDisplayName(ctx: AnalysisCtx): void {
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
