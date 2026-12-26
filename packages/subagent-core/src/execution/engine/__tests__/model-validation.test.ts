// src/execution/engine/__tests__/model-validation.test.ts
//
// [⑦ 模型引用三元组化] validateModelForEngine 的裁决产物结构体语义锚定：
// 输出 = SplitModelRef 三元组（不再是裸 canonicalRef 串），trim 归一缺席、canonical
// 空白回落显式输入、无斜杠 ref 拆分（契约④）都收敛在本入口单点——子代理侧不再
// 二次裁词形。字符串仅剩两类边界：输入的未裁决词形（EngineModelSelectorInput）与
// EnginePort.validateModel 引擎契约范围（跨包镜像，见 port.ts 边界裁决注释）。
//
// growth gate 文件数义务合并：原 model-ref-split.test.ts（同被测模块
// engine/model-validation.ts 的拆分/写入词形面）已折入本文件（节注释标来源），
// 两节零 mock 零 hook，用例体逐字保留。

import { describe, expect, it } from "vitest";

import type { EngineModelSelectorInput, EnginePort } from "../port.ts";
import { DEFAULT_ENGINE_ID } from "../registry.ts";
import { joinEngineModelRef, splitEngineModelRef, validateModelForEngine } from "../model-validation.ts";

/** 最小 EnginePort 测试替身（validateModel 可选成员按用例注入）。 */
function fakeEngine(opts: {
  id?: string;
  validateModel?: (modelRef: EngineModelSelectorInput) => { canonicalRef: string };
}): EnginePort {
  return {
    id: opts.id ?? "fake-engine",
    capabilities: () => {
      throw new Error("not used in this suite");
    },
    probe: () => {
      throw new Error("not used in this suite");
    },
    run: () => {
      throw new Error("not used in this suite");
    },
    read: () => {
      throw new Error("not used in this suite");
    },
    ...(opts.validateModel !== undefined ? { validateModel: opts.validateModel } : {}),
  };
}

describe("validateModelForEngine（裁决产物三元组化）", () => {
  it("引擎未实现 validateModel：显式输入原样透传（拆分归一后返回）", () => {
    const engine = fakeEngine({});
    expect(validateModelForEngine(engine, "zai/glm-5.3")).toEqual({
      provider: "zai",
      id: "glm-5.3",
      name: "zai/glm-5.3",
    });
  });

  it("引擎已实现：裁决产物 canonicalRef 解析为三元组（alias 归一后留痕）", () => {
    const engine = fakeEngine({
      validateModel: (ref) => ({
        canonicalRef: ref === "fast-model" ? "zai/glm-5.3-flash" : (ref ?? ""),
      }),
    });
    expect(validateModelForEngine(engine, "fast-model")).toEqual({
      provider: "zai",
      id: "glm-5.3-flash",
      name: "zai/glm-5.3-flash",
    });
  });

  it("无斜杠 canonicalRef（契约④）：provider 空串、id=ref、整串进 name", () => {
    const engine = fakeEngine({ validateModel: () => ({ canonicalRef: "bare-ref" }) });
    expect(validateModelForEngine(engine, "whatever")).toEqual({
      provider: "",
      id: "bare-ref",
      name: "bare-ref",
    });
  });

  it("canonicalRef 空白 = 引擎裁决缺席：回落显式输入的归一拆分", () => {
    const engine = fakeEngine({ validateModel: () => ({ canonicalRef: "" }) });
    expect(validateModelForEngine(engine, "zai/glm-5.3")).toEqual({
      provider: "zai",
      id: "glm-5.3",
      name: "zai/glm-5.3",
    });
  });

  it("显式输入空白串归一缺席：引擎缺席裁决（空串 canonical）→ undefined（禁空串哨兵）", () => {
    const engine = fakeEngine({ validateModel: () => ({ canonicalRef: "" }) });
    expect(validateModelForEngine(engine, undefined)).toBeUndefined();
    expect(validateModelForEngine(engine, "   ")).toBeUndefined();
  });

  it("pi 引擎（防御分支）：不经引擎裁决，显式输入归一拆分原样返回", () => {
    const engine = fakeEngine({ id: DEFAULT_ENGINE_ID });
    expect(validateModelForEngine(engine, "anthropic/claude-x")).toEqual({
      provider: "anthropic",
      id: "claude-x",
      name: "anthropic/claude-x",
    });
  });

  it("引擎裁决抛错：包装为场景 2 错误（model_not_available + 引擎 id + 原始输入呈现）", () => {
    const engine = fakeEngine({
      validateModel: () => {
        throw new Error("provider creds missing");
      },
    });
    try {
      validateModelForEngine(engine, "zai/glm-5.3");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("model_not_available");
      expect((err as Error).message).toContain("zai/glm-5.3");
      expect((err as Error).message).toContain("fake-engine");
    }
  });
});

