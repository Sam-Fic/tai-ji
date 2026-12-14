/**
 * 静态调用点骨架解析 parseCallSiteSkeleton（workflow-redesign trunk）。
 *
 * api.md「画布派生契约 A」：acorn 解析首帧 scriptSource 得 **agent 调用点**骨架。
 * 只认 callee 可静态判定为 agent 的调用（标识符直调 / 别名导入 / 非计算成员 .agent）；
 * phase 与 log 调用**不进骨架**——phase 调用只做段追踪，log 是编排日志不是派发点
 * （曾把 log 字符串实参当调用点全量画卡、67/70 卡 phase:null，2026-12 A1 波次裁掉）。
 *
 * 解析规则（api.md §4.A 规则 1-5）：
 * 1. **具名函数作用域 phase 隔离**：FunctionDeclaration / 具名 FunctionExpression /
 *    const fn = <函数> 开启独立 phase 盒（初值 null，绝不泄漏外层 phase——merge.js
 *    rescueOnce、dev-merge-gates.js dispatchReviewer/runAggregator/runFixGroups 均归
 *    null）；内联回调（.map(x => ...)、IIFE、对象属性回调）继承外层 phase 盒。函数体内
 *    显式 phase("x") 只推进该函数自己的盒（pr-lifecycle.js runCrFixOnce 内三段）。
 * 2. loopNest = 循环祖先计数（循环 body 子树 +1），只做 ↻ 标注，不影响 phase 归属。
 * 3. 包在 helper 内的调用点标 helperOf=<最近具名函数名>（匿名形态不换名只换盒）。
 * 4. 名字实参形态三档（AST 统一提取）：字面量 → literal；TemplateLiteral 或
 *    BinaryExpression(+) 扁平化后含 ≥1 非空字符串字面量段 → pattern（产 patternSegments，
 *    空洞隐含在相邻段之间）；其余变量/复杂表达式/缺省 → wildcard。
 * 5. **静态 callerPhases 采集**：记录每个 helper 标识符直接调用点的调用方字面量 phase
 *    （只收非 null、去重保源码首现序）；helper 调用点落在另一 helper 内（phase null）时
 *    按词法可达链闭包继承其调用方集合（askCommitter ← runUnifiedCommit ← main gates）。
 *    不做全程序调用图、不猜动态成员或别名；直接 agent 点或无已知调用方的 helper 点为
 *    空数组。callerPhases 决定转发卡可见列，与运行期 I10 绑定正交。
 *
 * 零否决权：解析失败只置 parsed:false 并透出 parseError，绝不拒绝派发、不阻断 run
 * （与旧方言硬闸 R-A..R-G 的根本区别）。本文件零 IO（输入即源码字符串），
 * 供引擎主线程绑定 callSiteId 与后续画布消费。
 */

import * as acorn from "acorn";
import type { BranchArm, BranchRegion, CallSite, CallSiteMatchKind, CallSiteSkeleton } from "./skeleton-types.ts";

/** 循环节点类型（loopNest 计入的 AST 节点）。 */
const LOOP_TYPES = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);

/** 函数类节点（helper 名识别 + phase 盒判定；含箭头）。 */
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

export type { BranchArm, BranchRegion, CallSite, CallSiteKind, CallSiteSkeleton, CallSiteMatchKind } from "./skeleton-types.ts";

/** 单个 phase 盒（具名函数独立；顶层一个）。 */
type PhaseScope = {
	/** 当前字面量 phase（null = 无前导字面量 phase）。 */
	phase: string | null;
	/** 该盒所属的 helper 名（顶层盒 undefined）。 */
	helper: string | undefined;
};

/** helper 标识符调用点记录（callerPhases 采集的原料）。 */
type HelperCallRecord = {
	calleeName: string;
	/** 调用点的调用方字面量 phase（null = helper 盒内/无前导 phase）。 */
	phase: string | null;
	/** 调用点自身被哪个 helper 包围（链闭包的父边）。 */
	enclosingHelper: string | undefined;
};

/** branch 声明调用点的遍历期记录（region 提取后处理的原料）。 */
type BranchCallRecord = {
	/** 调用点 AST 节点（range 判定用）。 */
	node: acorn.Node;
	/** 第一实参（label 表达式）。 */
	labelNode: acorn.Node;
	/** 第二实参（回调函数）。 */
	callbackNode: acorn.Node;
	/** 声明点循环嵌套深度（>0 = 跨迭代边界形态，不提取）。 */
	loopNest: number;
	/** 声明点所在 phase 盒。 */
	phase: string | null;
	/** 声明语句所在语句列表（entry/join 同级搜索边界；缺省 = 非语句位置）。 */
	enclosingList: acorn.Node[] | undefined;
};

/** 已提取调用点的位置索引（臂归属与 direct-agent 语句判定的查表）。 */
type SiteRange = { id: number; start: number; end: number };

/** 通过提取门槛的声明记录（提取后处理函数族共享的位置富化形态）。 */
type EligibleBranchCall = BranchCallRecord & {
  label: string;
  callStart: number;
  callEnd: number;
  bodyStart: number;
  bodyEnd: number;
};

/**
 * 解析脚本源码得静态骨架。语法不可解析（动态拼接 / 方言不兼容）→ parsed:false。
 */
