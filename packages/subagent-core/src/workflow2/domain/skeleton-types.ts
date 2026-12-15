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

// ── branch 声明直通（api.md §4.A E32 方案 iii：首帧 AST 声明提取，零运行时事件）──────

/**
 * 臂 id 词表：then/else/bypass = 独占分支（if/else、无 else 独占路径）；arm-N = 并行第 N
 * 臂（Promise.all/allSettled 数组元素，N 恒等于 armSeq）；body = 声明内无可识别结构的
 * 标签化线性段降级。稳定 id 恒为小写词表形态，展示层可映射人类可读文案但不得改写 id。
 */
export type BranchArmId = "then" | "else" | "bypass" | "body" | `arm-${number}`;

/** 声明块内的一条臂（armSeq = 臂在声明块内的源码序，从 1 起）。 */
export type BranchArm = {
	armId: BranchArmId;
	armSeq: number;
	/** 本臂词法范围内直接包含的 agent 调用点（保源码序；嵌套 region 的点归最内层 region）。 */
	callSiteIds: number[];
};

/**
 * 显式 branch(label, fn) 声明提取出的静态分支区域（非 CFG、零执行否决权——只描述声明
 * 拓扑，运行证据经 I10 callSiteId→region/arm 映射挂接，绝不反向改写绑定）。
 */
export type BranchRegion = {
	/** branch-<region 源码序>，仅内部键，不显示源码坐标。 */
	branchId: string;
	/** branch 第一实参的完整静态文本（字符串字面量或无插值模板串）。 */
	label: string;
	/** 声明点所在 phase 盒；不覆盖臂内各 callSite 自身 phase。 */
	phase: string | null;
	/** 词法嵌套时的直接父 region（内层声明的 callback 落在外层声明的 callback 内）。 */
	parentBranchId?: string;
	/** 声明点循环嵌套深度；region 内调用点仍保留各自 loopNest。恒 0——循环体内声明是
	 * 跨迭代边界形态，按线性回退不提取（api.md §4.A 规则 1）。 */
	loopNest: number;
	/** 区域入口 = 同一语句列表中、声明语句之前的最近一条直接 agent 派发语句；不确定缺省。 */
	entrySiteId?: number;
	arms: BranchArm[];
	/** 区域汇合 = 同一语句列表、同一迭代边界内声明语句之后的首条直接 agent 派发语句；
	 * 不确定缺省，不跨迭代拼接、不建完整 CFG。 */
	joinSiteId?: number;
	/** body 等降级的诊断 token（仅测试/诊断用，不进用户可见文本、不阻断执行）。 */
	unsupportedReason?: string;
};

/** 静态骨架（只读派生，非聚合根成员；每次从不可变源码快照重算，不落盘）。 */
export type CallSiteSkeleton = {
	callSites: CallSite[];
	/** 仅显式 branch 声明；非 CFG，零执行否决权（api.md §4.A E32 方案 iii 定案）。 */
	branchRegions: BranchRegion[];
	/** 静态可见的阶段序（显式 phase() 字面量序，去重保序）。 */
	phases: string[];
	/** @pi-meta phases（补充/兜底）。 */
	declaredPhases: string[];
	/** false = 源码不可解析（画布退化为纯运行态；零否决权）。 */
	parsed: boolean;
	/** 不可解析原因（仅展示，不阻断任何流程）。 */
	parseError?: string;
}
