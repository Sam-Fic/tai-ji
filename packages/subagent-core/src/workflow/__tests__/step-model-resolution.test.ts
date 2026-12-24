// 步骤模型解析 / agent 参数边界 / 续跑判定（inspectResumability）纯单测。
// 零真实 fs（run 经纯函数 applyEvent/replayRun 构造，frontier 步无 spill 读取）、零定时器。
//
// 覆盖（原多个同主题测试文件合并）：
// - selectStepModelCandidate / resolveStepModelWithPorts（执行与预检共用模型公式）；
// - evaluateResumabilityFacts modelAvailable（预检与执行同公式）；
// - resolveStepModel / effectiveModelForFrontier 四层优先级与整条取用语义；
// - parseAgentOpts（agent() 参数边界）；
// - inspectResumability 四步判定顺序与失败码/原因。

import { describe, expect, it, vi } from "vitest";

import { replayRun } from "../domain/apply.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import {
  effectiveModelForFrontier,
  resolveStepModel,
  type StepModelInput,
} from "../domain/model-resolve.ts";
import { inspectResumability, type ResumabilityFacts } from "../domain/resumability.ts";
import type {
  ModelSelection,
  OwnerLiveness,
  ResumabilityResult,
  RunStatus,
  WorkflowRun,
} from "../domain/types.ts";
import { selectStepModelCandidate, resolveStepModelWithPorts } from "../engine/engine-support.ts";
import { evaluateResumabilityFacts } from "../engine/resume-facts.ts";
import { parseAgentOpts } from "../engine/run-driver-support.ts";
import { FakeWorkflowPorts, HOST_DEFAULT } from "./helpers/engine-harness.ts";

const RUN_ID = "wf-99999999-9999-4999-8999-999999999999";
const SESSION = "sess-model-resolution";

function makeInterruptedFrontierRun(input?: {
  initialModel?: ModelSelection;
  stepModel?: ModelSelection;
  modelOverride?: ModelSelection;
}): WorkflowRun {
  const stepModel = input?.stepModel ?? { provider: "decl", modelId: "step-model" };
  const events: WorkflowRunEvent[] = [
    {
      seq: 1,
      ts: 1000,
      type: "run.created",
      runId: RUN_ID,
      mainSessionId: SESSION,
      owner: { pid: 1234, pidStartTimeSec: 100 },
      spec: {
        scriptSource: "return 1;",
        args: {},
        workspace: "/ws",
        ...(input?.initialModel !== undefined ? { initialModel: input.initialModel } : {}),
      },
    },
    {
      seq: 2,
      ts: 1010,
      type: "step.started",
      stepIndex: 0,
      kind: "agent",
      attempt: 1,
      name: "step0",
      inputHash: "h0",
      model: stepModel,
    },
    {
      seq: 3,
      ts: 1020,
      type: "run.interrupted",
      reason: "user_stop",
    },
  ];
  const base = replayRun(events);
  if (input?.modelOverride !== undefined) return { ...base, modelOverride: input.modelOverride };
  return base;
}

