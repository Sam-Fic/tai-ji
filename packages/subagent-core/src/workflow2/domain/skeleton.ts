/**
 * 静态调用点骨架解析 parseCallSiteSkeleton（workflow-redesign trunk）。
 *
 * api.md「画布派生契约 A」：acorn 解析首帧 scriptSource 得 **agent 调用点**骨架。
 * 只认 callee 可静态判定为 agent 的调用（标识符直调 / 别名导入 / 非计算成员 .agent）；
 * phase 与 log 调用**不进骨架**——phase 调用只做段追踪，log 是编排日志不是派发点
 * （曾把 log 字符串实参当调用点全量画卡、67/70 卡 phase:null，2026-12 A1 波次裁掉）。
 *
 * 解析规则：
 * 1. phase 归属 = 源码线性序中最近包围的字面量实参 phase("x")（从该调用到下一个
 *    phase(...) 的词法区间）。循环内调用点不再置 null——真实 RFL 的 phase() 全在
 *    循环体内，置 null 曾致开跑前静态骨架全空（G4 缺口根因之一）；多轮歧义由
 *    loopNest 标注 + 运行期 phase.entered 列装配消解。
 * 2. loopNest = 循环祖先计数（循环 body 子树 +1），只做 ↻ 标注，不影响 phase 归属。
 * 3. 包在本地 helper 函数内的调用点标 helperOf=<helper 名>（failFastAgent 转发形态）：
 *    helper = 最近包围的具名函数祖先（FunctionDeclaration / FunctionExpression 的
 *    id、const x = <函数> 的 x）；匿名函数/箭头不产生 helper 名（askRepairAgent 回调
 *    派发点按普通调用点归属所在 phase 段）。
 * 4. nameExpr = 名字实参源码原文（agent({name}) / agent("prompt", {name}) 的 name 值；
 *    缺 name 记第一参原文）；字面量 isLiteral，其余 dynamicName。
 *
 * 零否决权：解析失败只置 parsed:false 并透出 parseError，绝不拒绝派发、不阻断 run
 * （与旧方言硬闸 R-A..R-G 的根本区别）。本文件零 IO（输入即源码字符串），
 * 供引擎主线程绑定 callSiteId 与后续画布消费。
 */

import * as acorn from "acorn";
import type { CallSite, CallSiteSkeleton } from "./skeleton-types.ts";

/** 循环节点类型（loopNest 计入的 AST 节点）。 */
const LOOP_TYPES = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);

/** 函数类节点（helper 名的识别范围；含箭头——匿名箭头不产名但换层）。 */
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

export type { CallSite, CallSiteKind, CallSiteSkeleton } from "./skeleton-types.ts";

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
  // phase 段追踪（流敏感）：字面量实参 phase("x") 开段；下一个 phase(...)（任意实参）关段。
  // 循环内不置 null（见头注规则 1）；函数体内调用点按词法位置取值（helper 定义在 phase
  // 之前 → null = 跨阶段转发点，画布按真实执行列渲染）。
  let currentPhase: string | null = null;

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
          ...(helper !== undefined ? { helperOf: helper } : {}),
          phase: currentPhase,
          loopNest,
          dynamicName: nameInfo?.isLiteral !== true,
        });
      } else if (isPhaseCallee(call.callee)) {
        // 字面量实参 phase("x")：切段（供 phases 序与后续调用点归属）。
        const first = call.arguments[0];
        if (first !== undefined && first.type === "Literal") {
          const value = (first as unknown as { value?: unknown }).value;
          if (typeof value === "string") {
            currentPhase = value;
            if (!phaseNames.includes(value)) phaseNames.push(value);
          }
        }
      }
    }
    const childHelper = helperNameEntering(node) ?? helper;
    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      visitChild(value, childLoopNestOf(node, key, loopNest), childHelper);
    }
  };

  function visitChild(value: unknown, loopNest: number, helper: string | undefined): void {
    if (Array.isArray(value)) {
      for (const child of value) visitChild(child, loopNest, helper);
    } else if (isNode(value)) {
      visit(value, loopNest, helper);
    }
  }

  visit(program, 0, undefined);

  return {
    callSites,
    phases: phaseNames,
    declaredPhases,
    parsed: true,
  };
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
	literalValue?: string;
};

/**
 * 取 agent 名字实参的源码切片：
 * - agent({ name }) → name 属性值表达式；agent("prompt", { name }) → 第二参对象的 name
 * - 缺 name 属性 → 记第一参原文（agent("prompt") / agent(promptExpr)）
 * 字面量原样（raw 切片）、模板串保留 ${} 结构、变量名原样。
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
    return { source: rawSlice, isLiteral: true, literalValue: (expr as unknown as { value: string }).value };
  }
  // 模板串 / 变量 / 其他表达式：源码原文 + dynamicName: true。
  return { source: rawSlice, isLiteral: false };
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
