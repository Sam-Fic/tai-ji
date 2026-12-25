// src/__tests__/model-tiers.test.ts
//
// 档位域 mock 型单测：
// - formatModelTierList 注入段渲染（id 码点序 / escapeXml / 空表空串 / thinkingLevel 省略）
// - readEffectiveModelTiers 的 missing 语义（真文件系统断言归探针——B7/B9/B18 的
//   损坏文件形态由探针层覆盖；单测只触「文件不存在」这一零写入路径）
// - ModelConfigService 壳展开（E11）：命中展开 / 显式 thinkingLevel 优先 / 含 / 透传 /
//   未命中透传 catalog 裁决链（tier_table_invalid 终审，错误码前缀 = B5/B9 取证字样）/
//   快照优先（T4 语义）/ initModel 不播种快照（C-P2：快照只由注入器发布）+
//   单槽快照仅同会话采信（C-P8 + S-2）+ 进程级解析槽注册（闭包锚定注册时会话）。
//
// fake registry 走 ModelRegistryLike duck-typing（model-resolver.ts 契约），不用 vi.mock。

import { afterEach, describe, expect, it, vi } from "vitest";

import { expandTierRef, type ModelTierTableRead } from "@zhushanwen/extension-protocol/model-tiers";
import { formatModelTierList, type ModelTierEntry } from "../../shared/injection-render.ts";
import { readEffectiveModelTiers } from "../assembly/model-tiers.ts";
import {
  ModelConfigService,
  type ModelServiceSessionInit,
} from "../assembly/model-config-service.ts";
import type { ModelInfo, ModelRegistryLike } from "../assembly/model-resolver.ts";
import { registerModelTierResolver, resolveModelTierRefSync } from "@zhushanwen/extension-protocol/model-tiers";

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

/** makeService 注入的会话 id（发布快照与解析的会话键同源）。 */
const SERVICE_SID = "019c0e58-7a11-7d70-bbbb-5f9d1e83a1a1";

/** 裸 Service（不经进程级单例槽）；agentDir 指向不存在目录 → 全局表 missing。 */
function makeService(sessionId = SERVICE_SID): ModelConfigService {
  const service = new ModelConfigService({ agentDir: "/nonexistent-tiers-agent-dir", cwd: "/nonexistent-cwd" });
  const init: ModelServiceSessionInit = {
    modelRegistry: makeRegistry([makeModel("mock-fast"), makeModel("mock-deep"), makeModel("mock-main")]),
    sessionId,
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

// ── readEffectiveModelTiers 防线形态（prune 变异保护面，mock fs 分流零真盘）───
// B-P2/A-P2/B-P4（regularFileGate 三态门）、A-P3/B-P3/C-P5（读序会话先读）、
// A-P2（readFileSync catch ENOENT 归 missing 分支）的仓内变异锚：摘 gate 行 /
// 读序行 / ENOENT 分支后本 describe 用例红。真 FIFO/权限协作形态归探针层
// （B16/B19 + R1 交付探针），这里只锚「分类与读序」的可 mock 断言面。

vi.mock("@zhushanwen/extension-protocol/fs-guard", () => ({
  regularFileGate: (path: string) => {
    if (path === "/fake-agents/tiers-mock-sid-a/model-tiers.json") return { kind: "regular" };
    if (path === "/fake-agents/enoent-sid/model-tiers.json") return { kind: "regular" };
    if (path === "/fake-agents/fifo-sid/model-tiers.json") return { kind: "special", noun: "FIFO" };
    if (path === "/fake-agents/eaccs-sid/model-tiers.json") {
      return { kind: "error", reason: "EACCES: permission denied, lstat" };
    }
    return { kind: "missing" };
  },
}));

vi.mock("@taiji/shared/session-store-paths", () => ({
  getSessionModelTiersPath: (sid: string) => `/fake-agents/${sid}/model-tiers.json`,
}));

vi.mock("../assembly/store-base.ts", () => ({
  resolveSessionStoreBase: () => undefined,
}));

vi.mock("node:fs", () => ({
  readFileSync: (path: string) => {
    if (path === "/fake-agents/tiers-mock-sid-a/model-tiers.json") {
      return JSON.stringify({ version: 1, tiers: [{ id: "fast", model: "s/f", thinkingLevel: "low" }] });
    }
    if (path === "/fake-global/model-tiers.json") {
      throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES" });
    }
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  },
}));

vi.mock("@zhushanwen/extension-protocol/model-tiers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/extension-protocol/model-tiers")>();
  return { ...actual };
});

