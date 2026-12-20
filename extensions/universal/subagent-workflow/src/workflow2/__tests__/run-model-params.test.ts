// run-model-params.test.ts — workflow_run / workflow_control(resume) 的 run 级档位
// 展开薄壳（E13 run 级入口）。行为契约（槽消费 / 显式 thinkingLevel 优先 / 失败信封）
// 在 extension-protocol expandTierParam 的契约测试单源，本文件只锁 tool 层接线面：
// 导出名在场（execute 调用点经过它）+ 两类形态的合成产物（run 级 model 不带 `:level`
// 后缀——下游 engine splitProviderModel 朴素切斜杠，后缀会脏进 modelId）。
//
// 真实引擎接线（展开值入引擎 / 首帧存储 / resume model.overridden）由 B1 真机探针
// 覆盖，不在单测层（真进程禁回流的测试分层判据）。

import { afterEach, describe, expect, it } from "vitest";

import { expandTierRef, registerModelTierResolver } from "@zhushanwen/extension-protocol/model-tiers";
import { expandRunModelParams } from "../tools.ts";

const TABLE = [
	{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" },
	{ id: "deep", model: "mockllm/mock-deep", thinkingLevel: "high" },
];

const okRead = () => ({
	status: "ok" as const,
	source: "global" as const,
	table: { version: 1 as const, tiers: TABLE },
});

afterEach(() => {
	registerModelTierResolver(undefined);
});

describe("expandRunModelParams（workflow 工具 run 级档位展开）", () => {
	it("档位名命中 → model = provider/modelId（无 :level 后缀，splitProviderModel 消费形）+ 返回溯源行", () => {
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		const params: { model?: string; thinkingLevel?: string } = { model: "fast" };
		const trail = expandRunModelParams(params);
		expect(params.model).toBe("mockllm/mock-fast");
		expect(params.model?.includes(":")).toBe(false);
		expect(params.thinkingLevel).toBe("medium");
		// C-P1：返回溯源行（execute catch 对下游失败前置——run 级入口与壳路径同构）
		expect(trail).toBe('tier "fast" → "mockllm/mock-fast"');
	});

	it("具体模型串透传（含 / 直接返回，零改动；trail undefined）", () => {
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		const params: { model?: string; thinkingLevel?: string } = { model: "mockllm/mock-deep:low" };
		expect(expandRunModelParams(params)).toBeUndefined();
		expect(params.model).toBe("mockllm/mock-deep:low");
	});

	it("未定义档位名 → throw tier_not_found 前缀（工具错误回执取证字样）", () => {
		registerModelTierResolver((raw) => expandTierRef(okRead(), raw));
		expect(() => expandRunModelParams({ model: "nope" })).toThrow(/^tier_not_found: /);
	});

	it("槽未注册 → throw no_tiers 前缀（显式不当空表）", () => {
		registerModelTierResolver(undefined);
		expect(() => expandRunModelParams({ model: "fast" })).toThrow(/^no_tiers: /);
	});
});
