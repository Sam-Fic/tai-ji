/**
 * engine/usage-memory.ts 测试 — 会话内存 token 记账（D50 预算族退役后的存活部分）
 *
 * accumulateTokens 加权公式沿用原 budget.ts 实现（ADR-030 token 口径统一），
 * 测试断言原样迁入。
 */
import { describe, expect, it } from "vitest";

import { accumulateTokens } from "../usage-memory";

describe("accumulateTokens", () => {
	it("input/output 有 → 加权 input×1 + cacheRead×0.02 + output×2", () => {
		expect(accumulateTokens(1000, { input: 100, output: 50, cacheRead: 20 })).toBe(1200.4);
	});
	it("input=0 output=0 → fallback totalTokens", () => {
		expect(accumulateTokens(1000, { totalTokens: 200 })).toBe(1200);
	});
	it("全空 → 不累加", () => {
		expect(accumulateTokens(1000, {})).toBe(1000);
	});
});