describe("selectStepModelCandidate / resolveStepModelWithPorts（执行与预检共用的模型公式）", () => {
  it("候选优先级：modelOverride > declared > spec.initialModel > 宿主缺省", () => {
    const ports = new FakeWorkflowPorts("/ws");
    const run = makeInterruptedFrontierRun({
      initialModel: { provider: "init", modelId: "i" },
      modelOverride: { provider: "over", modelId: "o" },
    });
    expect(selectStepModelCandidate(run, { provider: "decl", modelId: "d" })).toEqual({ provider: "over", modelId: "o" });
    expect(resolveStepModelWithPorts(ports, run, { provider: "decl", modelId: "d" })).toEqual({ provider: "over", modelId: "o" });

    const noOverride = makeInterruptedFrontierRun({ initialModel: { provider: "init", modelId: "i" } });
    expect(selectStepModelCandidate(noOverride, { provider: "decl", modelId: "d" })).toEqual({ provider: "decl", modelId: "d" });
    expect(selectStepModelCandidate(noOverride, undefined)).toEqual({ provider: "init", modelId: "i" });

    const onlyHost = makeInterruptedFrontierRun();
    expect(selectStepModelCandidate(onlyHost, undefined)).toBeUndefined();
    expect(resolveStepModelWithPorts(ports, onlyHost, undefined)).toEqual(HOST_DEFAULT);
  });

  it("有显式候选时不解析宿主缺省（selection: undefined 零调用），候选统一经 ports.resolveModel 规范化", () => {
    const ports = new FakeWorkflowPorts("/ws");
    const calls: Array<{ selection?: ModelSelection }> = [];
    ports.resolveModelTransform = (input) => {
      calls.push(input);
      if (input.selection === undefined) throw new Error("host default unavailable");
      // 模拟宿主规范化：补默认档位 + 规整 modelId 别名
      return {
        provider: input.selection.provider,
        modelId: input.selection.modelId === "alias" ? "canonical-id" : input.selection.modelId,
        thinkingLevel: input.selection.thinkingLevel ?? "medium",
      };
    };
    const run = makeInterruptedFrontierRun({ initialModel: { provider: "init", modelId: "i" } });
    const resolved = resolveStepModelWithPorts(ports, run, { provider: "prov", modelId: "alias" });
    expect(resolved).toEqual({ provider: "prov", modelId: "canonical-id", thinkingLevel: "medium" });
    expect(calls).toEqual([{ selection: { provider: "prov", modelId: "alias" } }]);
    expect(calls.every((c) => c.selection !== undefined)).toBe(true);
  });

  it("候选不可用抛 WorkflowOpError 闭集码（不吞成普通步骤失败值）", () => {
    const ports = new FakeWorkflowPorts("/ws");
    const run = makeInterruptedFrontierRun();
    expect(() => resolveStepModelWithPorts(ports, run, { provider: "unavailable", modelId: "x" })).toThrow(
      expect.objectContaining({ code: "model_unavailable" }),
    );
  });
});

describe("evaluateResumabilityFacts modelAvailable（预检与执行同公式）", () => {
  it("run.modelOverride 可用但 step.model 不可用 → modelAvailable=true（override 优先且经 resolveModel）", async () => {
    const ports = new FakeWorkflowPorts("/ws");
    const run = makeInterruptedFrontierRun({
      stepModel: { provider: "unavailable", modelId: "old" },
      modelOverride: { provider: "prov", modelId: "override-good" },
    });
    const evalResult = await evaluateResumabilityFacts({ run, artifactsDir: "/unused-tmp", ports });
    expect(evalResult.modelAvailable).toBe(true);
    expect(evalResult.frontierReleased).toBe(true);
  });

  it("frontier 有候选模型时预检不触碰宿主缺省（宿主缺省不可用也不误判 modelAvailable=false）", async () => {
    const ports = new FakeWorkflowPorts("/ws");
    ports.hostDefaultUnavailable = true;
    const spy = vi.spyOn(ports, "resolveModel");
    const run = makeInterruptedFrontierRun({ stepModel: { provider: "prov", modelId: "still-good" } });
    const evalResult = await evaluateResumabilityFacts({ run, artifactsDir: "/unused-tmp", ports });
    expect(evalResult.modelAvailable).toBe(true);
    expect(spy).toHaveBeenCalledWith({ selection: { provider: "prov", modelId: "still-good" } });
    expect(spy.mock.calls.every(([arg]) => arg.selection !== undefined)).toBe(true);
  });

  it("modelOverride 不可用且 frontier 非空 → modelAvailable=false", async () => {
    const ports = new FakeWorkflowPorts("/ws");
    const run = makeInterruptedFrontierRun({ modelOverride: { provider: "unavailable", modelId: "m" } });
    const evalResult = await evaluateResumabilityFacts({ run, artifactsDir: "/unused-tmp", ports });
    expect(evalResult.modelAvailable).toBe(false);
  });
});