export function parseCallSiteSkeleton(scriptSource: string, declaredPhases: string[] = []): CallSiteSkeleton {
  let program: acorn.Program;
  try {
    // workflow 脚本跑在 AsyncFunction 体：顶层 return 合法（batch.js 等真实模板恒顶层 return），
    // module 模式下不加 allowReturnOutsideFunction 会误判全脚本语法不可解析。
    program = acorn.parse(scriptSource, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true });
  } catch (err) {
    return {
      callSites: [],
      branchRegions: [],
      phases: [],
      declaredPhases,
      parsed: false,
      ...(err instanceof Error ? { parseError: err.message } : { parseError: "unknown parse failure" }),
    };
  }

  const agentAliases = collectAgentImportAliases(program);
  const ctx: SkeletonParseContext = {
    scriptSource,
    agentAliases,
    callSites: [],
    siteRanges: [],
    siteByCallNode: new Map(),
    phaseNames: [],
    helperCalls: [],
    branchCalls: [],
    stmtLists: [],
    scopes: [{ phase: null, helper: undefined }],
  };

  const visit = (node: acorn.Node, loopNest: number, helper: string | undefined, branchShadowed: boolean): void => {
    if (node.type === "CallExpression") {
      recordCallExpression(node as unknown as AcornCall, ctx, loopNest, helper, branchShadowed);
    }
    // 语句列表边界（Program / BlockStatement body 数组入栈——branch 声明的 entry/join 只
    // 在同一列表内搜索，跨列表即跨词法/迭代边界，不拼接）。
    const pushedList = pushStmtList(node, ctx);
    const ownHelper = helperNameEntering(node);
    const childHelper = ownHelper ?? helper;
    // 具名函数（声明 / 具名函数表达式 / const 函数变量）压独立 phase 盒；匿名函数不压
    // （内联回调继承外层盒）。
    const pushedScope = pushFunctionPhaseScope(node, ownHelper, ctx);
    // 遮蔽下推：本节点引入名为 branch 的词法绑定（参数/变量/函数/导入/类/catch 形参）时，
    // 其子树内的 branch 调用不再视为宿主原语声明（遮蔽守卫，线性回退不报错）。
    const childShadowed = branchShadowed || introducesBranchBinding(node);
    // 语句列表节点：按语句序遮蔽下推（let/const/var branch 直接声明及其后的同级语句被
    // 遮蔽——词法绑定自声明点起向后生效；嵌套块内的声明只在该块自己的列表内遮蔽，
    // 不泄漏外层同级）。有列表遮蔽时逐语句定序访问，无列表时走通用子键遍历。
    const listBody = pushedList ? ctx.stmtLists[ctx.stmtLists.length - 1] : undefined;
    if (listBody !== undefined) {
      const shadowFrom = directBranchBindingIndex(listBody);
      listBody.forEach((stmt, i) => {
        visit(stmt, childLoopNestOf(node, "body", loopNest), childHelper, childShadowed || (shadowFrom >= 0 && i > shadowFrom));
      });
    } else {
      for (const key of Object.keys(node)) {
        if (key === "type" || key === "start" || key === "end") continue;
        const value = (node as unknown as Record<string, unknown>)[key];
        visitChild(value, childLoopNestOf(node, key, loopNest), childHelper, childShadowed);
      }
    }
    if (pushedScope) ctx.scopes.pop();
    if (pushedList) ctx.stmtLists.pop();
  };

  function visitChild(value: unknown, loopNest: number, helper: string | undefined, branchShadowed: boolean): void {
    if (Array.isArray(value)) {
      for (const child of value) visitChild(child, loopNest, helper, branchShadowed);
    } else if (isNode(value)) {
      visit(value, loopNest, helper, branchShadowed);
    }
  }

  visit(program, 0, undefined, false);

  resolveCallerPhases(ctx.callSites, ctx.helperCalls);
  const branchRegions = extractBranchRegions(ctx.branchCalls, ctx.siteRanges, ctx.siteByCallNode);

  return {
    callSites: ctx.callSites,
    branchRegions,
    phases: ctx.phaseNames,
    declaredPhases,
    parsed: true,
  };
}

// ── 遍历期记录（visit 的分支族拆分；共享可变状态经 SkeletonParseContext 传递）────

/** parseCallSiteSkeleton 遍历期共享可变状态（调用点/盒栈/列表栈/采集桶）。 */
type SkeletonParseContext = {
  scriptSource: string;
  agentAliases: ReadonlySet<string>;
  callSites: CallSite[];
  siteRanges: SiteRange[];
  siteByCallNode: Map<acorn.Node, number>;
  phaseNames: string[];
  helperCalls: HelperCallRecord[];
  branchCalls: BranchCallRecord[];
  stmtLists: acorn.Node[][];
  scopes: PhaseScope[];
};

function currentScopeOf(ctx: SkeletonParseContext): PhaseScope {
  return ctx.scopes[ctx.scopes.length - 1] as PhaseScope;
}

/** Program/BlockStatement 的 body 数组入栈（返回是否入栈，供对称弹栈）。 */
function pushStmtList(node: acorn.Node, ctx: SkeletonParseContext): boolean {
  if (node.type !== "Program" && node.type !== "BlockStatement") return false;
  const body = (node as unknown as { body?: unknown }).body;
  if (Array.isArray(body)) ctx.stmtLists.push(body as acorn.Node[]);
  return true;
}

/** 具名函数（声明/具名函数表达式/const 函数变量）压独立 phase 盒；匿名函数不压。 */
function pushFunctionPhaseScope(node: acorn.Node, ownHelper: string | undefined, ctx: SkeletonParseContext): boolean {
  const pushed = ownHelper !== undefined && node.type !== "ArrowFunctionExpression";
  if (pushed) ctx.scopes.push({ phase: null, helper: ownHelper });
  return pushed;
}

/** CallExpression 三路分派：agent 派发点 / branch 声明 / phase 切换 + helper 采集。 */
function recordCallExpression(call: AcornCall, ctx: SkeletonParseContext, loopNest: number, helper: string | undefined, branchShadowed: boolean): void {
  if (isAgentCallee(call.callee, ctx.agentAliases)) {
    recordAgentCallSite(call, ctx, loopNest, helper);
    return;
  }
  if (isBranchCallee(call.callee, branchShadowed)) {
    recordBranchDeclaration(call, ctx, loopNest, helper);
    return;
  }
  recordPhaseAndHelperCall(call, ctx, helper);
}

