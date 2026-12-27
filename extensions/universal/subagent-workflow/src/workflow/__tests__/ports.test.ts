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

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const loggerSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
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

vi.mock("@zhushanwen/pi-notify/delivery-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/pi-notify/delivery-port")>();
  return {
    ...actual,
    getDeliveryPort: () => deliveryState.port,
  };
});

import {
  WorkflowOpError,
  createEffectRegistry,
  workflowRunLogPath,
  workflowRunSpillDir,
  type AgentDispatchInput,
  type SettlementDeliveryInput,
} from "@zhushanwen/subagent-core/workflow";
import { PENDING_REGISTER_ENTRY_TYPE, PENDING_RESUMED_KEY, PENDING_UNREGISTER_ENTRY_TYPE, WORKFLOW_RESULT_CUSTOM_TYPE } from "@zhushanwen/extension-protocol";
import { WORKFLOW_RESULT_CONTRACT } from "@zhushanwen/extension-protocol/contracts";
import { assertContractPayload } from "@zhushanwen/extension-protocol/contracts-index";
import { Value } from "typebox/value";

import { processSlot, _resetWorkflowNextAssemblyForTest } from "../assembly-slot.ts";
import { createWorkflowNextPorts } from "../ports.ts";

const SID = "06b0d1a2-3c4d-4e5f-8a9b-1c2d3e4f5a6b";
const RUN_ID = "wf-1a2b3c4d-5e6f-4a2b-8c9d-0e1f2a3b4c5d";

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

  it("unregisterPending → interrupted 保留成员复用热池但释放窗口引擎；completed/failed/cancelled 清池并释放窗口引擎（service 缺席不抛）", () => {
    const { pi } = makePi();
    processSlot().pi = pi;
    const clearWorkflowMemberReusePool = vi.fn();
    const releaseWorkflowRunEngines = vi.fn();
    coreState.service = { clearWorkflowMemberReusePool, releaseWorkflowRunEngines };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    ports.unregisterPending(RUN_ID, "interrupted");
    expect(clearWorkflowMemberReusePool).not.toHaveBeenCalled();
    expect(releaseWorkflowRunEngines).toHaveBeenCalledTimes(1);
    expect(releaseWorkflowRunEngines).toHaveBeenLastCalledWith(RUN_ID, expect.stringContaining("interrupted"));

    for (const reason of ["completed", "cancelled"]) {
      ports.unregisterPending(RUN_ID, reason);
      expect(releaseWorkflowRunEngines).toHaveBeenLastCalledWith(RUN_ID, expect.stringContaining(reason));
    }
    expect(clearWorkflowMemberReusePool).toHaveBeenCalledTimes(2);
    expect(clearWorkflowMemberReusePool).toHaveBeenCalledWith(RUN_ID);
    expect(releaseWorkflowRunEngines).toHaveBeenCalledTimes(3);

    coreState.service = null;
    expect(() => ports.unregisterPending(RUN_ID, "completed")).not.toThrow();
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
  function sentEnvelope(deliver: { mock: { calls: unknown[][] } }, callIndex = 0) {
    return deliver.mock.calls[callIndex]?.[0] as {
      payload: { content: string; details: Record<string, unknown> };
    };
  }

  function expectedPaths() {
    const env = process.env.TAIJI_AGENT_DATA_DIR;
    const dataDir = env !== undefined && env !== "" ? env : undefined;
    return {
      artifactsDir: workflowRunSpillDir(SID, dataDir),
      runLogPath: workflowRunLogPath(SID, RUN_ID, dataDir),
    };
  }

  it("accepted → true；envelope 承载 customType + id=notifyId + collectKey=[runId] + 词表适配 + schema 通过", () => {
    const deliver = vi.fn(() => ({ kind: "accepted" as const, id: `wf-done:${RUN_ID}` }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    expect(ports.deliverSettlement(makeDeliveryInput({ outcome: "completed" }))).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    const [envelope, options] = deliver.mock.calls[0] as unknown[];
    const { artifactsDir, runLogPath } = expectedPaths();
    expect(options).toEqual({ collectKey: [RUN_ID] });
    expect(envelope).toMatchObject({
      id: `wf-done:${RUN_ID}`,
      payload: {
        kind: "custom",
        customType: WORKFLOW_RESULT_CUSTOM_TYPE,
        display: true,
        details: {
          runId: RUN_ID,
          name: "review-fix-loop",
          status: "done",
          reason: "completed",
          outcome: "done",
          notifyId: `wf-done:${RUN_ID}`,
          artifactsDir,
          runLogPath,
        },
      },
    });
    const payload = (envelope as { payload: { content: string; details: unknown } }).payload;
    expect(payload.content.startsWith("Workflow 'review-fix-loop' finished: done")).toBe(true);
    expect(payload.content).toContain(`Run log: ${runLogPath}`);
    expect(Value.Check(WORKFLOW_RESULT_CONTRACT.producerSchema, payload.details)).toBe(true);
  });

  it("cancelled → 契约词表 cancelled/aborted（details.outcome 与 details.reason 分字段映射）", () => {
    const deliver = vi.fn(() => ({ kind: "accepted" as const, id: `wf-done:${RUN_ID}` }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    ports.deliverSettlement(makeDeliveryInput({ outcome: "cancelled", error: "user discarded" }));
    const envelope = sentEnvelope(deliver);
    expect(envelope.payload.content.split("\n")[0]).toBe("Workflow 'review-fix-loop' finished: cancelled");
    expect(envelope.payload.content).toContain("Error: user discarded");
    expect(envelope.payload.details.outcome).toBe("cancelled");
    expect(envelope.payload.details.reason).toBe("aborted");
    expect(Value.Check(WORKFLOW_RESULT_CONTRACT.producerSchema, envelope.payload.details)).toBe(true);
  });

  it("failed + 长多行错误 → content 附完整错误原文（errorCode 不塞长文本），details 过 producer schema", () => {
    const deliver = vi.fn(() => ({ kind: "accepted" as const, id: `wf-done:${RUN_ID}` }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    const longError = `step crashed: ${"x".repeat(500)}\nstack line 1\nstack line 2`;

    expect(ports.deliverSettlement(makeDeliveryInput({ outcome: "failed", error: longError }))).toBe(true);
    const envelope = sentEnvelope(deliver);
    expect(envelope.payload.content.split("\n")[0]).toBe("Workflow 'review-fix-loop' finished: failed");
    expect(envelope.payload.content).toContain(`Error: ${longError}`);
    expect(envelope.payload.details).not.toHaveProperty("errorCode");
    expect(Value.Check(WORKFLOW_RESULT_CONTRACT.producerSchema, envelope.payload.details)).toBe(true);
  });

  it("completed + 内联 result（string / 对象）→ content 附结果与 runLog 绝对路径、details 不含 resultSummary 冗余且 schema 通过", () => {
    const deliver = vi.fn(() => ({ kind: "accepted" as const, id: `wf-done:${RUN_ID}` }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    const { runLogPath } = expectedPaths();

    ports.deliverSettlement(makeDeliveryInput({ outcome: "completed", result: "all green" }));
    const strEnv = sentEnvelope(deliver);
    expect(strEnv.payload.content).toContain("Result: all green");
    expect(strEnv.payload.content).toContain(`Run log: ${runLogPath}`);
    expect(strEnv.payload.details).not.toHaveProperty("resultSummary");
    expect(strEnv.payload.details.runLogPath).toBe(runLogPath);
    expect(Value.Check(WORKFLOW_RESULT_CONTRACT.producerSchema, strEnv.payload.details)).toBe(true);
    expect(() => assertContractPayload({ customType: WORKFLOW_RESULT_CUSTOM_TYPE, details: strEnv.payload.details })).not.toThrow();

    const obj = { verdict: "pass", count: 3 };
    ports.deliverSettlement(makeDeliveryInput({ outcome: "completed", result: obj }));
    const second = sentEnvelope(deliver, 1);
    expect(second.payload.content).toContain(`Result: ${JSON.stringify(obj)}`);
    expect(second.payload.details).not.toHaveProperty("resultSummary");
    expect(Value.Check(WORKFLOW_RESULT_CONTRACT.producerSchema, second.payload.details)).toBe(true);
    expect(() => assertContractPayload({ customType: WORKFLOW_RESULT_CUSTOM_TYPE, details: second.payload.details })).not.toThrow();
  });

  it("resultSpill（无内联 result）→ content 附 join(artifactsDir, ref) 绝对路径 + Artifacts dir + Run log 绝对路径，details 不含 resultSummary 且 schema 通过", () => {
    const deliver = vi.fn(() => ({ kind: "accepted" as const, id: `wf-done:${RUN_ID}` }));
    deliveryState.port = { deliver };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    const spill = { ref: `${RUN_ID}-1.json`, sha256: "a".repeat(64) };

    ports.deliverSettlement(makeDeliveryInput({ outcome: "completed", resultSpill: spill }));
    const envelope = sentEnvelope(deliver);
    const { artifactsDir, runLogPath } = expectedPaths();
    const expectedFile = join(artifactsDir, spill.ref);
    expect(envelope.payload.content).toContain(`Result file: ${expectedFile}`);
    expect(envelope.payload.content).toContain(`Artifacts dir: ${artifactsDir}`);
    expect(envelope.payload.content).toContain(`Run log: ${runLogPath}`);
    expect(envelope.payload.details.artifactsDir).toBe(artifactsDir);
    expect(envelope.payload.details.runLogPath).toBe(runLogPath);
    expect(envelope.payload.details).not.toHaveProperty("resultSummary");
    expect(Value.Check(WORKFLOW_RESULT_CONTRACT.producerSchema, envelope.payload.details)).toBe(true);
    expect(() => assertContractPayload({ customType: WORKFLOW_RESULT_CUSTOM_TYPE, details: envelope.payload.details })).not.toThrow();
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

describe("areFrontierStepsReleased（按 frontier agent 名查 findRunningWorkflowMembers）", () => {
  it("service 缺席：有 agent frontier → false；纯 effect frontier → true 且不查服务", async () => {
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(false);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 1, kind: "effect", name: "git.exec", attempt: 1 }] }),
    ).resolves.toBe(true);
  });

  it("只把 agent frontier 的 name 列表传给 findRunningWorkflowMembers：空返回 true，非空 false", async () => {
    const findRunningWorkflowMembers = vi.fn(async (_runId: string, _names: readonly string[]) => [] as string[]);
    coreState.service = { findRunningWorkflowMembers };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    await expect(
      ports.areFrontierStepsReleased({
        runId: RUN_ID,
        steps: [
          { stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 },
          { stepIndex: 1, kind: "effect", name: "git.exec", attempt: 1 },
          { stepIndex: 2, kind: "agent", name: "coder", attempt: 1 },
        ],
      }),
    ).resolves.toBe(true);
    expect(findRunningWorkflowMembers).toHaveBeenCalledWith(RUN_ID, ["reviewer", "coder"]);

    findRunningWorkflowMembers.mockResolvedValueOnce(["sa-running-1"]);
    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(false);
  });

  it("effect frontier 即使 service 在场也不触发查询（纯 effect → true）", async () => {
    const findRunningWorkflowMembers = vi.fn(async () => ["sa-should-not-block"]);
    coreState.service = { findRunningWorkflowMembers };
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
    expect(findRunningWorkflowMembers).not.toHaveBeenCalled();
  });

  it("跨 step revive 同名在跑成员（record.stepIndex 与 frontier stepIndex 不同）→ 仍判未释放 false", async () => {
    // 模拟跨 step revive：成员首派在 step 0，复用续写到 frontier step 4，record.stepIndex 仍是 0。
    const memberRecords = [{ id: "sa-1", name: "reviewer", stepIndex: 0, status: "running" }];
    const findRunningWorkflowMembers = vi.fn(async (_runId: string, names: readonly string[]) =>
      memberRecords.filter((m) => m.status === "running" && names.includes(m.name)).map((m) => m.id),
    );
    coreState.service = { findRunningWorkflowMembers };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 4, kind: "agent", name: "reviewer", attempt: 2 }] }),
    ).resolves.toBe(false);
    expect(findRunningWorkflowMembers).toHaveBeenCalledWith(RUN_ID, ["reviewer"]);
  });

  it("agent step 缺有效 name → fail-closed false 且不查询；查询异常 → false（warn 留痕）", async () => {
    const findRunningWorkflowMembers = vi.fn(async () => {
      throw new Error("query exploded");
    });
    coreState.service = { findRunningWorkflowMembers };
    const ports = createWorkflowNextPorts({ effectRegistry: createEffectRegistry() });

    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "", attempt: 1 }] }),
    ).resolves.toBe(false);
    expect(findRunningWorkflowMembers).not.toHaveBeenCalled();

    await expect(
      ports.areFrontierStepsReleased({ runId: RUN_ID, steps: [{ stepIndex: 0, kind: "agent", name: "reviewer", attempt: 1 }] }),
    ).resolves.toBe(false);
    expect(loggerSpies.warn).toHaveBeenCalled();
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
