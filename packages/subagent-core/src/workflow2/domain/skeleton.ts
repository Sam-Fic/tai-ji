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
import type { CallSite, CallSiteMatchKind, CallSiteSkeleton } from "./skeleton-types.ts";

/** 循环节点类型（loopNest 计入的 AST 节点）。 */
const LOOP_TYPES = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);

/** 函数类节点（helper 名识别 + phase 盒判定；含箭头）。 */
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

export type { CallSite, CallSiteKind, CallSiteSkeleton, CallSiteMatchKind } from "./skeleton-types.ts";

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
      phases: [],
      declaredPhases,
      parsed: false,
      ...(err instanceof Error ? { parseError: err.message } : { parseError: "unknown parse failure" }),
    };
  }

  const agentAliases = collectAgentImportAliases(program);
  const callSites: CallSite[] = [];
  const phaseNames: string[] = [];
  const helperCalls: HelperCallRecord[] = [];
  // phase 盒栈：顶层盒恒在栈底；具名函数进入时压新盒（初值 null），退出弹栈。
  const scopes: PhaseScope[] = [{ phase: null, helper: undefined }];

  const visit = (node: acorn.Node, loopNest: number, helper: string | undefined): void => {
    if (node.type === "CallExpression") {
      const call = node as unknown as AcornCall;
      if (isAgentCallee(call.callee, agentAliases)) {
        const nameInfo = nameExprOfAgent(call, scriptSource);
        callSites.push({
          callSiteId: callSites.length + 1,
          kind: "agent",
          line: lineAt(scriptSource, call.start),
          column: columnAt(scriptSource, call.start),
          nameExpr: nameInfo?.source ?? "",
          ...(nameInfo?.matchKind !== undefined ? { matchKind: nameInfo.matchKind } : { matchKind: "wildcard" }),
          ...(nameInfo?.literalValue !== undefined ? { literalValue: nameInfo.literalValue } : {}),
          ...(nameInfo?.patternSegments !== undefined ? { patternSegments: nameInfo.patternSegments } : {}),
          ...(helper !== undefined ? { helperOf: helper } : {}),
          callerPhases: [],
          phase: currentScope().phase,
          loopNest,
          dynamicName: nameInfo?.isLiteral !== true,
        });
      } else {
        if (isPhaseCallee(call.callee)) {
          // 字面量实参 phase("x")：切当前盒的段（供 phases 序与盒内后续调用点归属）。
          const first = call.arguments[0];
          if (first !== undefined && first.type === "Literal") {
            const value = (first as unknown as { value?: unknown }).value;
            if (typeof value === "string") {
              currentScope().phase = value;
              if (!phaseNames.includes(value)) phaseNames.push(value);
            }
          }
        }
        // helper 标识符直调记录（Identifier callee、非 agent 名；MemberExpression 不猜）。
        if (call.callee.type === "Identifier") {
          const calleeName = (call.callee as unknown as { name: string }).name;
          if (!agentAliases.has(calleeName)) {
            helperCalls.push({ calleeName, phase: currentScope().phase, enclosingHelper: helper });
          }
        }
      }
    }
    const ownHelper = helperNameEntering(node);
    const childHelper = ownHelper ?? helper;
    // 具名函数（声明 / 具名函数表达式 / const 函数变量）压独立 phase 盒；匿名函数不压
    // （内联回调继承外层盒）。
    const pushedScope = ownHelper !== undefined && node.type !== "ArrowFunctionExpression";
    if (pushedScope) scopes.push({ phase: null, helper: ownHelper });
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      visitChild(value, childLoopNestOf(node, key, loopNest), childHelper);
    }
    if (pushedScope) scopes.pop();
  };

  function visitChild(value: unknown, loopNest: number, helper: string | undefined): void {
    if (Array.isArray(value)) {
      for (const child of value) visitChild(child, loopNest, helper);
    } else if (isNode(value)) {
      visit(value, loopNest, helper);
    }
  }

  function currentScope(): PhaseScope {
    return scopes[scopes.length - 1] as PhaseScope;
  }

  visit(program, 0, undefined);

  resolveCallerPhases(callSites, helperCalls);

  return {
    callSites,
    phases: phaseNames,
    declaredPhases,
    parsed: true,
  };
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
  const universe = new Set<string>();
  for (const record of helperCalls) {
    universe.add(record.calleeName);
    if (record.enclosingHelper !== undefined) universe.add(record.enclosingHelper);
  }
  if (universe.size === 0) return;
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
  // 不动点闭包（helper 数有界；每轮至多新增元素，无进展即收敛）。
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
  for (const site of callSites) {
    if (site.helperOf === undefined) continue;
    site.callerPhases = [...(direct.get(site.helperOf) ?? [])];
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
