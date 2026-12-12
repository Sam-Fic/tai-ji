// machine.test.ts — WORKFLOW_RUN_MACHINE 转移表契约（design.md 8 条转移逐条正反验证）。
//
// mock 型纯函数测试：transitionLifecycle 是零 IO 纯包装，非法转移由内核抛
// IllegalTransitionError（errorPolicy: 'throw'）。

import { describe, expect, it } from "vitest";
import { IllegalTransitionError } from "@zhushanwen/state-machine";

import { transitionLifecycle } from "../domain/machine.ts";

describe("WORKFLOW_RUN_MACHINE 转移表（design.md 8 条）", () => {
	// ── 合法转移（正例，8 条逐条）───────────────────────────────────────────

	it("1. init + run.created → running（首帧创建）", () => {
		expect(transitionLifecycle("init", { type: "run.created" })).toBe("running");
	});

	it("2. running 自环族：phase.entered / step.started / step.settled / run.logged / model.overridden", () => {
		for (const type of ["phase.entered", "step.started", "step.settled", "run.logged", "model.overridden"] as const) {
			expect(transitionLifecycle("running", { type })).toBe("running");
		}
	});

	it("3. running + run.interrupted → interrupted", () => {
		expect(transitionLifecycle("running", { type: "run.interrupted", cause: "shutdown", reason: "x" })).toBe("interrupted");
	});

	it("4. running + run.settled → terminal", () => {
		expect(transitionLifecycle("running", { type: "run.settled", outcome: "done" })).toBe("terminal");
	});

	it("5. interrupted + model.overridden → interrupted（预置续跑模型）", () => {
		expect(transitionLifecycle("interrupted", { type: "model.overridden", provider: "p", modelId: "m" })).toBe("interrupted");
	});

	it("6. interrupted + run.resumed → running（续跑）", () => {
		expect(transitionLifecycle("interrupted", { type: "run.resumed", host: "pid-1", replayCount: 0, redispatchCount: 0 })).toBe("running");
	});

	it("7. interrupted + run.settled(cancelled) → terminal（显式作废，guard 放行）", () => {
		expect(transitionLifecycle("interrupted", { type: "run.settled", outcome: "cancelled" })).toBe("terminal");
	});

	it("8. terminal 吸收：任意事件表外拒止（IllegalTransitionError）", () => {
		for (const type of ["run.created", "phase.entered", "step.started", "step.settled", "run.logged", "model.overridden", "run.interrupted", "run.resumed", "run.settled"] as const) {
			expect(() => transitionLifecycle("terminal", { type })).toThrow(IllegalTransitionError);
		}
	});

	// ── 非法转移（反例，表外拒止逐形态）────────────────────────────────────

	it("interrupted 拒派发（step.started 表外）", () => {
		expect(() => transitionLifecycle("interrupted", { type: "step.started", stepIndex: 0, attempt: 1, name: "s", inputHash: "h", reuse: false })).toThrow(IllegalTransitionError);
	});

	it("interrupted 拒日志（run.logged 表外）", () => {
		expect(() => transitionLifecycle("interrupted", { type: "run.logged", level: "log", message: "m" })).toThrow(IllegalTransitionError);
	});

	it("running 拒重复首帧（run.created 表外）", () => {
		expect(() => transitionLifecycle("running", { type: "run.created" })).toThrow(IllegalTransitionError);
	});

	it("running 拒重复续跑（run.resumed 表外——重复 resume 拒）", () => {
		expect(() => transitionLifecycle("running", { type: "run.resumed", host: "pid-1", replayCount: 0, redispatchCount: 0 })).toThrow(IllegalTransitionError);
	});

	it("interrupted + run.settled 非 cancelled → guard 落败（非法转移）", () => {
		for (const outcome of ["done", "partially_succeeded", "failed"] as const) {
			expect(() => transitionLifecycle("interrupted", { type: "run.settled", outcome })).toThrow(IllegalTransitionError);
		}
	});

	it("init 只认 run.created（其余表外）", () => {
		for (const type of ["phase.entered", "step.started", "run.settled"] as const) {
			expect(() => transitionLifecycle("init", { type })).toThrow(IllegalTransitionError);
		}
	});
});