/** agent 派发点记录：名字实参分档 + 位置索引（siteRanges / siteByCallNode）。 */
function recordAgentCallSite(call: AcornCall, ctx: SkeletonParseContext, loopNest: number, helper: string | undefined): void {
  const nameInfo = nameExprOfAgent(call, ctx.scriptSource);
  const callSiteId = ctx.callSites.length + 1;
  ctx.callSites.push({
    callSiteId,
    kind: "agent",
    line: lineAt(ctx.scriptSource, call.start),
    column: columnAt(ctx.scriptSource, call.start),
    nameExpr: nameInfo?.source ?? "",
    ...(nameInfo?.matchKind !== undefined ? { matchKind: nameInfo.matchKind } : { matchKind: "wildcard" }),
    ...(nameInfo?.literalValue !== undefined ? { literalValue: nameInfo.literalValue } : {}),
    ...(nameInfo?.patternSegments !== undefined ? { patternSegments: nameInfo.patternSegments } : {}),
    ...(helper !== undefined ? { helperOf: helper } : {}),
    callerPhases: [],
    phase: currentScopeOf(ctx).phase,
    loopNest,
    dynamicName: nameInfo?.isLiteral !== true,
  });
  ctx.siteRanges.push({ id: callSiteId, start: call.start, end: call.end });
  ctx.siteByCallNode.set(call as unknown as acorn.Node, callSiteId);
}

/** branch 声明记录（region 提取全部在遍历后处理；遍历期只采位置与上下文）。 */
function recordBranchDeclaration(call: AcornCall, ctx: SkeletonParseContext, loopNest: number, helper: string | undefined): void {
  const label = call.arguments[0];
  const callback = call.arguments[1];
  if (label !== undefined && callback !== undefined) {
    ctx.branchCalls.push({
      node: call as unknown as acorn.Node,
      labelNode: label,
      callbackNode: callback,
      loopNest,
      phase: currentScopeOf(ctx).phase,
      enclosingList: ctx.stmtLists[ctx.stmtLists.length - 1],
    });
  }
}

/** 非 agent/branch 调用：字面量 phase("x") 切盒段 + helper 标识符直调采集。 */
function recordPhaseAndHelperCall(call: AcornCall, ctx: SkeletonParseContext, helper: string | undefined): void {
  if (isPhaseCallee(call.callee)) {
    // 字面量实参 phase("x")：切当前盒的段（供 phases 序与盒内后续调用点归属）。
    advanceLiteralPhase(call, ctx);
  }
  // helper 标识符直调记录（Identifier callee、非 agent 名；MemberExpression 不猜）。
  // branch 是沙箱宿主原语不是 helper，不入 callerPhases 采集。
  if (call.callee.type === "Identifier") {
    const calleeName = (call.callee as unknown as { name: string }).name;
    if (!ctx.agentAliases.has(calleeName) && calleeName !== "branch") {
      ctx.helperCalls.push({ calleeName, phase: currentScopeOf(ctx).phase, enclosingHelper: helper });
    }
  }
}

/** phase("x") 字面量实参切当前盒段并登记 phases 序；非字面量/非字符串忽略。 */
function advanceLiteralPhase(call: AcornCall, ctx: SkeletonParseContext): void {
  const first = call.arguments[0];
  if (first === undefined || first.type !== "Literal") return;
  const value = (first as unknown as { value?: unknown }).value;
  if (typeof value !== "string") return;
  currentScopeOf(ctx).phase = value;
  if (!ctx.phaseNames.includes(value)) ctx.phaseNames.push(value);
}

// ── branch 声明提取（api.md §4.A E32 方案 iii；遍历后处理，零执行否决权）────────────

/**
 * callee 是否未被遮蔽的宿主 branch 标识符（词法遮蔽守卫——遮蔽子树内的同名调用不冒充
 * 声明；成员调用 .branch(...) 不猜）。非计算成员形态不认：branch 是裸标识符沙箱形参。
 */
function isBranchCallee(callee: acorn.Node, shadowed: boolean): boolean {
  if (shadowed) return false;
  return callee.type === "Identifier" && (callee as unknown as { name: string }).name === "branch";
}

/**
 * 语句列表内首个 branch 直接绑定声明（let/const/var 声明语句或 function branch 定义）的
 * 语句序；无 → -1。绑定自声明点起向后遮蔽同级后续语句（词法作用域；var 的函数级提升
 * 不做全函数上溯——保守方向是遮蔽守卫只多不少，提取宁缺勿伪造）。直通 shim 形态是原语
 * 本体（zcode 壳级承载，裁决 ②），不构成遮蔽、不入索引。
 */
function directBranchBindingIndex(stmts: readonly acorn.Node[]): number {
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i] as acorn.Node;
    if (stmt.type === "VariableDeclaration") {
      const decls = (stmt as unknown as { declarations?: acorn.Node[] }).declarations ?? [];
      const branchDecls = decls.filter((d) => isIdentifierNamed((d as unknown as { id?: acorn.Node }).id, "branch"));
      // 全部声明都是直通 shim → 不遮蔽（zcode 壳 shim 同语句可有后续声明）
      if (branchDecls.length > 0 && !branchDecls.every((d) => isBranchPassthroughShim((d as unknown as { init?: acorn.Node | null }).init))) return i;
    }
    if (stmt.type === "FunctionDeclaration" && isIdentifierNamed((stmt as unknown as { id?: acorn.Node | null }).id, "branch")) return i;
  }
  return -1;
}

/** 本节点是否引入名为 branch 的词法绑定（遮蔽守卫的节点级判定；宿主直通 shim 形态除外——
 * zcode 壳级 (label, fn) => fn() 与沙箱第 8 形参同义（裁决 ②），是原语本体不是遮蔽）。 */
