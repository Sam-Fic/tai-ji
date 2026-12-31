/**
 * Workflow DAG 静态解析器（蓝图拓扑的「静」半边）。
 *
 * scriptSource（run 记录携带的脚本全文）→ WorkflowStaticDag 纯函数。
 * 入口经 analyzeWorkflowScript（封闭方言分析器，一次 acorn 解析）取事实，本文件只做
 * 消费与组装（作用域树与 phase 事实判定器在 dag-scope.ts）——不猜：词法猜 phase 与
 * 命运结算已整体退役，规则如下：
 *
 * - 节点 = 分析器 dispatchSites 逐一映射：direct → 'agent'、effect-direct → 'effect'、
 *   dispatch-helper-call → 内层目标 kind 策略（全 effect → 'effect'，含 agent → 'agent'，
 *   模板同族取内层真实名字——见 resolveHelperName）。id 内嵌调用点
 *   坐标 `agent-L<行>-C<列>` / `effect-L<行>-C<列>`（列 1-based，与 worker 栈帧
 *   dispatchChain 同基——运行时挂接的对拍锚）。'runtime' 为闭集兼容保留值，解析器不产
 *  （tier0 未命中实例由渲染层派生）。label/templateName 取实例名字段：agent 直呼取
 *   opts.name（step.name 的同源字段——老 run 名称匹配的锚），缺省回落 description/label；
 *   effect 取第一实参字面量；helper 调用点取第一实参（对象形态取 name/description/label）。
 *   templateName/matchPattern 保留仅供老 run legacy 匹配（现行挂接主通道 = dispatchChain
 *   事实字段）。workflow2 无 chained-ask / parallel() 直呼（并发 = Promise.all），
 *   旧机制随方言退役。
 * - phase 归属 sound-or-multi（不产 default 分区）：节点 phase 事实 = 静态可达 phase
 *   字面量集合（沿调用者链保守近似，判定器 phaseFacts）——能证单一 → single+[p]；证不了
 *   单一但集合非空 → multi+集合；调用点位于体内含 phase() 的循环内 → dynamic+集合；
 *   全链无 phase 上下文 → unphase+空集。节点的必选 phase 字段仅 single 携带真名，其余落
 *   WORKFLOW_DAG_DEFAULT_PHASE 作 legacy 展示桶（分区清单恒不含它）。
 * - 边（宁缺勿错）：只产 sequence / conditional / dataflow，且仅当两端节点同一函数作用域、
 *   phaseCertainty 为 'single' 或 'unphase'、均不在循环携带上下文内。循环体内的派发点只入图
 *   不产跨点边（循环携带 phase 无法静态定序——循环内多次调用同一调用点仍是一个节点，运行
 *   多次只增加挂接的实例）；互斥分支（if/三元两臂）之间不产边；进入分支臂首点连 conditional
 *   （then 谓词 = test 原文，else 谓词 = `!(test)`；无 else 分支补 pre→join 的 `!(test)` 跳过边），
 *   分支语句结束后第一个可达下游收各非终止臂尾的 sequence；return/throw 终止语句（含两臂
 *   均终止的 if）后不产 sequence。dataflow 为名字级绑定追踪（await 派发点 / await 并行聚合
 *   的变量绑定被同作用域下游实参引用）。
 * - parallelGroups：`Promise.all` / `Promise.allSettled` 第一实参子树内的派发点节点集合
 *   （语法事实，与 phase 无关）——并行组成员间不产相邻边，组外多对多连接由渲染层收编为汇流总线。
 * - 分区清单：@pi-meta 的 metaPhases 声明序为骨架，phase() 字面量首现序补尾。
 * - 零派发点脚本（纯门禁）→ nodes 空数组（渲染层空画布，不报错）。
 * - 三分支错误边界：acorn 语法错 → parse_failed；方言 error（analysis.unsupported）
 *   → unsupported（findings 摘要随行，不产半个 DAG）；组装期内部异常 → parse_failed。
 *
 * 类型单源：节点/边/分区/蓝图契约在 @zhushanwen/extension-protocol/workflow-contract
 * （core 与 renderer 双侧消费，禁止两处手写重复类型）；本包生产依赖它（非 devDep），
 * 编译期等值由 import 直接保证。
 */

import * as acorn from "acorn";
import { analyzeWorkflowScript, type AcornNode, type DispatchSite, type WorkflowScriptAnalysis } from "./script-analysis.ts";
import { WORKFLOW_DAG_DEFAULT_PHASE, WORKFLOW_DAG_VAR_MARKER, type WorkflowDagEdge, type WorkflowDagEdgeKind, type WorkflowDagNode, type WorkflowDagPhase, type WorkflowStaticDag } from "@zhushanwen/extension-protocol/workflow-contract";
import {
  buildScopeTree,
  childNodes,
  collectCallSites,
  inLoopContext,
  isAnyFunction,
  isGlobalCall,
  isParallelAggregateCall,
  isTerminatingStmt,
  literalStringOf,
  phaseFacts,
  scopeAt,
  spanContains,
  type DagBranchFrame,
  type DagScope,
  type DagSiteNode,
} from "./dag-scope.ts";

// ── 解析期常量 ──────────────────────────────────────────────

/** ObjectExpression 中 display name 的候选键（优先序：name 是 step.name 同源字段）。 */
const NAME_PROP_KEYS = ["name", "description", "label"] as const;

/** 谓词原文切片的截断上限（DAG 边上标注的可读性上界，非语义边界）。 */
const PREDICATE_SNIPPET_MAX_LENGTH = 120;

/** 解析结果（parse_failed / unsupported 错误臂的码源）。 */
export type WorkflowDagParseResult = // oe-exempt:20261230:framework:workflow-dag 静态蓝图解析器产物判别联合（错误边界契约，非抽象接口）
  | { ok: true; dag: WorkflowStaticDag }
  | { ok: false; code: "parse_failed"; message: string }
  | {
      ok: false;
      code: "unsupported";
      message: string;
      findings: Array<{ ruleId: string; severity: "error" | "warning"; line: number; message: string }>;
    };

// ── 最小 AST 形态工具 ──

/** ObjectExpression 中 key 为普通标识符/字符串字面量的属性值节点。 */
function objectPropValue(obj: AcornNode, keys: readonly string[]): AcornNode | undefined {
  for (const prop of obj.properties as AcornNode[]) {
    if (prop.type !== "Property" || (prop.computed as boolean) === true) continue;
    const k = prop.key as AcornNode;
    const keyText = k.type === "Identifier" ? (k.name as string) : k.type === "Literal" ? (k.value as unknown) : undefined;
    if (typeof keyText === "string" && keys.includes(keyText)) return prop.value as AcornNode;
  }
  return undefined;
}

