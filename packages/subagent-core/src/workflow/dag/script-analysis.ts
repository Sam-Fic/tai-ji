/**
 * Workflow 静态 DAG 方言分析器（一次 acorn 解析，parser 与规则检测的共同供源）。
 *
 * 自 24aa44a52~1 的 shared/script-analysis.ts 恢复并适配 workflow2 方言：
 * - 派发点三类：agent 直呼 / effect 直呼 / 派发 helper 调用点（workflow2 无
 *   parallel()/pipeline()/.ask——并发用 Promise.all 表达，由 parser 直接收集）；
 * - helper 判定 = 具名函数（含 const 箭头）自身体内含非构造点直呼 agent/effect，或自身体内
 *   调用已判定 helper（不动点传递闭包——委托链上的外层 helper 调用点同样承载派发）；
 *   helper 体内的直呼与内层 helper 调用 = 实现点，由最外层 helper 调用点承载（与 parser
 *   边判定同一收口）；
 * - phase 字面量首现序登记（R-B 放行的字面量）。
 *
 * 判定口径：名字级、不模拟执行。R-F（禁 shadow）使名字级分析精确到作用域。
 * 动态形态不是「尽力识别」，而是 R-A/R-F 显式拒绝——方言外写法 parser 报
 * `unsupported` 显式失败，不静默错图。
 */

import * as acorn from "acorn";
import { parseResourceMeta } from "../../shared/meta-parser.ts";
import {
  type AcornNode,
  type AnalysisCtx,
  type DialectFinding,
  type DialectRuleId,
  type DispatchSite,
  childNodes,
  isAnyFunction,
  isCallOf,
  literalStringOf,
} from "./dialect-ast.ts";
import {
  checkRABareCalleeOnly,
  checkRBPhaseLiteral,
  checkRFNoShadow,
  checkRGHelperDisplayName,
} from "./dialect-rules.ts";

export {
  ORCHESTRATION_NAMES,
  childNodes,
  finding,
  isAnyFunction,
  isCallOf,
  literalStringOf,
} from "./dialect-ast.ts";
export type {
  AcornNode,
  AnalysisCtx,
  DialectFinding,
  DialectRuleId,
  DispatchSite,
} from "./dialect-ast.ts";

export interface WorkflowScriptAnalysis { // oe-exempt:20261230:framework:workflow-dag 静态蓝图方言分析契约（lint 与 parser 双消费的数据形状）
  dispatchSites: DispatchSite[];
  /** phase("lit") 直呼的字面量首现序（R-B 违规调用不入列——不 sound 的名字不登记）。 */
  phaseLiterals: string[];
  /** @pi-meta 的 phases 声明（作者声明的分区序骨架；无 meta 块则缺席）。 */
  metaPhases?: string[];
  /** 派发 helper 名集合（parser 的 kind 标注用）。 */
  dispatchHelperNames: string[];
  findings: DialectFinding[];
  /** 存在 error 级 finding——parser 据此返回 unsupported。 */
  unsupported: boolean;
}

export type WorkflowScriptAnalysisResult = // oe-exempt:20261230:framework:workflow-dag 静态蓝图方言分析契约（parse_failed 错误臂判别联合）
  | { ok: true; analysis: WorkflowScriptAnalysis }
  | { ok: false; code: "parse_failed"; message: string };

// ── 方言规则表（唯一登记处；新增规则 = 在此追加条目 + 对应检测函数）──

export interface DialectRule { // oe-exempt:20261230:framework:workflow-dag 静态蓝图方言规则表条目（数据形状非抽象接口）
  id: DialectRuleId;
  severity: "error" | "warning";
  /** 一句话说明（人读展示用）。 */
  summary: string;
}