function introducesBranchBinding(node: acorn.Node): boolean {
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "CatchClause": {
      const params = node.type === "CatchClause"
        ? [(node as unknown as { param?: acorn.Node | null }).param]
        : (node as unknown as { params?: acorn.Node[] }).params ?? [];
      return params.some((p) => p !== undefined && p !== null && isIdentifierNamed(p, "branch"));
    }
    case "VariableDeclarator": {
      const decl = node as unknown as { id?: acorn.Node; init?: acorn.Node | null };
      if (isIdentifierNamed(decl.id, "branch") && isBranchPassthroughShim(decl.init)) return false; // 直通 shim = 原语本体
      return isIdentifierNamed(decl.id, "branch");
    }
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      return isIdentifierNamed((node as unknown as { local?: acorn.Node }).local, "branch");
    case "ClassDeclaration":
      return isIdentifierNamed((node as unknown as { id?: acorn.Node | null }).id, "branch");
    default:
      return false;
  }
}

/**
 * branch 直通 shim 判定（zcode 壳级直通的唯一认可形态，与 BRANCH_SHIM_LITERAL 同构）：
 * (label, fn) => fn() / (label, fn) => { return fn(); } / function(label, fn) { return fn(); }。
 * 语义等价于沙箱第 8 形参（裸转发，零包裹零上下文）——声明它不构成遮蔽；其余形态
 * （改参数、包逻辑、改转发目标）均为真实重声明，遮蔽子树回退线性。
 */
function isBranchPassthroughShim(init: acorn.Node | null | undefined): boolean {
  if (init === undefined || init === null) return false;
  if (!FUNCTION_TYPES.has(init.type)) return false;
  const params = (init as unknown as { params?: acorn.Node[] }).params ?? [];
  if (params.length !== 2) return false;
  if (!isIdentifierNamed(params[0], "label") || !isIdentifierNamed(params[1], "fn")) return false;
  const body = shimForwardBodyOf(init);
  if (body?.type !== "CallExpression") return false;
  const callee = (body as unknown as AcornCall).callee;
  return callee.type === "Identifier" && isIdentifierNamed(callee, "fn") && (body as unknown as AcornCall).arguments.length === 0;
}

/** shim 转发表达式：块体取唯一 return 的实参（非 return / 非单语句 → undefined）；表达式体直接取。 */
function shimForwardBodyOf(init: acorn.Node): acorn.Node | undefined {
  const raw = (init as unknown as { body?: acorn.Node }).body;
  if (raw?.type !== "BlockStatement") return raw;
  const stmts = (raw as unknown as { body?: unknown }).body;
  if (!Array.isArray(stmts) || stmts.length !== 1) return undefined;
  const only = stmts[0] as acorn.Node;
  if (only.type !== "ReturnStatement") return undefined;
  return (only as unknown as { argument?: acorn.Node | null }).argument ?? undefined;
}

function isIdentifierNamed(node: acorn.Node | null | undefined, name: string): boolean {
  return node !== undefined && node !== null && node.type === "Identifier" && (node as unknown as { name: string }).name === name;
}

/**
 * 遍历后处理：branch 声明记录 → BranchRegion[]。
 *
 * 提取门槛（不满足即线性回退，零报错零否决）：label 静态（字符串字面量/无插值模板串）；
 * 声明点不在循环体内（loopNest = 0——循环内声明是跨迭代边界形态）；回调为块体函数。
 * 臂结构识别：回调体顶层单 if/else → then/else（无 else → then/bypass，else-if/switch
 * 等不可拆形态降 body）；顶层 Promise.all/allSettled 数组元素按源码序 → arm-N；透明
 * 进入一个由声明完整词法包裹的循环 body 识别上述结构（case 50 承接）；其余降单 body 臂。
 * 调用点归属最内层嵌套声明；branchId 按产出 region 的源码序编号。
 */
function extractBranchRegions(records: readonly BranchCallRecord[], siteRanges: readonly SiteRange[], siteByCallNode: ReadonlyMap<acorn.Node, number>): BranchRegion[] {
  if (records.length === 0) return [];
  const eligible: EligibleBranchCall[] = [];
  for (const rec of records) {
    const label = staticLabelOf(rec.labelNode);
    if (label === undefined) continue; // 动态 label：不产 region，线性回退
    if (rec.loopNest > 0) continue; // 循环内声明：跨迭代边界，线性回退
    const body = callbackBodyOf(rec.callbackNode);
    if (body === undefined) continue; // 非块体回调：不猜结构
    const bodyRange = rangeOf(body.block, rec.node);
    eligible.push({ ...rec, label, callStart: rec.node.start, callEnd: rec.node.end, bodyStart: bodyRange.start, bodyEnd: bodyRange.end });
  }
  if (eligible.length === 0) return [];

  // 调用点 → 最内层包含声明（嵌套 region 的点归内层，外层臂不再收集）。
  const regionOfSite = new Map<number, EligibleBranchCall>();
  for (const site of siteRanges) {
    let inner: EligibleBranchCall | undefined;
    for (const rec of eligible) {
      if (site.start >= rec.bodyStart && site.end <= rec.bodyEnd) {
        if (inner === undefined || rec.bodyEnd - rec.bodyStart < inner.bodyEnd - inner.bodyStart) inner = rec;
      }
    }
    if (inner !== undefined) regionOfSite.set(site.id, inner);
  }

  const regions: BranchRegion[] = eligible.map((rec, index) => {
    const ownSites = siteRanges.filter((site) => regionOfSite.get(site.id) === rec).map((site) => site.id);
    const arms = recognizeArms(rec, ownSites, siteRanges, regionOfSite);
    // 词法嵌套父 region：callback 体严格包含本声明调用的最小外层声明。
    let parent: EligibleBranchCall | undefined;
    for (const other of eligible) {
      if (other === rec) continue;
      if (rec.callStart >= other.bodyStart && rec.callEnd <= other.bodyEnd) {
        if (parent === undefined || other.bodyEnd - other.bodyStart < parent.bodyEnd - parent.bodyStart) parent = other;
      }
    }
    const parentIndex = parent !== undefined ? eligible.indexOf(parent) : -1;
    // body 臂降级诊断（仅诊断 token，不进用户可见文本，不阻断执行）。
    const bodyFallback = arms.length === 1 && (arms[0] as BranchArm).armId === "body";
    return {
      branchId: `branch-${index + 1}`,
      label: rec.label,
      phase: rec.phase,
      ...(parentIndex >= 0 ? { parentBranchId: `branch-${parentIndex + 1}` } : {}),
      loopNest: rec.loopNest,
      arms,
      ...(bodyFallback ? { unsupportedReason: "body-fallback: callback body has no single if/else or Promise.all at top level" } : {}),
      ...entryJoinOf(rec, siteByCallNode),
    } satisfies BranchRegion;
  });
  return regions;
}

