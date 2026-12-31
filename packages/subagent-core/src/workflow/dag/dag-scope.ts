/**
 * Workflow DAG 解析器 · 作用域树 + phase 事实族（自 24aa44a52~1 的
 * shared/workflow-dag-parser-scope.ts 恢复，语义零变化；节点类型改从
 * extension-protocol workflow-contract 单源取）。
 *
 * 三段内容：
 * - 共享 AST 谓词（childNodes / literalStringOf / isGlobalCall / spanContains /
 *   isAnyFunction 等）——解析器两侧共用的最小谓词集。
 * - 作用域树（DagBranchFrame / DagScope / DagSiteNode 帧 + buildScopeTree / scopeAt）
 *   ——phase 事实与边判定的结构底座；判定口径为名字级保守近似。
 * - phase 事实判定器（phaseFacts / inLoopContext）——sound-or-multi 归属判定与
 *   「循环携带上下文」边过滤，递归调用者链 + MAX_CHAIN_DEPTH 收口。
 *
 * 依赖方向单向：workflow-dag-parser.ts → 本文件；本文件仅回引节点契约类型
 * （type-only import），无运行时循环依赖。
 */

import type { WorkflowDagNode } from "@zhushanwen/extension-protocol/workflow-contract";
import type { AcornNode } from "./dialect-ast.ts";

const isNode = (v: unknown): v is AcornNode =>
  typeof v === "object" && v !== null && typeof (v as AcornNode).type === "string";

/** 按源码序收集直接子节点（child node 按 start 排序——遍历序 = 词法序）。 */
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

const isLoopNode = (node: AcornNode): boolean =>
  node.type === "WhileStatement" ||
  node.type === "DoWhileStatement" ||
  node.type === "ForStatement" ||
  node.type === "ForOfStatement" ||
  node.type === "ForInStatement";

const isBranchNode = (node: AcornNode): boolean => node.type === "IfStatement" || node.type === "ConditionalExpression";

export const isGlobalCall = (node: AcornNode, name: string): boolean => {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee as AcornNode;
  return callee.type === "Identifier" && (callee.name as string) === name;
};

/** `Promise.all` / `Promise.allSettled` 并行聚合调用判定（两者成员并发无序，成员间不产假 sequence）。 */
export const isParallelAggregateCall = (node: AcornNode): boolean => {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee as AcornNode;
  if (
    callee.type !== "MemberExpression" ||
    (callee.computed as boolean) === true ||
    (callee.object as AcornNode).type !== "Identifier" ||
    (callee.object as AcornNode).name !== "Promise" ||
    (callee.property as AcornNode).type !== "Identifier"
  ) {
    return false;
  }
  const prop = (callee.property as AcornNode).name;
  return prop === "all" || prop === "allSettled";
};

/** 语句级无条件终止判定（return / throw / 末句终止块 / 两臂均终止的 if）：终止后不落入下一语句。 */
export function isTerminatingStmt(stmt: AcornNode | undefined): boolean {
  if (stmt == null) return false;
  if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") return true;
  if (stmt.type === "BlockStatement") {
    const body = stmt.body as AcornNode[];
    return body.length > 0 && isTerminatingStmt(body[body.length - 1]);
  }
  if (stmt.type === "IfStatement") {
    const alternate = stmt.alternate as AcornNode | undefined;
    return alternate != null
      && isTerminatingStmt(stmt.consequent as AcornNode)
      && isTerminatingStmt(alternate);
  }
  return false;
}

/** span 是否包含位置（闭区间）。 */
export const spanContains = (start: number, end: number, pos: number): boolean => pos >= start && pos <= end;

// ── 作用域树（phase 事实与边判定的结构底座）──────────────────────

/** 分支帧（if / 三元）：span + 两臂 span + 谓词节点。 */
export type DagBranchFrame = {
  start: number;
  end: number;
  testNode: AcornNode;
  thenStart: number;
  thenEnd: number;
  elseStart: number | undefined;
  elseEnd: number | undefined;
}