/**
 * 规则清单（id ↔ 判据的机器落点在各 check 函数，实现于 dialect-rules.ts）：
 * - R-A：注入名只许作裸 callee——作值传递 / 简写属性 / computed 成员即「派发对 DAG
 *   不可见」，error。
 * - R-B：`phase()` 实参恒为字符串字面量（含零表达式模板）；零参 error——动态分区名
 *   使静态分区清单不 sound。
 * - R-F：禁止对注入名做 shadow 声明（函数名 / 形参 / 变量绑定 / 解构形参）——使名字级
 *   分析 = 作用域级精确，是 R-A 名字判定的前提。
 * - R-G：派发 helper 调用点第一实参既非字面量/模板也非标识符/对象时，节点显示名将记
 *   `*`——warning 提示（不阻断）。
 */
export const WORKFLOW_DIALECT_RULES: readonly DialectRule[] = [ // oe-exempt:20261230:framework:workflow-dag 方言规则 id 词表登记处（dialect-rules.ts 判据函数族的登记表，数据表非可执行导出）
  { id: "R-A", severity: "error", summary: "agent/effect/phase 只能作为调用指令使用（裸调用），不能当作值传递、赋值或对象属性" },
  { id: "R-B", severity: "error", summary: "phase() 的实参必须是字符串字面量（写死的名字），不能用变量或表达式" },
  { id: "R-F", severity: "error", summary: "禁止声明名为 agent/effect/phase 的函数、参数或变量（防止遮蔽注入的编排指令）" },
  { id: "R-G", severity: "warning", summary: "派发 helper 的第一个参数建议用字符串字面量、模板串、变量名或对象，否则图上节点将显示为匿名" },
];

/** 遍历函数「自身函数体」但跳过嵌套函数子树（helper 判定语义：实现点归最内层 helper）。 */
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

/** 函数节点是否为「派发 helper」：自身函数体（不含嵌套函数）含直呼 agent/effect。 */
function isDispatchHelper(fnNode: AcornNode): boolean {
  let has = false;
  forEachOwnNode(fnNode, (n) => {
    if (isCallOf(n, "agent") || isCallOf(n, "effect")) has = true;
  });
  return has;
}