// ---- 以下为原 model-resolve.test.ts：步骤模型四层优先级 ----

const MODEL_HOST_DEFAULT: ModelSelection = { provider: "host", modelId: "host-default" };

describe("resolveStepModel", () => {
  it("四层优先级：按序取首条命中（整条取用）", () => {
    const layers: Array<{ override?: ModelSelection; declared?: ModelSelection; initialModel?: ModelSelection; expected: ModelSelection }> = [
      {
        override: { provider: "ov", modelId: "ov-1", thinkingLevel: "low" },
        declared: { provider: "dc", modelId: "dc-1", thinkingLevel: "high" },
        initialModel: { provider: "init", modelId: "init-1" },
        expected: { provider: "ov", modelId: "ov-1", thinkingLevel: "low" },
      },
      {
        declared: { provider: "dc", modelId: "dc-1", thinkingLevel: "high" },
        initialModel: { provider: "init", modelId: "init-1" },
        expected: { provider: "dc", modelId: "dc-1", thinkingLevel: "high" },
      },
      {
        initialModel: { provider: "init", modelId: "init-1" },
        expected: { provider: "init", modelId: "init-1" },
      },
      {
        expected: MODEL_HOST_DEFAULT,
      },
    ];
    for (const layer of layers) {
      const input: StepModelInput = {
        ...(layer.override !== undefined ? { override: layer.override } : {}),
        ...(layer.declared !== undefined ? { declared: layer.declared } : {}),
        ...(layer.initialModel !== undefined ? { initialModel: layer.initialModel } : {}),
        hostDefault: MODEL_HOST_DEFAULT,
      };
      expect(resolveStepModel(input)).toEqual(layer.expected);
    }
  });

  it("整条取用：override 无档位时不继承 declared 的档位", () => {
    const result = resolveStepModel({
      override: { provider: "ov", modelId: "ov-1" },
      declared: { provider: "dc", modelId: "dc-1", thinkingLevel: "high" },
      hostDefault: MODEL_HOST_DEFAULT,
    });
    expect(result).toEqual({ provider: "ov", modelId: "ov-1" });
    expect("thinkingLevel" in result).toBe(false);
  });

  it("整条取用：declared 无档位时不继承 initialModel 的档位", () => {
    const result = resolveStepModel({
      declared: { provider: "dc", modelId: "dc-1" },
      initialModel: { provider: "init", modelId: "init-1", thinkingLevel: "high" },
      hostDefault: MODEL_HOST_DEFAULT,
    });
    expect(result).toEqual({ provider: "dc", modelId: "dc-1" });
    expect("thinkingLevel" in result).toBe(false);
  });

  it("整条取用：override 带档位时完整覆盖 declared 的模型与档位", () => {
    const result = resolveStepModel({
      override: { provider: "ov", modelId: "ov-1", thinkingLevel: "medium" },
      declared: { provider: "dc", modelId: "dc-1", thinkingLevel: "high" },
      hostDefault: MODEL_HOST_DEFAULT,
    });
    expect(result).toEqual({ provider: "ov", modelId: "ov-1", thinkingLevel: "medium" });
  });

  it("hostDefault 兜底（三层全缺席）且档位按原样带出", () => {
    const host: ModelSelection = { provider: "host", modelId: "m", thinkingLevel: "minimal" };
    expect(resolveStepModel({ hostDefault: host })).toEqual({
      provider: "host",
      modelId: "m",
      thinkingLevel: "minimal",
    });
  });

  it("返回新对象：不与输入共享可变引用，入参不被修改", () => {
    const override: ModelSelection = { provider: "ov", modelId: "ov-1", thinkingLevel: "low" };
    const declared: ModelSelection = { provider: "dc", modelId: "dc-1" };
    const input: StepModelInput = { override, declared, hostDefault: MODEL_HOST_DEFAULT };
    const snapshot = structuredClone(input);

    const result = resolveStepModel(input);
    expect(result).not.toBe(override);
    expect(result).not.toBe(MODEL_HOST_DEFAULT);

    result.provider = "mutated";
    result.thinkingLevel = "max";
    expect(override).toEqual({ provider: "ov", modelId: "ov-1", thinkingLevel: "low" });
    expect(input).toEqual(snapshot);

    const hostResult = resolveStepModel({ hostDefault: MODEL_HOST_DEFAULT });
    expect(hostResult).not.toBe(MODEL_HOST_DEFAULT);
    expect(MODEL_HOST_DEFAULT).toEqual({ provider: "host", modelId: "host-default" });
  });
});

