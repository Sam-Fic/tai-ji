/**
 * subagent_set_model 工具测试（execute 全分支 + renderCall 标题行）。
 *
 * 与 subagent-tool-actions.test.ts 互补：那侧管 start/manage/message 三工具的接线与
 * 降级链，本文件管 2026-12 新增的第四工具——目标二选一守卫、model service 缺席降级、
 * setModel 应答 scope（error / chat recorded / chat effective 两态）
 * 到 content+details 的呈现映射，以及 setModelRenderCall 的 target/model 读取窄口。
 *
 * mock 策略（对齐 subagent-tool-actions.test.ts）：handler 深路径不在本工具触达面内
 * （set-model 直调 service.setModel），只 stub 两个进程级单例槽（setSubagentService /
 * setModelConfigService，globalThis Symbol.for 槽——生产 getSubagentService /
 * getModelConfigService 读同一槽）。typebox 不 mock（schema required 断言要真实 Object 形态）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", async () => {
  const { piAiStringEnumStub } = await import("../../../__tests__/mocks/runtime-stubs.ts");
  return piAiStringEnumStub();
});

import {
  GLOBAL_SLOT_KEYS,
  setModelConfigService,
  setSubagentService,
} from "@zhushanwen/subagent-core";

import { registerSubagentTool } from "../subagent-tool.ts";
import { mockExtensionApi } from "@zhushanwen/subagent-core/testing/execution/__tests__/helpers/mock-extension-api.ts";

interface SetModelToolView { // oe-exempt:20261217:test:test double shape for tool capture (test infra)
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
  renderCall: (args: unknown, theme: unknown, ctx: unknown) => { render(width: number): string[] };
}

/** 注册工具组并按名捕获 subagent_set_model（registerSubagentTool 一次注册四工具）。 */
function captureSetModelTool(): SetModelToolView {
  let captured: SetModelToolView | undefined;
  const pi = mockExtensionApi({
    registerTool: (tool: unknown) => {
      if ((tool as { name?: string }).name === "subagent_set_model") {
        captured = tool as SetModelToolView;
      }
    },
  });
  registerSubagentTool(pi);
  if (!captured) throw new Error("subagent_set_model tool not registered");
  return captured;
}

/** 重置两个进程级单例槽（setter 不接受 null，测试清理用 Symbol 直写，key 与生产槽一致）。 */
function resetCoreSlots(): void {
  for (const key of [GLOBAL_SLOT_KEYS.service, GLOBAL_SLOT_KEYS.modelService]) {
    const slot = Reflect.get(globalThis, Symbol.for(key)) as { current: unknown } | undefined;
    if (slot) slot.current = null;
  }
}

/** fake 解析产物：model 固定 prov/m-1，档位按 override 透传（缺省 = 无档位）。 */
const resolveModelFake = (_agent: string, override?: { thinkingLevel?: string }): unknown => ({
  model: { provider: "prov", id: "m-1" },
  thinkingLevel: override?.thinkingLevel,
});

/** 注入两个单例槽的 fake（service.setModel 应答由用例给）。 */
function installFakes(reply: unknown): { setModel: ReturnType<typeof vi.fn>; getRecordForAction: ReturnType<typeof vi.fn> } {
  const setModel = vi.fn(async () => reply);
  const getRecordForAction = vi.fn(() => ({ id: "sa-target" }));
  setSubagentService({ chatActions: { getRecordForAction }, setModel } as never);
  setModelConfigService({ resolveModel: resolveModelFake } as never);
  return { setModel, getRecordForAction };
}

const markingTheme = {
  fg: (tag: string, text: string) => `${tag}(${text})`,
  bold: (text: string) => text,
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  resetCoreSlots();
});

describe("subagent_set_model schema：唯一必填目标", () => {
  it("schema required 含 subagentId 与 model（thinkingLevel 可选）；旧 runId 不在参数面", () => {
    const tool = captureSetModelTool();
    const schema = tool.parameters as { required?: string[]; properties?: Record<string, unknown> };
    expect(schema.required).toEqual(expect.arrayContaining(["subagentId", "model"]));
    expect(schema.required).not.toContain("thinkingLevel");
    expect(schema.required).not.toContain("runId");
    expect(Object.keys(schema.properties ?? {})).toEqual(
      expect.arrayContaining(["subagentId", "model", "thinkingLevel"]),
    );
    expect(Object.keys(schema.properties ?? {})).not.toContain("runId");
  });
});

describe("subagent_set_model execute：目标守卫与缺席降级", () => {
  // 守卫用例需先注入双槽（assertServiceAvailable 先于目标守卫——守卫在 service 就绪面上裁决）。
  it("execute 直调缺 subagentId → runtime guard throw（schema 层已由 required 先拒，见上组用例）", async () => {
    const { setModel } = installFakes({ scope: "error", message: "unreachable" });
    const tool = captureSetModelTool();
    await expect(
      tool.execute("c1", { model: "prov/m-1" }, undefined, undefined, undefined),
    ).rejects.toThrow(/subagentId \(chat subagent\) is required/);
    expect(setModel).not.toHaveBeenCalled();
  });

  it("空串 subagentId 按缺省处理（guard 非 falsy 陷阱）→ 报错", async () => {
    installFakes({ scope: "error", message: "unreachable" });
    const tool = captureSetModelTool();
    await expect(
      tool.execute("c3", { subagentId: "", model: "prov/m-1" }, undefined, undefined, undefined),
    ).rejects.toThrow(/subagentId \(chat subagent\) is required/);
  });

  it("service 缺席 → immediate throw（runtime not initialized 单源文案）", async () => {
    const tool = captureSetModelTool();
    await expect(
      tool.execute("c4", { subagentId: "sa-1", model: "prov/m-1" }, undefined, undefined, undefined),
    ).rejects.toThrow(/subagents runtime not initialized/);
  });

  it("model service 缺席 → immediate throw（model service not initialized 恢复指引）", async () => {
    setSubagentService({ chatActions: { getRecordForAction: vi.fn() }, setModel: vi.fn() } as never);
    const tool = captureSetModelTool(); // model 槽未注入
    await expect(
      tool.execute("c5", { subagentId: "sa-1", model: "prov/m-1" }, undefined, undefined, undefined),
    ).rejects.toThrow(/subagents model service not initialized/);
  });
});