/** 单个函数（或脚本顶层）作用域的静态事实。 */
export type DagScope = {
  /** 函数节点；undefined = 脚本顶层。 */
  fn: AcornNode | undefined;
  /** 具名函数绑定名（FunctionDeclaration id / const·let·var 绑定的函数值）。 */
  name: string | undefined;
  parent: DagScope | undefined;
  children: DagScope[];
  /** 词法 span（顶层 = program span）。 */
  start: number;
  end: number;
  /** 本层（不含嵌套函数子树）的 phase("lit") 直呼，按源码序；armStart/armEnd = 直接包裹它的条件臂 span（无则不在分支臂内）。 */
  phaseCalls: Array<{ start: number; name: string; armStart?: number; armEnd?: number }>;
  /** 本层条件区域（if/三元/switch）span + 是否有 else/default 全覆盖分支——分支后可达阶段合并用。 */
  conditionalRegions: Array<{ start: number; end: number; hasElse: boolean }>;
  /** 本层循环节点：span + 循环 body 全 span（含嵌套函数子树）的 phase 字面量集合。 */
  loops: Array<{ start: number; end: number; bodyPhaseNames: string[] }>;
  /** 本层 if / 三元分支帧——conditional 边判定用。 */
  branches: DagBranchFrame[];
  /** 本层派发点节点（节点产出后回填，按源码序）——边判定用。 */
  sites: DagSiteNode[];
  /** 本层变量绑定名 → 派发点节点 id 集（await 派发的绑定，dataflow 边用）。 */
  bindings: Map<string, string[]>;
}

/** 派发点节点的解析期关联（节点 + AST + 作用域归属）。 */
export type DagSiteNode = {
  node: WorkflowDagNode;
  callNode: AcornNode;
  scope: DagScope;
  start: number;
}

/** 调用者链深度上限（防递归/互调环——超深按「上下文不可知」保守收口）。 */
const MAX_CHAIN_DEPTH = 16;

/** span 内全部 phase("lit") 直呼（含嵌套函数子树——循环体保守收集用）。 */
function collectPhaseCallsInSpan(node: AcornNode): Array<{ start: number; name: string }> {
  const out: Array<{ start: number; name: string }> = [];
  const walk = (n: AcornNode): void => {
    if (isGlobalCall(n, "phase")) {
      const lit = literalStringOf((n.arguments as AcornNode[])[0]);
      if (lit !== undefined) out.push({ start: n.start, name: lit });
    }
    for (const child of childNodes(n)) walk(child);
  };
  walk(node);
  return out.sort((a, b) => a.start - b.start);
}

/**
 * 具名函数绑定名提取（FunctionDeclaration 的 id，或 const/let/var 绑定的函数值）。
 * 与 script-analysis 的 namedFunctionOf 同判据（函数声明 + 变量初始化两形态）。
 */
function namedFunctionName(node: AcornNode, parent: AcornNode | undefined): string | undefined {
  if (node.type === "FunctionDeclaration") {
    const id = node.id as AcornNode | undefined;
    if (id != null && id.type === "Identifier" && typeof id.name === "string") return id.name;
    return undefined;
  }
  if (
    parent != null && parent.type === "VariableDeclarator" && (parent.init as AcornNode) === node &&
    (parent.id as AcornNode | undefined)?.type === "Identifier"
  ) {
    return (parent.id as AcornNode).name as string;
  }
  return undefined;
}

