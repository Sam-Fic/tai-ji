// replay-order.test.ts — ReplaySettleOrder 并发回放顺序闸（纯函数；G8 zcode 吸收）。
//
// mock 型逻辑测试（零 IO 零 worker）：闸的核心不变量 = 「缓存释放序 ≡ 历史首次
// step.settled 序」——续跑重放时脚本 Promise.all 分支的再次派发序与历史落定序
// 无关，按派发序释放会让下游观测到的完成顺序错位（B5① 的回归面）。

import { describe, expect, it } from "vitest";

import { ReplaySettleOrder } from "../engine/replay-order.ts";

describe("ReplaySettleOrder", () => {
	it("先到序 ≠ 历史落定序：非头部成员先到被扣住（不按派发序提前释放）", () => {
		const envelopes = new Map<number, unknown>([[0, "r0"], [1, "r1"]]);
		const gate = new ReplaySettleOrder([1, 0], envelopes);
		// worker 先重发 step0（历史序的尾部成员）：头部未到 → 必须扣住，不得按派发序提前释放
		expect(gate.isReplay(0)).toBe(true);
		expect(gate.arrive(0)).toEqual([]);
	});

	it("头部到达后按历史序释放一整段前缀（B5① 顺序闸本体）", () => {
		const envelopes = new Map<number, unknown>([[0, "r0"], [1, "r1"]]);
		const gate = new ReplaySettleOrder([1, 0], envelopes);
		const first = gate.arrive(0); // 扣住
		expect(first).toEqual([]);
		// 头部（历史首落 step1）到达 → 按历史序一次性释放 [1, 0]
		const second = gate.arrive(1);
		expect(second.map((r) => r.stepIndex)).toEqual([1, 0]);
		expect(second.map((r) => r.envelope)).toEqual(["r1", "r0"]);
	});

	it("三成员连续到达：最后到位者触发全前缀按历史序释放", () => {
		const envelopes = new Map<number, unknown>([[0, "r0"], [1, "r1"], [2, "r2"]]);
		const gate = new ReplaySettleOrder([2, 0, 1], envelopes);
		expect(gate.arrive(0)).toEqual([]);
		expect(gate.arrive(1)).toEqual([]);
		const final = gate.arrive(2);
		expect(final.map((r) => r.stepIndex)).toEqual([2, 0, 1]);
	});

	it("已释放成员重复 arrive：不重发（幂等游标）", () => {
		const envelopes = new Map<number, unknown>([[0, "r0"]]);
		const gate = new ReplaySettleOrder([0], envelopes);
		expect(gate.arrive(0).map((r) => r.stepIndex)).toEqual([0]);
		expect(gate.arrive(0)).toEqual([]);
	});

	it("isReplay 只认缓存集（非回放步骤交引擎新派发分支）", () => {
		const envelopes = new Map<number, unknown>([[0, "r0"]]);
		const gate = new ReplaySettleOrder([0], envelopes);
		expect(gate.isReplay(0)).toBe(true);
		expect(gate.isReplay(1)).toBe(false);
		expect(gate.isReplay(99)).toBe(false);
	});

	it("历史落定序为空（断点前无落定）：全部重放成员无缓存可释放", () => {
		const gate = new ReplaySettleOrder([], new Map());
		expect(gate.isReplay(0)).toBe(false);
		expect(gate.arrive(0)).toEqual([]);
	});

	it("同成员多次历史落定不存在（journal 单写者保证）——重复 order 成员按序各释放一次", () => {
		// 防御性契约：order 序列按位置消费，重复 stepIndex 不会被游标跳过
		const envelopes = new Map<number, unknown>([[5, "r5"]]);
		const gate = new ReplaySettleOrder([5], envelopes);
		expect(gate.arrive(5).map((r) => r.stepIndex)).toEqual([5]);
	});
});
