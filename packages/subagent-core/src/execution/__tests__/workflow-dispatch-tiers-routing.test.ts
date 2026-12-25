// src/execution/__tests__/workflow-dispatch-tiers-routing.test.ts
//
// [model-tiers B-2 前移] workflow 成员级档位展开前置（resolveWorkflowIdentity 展开块
// 移出 isPiRoute 门）的路由分支回归锚：
//   - 非 pi 引擎路由：脚本 agent({model:"fast"}) 的 opts.model 在进入
//     resolveWorkflowModel（引擎翻译层）之前已展开为具体串（此前裸档位名直进引擎
//     翻译层，引擎侧报「模型不存在」，B-2）；sid 锚定保持（resolveTierRef 收到
//     run 归属会话 id，R1-N2 语义不回归）；
//   - thinkingLevel 三层序在非 pi 路由同样成立：脚本显式值 > 档位自带值 >
//     run 级继承（inheritThinkingLevel 合成保持，随展开块一并覆盖非 pi）；
//   - 查表未命中（no_tiers / tier_not_found）两路由均不终审透传：非 pi 原串交引擎
//     validateModel 裁决（N1 短名回归修复——非 pi 引擎原生支持无斜杠短名）；pi 原串
//     交既有 catalog 裁决链（D8 断言否决，错误前置档位语境行）；
//     tier_table_invalid 不透传（表坏是真故障，信封保持）；
//   - pi 路由回归：展开写回 opts/execOpts 后 resolveIdentity 收到具体串（壳展开点
//     对含 "/" 串透传，防双展开），既有三层序语义不变。
//
// 形态：makeDispatchPendingHarness（mock 型 harness，全部依赖直构 mock，零真实引擎
// 零落盘）+ registry 注册非 pi 假引擎替身（路由面）；vi.mock 注册约束见 harness 头注
//（本文件无需 vi.mock）。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { ModelTierResolution } from "@zhushanwen/extension-protocol/model-tiers";
import type { EnginePort, EngineRunResult } from "../engine/port.ts";
import type { AgentOutcome, EngineCapabilities, ProbeReport } from "../engine/types.ts";
import { clearEngines, registerEngine } from "../engine/registry.ts";
import { resetMemberReusePoolsForTest } from "../service/member-reuse-pool.ts";
import { makeDispatchPendingHarness } from "./helpers/workflow-dispatch-pending-harness.ts";
import type { WorkflowDispatchDeps } from "../service/workflow-dispatch.ts";

// ============================================================
// 非 pi 引擎替身（路由面：routeEngineForHost 经 registry 取用；run 捕获 task）
// ============================================================

class FakeNonPiEngine implements EnginePort {
  readonly id = "fake-nonpi";
  readonly tasks: AgentCallOpts[] = [];

  capabilities(): EngineCapabilities {
    return {
      schemaEnforcement: "emulated",
      steer: "unsupported",
      conversation: "cold",
      personaInjection: "prompt",
      eventGranularity: "coarse",
      sandbox: "none",
      sessionRead: "full",
      resume: "cold",
      interrupt: "kill-only",
      permissionMode: "native",
      maxTurns: false,
    };
  }

  async probe(): Promise<ProbeReport> {
    return { ok: true, engineVersion: "fake-nonpi", checks: [{ name: "bin", ok: true }] };
  }

  async read(): Promise<never> {
    throw new Error("fake-nonpi: session read unsupported");
  }

  async run(task: AgentCallOpts): Promise<EngineRunResult> {
    this.tasks.push(task);
    const outcome: AgentOutcome = { engineId: this.id, content: "done", durationMs: 1 };
    return {
      handle: {
        data: { v: 1, engineId: this.id, sessionRef: { dbPath: "<db>" }, adapterVersion: "fake-nonpi" },
      },
      outcome,
    };
  }
}

// ============================================================
// harness 变体：模型服务 mock 带档位解析 + run 归属 sid 锚定 + 非 pi 引擎注册
// ============================================================

/** 档位解析 mock（用例内 mockImplementation 覆写决议产物）。 */
let resolveTierRef: ReturnType<typeof vi.fn<(raw: string, sid?: string) => ModelTierResolution>>;

/** 当前注册的非 pi 替身实例（beforeEach 创建，用例断言 task 捕获面）。 */
let fake: FakeNonPiEngine;

const RUN_ID = "run-tiers-routing";

beforeEach(() => {
  clearEngines();
  fake = new FakeNonPiEngine();
  registerEngine("fake-nonpi", () => fake);
});

afterEach(() => {
  resetMemberReusePoolsForTest();
  vi.clearAllMocks();
  clearEngines();
});

