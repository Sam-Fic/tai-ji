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
//
// growth gate 文件数义务合并：原 workflow-dispatch-member-facts.test.ts（同被测对象
// service/workflow-dispatch.ts 派发链 + member-reuse-pool 绑定池）已折入本文件（节注释
// 标来源），两节共用同一 harness 且零 vi.mock，用例体逐字保留；两文件的原文件级
// afterEach 取超集（本文件的 resetMemberReusePoolsForTest + vi.clearAllMocks +
// clearEngines，已覆盖 member-facts 节的子集），对全文件用例生效。

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import type { AgentCallOpts } from "../../shared/agent-call-types.ts";
import type { ModelTierResolution } from "@zhushanwen/extension-protocol/model-tiers";
import type { EnginePort, EngineRunResult } from "../engine/port.ts";
import type { AgentOutcome, EngineCapabilities, ProbeReport } from "../engine/types.ts";
import { clearEngines, registerEngine } from "../engine/registry.ts";
import {
  foldMemberBindings,
  registerMemberRecord,
  resetMemberReusePoolsForTest,
  type MemberReusePoolIo,
} from "../service/member-reuse-pool.ts";
import { makeDispatchPendingHarness, pendingRegisterOpts } from "./helpers/workflow-dispatch-pending-harness.ts";
import type { WorkflowDispatchDeps } from "../service/workflow-dispatch.ts";
import type { WorkflowRunEvent as WorkflowRunLogEvent } from "../../workflow/domain/events.ts";
import type { SubagentResult } from "../domain/subagent-model.ts";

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

// ═══ 来源节（原 workflow-dispatch-member-facts.test.ts）：派发成员事实三面回归锚 ═══
//
// findRunningMembers（resume 前置核实：绑定命中 + 内存 running 子集）+ 同名成员
// inFlight fail-fast（两种成因入恢复指引，零引擎 spawn）+ 子代理 id 透传（conformance
// MF-6 三出口）+ foldMemberBindings 新域事件形状。夹具同 harness；其文件级 afterEach
//（resetMemberReusePoolsForTest + vi.clearAllMocks）为本文件 afterEach 的子集，合并后
// 由本文件文件级钩子统一承担（clearEngines 增量对 member-facts 节无观察面）。

/** 注入式空事件流（绑定表经 registerMemberRecord 直写内存表，scan 仅走首载惰性路径）。 */
const emptyScanIo: MemberReusePoolIo = { scanEvents: async () => [] };

/** 失败形态的 SubagentResult 基线（S1 cancelled 早退同款形状）。 */
function failedResult(text: string): SubagentResult {
  return { text, turns: 0, durationMs: 0, success: false, sessionId: "", toolCalls: [] };
}


describe("findRunningMembers（resume 前置核实）", () => {
  it("只收「绑定命中 + 内存 running」子集：idle / 子代理不可达 / 绑定未命中恒排除", async () => {
    const h = makeDispatchPendingHarness();
    const runId = "run-find-running";
    await registerMemberRecord(runId, "running-member", "sa-running", emptyScanIo);
    await registerMemberRecord(runId, "idle-member", "sa-idle", emptyScanIo);
    await registerMemberRecord(runId, "lost-member", "sa-lost", emptyScanIo);

    const base = h.record;
    (h.deps as { peekMemberMemory: typeof h.deps.peekMemberMemory }).peekMemberMemory = vi.fn(
      (subagentId: string) => {
        if (subagentId === "sa-running") return { ...base, id: "sa-running", status: "running" as const };
        if (subagentId === "sa-idle") return { ...base, id: "sa-idle", status: "idle" as const };
        return undefined;
      },
    );

    const running = await h.dispatch.findRunningMembers(
      runId,
      ["running-member", "idle-member", "lost-member", "unbound-name"],
    );
    expect(running).toEqual(["running-member"]);
  });

  it("step 0 创建的在跑成员（record.stepIndex=0）在 step 5 同名 frontier 查询中判未释放；成员释放后不再返回", async () => {
    const h = makeDispatchPendingHarness();
    const runId = "run-cross-step-frontier";
    await registerMemberRecord(runId, "reviewer", "sa-reviewer", emptyScanIo);
    const base = h.record;
    const memberRecord = {
      ...base,
      id: "sa-reviewer",
      parentRunId: runId,
      stepIndex: 0,
      status: "running" as "running" | "idle",
      stopReason: undefined as (typeof h.record)["stopReason"],
    };
    let currentMemory: typeof memberRecord | undefined = memberRecord;
    (h.deps as { peekMemberMemory: typeof h.deps.peekMemberMemory }).peekMemberMemory = vi.fn(
      (subagentId: string) => (subagentId === "sa-reviewer" ? currentMemory : undefined),
    );

    // step 5 frontier 查询传同名 name（findRunningMembers 签名按 names 查，不受记录 stepIndex=0 限制）
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual(["reviewer"]);

    // 带停因的 running（回合落定展示态）不算在途
    memberRecord.stopReason = "completed";
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual([]);

    // 释放形态二：status 翻 idle
    memberRecord.stopReason = undefined;
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual(["reviewer"]);
    memberRecord.status = "idle";
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual([]);

    // 释放形态三：记录移出内存（archive）或复用池清空后 fold 无在跑绑定
    memberRecord.status = "running";
    currentMemory = undefined;
    expect(await h.dispatch.findRunningMembers(runId, ["reviewer"])).toEqual([]);
  });

  it("零绑定池（首派 run）→ 恒空数组（零误判，不越权猜测磁盘态）", async () => {
    const h = makeDispatchPendingHarness();
    const running = await h.dispatch.findRunningMembers("run-empty-pool", ["anything"]);
    expect(running).toEqual([]);
  });
});