/** collectOwn 的单层遍历（嵌套函数建子 scope 后不深入；循环/分支/phase 直呼登记本层）。 */
function collectOwnLayer(node: AcornNode, parentAcorn: AcornNode | undefined, scope: DagScope): void {
  if (node !== parentAcorn && isAnyFunction(node)) {
    const child = buildScope(node, namedFunctionName(node, parentAcorn), scope, undefined);
    scope.children.push(child);
    return;
  }
  if (node !== parentAcorn && isLoopNode(node)) {
    scope.loops.push({
      start: node.start,
      end: node.end,
      bodyPhaseNames: collectPhaseCallsInSpan(node).map((c) => c.name),
    });
  }
  if (isBranchNode(node)) {
    const thenBody = node.consequent as AcornNode | undefined;
    const elseBody = node.alternate as AcornNode | undefined;
    const test = node.test as AcornNode;
    scope.branches.push({
      start: node.start,
      end: node.end,
      testNode: test,
      thenStart: thenBody?.start ?? node.start,
      thenEnd: thenBody?.end ?? node.end,
      elseStart: elseBody?.start,
      elseEnd: elseBody?.end,
    });
  }
  if (isGlobalCall(node, "phase")) {
    const lit = literalStringOf((node.arguments as AcornNode[])[0]);
    if (lit !== undefined) scope.phaseCalls.push({ start: node.start, name: lit });
  }
  for (const child of childNodes(node)) collectOwnLayer(child, node, scope);
}

/** 收集本层条件臂 span 与条件区域元数据（跳过失层函数子树；三元/if/switch 臂内 phase 判定的结构依据）。 */
function collectConditionalMeta(body: AcornNode, scope: DagScope): Array<{ start: number; end: number }> {
  const armSpans: Array<{ start: number; end: number }> = [];
  const walk = (n: AcornNode): void => {
    if (isAnyFunction(n)) return;
    if (isBranchNode(n)) {
      const cons = n.consequent as AcornNode | undefined;
      const alt = n.alternate as AcornNode | undefined;
      if (cons != null) armSpans.push({ start: cons.start, end: cons.end });
      if (alt != null) armSpans.push({ start: alt.start, end: alt.end });
      scope.conditionalRegions.push({ start: n.start, end: n.end, hasElse: alt != null });
    } else if (n.type === "SwitchStatement") {
      const cases = n.cases as AcornNode[];
      const hasDefault = cases.some((c) => (c.test as AcornNode | null) == null);
      for (const c of cases) armSpans.push({ start: c.start, end: c.end });
      scope.conditionalRegions.push({ start: n.start, end: n.end, hasElse: hasDefault });
    }
    for (const child of childNodes(n)) walk(child);
  };
  walk(body);
  return armSpans;
}

/** 初始化 scope 后填充词法事实（phaseCalls 标注所属条件臂 + conditionalRegions）。 */
function finalizeScopeLayer(scope: DagScope, body: AcornNode | undefined): void {
  scope.phaseCalls.sort((a, b) => a.start - b.start);
  if (body == null) return;
  const armSpans = collectConditionalMeta(body, scope);
  for (const call of scope.phaseCalls) {
    let inner: { start: number; end: number } | undefined;
    for (const span of armSpans) {
      if (!spanContains(span.start, span.end, call.start)) continue;
      if (inner === undefined || span.end - span.start < inner.end - inner.start) inner = span;
    }
    if (inner !== undefined) {
      call.armStart = inner.start;
      call.armEnd = inner.end;
    }
  }
}

/** 函数（或顶层）作用域构建：自身层遍历 + 递归子 scope。 */
function buildScope(fn: AcornNode | undefined, name: string | undefined, parent: DagScope, topLevelBody: AcornNode | undefined): DagScope {
  const scope: DagScope = {
    fn,
    name,
    parent,
    children: [],
    start: fn?.start ?? parent.start,
    end: fn?.end ?? parent.end,
    phaseCalls: [],
    conditionalRegions: [],
    loops: [],
    branches: [],
    sites: [],
    bindings: new Map(),
  };
  const body = fn?.body as AcornNode | undefined ?? topLevelBody;
  if (body != null) collectOwnLayer(body, fn, scope);
  finalizeScopeLayer(scope, body);
  return scope;
}

/** 作用域树构建（顶层 = root，自身层遍历 program；具名/匿名函数各建子 scope）。 */
export function buildScopeTree(program: AcornNode): DagScope {
  const root: DagScope = {
    fn: undefined,
    name: undefined,
    parent: undefined,
    children: [],
    start: program.start,
    end: program.end,
    phaseCalls: [],
    conditionalRegions: [],
    loops: [],
    branches: [],
    sites: [],
    bindings: new Map(),
  };
  collectOwnLayer(program, undefined, root);
  finalizeScopeLayer(root, program);
  return root;
}

