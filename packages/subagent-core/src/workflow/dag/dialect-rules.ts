/**
 * Workflow 静态 DAG 方言规则检测函数族（R-A / R-B / R-F / R-G 的判据机器落点）。
 *
 * 自 24aa44a52~1 的 shared/script-analysis-rule-checks.ts 恢复并适配 workflow2：
 * - R-C（parallel/pipeline 实参形态）与 R-D（.ask 来历）随旧 API 退役——workflow2
 *   的并发 = Promise.all（静态可枚举，parser 直接收集为并行组，无需规则把关）；
 * - R-A 的注入名集合收窄为 agent / effect / phase；execute 形参解构例外移除
 *  （workflow2 脚本是 AsyncFunction 体，无 module.exports.execute 形态）。
 *
 * 规则 id ↔ 判据的登记处在 script-analysis.ts 的 WORKFLOW_DIALECT_RULES；lint 与
 * parser 经 analyzeWorkflowScript 统一消费，不直接 import 本文件。
 */

import {
  ORCHESTRATION_NAMES,
  type AcornNode,
  type AnalysisCtx,
  childNodes,
  finding,
  isCallOf,
  literalStringOf,
} from "./dialect-ast.ts";

/** Identifier 是否处于「非引用」位置：MemberExpression / Property 的非 computed key。 */
function isNonReferenceIdent(node: AcornNode, parent: AcornNode | undefined): boolean {
  if (parent == null) return false;
  if (parent.type === "MemberExpression" && (parent.property as AcornNode) === node && !((parent.computed as boolean) === true)) return true;
  if (parent.type === "Property" && (parent.key as AcornNode) === node && !((parent.computed as boolean) === true)) return true;
  return false;
}

// ── 规则检测函数（规则表逐条的消费端）──

/** R-A：注入名 Identifier 出现在非 callee、非属性名的位置 → error（派发对 DAG 不可见）。 */
export function checkRABareCalleeOnly(ctx: AnalysisCtx): void {
  const visit = (node: AcornNode): void => {
    if (node.type === "Identifier" && typeof node.name === "string" && ORCHESTRATION_NAMES.includes(node.name)) {
      const parent = ctx.parents.get(node);
      const isCallee = parent != null && parent.type === "CallExpression" && (parent.callee as AcornNode) === node;
      if (!isCallee && !isNonReferenceIdent(node, parent)) {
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

/** 注入名 Identifier 判定（R-F 各分支共用；类型守卫收窄 name 为 string）。 */
function isOrchestrationIdent(node: AcornNode | undefined): node is AcornNode & { name: string } {
  return node != null && node.type === "Identifier" && typeof node.name === "string" && ORCHESTRATION_NAMES.includes(node.name);
}

/** shadow 报告回调形态（同名去重与 finding 转发集中在 checkRFNoShadow 的 report）。 */
type ShadowReport = (node: AcornNode, name: string, kind: string) => void;

/** shadow 节点检查 handler（分发表条目；键 = node.type）。 */
type ShadowNodeCheck = (node: AcornNode, ctx: AnalysisCtx, report: ShadowReport) => void;

/** 形参 shadow（Identifier 形参 + 解构形参）——函数声明与函数表达式/箭头共用。 */
function checkShadowFunctionParams(node: AcornNode, ctx: AnalysisCtx, report: ShadowReport): void {
  for (const param of node.params as AcornNode[]) {
    if (isOrchestrationIdent(param)) report(param, param.name, "形参");
  }
  collectPatternInjectionIdentsShadow(node, ctx, report);
}

/** 函数声明的 shadow 面：函数名 + 形参段。 */
function checkShadowFunctionDeclaration(node: AcornNode, ctx: AnalysisCtx, report: ShadowReport): void {
  const id = node.id as AcornNode | undefined;
  if (isOrchestrationIdent(id)) report(id, id.name, "函数");
  checkShadowFunctionParams(node, ctx, report);
}

/** 变量声明的 shadow 面：绑定名 + 解构声明。 */
function checkShadowVariableDeclarator(node: AcornNode, _ctx: AnalysisCtx, report: ShadowReport): void {
  const id = node.id as AcornNode | undefined;
  if (isOrchestrationIdent(id)) report(id, id.name, "变量");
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

/** R-F：注入名 shadow 声明（函数名 / 变量绑定 / 形参 / 解构形参）——使名字级分析 = 作用域级精确。 */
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

/** 形参 ObjectPattern 中的注入名 → shadow。 */
function collectPatternInjectionIdentsShadow(fn: AcornNode, _ctx: AnalysisCtx, report: (n: AcornNode, name: string, kind: string) => void): void {
  const visit = (node: AcornNode): void => {
    if (node.type === "ObjectPattern") {
      for (const prop of node.properties as AcornNode[]) {
        if (prop.type !== "Property") continue;
        const value = prop.value as AcornNode;
        if (isOrchestrationIdent(value)) report(value, value.name, "解构形参");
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
        first.type === "Identifier" ||
        first.type === "ObjectExpression");
    if (!staticish) {
      finding(ctx, "R-G", "warning", site.callNode,
        "派发 helper 的第一个实参不是字面量/模板/变量名/对象，图上该节点将显示为匿名（`*`）。",
        "把显示名作为第一实参传入，如 dispatchReviewer(模板串, 其余参数)，或接受匿名显示。");
    }
  }
}
