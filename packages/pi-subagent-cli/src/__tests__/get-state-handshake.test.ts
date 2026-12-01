// src/execution/__tests__/get-state-handshake.test.ts
//
// performGetStateHandshake 单测（FR-4）：spawn 期 get_state 握手（单次 2s 超时 +
// 加速路径；fake timers 驱动）。
// [ADR-0122] 原重试节奏用例（3 次 × 2s + 500ms 间隔）随重试删除——单次超时即
// settle 已收集字段，调用方走兜底反查（LC-4）。
// [modeless 波2] 原第一个 describe（requestGetStateOnce——agent_end 惰性回补单次
// 请求）已随 one-shot 回补机械删除（git 可追溯）。

import { describe, expect, it, vi } from "vitest";

import { extractGetStateFields, performGetStateHandshake } from "../get-state-handshake.ts";
import type { ChildProcess } from "node:child_process";

/**
 * 最小 FakeChild：只需 stdin.write 行为（成功 / 可注入同步 throw）。
 *
 * @param behavior.throwOnWrite 前 N 次调用抛错（缺省 = 每次都抛）；
 *        抛错调用不记入 writes（writes = 成功写出的行）。
 */
function makeFakeStdin(behavior?: { throwOnWrite?: Error; throwOnWriteTimes?: number }): { child: ChildProcess; writes: string[] } {
  const writes: string[] = [];
  let calls = 0;
  const child = {
    stdin: {
      write(line: string): boolean {
        calls++;
        if (
          behavior?.throwOnWrite &&
          (behavior.throwOnWriteTimes === undefined || calls <= behavior.throwOnWriteTimes)
        ) {
          throw behavior.throwOnWrite;
        }
        writes.push(line);
        return true;
      },
    },
  } as unknown as ChildProcess;
  return { child, writes };
}

/** EPIPE 形态的 stdin 同步写失败（stdin-writer.ts writeStdinLine rethrow 的错误形状）。 */
function epipeError(): Error {
  return Object.assign(new Error("write after end"), { code: "EPIPE" });
}

/** 可控的监听表：模拟 stdout pump 的 get_stateListeners（注册返回注销函数）。 */
function makeListenerRegistry() {
  const resolvers = new Map<string, (data: unknown) => void>();
  const removed: string[] = [];
  const add = (id: string, resolver: (data: unknown) => void) => {
    resolvers.set(id, resolver);
    return () => {
      if (resolvers.get(id) === resolver) resolvers.delete(id);
      removed.push(id);
    };
  };
  return { resolvers, removed, add };
}