/** 自身函数体（不含嵌套函数）内是否调用了当前已判定的派发 helper（委托链一步判定）。 */
function callsKnownDispatchHelper(fnNode: AcornNode, helpers: ReadonlyMap<string, AcornNode>): boolean {
  let has = false;
  forEachOwnNode(fnNode, (n) => {
    if (has || n.type !== "CallExpression") return;
    const callee = n.callee as AcornNode;
    const name = callee.type === "Identifier" && typeof callee.name === "string" ? callee.name : undefined;
    if (name != null && helpers.has(name)) has = true;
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

// ── 主遍历：派发点 / phase 字面量收集 ──

/** 具名直呼调用点的登记 handler（分发表条目；键 = callee.name）。 */
type NamedCallSiteCheck = (ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode) => void;

/** agent / effect / phase 的固定名分发表（派发 helper 名是动态集合，由 recordCallSites 兜底判定）。 */
const NAMED_CALL_SITE_CHECKS: Record<string, NamedCallSiteCheck> = {
  agent: recordDirectAgentSite,
  effect: recordEffectSite,
  phase: recordPhaseLiteral,
};

/**
 * 词法栈式遍历。`helperBodyStack` 维护「当前正处于哪些派发 helper 的体内」——
 * 栈非空时遇到的直呼 = helper 实现点，由 helper 调用点承载，不按词法位置收尾。
 * 进入函数节点：若是登记在册的 helper，压栈；退出时弹栈。
 */
function mainWalk(ctx: AnalysisCtx, helperBodyStack: AcornNode[], node: AcornNode): void {
  if (isAnyFunction(node)) {
    walkFunctionNode(ctx, helperBodyStack, node);
    return;
  }
  if (node.type === "CallExpression") recordCallSites(ctx, helperBodyStack, node);
  for (const child of childNodes(node)) mainWalk(ctx, helperBodyStack, child);
}

/** 函数节点分支：登记在册的 helper 进体前压栈 / 退出弹栈，子树继续经 mainWalk 遍历。 */
function walkFunctionNode(ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode): void {
  const pushed = ctx.helperFnNodes.has(node);
  if (pushed) stack.push(node);
  for (const child of childNodes(node)) mainWalk(ctx, stack, child);
  if (pushed) stack.pop();
}

/** CallExpression 分支：具名直呼查表分发 + 派发 helper 动态判定。 */
function recordCallSites(ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode): void {
  const callee = node.callee as AcornNode;
  const name = callee.type === "Identifier" && typeof callee.name === "string" ? callee.name : undefined;
  if (name != null) {
    const namedCheck = NAMED_CALL_SITE_CHECKS[name];
    if (namedCheck != null) namedCheck(ctx, stack, node);
    else if (ctx.dispatchHelpers.has(name) && stack.length === 0) recordHelperCallSite(ctx, node, callee);
  }
}

/** agent 直呼派发点（helper 体内 = 实现点，由 helper 调用点承载）。 */
function recordDirectAgentSite(ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode): void {
  if (stack.length !== 0) return;
  ctx.dispatchSites.push({
    kind: "direct",
    callNode: node,
    line: node.loc?.start.line ?? 0,
    column: ((node.callee as AcornNode).loc?.start.column ?? -1) + 1,
  });
}

/** effect 直呼派发点（节点名 = 第一实参字面量；helper 体内同 agent 语义）。 */
function recordEffectSite(ctx: AnalysisCtx, stack: AcornNode[], node: AcornNode): void {
  if (stack.length !== 0) return;
  ctx.dispatchSites.push({
    kind: "effect-direct",
    callNode: node,
    line: node.loc?.start.line ?? 0,
    column: ((node.callee as AcornNode).loc?.start.column ?? -1) + 1,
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

// ── 入口 ──

/**
 * workflow 脚本源码的统一 acorn 解析（与沙箱 static-check 同参数：两消费者同源同参数
 * 必然同树，坐标可对拍）。语法错误抛出（acorn 原生 SyntaxError 语义），由调用方决定
 * fail 形态。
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
    phaseLiterals: [],
    dispatchHelpers: new Map(),
    shadowReported: new Set<string>(),
    parents: buildParentMap(program),
    helperFnNodes: new Set<AcornNode>(),
  };

  // 预收集：派发 helper 不动点传递闭包。种子 = 具名 + 自身体（不含嵌套函数）含直呼
  // agent/effect；迭代扩张 = 自身体内调用已判定 helper 的具名函数（委托 helper 的调用点
  // 同样承载派发——实现点归并语义沿委托链上移到最外层调用点，见 MF 嵌套委托修正）。
  // 集合只增且有界（全脚本具名函数总量），自递归/互递归（仅互调、无直呼）不增长即停，
  // 天然收敛无死循环。嵌套函数各自独立判定。
  const namedFunctions = new Map<string, AcornNode>();
  const collectNamed = (node: AcornNode): void => {
    const named = namedFunctionOf(node);
    if (named != null && !namedFunctions.has(named.name)) namedFunctions.set(named.name, named.fn);
    for (const child of childNodes(node)) collectNamed(child);
  };
  collectNamed(program);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, fn] of namedFunctions) {
      if (ctx.dispatchHelpers.has(name)) continue;
      if (isDispatchHelper(fn) || callsKnownDispatchHelper(fn, ctx.dispatchHelpers)) {
        ctx.dispatchHelpers.set(name, fn);
        grew = true;
      }
    }
  }
  for (const fn of ctx.dispatchHelpers.values()) ctx.helperFnNodes.add(fn);

  // 主遍历：派发点 / phase 字面量
  const helperBodyStack: AcornNode[] = [];
  mainWalk(ctx, helperBodyStack, program);

  // 规则检测（消费收集产物与 AST）
  checkRABareCalleeOnly(ctx);
  checkRBPhaseLiteral(ctx);
  checkRFNoShadow(ctx);
  checkRGHelperDisplayName(ctx);

  const analysis: WorkflowScriptAnalysis = {
    dispatchSites: ctx.dispatchSites,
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