function rangeOf(node: acorn.Node, fallback: acorn.Node): { start: number; end: number } {
  if (typeof node.start === "number" && typeof node.end === "number") return { start: node.start, end: node.end };
  return { start: fallback.start, end: fallback.end };
}

/** 回调块体（块节点 + 语句列表）；非块体（表达式体）不猜结构返回 undefined。 */
function callbackBodyOf(callback: acorn.Node): { block: acorn.Node; stmts: acorn.Node[] } | undefined {
  if (!FUNCTION_TYPES.has(callback.type)) return undefined;
  const block = (callback as unknown as { body?: acorn.Node | null }).body;
  if (block === undefined || block === null || block.type !== "BlockStatement") return undefined;
  const stmts = (block as unknown as { body?: unknown }).body;
  return Array.isArray(stmts) ? { block, stmts: stmts as acorn.Node[] } : undefined;
}

/** label 静态性：字符串字面量或无插值模板串 → 完整文本；其余（变量/拼接/含插值）→ undefined。 */
function staticLabelOf(labelNode: acorn.Node): string | undefined {
  if (labelNode.type === "Literal") {
    const value = (labelNode as unknown as { value?: unknown }).value;
    return typeof value === "string" ? value : undefined;
  }
  if (labelNode.type === "TemplateLiteral") {
    const tpl = labelNode as unknown as { expressions?: unknown[]; quasis?: Array<{ value?: { cooked?: string } }> };
    if ((tpl.expressions?.length ?? 0) > 0) return undefined; // 含插值 = 动态 label
    return (tpl.quasis ?? []).map((q) => q.value?.cooked ?? "").join("");
  }
  return undefined;
}

/**
 * 臂结构识别。ownSites = 本 region 最内层调用点（源码序）；siteRangeOf/regionOfSite
 * 供臂范围收集（臂内点 = 词法落在本臂范围、且最内层归属为本 region 的点）。
 */
function recognizeArms(
  rec: EligibleBranchCall,
  ownSites: number[],
  siteRanges: readonly SiteRange[],
  regionOfSite: ReadonlyMap<number, EligibleBranchCall>,
): BranchArm[] {
  const sitesInRange = (start: number, end: number): number[] =>
    ownSites.filter((id) => {
      const site = siteRanges.find((s) => s.id === id);
      return site !== undefined && site.start >= start && site.end <= end;
    });
  const bodyFallback = (): BranchArm[] => [
    {
      armId: "body",
      armSeq: 1,
      callSiteIds: [...ownSites],
    },
  ];

  const recognize = (stmts: readonly acorn.Node[], allowLoopTransparent: boolean): BranchArm[] => {
    // 注释型语句（phase()/log() 直调）不参与结构判定——annotation 不降级结构识别。
    const structural = stmts.filter((s) => !isAnnotationStatement(s));
    if (structural.length !== 1) return bodyFallback();
    const stmt = structural[0] as acorn.Node;
    if (stmt.type === "IfStatement") {
      const ifNode = stmt as unknown as { consequent?: acorn.Node; alternate?: acorn.Node | null };
      if (ifNode.consequent === undefined) return bodyFallback();
      // else-if（alternate 是另一 IfStatement）不可静态拆臂 → body 降级，不猜分叉。
      if (ifNode.alternate !== undefined && ifNode.alternate !== null && ifNode.alternate.type === "IfStatement") return bodyFallback();
      const thenRange = rangeOf(ifNode.consequent, rec.node);
      const thenArm: BranchArm = { armId: "then", armSeq: 1, callSiteIds: sitesInRange(thenRange.start, thenRange.end) };
      if (ifNode.alternate !== undefined && ifNode.alternate !== null) {
        const elseRange = rangeOf(ifNode.alternate, rec.node);
        return [thenArm, { armId: "else", armSeq: 2, callSiteIds: sitesInRange(elseRange.start, elseRange.end) }];
      }
      return [thenArm, { armId: "bypass", armSeq: 2, callSiteIds: [] }];
    }
    if (LOOP_TYPES.has(stmt.type) && allowLoopTransparent) {
      // case 50 承接：透明进入一个由本声明完整词法包裹的循环 body 识别上述结构；
      // region 仍从外层声明开始，成员点 loopNest 已由遍历期计过，不再递增。
      const innerBody = loopBodyStmts(stmt);
      return innerBody === undefined ? bodyFallback() : recognize(innerBody, false);
    }
    const parallel = promiseAllArms(stmt, rec, sitesInRange);
    return parallel ?? bodyFallback();
  };

  const body = callbackBodyOf(rec.callbackNode);
  return body === undefined ? [] : recognize(body.stmts, true);
}

/** 循环体语句列表（块体取 body 数组；单语句体包装为单元素数组）；不可判定 → undefined。 */
function loopBodyStmts(loop: acorn.Node): readonly acorn.Node[] | undefined {
  const body = (loop as unknown as { body?: acorn.Node }).body;
  if (body === undefined || body === null) return undefined;
  if (body.type === "BlockStatement") {
    const stmts = (body as unknown as { body?: unknown }).body;
    return Array.isArray(stmts) ? (stmts as acorn.Node[]) : undefined;
  }
  return [body];
}

/**
 * 注释型语句判定：phase("x") / log(...) 直调表达式语句（annotation 不参与臂数结构判定，
 * 不触发 body 降级——region 内 phase() 只影响后续 callSite 自身 phase，log 是编排日志）。
 */
