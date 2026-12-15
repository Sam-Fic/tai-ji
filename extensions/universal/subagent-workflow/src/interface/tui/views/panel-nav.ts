/**
 * TUI 面板导航与按键裁决（纯函数，零 pi 依赖，可单测）。
 *
 * 三级导航（api.md 面板契约）：L0 = PhaseOccurrence 列表 → L1 = 步骤列表 →
 * L2 = 完整步骤事实（滚动）。`↑/↓` 移动，`Enter` 下钻或展开结果，`Esc` 返回/
 * 关闭，`PgUp/PgDn/Home/End` 滚动；`a` 中止 / `s` 导出为动作（由组件执行，
 * 本模块只裁决），escape/ctrl+c 在 L0 关闭面板。
 *
 * 选择随最新折叠视图 clamp（clampPanelNav）——已消失的 occurrence/步骤不保留
 * 伪节点（旧实现的 agentIdx 悬空缺陷在此构造性消除）。
 */

/**
 * 导航键词表（pi-tui KeyId 的面板子集；matchesKey 注入参数类型用本联合——
 * 真 pi-tui 的 matchesKey(data, KeyId) 结构兼容本签名）。
 */
export type PanelNavKeyId =
	| "escape"
	| "ctrl+c"
	| "up"
	| "down"
	| "enter"
	| "pageUp"
	| "pageDown"
	| "home"
	| "end";

/** 按键语义（组件据 action 执行副作用；纯状态更新已回写在 state 里）。 */
export type PanelKeyAction =
	| { kind: "state" }
	| { kind: "close" }
	| { kind: "abort" }
	| { kind: "export" }
	| { kind: "scroll"; key: PanelScrollKey };

export type PanelLevel = 0 | 1 | 2;

export interface PanelNavState { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	level: PanelLevel;
	/** L0/L1 当前 occurrence（occurrences 下标）。 */
	occIdx: number;
	/** L1/L2 当前步骤（当前 occurrence 的 stepIndices 下标）。 */
	stepIdx: number;
	/** L2 result 摘要展开态（Enter 切换）。 */
	expanded: boolean;
	/** L2 详情滚动 offset（render 路径 clamp 收敛）。 */
	scrollOffset: number;
	/** L2 运行中步骤钉底跟随（用户 PgUp 后置 false，End/PgDn 到底恢复）。 */
	followTail: boolean;
}

export function initialPanelNavState(): PanelNavState {
	return {
		level: 0,
		occIdx: 0,
		stepIdx: 0,
		expanded: false,
		scrollOffset: 0,
		followTail: true,
	};
}

/** clamp 所需的形状（组件从 PanelModel 派生；纯函数不依赖完整模型）。 */
export interface PanelNavShape { // oe-exempt:20261214:framework:类型契约先行（ports/wire 形状接口，单实现常态——面板组件/纯模型/命令解析的单一定义面）
	occurrenceCount: number;
	/** 指定 occurrence 的步骤数（含未归属分组的兜底计数由组件并入）。 */
	stepCountOf: (occIdx: number) => number;
}

/** 选择随最新折叠视图 clamp（渲染前调用；返回收敛后的新状态，不原地改）。 */
export function clampPanelNav(state: PanelNavState, shape: PanelNavShape): PanelNavState {
	const next = { ...state };
	if (shape.occurrenceCount === 0) {
		next.occIdx = 0;
		next.stepIdx = 0;
		return next;
	}
	if (next.occIdx >= shape.occurrenceCount) next.occIdx = shape.occurrenceCount - 1;
	if (next.occIdx < 0) next.occIdx = 0;
	const steps = shape.stepCountOf(next.occIdx);
	if (steps === 0) {
		next.stepIdx = 0;
		return next;
	}
	if (next.stepIdx >= steps) next.stepIdx = steps - 1;
	if (next.stepIdx < 0) next.stepIdx = 0;
	return next;
}

/** L2 滚动键词表（processPanelKey 识别 → 组件调 applyPanelScroll 数值收敛）。 */
export type PanelScrollKey = "pageUp" | "pageDown" | "home" | "end";

/**
 * L2 滚动数值收敛：max = max(0, contentLines - viewportHeight)。
 * followTail 语义：运行中步骤钉底，用户上滚停止跟随，翻到底/End 恢复。
 */
export function applyPanelScroll(
	key: PanelScrollKey,
	state: { scrollOffset: number; followTail: boolean },
	viewportHeight: number,
	contentLines: number,
): { scrollOffset: number; followTail: boolean } {
	const viewH = Math.max(1, viewportHeight);
	const max = Math.max(0, contentLines - viewH);
	const off = state.scrollOffset;
	switch (key) {
		case "pageUp":
			return { scrollOffset: Math.max(0, off - viewH), followTail: false };
		case "pageDown": {
			const next = Math.min(max, off + viewH);
			return { scrollOffset: next, followTail: next >= max };
		}
		case "home":
			return { scrollOffset: 0, followTail: false };
		case "end":
			return { scrollOffset: max, followTail: true };
	}
}

/**
 * 面板按键裁决（纯；matchesKey 注入以便单测以简化映射驱动）。
 *
 * 返回更新后的 state 与组件应执行的动作：
 * - escape/ctrl+c：L0 → close；否则降一级（清展开/滚动态）。
 * - pageUp/pageDown/home/end：仅 L2 滚动。
 * - up/down：L0 移动 occurrence（重置步骤选择）；L1/L2 移动步骤（L2 重置滚动、钉底）。
 * - enter：L0→L1（有步骤才下钻）→L2；L2 切换 result 展开。
 * - "a"：abort 动作（running 判定在组件——视图不自行改状态，提交事件才更新）。
 * - "s"：export 动作。
 */