/** 覆写 harness deps：getModelService 带 resolveTierRef、getRunMainSessionId 锚定值。 */
function harnessWithTiers(): ReturnType<typeof makeDispatchPendingHarness> {
  const h = makeDispatchPendingHarness();
  resolveTierRef = vi.fn((raw: string): ModelTierResolution => ({ kind: "model", ref: raw }));
  const modelService = {
    assertGlobalConfigReadable: () => {},
    getAgentConfig: () => undefined,
    getGlobalConfig: () => ({ defaultEngine: "pi" }),
    resolveTierRef: (raw: string, sid?: string) => resolveTierRef(raw, sid),
    // pi 分支 D8 目录断言消费面：展开值（mockllm/*）在册，断言通过。
    getModelRegistry: () => ({
      getAvailable: () => [
        { provider: "mockllm", id: "mock-fast" },
        { provider: "mockllm", id: "mock-deep" },
      ],
    }),
    getScopedModels: () => [],
  };
  (h.deps as { getModelService: WorkflowDispatchDeps["getModelService"] }).getModelService =
    (() => modelService) as unknown as WorkflowDispatchDeps["getModelService"];
  (h.deps as { getRunMainSessionId: WorkflowDispatchDeps["getRunMainSessionId"] }).getRunMainSessionId =
    vi.fn(async () => "root-sess");
  return h;
}

describe("workflow 成员级档位展开前置（B-2 非 pi 路由）", () => {
  it("非 pi 路由：opts.model 档位名进入 resolveWorkflowModel（引擎翻译层）前已展开为具体串", async () => {
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({ kind: "tier", id: "fast", model: "mockllm/mock-fast", thinkingLevel: "high" }));
    const opts: AgentCallOpts = { prompt: "调研 A", description: "research-a", model: "fast", engine: "fake-nonpi" };
    const result = await h.dispatch.executeWorkflowAgent(opts, RUN_ID, undefined, undefined, undefined, undefined, "medium");

    expect(result.subagentId).toBe(h.record.id);
    // sid 锚定不回归（R1-N2）：按 run 归属会话解析档位表。
    expect(resolveTierRef).toHaveBeenCalledWith("fast", "root-sess");
    // 展开值写回调用参数（「展开值入引擎」口径）。
    expect(opts.model).toBe("mockllm/mock-fast");
    // 非 pi 引擎收到的必为具体串（此前裸档位名 "fast" 直进引擎翻译层——B-2 缺陷面）。
    expect(fake.tasks).toHaveLength(1);
    expect(fake.tasks[0]!.model).toBe("mockllm/mock-fast");
    // 档位自带值压过 run 级继承（三层序中层 2 > 层 3）。
    expect(fake.tasks[0]!.thinkingLevel).toBe("high");
    // 非 pi identity 解析收到的 engineModel = 展开值（翻译层输入已是具体串）。
    const identityCall = vi.mocked(h.deps.resolveIdentityForEngine).mock.calls[0]!;
    expect(identityCall[1]).toBe("mockllm/mock-fast");
    // harness 的 pi 引擎未被路由（非 pi 短路不走 piEngine 通道）。
    const piEngineRun = h.deps.resolveChatEnginePort().run as unknown as ReturnType<typeof vi.fn>;
    expect(piEngineRun.mock.calls).toHaveLength(0);
  });

  it("非 pi 路由：档位无自带 thinkingLevel → run 级继承合成（inheritThinkingLevel 保持）", async () => {
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({ kind: "tier", id: "deep", model: "mockllm/mock-deep" }));
    const opts: AgentCallOpts = { prompt: "调研 B", description: "research-b", model: "deep", engine: "fake-nonpi" };
    await h.dispatch.executeWorkflowAgent(opts, RUN_ID, undefined, undefined, undefined, undefined, "medium");

    expect(fake.tasks).toHaveLength(1);
    expect(fake.tasks[0]!.model).toBe("mockllm/mock-deep");
    // 档位无自带值 → run 级继承兜底（既有继承语义随展开块覆盖非 pi 路由）。
    expect(fake.tasks[0]!.thinkingLevel).toBe("medium");
  });

  it("非 pi 路由：无表时短名透传引擎裁决（no_tiers 不再拒绝，N1）", async () => {
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({
        kind: "error",
        code: "no_tiers",
        message: 'model "mimo-v2.6-pro" looks like a tier id, but this session has no model tiers configured.',
        availableTierIds: [],
      }));
    const opts: AgentCallOpts = { prompt: "调研 F", description: "research-f", model: "mimo-v2.6-pro", engine: "fake-nonpi" };
    const result = await h.dispatch.executeWorkflowAgent(opts, RUN_ID);

    expect(result.subagentId).toBe(h.record.id);
    // 回退透传：opts.model 原串保持（不展开不写回），引擎收到原串裁决。
    expect(opts.model).toBe("mimo-v2.6-pro");
    expect(fake.tasks).toHaveLength(1);
    expect(fake.tasks[0]!.model).toBe("mimo-v2.6-pro");
  });

  it("非 pi 路由：有表未命中短名透传引擎裁决（tier_not_found 不再拒绝，N1）", async () => {
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({
        kind: "error",
        code: "tier_not_found",
        message: 'model "nope" is not a model tier of this session and not a "provider/modelId" ref.',
        availableTierIds: ["deep", "fast"],
      }));
    const opts: AgentCallOpts = { prompt: "调研 C", description: "research-c", model: "nope", engine: "fake-nonpi" };
    const result = await h.dispatch.executeWorkflowAgent(opts, RUN_ID);

    expect(result.subagentId).toBe(h.record.id);
    // 回退透传：原串直达引擎（假引擎无翻译/校验面 → 原样到达 run task）；
    // thinkingLevel 无档位自带值 → run 级继承兑底（与具体串透传同形）。
    expect(opts.model).toBe("nope");
    expect(fake.tasks).toHaveLength(1);
    expect(fake.tasks[0]!.model).toBe("nope");
    expect(fake.tasks[0]!.thinkingLevel).toBeUndefined();
  });

  it("非 pi 路由：tier_table_invalid 不回退（表坏是真故障，信封保持）", async () => {
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({
        kind: "error",
        code: "tier_table_invalid",
        message: "The model tier table is invalid ((unresolved): tier table read chain failed: x).",
        availableTierIds: [],
      }));
    const opts: AgentCallOpts = { prompt: "调研 G", description: "research-g", model: "mimo-v2.6-pro", engine: "fake-nonpi" };
    await expect(h.dispatch.executeWorkflowAgent(opts, RUN_ID)).rejects.toThrow(/^tier_table_invalid: /);
    expect(fake.tasks).toHaveLength(0);
  });
});

