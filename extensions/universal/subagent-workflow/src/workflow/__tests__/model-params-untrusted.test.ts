// workflow-next tool model 参数塑形 + 不可信文本出站净化（model-params / untrusted-text）单测。
import { afterEach, describe, expect, it } from "vitest";
import { expandTierRef, registerModelTierResolver } from "@zhushanwen/extension-protocol/model-tiers";
import { WorkflowOpError } from "@zhushanwen/subagent-core/workflow";
import { resolveWorkflowModelParams } from "../model-params.ts";
import { sanitizeUntrustedText } from "../untrusted-text.ts";

function installTierResolver(): void {
	registerModelTierResolver((raw) =>
		expandTierRef(
			{
				status: "ok",
				source: "global",
				table: { version: 1, tiers: [{ id: "fast", model: "p/fast", thinkingLevel: "medium" }, { id: "deep", model: "p/deep" }] },
			},
			raw,
		),
	);
}

describe("resolveWorkflowModelParams", () => {
	afterEach(() => {
		registerModelTierResolver(undefined);
	});

	it("model 未传 → 空结果", () => {
		expect(resolveWorkflowModelParams({})).toEqual({ model: undefined, tierTrail: undefined });
	});

	it("仅传 thinkingLevel 未传 model → WorkflowOpError(invalid_params)（四象限「仅档位→报错」，不静默丢弃）", () => {
		installTierResolver();
		let err: unknown;
		try {
			resolveWorkflowModelParams({ thinkingLevel: "high" });
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(WorkflowOpError);
		expect((err as WorkflowOpError).code).toBe("invalid_params");
		expect((err as Error).message).toContain("model");
	});

	it("档位命中 → provider/modelId + 档位自带 thinkingLevel + tierTrail", () => {
		installTierResolver();
		const out = resolveWorkflowModelParams({ model: "fast" });
		expect(out.model).toEqual({ provider: "p", modelId: "fast", thinkingLevel: "medium" });
		expect(out.tierTrail).toBe('tier "fast" → "p/fast"');
	});

	it("具体串 provider/modelId:level → 拆出前缀档位并保留 tierTrail undefined", () => {
		installTierResolver();
		const out = resolveWorkflowModelParams({ model: "prov/model:low" });
		expect(out.model).toEqual({ provider: "prov", modelId: "model", thinkingLevel: "low" });
		expect(out.tierTrail).toBeUndefined();
	});

	it("显式 thinkingLevel 优先于档位自带值 / 串内后缀", () => {
		installTierResolver();
		expect(resolveWorkflowModelParams({ model: "fast", thinkingLevel: "high" }).model).toEqual({
			provider: "p",
			modelId: "fast",
			thinkingLevel: "high",
		});
		expect(resolveWorkflowModelParams({ model: "prov/model:low", thinkingLevel: "high" }).model).toEqual({
			provider: "prov",
			modelId: "model",
			thinkingLevel: "high",
		});
	});

	it("裸 id 未命中档位 → WorkflowOpError(model_unavailable) 含可用档位语境行", () => {
		installTierResolver();
		let err: unknown;
		try {
			resolveWorkflowModelParams({ model: "nope" });
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(WorkflowOpError);
		expect((err as WorkflowOpError).code).toBe("model_unavailable");
		expect((err as Error).message).toContain("fast");
	});

	it("不可用的 provider/modelId 引用 → WorkflowOpError(model_unavailable)", () => {
		installTierResolver();
		for (const bad of ["/only-id", "only-provider/"]) {
			expect(() => resolveWorkflowModelParams({ model: bad })).toThrow(WorkflowOpError);
		}
	});
});

describe("sanitizeUntrustedText", () => {
	it("空串 / 纯空白 → 空串", () => {
		expect(sanitizeUntrustedText("", 10)).toBe("");
		expect(sanitizeUntrustedText("   \n\t ")).toBe("");
	});

	it("单行化 + XML 转义（换行不可开启新行、标签结构不可改写）", () => {
		expect(sanitizeUntrustedText("line1\nline2 <tag> & \"q\"")).toBe("line1 line2 &lt;tag&gt; &amp; &quot;q&quot;");
	});

	it("按码点预算截断（含省略号；<=0 返回空串；代理对不切半）", () => {
		expect(sanitizeUntrustedText("abcdef", 0)).toBe("");
		expect(sanitizeUntrustedText("abcdef", 4)).toBe("abc…");
		expect(sanitizeUntrustedText("ab", 10)).toBe("ab");
		expect(sanitizeUntrustedText("😀😀😀", 2)).toBe("😀…");
	});
});