describe("effectiveModelForFrontier", () => {
  const baseRun = (over: Partial<Pick<WorkflowRun, "modelOverride" | "spec">> = {}) => ({
    ...(over.modelOverride !== undefined ? { modelOverride: over.modelOverride } : {}),
    spec: {
      scriptSource: "",
      args: {},
      workspace: "/ws",
      ...(over.spec?.initialModel !== undefined ? { initialModel: over.spec.initialModel } : {}),
    },
  });

  it("run.modelOverride 最高位（压过 step 声明与 initialModel）", () => {
    const run = baseRun({
      modelOverride: { provider: "ov", modelId: "ov-1" },
      spec: { scriptSource: "", args: {}, workspace: "/ws", initialModel: { provider: "init", modelId: "init-1" } },
    });
    expect(
      effectiveModelForFrontier(run, { provider: "dc", modelId: "dc-1" }, MODEL_HOST_DEFAULT),
    ).toEqual({ provider: "ov", modelId: "ov-1" });
  });

  it("无 override 时 step 声明 > spec.initialModel > hostDefault", () => {
    const runWithInitial = baseRun({
      spec: { scriptSource: "", args: {}, workspace: "/ws", initialModel: { provider: "init", modelId: "init-1" } },
    });
    expect(
      effectiveModelForFrontier(runWithInitial, { provider: "dc", modelId: "dc-1" }, MODEL_HOST_DEFAULT),
    ).toEqual({ provider: "dc", modelId: "dc-1" });
    expect(effectiveModelForFrontier(runWithInitial, undefined, MODEL_HOST_DEFAULT)).toEqual({
      provider: "init",
      modelId: "init-1",
    });

    const bareRun = baseRun();
    expect(effectiveModelForFrontier(bareRun, undefined, MODEL_HOST_DEFAULT)).toEqual(MODEL_HOST_DEFAULT);
  });
});

// ---- 以下为原 run-driver-support.test.ts：parseAgentOpts 参数边界 ----

