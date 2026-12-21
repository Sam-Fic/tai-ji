// fake-subagent-driver 单测——事件驱动假派发驱动的契约断言（零定时器 / 零 sleep）。
//
// 覆盖：dispatch 挂起与 settle / fail 按 callId 结算、pendingCallIds / calls 记录、
// waitForPending 事件驱动（多 pending / 预先挂起 / 已满足立即 resolve）、乱序结算、
// 未知 callId fail-visible、reset 语义（在途以 aborted 结算 + 记录清空 + 等待者拒绝 +
// callId 不回收）。

import { describe, expect, it } from "vitest";

import { createFakeSubagentDriver } from "./helpers/fake-subagent-driver.ts";

const okEnvelope = (value: unknown) => ({ ok: true as const, value, rawText: JSON.stringify(value) });

describe("fake-subagent-driver：dispatch / settle / fail", () => {
  it("dispatch 挂起并记录调用；settle 按 callId 解析对应信封", async () => {
    const driver = createFakeSubagentDriver();
    const first = driver.dispatch({ kind: "agent", opts: { prompt: "a" } });
    const second = driver.dispatch({ kind: "effect", name: "write-file", input: { path: "x" } });

    expect(driver.pendingCallIds).toEqual([1, 2]);
    expect(driver.calls).toEqual([
      { callId: 1, request: { kind: "agent", opts: { prompt: "a" } } },
      { callId: 2, request: { kind: "effect", name: "write-file", input: { path: "x" } } },
    ]);

    const firstEnvelope = okEnvelope({ from: "first" });
    const secondEnvelope = okEnvelope({ from: "second" });
    driver.settle(2, secondEnvelope);
    driver.settle(1, firstEnvelope);

    await expect(first).resolves.toEqual(firstEnvelope);
    await expect(second).resolves.toEqual(secondEnvelope);
    expect(driver.pendingCallIds).toEqual([]);
  });

  it("fail(callId, error) 解析为 { ok:false, error } 信封（不是 reject）", async () => {
    const driver = createFakeSubagentDriver();
    const pending = driver.dispatch({ kind: "agent", opts: { prompt: "fails" } });
    driver.fail(1, { code: "agent_failed", message: "boom" });
    await expect(pending).resolves.toEqual({ ok: false, error: { code: "agent_failed", message: "boom" } });
    expect(driver.pendingCallIds).toEqual([]);
  });

  it("未知 callId 的 settle / fail 抛错（fail-visible）", () => {
    const driver = createFakeSubagentDriver();
    expect(() => driver.settle(42, okEnvelope(1))).toThrow(/no pending dispatch for callId 42/);
    expect(() => driver.fail(42, { code: "x", message: "y" })).toThrow(/no pending dispatch for callId 42/);

    const pending = driver.dispatch({ kind: "agent", opts: {} });
    driver.settle(1, okEnvelope("done"));
    return pending.then(() => {
      expect(() => driver.settle(1, okEnvelope("again"))).toThrow(/no pending dispatch for callId 1/);
    });
  });
});

describe("fake-subagent-driver：waitForPending（事件驱动，零定时器）", () => {
  it("在途数达到 count 时 resolve（含预先挂起的等待）", async () => {
    const driver = createFakeSubagentDriver();
    let released = false;
    const waiting = driver.waitForPending(2).then(() => {
      released = true;
    });
    await Promise.resolve();
    expect(released).toBe(false);

    const first = driver.dispatch({ kind: "agent", opts: { n: 1 } });
    await Promise.resolve();
    expect(released).toBe(false);

    const second = driver.dispatch({ kind: "agent", opts: { n: 2 } });
    await waiting;
    expect(released).toBe(true);
    expect(driver.pendingCallIds).toEqual([1, 2]);

    driver.settle(1, okEnvelope("a"));
    driver.settle(2, okEnvelope("b"));
    await Promise.all([first, second]);
  });

  it("缺省 count = 1；已满足立即 resolve", async () => {
    const driver = createFakeSubagentDriver();
    await expect(driver.waitForPending(0)).resolves.toBeUndefined();

    const pending = driver.dispatch({ kind: "effect", name: "e", input: null });
    await expect(driver.waitForPending()).resolves.toBeUndefined();

    driver.settle(1, okEnvelope("ok"));
    await pending;
  });

  it("多个等待者各自按阈值 release", async () => {
    const driver = createFakeSubagentDriver();
    const order: string[] = [];
    const waitTwo = driver.waitForPending(2).then(() => {
      order.push("two");
    });
    const waitThree = driver.waitForPending(3).then(() => {
      order.push("three");
    });
    const first = driver.dispatch({ kind: "agent", opts: {} });
    const second = driver.dispatch({ kind: "agent", opts: {} });
    await waitTwo;
    expect(order).toEqual(["two"]);
    const third = driver.dispatch({ kind: "agent", opts: {} });
    await waitThree;
    expect(order).toEqual(["two", "three"]);

    driver.settle(1, okEnvelope(1));
    driver.settle(2, okEnvelope(2));
    driver.settle(3, okEnvelope(3));
    await Promise.all([first, second, third]);
  });
});

describe("fake-subagent-driver：reset 语义", () => {
  it("在途项以 aborted 信封结算、记录清空、callId 不回收", async () => {
    const driver = createFakeSubagentDriver();
    const first = driver.dispatch({ kind: "agent", opts: { prompt: "p" } });
    const second = driver.dispatch({ kind: "effect", name: "e", input: 1 });
    expect(driver.pendingCallIds).toEqual([1, 2]);

    driver.reset();

    const aborted = { ok: false, error: { code: "aborted", message: "fake driver reset" } };
    await expect(first).resolves.toEqual(aborted);
    await expect(second).resolves.toEqual(aborted);
    expect(driver.pendingCallIds).toEqual([]);
    expect(driver.calls).toEqual([]);

    const next = driver.dispatch({ kind: "agent", opts: { prompt: "new" } });
    expect(driver.pendingCallIds).toEqual([3]);
    driver.settle(3, okEnvelope("after-reset"));
    await expect(next).resolves.toEqual(okEnvelope("after-reset"));
  });

  it("reset 拒绝等待中的 waitForPending（被清空的在途项无法满足等待）", async () => {
    const driver = createFakeSubagentDriver();
    const waiting = driver.waitForPending(1);
    driver.reset();
    await expect(waiting).rejects.toThrow(/reset while waiting for pending dispatches/);
  });
});