function isAnnotationStatement(stmt: acorn.Node): boolean {
  if (stmt.type !== "ExpressionStatement") return false;
  let expr: acorn.Node | undefined = (stmt as unknown as { expression?: acorn.Node }).expression;
  if (expr?.type === "AwaitExpression") expr = (expr as unknown as { argument?: acorn.Node }).argument;
  if (expr?.type !== "CallExpression") return false;
  const callee = (expr as unknown as AcornCall).callee;
  return callee.type === "Identifier" && ((callee as unknown as { name: string }).name === "phase" || (callee as unknown as { name: string }).name === "log");
}

/**
 * 顶层 Promise.all / Promise.allSettled 识别：语句形态容忍 ExpressionStatement（含 await
 * 包装）与单声明 VariableDeclaration；实参必须是全元素在场的数组表达式（空洞/展开不猜）。
 * 元素按源码序 → arm-N，armSeq = N。
 */
function promiseAllArms(
  stmt: acorn.Node,
  rec: EligibleBranchCall,
  sitesInRange: (start: number, end: number) => number[],
): BranchArm[] | undefined {
  const expr = unwrappedStatementExpression(stmt);
  if (expr === undefined || !isPromiseAllCall(expr)) return undefined;
  const elements = promiseAllArrayElements(expr);
  if (elements === undefined) return undefined;
  const arms: BranchArm[] = [];
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (el === undefined || el === null) return undefined; // 空洞/越界：不猜，降 body
    if ((el as unknown as { type?: string }).type === "SpreadElement") return undefined;
    const range = rangeOf(el, rec.node);
    arms.push({ armId: `arm-${i + 1}`, armSeq: i + 1, callSiteIds: sitesInRange(range.start, range.end) });
  }
  return arms;
}

/** 语句解包为表达式：ExpressionStatement / 单声明 VariableDeclaration，剥 await 包装。 */
function unwrappedStatementExpression(stmt: acorn.Node): acorn.Node | undefined {
  let expr: acorn.Node | undefined;
  if (stmt.type === "ExpressionStatement") expr = (stmt as unknown as { expression?: acorn.Node }).expression;
  else if (stmt.type === "VariableDeclaration") {
    const decls = (stmt as unknown as { declarations?: acorn.Node[] }).declarations ?? [];
    expr = decls.length === 1 ? (decls[0] as unknown as { init?: acorn.Node | null }).init ?? undefined : undefined;
  }
  if (expr?.type === "AwaitExpression") expr = (expr as unknown as { argument?: acorn.Node }).argument;
  return expr;
}

/** 是否顶层 Promise.all / Promise.allSettled 调用（非计算成员；别名/解构不猜）。 */
function isPromiseAllCall(expr: acorn.Node | undefined): boolean {
  if (expr === undefined || expr.type !== "CallExpression") return false;
  const callee = (expr as unknown as AcornCall).callee;
  if (callee.type !== "MemberExpression") return false;
  const member = callee as unknown as { computed?: boolean; object?: acorn.Node; property?: acorn.Node };
  if (member.computed === true || member.object?.type !== "Identifier" || (member.object as unknown as { name: string }).name !== "Promise") return false;
  const prop = member.property;
  if (prop?.type !== "Identifier" || (prop as unknown as { name: string }).name !== "all" && (prop as unknown as { name: string }).name !== "allSettled") return false;
  return true;
}

/** Promise.all 首参全元素数组（空洞/展开/空数组/非数组 → undefined，不猜）。 */
function promiseAllArrayElements(expr: acorn.Node): Array<acorn.Node | null> | undefined {
  const first = (expr as unknown as AcornCall).arguments[0];
  if (first === undefined || first.type !== "ArrayExpression") return undefined;
  const elements = (first as unknown as { elements?: Array<acorn.Node | null> }).elements ?? [];
  if (elements.length === 0) return undefined;
  return elements;
}

/**
 * entry/join：同一语句列表内的声明语句前/后最近一条直接 agent 派发语句（语句本身是
 * agent 调用/await agent 调用或 const x = await agent(...) 形态；不下钻嵌套控制流与
 * 函数边界——同词法层级、同一迭代边界；不确定缺省，不跨列表拼接）。
 */
function entryJoinOf(
  rec: EligibleBranchCall,
  siteByCallNode: ReadonlyMap<acorn.Node, number>,
): { entrySiteId?: number; joinSiteId?: number } {
  const list = rec.enclosingList;
  if (list === undefined) return {};
  let stmtIndex = -1;
  for (let i = 0; i < list.length; i++) {
    const stmt = list[i] as acorn.Node;
    if (stmt.start <= rec.callStart && rec.callEnd <= stmt.end) {
      stmtIndex = i;
      break;
    }
  }
  if (stmtIndex < 0) return {};
  const out: { entrySiteId?: number; joinSiteId?: number } = {};
  for (let i = stmtIndex - 1; i >= 0; i--) {
    const id = directAgentSiteOf(list[i] as acorn.Node, siteByCallNode);
    if (id !== undefined) {
      out.entrySiteId = id;
      break;
    }
  }
  for (let i = stmtIndex + 1; i < list.length; i++) {
    const id = directAgentSiteOf(list[i] as acorn.Node, siteByCallNode);
    if (id !== undefined) {
      out.joinSiteId = id;
      break;
    }
  }
  return out;
}

/** 语句是否直接是一条 agent 派发语句（expr / await expr / const x = await agent(...)）。 */
function directAgentSiteOf(stmt: acorn.Node, siteByCallNode: ReadonlyMap<acorn.Node, number>): number | undefined {
  const expr = unwrappedStatementExpression(stmt);
  if (expr === undefined || expr.type !== "CallExpression") return undefined;
  const id = siteByCallNode.get(expr);
  return typeof id === "number" ? id : undefined;
}

// ── callerPhases 采集（api.md §4.A 规则 5；与遍历分离的后处理，含词法可达链闭包）────

