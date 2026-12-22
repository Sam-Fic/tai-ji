// 步骤模型解析统一（selectStepModelCandidate / resolveStepModelWithPorts / resume 模型预检）纯单测。
// 零真实 fs（run 经纯函数 applyEvent/replayRun 构造，frontier 步无 spill 读取）、零定时器。

import { describe, expect, it, vi } from "vitest";

import type { WorkflowRunEvent } from "../domain/events.ts";
import { replayRun } from "../domain/apply.ts";
import type { ModelSelection, WorkflowRun } from "../domain/types.ts";
import { selectStepModelCandidate, resolveStepModelWithPorts } from "../engine/engine-support.ts";
import { evaluateResumabilityFacts } from "../engine/resume-facts.ts";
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
