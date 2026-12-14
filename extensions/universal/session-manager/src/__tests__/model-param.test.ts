// model-param.test.ts — create_managed_session 的 `model` 前置校验
//
// 覆盖四类：① 精确匹配放行（含聚合路由条目形态）；② 未命中 / 大小写不符 →
// throw 且错误文本列出可用模型（agent 可一次重发自纠）；③ fail-open 三态
// （source 缺席 / getAvailable 抛错 / 空目录）不阻断创建；④ 清单截断上限。

import { describe, it, expect } from "vitest";
import { assertModelAvailable } from "../model-param.ts";

/** 目录 stub（duck 类型：只提供 getAvailable，结构满足形参） */
function source(models: Array<{ provider: string; id: string }>) {
	return { getAvailable: () => models };
}

const CATALOG: Array<{ provider: string; id: string }> = [
	{ provider: "deepseek", id: "deepseek-v4-pro" },
	{ provider: "aggregation", id: "route-3" },
	{ provider: "anthropic", id: "claude-sonnet-5" },
];

describe("assertModelAvailable", () => {
	it("undefined → 放行（缺省 = 默认模型档，不校验）", () => {
		expect(() => assertModelAvailable(undefined, source(CATALOG))).not.toThrow();
	});

	it("全等匹配 → 放行（provider 与 id 均区分大小写）", () => {
		expect(() => assertModelAvailable("deepseek/deepseek-v4-pro", source(CATALOG))).not.toThrow();
	});

	it("聚合路由条目（registerVirtualModel 注册形态）→ 放行", () => {
		expect(() => assertModelAvailable("aggregation/route-3", source(CATALOG))).not.toThrow();
	});

	it("未命中 → throw，错误文本列可用模型 + 精确匹配要求 + 省略指引", () => {
		expect(() => assertModelAvailable("deepseek/ds-pro", source(CATALOG))).toThrow(
			/model "deepseek\/ds-pro" is not an available model/,
		);
		try {
			assertModelAvailable("deepseek/ds-pro", source(CATALOG));
			expect.unreachable("should have thrown");
		} catch (e) {
			const msg = (e as Error).message;
			expect(msg).toContain("deepseek/deepseek-v4-pro");
			expect(msg).toContain("aggregation/route-3");
			expect(msg).toContain("case-sensitive");
			expect(msg).toContain('Omit "model"');
		}
	});

	it("大小写不符 → throw（pi 模糊引擎会解析到别的条目，agent 侧不放行歧义）", () => {
		expect(() => assertModelAvailable("DeepSeek/deepseek-v4-pro", source(CATALOG))).toThrow(
			/is not an available model/,
		);
	});

	it("缺 provider 段 / 空串 → throw（不是可用目录条目）", () => {
		expect(() => assertModelAvailable("deepseek-v4-pro", source(CATALOG))).toThrow();
		expect(() => assertModelAvailable("", source(CATALOG))).toThrow();
	});

	it("fail-open：source 缺席 → 不阻断（宿主未提供 registry）", () => {
		expect(() => assertModelAvailable("whatever/x", undefined)).not.toThrow();
	});

	it("fail-open：getAvailable 抛错 → 不阻断（不把宿主故障升级成参数错误）", () => {
		const broken = {
			getAvailable(): Array<{ provider: string; id: string }> {
				throw new Error("registry not ready");
			},
		};
		expect(() => assertModelAvailable("whatever/x", broken)).not.toThrow();
	});

	it("fail-open：空目录 → 不阻断（无法证明无效即放行，子进程自行 surfaced）", () => {
		expect(() => assertModelAvailable("whatever/x", source([]))).not.toThrow();
	});

	it("可用模型超过上限时错误文本截断（防超长清单撑爆上下文）", () => {
		const many = Array.from({ length: 25 }, (_, i) => ({ provider: "p", id: `m${i}` }));
		try {
			assertModelAvailable("p/nope", source(many));
			expect.unreachable("should have thrown");
		} catch (e) {
			const msg = (e as Error).message;
			expect(msg).toContain("Available models (25)");
			expect(msg).toContain("m19"); // 第 20 条在场
			expect(msg).not.toContain("m20"); // 第 21 条被截断
			expect(msg).toContain("…");
		}
	});
});

// ── 思考档位（四象限，2026-12） ──────────────────────────────

import {
	availableThinkingLevels,
	findAvailableModel,
	maxThinkingForModel,
	resolveCreateLaunch,
	resolveRequestedThinking,
	resolveSwitchLaunch,
} from "../model-param.ts";

const REASONING = { provider: "prov", id: "reasoning", reasoning: true, thinkingLevelMap: { low: 1, medium: 2, high: 3 } };
const NO_MAP = { provider: "prov", id: "no-map", reasoning: true };
const PLAIN = { provider: "prov", id: "plain", reasoning: false };
const CATALOG_CAPS = [REASONING, NO_MAP, PLAIN];

describe("availableThinkingLevels（pi getSupportedThinkingLevels 同义）", () => {
	it("非 reasoning → ['off']", () => {
		expect(availableThinkingLevels(PLAIN)).toEqual(["off"]);
	});
	it("reasoning 无 map → off..high", () => {
		expect(availableThinkingLevels(NO_MAP)).toEqual(["off", "minimal", "low", "medium", "high"]);
	});
	it("有 map → off..high 仅被显式 null 排除；xhigh/max 需显式条目", () => {
		expect(availableThinkingLevels(REASONING)).toEqual(["off", "minimal", "low", "medium", "high"]);
		expect(
			availableThinkingLevels({ reasoning: true, thinkingLevelMap: { high: null, xhigh: "x" } }),
		).toEqual(["off", "minimal", "low", "medium", "xhigh"]);
	});
});

