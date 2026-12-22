// 九端口兑现单测（宿主服务 / pi 句柄 / delivery-port 全 fake；零真 fs、零定时器）。
//
// 断言面（ports.ts）：
// - resolveModel：显式 selection → 宿主解析服务收 ("", {model: "provider/modelId"},
//   thinkingLevel?) 且 userOverride 位恒 undefined（禁读 modelOverrides 内存表的证据锚）；
//   缺省 → ctxModel 兜底；服务缺席 / 解析失败 → WorkflowOpError("model_unavailable")；
// - dispatchAgent：AgentCallOpts 映射（模型串 = 引擎固化值、description=name、agent/schema
//   透传）、结果信封（ok/value/rawText/error.code=failureKind??"step_failed"）、usage 原始
//   计数（不迁 cost/totalTokens）、subagentId 透传、service 缺席 → service_unavailable 信封；
// - pending register/unregister：pi.events.emit 既有通道，reason 直传四词表；
// - deliverSettlement：WORKFLOW_RESULT_CUSTOM_TYPE + id=notifyId + collectKey=[runId] +
//   rejected 单次重提 → false；outcome 词表适配（completed→done/completed、
//   cancelled→cancelled/aborted）；端口缺席 → false；
// - areFrontierStepsReleased：service 缺席 / 查询异常 → false（fail-closed，与旧域
//   先例相反）；空集 → true；仍在收敛 → false；
// - workspace / hasEffect / runEffect 装配位。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const loggerSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@zhushanwen/pi-extension-logger", () => ({
  getLogger: () => loggerSpies,
}));

const coreState = vi.hoisted(() => ({
  service: null as Record<string, unknown> | null,
  modelService: null as { resolveModel: ReturnType<typeof vi.fn> } | null,
}));

vi.mock("@zhushanwen/subagent-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/subagent-core")>();
  return {
    ...actual,
    getSubagentService: () => coreState.service,
    getModelConfigService: () => coreState.modelService,
  };
});

const deliveryState = vi.hoisted(() => ({
  port: undefined as undefined | { deliver: ReturnType<typeof vi.fn> },
}));

vi.mock("@zhushanwen/pi-delivery-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/pi-delivery-port")>();
  return {
    ...actual,
    getDeliveryPort: () => deliveryState.port,
  };
});