/** 位置所属的最内作用域（自 root 向下按 span 包含递归；顶层兜底）。 */
export function scopeAt(root: DagScope, pos: number): DagScope {
  let scope = root;
  for (;;) {
    const child = scope.children.find((c) => spanContains(c.start, c.end, pos));
    if (child === undefined) return scope;
    scope = child;
  }
}

/**
 * 本层词法 phase 事实（区分直线路径上最近 phase 与条件分支贡献）：
 * - seqCall = pos 之前最近的「非条件臂内」或「所属条件臂包含 pos」的 phase()——在 pos 所在
 *   臂内顺序可达，可作局部词法阶段（臂内后续位置因此保持 single）；
 * - 在 seqCall 之后结束的条件区域各臂内 phase() 对 pos 是合并贡献（分支外位置可能只执行
 *   其中一臂或整支跳过）——并入可达集合，且当条件区域无 else/default（可跳过）或多阶段
 *   集合不止一个名字时标 multi=true，保证不猜 single。
 */
/** pos 之前最近的「非条件臂内」或「所属条件臂包含 pos」的 phase()（臂内顺序可达，可作局部阶段）。 */
function latestSeqCall(scope: DagScope, pos: number): { start: number; name: string } | undefined {
  let seqCall: { start: number; name: string } | undefined;
  for (const call of scope.phaseCalls) {
    if (call.start >= pos) break;
    const inArmOfPos = call.armStart !== undefined && call.armEnd !== undefined && spanContains(call.armStart, call.armEnd, pos);
    if (call.armStart === undefined || inArmOfPos) seqCall = call;
  }
  return seqCall;
}

/** 单条件区域对 pos 的合并贡献：各臂内 phase 名入集；返回是否标 multi（无 else 或多阶段）。 */
function applyConditionalRegionFacts(
  scope: DagScope,
  region: { start: number; end: number; hasElse: boolean },
  pos: number,
  resetPos: number,
  phases: Set<string>,
): boolean {
  if (region.end >= pos || region.end <= resetPos) return false;
  const inRegion = scope.phaseCalls.filter((c) => spanContains(region.start, region.end, c.start));
  if (inRegion.length === 0) return false;
  const names = new Set(inRegion.map((c) => c.name));
  for (const name of names) phases.add(name);
  return !region.hasElse || names.size > 1;
}

function localPhaseFacts(scope: DagScope, pos: number): { phases: Set<string>; multi: boolean; hasSeq: boolean } {
  const seqCall = latestSeqCall(scope, pos);
  const phases = new Set<string>();
  if (seqCall !== undefined) phases.add(seqCall.name);
  const resetPos = seqCall?.start ?? -1;
  let multi = false;
  for (const region of scope.conditionalRegions) {
    if (applyConditionalRegionFacts(scope, region, pos, resetPos, phases)) multi = true;
  }
  return { phases, multi, hasSeq: seqCall !== undefined };
}

/** 包含 pos 且循环 body 含 phase() 的最内循环（body 集合按全 span 保守收集）。 */
function innermostLoopWithPhase(scope: DagScope, pos: number): { start: number; end: number; bodyPhaseNames: string[] } | undefined {
  let hit: { start: number; end: number; bodyPhaseNames: string[] } | undefined;
  for (const loop of scope.loops) {
    if (!spanContains(loop.start, loop.end, pos) || loop.bodyPhaseNames.length === 0) continue;
    if (hit === undefined || loop.end - loop.start < hit.end - hit.start) hit = loop;
  }
  return hit;
}

