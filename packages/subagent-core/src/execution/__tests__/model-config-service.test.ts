// src/execution/__tests__/model-config-service.test.ts
//
// [H3/R5 测试归位] ModelConfigService 自有域测试文件。本文件用例自
// subagent-service.test.ts「ModelConfigService ctxModel 缓存」describe 整块迁入
//（用例名与断言零改动，纯移动——被测主体是 ModelConfigService 模块而非
// SubagentService，按被测主体归属原则从 God-class 级测试文件拆出）。
//
// ============================================================
// ModelConfigService ctxModel 缓存(renderCall 标题行 model 显示的核心)
// ============================================================
//
// [HISTORICAL] 99f20da1e 后 renderCall 拿不到主 agent model(ToolRenderContext 无 model),
// resolveModel 第三层拗错→降级不显示 model。修复:session_start 缓存 ctxModel,
// resolveModel 第三参默认用缓存。此测试验证该透传链路。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ModelConfigService } from "../assembly/model-config-service.ts";
import type { ModelInfo, ModelRegistryLike } from "../assembly/model-resolver.ts";
import { availableThinkingLevels, resolveModel } from "../assembly/model-resolver.ts";

// ── 工具:建临时 agentDir + 真实 ModelConfigService（自 subagent-service.test.ts 迁移段自持副本）──

function makeTmpAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-test-"));
  return dir;
}

function makeModelService(agentDir: string): ModelConfigService {
  return new ModelConfigService({ agentDir, cwd: agentDir });
}

describe("ModelConfigService ctxModel 缓存", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
  });
  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 最小 mock registry:空可用列表(ctxModel 路径不需要 lookup)。 */
  function makeEmptyRegistry(): ModelRegistryLike {
    return {
      getAvailable: () => [],
      find: () => undefined,
      hasConfiguredAuth: () => false,
    };
  }

  it("initModel 传 ctxModel 后,resolveModel 不传第三参返回缓存 model", () => {
    const svc = makeModelService(agentDir);
    const mainModel: ModelInfo = {
      id: "main-model",
      name: "Main",
      provider: "anthropic",
      reasoning: false,
    };
    svc.initModel({
      modelRegistry: makeEmptyRegistry(),
      sessionId: "sess-1",
      ctxModel: mainModel,
    });

    // agent 无 model 声明 + 无 override → 走第三层 ctxModel 缓存
    const r = svc.resolveModel("general-purpose");
    expect(r.model).toBe(mainModel);
    expect(r.model.provider).toBe("anthropic");
  });

  it("显式 ctxModel 参数优先于缓存(execute 路径覆盖 renderCall 缓存)", () => {
    const svc = makeModelService(agentDir);
    const cached: ModelInfo = { id: "cached", name: "C", provider: "p1", reasoning: false };
    const explicit: ModelInfo = { id: "explicit", name: "E", provider: "p2", reasoning: false };
    svc.initModel({
      modelRegistry: makeEmptyRegistry(),
      sessionId: "sess-1",
      ctxModel: cached,
    });

    // execute 传显式 ctxModel → 用显式,不用缓存
    const r = svc.resolveModel("general-purpose", undefined, explicit);
    expect(r.model).toBe(explicit);
  });

  it("setCtxModel 刷新缓存(model_select 后 renderCall 能看到新 model)", () => {
    const svc = makeModelService(agentDir);
    const m1: ModelInfo = { id: "m1", name: "1", provider: "p", reasoning: false };
    const m2: ModelInfo = { id: "m2", name: "2", provider: "p", reasoning: false };
    svc.initModel({ modelRegistry: makeEmptyRegistry(), sessionId: "s", ctxModel: m1 });

    expect(svc.resolveModel("general-purpose").model).toBe(m1);
    svc.setCtxModel(m2); // 模拟 model_select 刷新
    expect(svc.resolveModel("general-purpose").model).toBe(m2);
  });

  it("缓存为空且无 override/agentConfig.model → 拗错(不静默降级)", () => {
    const svc = makeModelService(agentDir);
    svc.initModel({
      modelRegistry: makeEmptyRegistry(),
      sessionId: "s",
      // ctxModel 不传 → 缓存为空
    });
    // 空 registry + 空 ctxModel → 第三层不可用 → 拗错
    expect(() => svc.resolveModel("general-purpose")).toThrow(/No available model/);
  });
});

