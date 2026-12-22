// workflow-dispatch-tiers.test.ts — 脚本 agent 档位展开的合成段单测（E13 逐调用）。
//
// 合成单源 = assembly/tier-resolution.ts 的 expandTierResolution（壳 expandTierOrFail
// 同源复用）；编排接线（opts/execOpts 写回 + 三层 thinkingLevel 序 + catalog 断言前置）
// 由 B1/B5 真机探针覆盖。本文件锁三类形态：
//   - tier 命中：model = provider/modelId（无 :level 后缀——内联串合成会与 workflow2
//     引擎 run 级档位注入竞争，结构体合成是既定形态）；thinkingLevel = 显式 ?? 档位自带；
//   - 显式 thinkingLevel 优先于档位自带值；
//   - error 决议 throw `<code>: <message>`（B5 成员级失败分项的取证字样）。

import { describe, expect, it } from "vitest";

import { expandTierResolution } from "../assembly/tier-resolution.ts";
import type { ModelTierResolution } from "@zhushanwen/extension-protocol/model-tiers";

const tier = (over: Partial<Extract<ModelTierResolution, { kind: "tier" }>>): ModelTierResolution => ({
	kind: "tier",
	id: "fast",
	model: "mockllm/mock-fast",
	...over,
});

describe("expandTierResolution（档位决议合成单源）", () => {
	it("tier 命中且无显式 thinkingLevel → 档位自带值成为 thinkingLevel 缺省", () => {
		expect(expandTierResolution(tier({ thinkingLevel: "high" }), undefined)).toEqual({
			model: "mockllm/mock-fast",
			thinkingLevel: "high",
		});
	});

	it("调用方显式 thinkingLevel 优先于档位自带值（合成在派发侧完成）", () => {
		expect(expandTierResolution(tier({ thinkingLevel: "high" }), "low")).toEqual({
			model: "mockllm/mock-fast",
			thinkingLevel: "low",
		});
	});

	it("档位无自带 thinkingLevel → 不注入（缺省推导归下游模型裁决）", () => {
		expect(expandTierResolution(tier({ id: "deep", model: "mockllm/mock-deep" }), undefined)).toEqual({
			model: "mockllm/mock-deep",
		});
	});

	it("model 决议（透传）→ ref 原串 + 显式 thinkingLevel 保留", () => {
		expect(expandTierResolution({ kind: "model", ref: "mockllm/mock-deep:low" }, undefined)).toEqual({
			model: "mockllm/mock-deep:low",
			thinkingLevel: undefined,
		});
	});

	it("error 决议 → throw <code>: <message>（B5 成员级失败分项取证字样）", () => {
		const error: ModelTierResolution = {
			kind: "error",
			code: "tier_not_found",
			message: 'model "nope" is not a model tier of this session and not a "provider/modelId" ref.',
			availableTierIds: ["deep", "fast"],
		};
		expect(() => expandTierResolution(error, undefined)).toThrow(/^tier_not_found: /);
		expect(() => expandTierResolution(error, "low")).toThrow(/provider\/modelId/);
	});
});