/** 具名函数的裸调用点表（全程序一次收集；callee 裸 Identifier，按名字分组）。 */
export function collectCallSites(program: AcornNode): Map<string, AcornNode[]> {
  const byName = new Map<string, AcornNode[]>();
  const visit = (node: AcornNode): void => {
    if (node.type === "CallExpression") {
      const callee = node.callee as AcornNode;
      if (callee.type === "Identifier" && typeof callee.name === "string") {
        const list = byName.get(callee.name);
        if (list !== undefined) list.push(node);
        else byName.set(callee.name, [node]);
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  return byName;
}

/**
 * 派发点的 phase 事实（sound-or-multi 判定器，递归调用者链）。
 * 判定序：① 本层「体内含 phase()」的循环包含 pos → 词法归属不可靠（循环每回合可能切
 * phase），集合 = 循环体 phase 全集 ∪ 本层词法 phase，dynamic；② 本层 pos 前最近
 * phase("lit") → 单元素集合；③ 具名函数 → 并集全部裸调用点的递归事实（无调用点 →
 * 词法穿透父层——未调用函数不产生实例，保守取声明处上下文）；④ 匿名函数 / 顶层 →
 * 词法穿透父层（内联执行位置 = 声明位置）。深度超限按上下文不可知收口（空集、不标
 * dynamic——unphase 分量）。
 */
export function phaseFacts(
  root: DagScope,
  callSites: Map<string, AcornNode[]>,
  scope: DagScope,
  pos: number,
  depth: number,
): { phases: Set<string>; dynamic: boolean; multi: boolean } {
  const local = localPhaseFacts(scope, pos);
  const loop = innermostLoopWithPhase(scope, pos);
  if (loop !== undefined) {
    const phases = new Set(loop.bodyPhaseNames);
    for (const p of local.phases) phases.add(p);
    return { phases, dynamic: true, multi: true };
  }
  if (local.hasSeq || scope.parent === undefined || depth >= MAX_CHAIN_DEPTH) {
    return { phases: local.phases, dynamic: false, multi: local.multi };
  }
  const mergeParentFact = (fact: { phases: Set<string>; dynamic: boolean; multi: boolean }): { phases: Set<string>; dynamic: boolean; multi: boolean } => {
    const merged = new Set(fact.phases);
    for (const p of local.phases) merged.add(p);
    return { phases: merged, dynamic: fact.dynamic, multi: fact.multi || local.multi };
  };
  if (scope.name !== undefined) {
    const callers = callSites.get(scope.name);
    if (callers === undefined || callers.length === 0) {
      return mergeParentFact(phaseFacts(root, callSites, scope.parent, scope.start, depth + 1));
    }
    const merged = new Set<string>(local.phases);
    let dynamic = false;
    let multi = local.multi;
    for (const call of callers) {
      const fact = phaseFacts(root, callSites, scopeAt(root, call.start), call.start, depth + 1);
      for (const p of fact.phases) merged.add(p);
      if (fact.dynamic) dynamic = true;
      if (fact.multi) multi = true;
    }
    return { phases: merged, dynamic, multi };
  }
  return mergeParentFact(phaseFacts(root, callSites, scope.parent, scope.start, depth + 1));
}

/**
 * 派发点是否处于「循环携带」上下文（边判定的保守过滤）：本层循环 span 包含 pos，或
 * 调用者链上任一层如此（具名函数 = 任一调用点处于循环内——函数在循环内被调时每回合
 * 语义不定；匿名/未调用具名 = 声明位置穿透）。与 phaseFacts 的 dynamic 判定独立——
 * 前者管 phase 集合，本函数管边可靠性。
 */
export function inLoopContext(root: DagScope, callSites: Map<string, AcornNode[]>, scope: DagScope, pos: number, depth: number): boolean {
  if (scope.loops.some((loop) => spanContains(loop.start, loop.end, pos))) return true;
  if (scope.parent === undefined || depth >= MAX_CHAIN_DEPTH) return false;
  if (scope.name !== undefined) {
    const callers = callSites.get(scope.name);
    if (callers === undefined || callers.length === 0) {
      return inLoopContext(root, callSites, scope.parent, scope.start, depth + 1);
    }
    return callers.some((call) => inLoopContext(root, callSites, scopeAt(root, call.start), call.start, depth + 1));
  }
  return inLoopContext(root, callSites, scope.parent, scope.start, depth + 1);
}