// ============================================================
// scoped-models 白名单读取（getScopedModels / resolveModel 自动挂接）
// ============================================================

describe("ModelConfigService scoped-models", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function writeProvidersJson(scopedModels: unknown): void {
    fs.mkdirSync(path.join(agentDir, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "config", "providers.json"),
      JSON.stringify({ scopedModels }),
      "utf-8",
    );
  }

  it("文件缺失 → 空数组（未启用）", () => {
    expect(makeModelService(agentDir).getScopedModels()).toEqual([]);
  });

  it("正常 string[] 原样返回（含带后缀条目——写入侧放行形态）", () => {
    writeProvidersJson(["p/a", "p/b:high"]);
    expect(makeModelService(agentDir).getScopedModels()).toEqual(["p/a", "p/b:high"]);
  });

  it("坏 JSON / 字段非数组 / 混入非字符串条目 → 宽松回空 / 过滤", () => {
    fs.mkdirSync(path.join(agentDir, "config"), { recursive: true });
    fs.writeFileSync(path.join(agentDir, "config", "providers.json"), "{not json", "utf-8");
    expect(makeModelService(agentDir).getScopedModels()).toEqual([]);

    writeProvidersJson("not-an-array");
    expect(makeModelService(agentDir).getScopedModels()).toEqual([]);

    writeProvidersJson(["p/a", 42, null]);
    expect(makeModelService(agentDir).getScopedModels()).toEqual(["p/a"]);
  });

  it("resolveModel 显式指定自动过白名单（service 层挂接，调用方零改动）", () => {
    writeProvidersJson(["p1/allowed"]);
    const service = makeModelService(agentDir);
    const allowedModel = { id: "allowed", name: "L", provider: "p1", reasoning: false } as ModelInfo;
    const deniedModel = { id: "denied", name: "D", provider: "p2", reasoning: false } as ModelInfo;
    const registry: ModelRegistryLike = {
      getAvailable: () => [allowedModel, deniedModel],
      find: (provider, id) =>
        provider === "p1" && id === "allowed"
          ? allowedModel
          : provider === "p2" && id === "denied"
            ? deniedModel
            : undefined,
      hasConfiguredAuth: () => true,
    };
    service.initModel({ modelRegistry: registry, sessionId: "s1", ctxModel: undefined });
    expect(() => service.resolveModel("", { model: "p2/denied" })).toThrow(/scoped-models/);
    const ok = service.resolveModel("", { model: "p1/allowed" });
    expect(`${ok.model.provider}/${ok.model.id}`).toBe("p1/allowed");
  });
});

// ============================================================
// 模型/档位四象限解析（2026-12 用户裁决；原 model-resolver-quadrants.test.ts
// 按 test-growth 文件数门并簇入本同域宿主，用例与断言零改动）
// ============================================================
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

// ============================================================
// 档位表读链失败可见（B4：readTierTableNow 异常归 invalid，不折成 empty）
// ============================================================
//
// 读函数抛异常（非法 sid 触发路径公式 assertPiSessionId fail-fast —— 读链失败的
// 真实物种；本文件在零特征共享池，vi.mock 被 G3 静态特征拦截，故用真实抛错驱动
// 同一 catch 分支）。修复前该异常被折成 empty → 派发误报 no_tiers（「未配置档
// 位」），修复后归 invalid → tier_table_invalid，reason 含 read chain failed。

describe("ModelConfigService readTierTableNow 读链失败（B4）", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = makeTmpAgentDir();
  });
  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("读函数抛异常 → resolveTierRef 报 tier_table_invalid（不再误报 no_tiers）", () => {
    const svc = makeModelService(agentDir);
    const resolution = svc.resolveTierRef("fast", "../traversal");
    expect(resolution).toMatchObject({ kind: "error", code: "tier_table_invalid" });
    if (resolution.kind === "error") {
      expect(resolution.message).toContain("read chain failed");
      expect(resolution.message).not.toContain("no model tiers configured");
    }
  });

  it("快照在场的会话不受读链失败影响（run 级快照优先于现读）", () => {
    const svc = makeModelService(agentDir);
    svc.setRunTierTable("../traversal", {
      status: "ok",
      source: "global",
      table: { version: 1, tiers: [{ id: "fast", model: "p/f" }] },
    });
    expect(svc.resolveTierRef("fast", "../traversal")).toMatchObject({ kind: "tier", model: "p/f" });
  });
});
