// model-resolve 单测——步骤模型四层优先级（I8 / 设计 §6.4）与整条取用语义。
//
// 断言面 = resolveStepModel / effectiveModelForFrontier 的对外行为：
// - 四层优先级表（override > declared > initialModel > hostDefault）逐层命中；
// - 整条取用不跨层合并字段（thinkingLevel 不继承）；
// - 返回对象与输入不共享可变引用、入参不被修改；
// - effectiveModelForFrontier 从 run 聚合根取 override / spec.initialModel。

import { describe, expect, it } from "vitest";

import {
  effectiveModelForFrontier,
  resolveStepModel,
  type StepModelInput,
} from "../domain/model-resolve.ts";
import type { ModelSelection, WorkflowRun } from "../domain/types.ts";

const HOST_DEFAULT: ModelSelection = { provider: "host", modelId: "host-default" };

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
        expected: HOST_DEFAULT,
      },
    ];
    for (const layer of layers) {
      const input: StepModelInput = {
        ...(layer.override !== undefined ? { override: layer.override } : {}),
        ...(layer.declared !== undefined ? { declared: layer.declared } : {}),
        ...(layer.initialModel !== undefined ? { initialModel: layer.initialModel } : {}),
        hostDefault: HOST_DEFAULT,
      };
      expect(resolveStepModel(input)).toEqual(layer.expected);
    }
  });

  it("整条取用：override 无档位时不继承 declared 的档位", () => {
    const result = resolveStepModel({
      override: { provider: "ov", modelId: "ov-1" },
      declared: { provider: "dc", modelId: "dc-1", thinkingLevel: "high" },
      hostDefault: HOST_DEFAULT,
    });
    expect(result).toEqual({ provider: "ov", modelId: "ov-1" });
    expect("thinkingLevel" in result).toBe(false);
  });

  it("整条取用：declared 无档位时不继承 initialModel 的档位", () => {
    const result = resolveStepModel({
      declared: { provider: "dc", modelId: "dc-1" },
      initialModel: { provider: "init", modelId: "init-1", thinkingLevel: "high" },
      hostDefault: HOST_DEFAULT,
    });
    expect(result).toEqual({ provider: "dc", modelId: "dc-1" });
    expect("thinkingLevel" in result).toBe(false);
  });

  it("整条取用：override 带档位时完整覆盖 declared 的模型与档位", () => {
    const result = resolveStepModel({
      override: { provider: "ov", modelId: "ov-1", thinkingLevel: "medium" },
      declared: { provider: "dc", modelId: "dc-1", thinkingLevel: "high" },
      hostDefault: HOST_DEFAULT,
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
    const input: StepModelInput = { override, declared, hostDefault: HOST_DEFAULT };
    const snapshot = structuredClone(input);

    const result = resolveStepModel(input);
    expect(result).not.toBe(override);
    expect(result).not.toBe(HOST_DEFAULT);

    result.provider = "mutated";
    result.thinkingLevel = "max";
    expect(override).toEqual({ provider: "ov", modelId: "ov-1", thinkingLevel: "low" });
    expect(input).toEqual(snapshot);

    const hostResult = resolveStepModel({ hostDefault: HOST_DEFAULT });
    expect(hostResult).not.toBe(HOST_DEFAULT);
    expect(HOST_DEFAULT).toEqual({ provider: "host", modelId: "host-default" });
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
      effectiveModelForFrontier(run, { provider: "dc", modelId: "dc-1" }, HOST_DEFAULT),
    ).toEqual({ provider: "ov", modelId: "ov-1" });
  });

  it("无 override 时 step 声明 > spec.initialModel > hostDefault", () => {
    const runWithInitial = baseRun({
      spec: { scriptSource: "", args: {}, workspace: "/ws", initialModel: { provider: "init", modelId: "init-1" } },
    });
    expect(
      effectiveModelForFrontier(runWithInitial, { provider: "dc", modelId: "dc-1" }, HOST_DEFAULT),
    ).toEqual({ provider: "dc", modelId: "dc-1" });
    expect(effectiveModelForFrontier(runWithInitial, undefined, HOST_DEFAULT)).toEqual({
      provider: "init",
      modelId: "init-1",
    });

    const bareRun = baseRun();
    expect(effectiveModelForFrontier(bareRun, undefined, HOST_DEFAULT)).toEqual(HOST_DEFAULT);
  });
});