describe("readEffectiveModelTiers 防线形态（mock fs 分流）", () => {
  it("会话覆盖在场 → source=session，全局 io-error 不短路压过（A-P3/B-P3/C-P5 读序）", () => {
    const read = readEffectiveModelTiers("tiers-mock-sid-a", "/fake-agents");
    expect(read).toMatchObject({ status: "ok", source: "session" });
  });

  it("会话文件被 FIFO 置换 → invalid + 形态名词，不打开不挂起（B-P2）", () => {
    const read = readEffectiveModelTiers("fifo-sid", "/fake-agents");
    expect(read).toMatchObject({ status: "invalid", source: "session" });
    if (read.status === "invalid") expect(read.reason).toContain("FIFO");
  });

  it("lstat 本身失败（EACCES）→ io-error 可见，不静默当 missing（A-P2/B-P4）", () => {
    const read = readEffectiveModelTiers("eaccs-sid", "/fake-agents");
    expect(read).toMatchObject({ status: "invalid", source: "session" });
    if (read.status === "invalid") expect(read.reason).toContain("EACCES");
  });

  it("gate 判 regular 后 open 阶段 ENOENT（lstat→open 窗口消失）→ 归 missing 回落全局，不误报 invalid（A-P2）", () => {
    // 门与 open 之间文件被删（如并发「恢复继承」删覆盖文件）：读侧三态里「文件不
    // 存在」不是损坏——归 missing 走全局回落（两缺 → empty）；归 io-error 则误报
    // tier_table_invalid 拒掉本 run 全部档位派发（A-P2 的实质修复分支）。
    const read = readEffectiveModelTiers("enoent-sid", "/fake-agents");
    expect(read).toEqual({ status: "empty", source: "none" });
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
  it("initModel 不播种快照（快照空 = 生产可达形态）并注册锚定当前会话的解析槽", () => {
    const service = makeService();
    expect(service.getRunTierTable()).toBeUndefined();
    // 槽已注册：解析走当前会话键（快照空 → 现读 → missing → no_tiers）。
    expect(service.resolveTierRef("fast")).toMatchObject({ kind: "error", code: "no_tiers" });
  });

  it("override.model 命中档位名 → 展开为具体模型 + 档位自带 thinkingLevel", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", { model: "fast" });
    expect(resolved.model.provider).toBe("mockllm");
    expect(resolved.model.id).toBe("mock-fast");
    expect(resolved.thinkingLevel).toBe("medium");
  });

  it("工具显式 thinkingLevel 优先于档位自带值", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", { model: "fast", thinkingLevel: "high" });
    expect(resolved.model.id).toBe("mock-fast");
    expect(resolved.thinkingLevel).toBe("high");
  });

  it("含 / 的具体模型串透传（快照存在也不劫持）", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", { model: "mockllm/mock-deep:low" });
    expect(resolved.model.id).toBe("mock-deep");
    expect(resolved.thinkingLevel).toBe("low");
  });

  it("userOverride 词形同样展开（workflow 脚本 agent() 路径）", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, okRead(GLOBAL_TIERS));
    const resolved = service.resolveModel("", undefined, undefined, undefined, {
      model: "deep",
      thinkingLevel: undefined,
    });
    expect(resolved.model.id).toBe("mock-deep");
    // deep 无自带 thinkingLevel → 纯函数回落该模型最高可用档（off..high → high）。
    expect(resolved.thinkingLevel).toBe("high");
  });

  it("未定义档位名 → 透传 catalog 裁决链：前置档位语境行 + registry 未命中候选（不终审）", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, okRead(GLOBAL_TIERS));
    let message = "";
    try {
      service.resolveModel("", { model: "nope" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    // 语境行首行（tierMissHintLine：可用档位清单 + 恢复动作）；随后是既有 registry
    // 未命中错误（Did-you-mean / similar 候选）——档位门不截断 catalog 错误恢复链。
    expect(message.startsWith('model-tiers: "nope" is not a tier of this session')).toBe(true);
    expect(message).toContain("Available tiers: deep, fast");
    expect(message).toContain("is not a registry entry");
    expect(message).toContain("mockllm/");
  });

  it("快照为 invalid → throw tier_table_invalid 前缀（不回落现读，B9）", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, {
      status: "invalid",
      source: "session",
      path: "/x/model-tiers.json",
      reason: "invalid JSON (boom)",
    });
    expect(() => service.resolveModel("", { model: "fast" })).toThrow(/^tier_table_invalid: /);
    expect(() => service.resolveModel("", { model: "fast" })).toThrow(/\/x\/model-tiers\.json/);
  });

  it("快照未发布 → 现读回落（missing → 无档位 → 透传 catalog，B22 语义；生产可达形态）", () => {
    // C-P2 后 initModel 不播种：新 Service 在首个 before_agent_start 发布前就是
    // 「快照空」形态，解析现读文件（agentDir 不存在 → missing → 无档位可用）。
    // 未命中不终审：透传 catalog 裁决链，错误前置无档位语境行。
    const service = makeService();
    expect(service.getRunTierTable()).toBeUndefined();
    let message = "";
    try {
      service.resolveModel("", { model: "fast" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message.startsWith('model-tiers: "fast" is not a tier (this session has no model tiers configured)')).toBe(true);
    expect(message).toContain("is not a registry entry");
  });

  it("档位目标模型不在注册表 → 现有 catalog 错误（not_found，B6 的现有分类化通道）", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, okRead([{ id: "ghost", model: "mockllm/ghost-model" }]));
    expect(() => service.resolveModel("", { model: "ghost" })).toThrow(/ghost-model/);
  });

  it("展开后的串在下游门失败 → 错误前置档位溯源行（B6：含档位名与配置值）", () => {
    const service = makeService();
    service.setRunTierTable(SERVICE_SID, okRead([{ id: "ghost", model: "mockllm/ghost-model" }]));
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
    service.setRunTierTable(SERVICE_SID, okRead(GLOBAL_TIERS));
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
    service.setRunTierTable(SERVICE_SID, okRead(GLOBAL_TIERS));
    expect(service.resolveTierRef("fast")).toMatchObject({ kind: "tier", model: "mockllm/mock-fast", thinkingLevel: "medium" });
    expect(service.resolveTierRef("p/m")).toEqual({ kind: "model", ref: "p/m" });
  });

  it("同进程切会话：单槽快照仅同会话采信，B 会话解析 B 的表不串 A 的快照（C-P8 + S-2 单槽）", () => {
    const service = makeService();
    const sidB = "019c0e58-7a11-7d70-bbbb-5f9d1e83a1a2";
    service.setRunTierTable(SERVICE_SID, okRead([{ id: "fast", model: "mockllm/mock-deep", thinkingLevel: "low" }]));
    // 切会话：initModel(B) 重设当前会话 + 重注册槽（不播种——B 的快照未发布）。
    service.initModel({
      modelRegistry: makeRegistry([makeModel("mock-fast"), makeModel("mock-deep")]),
      sessionId: sidB,
    });
    expect(service.resolveTierRef("fast")).toMatchObject({ kind: "error", code: "no_tiers" });
    // B 发布自己的快照后解析 B 的展开值（单槽被 B 的发布覆盖，零跨会话累积——S-2）。
    service.setRunTierTable(sidB, okRead([{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "high" }]));
    expect(service.resolveTierRef("fast")).toMatchObject({ kind: "tier", model: "mockllm/mock-fast", thinkingLevel: "high" });
    expect(service.getRunTierTable()).toMatchObject({ status: "ok", source: "global" });
    // 锚定 A 的解析不采信 B 的槽快照（单槽按发布 sid 匹配）：现读 A 生效表（测试零写盘
    // 原则下 agentDir 不存在 → 无档位可用）——锚定语义 = 回 A 的会话，不串 B 的表。
    expect(service.resolveTierRef("fast", SERVICE_SID)).toMatchObject({ kind: "error", code: "no_tiers" });
  });

  it("切会话后槽闭包随 initModel 重锚，显式锚定 A 的解析回 A 的会话（单槽不采信 B 快照；C-P8）", () => {
    const service = makeService();
    const sidB = "019c0e58-7a11-7d70-bbbb-5f9d1e83a1a3";
    service.setRunTierTable(SERVICE_SID, okRead([{ id: "fast", model: "mockllm/mock-deep", thinkingLevel: "low" }]));
    // A 时代捕获的槽消费（进程级槽闭包 = initModel(A) 注册、锚定 SERVICE_SID）。
    const resolveViaSlot = () => resolveModelTierRefSync("fast");
    expect(resolveViaSlot()).toMatchObject({ kind: "tier", model: "mockllm/mock-deep", thinkingLevel: "low" });
    // 切会话：initModel(B) 换槽闭包（锚定 sidB）；B 解析走 B（发布 B 快照后同会话采信）。
    service.initModel({
      modelRegistry: makeRegistry([makeModel("mock-fast"), makeModel("mock-deep")]),
      sessionId: sidB,
    });
    service.setRunTierTable(sidB, okRead([{ id: "fast", model: "mockllm/mock-fast", thinkingLevel: "high" }]));
    expect(resolveViaSlot()).toMatchObject({ kind: "tier", model: "mockllm/mock-fast", thinkingLevel: "high" });
    // A 时代在途解析（生产形态 = 派发链显式传 run 归属会话 id）：不采信 B 的槽快照，
    // 现读 A 生效表（agentDir 不存在 → 无档位可用——锚定回 A 的会话，不串 B 的表）。
    expect(service.resolveTierRef("fast", SERVICE_SID)).toMatchObject({ kind: "error", code: "no_tiers" });
  });
});