describe("parseAgentOpts（agent() 参数边界）", () => {
  it("model 串 provider/modelId:high → 拆出 thinkingLevel=high，modelId 不含后缀", () => {
    const parsed = parseAgentOpts({ name: "n", prompt: "do", model: "prov/model-x:high" });
    expect(parsed).toEqual({
      ok: true,
      declared: { provider: "prov", modelId: "model-x", thinkingLevel: "high" },
      opts: {
        name: "n",
        prompt: "do",
        model: { provider: "prov", modelId: "model-x", thinkingLevel: "high" },
        thinkingLevel: "high",
      },
    });
  });

  it("显式 thinkingLevel 字段优先于 model 串 :level 后缀（与 ModelSelection 对象分支同序）", () => {
    const parsed = parseAgentOpts({
      name: "n",
      prompt: "do",
      model: "prov/model-x:high",
      thinkingLevel: "low",
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.declared).toEqual({ provider: "prov", modelId: "model-x", thinkingLevel: "low" });
      expect(parsed.opts.thinkingLevel).toBe("low");
    }
  });

  it("model 串无档位后缀 → 不带 thinkingLevel 键", () => {
    const parsed = parseAgentOpts({ name: "n", prompt: "do", model: "prov/model-x" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.declared).toEqual({ provider: "prov", modelId: "model-x" });
      expect(parsed.opts).not.toHaveProperty("thinkingLevel");
    }
  });

  it.each([
    "no-slash",
    "/missing-provider",
    "provider/",
    "",
    "prov /model-x",
    "prov/model x",
  ])("非法 model 串 %j → 拒收并带恢复指引", (model) => {
    const parsed = parseAgentOpts({ name: "n", prompt: "do", model });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.message).toContain("provider/modelId");
      expect(parsed.message).toContain("recovery");
    }
  });

  it("仅给 thinkingLevel 不给 model → 拒收", () => {
    const parsed = parseAgentOpts({ name: "n", prompt: "do", thinkingLevel: "high" });
    expect(parsed.ok).toBe(false);
  });

  it("thinkingLevel 非字符串 → 拒收", () => {
    expect(parseAgentOpts({ name: "n", prompt: "do", model: "p/m", thinkingLevel: 3 }).ok).toBe(false);
  });

  it.each([
    { name: "", prompt: "do" },
    { name: "   ", prompt: "do" },
    { name: "\t\n", prompt: "do" },
    { name: "n", prompt: "" },
    { name: "n", prompt: "  \n\t " },
    { name: 123, prompt: "do" },
    { name: "n", prompt: null },
  ])("空/纯空白/非字符串 name 或 prompt 拒收：%j", (opts) => {
    const parsed = parseAgentOpts(opts);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain("non-empty");
  });

  it("name/prompt 含非空白内容时保留原串（不擅改用户 prompt 首尾空白）", () => {
    const parsed = parseAgentOpts({ name: " n ", prompt: "  do  " });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.opts.name).toBe(" n ");
      expect(parsed.opts.prompt).toBe("  do  ");
    }
  });

  it("非对象 opts → 拒收", () => {
    expect(parseAgentOpts(null).ok).toBe(false);
    expect(parseAgentOpts("opts").ok).toBe(false);
  });
});

// ---- 以下为原 resumability.test.ts：inspectResumability 判定顺序 ----

/** 全通过基线事实（interrupted + 后三步全绿）；各用例只覆写关心的字段。 */
const PASSING: ResumabilityFacts = {
  status: "interrupted",
  settledReplayable: true,
  frontierReleased: true,
  modelAvailable: true,
};

const ALL_PASS: ResumabilityResult = { resumable: true };

describe("第 1 步：状态与归属", () => {
  it.each(["interrupted", "running"] as const)("%s + 后三步全绿 → 可续", (status) => {
    const facts: ResumabilityFacts = status === "running" ? { ...PASSING, status, ownerLiveness: "dead" } : PASSING;
    expect(inspectResumability(facts)).toStrictEqual(ALL_PASS);
  });

  it("running + ownerLiveness=alive → run_already_running(owner_alive)", () => {
    expect(inspectResumability({ ...PASSING, status: "running", ownerLiveness: "alive" })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_alive",
    });
  });

  it.each<[string, OwnerLiveness | undefined]>([
    ["unknown", "unknown"],
    ["缺省（undefined）", undefined],
  ])("running + ownerLiveness=%s → run_already_running(owner_unknown)（fail-closed）", (_label, ownerLiveness) => {
    expect(inspectResumability({ ...PASSING, status: "running", ownerLiveness })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_unknown",
    });
  });

  it.each<RunStatus>(["completed", "failed", "cancelled"])("终态 %s → already_terminal（无 reason）", (status) => {
    expect(inspectResumability({ ...PASSING, status })).toStrictEqual({
      resumable: false,
      code: "already_terminal",
    });
  });

  it("终态优先于后三步：终态 + 后三步全红仍报 already_terminal", () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      expect(
        inspectResumability({
          status,
          ownerLiveness: "alive",
          settledReplayable: false,
          frontierReleased: false,
          modelAvailable: false,
        }),
      ).toStrictEqual({ resumable: false, code: "already_terminal" });
    }
  });

  it("第 1 步优先于第 2-4 步：running + alive 且后三步全红仍报 owner_alive；unknown 同", () => {
    const red = { ...PASSING, status: "running" as const, settledReplayable: false, frontierReleased: false, modelAvailable: false };
    expect(inspectResumability({ ...red, ownerLiveness: "alive" })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_alive",
    });
    expect(inspectResumability({ ...red, ownerLiveness: "unknown" })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_unknown",
    });
    expect(inspectResumability({ ...red, ownerLiveness: undefined })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_unknown",
    });
  });
});

