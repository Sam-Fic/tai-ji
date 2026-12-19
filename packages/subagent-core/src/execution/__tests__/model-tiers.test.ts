// src/__tests__/model-tiers.test.ts
//
// 档位域 mock 型单测：
// - formatModelTierList 注入段渲染（id 码点序 / escapeXml / 空表空串 / thinkingLevel 省略）
// - readEffectiveModelTiers 的 missing 语义（真文件系统断言归探针——B7/B9/B18 的
//   损坏文件形态由探针层覆盖；单测只触「文件不存在」这一零写入路径）
// - ModelConfigService 壳展开（E11）：命中展开 / 显式 thinkingLevel 优先 / 含 / 透传 /
//   三类失败 throw（错误码前缀 = B5/B9 取证字样）/ 快照优先（T4 语义）/
//   initModel 播种快照 + 进程级解析槽注册。
//
// fake registry 走 ModelRegistryLike duck-typing（model-resolver.ts 契约），不用 vi.mock。

import { afterEach, describe, expect, it } from "vitest";

import { expandTierRef, type ModelTierTableRead } from "@zhushanwen/extension-protocol/model-tiers";
import { formatModelTierList, type ModelTierEntry } from "../../shared/injection-render.ts";
import { readEffectiveModelTiers } from "../assembly/model-tiers.ts";
import {
  ModelConfigService,
  type ModelServiceSessionInit,
} from "../assembly/model-config-service.ts";
import type { ModelInfo, ModelRegistryLike } from "../assembly/model-resolver.ts";
import { registerModelTierResolver } from "@zhushanwen/extension-protocol/model-tiers";

// ── fakes ───────────────────────────────────────────────────────────────────

function makeModel(id: string, opts?: { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> }): ModelInfo {
  return {
    id,
    name: id,
    provider: "mockllm",
    reasoning: opts?.reasoning ?? true,
    ...(opts?.thinkingLevelMap !== undefined ? { thinkingLevelMap: opts.thinkingLevelMap } : {}),
  };
}

function makeRegistry(models: ModelInfo[]): ModelRegistryLike {
  return {
    getAvailable: () => models,
    find: (provider, modelId) => models.find((m) => m.provider === provider && m.id === modelId),
    hasConfiguredAuth: () => true,
  };
}

const GLOBAL_TIERS = [
  { id: "fast", model: "mockllm/mock-fast", thinkingLevel: "medium" },
  { id: "deep", model: "mockllm/mock-deep" },
];

const okRead = (tiers: typeof GLOBAL_TIERS): ModelTierTableRead => ({
  status: "ok",
  source: "global",
  table: { version: 1, tiers },
});

/** 裸 Service（不经进程级单例槽）；agentDir 指向不存在目录 → 全局表 missing。 */
function makeService(): ModelConfigService {
  const service = new ModelConfigService({ agentDir: "/nonexistent-tiers-agent-dir", cwd: "/nonexistent-cwd" });
  const init: ModelServiceSessionInit = {
    modelRegistry: makeRegistry([makeModel("mock-fast"), makeModel("mock-deep"), makeModel("mock-main")]),
    sessionId: "019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1",
  };
  service.initModel(init);
  return service;
}

// initModel 会注册进程级解析槽（进程全局副作用），每个用例后拆除防跨用例泄漏。
afterEach(() => {
  registerModelTierResolver(undefined);
});

// ── formatModelTierList ─────────────────────────────────────────────────────

describe("formatModelTierList", () => {
  it("按 id 码点序渲染（跨环境字节稳定，与注入契约一致）", () => {
    const tiers: ModelTierEntry[] = [
      { id: "fast", model: "p/fast", thinkingLevel: "medium" },
      { id: "deep", model: "p/deep" },
    ];
    const out = formatModelTierList(tiers, { guide: "GUIDE" });
    expect(out).toContain("<available_model_tiers>");
    expect(out.indexOf("<id>deep</id>")).toBeLessThan(out.indexOf("<id>fast</id>"));
    expect(out).toContain("<tier><id>deep</id><model>p/deep</model></tier>");
    expect(out).toContain("<tier><id>fast</id><model>p/fast</model><thinkingLevel>medium</thinkingLevel></tier>");
    expect(out).toContain("GUIDE");
    expect(out.endsWith("</available_model_tiers>")).toBe(true);
  });

  it("空表返回空串（不注入判据契约）", () => {
    expect(formatModelTierList([], { guide: "GUIDE" })).toBe("");
  });

  it("全字段 escapeXml（用户自定义 id/model 是不可信输入）", () => {
    const out = formatModelTierList([{ id: "fast", model: 'p/m< "&' }], { guide: "g" });
    expect(out).toContain('p/m&lt; &quot;&amp;');
    expect(out).not.toContain('p/m<');
  });
});

// ── readEffectiveModelTiers（missing 语义；损坏形态归探针）───────────────────

describe("readEffectiveModelTiers", () => {
  it("无会话 id + 全局表不存在 → empty（source none）", () => {
    expect(readEffectiveModelTiers(undefined, "/nonexistent-tiers-agent-dir")).toEqual({
      status: "empty",
      source: "none",
    });
  });

  it("会话 id 在场但两份文件都不存在 → empty", () => {
    expect(readEffectiveModelTiers("019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1", "/nonexistent-tiers-agent-dir")).toEqual({
      status: "empty",
      source: "none",
    });
  });

  it("expandTierRef 对 missing 读出 no_tiers（读侧与展开语义衔接）", () => {
    const read = readEffectiveModelTiers(undefined, "/nonexistent-tiers-agent-dir");
    expect(expandTierRef(read, "fast")).toMatchObject({ kind: "error", code: "no_tiers" });
  });
});

