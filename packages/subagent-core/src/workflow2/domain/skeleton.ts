/**
 * 静态调用点骨架解析 parseCallSiteSkeleton（workflow-redesign trunk）。
 *
 * api.md「画布派生契约 A」：acorn 解析首帧 scriptSource 得 CallSite 骨架
 * （agent/phase/log 裸调用全集；nameExpr = 名字实参源码原文；phase 段 = 最近一个
 * 字面量实参 phase(...) 到下一个 phase(...) 之间的区间；loopNest = 循环嵌套深度）。
 *
 * 零否决权：解析失败只置 parsed:false 并透出 parseError，绝不拒绝派发、不阻断 run
 * （与旧方言硬闸 R-A..R-G 的根本区别）。本文件零 IO（输入即源码字符串），
 * 供引擎主线程绑定 callSiteId 与后续画布消费。
 */

import * as acorn from "acorn";
import type { CallSite, CallSiteKind, CallSiteSkeleton } from "./skeleton-types.ts";

/** 循环节点类型（loopNest 计入的 AST 节点）。 */
const LOOP_TYPES = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);

/** 裸调用识别的三类 callee 名。 */
const CALL_KINDS: Readonly<Record<string, CallSiteKind>> = {
	agent: "agent",
	phase: "phase",
	log: "log",
};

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

	const callSites: CallSite[] = [];
	const phaseNames: string[] = [];
	// phase 段追踪：字面量实参 phase("x") 开段；下一个 phase(...)（任意实参）关段。
	// 循环体内的调用点（loopNest > 0）跨多段 → phase 置 null（api.md 解析规则 3）。
	let currentPhase: string | null = null;

	const visit = (node: acorn.Node, loopNest: number): void => {
		if (node.type === "CallExpression") {
			const call = node as unknown as AcornCall;
			const kind = calleeKindOf(call.callee);
			if (kind !== undefined) {
				const nameInfo = nameExprOf(kind, call, scriptSource);
				if (kind === "phase" && nameInfo?.isLiteral === true && nameInfo.literalValue !== undefined) {
					// 字面量实参 phase("x")：切段。
					const phaseValue = nameInfo.literalValue;
					currentPhase = phaseValue;
					if (!phaseNames.includes(phaseValue)) phaseNames.push(phaseValue);
				}
				const owningPhase = loopNest > 0 ? null : currentPhase;
				callSites.push({
					callSiteId: callSites.length + 1,
					kind,
					line: lineAt(scriptSource, call.start),
					column: columnAt(scriptSource, call.start),
					nameExpr: nameInfo?.source ?? "",
					phase: owningPhase,
					loopNest,
					dynamicName: nameInfo?.isLiteral !== true,
				});
			}
		}
		if (LOOP_TYPES.has(node.type)) {
			// body 子树计 +1 深度，其余子节点（test/update/left/right 等）保持当前深度。
			const loop = node as unknown as { body?: acorn.Node };
			for (const key of Object.keys(node)) {
				if (key === "type" || key === "start" || key === "end") continue;
				const value = (node as unknown as Record<string, unknown>)[key];
				const childLoopNest = key === "body" ? loopNest + 1 : loopNest;
				visitChild(value, childLoopNest);
			}
			void loop;
			return;
		}
		for (const key of Object.keys(node)) {
			if (key === "type" || key === "start" || key === "end") continue;
			visitChild((node as unknown as Record<string, unknown>)[key], loopNest);
		}
	};

	function visitChild(value: unknown, loopNest: number): void {
		if (Array.isArray(value)) {
			for (const child of value) visitChild(child, loopNest);
		} else if (isNode(value)) {
			visit(value, loopNest);
		}
	}

	visit(program, 0);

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
}

function isNode(value: unknown): value is acorn.Node {
	return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

function calleeKindOf(callee: acorn.Node): CallSiteKind | undefined {
	if (callee.type === "Identifier") {
		return CALL_KINDS[(callee as unknown as { name: string }).name];
	}
	return undefined;
}

type NameExprInfo = {
	source: string;
	isLiteral: boolean;
	literalValue?: string;
}

/**
 * 取名字实参的源码切片（api.md 解析规则 2）：
 * - agent({ name }) → name 属性值表达式；agent("prompt", { name }) → 第二参对象的 name
 * - phase("x") / log("msg") → 第一参
 * 字面量原样（raw 切片）、模板串保留 ${} 结构、变量名原样。
 */
function nameExprOf(kind: CallSiteKind, call: AcornCall, source: string): NameExprInfo | undefined {
	if (kind === "phase" || kind === "log") {
		return exprInfoOf(call.arguments[0], source);
	}
	const first = call.arguments[0];
	const second = call.arguments[1];
	if (first !== undefined && first.type === "ObjectExpression") {
		return objectNameOf(first, source);
	}
	if (second !== undefined && second.type === "ObjectExpression") {
		return objectNameOf(second, source);
	}
	// agent("prompt") / agent(promptExpr)：名字实参缺省 → 记第一参原文。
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

function lineAt(source: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < source.length; i++) {
		if (source.charCodeAt(i) === 10 /* \n */) line++;
	}
	return line;
}

function columnAt(source: string, offset: number): number {
	let col = 1;
	for (let i = offset - 1; i >= 0; i--) {
		if (source.charCodeAt(i) === 10 /* \n */) break;
		col++;
	}
	return col;
}
