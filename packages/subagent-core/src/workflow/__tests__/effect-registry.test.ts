// effect 注册表机制单测（默认单测层：纯内存，零 fs / 零进程 / 零定时器）。
//
// 断言面（冻结契约，见 docs/architecture/workflow-domain-rollout-plan.md §B4 G4-2a）：
// - register：非法名（空 / 非 string / 含空白或非法字符）/ 重名 / 非函数 handler 抛错；
// - has：已注册 true、未注册 false、非 string 防御性 false；
// - run 成功路径：对象 / 字符串 / 数字 / 数组 / null / undefined→null，rawText 形态；
// - run 不可序列化（循环引用 / BigInt / 函数 / Symbol）→ value_not_serializable 信封；
// - handler 失败：EffectHandlerError → 原 code；普通 Error → effect_failed；
//   带非空 string code 的对象 → 该 code；非 Error → effect_failed + String(err)；
// - 异步 handler（resolve / reject）；任何失败都落信封，Promise 不 reject；
// - 未知 name → unknown_effect 防御信封；
// - message 不截断（5000 字符原样）；ctx 透传（idempotencyKey / workspace / signal 等）。

import { describe, expect, it } from "vitest";

import type { StepOutcomeEnvelope } from "../domain/types.ts";
import {
  EffectHandlerError,
  createEffectRegistry,
  effectEnvelopeOfResult,
} from "../application/effect-registry.ts";
import type { EffectContext, EffectHandler } from "../application/effect-registry.ts";

const SIGNAL = new AbortController().signal;

function makeCtx(overrides: Partial<EffectContext> = {}): EffectContext {
  return {
    idempotencyKey: "wf-run-1:0",
    runId: "wf-run-1",
    stepIndex: 0,
    attempt: 1,
    workspace: "/workspace/demo",
    signal: SIGNAL,
    ...overrides,
  };
}

function expectOk(envelope: StepOutcomeEnvelope): { value: unknown; rawText: string } {
  if (!envelope.ok) {
    throw new Error(`期望成功信封，实际失败：${envelope.error.code} ${envelope.error.message}`);
  }
  return { value: envelope.value, rawText: envelope.rawText };
}

function expectErr(envelope: StepOutcomeEnvelope): { code: string; message: string } {
  if (envelope.ok) {
    throw new Error(`期望失败信封，实际成功：${envelope.rawText}`);
  }
  return envelope.error;
}

describe("effect 注册表 · register / has", () => {
  it("注册后可 has 命中；未注册名返回 false", () => {
    const registry = createEffectRegistry();
    registry.register("demo.echo", (input) => input);
    expect(registry.has("demo.echo")).toBe(true);
    expect(registry.has("demo.missing")).toBe(false);
  });

  it("非 string 的 name 在 has 上防御性返回 false（不抛）", () => {
    const registry = createEffectRegistry();
    expect(registry.has(undefined as unknown as string)).toBe(false);
    expect(registry.has(42 as unknown as string)).toBe(false);
  });

  it.each([
    ["空串", ""],
    ["空白", " "],
    ["含空格", "fs write"],
    ["含斜杠", "fs/write"],
    ["含换行", "fs.write\n"],
  ])("非法名（%s）register 抛 TypeError 带可操作信息", (_label, name) => {
    const registry = createEffectRegistry();
    expect(() => registry.register(name, () => null)).toThrowError(TypeError);
    expect(() => registry.register(name, () => null)).toThrowError(/effect 名/);
  });

  it("非 string 名 register 抛 TypeError", () => {
    const registry = createEffectRegistry();
    expect(() => registry.register(7 as unknown as string, () => null)).toThrowError(TypeError);
  });

  it("重名 register 抛错（错误信息含名字与已注册提示）", () => {
    const registry = createEffectRegistry();
    registry.register("demo.echo", () => 1);
    expect(() => registry.register("demo.echo", () => 2)).toThrowError(/demo\.echo.*已注册/);
    // 首次注册的 handler 未被覆盖
    expect(registry.has("demo.echo")).toBe(true);
  });

  it("非函数 handler register 抛 TypeError", () => {
    const registry = createEffectRegistry();
    expect(() => registry.register("demo.bad", "nope" as unknown as EffectHandler)).toThrowError(TypeError);
  });
});