// ═══ 来源节（原 model-ref-split.test.ts）：无斜杠 canonicalRef 拆分 / 写入词形 ═══
//
// [W3 契约变更④] 设计权威源：docs/architecture/subagent-engine-protocolization.md §3.3
// validateModel 行（「core 必须改 resolveIdentityForEngine 与续聊回读对无斜杠 ref 的处理：
// provider="", id=ref，整串进 name，否则落成 "<ref>/" 畸形」）。拆分单一权威 =
// splitEngineModelRef，写入词形 = joinEngineModelRef（provider 空串不拼斜杠）；两消费方
//（chat 域留痕 / 续聊回读）必须同源，否则写入/回读对同一 ref 给出不同 provider/id。

describe("splitEngineModelRef（契约④：无斜杠 ref 不落畸形）", () => {
  it("有斜杠 ref：provider/id 常规拆分，name = 整串", () => {
    expect(splitEngineModelRef("zai/glm-4.6")).toEqual({
      provider: "zai",
      id: "glm-4.6",
      name: "zai/glm-4.6",
    });
  });

  it("无斜杠 ref（引擎原样返回）：provider=''、id=整串、name=整串——不落 \"<ref>/\" 畸形", () => {
    expect(splitEngineModelRef("glm-4.6")).toEqual({
      provider: "",
      id: "glm-4.6",
      name: "glm-4.6",
    });
  });

  it("空串（引擎未实现校验侧且无显式 model 的防御形态）：provider/id/name 全空串", () => {
    expect(splitEngineModelRef("")).toEqual({ provider: "", id: "", name: "" });
  });

  it("开头斜杠（异常形态防御）：按无斜杠分支处理，不 crash", () => {
    expect(splitEngineModelRef("/glm")).toEqual({ provider: "", id: "/glm", name: "/glm" });
  });

  it("多斜杠 ref：首个斜杠拆分（provider 不含斜杠、id 保留其余）", () => {
    expect(splitEngineModelRef("prov/org/model")).toEqual({
      provider: "prov",
      id: "org/model",
      name: "prov/org/model",
    });
  });
});

describe("joinEngineModelRef（record.model 写入词形，与拆分往返自洽）", () => {
  it("provider 非空：provider/id 词形", () => {
    expect(joinEngineModelRef({ provider: "zai", id: "glm-4.6", name: "zai/glm-4.6" })).toBe("zai/glm-4.6");
  });

  it("provider 空串（契约④）：只写 id，无头斜杠——续聊回读可还原", () => {
    expect(joinEngineModelRef({ provider: "", id: "glm-4.6", name: "glm-4.6" })).toBe("glm-4.6");
  });

  it("写入 → 回读往返（join ∘ split 恒等；split ∘ join 语义还原）", () => {
    for (const modelStr of ["zai/glm-4.6", "glm-4.6", ""]) {
      const split = splitEngineModelRef(modelStr);
      const joined = joinEngineModelRef(split);
      expect(joined).toBe(modelStr); // 写出词形 == 原 ref（无任何斜杠畸形增删）
      const reSplit = splitEngineModelRef(joined);
      expect(reSplit).toEqual(split); // 回读还原同一 provider/id/name
    }
  });

  it("回归锚（旧行为对照）：无斜杠 ref 旧实现落 record.model=\"<ref>/\" 且续聊还原 provider=\"<ref>\"——现两处均消除", () => {
    const ref = "glm-4.6";
    const split = splitEngineModelRef(ref);
    // 写入侧：无尾斜杠
    expect(joinEngineModelRef(split)).not.toContain("/");
    // 回读侧：provider 为空串（旧行为是 "unknown"/整串，给续轮注入虚构 provider）
    expect(splitEngineModelRef(joinEngineModelRef(split)).provider).toBe("");
  });
});