import {
  WorkflowOpError,
  createEffectRegistry,
  type AgentDispatchInput,
  type SettlementDeliveryInput,
} from "@zhushanwen/subagent-core/workflow";
import { PENDING_REGISTER_ENTRY_TYPE, PENDING_RESUMED_KEY, PENDING_UNREGISTER_ENTRY_TYPE, WORKFLOW_RESULT_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";

import { processSlot, _resetWorkflowNextAssemblyForTest } from "../assembly-slot.ts";
import { createWorkflowNextPorts } from "../ports.ts";

const SID = "06b0d1a2-3c4d-4e5f-8a9b-1c2d3e4f5a6b";
const RUN_ID = "wf-1a2b3c4d-5e6f-4a2b-8c9d-0e1f2a3b4c5d";

type Ports = ReturnType<typeof createWorkflowNextPorts>;

function makeModelService(impl: (...args: unknown[]) => unknown) {
  return { resolveModel: vi.fn(impl) };
}

function makeDispatchInput(overrides: Partial<AgentDispatchInput> = {}): AgentDispatchInput {
  return {
    runId: RUN_ID,
    stepIndex: 0,
    attempt: 1,
    opts: { prompt: "do the thing", name: "reviewer" },
    model: { provider: "mockllm", modelId: "mock-fast", thinkingLevel: "high" },
    signal: new AbortController().signal,
    ...overrides,
  };
}

function makeDeliveryInput(overrides: Partial<SettlementDeliveryInput> = {}): SettlementDeliveryInput {
  return {
    runId: RUN_ID,
    mainSessionId: SID,
    workflowName: "review-fix-loop",
    outcome: "completed",
    notifyId: `wf-done:${RUN_ID}`,
    ...overrides,
  };
}

function makePi(): { pi: ExtensionAPI; emit: ReturnType<typeof vi.fn> } {
  const emit = vi.fn();
  const pi = {
    events: { emit, on: () => {} },
  } as unknown as ExtensionAPI;
  return { pi, emit };
}

beforeEach(() => {
  _resetWorkflowNextAssemblyForTest();
  coreState.service = null;
  coreState.modelService = null;
  deliveryState.port = undefined;
});

afterEach(() => {
  _resetWorkflowNextAssemblyForTest();
  vi.restoreAllMocks();
});

describe("resolveModel", () => {
  it("显式 selection → 宿主解析服务收 provider/modelId 字面 + userOverride 位恒 undefined（禁读覆盖表）", () => {
    const modelService = makeModelService(() => ({
      model: { id: "mock-fast", provider: "mockllm", reasoning: true },
      thinkingLevel: "high",
    }));
    coreState.modelService = modelService;
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    const selection = ports.resolveModel({ selection: { provider: "mockllm", modelId: "mock-fast", thinkingLevel: "low" } });

    expect(selection).toEqual({ provider: "mockllm", modelId: "mock-fast", thinkingLevel: "high" });
    expect(modelService.resolveModel).toHaveBeenCalledTimes(1);
    const call = modelService.resolveModel.mock.calls[0] as unknown[];
    expect(call[0]).toBe("");
    expect(call[1]).toEqual({ model: "mockllm/mock-fast", thinkingLevel: "low" });
    expect(call[2]).toBeUndefined();
    // 第 0 层 userOverride 恒缺席：run 级覆盖只走引擎事件链（D7），宿主内存表整链不触达。
    expect(call[3]).toBeUndefined();
  });

  it("selection 缺省 → ctxModel 兜底路径（override 位 undefined）", () => {
    const modelService = makeModelService(() => ({
      model: { id: "ctx-model", provider: "ctxprov", reasoning: false },
      thinkingLevel: "off",
    }));
    coreState.modelService = modelService;
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    const selection = ports.resolveModel({ selection: undefined });

    expect(selection).toEqual({ provider: "ctxprov", modelId: "ctx-model", thinkingLevel: "off" });
    const call = modelService.resolveModel.mock.calls[0] as unknown[];
    expect(call[1]).toBeUndefined();
  });

  it("ctxModel 兜底失败 → WorkflowOpError(model_unavailable) 可操作文案", () => {
    coreState.modelService = makeModelService(() => {
      throw new Error("No available model. Main agent has no active model, and no override was resolved.");
    });
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    try {
      ports.resolveModel({ selection: undefined });
      expect.unreachable("resolveModel should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WorkflowOpError);
      const op = err as WorkflowOpError;
      expect(op.code).toBe("model_unavailable");
      expect(op.message).toContain("No host default model available");
      expect(op.message).toContain("Recovery:");
    }
  });

  it("ModelConfigService 缺席 → WorkflowOpError(model_unavailable)", () => {
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    expect(() => ports.resolveModel({ selection: undefined })).toThrow(WorkflowOpError);
    try {
      ports.resolveModel({ selection: { provider: "p", modelId: "m" } });
      expect.unreachable("resolveModel should throw");
    } catch (err) {
      expect((err as WorkflowOpError).code).toBe("model_unavailable");
      expect((err as WorkflowOpError).message).toContain("before session_start");
    }
  });
});

describe("dispatchAgent", () => {
  it("AgentCallOpts 映射：模型串 = 引擎固化值、description/name、agent/schema 透传、stepIndex 透传", async () => {
    const executeWorkflowAgent = vi.fn(async () => ({
      content: "raw text",
      parsedOutput: { verdict: "ok" },
      subagentId: "sa-1",
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: 0.5 },
    }));
    coreState.service = { executeWorkflowAgent };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    const input = makeDispatchInput({
      opts: { prompt: "do the thing", name: "reviewer", agent: "mid-glm", schema: { type: "object" } },
    });
    const result = await ports.dispatchAgent(input);

    expect(executeWorkflowAgent).toHaveBeenCalledTimes(1);
    const call = executeWorkflowAgent.mock.calls[0] as unknown[];
    expect(call[0]).toEqual({
      prompt: "do the thing",
      description: "reviewer",
      agent: "mid-glm",
      model: "mockllm/mock-fast",
      thinkingLevel: "high",
      schema: { type: "object" },
    });
    expect(call[1]).toBe(RUN_ID);
    expect(call[2]).toBe(input.signal);
    expect(call[3]).toBeUndefined();
    expect(call[4]).toBeUndefined();
    expect(call[5]).toBe(0);

    expect(result.subagentId).toBe("sa-1");
    expect(result.envelope).toEqual({ ok: true, value: { verdict: "ok" }, rawText: "raw text" });
    // usage 只迁原始计数（cost / totalTokens 均不落——D11 派生不存盘）。
    expect(result.usage).toEqual({ input: 10, output: 5, cacheRead: 2, cacheWrite: 1 });
  });

  it("失败结果 → 失败信封（error.code = failureKind ?? step_failed，失败信息只此一处）", async () => {
    coreState.service = {
      executeWorkflowAgent: vi.fn(async () => ({
        content: "partial",
        error: "engine died",
        failureKind: "schema_deterministic",
      })),
    };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    const result = await ports.dispatchAgent(makeDispatchInput());
    expect(result.envelope).toEqual({
      ok: false,
      error: { code: "schema_deterministic", message: "engine died" },
    });
    expect(result.subagentId).toBeUndefined();
    expect(result.usage).toBeUndefined();
  });

  it("service 缺席 → service_unavailable 失败信封（不抛）", async () => {
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    const result = await ports.dispatchAgent(makeDispatchInput());
    expect(result.envelope).toEqual({
      ok: false,
      error: {
        code: "service_unavailable",
        message: expect.stringContaining("subagent service not initialized"),
      },
    });
  });

  it("schema 非对象 → 同步抛错（fail-visible，引擎落 dispatch 失败信封）", async () => {
    coreState.service = { executeWorkflowAgent: vi.fn() };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    await expect(
      ports.dispatchAgent(
        makeDispatchInput({ opts: { prompt: "p", name: "n", schema: 42 as unknown as Record<string, unknown> } }),
      ),
    ).rejects.toThrow(/schema must be a JSON object/);
  });
});

describe("pending register / unregister", () => {
  it("registerPending → pi.events.emit 既有通道（type=workflow + resumed 标记键）", () => {
    const { pi, emit } = makePi();
    processSlot().pi = pi;
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    ports.registerPending({ id: RUN_ID, name: "review-fix-loop", resumed: true });
    expect(emit).toHaveBeenCalledWith(PENDING_REGISTER_ENTRY_TYPE, {
      id: RUN_ID,
      type: "workflow",
      name: "review-fix-loop",
      [PENDING_RESUMED_KEY]: true,
    });
  });

  it("unregisterPending → reason 直传（四词表成员原样，不本地改写）", () => {
    const { pi, emit } = makePi();
    processSlot().pi = pi;
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    for (const reason of ["interrupted", "completed", "failed", "cancelled"]) {
      ports.unregisterPending(RUN_ID, reason);
    }
    const reasons = emit.mock.calls.map((call) => (call[1] as { reason: string }).reason);
    expect(reasons).toEqual(["interrupted", "completed", "failed", "cancelled"]);
    expect(emit.mock.calls.every((call) => call[0] === PENDING_UNREGISTER_ENTRY_TYPE)).toBe(true);
  });

  it("unregisterPending → 同步释放该 run 的成员复用内存缓存（service 缺席不抛）", () => {
    const { pi } = makePi();
    processSlot().pi = pi;
    const clearWorkflowMemberReusePool = vi.fn();
    coreState.service = { clearWorkflowMemberReusePool };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    ports.unregisterPending(RUN_ID, "completed");
    expect(clearWorkflowMemberReusePool).toHaveBeenCalledTimes(1);
    expect(clearWorkflowMemberReusePool).toHaveBeenCalledWith(RUN_ID);

    coreState.service = null;
    expect(() => ports.unregisterPending(RUN_ID, "interrupted")).not.toThrow();
  });

  it("pi 句柄未绑定 → best-effort 留痕不抛（reload 窗口的端口边沿安全）", () => {
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    expect(() => ports.registerPending({ id: RUN_ID, name: "n" })).not.toThrow();
    expect(() => ports.unregisterPending(RUN_ID, "interrupted")).not.toThrow();
    expect(loggerSpies.warn).toHaveBeenCalled();
  });
});

describe("deliverSettlement", () => {
  it("accepted → true；envelope 承载 customType + id=notifyId + collectKey=[runId] + 词表适配", () => {
    const deliver = vi.fn(() => ({ kind: "accepted" as const, id: `wf-done:${RUN_ID}` }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    expect(ports.deliverSettlement(makeDeliveryInput({ outcome: "completed" }))).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    const [envelope, options] = deliver.mock.calls[0] as unknown[];
    expect(options).toEqual({ collectKey: [RUN_ID] });
    expect(envelope).toMatchObject({
      id: `wf-done:${RUN_ID}`,
      payload: {
        kind: "custom",
        customType: WORKFLOW_RESULT_CUSTOM_TYPE,
        content: "Workflow 'review-fix-loop' finished: done",
        display: true,
        details: {
          runId: RUN_ID,
          name: "review-fix-loop",
          status: "done",
          reason: "completed",
          outcome: "done",
          notifyId: `wf-done:${RUN_ID}`,
        },
      },
    });
  });

  it("cancelled → 契约词表 cancelled/aborted（details.outcome 与 details.reason 分字段映射）", () => {
    const deliver = vi.fn(() => ({ kind: "accepted" as const, id: `wf-done:${RUN_ID}` }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    ports.deliverSettlement(makeDeliveryInput({ outcome: "cancelled", error: "user discarded" }));
    const envelope = deliver.mock.calls[0]?.[0] as {
      payload: { content: string; details: Record<string, unknown> };
    };
    expect(envelope.payload.content).toBe("Workflow 'review-fix-loop' finished: cancelled");
    expect(envelope.payload.details.outcome).toBe("cancelled");
    expect(envelope.payload.details.reason).toBe("aborted");
    expect(envelope.payload.details.errorCode).toBe("user discarded");
  });

  it("rejected → 单次重提原 envelope；再 rejected → false（交对账边沿补投）", () => {
    const deliver = vi.fn((): { kind: "rejected"; reason: string } => ({ kind: "rejected", reason: "persist-failed" }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    expect(ports.deliverSettlement(makeDeliveryInput())).toBe(false);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("rejected → 重提 accepted → true（重提合法：rejected 未登记受理）", () => {
    const deliver = vi
      .fn()
      .mockReturnValueOnce({ kind: "rejected", reason: "persist-failed" })
      .mockReturnValueOnce({ kind: "accepted", id: `wf-done:${RUN_ID}` });
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    expect(ports.deliverSettlement(makeDeliveryInput())).toBe(true);
  });

  it("端口缺席 → false（对账边沿按同幂等键补投）", () => {
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    expect(ports.deliverSettlement(makeDeliveryInput())).toBe(false);
  });
});

describe("areFrontierStepsReleased（按 (runId, stepIndex) 最近一次 attempt 子代理记录判定）", () => {
  function makeRecord(over: Record<string, unknown>): Record<string, unknown> {
    return {
      id: "sa-1",
      parentRunId: RUN_ID,
      stepIndex: 0,
      origin: "workflow",
      status: "running",
      startedAt: 100,
      ...over,
    };
  }

  function setRecords(records: Array<Record<string, unknown>>): ReturnType<typeof vi.fn> {
    const collect = vi.fn(() => records);
    coreState.service = { queries: { collectRecordsByParentRunId: collect } };
    return collect;
  }

  it("service 缺席：有 agent frontier → false；纯 effect frontier → true 且不查子代理表", async () => {
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(false);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 1, kind: "effect", name: "git.exec", attempt: 1 }] }),
    ).resolves.toBe(true);
  });

  it("effect frontier 即使 service 在场也不查子代理表（混放 effect 名不触发查询）", async () => {
    const collect = setRecords([]);
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    await expect(
      ports.areFrontierStepsReleased({
        runId: RUN_ID,
        steps: [
          { stepIndex: 0, kind: "effect", name: "git.exec", attempt: 1 },
          { stepIndex: 1, kind: "effect", name: "fs.rename", attempt: 1 },
        ],
      }),
    ).resolves.toBe(true);
    expect(collect).not.toHaveBeenCalled();
  });

  it("(runId, stepIndex) 最近一次 attempt 记录仍在途（running 且无 stopReason）→ false；无记录 → true", async () => {
    setRecords([makeRecord({ status: "running", startedAt: 100 })]);
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "other-name", attempt: 1 }] }),
    ).resolves.toBe(false);

    setRecords([makeRecord({ stepIndex: 7 })]);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(true);

    setRecords([makeRecord({ parentRunId: "wf-other-run" })]);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(true);
  });

  it("取最近一次 attempt（startedAt 最大）：旧 attempt running + 最新 attempt idle → true；带 stopReason 的 running → true；已落定 → true", async () => {
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    setRecords([
      makeRecord({ id: "sa-old", startedAt: 100, status: "running" }),
      makeRecord({ id: "sa-new", startedAt: 200, status: "idle" }),
    ]);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 2 }] }),
    ).resolves.toBe(true);

    setRecords([makeRecord({ status: "running", stopReason: "completed" })]);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(true);

    setRecords([makeRecord({ status: "idle" })]);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(true);
  });

  it("查询异常 → false（warn 留痕，resume 零写入拒绝）", async () => {
    coreState.service = {
      queries: {
        collectRecordsByParentRunId: vi.fn(() => {
          throw new Error("query exploded");
        }),
      },
    };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(false);
  });
});

describe("workspace / effect 端口装配位", () => {
  it("workspace() = process.cwd()；hasEffect 透传注册表", () => {
    const registry = createEffectRegistry();
    registry.register("fs.writeFile", () => ({ written: true }));
    const ports = createWorkflowNextPorts({ effectRegistry: registry });
    expect(ports.workspace()).toBe(process.cwd());
    expect(ports.hasEffect("fs.writeFile")).toBe(true);
    expect(ports.hasEffect("nope.effect")).toBe(false);
  });

  it("runEffect 透传注册表信封与幂等键", async () => {
    const registry = createEffectRegistry();
    registry.register("env.get", (input: unknown) => ({ value: (input as { name: string }).name }));
    const ports = createWorkflowNextPorts({ effectRegistry: registry });
    const envelope = await ports.runEffect({
      name: "env.get",
      input: { name: "x" },
      idempotencyKey: `${RUN_ID}:3`,
      runId: RUN_ID,
      stepIndex: 3,
      attempt: 1,
      workspace: process.cwd(),
      signal: new AbortController().signal,
    });
    expect(envelope).toEqual({ ok: true, value: { value: "x" }, rawText: JSON.stringify({ value: "x" }) });
  });
});