describe("effectEnvelopeOfResult · 成功信封", () => {
  it("对象 → ok 信封，value 原样、rawText = JSON.stringify", () => {
    const value = { a: 1, b: ["x", true, null] };
    const env = effectEnvelopeOfResult(value);
    const { value: got, rawText } = expectOk(env);
    expect(got).toEqual(value);
    expect(rawText).toBe(JSON.stringify(value));
  });

  it("字符串 → rawText 是字符串本身（无 JSON 引号）", () => {
    const { value, rawText } = expectOk(effectEnvelopeOfResult("hello world"));
    expect(value).toBe("hello world");
    expect(rawText).toBe("hello world");
  });

  it("数字 / 布尔 / 数组 / null 正常成信封", () => {
    expect(expectOk(effectEnvelopeOfResult(42)).rawText).toBe("42");
    expect(expectOk(effectEnvelopeOfResult(false)).rawText).toBe("false");
    expect(expectOk(effectEnvelopeOfResult([1, 2])).rawText).toBe("[1,2]");
    const nullEnv = expectOk(effectEnvelopeOfResult(null));
    expect(nullEnv.value).toBeNull();
    expect(nullEnv.rawText).toBe("null");
  });

  it("undefined 规范为 null（value 与 rawText 都是 null）", () => {
    const { value, rawText } = expectOk(effectEnvelopeOfResult(undefined));
    expect(value).toBeNull();
    expect(rawText).toBe("null");
  });
});

describe("effectEnvelopeOfResult · 不可序列化 → value_not_serializable", () => {
  it("循环引用对象", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const error = expectErr(effectEnvelopeOfResult(cyclic));
    expect(error.code).toBe("value_not_serializable");
    expect(error.message.length).toBeGreaterThan(0);
  });

  it("BigInt", () => {
    const error = expectErr(effectEnvelopeOfResult(10n));
    expect(error.code).toBe("value_not_serializable");
  });

  it("函数 / Symbol（JSON.stringify 产出 undefined）", () => {
    expect(expectErr(effectEnvelopeOfResult(() => 1)).code).toBe("value_not_serializable");
    expect(expectErr(effectEnvelopeOfResult(Symbol("s"))).code).toBe("value_not_serializable");
  });

  it("不抛（返回信封）", () => {
    expect(() => effectEnvelopeOfResult(10n)).not.toThrow();
  });
});