// ── ModelConfigService 壳展开（E11）────────────────────────────────────────

describe("ModelConfigService 档位壳展开", () => {
  it("initModel 播种快照（missing → empty）并注册进程级解析槽", () => {
    const service = makeService();
    expect(service.getRunTierTable()).toEqual({ status: "empty", source: "none" });
    // 槽已注册：经槽消费同一 Service 的解析（empty → no_tiers）。
    expect(expandTierRef(service.getRunTierTable()!, "fast")).toMatchObject({ kind: "error", code: "no_tiers" });
  });

  it("override.model 命中档位名 → 展开为具体模型 + 档位自带 thinkingLevel", () => {
    const service = makeService();
    service.setRunTierTable(okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", { model: "fast" });
    expect(resolved.model.provider).toBe("mockllm");
    expect(resolved.model.id).toBe("mock-fast");
    expect(resolved.thinkingLevel).toBe("medium");
  });

  it("工具显式 thinkingLevel 优先于档位自带值", () => {
    const service = makeService();
    service.setRunTierTable(okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", { model: "fast", thinkingLevel: "high" });
    expect(resolved.model.id).toBe("mock-fast");
    expect(resolved.thinkingLevel).toBe("high");
  });

  it("含 / 的具体模型串透传（快照存在也不劫持）", () => {
    const service = makeService();
    service.setRunTierTable(okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", { model: "mockllm/mock-deep:low" });
    expect(resolved.model.id).toBe("mock-deep");
    expect(resolved.thinkingLevel).toBe("low");
  });

  it("userOverride 词形同样展开（workflow 脚本 agent() 路径）", () => {
    const service = makeService();
    service.setRunTierTable(okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", undefined, undefined, undefined, {
      model: "deep",
      thinkingLevel: undefined,
    });
    expect(resolved.model.id).toBe("mock-deep");
    // deep 无自带 thinkingLevel → 纯函数回落该模型最高可用档（off..high → high）。
    expect(resolved.thinkingLevel).toBe("high");
  });

  it("未定义档位名 throw，message 以 tier_not_found 前缀开头并含可用档位", () => {
    const service = makeService();
    service.setRunTierTable(okRead(GLOBAL_TIERS));
    expect(() => service.resolveModel("", { model: "nope" })).toThrow(/^tier_not_found: /);
    expect(() => service.resolveModel("", { model: "nope" })).toThrow(/Available tiers: deep, fast/);
  });

  it("快照为 invalid → throw tier_table_invalid 前缀（不回落现读，B9）", () => {
    const service = makeService();
    service.setRunTierTable({
      status: "invalid",
      source: "session",
      path: "/x/model-tiers.json",
      reason: "invalid JSON (boom)",
    });
    expect(() => service.resolveModel("", { model: "fast" })).toThrow(/^tier_table_invalid: /);
    expect(() => service.resolveModel("", { model: "fast" })).toThrow(/\/x\/model-tiers\.json/);
  });

  it("快照未发布（undefined）→ 现读回落（missing → no_tiers，B22 语义）", () => {
    const service = makeService();
    // 直接清空快照模拟「session_start 前」的未发布态。
    service.setRunTierTable(undefined as unknown as ModelTierTableRead);
    expect(() => service.resolveModel("", { model: "fast" })).toThrow(/^no_tiers: /);
  });

  it("档位目标模型不在注册表 → 现有 catalog 错误（not_found，B6 的现有分类化通道）", () => {
    const service = makeService();
    service.setRunTierTable(okRead([{ id: "ghost", model: "mockllm/ghost-model" }]));
    expect(() => service.resolveModel("", { model: "ghost" })).toThrow(/ghost-model/);
  });

  it("展开后的串在下游门失败 → 错误前置档位溯源行（B6：含档位名与配置值）", () => {
    const service = makeService();
    service.setRunTierTable(okRead([{ id: "ghost", model: "mockllm/ghost-model" }]));
    let message = "";
    try {
      service.resolveModel("", { model: "ghost" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    // 前置行（tier id → 展开值）在首行；分类化原文（registry 全等裁决 + 恢复动作）完整保留在后续行
    expect(message.startsWith('tier "ghost" → "mockllm/ghost-model"')).toBe(true);
    expect(message).toContain("is not a registry entry");
  });

  it("展开零命中（具体模型串直败）→ 错误原样重抛，无前置行", () => {
    const service = makeService();
    service.setRunTierTable(okRead(GLOBAL_TIERS));
    let message = "";
    try {
      service.resolveModel("", { model: "mockllm/ghost-direct" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message.startsWith("Model ")).toBe(true);
    expect(message).not.toContain('tier "');
  });

  it("resolveTierRef 是槽注册闭包的同源入口（进程级解析槽消费面）", () => {
    const service = makeService();
    service.setRunTierTable(okRead(GLOBAL_TIERS));
    expect(service.resolveTierRef("fast")).toMatchObject({ kind: "tier", model: "mockllm/mock-fast", thinkingLevel: "medium" });
    expect(service.resolveTierRef("p/m")).toEqual({ kind: "model", ref: "p/m" });
  });
});