/**
 * helper 调用方 phase 集 → 回填各 helperOf 调用点：
 * ① 直接集 = 该 helper 标识符调用点的非 null phase（去重保源码首现序）；
 * ② 链闭包 = helper G 的调用点落在 helper P 内且 phase null → G 继承 P 的集合
 *   （不动点迭代；宇宙 = 全部出现过的 helper 名——含自身无 agent 点的中间转发层
 *   askCommitter ← runUnifiedCommit ← main，否则链闭包在中间层断裂）。环经集合
 *   不变性自然收敛。
 */
function resolveCallerPhases(callSites: CallSite[], helperCalls: readonly HelperCallRecord[]): void {
  const universe = collectHelperUniverse(helperCalls);
  if (universe.size === 0) return;
  const { direct, parentEdges } = partitionHelperCalls(helperCalls);
  closeCallerPhaseTransitive(direct, parentEdges);
  for (const site of callSites) {
    if (site.helperOf === undefined) continue;
    site.callerPhases = [...(direct.get(site.helperOf) ?? [])];
  }
}

/** 宇宙 = 全部出现过的 helper 名（含自身无 agent 点的中间转发层，否则链闭包断裂）。 */
function collectHelperUniverse(helperCalls: readonly HelperCallRecord[]): Set<string> {
  const universe = new Set<string>();
  for (const record of helperCalls) {
    universe.add(record.calleeName);
    if (record.enclosingHelper !== undefined) universe.add(record.enclosingHelper);
  }
  return universe;
}

/** 采集分诊：非 null phase 进 direct 桶（去重保源码首现序）；null 盒内直调产父边。 */
function partitionHelperCalls(helperCalls: readonly HelperCallRecord[]): {
  direct: Map<string, string[]>;
  parentEdges: Map<string, Set<string>>;
} {
  const direct = new Map<string, string[]>();
  const parentEdges = new Map<string, Set<string>>();
  for (const record of helperCalls) {
    if (record.phase !== null) {
      const bucket = direct.get(record.calleeName) ?? [];
      if (!bucket.includes(record.phase)) bucket.push(record.phase);
      direct.set(record.calleeName, bucket);
    } else if (record.enclosingHelper !== undefined) {
      const parents = parentEdges.get(record.calleeName) ?? new Set<string>();
      parents.add(record.enclosingHelper);
      parentEdges.set(record.calleeName, parents);
    }
  }
  return { direct, parentEdges };
}

/**
 * 链闭包不动点（helper 数有界；每轮至多新增元素，无进展即收敛）：helper G 的调用点
 * 落在 helper P 内且 phase null → G 继承 P 的集合（环经集合不变性自然收敛）。
 */
function closeCallerPhaseTransitive(direct: Map<string, string[]>, parentEdges: ReadonlyMap<string, Set<string>>): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, parents] of parentEdges) {
      const own = direct.get(name) ?? [];
      for (const parent of parents) {
        for (const phase of direct.get(parent) ?? []) {
          if (!own.includes(phase)) {
            own.push(phase);
            changed = true;
          }
        }
      }
      if (own.length > 0) direct.set(name, own);
    }
  }
}

// ── AST 形态辅助（acorn Node 结构窄化，禁 as 断言到具体字面量类型）────────────

type AcornCall = {
	callee: acorn.Node;
	arguments: acorn.Node[];
	start: number;
	end: number;
};

function isNode(value: unknown): value is acorn.Node {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

/** 收集 `import { agent as a }` 形态的本地别名（local 名 → agent 语义）。 */
function collectAgentImportAliases(program: acorn.Program): Set<string> {
  const aliases = new Set<string>(["agent"]);
  const walk = (node: acorn.Node): void => {
    if (node.type === "ImportSpecifier") {
      const spec = node as unknown as { imported?: acorn.Node; local?: acorn.Node };
      const imported = spec.imported;
      const local = spec.local;
      if (
        imported?.type === "Identifier" &&
				(imported as unknown as { name: string }).name === "agent" &&
				local?.type === "Identifier"
      ) {
        aliases.add((local as unknown as { name: string }).name);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) walk(child);
      } else if (isNode(value)) {
        walk(value);
      }
    }
  };
  walk(program);
  return aliases;
}

/**
 * callee 是否可静态判定为 agent 派发：标识符直调（含别名导入）或非计算成员
 * `.agent(...)`。别名导入集合之外的非 agent 名 → 非 agent。
 */
function isAgentCallee(callee: acorn.Node, agentAliases: ReadonlySet<string>): boolean {
  if (callee.type === "Identifier") {
    const name = (callee as unknown as { name: string }).name;
    return agentAliases.has(name);
  }
  if (callee.type === "MemberExpression") {
    const member = callee as unknown as { computed?: boolean; property?: acorn.Node };
    if (member.computed !== true && member.property?.type === "Identifier") {
      const name = (member.property as unknown as { name: string }).name;
      return agentAliases.has(name);
    }
  }
  return false;
}

/** callee 是否 phase 调用（标识符直调；workflow 方言无别名形态）。 */
function isPhaseCallee(callee: acorn.Node): boolean {
  return callee.type === "Identifier" && (callee as unknown as { name: string }).name === "phase";
}

/** 进入 node 子树时的 helper 名（具名函数/函数变量声明产名；匿名形态维持原值）。 */
function helperNameEntering(node: acorn.Node): string | undefined {
  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") {
    const id = (node as unknown as { id?: acorn.Node | null }).id;
    if (id?.type === "Identifier") return (id as unknown as { name: string }).name;
    return undefined;
  }
  if (node.type === "VariableDeclarator") {
    const decl = node as unknown as { id?: acorn.Node; init?: acorn.Node | null };
    const init = decl.init;
    if (decl.id?.type === "Identifier" && init !== undefined && init !== null && FUNCTION_TYPES.has(init.type)) {
      return (decl.id as unknown as { name: string }).name;
    }
  }
  return undefined;
}