describe("同名成员 inFlight fail-fast（文案改版：两种成因入指引）", () => {
  it("revive 命中 inFlight → reject，恢复指引覆盖并行同名与 resume 重派，零引擎 spawn", async () => {
    const h = makeDispatchPendingHarness();
    await registerMemberRecord("run-inflight", "research-a", "sa-live", emptyScanIo);
    (h.deps as { resumeMemberRecord: typeof h.deps.resumeMemberRecord }).resumeMemberRecord = vi.fn(() => ({
      kind: "inFlight" as const,
      record: h.record,
    }));

    await expect(
      h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-inflight"),
    ).rejects.toThrow(/still running.*parallel same-name dispatch.*resume redispatch/s);

    // fail-fast 先于执行核：pending 未登记、零引擎 spawn。
    expect(h.emitPendingRegister).not.toHaveBeenCalled();
    const engine = h.deps.resolveChatEnginePort();
    expect((engine.run as unknown as Mock).mock.calls).toHaveLength(0);
  });
});

describe("子代理 id 透传（conformance MF-6）", () => {
  it("成功出口：结果携带 record.id（outcomeToWorkflowResult subagentId 字段）", async () => {
    const h = makeDispatchPendingHarness();
    const result = await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-mf6-ok");
    expect(result.subagentId).toBe(h.record.id);
    expect(h.deps.settleOneShotTurn).toHaveBeenCalledWith(h.record, expect.anything(), false);
  });

  it("池获取失败早退：失败结果同样携带 record.id，引擎零 spawn", async () => {
    const h = makeDispatchPendingHarness();
    const failure = failedResult("pool queue aborted");
    (h.deps as { acquirePoolOrFinalize: typeof h.deps.acquirePoolOrFinalize }).acquirePoolOrFinalize = vi.fn(
      async () => failure,
    );
    const result = await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-mf6-pool-fail");
    expect(result.subagentId).toBe(h.record.id);
    const engine = h.deps.resolveChatEnginePort();
    expect((engine.run as unknown as Mock).mock.calls).toHaveLength(0);
  });

  it("引擎死亡出口：swallow 合成 failed 结果携带 record.id（finalizeFailed 接线）", async () => {
    const h = makeDispatchPendingHarness();
    const engine = h.deps.resolveChatEnginePort();
    (engine.run as unknown as Mock).mockRejectedValue(new Error("engine crashed (mf6)"));
    vi.mocked(h.deps.finalizeFailed).mockResolvedValue(failedResult("synthesized failure"));
    const result = await h.dispatch.executeWorkflowAgent(pendingRegisterOpts(), "run-mf6-crash");
    expect(result.subagentId).toBe(h.record.id);
    expect(h.deps.finalizeFailed).toHaveBeenCalledWith(h.record, expect.any(Error));
  });
});

describe("foldMemberBindings 新域事件形状（step.started / step.settled 关联重建）", () => {
  const model = { provider: "p", modelId: "m" };

  it("step.settled 的 subagentId 经对应 step.started 的 stepIndex 关联回 name", () => {
    const events: WorkflowRunLogEvent[] = [
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model },
      { seq: 2, ts: 2, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", subagentId: "sa-research" },
      { seq: 3, ts: 3, type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "verify", inputHash: "h1", model },
      { seq: 4, ts: 4, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", subagentId: "sa-verify" },
    ];
    expect([...foldMemberBindings(events)]).toEqual([
      ["research", "sa-research"],
      ["verify", "sa-verify"],
    ]);
  });

  it("同名多次落定保持首绑不换绑（与旧 agent-started 首派建绑语义一致）", () => {
    const events: WorkflowRunLogEvent[] = [
      { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "research", inputHash: "h0", model },
      { seq: 2, ts: 2, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", subagentId: "sa-first" },
      { seq: 3, ts: 3, type: "step.started", stepIndex: 1, kind: "agent", attempt: 1, name: "research", inputHash: "h1", model },
      { seq: 4, ts: 4, type: "step.settled", stepIndex: 1, attempt: 1, outcome: "done", subagentId: "sa-second" },
    ];
    expect(foldMemberBindings(events).get("research")).toBe("sa-first");
  });
});