describe("workflow 成员级 pi 路由回归（前置展开防双展开 + 三层序保持）", () => {
  it("pi 路由：展开写回后 resolveIdentity 收到具体串（壳对含 / 串透传，无二次查表）", async () => {
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({ kind: "tier", id: "fast", model: "mockllm/mock-fast", thinkingLevel: "high" }));
    const opts: AgentCallOpts = { prompt: "调研 D", description: "research-d", model: "fast" };
    const result = await h.dispatch.executeWorkflowAgent(opts, RUN_ID, undefined, undefined, undefined, undefined, "medium");

    expect(result.subagentId).toBe(h.record.id);
    expect(resolveTierRef).toHaveBeenCalledWith("fast", "root-sess");
    expect(opts.model).toBe("mockllm/mock-fast");
    // pi identity 解析（壳展开点上游）收到的是展开值：壳内 expandTierInOverride 对
    // 含 "/" 串透传——结构性防双展开，查表恒一次。
    const identityCall = vi.mocked(h.deps.resolveIdentity).mock.calls[0]!;
    expect(identityCall[0]!.model).toBe("mockllm/mock-fast");
    expect(identityCall[0]!.thinkingLevel).toBe("high");
  });

  it("pi 路由：档位未命中透传 catalog 裁决链（D8 断言否决 + 前置档位语境行，零 identity 解析零引擎 spawn）", async () => {
    // 档位门不终审（错误链不截断裁决）：查表未命中原串交既有 catalog 裁决链，
    // D8 目录断言否决（available 清单错误），catch 前置 tierMissHintLine 语境行；
    // record 创建前拒绝不变（identity 解析未触达、零引擎 spawn）。
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({
        kind: "error",
        code: "tier_not_found",
        message: 'model "nope" is not a model tier of this session and not a "provider/modelId" ref.',
        availableTierIds: ["deep", "fast"],
      }));
    const opts: AgentCallOpts = { prompt: "调研 H", description: "research-h", model: "nope" };
    let message = "";
    try {
      await h.dispatch.executeWorkflowAgent(opts, RUN_ID);
      expect.unreachable("expected dispatch to reject");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message.startsWith('model-tiers: "nope" is not a tier of this session')).toBe(true);
    expect(message).toContain("Available tiers: deep, fast");
    expect(message).toContain("is not a canonical model ref");
    expect(fake.tasks).toHaveLength(0);
    // 零 pi 链 identity 解析（D8 断言在 identity 解析之前拒绝——不变量保持）。
    expect(vi.mocked(h.deps.resolveIdentity).mock.calls).toHaveLength(0);
  });

  it("pi 路由：脚本显式档位压过档位自带值（三层序顶层保持）", async () => {
    const h = harnessWithTiers();
    resolveTierRef.mockImplementation((): ModelTierResolution =>
      ({ kind: "tier", id: "deep", model: "mockllm/mock-deep", thinkingLevel: "high" }));
    const opts: AgentCallOpts = { prompt: "调研 E", description: "research-e", model: "deep", thinkingLevel: "low" };
    await h.dispatch.executeWorkflowAgent(opts, RUN_ID, undefined, undefined, undefined, undefined, "medium");

    const identityCall = vi.mocked(h.deps.resolveIdentity).mock.calls[0]!;
    expect(identityCall[0]!.model).toBe("mockllm/mock-deep");
    // 三层序顶层：脚本显式值压过档位自带值（继承层不参与）。
    expect(identityCall[0]!.thinkingLevel).toBe("low");
  });
});