/** 子节点循环深度：循环节点的 body 子树 +1，其余子树保持。 */
function childLoopNestOf(node: acorn.Node, key: string, loopNest: number): number {
  if (LOOP_TYPES.has(node.type) && key === "body") return loopNest + 1;
  return loopNest;
}

type NameExprInfo = {
	source: string;
	isLiteral: boolean;
	matchKind?: CallSiteMatchKind;
	literalValue?: string;
	patternSegments?: string[];
};

/**
 * 取 agent 名字实参的源码切片与形态分档：
 * - agent({ name }) → name 属性值表达式；agent("prompt", { name }) → 第二参对象的 name
 * - 缺 name 属性 → 记第一参原文（agent("prompt") / agent(promptExpr)）
 * - 字面量 → literal（literalValue）；模板串 / + 拼接链含 ≥1 非空字面量段 → pattern
 *   （patternSegments）；其余 wildcard。
 */
function nameExprOfAgent(call: AcornCall, source: string): NameExprInfo | undefined {
  const first = call.arguments[0];
  const second = call.arguments[1];
  if (first !== undefined && first.type === "ObjectExpression") {
    return objectNameOf(first, source);
  }
  if (second !== undefined && second.type === "ObjectExpression") {
    return objectNameOf(second, source);
  }
  return exprInfoOf(first, source);
}

function objectNameOf(obj: acorn.Node, source: string): NameExprInfo | undefined {
  const props = (obj as unknown as { properties?: acorn.Node[] }).properties ?? [];
  for (const prop of props) {
    const p = prop as unknown as { type: string; key?: acorn.Node; value?: acorn.Node };
    if (
      p.type === "Property" &&
			p.key?.type === "Identifier" &&
			(p.key as unknown as { name: string }).name === "name" &&
			p.value !== undefined
    ) {
      return exprInfoOf(p.value, source);
    }
  }
  // 对象无 name 键：名字实参缺省 → undefined（nameExpr 空串；多行对象原文会膨胀
  // wire 载荷，画布侧按「调用点 #N」降级命名）。
  return undefined;
}

function exprInfoOf(expr: acorn.Node | undefined, source: string): NameExprInfo | undefined {
  if (expr === undefined) return undefined;
  const rawSlice = source.slice(expr.start, expr.end);
  if (expr.type === "Literal" && typeof (expr as unknown as { value?: unknown }).value === "string") {
    return {
      source: rawSlice,
      isLiteral: true,
      matchKind: "literal",
      literalValue: (expr as unknown as { value: string }).value,
    };
  }
  // 模板串 / + 拼接链：含 ≥1 非空字面量段 → pattern（patternSegments，空洞隐含在相邻段间）；
  // 其余（变量 / 复杂表达式）→ wildcard。
  const segments = patternSegmentsOf(expr);
  if (segments !== undefined) {
    return { source: rawSlice, isLiteral: false, matchKind: "pattern", patternSegments: segments };
  }
  return { source: rawSlice, isLiteral: false, matchKind: "wildcard" };
}

/**
 * 模板串 / + 拼接链的有序静态段提取（api.md §4.A 规则 4）。
 * `pre${x}mid${y}suf` / "pre" + x + "mid" + y → ["pre", "mid", "suf"]；
 * 首尾空洞产空段（`${x}-r${y}` → ["", "-r", ""]）；全部段空（纯空洞或空串）→ undefined
 * （按 wildcard 归档——「含 ≥1 非空字符串字面量段」才成 pattern）。
 */
function patternSegmentsOf(expr: acorn.Node): string[] | undefined {
  const tokens = flattenNameParts(expr);
  if (tokens === undefined) return undefined;
  const segments: string[] = [];
  let current = "";
  let nonEmpty = false;
  let holeCount = 0;
  for (const token of tokens) {
    if (token === null) {
      segments.push(current);
      current = "";
      holeCount += 1;
    } else {
      current += token;
      if (token.length > 0) nonEmpty = true;
    }
  }
  segments.push(current);
  return nonEmpty ? segments : undefined; // 全段空（纯空洞/空串）→ 非法 pattern，按 wildcard 归档
}

/**
 * 扁平化模板串 / + 拼接链为 token 序：字符串字面量 → 其值（同段串接）；模板串递归展开；
 * + 链两侧递归；其余操作数（变量/调用/非 + 运算等一切非字符串字面量）→ null（空洞分隔）。
 * 恒有解（最劣 [null] = 单空洞 → 上层按全空段归 wildcard）。
 */
function flattenNameParts(expr: acorn.Node): Array<string | null> {
  if (expr.type === "Literal") {
    const value = (expr as unknown as { value?: unknown }).value;
    return typeof value === "string" ? [value] : [null];
  }
  if (expr.type === "TemplateLiteral") {
    const tpl = expr as unknown as { quasis?: Array<{ value?: { cooked?: string } }> };
    const quasis = tpl.quasis ?? [];
    const out: Array<string | null> = [];
    quasis.forEach((quasi, index) => {
      out.push(quasi.value?.cooked ?? "");
      if (index < quasis.length - 1) out.push(null);
    });
    return out;
  }
  if (expr.type === "BinaryExpression") {
    const bin = expr as unknown as { operator?: string; left?: acorn.Node; right?: acorn.Node };
    if (bin.operator === "+" && bin.left !== undefined && bin.right !== undefined) {
      return [...flattenNameParts(bin.left), ...flattenNameParts(bin.right)];
    }
    return [null];
  }
  return [null];
}

// ── 源码坐标（1-based；column = callee 起始列）───────────────────────────────

/** LF 字符码（换行判定；具名常量避免 no-magic-numbers）。 */
const CHAR_CODE_LF = 10;

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === CHAR_CODE_LF) line++;
  }
  return line;
}

function columnAt(source: string, offset: number): number {
  let col = 1;
  for (let i = offset - 1; i >= 0; i--) {
    if (source.charCodeAt(i) === CHAR_CODE_LF) break;
    col++;
  }
  return col;
}
