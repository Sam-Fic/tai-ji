/**
 * 静态骨架类型（api.md「画布派生契约 A」的代码单源；与实现分文件保持类型零 acorn 依赖，
 * 画布/绑定消费方无需引 acorn）。
 */

export type CallSiteKind = "agent" | "phase" | "log";

/** 名字实参的静态形态三档（api.md §4.A：literal > pattern（模板串与 + 拼接链）> wildcard）。 */
export type CallSiteMatchKind = "literal" | "pattern" | "wildcard";

/** 静态调用点（源码序混编同一序列，1..N）。 */
export type CallSite = {
	callSiteId: number;
	kind: CallSiteKind;
	/** 1-based 行号。 */
	line: number;
	/** 1-based 列号（callee 起始列）。 */
	column: number;
	/**
	 * 名字实参的源码原文：字面量原样 / 模板串保留 ${} 结构 / 变量名原样。
	 * 空串 = 无名字实参形态。
	 */
	nameExpr: string;
	/** AST 静态判定：literal | pattern（模板串与 + 拼接链）| wildcard（不透明变量/复杂表达式/空）。 */
	matchKind: CallSiteMatchKind;
	/** matchKind === "literal" 时的去引号精确字面值。 */
	literalValue?: string;
	/** matchKind === "pattern" 时的有序静态段数组（空洞隐含在相邻段之间；含 ≥1 非空段）。 */
	patternSegments?: string[];
	/** 该调用由同文件 helper 转发时记录 helper 名（如 failFastAgent）。 */
	helperOf?: string;
	/**
	 * 直接调用方的静态 phase 集合（去重保源码首现序；与定义点 phase 独立；开跑前归列依据）。
	 * helper 转发链按词法可达闭包展开（helper 调用点落在另一 helper 内时继承其调用方集合）；
	 * 直接 agent 点或无已知调用方的 helper 点为空数组。
	 */
	callerPhases: string[];
	/** 所属静态 phase 段（具名函数定义开启独立 phase 盒初值 null；内联回调继承外层 phase）。 */
	phase: string | null;
	/** 循环嵌套深度（0 = 不在循环体内）。 */
	loopNest: number;
	/** nameExpr 是否非常量（true 时画布显示表达式原文而非推测值）。 */
	dynamicName: boolean;
}

/** 静态骨架（只读派生，非聚合根成员；每次从不可变源码快照重算，不落盘）。 */
export type CallSiteSkeleton = {
	callSites: CallSite[];
	/** 静态可见的阶段序（显式 phase() 字面量序，去重保序）。 */
	phases: string[];
	/** @pi-meta phases（补充/兜底）。 */
	declaredPhases: string[];
	/** false = 源码不可解析（画布退化为纯运行态；零否决权）。 */
	parsed: boolean;
	/** 不可解析原因（仅展示，不阻断任何流程）。 */
	parseError?: string;
}
