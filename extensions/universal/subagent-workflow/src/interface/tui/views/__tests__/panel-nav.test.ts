/**
 * panel-nav 单测：三级导航按键裁决、clamp（伪节点消除）与 L2 滚动收敛。
 * matchesKey 以最小映射注入（与 pi-tui 语义同形），不依赖 SDK mock。
 */
import { describe, expect, it } from "vitest";

import {
	applyPanelScroll,
	clampPanelNav,
	clampPanelScroll,
	initialPanelNavState,
	processPanelKey,
	type PanelNavKeyId,
} from "../panel-nav.ts";

/** 最小按键映射（\x1b[A 等 legacy 序列 + 命名字面量）。 */
function makeMatchesKey(mapping: Record<string, PanelNavKeyId>) {
	return (data: string, key: PanelNavKeyId): boolean => mapping[data] === key;
}

const SHAPE = { occurrenceCount: 3, stepCountOf: (occIdx: number) => (occIdx === 2 ? 0 : 4) };

describe("processPanelKey：三级导航", () => {
	const matchesKey = makeMatchesKey({ "\x1b[A": "up", "\x1b[B": "down", "\r": "enter", "\x1b": "escape", "\x03": "ctrl+c", "\x1b[5~": "pageUp", "\x1b[6~": "pageDown" });

	it("up/down 在 L0 移动 occurrence 并重置步骤选择；边界截停", () => {
		const state = initialPanelNavState();
		state.occIdx = 1;
		state.stepIdx = 3;
		const down = processPanelKey("\x1b[B", state, SHAPE, matchesKey);
		expect(down.state.occIdx).toBe(2);
		expect(down.state.stepIdx).toBe(0);
		// occurrence 2 无步骤：继续 down 边界截停。
		const again = processPanelKey("\x1b[B", down.state, SHAPE, matchesKey);
		expect(again.state.occIdx).toBe(2);
	});

	it("enter：L0→L1→L2；空 occurrence 不下钻", () => {
		const state = initialPanelNavState();
		const l1 = processPanelKey("\r", state, SHAPE, matchesKey);
		expect(l1.state.level).toBe(1);
		const l2 = processPanelKey("\r", l1.state, SHAPE, matchesKey);
		expect(l2.state.level).toBe(2);
		// 空列（occurrence 2）在 L0 不下钻。
		const empty = { ...state, occIdx: 2 };
		const blocked = processPanelKey("\r", empty, SHAPE, matchesKey);
		expect(blocked.state.level).toBe(0);
	});

	it("escape/ctrl+c：L0 关闭，下层逐级返回并清展开/滚动", () => {
		const deep = { ...initialPanelNavState(), level: 2 as const, expanded: true, scrollOffset: 40, followTail: false };
		const up = processPanelKey("\x1b", deep, SHAPE, matchesKey);
		expect(up.state.level).toBe(1);
		expect(up.state.expanded).toBe(false);
		expect(up.state.scrollOffset).toBe(0);
		const atRoot = processPanelKey("\x03", { ...initialPanelNavState(), level: 0 }, SHAPE, matchesKey);
		expect(atRoot.action).toEqual({ kind: "close" });
	});

	it("a / s 动作键裁决；无步骤列表边界", () => {
		const state = { ...initialPanelNavState(), level: 1 as const, occIdx: 0, stepIdx: 1 };
		expect(processPanelKey("a", state, SHAPE, matchesKey).action).toEqual({ kind: "abort" });
		expect(processPanelKey("s", state, SHAPE, matchesKey).action).toEqual({ kind: "export" });
	});

	it("L2 滚动键返回 scroll 动作（数值收敛交 applyPanelScroll）", () => {
		const state = { ...initialPanelNavState(), level: 2 as const, stepIdx: 0 };
		const result = processPanelKey("\x1b[5~", state, SHAPE, matchesKey);
		expect(result.action).toEqual({ kind: "scroll", key: "pageUp" });
	});
});

describe("clampPanelNav：选择随最新折叠视图收敛（不保留伪节点）", () => {
	it("occIdx/stepIdx 越界 clamp 到现存节点", () => {
		const state = { ...initialPanelNavState(), occIdx: 5, stepIdx: 9 };
		const clamped = clampPanelNav(state, SHAPE);
		expect(clamped.occIdx).toBe(2);
		expect(clamped.stepIdx).toBe(0);
	});

	it("折叠后 occurrence 数为 0：全零归位", () => {
		const clamped = clampPanelNav({ ...initialPanelNavState(), occIdx: 1, stepIdx: 2 }, { occurrenceCount: 0, stepCountOf: () => 0 });
		expect(clamped.occIdx).toBe(0);
		expect(clamped.stepIdx).toBe(0);
	});
});

describe("applyPanelScroll / clampPanelScroll", () => {
	it("PgUp 停止钉底；PgDn 到底恢复跟随；Home/End 边界", () => {
		const state = { scrollOffset: 100, followTail: true };
		expect(applyPanelScroll("pageUp", state, 10, 200)).toEqual({ scrollOffset: 90, followTail: false });
		expect(applyPanelScroll("pageDown", { scrollOffset: 185, followTail: false }, 10, 200)).toEqual({ scrollOffset: 190, followTail: true });
		expect(applyPanelScroll("home", state, 10, 200).scrollOffset).toBe(0);
		const end = applyPanelScroll("end", state, 10, 200);
		expect(end).toEqual({ scrollOffset: 190, followTail: true });
	});

	it("内容不足一屏：offset 恒 0；负 offset 收敛", () => {
		expect(applyPanelScroll("end", { scrollOffset: 0, followTail: false }, 20, 5)).toEqual({ scrollOffset: 0, followTail: true });
		expect(clampPanelScroll(-5, false, 20, 5)).toEqual({ scrollOffset: 0, followTail: false });
		expect(clampPanelScroll(999, true, 20, 5)).toEqual({ scrollOffset: 0, followTail: true });
	});
});