/** 正则字面量转义（防实例名含 `+`/`(` 等字符时误匹配）。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 源码切片（谓词原文），超长截断。 */
function sourceSlice(source: string, node: AcornNode, max = PREDICATE_SNIPPET_MAX_LENGTH): string {
  const text = source.slice(node.start, node.end);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * 名字表达式 → 模板形态（templateName + 锚定 matchPattern）。
 * 字面段原样、变量段 `${…}`（正则 `.*`）、非静态表达式整段 `*`（正则 `.*`）。
 */
function extractNameTemplate(_source: string, expr: AcornNode | undefined): { template: string; pattern: string } {
  const segments: Array<{ text: string; literal: boolean }> = [];
  const pushLiteral = (text: string): void => {
    segments.push({ text, literal: true });
  };
  const pushWildcard = (): void => {
    const last = segments[segments.length - 1];
    if (last === undefined || last.literal) segments.push({ text: "", literal: false });
  };

  const visit = (node: AcornNode): void => {
    const str = literalStringOf(node);
    if (str !== undefined) {
      pushLiteral(str);
      return;
    }
    if (node.type === "TemplateLiteral") {
      const quasis = node.quasis as AcornNode[];
      const exprs = node.expressions as AcornNode[];
      for (let i = 0; i < quasis.length; i++) {
        const cooked = (quasis[i]?.value as { cooked?: unknown } | undefined)?.cooked;
        if (typeof cooked === "string" && cooked.length > 0) pushLiteral(cooked);
        if (i < exprs.length) pushWildcard();
      }
      return;
    }
    if (node.type === "BinaryExpression" && node.operator === "+") {
      // 二元拼接链按源码序展平（left 先于 right）
      visit(node.left as AcornNode);
      visit(node.right as AcornNode);
      return;
    }
    pushWildcard();
  };

  if (expr == null) {
    // 名字表达式缺省或非静态可提取 → 整段通配；锚定形态与表达式分支一致
    return { template: "*", pattern: "^.*$" };
  }
  visit(expr);
  let template = "";
  let pattern = "";
  for (const seg of segments) {
    if (seg.literal) {
      template += seg.text;
      pattern += escapeRegExp(seg.text);
    } else {
      template += WORKFLOW_DAG_VAR_MARKER;
      pattern += ".*";
    }
  }
  if (!segments.some((s) => s.literal)) template = "*";
  return { template, pattern: `^${pattern}$` };
}

// ── 节点与名字解析 ────────────────────────────────────────────

/** 调用点实参子树的 Identifier 引用扫描（排除 non-computed 成员属性与对象 key）。 */
function collectIdentifierRefs(node: AcornNode, out: Set<string>): void {
  for (const child of childNodes(node)) {
    if (child.type === "Identifier") {
      if (typeof child.name === "string") out.add(child.name);
      continue;
    }
    if (
      (child.type === "MemberExpression" && !(child.computed as boolean)) ||
      (child.type === "Property" && !(child.computed as boolean))
    ) {
      for (const grandchild of childNodes(child)) {
        if (grandchild !== child.property && grandchild !== child.key) {
          if (grandchild.type === "Identifier") {
            if (typeof grandchild.name === "string") out.add(grandchild.name);
          } else {
            collectIdentifierRefs(grandchild, out);
          }
        }
      }
      continue;
    }
    collectIdentifierRefs(child, out);
  }
}

/** 名字表达式 → 源文本形态显示名（字面量去引号，模板保留原文；缺省 = `*`）。 */
function nameTextOf(source: string, expr: AcornNode | undefined): string {
  if (expr === undefined) return "*";
  return literalStringOf(expr) ?? source.slice(expr.start, expr.end);
}

/**
 * helper 内层派发目标收集（agent/effect 直呼；委托调用沿已判定 helper 集递归展开——嵌套
 * 委托的派发事实归并到最外层调用点，环防御 = 已展开 helper 名集一次性展开）。名字表达式
 * 逐层代入形参实参；agent 直呼缺 opts.name / effect 直呼缺第一实参记 nameExpr undefined
 * （模板不可静态确定的显式形态，由调用方降级）。
 */
interface InnerDispatchTarget { // oe-exempt:20261230:framework:workflow-dag 解析器中间记录（helper 内层派发目标，纯数据形状）
  kind: "agent" | "effect";
  /** 名字表达式（形参已代入）；undefined = 名字缺失（模板不可静态确定）。 */
  nameExpr?: AcornNode;
}

/** agent/effect 直呼派发目标收集（缺名字实参记 nameExpr undefined，模板不可静态确定）。 */
function directDispatchTarget(n: AcornNode, params: ReadonlyMap<string, AcornNode>): InnerDispatchTarget | undefined {
  if (isGlobalCall(n, "agent")) {
    const first = (n.arguments as AcornNode[])[0];
    const nameNode = first != null && first.type === "ObjectExpression" ? objectPropValue(first, ["name"]) : undefined;
    return { kind: "agent", ...(nameNode !== undefined ? { nameExpr: substituteParamRefs(nameNode, params) } : {}) };
  }
  if (isGlobalCall(n, "effect")) {
    const nameNode = (n.arguments as AcornNode[])[0];
    return { kind: "effect", ...(nameNode !== undefined ? { nameExpr: substituteParamRefs(nameNode, params) } : {}) };
  }
  return undefined;
}

/**
 * 委托调用展开（嵌套委托的派发事实归并到最外层调用点；环防御 = 已展开 helper 名集
 * 一次性展开）。名字表达式逐层代入形参实参。
 */
function expandDelegatedCall(
  call: AcornNode,
  params: ReadonlyMap<string, AcornNode>,
  dispatchHelpers: ReadonlyMap<string, AcornNode>,
  visited: ReadonlySet<string>,
  out: InnerDispatchTarget[],
): void {
  const callee = call.callee as AcornNode;
  const calleeName = callee.type === "Identifier" && typeof callee.name === "string" ? callee.name : undefined;
  if (calleeName == null || !dispatchHelpers.has(calleeName) || visited.has(calleeName)) return;
  const innerFn = dispatchHelpers.get(calleeName) as AcornNode;
  const innerParams = paramSubstitutions(innerFn, call);
  const composed = new Map<string, AcornNode>();
  for (const [param, argExpr] of innerParams) composed.set(param, substituteParamRefs(argExpr, params));
  const nextVisited = new Set(visited);
  nextVisited.add(calleeName);
  out.push(...collectInnerDispatchTargets(innerFn, composed, dispatchHelpers, nextVisited));
}

function collectInnerDispatchTargets(
  fnNode: AcornNode,
  params: ReadonlyMap<string, AcornNode>,
  dispatchHelpers: ReadonlyMap<string, AcornNode>,
  visited: ReadonlySet<string>,
): InnerDispatchTarget[] {
  const out: InnerDispatchTarget[] = [];
  const body = fnNode.body as AcornNode | undefined;
  if (body == null) return out;
  const walk = (n: AcornNode): void => {
    if (isAnyFunction(n)) return;
    const direct = directDispatchTarget(n, params);
    if (direct !== undefined) {
      out.push(direct);
    } else if (n.type === "CallExpression") {
      expandDelegatedCall(n, params, dispatchHelpers, visited, out);
    }
    for (const child of childNodes(n)) walk(child);
  };
  walk(body);
  return out;
}

/** 调用点实参 → helper 形参名映射（Identifier 形参取实参，AssignmentPattern 缺省取默认表达式）。 */
function paramSubstitutions(fnNode: AcornNode, callNode: AcornNode): Map<string, AcornNode> {
  const map = new Map<string, AcornNode>();
  const params = fnNode.params as AcornNode[];
  const args = callNode.arguments as AcornNode[];
  params.forEach((param, i) => {
    const arg = args[i];
    if (param.type === "Identifier" && typeof param.name === "string" && arg !== undefined) {
      map.set(param.name, arg);
    } else if (param.type === "AssignmentPattern") {
      const left = param.left as AcornNode;
      const right = param.right as AcornNode;
      if (left.type === "Identifier" && typeof left.name === "string") map.set(left.name, arg ?? right);
    }
  });
  return map;
}

/** 名字表达式中形参标识符静态代入（只展开 Identifier / 模板 expressions / `+` 两侧，不改原 AST）。 */
function substituteParamRefs(expr: AcornNode, params: ReadonlyMap<string, AcornNode>): AcornNode {
  if (expr.type === "Identifier" && typeof expr.name === "string") {
    return params.get(expr.name) ?? expr;
  }
  if (expr.type === "TemplateLiteral") {
    return { ...expr, expressions: (expr.expressions as AcornNode[]).map((e) => substituteParamRefs(e, params)) };
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    return {
      ...expr,
      left: substituteParamRefs(expr.left as AcornNode, params),
      right: substituteParamRefs(expr.right as AcornNode, params),
    };
  }
  return expr;
}

/**
 * dispatch-helper-call 名字与 kind 解析：运行时 step.name = helper 内层派发目标的名字
 * （agent = opts.name / effect = 第一实参，各与运行时同源），不是 helper 调用点第一实参
 * ——故 matchPattern 必须与内层名字模板同源（Bun 无 dispatchChain 时 legacy 匹配唯一
 * 依据）。kind 策略（混合 agent/effect 内层的确定性裁决，不 fail-fast 不产半错图）：
 * 内层全 effect → 'effect'（节点与实例 kind 同族，legacy 名称匹配可用）；含 agent →
 * 'agent'，模板取 agent 族（effect 实例 legacy 落派生桶如实呈现；tier0 dispatchChain
 * 按帧坐标挂接不受 kind 影响）。名字缺失 / 模板不一致时 matchPattern 置空串：legacy
 * 匹配器对空串跳过名称匹配（绝不 `new RegExp("")` 匹配一切），实例落运行时/legacy 派生
 * 桶如实呈现——kind 仍按内层目标如实标注。
 */
interface SiteNameResolution { // oe-exempt:20261230:framework:workflow-dag 解析器中间记录（派发点名字解析产物，纯数据形状）
  label: string;
  templateName: string;
  matchPattern: string;
  /** 节点 kind（direct 由调用点形态决定；helper 调用点由内层目标 kind 策略决定）。 */
  kind: "agent" | "effect";
}

function resolveHelperName(
  source: string,
  site: DispatchSite,
  dispatchHelpers: ReadonlyMap<string, AcornNode>,
): SiteNameResolution {
  const callee = site.callNode.callee as AcornNode;
  const calleeName = callee.type === "Identifier" && typeof callee.name === "string" ? callee.name : "";
  const fallbackLabel = calleeName || "*";
  const undetermined = (kind: "agent" | "effect"): SiteNameResolution => ({ label: fallbackLabel, templateName: "*", matchPattern: "", kind });
  const fn = calleeName !== "" ? dispatchHelpers.get(calleeName) : undefined;
  if (fn === undefined) return undetermined("agent");
  const params = paramSubstitutions(fn, site.callNode);
  const targets = collectInnerDispatchTargets(fn, params, dispatchHelpers, new Set([calleeName]));
  if (targets.length === 0) return undetermined("agent");
  const kind: "agent" | "effect" = targets.every((t) => t.kind === "effect") ? "effect" : "agent";
  const family = kind === "effect" ? targets : targets.filter((t) => t.kind === "agent");
  if (family.some((t) => t.nameExpr === undefined)) return undetermined(kind);
  const compiled = family.map((t) => extractNameTemplate(source, t.nameExpr as AcornNode));
  const firstCompiled = compiled[0] as { template: string; pattern: string };
  if (!compiled.every((c) => c.pattern === firstCompiled.pattern)) return undetermined(kind);
  const label = firstCompiled.template !== "*" ? firstCompiled.template : fallbackLabel;
  return { label, templateName: firstCompiled.template, matchPattern: firstCompiled.pattern, kind };
}

/**
 * 派发点名字解析（label + legacy 模板 + kind）。
 * - direct（agent）：opts.name / description / label 属性表达式，kind 'agent'；
 * - effect-direct：第一实参（名字字面量，运行时 String(name) 同源），kind 'effect'；
 * - dispatch-helper-call：内层派发目标名字模板 + 内层 kind 策略（见 resolveHelperName）。
 */
function resolveSiteName(
  source: string,
  site: DispatchSite,
  dispatchHelpers: ReadonlyMap<string, AcornNode>,
): SiteNameResolution {
  if (site.kind === "dispatch-helper-call") return resolveHelperName(source, site, dispatchHelpers);
  const kind: "agent" | "effect" = site.kind === "effect-direct" ? "effect" : "agent";
  const args = site.callNode.arguments as AcornNode[];
  const first = args[0];
  const second = args[1];
  let nameExpr: AcornNode | undefined;
  if (site.kind === "effect-direct") {
    nameExpr = first;
  } else if (first != null && first.type === "ObjectExpression") {
    nameExpr = objectPropValue(first, NAME_PROP_KEYS);
  } else if (second != null && second.type === "ObjectExpression") {
    nameExpr = objectPropValue(second, NAME_PROP_KEYS);
  }
  if (nameExpr === undefined) return { label: "*", templateName: "*", matchPattern: "^.*$", kind };
  const text = nameTextOf(source, nameExpr);
  const compiled = extractNameTemplate(source, nameExpr);
  return { label: text, templateName: compiled.template, matchPattern: compiled.pattern, kind };
}

/** 节点 id（调用点坐标内嵌——agent 与 effect 前缀分键空间，帧坐标二元组唯一索引；前缀随派发目标 kind：helper 调用点 = 内层目标 kind 策略）。 */
function nodeIdOf(site: DispatchSite, kind: "agent" | "effect"): string {
  const prefix = kind === "effect" ? "effect" : "agent";
  return `${prefix}-L${site.line}-C${site.column}`;
}

// ── 分支帧与边产出 ───────────────────────────────────────────

interface BranchHit { // oe-exempt:20261230:framework:workflow-dag 解析器帧类型——分支帧命中记录（数据形状，非抽象接口）
  frame: DagBranchFrame;
  arm: "then" | "else";
}

/** 包含 pos 的分支帧链（外 → 内：span 大者在前；pos 落在谓词内不命中——谓词内无派发点）。 */
function branchChainAt(scope: DagScope, pos: number): BranchHit[] {
  const chain: BranchHit[] = [];
  for (const frame of scope.branches) {
    if (!spanContains(frame.start, frame.end, pos)) continue;
    if (spanContains(frame.thenStart, frame.thenEnd, pos)) chain.push({ frame, arm: "then" });
    else if (frame.elseStart !== undefined && frame.elseEnd !== undefined && spanContains(frame.elseStart, frame.elseEnd, pos)) {
      chain.push({ frame, arm: "else" });
    }
  }
  return chain.sort((a, b) => (b.frame.end - b.frame.start) - (a.frame.end - a.frame.start));
}

interface EdgeCandidate { // oe-exempt:20261230:framework:workflow-dag 解析器帧类型——边候选记录（数据形状，非抽象接口）
  from: string;
  to: string;
  kind: WorkflowDagEdgeKind;
  predicate?: string;
}

/** 候选边去重：同一 (from,to) 优先级 dataflow > conditional > sequence。 */
function dedupeEdges(candidates: EdgeCandidate[]): EdgeCandidate[] {
  const byPair = new Map<string, EdgeCandidate>();
  const priority: Record<EdgeCandidate["kind"], number> = { sequence: 0, conditional: 1, dataflow: 2 };
  for (const candidate of candidates) {
    const key = `${candidate.from}\u0000${candidate.to}`;
    const existing = byPair.get(key);
    if (existing === undefined || priority[candidate.kind] > priority[existing.kind]) byPair.set(key, candidate);
  }
  return [...byPair.values()];
}

/** span 键（同源文本同配置的两次解析节点 span 一致——分析器产物与本地 re-parse AST 的跨树匹配键）。 */
const spanKey = (node: AcornNode): string => `${node.start}:${node.end}`;

/** span 内全部派发点（源码序——并行组成员/绑定成员收集；跨树按 span 键匹配）。 */
function siteCallNodesInSpan(spanNode: AcornNode, siteBySpan: Map<string, DagSiteNode>): DagSiteNode[] {
  const out: DagSiteNode[] = [];
  const visit = (node: AcornNode): void => {
    const hit = siteBySpan.get(spanKey(node));
    if (hit !== undefined) {
      out.push(hit);
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(spanNode);
  return out;
}

/** VariableDeclarator 绑定名集合（Identifier 单名或 ArrayPattern 按序元素）。 */
function declaratorNames(idNode: AcornNode | undefined): { kind: "single"; name: string } | { kind: "array"; names: string[] } | undefined {
  if (idNode == null) return undefined;
  if (idNode.type === "Identifier" && typeof idNode.name === "string") return { kind: "single", name: idNode.name };
  if (idNode.type === "ArrayPattern") {
    const names: string[] = [];
    for (const el of idNode.elements as AcornNode[]) {
      if (el !== null && el.type === "Identifier" && typeof el.name === "string") names.push(el.name);
    }
    return { kind: "array", names };
  }
  return undefined;
}

/** 作用域树全节点收集（先根序——顶层在前）。 */
function allScopes(root: DagScope): DagScope[] {
  const out: DagScope[] = [];
  const visit = (scope: DagScope): void => {
    out.push(scope);
    for (const child of scope.children) visit(child);
  };
  visit(root);
  return out;
}

// ── DAG 组装 ────────────────────────────────────────────────

/**
 * 分区清单：metaPhases 声明序为骨架，phaseLiterals 首现序补尾（meta 缺席 → 全量字面量）。
 * rank 是分区序查询（未登记名字排最后——排序稳定键）。
 */
function buildPhaseIndex(analysis: WorkflowScriptAnalysis): { phases: WorkflowDagPhase[]; rank: (name: string) => number } {
  const phaseOrder = new Map<string, number>();
  for (const name of analysis.metaPhases ?? []) if (!phaseOrder.has(name)) phaseOrder.set(name, phaseOrder.size);
  for (const name of analysis.phaseLiterals) if (!phaseOrder.has(name)) phaseOrder.set(name, phaseOrder.size);
  const phases: WorkflowDagPhase[] = [...phaseOrder.entries()].map(([name, order]) => ({ name, order }));
  return { phases, rank: (name: string): number => phaseOrder.get(name) ?? Number.MAX_SAFE_INTEGER };
}

/** phase 归属确定性判定（空集 → unphase；循环携带 → dynamic；条件分支合并或集合多元素 → multi；唯一且无分支不确定 → single）。 */
function phaseCertaintyOf(sortedPhases: string[], dynamic: boolean, conditionalMulti: boolean): NonNullable<WorkflowDagNode["phaseCertainty"]> {
  if (sortedPhases.length === 0) return "unphase";
  if (dynamic) return "dynamic";
  if (!conditionalMulti && sortedPhases.length === 1) return "single";
  return "multi";
}

/** legacy 展示桶：single 携带真名，其余落缺省分区（分区清单不含 default——sound-or-multi）。 */
function legacyPhaseBucket(sortedPhases: string[], certainty: NonNullable<WorkflowDagNode["phaseCertainty"]>): string {
  return certainty === "single" ? (sortedPhases[0] as string) : WORKFLOW_DAG_DEFAULT_PHASE;
}

/**
 * 派发点登记按 span 键索引（分析器产物与本文件 re-parse AST 是两棵树，节点引用不
 * 共享——同源文本同配置解析节点 span 一致，跨树匹配以 span 为键）。
 * 产出节点清单 + 所在 scope 的 sites 回填 + span 键索引；结尾按源码序排各 scope 的 sites。
 */
function registerDispatchNodes(
  source: string,
  analysis: WorkflowScriptAnalysis,
  helperFns: ReadonlyMap<string, AcornNode>,
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  phaseRank: (name: string) => number,
): { nodes: WorkflowDagNode[]; siteBySpan: Map<string, DagSiteNode> } {
  const siteBySpan = new Map<string, DagSiteNode>();
  const nodes: WorkflowDagNode[] = [];
  for (const site of analysis.dispatchSites) {
    const scope = scopeAt(root, site.callNode.start);
    const name = resolveSiteName(source, site, helperFns);
    const facts = phaseFacts(root, callSites, scope, site.callNode.start, 0);
    const sortedPhases = [...facts.phases].sort((a, b) => phaseRank(a) - phaseRank(b));
    const certainty = phaseCertaintyOf(sortedPhases, facts.dynamic, facts.multi);
    const node: WorkflowDagNode = {
      id: nodeIdOf(site, name.kind),
      kind: name.kind,
      templateName: name.templateName,
      matchPattern: name.matchPattern,
      phase: legacyPhaseBucket(sortedPhases, certainty),
      line: site.line,
      col: site.column,
      label: name.label,
      phaseCertainty: certainty,
      possiblePhases: sortedPhases,
    };
    nodes.push(node);
    const siteNode: DagSiteNode = { node, callNode: site.callNode, scope, start: site.callNode.start };
    scope.sites.push(siteNode);
    siteBySpan.set(spanKey(site.callNode), siteNode);
  }
  for (const scope of allScopes(root)) scope.sites.sort((a, b) => a.start - b.start);
  return { nodes, siteBySpan };
}

/**
 * 绑定声明 init → 承载的派发点节点 id 集：await 派发点 / await Promise.all 展开 /
 * 直呼派发点；无可追踪绑定 = undefined。
 */
function bindingTargetIds(init: AcornNode, siteBySpan: Map<string, DagSiteNode>): string[] | undefined {
  if (init.type !== "AwaitExpression") {
    const direct = siteBySpan.get(spanKey(init));
    return direct !== undefined ? [direct.node.id] : undefined;
  }
  const arg = init.argument as AcornNode;
  const direct = siteBySpan.get(spanKey(arg));
  if (direct !== undefined) return [direct.node.id];
  if (isParallelAggregateCall(arg)) {
    return siteCallNodesInSpan(arg, siteBySpan).map((call) => call.node.id);
  }
  return undefined;
}

/** 绑定名 → 节点 id 集登记（单名整集；数组解构按位一一对应，缺位跳过；空集不登记）。 */
function applyBindingIds(
  scope: DagScope,
  binding: { kind: "single"; name: string } | { kind: "array"; names: string[] },
  ids: string[],
): void {
  const cleaned = ids.filter((id) => id !== "");
  if (cleaned.length === 0) return;
  if (binding.kind === "single") scope.bindings.set(binding.name, cleaned);
  else binding.names.forEach((name, i) => { if (cleaned[i] !== undefined) scope.bindings.set(name, [cleaned[i] as string]); });
}

/**
 * 变量绑定登记（dataflow 边源）：await 派发点 / await Promise.all 的绑定，
 * 登记在绑定声明所在作用域（消费点只对同作用域绑定产 dataflow 边——跨函数保守不产）。
 */
function registerBindingsInScope(scope: DagScope, topLevelBody: AcornNode, siteBySpan: Map<string, DagSiteNode>): void {
  const body = (scope.fn?.body as AcornNode | undefined) ?? topLevelBody;
  const walk = (node: AcornNode): void => {
    if (node !== body && isAnyFunction(node)) return;
    if (node.type === "VariableDeclarator") {
      const init = node.init as AcornNode | undefined;
      const binding = declaratorNames(node.id as AcornNode | undefined);
      if (init != null && binding !== undefined) {
        const ids = bindingTargetIds(init, siteBySpan);
        if (ids !== undefined) applyBindingIds(scope, binding, ids);
      }
    }
    for (const child of childNodes(node)) walk(child);
  };
  walk(body);
}

/**
 * 并行组：`Promise.all` / `Promise.allSettled` 第一实参子树内的派发点（语法事实，与 phase 无关）；
 * span 同时用于相邻对过滤——并行成员间无顺序语义，不产 sequence 边。
 */
function collectParallelGroups(program: AcornNode, siteBySpan: Map<string, DagSiteNode>): {
  parallelSpans: Array<{ start: number; end: number }>;
  parallelGroups: string[][];
} {
  const parallelSpans: Array<{ start: number; end: number }> = [];
  const parallelGroups: string[][] = [];
  const visit = (node: AcornNode): void => {
    if (isParallelAggregateCall(node)) {
      parallelSpans.push({ start: node.start, end: node.end });
      const arg = (node.arguments as AcornNode[])[0];
      if (arg != null) {
        const memberIds = siteCallNodesInSpan(arg, siteBySpan).map((call) => call.node.id);
        if (memberIds.length > 0) parallelGroups.push(memberIds);
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  return { parallelSpans, parallelGroups };
}

/** 两派发点同落一个 Promise.all span 内（并行成员对互为并发，不产相邻边）。 */
function inSameParallelSpan(parallelSpans: Array<{ start: number; end: number }>, posA: number, posB: number): boolean {
  return parallelSpans.some((s) => spanContains(s.start, s.end, posA) && spanContains(s.start, s.end, posB));
}

/** 两位置是否落在共享分支帧的不同互斥臂内（各自外 → 内分支链比对帧引用）。 */
function isMutuallyExclusiveSites(scope: DagScope, posA: number, posB: number): boolean {
  const chainA = branchChainAt(scope, posA);
  for (const hit of branchChainAt(scope, posB)) {
    const other = chainA.find((h) => h.frame === hit.frame);
    if (other !== undefined && other.arm !== hit.arm) return true;
  }
  return false;
}

function truncatePredicate(text: string): string {
  return text.length > PREDICATE_SNIPPET_MAX_LENGTH ? `${text.slice(0, PREDICATE_SNIPPET_MAX_LENGTH - 1)}…` : text;
}

function combinePredicate(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined || a === "") return b;
  if (b === undefined || b === "") return a;
  return truncatePredicate(`${a} && ${b}`);
}

/**
 * fromPos → toPos 需叠加的分支条件谓词（外 → 内拼接）：仅当 from 不在 to 所在的那一条臂内
 * 且位于该分支语句之前（从外部进入该分支）时取 test（else 臂取 `!(test)`）；同臂内部相邻
 * 点不重复叠加本臂谓词，互斥臂由 isMutuallyExclusiveSites 提前拦截。
 */
function branchEntryPredicate(source: string, scope: DagScope, fromPos: number, toPos: number): string | undefined {
  const preds: string[] = [];
  for (const hit of branchChainAt(scope, toPos)) {
    const fromInSameArm = hit.arm === "then"
      ? spanContains(hit.frame.thenStart, hit.frame.thenEnd, fromPos)
      : (hit.frame.elseStart !== undefined && hit.frame.elseEnd !== undefined
          && spanContains(hit.frame.elseStart, hit.frame.elseEnd, fromPos));
    if (fromInSameArm || fromPos >= hit.frame.start) continue;
    const testText = sourceSlice(source, hit.frame.testNode);
    preds.push(hit.arm === "then" ? testText : `!(${testText})`);
  }
  return preds.length === 0 ? undefined : truncatePredicate(preds.join(" && "));
}

/** 流向下一语句的控制来源：fromSite 已定 = 从该可见尾点引边；undefined = 从列表/语句入口直达的旁路。 */
interface FlowSource { // oe-exempt:20261230:framework:workflow-dag 控制流中间记录（纯数据形状）
  fromSite: DagSiteNode | undefined;
  kind: "sequence" | "conditional";
  predicate?: string;
}

/** 进入某语句/列表的可见入口点及推荐边种类/谓词（相对外部 sequence 流描述）。 */
interface EntryTarget { // oe-exempt:20261230:framework:workflow-dag 控制流中间记录（纯数据形状）
  site: DagSiteNode;
  kind: "sequence" | "conditional";
  predicate?: string;
}

interface FlowFragment { // oe-exempt:20261230:framework:workflow-dag 控制流中间记录（纯数据形状）
  entryTargets: EntryTarget[];
  endSources: FlowSource[];
}

interface FlowContext { // oe-exempt:20261230:framework:workflow-dag 控制流装配上下文（纯数据形状）
  source: string;
  scope: DagScope;
  visible: DagSiteNode[];
  parallelSpans: Array<{ start: number; end: number }>;
  candidates: EdgeCandidate[];
}

function stmtListOf(node: AcornNode): AcornNode[] {
  if (node.type === "BlockStatement" || node.type === "Program") return node.body as AcornNode[];
  if (node.type === "SwitchCase") return node.consequent as AcornNode[];
  return [node];
}

/** 入口来源 p 与目标描述 t 合成一条边的 kind/predicate：目标 conditional 优先，否则继承来源 p 的条件性。 */
function mergedEntrySpec(p: FlowSource, t: EntryTarget): { kind: "sequence" | "conditional"; predicate?: string } {
  if (t.kind === "conditional") {
    return { kind: "conditional", predicate: p.kind === "conditional" ? combinePredicate(p.predicate, t.predicate) : t.predicate };
  }
  return { kind: p.kind, predicate: p.kind === "conditional" ? p.predicate : undefined };
}

/** 内层旁路来源 s（fromSite === undefined）与外层来源 p 合成「p 来源点 → 列表出口」直达流。 */
function composeThroughSource(outer: FlowSource, inner: FlowSource): FlowSource {
  const kind = outer.kind === "conditional" || inner.kind === "conditional" ? "conditional" : "sequence";
  return {
    fromSite: outer.fromSite,
    kind,
    predicate: kind === "conditional" ? combinePredicate(outer.predicate, inner.predicate) : undefined,
  };
}

/** 把内层列表/语句的 endSources 提升到外层来源集合（fromSite 未定项按 outerPending 展开）。 */
function liftEndSources(innerEnd: readonly FlowSource[], outerPending: readonly FlowSource[]): FlowSource[] {
  const out: FlowSource[] = [];
  for (const s of innerEnd) {
    if (s.fromSite !== undefined) out.push(s);
    else for (const p of outerPending) out.push(composeThroughSource(p, s));
  }
  return out;
}

function emitToTargets(pending: readonly FlowSource[], targets: readonly EntryTarget[], ctx: FlowContext): void {
  for (const p of pending) {
    const from = p.fromSite;
    if (from === undefined) continue;
    for (const t of targets) {
      if (t.site === from) continue;
      if (inSameParallelSpan(ctx.parallelSpans, from.start, t.site.start)) continue;
      const spec = mergedEntrySpec(p, t);
      ctx.candidates.push({ from: from.node.id, to: t.site.node.id, kind: spec.kind, predicate: spec.predicate });
    }
  }
}

/**
 * 语句列表控制流布线：内部相邻非互斥/非并行成员对在本层产边；返回入口目标（供列表外前驱
 * 引 conditional/sequence 入边）与语句列表出口来源（供后续语句接 sequence / 旁路 conditional）。
 * 臂尾为 return/throw（含 return agent(...)）或终止性收尾时该路径在 endSources 自然消失——
 * 结构上不可能再产「终止尾 → join」或「跨互斥臂」假 sequence。
 */
function wireList(stmts: readonly AcornNode[], ctx: FlowContext): FlowFragment {
  let pending: FlowSource[] = [{ fromSite: undefined, kind: "sequence" }];
  const entryTargets: EntryTarget[] = [];
  const seenEntry = new Set<string>();
  for (const stmt of stmts) {
    const b = buildStatementFlow(stmt, pending, ctx);
    for (const p of pending) {
      if (p.fromSite !== undefined) continue;
      for (const t of b.entryTargets) {
        const spec = mergedEntrySpec(p, t);
        const key = `${t.site.node.id}\u0000${spec.kind}\u0000${spec.predicate ?? ""}`;
        if (seenEntry.has(key)) continue;
        seenEntry.add(key);
        entryTargets.push({ site: t.site, kind: spec.kind, predicate: spec.predicate });
      }
    }
    emitToTargets(pending, b.entryTargets, ctx);
    pending = b.nextPending;
  }
  return { entryTargets, endSources: pending };
}

function buildStatementFlow(
  stmt: AcornNode,
  pending: readonly FlowSource[],
  ctx: FlowContext,
): { entryTargets: EntryTarget[]; nextPending: FlowSource[] } {
  if (stmt.type === "IfStatement") {
    const testText = sourceSlice(ctx.source, stmt.test as AcornNode);
    const elseText = truncatePredicate(`!(${testText})`);
    const thenRes = wireList(stmtListOf(stmt.consequent as AcornNode), ctx);
    const alt = stmt.alternate as AcornNode | undefined;
    const elseRes = alt != null ? wireList(stmtListOf(alt), ctx) : undefined;
    const entryTargets: EntryTarget[] = [
      ...thenRes.entryTargets.map((t) => ({
        site: t.site,
        kind: "conditional" as const,
        predicate: combinePredicate(testText, t.kind === "conditional" ? t.predicate : undefined),
      })),
      ...(elseRes?.entryTargets ?? []).map((t) => ({
        site: t.site,
        kind: "conditional" as const,
        predicate: combinePredicate(elseText, t.kind === "conditional" ? t.predicate : undefined),
      })),
    ];
    const armEndSources = (res: FlowFragment | undefined, armCond: string): FlowSource[] => {
      if (res === undefined) {
        // 无 else：条件为假时从 pre 直接跳到 join
        return pending.map((p) => ({
          fromSite: p.fromSite,
          kind: "conditional" as const,
          predicate: combinePredicate(p.kind === "conditional" ? p.predicate : undefined, armCond),
        }));
      }
      const direct = res.endSources.filter((s) => s.fromSite !== undefined);
      const bypassInner: FlowSource[] = res.endSources
        .filter((s) => s.fromSite === undefined)
        .map((s) => ({ fromSite: undefined, kind: "conditional", predicate: combinePredicate(armCond, s.predicate) }));
      return [...direct, ...liftEndSources(bypassInner, pending)];
    };
    return { entryTargets, nextPending: [...armEndSources(thenRes, testText), ...armEndSources(elseRes, elseText)] };
  }
  if (stmt.type === "BlockStatement") {
    const inner = wireList(stmt.body as AcornNode[], ctx);
    return { entryTargets: inner.entryTargets, nextPending: liftEndSources(inner.endSources, pending) };
  }
  if (stmt.type === "SwitchStatement") {
    const cases = stmt.cases as AcornNode[];
    const hasDefault = cases.some((c) => (c.test as AcornNode | null) == null);
    const caseResults = cases.map((c) => wireList(c.consequent as AcornNode[], ctx));
    const entryTargets = caseResults.flatMap((r) => r.entryTargets);
    const caseEnds = caseResults.flatMap((r) => liftEndSources(r.endSources, pending));
    const skipBypass: FlowSource[] = hasDefault ? [] : pending.map((p) => ({ ...p }));
    return { entryTargets, nextPending: [...caseEnds, ...skipBypass] };
  }
  const vSites = ctx.visible.filter((s) => spanContains(stmt.start, stmt.end, s.start));
  for (let i = 1; i < vSites.length; i++) {
    const a = vSites[i - 1] as DagSiteNode;
    const b = vSites[i] as DagSiteNode;
    if (inSameParallelSpan(ctx.parallelSpans, a.start, b.start)) continue;
    if (isMutuallyExclusiveSites(ctx.scope, a.start, b.start)) continue;
    ctx.candidates.push({ from: a.node.id, to: b.node.id, kind: "sequence" });
  }
  const entryTargets: EntryTarget[] = vSites.length > 0 ? [{ site: vSites[0] as DagSiteNode, kind: "sequence" }] : [];
  // return/throw 语句本身有派发时控制流仍进入其内部调用点（entryTargets 保留），但不流向后续语句
  if (isTerminatingStmt(stmt)) return { entryTargets, nextPending: [] };
  if (vSites.length > 0) {
    return { entryTargets, nextPending: [{ fromSite: vSites[vSites.length - 1] as DagSiteNode, kind: "sequence" }] };
  }
  // 无可视派发点的普通语句（含体内节点全在循环上下文被过滤的循环语句）：控制流透明穿透
  return { entryTargets: [], nextPending: pending.map((p) => ({ ...p })) };
}

/** 位置所在的并行聚合 span（Promise.all / allSettled；无则 undefined）。 */
function parallelSpanAt(
  parallelSpans: Array<{ start: number; end: number }>,
  pos: number,
): { start: number; end: number } | undefined {
  return parallelSpans.find((s) => spanContains(s.start, s.end, pos));
}

/** span 内的可见派发点（与相邻对同口径过滤——不可见成员不产边，宁缺勿错）。 */
function visibleSitesInSpan(
  span: { start: number; end: number },
  visible: readonly DagSiteNode[],
): DagSiteNode[] {
  return visible.filter((site) => spanContains(span.start, span.end, site.start));
}

/**
 * 并行组扇入扇出补边专用边产出（两端不互斥、不同并行 span）：to 位于 from 尚未进入的分支
 * 臂内 → conditional 叠加外→内条件谓词；同臂或同层 → sequence。
 */
function pushFanSpanEdge(
  source: string,
  scope: DagScope,
  from: DagSiteNode,
  to: DagSiteNode,
  candidates: EdgeCandidate[],
): void {
  if (from === to) return;
  if (isMutuallyExclusiveSites(scope, from.start, to.start)) return;
  const predicate = branchEntryPredicate(source, scope, from.start, to.start);
  candidates.push(
    predicate !== undefined
      ? { from: from.node.id, to: to.node.id, kind: "conditional", predicate }
      : { from: from.node.id, to: to.node.id, kind: "sequence" },
  );
}

/**
 * Promise.all / allSettled 语句级分叉/汇合补边（语法事实）：语句前驱连全部可见成员（分叉），
 * 全部可见成员连语句后继（汇合）。成员对内部由相邻对并行 span 过滤与 wireList 保证零顺序边。
 */
function pushParallelFanEdges(
  source: string,
  scope: DagScope,
  parallelSpans: Array<{ start: number; end: number }>,
  a: DagSiteNode,
  b: DagSiteNode,
  visible: readonly DagSiteNode[],
  candidates: EdgeCandidate[],
): void {
  const spanOfB = parallelSpanAt(parallelSpans, b.start);
  if (spanOfB !== undefined && !spanContains(spanOfB.start, spanOfB.end, a.start)) {
    for (const other of visibleSitesInSpan(spanOfB, visible)) {
      pushFanSpanEdge(source, scope, a, other, candidates);
    }
    return;
  }
  const spanOfA = parallelSpanAt(parallelSpans, a.start);
  if (spanOfA !== undefined && !spanContains(spanOfA.start, spanOfA.end, b.start)) {
    for (const other of visibleSitesInSpan(spanOfA, visible)) {
      pushFanSpanEdge(source, scope, other, b, candidates);
    }
  }
}

/** 边可见站点（single 或 unphase 且非循环携带）——被过滤点不挡前后可见点配对（before→after 穿透保留）。 */
function isEdgeVisibleSite(
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  site: DagSiteNode,
): boolean {
  if (site.node.phaseCertainty !== "single" && site.node.phaseCertainty !== "unphase") return false;
  return !inLoopContext(root, callSites, scope, site.start, 0);
}

/**
 * 单作用域边产出：语句列表控制流布线（sequence / conditional 分支边）+ 相邻可见对间的并行
 * 跨度扇入扇出补边 + dataflow 绑定边。循环体内点不参与可见序列，循环外前后点顺序照常连接。
 */
function collectScopeEdges(
  source: string,
  topLevelAst: AcornNode,
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  parallelSpans: Array<{ start: number; end: number }>,
  candidates: EdgeCandidate[],
): void {
  const visible = scope.sites.filter((s) => isEdgeVisibleSite(root, callSites, scope, s));
  const body = scope.fn !== undefined ? (scope.fn.body as AcornNode | undefined) : topLevelAst;
  if (visible.length > 0 && body != null) {
    const ctx: FlowContext = { source, scope, visible, parallelSpans, candidates };
    wireList(stmtListOf(body), ctx);
  }
  for (let i = 1; i < visible.length; i++) {
    pushParallelFanEdges(source, scope, parallelSpans, visible[i - 1] as DagSiteNode, visible[i] as DagSiteNode, visible, candidates);
  }
  collectDataflowEdges(root, callSites, scope, candidates);
}

/** dataflow 端点资格：消费点 single / unphase 且非循环携带。 */
function isDataflowEligibleSite(
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  site: DagSiteNode,
): boolean {
  return isEdgeVisibleSite(root, callSites, scope, site);
}

/** 绑定源 id 集 → dataflow 边（自引用不产——绑定自己吃自己的输出无图语义）。 */
function pushBindingEdges(site: DagSiteNode, fromIds: string[], candidates: EdgeCandidate[]): void {
  for (const from of fromIds) {
    if (from !== site.node.id) candidates.push({ from, to: site.node.id, kind: "dataflow" });
  }
}

/** 单个消费点的 dataflow 边产出：实参引用到的本层绑定逐名产边（未登记名跳过）。 */
function pushDataflowEdgesForSite(scope: DagScope, site: DagSiteNode, candidates: EdgeCandidate[]): void {
  const refs = new Set<string>();
  for (const arg of site.callNode.arguments as AcornNode[]) collectIdentifierRefs(arg, refs);
  for (const name of refs) {
    const fromIds = scope.bindings.get(name);
    if (fromIds === undefined) continue;
    pushBindingEdges(site, fromIds, candidates);
  }
}

/** dataflow：本层绑定的消费点（实参引用）→ 边（两端 single 且非循环携带）。 */
function collectDataflowEdges(
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  candidates: EdgeCandidate[],
): void {
  for (const site of scope.sites) {
    if (!isDataflowEligibleSite(root, callSites, scope, site)) continue;
    pushDataflowEdgesForSite(scope, site, candidates);
  }
}

/** 边候选：逐作用域收集控制流 sequence / conditional + 并行扇入扇出 + dataflow。 */
function collectEdgeCandidates(
  source: string,
  topLevelAst: AcornNode,
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  parallelSpans: Array<{ start: number; end: number }>,
): EdgeCandidate[] {
  const candidates: EdgeCandidate[] = [];
  for (const scope of allScopes(root)) {
    collectScopeEdges(source, topLevelAst, root, callSites, scope, parallelSpans, candidates);
  }
  return candidates;
}

function buildDag(source: string, analysis: WorkflowScriptAnalysis): WorkflowStaticDag {
  // 方言已过 lint（analysis.unsupported 为 false 的前提下才进入本函数），同配置 re-parse
  // 必成功——作用域树需要 program AST（分析器产物不携带，纯函数 re-parse 零 IO 毫秒级）；
  // 失败抛出由 parseWorkflowDag 的组装期错误边界归 parse_failed。
  const ast = acorn.parse(source, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    locations: true,
  }) as unknown as AcornNode;

  const phaseIndex = buildPhaseIndex(analysis);

  const root = buildScopeTree(ast);
  const callSites = collectCallSites(ast);

  const helperNameSet = new Set(analysis.dispatchHelperNames);
  const helperFns = new Map<string, AcornNode>();
  for (const scope of allScopes(root)) {
    if (scope.name !== undefined && scope.fn !== undefined && helperNameSet.has(scope.name) && !helperFns.has(scope.name)) {
      helperFns.set(scope.name, scope.fn);
    }
  }

  const { nodes, siteBySpan } = registerDispatchNodes(source, analysis, helperFns, root, callSites, phaseIndex.rank);

  for (const scope of allScopes(root)) registerBindingsInScope(scope, ast, siteBySpan);

  const { parallelSpans, parallelGroups } = collectParallelGroups(ast, siteBySpan);

  const candidates = collectEdgeCandidates(source, ast, root, callSites, parallelSpans);

  const deduped = dedupeEdges(candidates);
  const edges: WorkflowDagEdge[] = deduped.map((e, i) => ({ ...e, id: `edge-${i}` }));
  return {
    nodes,
    edges,
    phases: phaseIndex.phases,
    parallelGroups,
  };
}

/**
 * 解析 workflow 脚本为静态 DAG 蓝图（纯函数；三分支错误边界 fail-fast）。
 *
 * - parse_failed：acorn 语法错 / 组装期内部异常（不产半个错误 DAG）；
 * - unsupported：方言 error（analysis.unsupported）——findings 摘要随行；
 * - 绿：消费分析事实组装 DAG（sound-or-multi phase 判定，宁缺勿错边）。
 *
 * @param scriptSource 脚本全文（run 记录的 scriptSource / 脚本文件原文）
 */
export function parseWorkflowDag(scriptSource: string): WorkflowDagParseResult {
  const analyzed = analyzeWorkflowScript(scriptSource);
  if (!analyzed.ok) {
    return { ok: false, code: "parse_failed", message: analyzed.message };
  }
  const { analysis } = analyzed;
  if (analysis.unsupported) {
    const errors = analysis.findings.filter((f) => f.severity === "error");
    return {
      ok: false,
      code: "unsupported",
      message:
        `workflow script failed dialect lint (${errors.length} error(s)): ` +
        errors.map((f) => `${f.ruleId}@L${f.line}`).join(", "),
      findings: analysis.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line, message: f.message })),
    };
  }
  try {
    return { ok: true, dag: buildDag(scriptSource, analysis) };
  } catch (err) {
    return {
      ok: false,
      code: "parse_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