describe("performGetStateHandshake（FR-4 单次握手）", () => {
  it("response 带 sessionFile → 立即 resolve（加速路径）", async () => {
    vi.useFakeTimers();
    try {
      const { child, writes } = makeFakeStdin();
      const reg = makeListenerRegistry();

      const promise = performGetStateHandshake(child, reg.add);
      expect(writes).toHaveLength(1); // 恰一次请求
      const sent = JSON.parse(writes[0]!) as { id: string; type: string };
      expect(sent.type).toBe("get_state");

      reg.resolvers.get(sent.id)?.({ sessionFile: "/tmp/sessions/abc.jsonl", sessionId: "sess-9" });
      await expect(promise).resolves.toEqual({
        sessionFile: "/tmp/sessions/abc.jsonl",
        sessionId: "sess-9",
      });
      // 加速 resolve 后不再发起新请求
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sendGetStateCommand 抛错（stdin EPIPE）：按「未应答」处理——立即 settle，不 reject 也不逃逸", async () => {
    // [U-A1] 抛错路径的两条后果都必须消除：① 经 promise executor 逃出 → reject；
    // ② 无界等待 → 悬挂。断言 promise resolve（非 reject）、不注册监听（无请求在途）。
    const { child } = makeFakeStdin({ throwOnWrite: epipeError() });
    const reg = makeListenerRegistry();

    await expect(performGetStateHandshake(child, reg.add)).resolves.toEqual({});
    expect(reg.resolvers.size).toBe(0); // 抛错未发出请求 → 无监听注册
  });
  // ── [quota-call-refresh §G2] additive model 提取 ──

  it("extractGetStateFields 提 modelProvider/modelId（additive；提取规则与 control-responses 同源）", () => {
    const into: Parameters<typeof extractGetStateFields>[1] = {};
    extractGetStateFields(
      { sessionFile: "/tmp/s.jsonl", sessionId: "sess-1", model: { provider: "mockllm", id: "mock-sub-a" } },
      into,
    );
    expect(into).toEqual({
      sessionFile: "/tmp/s.jsonl",
      sessionId: "sess-1",
      modelProvider: "mockllm",
      modelId: "mock-sub-a",
    });
  });

  it("extractGetStateFields 对坏形状 model 容错（非对象 / 字段非字符串 → 不提，不抛错）", () => {
    const pick = (data: unknown): Record<string, unknown> => {
      const into: Parameters<typeof extractGetStateFields>[1] = {};
      extractGetStateFields(data, into);
      return { ...into };
    };
    expect(pick({ model: "nope" })).toEqual({});
    expect(pick({ model: null })).toEqual({});
    expect(pick(null)).toEqual({});
    // 字段级容错 = 逐字段判字符串（provider 非字符串 → 只提 id）；stamp 播种侧要求
    // provider/id 双在场，半形态自然不播种（不虚构生效值）
    expect(pick({ model: { provider: 1, id: "m" } })).toEqual({ modelId: "m" });
    expect(pick({ model: { provider: "p", id: 2 } })).toEqual({ modelProvider: "p" });
    // 既有字段不受 additive 提取影响
    expect(pick({ sessionFile: "/tmp/a.jsonl", sessionId: "s" })).toEqual({
      sessionFile: "/tmp/a.jsonl",
      sessionId: "s",
    });
  });

  it("应答带 sessionFile 但无 model → 照常 settle，结果不含 model 键（stamp 不播种）", async () => {
    vi.useFakeTimers();
    try {
      const { child, writes } = makeFakeStdin();
      const reg = makeListenerRegistry();

      const promise = performGetStateHandshake(child, reg.add);
      const sent = JSON.parse(writes[0]!) as { id: string };
      reg.resolvers.get(sent.id)?.({ sessionFile: "/tmp/sessions/abc.jsonl", sessionId: "sess-9" });
      await expect(promise).resolves.toEqual({
        sessionFile: "/tmp/sessions/abc.jsonl",
        sessionId: "sess-9",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("应答带 model → 一并 resolve（settle 判据恒为 sessionFile 在场，model 不参与 settle）", async () => {
    vi.useFakeTimers();
    try {
      const { child, writes } = makeFakeStdin();
      const reg = makeListenerRegistry();

      const promise = performGetStateHandshake(child, reg.add);
      const sent = JSON.parse(writes[0]!) as { id: string };
      reg.resolvers.get(sent.id)?.({ sessionFile: "/tmp/sessions/x.jsonl", model: { provider: "p", id: "m" } });
      await expect(promise).resolves.toEqual({
        sessionFile: "/tmp/sessions/x.jsonl",
        modelProvider: "p",
        modelId: "m",
      });

      // 只有 model、缺 sessionFile → 不 settle（契约未变：继续等应答完整）
      const second = performGetStateHandshake(child, reg.add);
      const sent2 = JSON.parse(writes[1]!) as { id: string };
      reg.resolvers.get(sent2.id)?.({ model: { provider: "p", id: "m" } });
      await vi.advanceTimersByTimeAsync(10_000);
      // 仍未 settle（无超时分支）——用 race 证明 pending 态
      const settled = await Promise.race([second.then(() => "resolved"), Promise.resolve("pending")]);
      expect(settled).toBe("pending");
    } finally {
      vi.useRealTimers();
    }
  });
});
