import { describe, expect, it } from "vitest";
import { createCallSiteBinder } from "../domain/callsite-bind.ts";
import type { CallSiteSkeleton } from "../domain/skeleton-types.ts";

/** 最小骨架工厂：agent 调用点清单 → CallSiteSkeleton 形（parsed:true）。 */
function skeletonOf(callsites: Array<Partial<CallSiteSkeleton["callSites"][number]>>): CallSiteSkeleton {
	return {
		parsed: true,
		declaredPhases: [],
		phases: [],
		callSites: callsites.map((cs, i) => ({
			callSiteId: i + 1,
			kind: "agent",
			line: i + 1,
			column: 1,
			nameExpr: "",
			dynamicName: false,
			phase: null,
			loopNest: 0,
			...cs,
		})),
	} as CallSiteSkeleton;
}

describe("createCallSiteBinder：三要素绑定", () => {
	it("模板串 nameExpr 含包裹反引号：剥引号后按结构匹配（batch.js ${slug}-task-${index} 回归）", () => {
		const binder = createCallSiteBinder(
			skeletonOf([{ nameExpr: "`${slug}-task-${index}`", dynamicName: true, phase: "batch" }]),
		);
		expect(binder.bind({ phase: "batch", stepName: "b12fan-task-0" })).toBe(1);
		expect(binder.bind({ phase: "batch", stepName: "b12fan-task-12" })).toBe(1);
	});

	it("模板串中段锚定：中段字面量不出现 → 不匹配 → undefined（不伪造绑定）", () => {
		const binder = createCallSiteBinder(
			skeletonOf([{ nameExpr: "`pre${x}-mid-${y}`", dynamicName: true, phase: "p" }]),
		);
		expect(binder.bind({ phase: "p", stepName: "other-1" })).toBeUndefined();
		expect(binder.bind({ phase: "p", stepName: "pre9-mid-3" })).toBe(1);
	});

	it("变量名通配（dynamicName 且无模板段）与字面量精确相等", () => {
		const binder = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: "memberName", dynamicName: true, phase: "p", callSiteId: 1 },
				{ nameExpr: '"fixed"', dynamicName: false, phase: "p", callSiteId: 2 },
			]),
		);
		expect(binder.bind({ phase: "p", stepName: "anything" })).toBe(1);
		expect(binder.bind({ phase: "p", stepName: "fixed" })).toBe(2);
	});

	it("多候选字面量消歧失败 → undefined；parsed:false 骨架恒 undefined", () => {
		const ambiguous = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: "`t-${i}`", dynamicName: true, phase: "p", callSiteId: 1 },
				{ nameExpr: "`t-${j}`", dynamicName: true, phase: "p", callSiteId: 2 },
			]),
		);
		expect(ambiguous.bind({ phase: "p", stepName: "t-1" })).toBeUndefined();
		expect(createCallSiteBinder(undefined).bind({ stepName: "x" })).toBeUndefined();
	});
});
