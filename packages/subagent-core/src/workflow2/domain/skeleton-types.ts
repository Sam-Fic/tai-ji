/**
 * 静态骨架类型（api.md「画布派生契约 A」的代码单源；与实现分文件保持类型零 acorn 依赖，
 * 画布/绑定消费方无需引 acorn）。
 */

export type CallSiteKind = "agent" | "phase" | "log";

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
	/** 该调用由同文件 helper 转发时记录 helper 名（如 failFastAgent）。 */
	helperOf?: string;
	/** 所属静态 phase 段（null = 循环体内多阶段调用点 / 无前导字面量 phase）。 */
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