describe("maxThinkingForModel / resolveRequestedThinking", () => {
	it("非 reasoning → off", () => {
		expect(maxThinkingForModel(PLAIN)).toBe("off");
		expect(resolveRequestedThinking(PLAIN, "high")).toBe("off");
	});
	it("reasoning 无 map → high（xhigh/max 未声明）", () => {
		expect(maxThinkingForModel(NO_MAP)).toBe("high");
		expect(resolveRequestedThinking(NO_MAP, "max")).toBe("high");
	});
	it("可用档位原样返回；非法枚举串 → 最高档", () => {
		expect(resolveRequestedThinking(REASONING, "medium")).toBe("medium");
		expect(resolveRequestedThinking(REASONING, "turbo")).toBe("high");
	});
});

describe("findAvailableModel", () => {
	it("按 provider/id 全等命中（provider id 含 / 时不切片）", () => {
		const m = { provider: "a/b", id: "m", reasoning: false };
		expect(findAvailableModel("a/b/m", { getAvailable: () => [m] })?.id).toBe("m");
	});
	it("目录读取抛错 → undefined（fail-open）", () => {
		expect(findAvailableModel("prov/reasoning", { getAvailable: () => { throw new Error("boom"); } })).toBeUndefined();
	});
});

describe("resolveCreateLaunch 四象限", () => {
	const ctxModel = REASONING;
	const ctxThinking = "medium";

	it("都不给 → 继承发起会话模型 + 档位", () => {
		expect(resolveCreateLaunch({ ctxModel, ctxThinking }, CATALOG_CAPS)).toEqual({
			model: "prov/reasoning",
			thinkingLevel: "medium",
		});
	});

	it("仅 thinking → 抛错", () => {
		expect(() => resolveCreateLaunch({ thinkingLevel: "high", ctxModel, ctxThinking }, CATALOG_CAPS)).toThrow(
			/requires an explicit model/,
		);
	});

	it("仅 model → 该模型最高可用档", () => {
		expect(resolveCreateLaunch({ model: "prov/reasoning" }, CATALOG_CAPS)).toEqual({
			model: "prov/reasoning",
			thinkingLevel: "high",
		});
	});

	it("model + thinking 可用 → 按指定", () => {
		expect(resolveCreateLaunch({ model: "prov/reasoning", thinkingLevel: "low" }, CATALOG_CAPS)).toEqual({
			model: "prov/reasoning",
			thinkingLevel: "low",
		});
	});

	it("model + thinking 不可用 → 该模型最高可用档", () => {
		expect(resolveCreateLaunch({ model: "prov/reasoning", thinkingLevel: "max" }, CATALOG_CAPS)).toEqual({
			model: "prov/reasoning",
			thinkingLevel: "high",
		});
	});

	it("无 ctxModel 且都不给 → 空解析（落全局默认，不虚构继承值）", () => {
		expect(resolveCreateLaunch({}, CATALOG_CAPS)).toEqual({});
	});

	it("目录不可得（fail-open）→ 请求档位透传 / 缺省不带", () => {
		expect(resolveCreateLaunch({ model: "any/model" }, [])).toEqual({ model: "any/model" });
		expect(resolveCreateLaunch({ model: "any/model", thinkingLevel: "high" }, [])).toEqual({
			model: "any/model",
			thinkingLevel: "high",
		});
	});
});

describe("resolveSwitchLaunch", () => {
	it("model 必填解析为 provider/id；档位缺省 → 最高可用档", () => {
		expect(resolveSwitchLaunch({ model: "prov/reasoning" }, CATALOG_CAPS)).toEqual({
			provider: "prov",
			id: "reasoning",
			thinkingLevel: "high",
		});
	});
	it("显式档位可用 → 按指定", () => {
		expect(resolveSwitchLaunch({ model: "prov/reasoning", thinkingLevel: "low" }, CATALOG_CAPS).thinkingLevel).toBe("low");
	});
	it("目录无此模型 → 抛错（fail-closed：写操作不猜测 provider/id 切片）", () => {
		expect(() => resolveSwitchLaunch({ model: "prov/nope" }, CATALOG_CAPS)).toThrow(/not an available model/);
	});
});

// ── 与 pi 实装的同值对拍（防手写镜像漂移） ──────────────────────
//
// availableThinkingLevels 是 pi getSupportedThinkingLevels 的手写镜像（core 不能 import
// 扩展侧包、本包也不该在运行期依赖 pi-ai）。此处的 devDependency 只为对拍：两套实现
// 对同一批模型必须产出逐字相同的档位集，任何一侧语义变化即红。

import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";

describe("availableThinkingLevels ≡ pi getSupportedThinkingLevels", () => {
	const cases: Array<{ reasoning: boolean; thinkingLevelMap?: Record<string, unknown> }> = [
		{ reasoning: false },
		{ reasoning: true },
		{ reasoning: true, thinkingLevelMap: {} },
		{ reasoning: true, thinkingLevelMap: { off: "off", low: "low", high: "high" } },
		{ reasoning: true, thinkingLevelMap: { high: null } },
		{ reasoning: true, thinkingLevelMap: { xhigh: "x", max: "m" } },
		{ reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: null } },
	];

	it.each(cases)("model %#", (model) => {
		const piLevels = getSupportedThinkingLevels(model as never) as readonly string[];
		expect(availableThinkingLevels(model)).toEqual(piLevels);
	});
});