describe("registry.run · 成功与失败信封", () => {
  it("同步 handler 成功返回 → ok 信封", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.echo", (input) => ({ echoed: input }));
    const env = await registry.run("demo.echo", { x: 1 }, makeCtx());
    const { value } = expectOk(env);
    expect(value).toEqual({ echoed: { x: 1 } });
  });

  it("handler 返回 undefined → ok 信封 value=null", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.void", () => undefined);
    const env = await registry.run("demo.void", null, makeCtx());
    const { value, rawText } = expectOk(env);
    expect(value).toBeNull();
    expect(rawText).toBe("null");
  });

  it("异步 handler 成功返回", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.async", async (input) => `got:${String(input)}`);
    const env = await registry.run("demo.async", "v", makeCtx());
    expect(expectOk(env).rawText).toBe("got:v");
  });

  it("handler 返回不可序列化值 → value_not_serializable 信封（不 reject）", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.bigint", () => 10n);
    const env = await registry.run("demo.bigint", null, makeCtx());
    expect(expectErr(env).code).toBe("value_not_serializable");
  });

  it("throw EffectHandlerError → 失败信封带原 code 与 message", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.fail", () => {
      throw new EffectHandlerError("invalid_effect_input", "bad input shape");
    });
    const env = await registry.run("demo.fail", null, makeCtx());
    const error = expectErr(env);
    expect(error.code).toBe("invalid_effect_input");
    expect(error.message).toBe("bad input shape");
  });

  it("EffectHandlerError.name = EffectHandlerError", () => {
    const error = new EffectHandlerError("x_code", "msg");
    expect(error.name).toBe("EffectHandlerError");
    expect(error.code).toBe("x_code");
    expect(error.message).toBe("msg");
    expect(error).toBeInstanceOf(Error);
  });

  it("普通 Error → effect_failed + err.message", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.boom", () => {
      throw new Error("kaboom");
    });
    const env = await registry.run("demo.boom", null, makeCtx());
    const error = expectErr(env);
    expect(error.code).toBe("effect_failed");
    expect(error.message).toBe("kaboom");
  });

  it("非 Error 抛值（字符串）→ effect_failed + String(err)", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.throwString", () => {
      throw "plain-string";
    });
    const error = expectErr(await registry.run("demo.throwString", null, makeCtx()));
    expect(error.code).toBe("effect_failed");
    expect(error.message).toBe("plain-string");
  });

  it("带非空 string code 的错误对象 → 采信该 code", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.coded", () => {
      throw { code: "ENOENT", message: "no such file" };
    });
    const error = expectErr(await registry.run("demo.coded", null, makeCtx()));
    expect(error.code).toBe("ENOENT");
    expect(error.message).toBe("no such file");
  });

  it("异步 handler reject → 落失败信封（Promise 不 reject）", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.asyncFail", async () => {
      throw new EffectHandlerError("async_code", "async boom");
    });
    const env = await registry.run("demo.asyncFail", null, makeCtx());
    expect(expectErr(env).code).toBe("async_code");
  });

  it("handler 抛 AbortError 不特化 → effect_failed（message 原样）", async () => {
    const registry = createEffectRegistry();
    registry.register("demo.abort", () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    const error = expectErr(await registry.run("demo.abort", null, makeCtx()));
    expect(error.code).toBe("effect_failed");
    expect(error.message).toBe("aborted");
  });

  it("未知 name → unknown_effect 防御信封（不抛）", async () => {
    const registry = createEffectRegistry();
    const env = await registry.run("demo.unknown", null, makeCtx());
    const error = expectErr(env);
    expect(error.code).toBe("unknown_effect");
    expect(error.message).toContain("demo.unknown");
  });

  it("长 message 不截断（5000 字符原样透传）", async () => {
    const longMessage = "x".repeat(5000);
    const registry = createEffectRegistry();
    registry.register("demo.long", () => {
      throw new EffectHandlerError("long_code", longMessage);
    });
    const error = expectErr(await registry.run("demo.long", null, makeCtx()));
    expect(error.message.length).toBe(5000);
    expect(error.message).toBe(longMessage);
  });

  it("ctx 原样透传给 handler（idempotencyKey / runId / stepIndex / attempt / workspace / signal）", async () => {
    const registry = createEffectRegistry();
    let seen: EffectContext | undefined;
    registry.register("demo.ctx", (_input, ctx) => {
      seen = ctx;
      return null;
    });
    const ctx = makeCtx({ idempotencyKey: "wf-9:3", runId: "wf-9", stepIndex: 3, attempt: 2 });
    await registry.run("demo.ctx", null, ctx);
    expect(seen).toBe(ctx);
    expect(seen?.idempotencyKey).toBe("wf-9:3");
    expect(seen?.workspace).toBe("/workspace/demo");
    expect(seen?.signal).toBe(SIGNAL);
  });

  it("input 原样透传（注册表不解析 / 不改写）", async () => {
    const registry = createEffectRegistry();
    let seenInput: unknown;
    registry.register("demo.input", (input) => {
      seenInput = input;
      return null;
    });
    const input = { path: "a.txt", content: "hi" };
    await registry.run("demo.input", input, makeCtx());
    expect(seenInput).toBe(input);
  });
});
