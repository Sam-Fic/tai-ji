// model-resolver-quadrants.test.ts — 模型/档位四象限解析（2026-12 用户裁决）
//
// 规则表（三处入口同一张表：create_managed_session / subagent 派发 / set-model）：
//   1. model + thinking → 按指定；该模型不可用 → 该模型最高可用档
//   2. 仅 thinking     → 失败（无显式模型来源时）
//   3. 仅 model        → 该模型最高可用档
//   4. 都不给          → 主 agent 模型 + 主 agent 当前档位
//
// 「显式模型来源」= paramOverride.model ∪ agentConfig.model ∪ userOverride.model。
//
// 最高可用档语义与 pi 的 getSupportedThinkingLevels 对齐（pi-ai/dist/models.js）：
// 非 reasoning → off；reasoning 无 map → off..high；有 map → 显式 null 排除 off..high，
// xhigh/max 需显式非 undefined 条目。

import { describe, expect, it } from "vitest";

import type { ModelRegistryLike } from "../assembly/model-resolver.ts";
import { availableThinkingLevels, resolveModel } from "../assembly/model-resolver.ts";
import type { ModelInfo } from "../assembly/model-resolver.ts";

function makeModel(over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: over.id ?? "model-a",
    name: over.name ?? "Model A",
    provider: over.provider ?? "prov",
    reasoning: over.reasoning ?? false,
    thinkingLevelMap: over.thinkingLevelMap,
  };
}

function makeRegistry(models: ModelInfo[], authed?: string[]): ModelRegistryLike {
  const authedSet = new Set(authed ?? models.map((m) => `${m.provider}/${m.id}`));
  return {
    getAvailable: () => models,
    find: (provider, modelId) => models.find((m) => m.provider === provider && m.id === modelId),
    hasConfiguredAuth: (m) => {
      if (!m || typeof m !== "object") return false;
      const mm = m as ModelInfo;
      return authedSet.has(`${mm.provider}/${mm.id}`);
    },
  };
}

const REASONING_MAP = { off: 0, low: 1, medium: 2, high: 3 } as const;

describe("availableThinkingLevels（pi getSupportedThinkingLevels 同义）", () => {
  it("非 reasoning → ['off']", () => {
    expect(availableThinkingLevels({ reasoning: false })).toEqual(["off"]);
  });
  it("reasoning 无 map → off..high（xhigh/max 必须由 map 显式声明）", () => {
    expect(availableThinkingLevels({ reasoning: true })).toEqual([
      "off", "minimal", "low", "medium", "high",
    ]);
  });
  it("有 map → off..high 缺席视为支持、显式 null 为不支持；xhigh/max 需显式条目", () => {
    expect(availableThinkingLevels({ reasoning: true, thinkingLevelMap: { high: null, xhigh: "x" } }))
      .toEqual(["off", "minimal", "low", "medium", "xhigh"]);
  });
});

describe("resolveModel 四象限", () => {
  const model = makeModel({ id: "reasoning", reasoning: true, thinkingLevelMap: { ...REASONING_MAP } });
  const reg = makeRegistry([model]);

  it("model + thinking（可用）→ 按指定", () => {
    const r = resolveModel(undefined, reg, { model: "prov/reasoning", thinkingLevel: "low" });
    expect(r.thinkingLevel).toBe("low");
  });

  it("model + thinking（不可用）→ 该模型最高可用档", () => {
    const r = resolveModel(undefined, reg, { model: "prov/reasoning", thinkingLevel: "xhigh" });
    expect(r.thinkingLevel).toBe("high");
  });

  it("model + thinking（非法枚举串）→ 该模型最高可用档（不抛错，不静默换模型）", () => {
    const r = resolveModel(undefined, reg, { model: "prov/reasoning", thinkingLevel: "turbo" });
    expect(r.model.id).toBe("reasoning");
    expect(r.thinkingLevel).toBe("high");
  });

  it("仅 model → 该模型最高可用档", () => {
    const r = resolveModel(undefined, reg, { model: "prov/reasoning" });
    expect(r.thinkingLevel).toBe("high");
  });

  it("仅 thinking（无任何显式模型来源）→ 抛错", () => {
    expect(() =>
      resolveModel(undefined, reg, { thinkingLevel: "high" }, makeModel({ id: "ctx" })),
    ).toThrow(/requires an explicit model/);
  });

  it("仅 thinking + agentConfig.model（frontmatter 算显式来源）→ 允许，按 frontmatter 模型裁决", () => {
    const r = resolveModel(
      { name: "worker", systemPrompt: "", model: "prov/reasoning" },
      reg,
      { thinkingLevel: "low" },
      makeModel({ id: "ctx" }),
    );
    expect(r.model.id).toBe("reasoning");
    expect(r.thinkingLevel).toBe("low");
  });

  it("都不给 → 继承主 agent 模型 + 主 agent 当前档位", () => {
    const ctxModel = makeModel({ id: "ctx-model", reasoning: true, thinkingLevelMap: { ...REASONING_MAP } });
    const r = resolveModel(undefined, makeRegistry([ctxModel]), undefined, ctxModel, undefined, undefined, "medium");
    expect(r.model.id).toBe("ctx-model");
    expect(r.thinkingLevel).toBe("medium");
  });

  it("都不给且主 agent 档位未知 → 主 agent 模型的最高可用档（既有行为）", () => {
    const ctxModel = makeModel({ id: "ctx-model", reasoning: true, thinkingLevelMap: { ...REASONING_MAP } });
    const r = resolveModel(undefined, makeRegistry([ctxModel]), undefined, ctxModel);
    expect(r.thinkingLevel).toBe("high");
  });

  it("主 agent 档位不在其模型能力表内（异常态）→ 钳到最高可用档", () => {
    const ctxModel = makeModel({ id: "ctx-model", reasoning: true, thinkingLevelMap: { ...REASONING_MAP } });
    const r = resolveModel(undefined, makeRegistry([ctxModel]), undefined, ctxModel, undefined, undefined, "max");
    expect(r.thinkingLevel).toBe("high");
  });

  it("非 reasoning 模型 → 档位恒 off", () => {
    const plain = makeModel({ id: "plain", reasoning: false });
    const r = resolveModel(undefined, makeRegistry([plain]), { model: "prov/plain", thinkingLevel: "high" });
    expect(r.thinkingLevel).toBe("off");
  });

  it("模型不存在 → 抛错（模型错误不降级）", () => {
    expect(() => resolveModel(undefined, reg, { model: "prov/nope" })).toThrow();
  });
});