/** 通过第 1 步的两条合法入口（后续步骤用例逐条覆盖，防只测 interrupted 漏掉 dead-owner 路径）。 */
const ENTERABLE: ReadonlyArray<[string, ResumabilityFacts]> = [
  ["interrupted", PASSING],
  ["running(dead)", { ...PASSING, status: "running", ownerLiveness: "dead" }],
];

describe("第 2-4 步：回放依据 / frontier 释放 / 模型可用", () => {
  describe.each(ENTERABLE)("第 1 步通过路径 = %s", (_label, base) => {
    it("第 2 步：settledReplayable=false → replay_unavailable（无 reason）", () => {
      expect(inspectResumability({ ...base, settledReplayable: false })).toStrictEqual({
        resumable: false,
        code: "replay_unavailable",
      });
    });

    it("第 3 步：frontierReleased=false → run_already_running(frontier_active)", () => {
      expect(inspectResumability({ ...base, frontierReleased: false })).toStrictEqual({
        resumable: false,
        code: "run_already_running",
        reason: "frontier_active",
      });
    });

    it("第 4 步：modelAvailable=false → model_unavailable（无 reason）", () => {
      expect(inspectResumability({ ...base, modelAvailable: false })).toStrictEqual({
        resumable: false,
        code: "model_unavailable",
      });
    });

    it("顺序：第 2 步优先于第 3、4 步", () => {
      expect(
        inspectResumability({ ...base, settledReplayable: false, frontierReleased: false, modelAvailable: false }),
      ).toStrictEqual({ resumable: false, code: "replay_unavailable" });
      expect(
        inspectResumability({ ...base, settledReplayable: false, modelAvailable: false }),
      ).toStrictEqual({ resumable: false, code: "replay_unavailable" });
    });

    it("顺序：第 3 步优先于第 4 步", () => {
      expect(inspectResumability({ ...base, frontierReleased: false, modelAvailable: false })).toStrictEqual({
        resumable: false,
        code: "run_already_running",
        reason: "frontier_active",
      });
    });

    it("后三步全绿 → { resumable: true }（不含 code / reason 键）", () => {
      const result = inspectResumability(base);
      expect(result).toStrictEqual({ resumable: true });
      expect(Object.keys(result)).toEqual(["resumable"]);
    });
  });
});

describe("纯函数性", () => {
  it("不修改入参事实，多次调用结果恒等", () => {
    const facts: ResumabilityFacts = { ...PASSING };
    const snapshot = { ...facts };
    const first = inspectResumability(facts);
    const second = inspectResumability(facts);
    expect(first).toStrictEqual(second);
    expect(facts).toStrictEqual(snapshot);
  });

  it("每次返回新对象（调用方改写返回值不串改下一次结果）", () => {
    const facts: ResumabilityFacts = { ...PASSING, status: "running", ownerLiveness: "alive" };
    const first = inspectResumability(facts);
    if (!first.resumable) {
      first.reason = "owner_unknown";
    }
    expect(inspectResumability(facts)).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_alive",
    });
  });
});