describe("subagent_set_model execute：setModel 应答 scope 呈现", () => {
  it("scope error → fail-fast throw，setModel 已按 chat 目标触达（子代理经 chatActions 取）", async () => {
    const { setModel, getRecordForAction } = installFakes({ scope: "error", message: "unknown model 'prov/nope'" });
    const tool = captureSetModelTool();
    await expect(
      tool.execute("c6", { subagentId: "sa-target", model: "prov/m-1" }, undefined, undefined, undefined),
    ).rejects.toThrow("subagent_set_model: unknown model 'prov/nope'");
    expect(getRecordForAction).toHaveBeenCalledWith("sa-target");
    expect(setModel).toHaveBeenCalledWith(
      { domain: "chat", record: { id: "sa-target" } },
      { provider: "prov", modelId: "m-1" },
      undefined,
    );
  });

  it("chat recorded → 如实标 recorded + notice 进 content，details.subagentId 回显", async () => {
    const { setModel } = installFakes({ scope: "chat", reply: { kind: "recorded", notice: "engine not active" } });
    const tool = captureSetModelTool();
    const result = await tool.execute(
      "c8",
      { subagentId: "sa-target", model: "prov/m-1", thinkingLevel: "high" },
      undefined,
      undefined,
      undefined,
    );
    expect(setModel).toHaveBeenCalledWith(expect.anything(), expect.anything(), "high");
    expect(result.content[0]?.text).toBe("sa-target model → prov/m-1 · thinking high (recorded, applies next run)\nengine not active");
    expect(result.details).toMatchObject({
      action: "set-model",
      scope: "recorded",
      subagentId: "sa-target",
      model: "prov/m-1",
      thinkingLevel: "high",
    });
  });

  it("chat error 应答 → throw（写后错误也 fail-fast 呈现）", async () => {
    installFakes({ scope: "chat", reply: { kind: "error", errorCode: "auth_drift", message: "credentials revoked" } });
    const tool = captureSetModelTool();
    await expect(
      tool.execute("c9", { subagentId: "sa-target", model: "prov/m-1" }, undefined, undefined, undefined),
    ).rejects.toThrow("subagent_set_model: credentials revoked");
  });

  it("chat effective（档位一致）→ summary 标 effective now，details.model 用读回值", async () => {
    installFakes({
      scope: "chat",
      reply: { kind: "effective", effectiveModel: { provider: "prov", modelId: "m-hot" }, effectiveThinkingLevel: "high" },
    });
    const tool = captureSetModelTool();
    const result = await tool.execute(
      "c10",
      { subagentId: "sa-target", model: "prov/m-1", thinkingLevel: "high" },
      undefined,
      undefined,
      undefined,
    );
    expect(result.content[0]?.text).toBe("sa-target model → prov/m-hot · thinking high (effective now)");
    expect(result.details).toMatchObject({
      action: "set-model",
      scope: "effective",
      subagentId: "sa-target",
      model: "prov/m-hot",
      thinkingLevel: "high",
    });
  });

  it("chat effective（档位不一致）→ live 与 recorded 分开报，不虚构一致", async () => {
    installFakes({
      scope: "chat",
      reply: { kind: "effective", effectiveModel: { provider: "prov", modelId: "m-hot" }, effectiveThinkingLevel: "low" },
    });
    const tool = captureSetModelTool();
    const result = await tool.execute(
      "c11",
      { subagentId: "sa-target", model: "prov/m-1", thinkingLevel: "high" },
      undefined,
      undefined,
      undefined,
    );
    expect(result.content[0]?.text).toBe(
      "sa-target model → prov/m-hot · live thinking low; recorded high for the next run",
    );
    expect(result.details).toMatchObject({ scope: "effective", model: "prov/m-hot" });
  });
});

describe("subagent_set_model renderCall：标题行 target/model 读取", () => {
  it("subagentId + model → 工具名、target、model 段齐备", () => {
    const tool = captureSetModelTool();
    const text = tool.renderCall({ subagentId: "sa-9", model: "prov/m-1" }, markingTheme, {}).render(200).join("");
    expect(text).toContain("subagent_set_model");
    expect(text).toContain("sa-9");
    expect(text).toContain("prov/m-1");
  });

  it("无目标 → target 落 ? 占位不崩", () => {
    const tool = captureSetModelTool();
    const text = tool.renderCall({}, markingTheme, {}).render(200).join("");
    expect(text).toContain("?");
  });

  it("args 非 object（null）→ isSetModelArgs 假分支，标题仍渲染", () => {
    const tool = captureSetModelTool();
    const text = tool.renderCall(null, markingTheme, {}).render(200).join("");
    expect(text).toContain("subagent_set_model");
    expect(text).toContain("?");
  });
});
