// run-driver-support 纯函数单测（parseAgentOpts 参数边界；零 IO、零定时器）。

import { describe, expect, it } from "vitest";

import { parseAgentOpts } from "../engine/run-driver-support.ts";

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
