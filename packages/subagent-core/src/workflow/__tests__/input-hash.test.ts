// input-hash 单测——agent / effect 两种步骤的输入哈希（设计 §2.2 / I8）。
//
// 断言面 = agentInputHash / effectInputHash 的对外行为：
// - hex sha256 64 字符、同输入稳定；
// - canonical 序列化：字段插入序与嵌套对象键序无关；
// - 只取精确键：model / thinkingLevel 等额外字段不参与哈希；
// - prompt / name / agent / schema 任一变化都改变哈希；
// - undefined 键由 canonical 跳过（缺席 ≡ 显式 undefined）；schema null 是真实值；
// - agent / effect 两个 kind 的哈希互不串（键集不同即不同哈希）。

import { describe, expect, it } from "vitest";

import { canonicalJsonHash } from "../../shared/canonical-json.ts";
import { agentInputHash, effectInputHash } from "../domain/input-hash.ts";

const HEX64 = /^[0-9a-f]{64}$/;

describe("agentInputHash", () => {
  it("返回 hex sha256（64 字符）且同输入稳定", () => {
    const opts = { prompt: "do work", name: "step-a", agent: "coder", schema: { type: "object" } };
    const first = agentInputHash(opts);
    const second = agentInputHash({ ...opts });
    expect(first).toMatch(HEX64);
    expect(second).toBe(first);
    expect(first).toBe(canonicalJsonHash({
      prompt: "do work",
      name: "step-a",
      agent: "coder",
      schema: { type: "object" },
    }));
  });

  it("canonical：字段插入序与嵌套键序无关", () => {
    const a = agentInputHash({
      prompt: "p",
      name: "n",
      agent: "ag",
      schema: { properties: { b: { type: "string" }, a: { type: "number" } }, type: "object" },
    });
    const b = agentInputHash({
      schema: { type: "object", properties: { a: { type: "number" }, b: { type: "string" } } },
      agent: "ag",
      name: "n",
      prompt: "p",
    });
    expect(a).toBe(b);
  });

  it("只取精确键：model / thinkingLevel 等额外字段不参与哈希", () => {
    const plain = agentInputHash({ prompt: "p", name: "n", agent: "ag" });
    // 变量传递绕过字面量多余属性检查：模拟调用方把整个 opts（含模型字段）传入
    const optsWithExtras = {
      prompt: "p",
      name: "n",
      agent: "ag",
      model: "some/model",
      thinkingLevel: "high",
      reuse: true,
    };
    expect(agentInputHash(optsWithExtras)).toBe(plain);
  });

  it("prompt / name / agent / schema 任一变化都改变哈希", () => {
    const base = { prompt: "p", name: "n", agent: "ag", schema: { type: "object" } };
    const baseHash = agentInputHash(base);
    const variants: Array<{ prompt: string; name: string; agent?: string; schema?: unknown }> = [
      { ...base, prompt: "p2" },
      { ...base, name: "n2" },
      { ...base, agent: "ag2" },
      { ...base, schema: { type: "string" } },
      { ...base, schema: { type: "object", additionalProperties: false } },
    ];
    for (const variant of variants) {
      expect(agentInputHash(variant)).not.toBe(baseHash);
    }
  });

  it("undefined 键跳过：agent / schema 缺席 ≡ 显式 undefined", () => {
    const absent = agentInputHash({ prompt: "p", name: "n" });
    const explicitUndefined = agentInputHash({
      prompt: "p",
      name: "n",
      agent: undefined,
      schema: undefined,
    });
    expect(explicitUndefined).toBe(absent);
    expect(absent).toBe(canonicalJsonHash({ prompt: "p", name: "n" }));
    expect(agentInputHash({ prompt: "p", name: "n", agent: "ag" })).not.toBe(absent);
    expect(agentInputHash({ prompt: "p", name: "n", schema: null })).not.toBe(absent);
  });
});

describe("effectInputHash", () => {
  it("返回 hex sha256 且只取 name / input 两键", () => {
    const hash = effectInputHash({ name: "write-file", input: { path: "a.txt", content: "hi" } });
    expect(hash).toMatch(HEX64);
    expect(hash).toBe(canonicalJsonHash({ name: "write-file", input: { path: "a.txt", content: "hi" } }));
    const optsWithExtras = {
      name: "write-file",
      input: { path: "a.txt", content: "hi" },
      model: "some/model",
      thinkingLevel: "high",
    };
    expect(effectInputHash(optsWithExtras)).toBe(hash);
  });

  it("input 的 canonical 键序无关；name / input 变化改变哈希", () => {
    const a = effectInputHash({ name: "eff", input: { b: 1, a: 2 } });
    const b = effectInputHash({ name: "eff", input: { a: 2, b: 1 } });
    expect(a).toBe(b);
    expect(effectInputHash({ name: "eff2", input: { a: 2, b: 1 } })).not.toBe(a);
    expect(effectInputHash({ name: "eff", input: { a: 3, b: 1 } })).not.toBe(a);
  });

  it("input 为 undefined 时该键跳过（JSON 语义）", () => {
    expect(effectInputHash({ name: "eff", input: undefined })).toBe(canonicalJsonHash({ name: "eff" }));
    expect(effectInputHash({ name: "eff", input: null })).not.toBe(
      effectInputHash({ name: "eff", input: undefined }),
    );
  });
});

describe("agent / effect 两口径不串", () => {
  it("同语义载荷在两种 kind 下产不同哈希（键集不同）", () => {
    const agentHash = agentInputHash({ prompt: "p", name: "n" });
    const effectHash = effectInputHash({ name: "n", input: { prompt: "p" } });
    expect(agentHash).not.toBe(effectHash);
    expect(agentHash).not.toBe(effectInputHash({ name: "n", input: "p" }));
  });
});