export function processPanelKey(
	data: string,
	state: PanelNavState,
	shape: PanelNavShape,
	matchesKey: (data: string, key: PanelNavKeyId) => boolean,
): PanelKeyResult {
	// ── 退出链（escape/ctrl+c 同映射 exit——旧面板契约沿用）──────────────────
	{
		const exit = exitKeyResult(data, state, matchesKey);
		if (exit !== undefined) return exit;
	}

	// ── L2 滚动（键型识别；数值收敛由组件带真实 viewport/content 调 applyPanelScroll）──
	{
		const scroll = scrollKeyResult(data, state, matchesKey);
		if (scroll !== undefined) return scroll;
	}

	// ── 上下移动 ───────────────────────────────────────────────────────────
	{
		const move = moveKeyResult(data, state, shape, matchesKey);
		if (move !== undefined) return move;
	}

	// ── 下钻 / 展开 ────────────────────────────────────────────────────────
	{
		const enter = enterKeyResult(data, state, shape, matchesKey);
		if (enter !== undefined) return enter;
	}

	// ── 动作键（a 中止 / s 导出）────────────────────────────────────────────
	if (data === "a") return { state, action: { kind: "abort" } };
	if (data === "s") return { state, action: { kind: "export" } };

	return { state, action: { kind: "state" } };
}

/** processPanelKey 返回形状（键组 helper 共用）。 */
type PanelKeyResult = { state: PanelNavState; action: PanelKeyAction };

/** [processPanelKey 拆分] 退出链裁决（escape/ctrl+c 同映射 exit——旧面板契约沿用；L0 关闭，其余降一级）。 */
function exitKeyResult(data: string, state: PanelNavState, matchesKey: (data: string, key: PanelNavKeyId) => boolean): PanelKeyResult | undefined {
	if (!matchesKey(data, "escape") && !matchesKey(data, "ctrl+c")) return undefined;
	if (state.level === 0) return { state, action: { kind: "close" } };
	return {
		state: {
			...state,
			level: (state.level - 1) as PanelLevel,
			expanded: false,
			scrollOffset: 0,
			followTail: true,
		},
		action: { kind: "state" },
	};
}

/** [processPanelKey 拆分] L2 滚动裁决（键型识别；数值收敛由组件带真实 viewport/content 调 applyPanelScroll）。 */
function scrollKeyResult(data: string, state: PanelNavState, matchesKey: (data: string, key: PanelNavKeyId) => boolean): PanelKeyResult | undefined {
	if (state.level !== 2) return undefined;
	for (const key of ["pageUp", "pageDown", "home", "end"] as const) {
		if (matchesKey(data, key)) {
			return { state, action: { kind: "scroll", key } };
		}
	}
	return undefined;
}

/** [processPanelKey 拆分] 上下移动裁决（L0 移动 occurrence 重置步骤选择；L1/L2 移动步骤，L2 重置详情）。 */
function moveKeyResult(
	data: string,
	state: PanelNavState,
	shape: PanelNavShape,
	matchesKey: (data: string, key: PanelNavKeyId) => boolean,
): PanelKeyResult | undefined {
	if (!matchesKey(data, "up") && !matchesKey(data, "down")) return undefined;
	const delta = matchesKey(data, "up") ? -1 : 1;
	const next = { ...state };
	if (state.level === 0) {
		next.occIdx = Math.min(shape.occurrenceCount - 1, Math.max(0, state.occIdx + delta));
		next.stepIdx = 0;
	} else {
		const steps = shape.stepCountOf(state.occIdx);
		next.stepIdx = Math.min(steps - 1, Math.max(0, state.stepIdx + delta));
		if (state.level === 2) {
			// 切步骤 → 详情重置（底部对齐语义在组件 render 钉底路径收敛）。
			next.expanded = false;
			next.scrollOffset = 0;
			next.followTail = true;
		}
	}
	return { state: next, action: { kind: "state" } };
}

/** [processPanelKey 拆分] enter 裁决（L0→L1 有步骤才下钻 / L1→L2 / L2 切换 result 展开）。 */
function enterKeyResult(
	data: string,
	state: PanelNavState,
	shape: PanelNavShape,
	matchesKey: (data: string, key: PanelNavKeyId) => boolean,
): PanelKeyResult | undefined {
	if (!matchesKey(data, "enter")) return undefined;
	if (state.level === 0) {
		if (shape.stepCountOf(state.occIdx) === 0) return { state, action: { kind: "state" } };
		return { state: { ...state, level: 1, stepIdx: 0 }, action: { kind: "state" } };
	}
	if (state.level === 1) {
		return {
			state: { ...state, level: 2, expanded: false, scrollOffset: 0, followTail: true },
			action: { kind: "state" },
		};
	}
	return { state: { ...state, expanded: !state.expanded }, action: { kind: "state" } };
}

/**
 * L2 滚动数值收敛（组件 render/key 路径共用）：给定真实 viewport 与内容行数，
 * 把 scrollOffset clamp 进 [0, max]；运行中 + followTail 时钉底。
 */
export function clampPanelScroll(
	scrollOffset: number,
	followTail: boolean,
	viewportHeight: number,
	contentLines: number,
): { scrollOffset: number; followTail: boolean } {
	const viewH = Math.max(1, viewportHeight);
	const max = Math.max(0, contentLines - viewH);
	const offset = followTail ? max : Math.min(max, Math.max(0, scrollOffset));
	return { scrollOffset: offset, followTail };
}
