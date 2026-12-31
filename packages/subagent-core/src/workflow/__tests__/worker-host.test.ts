// worker-host 单测——Worker 宿主句柄的协议与生命周期契约（真实 worker_threads 线程）。
//
// 全部等待由事件驱动（worker message / exit 事件、Promise 落定），零定时器 / 零 sleep /
// 零轮询；每个用例在 finally 中 dispose 保证线程收尾（dispose 自身幂等、无判死时限）。

import { describe, expect, it } from "vitest";

import { WorkflowWorkerHost, type WorkerExitInfo } from "../sandbox/worker-host.ts";
import { createFakeSubagentDriver } from "./helpers/fake-subagent-driver.ts";
import type { StepOutcomeEnvelope } from "../domain/types.ts";
import type { WorkerOutbound, WorkerScriptContext } from "../sandbox/worker-protocol.ts";
import type { WorkerPayload } from "../sandbox/worker-script-builder.ts";

const TEST_CTX: WorkerScriptContext = {
  runId: "wf-00000000-0000-4000-8000-000000000009",
  createdAt: 1700000000000,
  workspace: "/workspace",
};

const okEnvelope = (value: unknown): StepOutcomeEnvelope => ({
  ok: true,
  value,
  rawText: JSON.stringify(value),
});

const errorEnvelope = (code: string, message: string): StepOutcomeEnvelope => ({
  ok: false,
  error: { code, message },
});

interface HostHarness { // oe-exempt:20261221:framework:测试夹具类型（单实现常态）
  host: WorkflowWorkerHost;
  messages: WorkerOutbound[];
  exitInfos: WorkerExitInfo[];
  exit: Promise<WorkerExitInfo>;
  waitFor(predicate: (messages: readonly WorkerOutbound[]) => boolean): Promise<void>;
  waitForMessage<T extends WorkerOutbound["type"]>(
    type: T,
    count?: number,
  ): Promise<Array<Extract<WorkerOutbound, { type: T }>>>;
  framesOf<T extends WorkerOutbound["type"]>(type: T): Array<Extract<WorkerOutbound, { type: T }>>;
}

interface HostOptions { // oe-exempt:20261221:framework:测试夹具类型（单实现常态）
  buildSource?: (payload: WorkerPayload) => string;
  workerData?: unknown;
  onMessage?: (host: WorkflowWorkerHost, message: WorkerOutbound, harness: HostHarness) => void;
  log?: (level: "warn" | "error", message: string, meta?: Record<string, unknown>) => void;
}

function createHarness(payload: WorkerPayload, options: HostOptions = {}): HostHarness {
  const messages: WorkerOutbound[] = [];
  const exitInfos: WorkerExitInfo[] = [];
  const waiters: Array<() => void> = [];
  let resolveExit!: (info: WorkerExitInfo) => void;
  const exit = new Promise<WorkerExitInfo>((resolve) => {
    resolveExit = resolve;
  });
  const notifyWaiters = (): void => {
    for (const waiter of [...waiters]) waiter();
  };
  const framesOf = <T extends WorkerOutbound["type"]>(type: T): Array<Extract<WorkerOutbound, { type: T }>> =>
    messages.filter((message): message is Extract<WorkerOutbound, { type: T }> => message.type === type);
  const waitFor = (predicate: (messages: readonly WorkerOutbound[]) => boolean): Promise<void> => {
    if (predicate(messages)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = (): void => {
        if (!predicate(messages)) return;
        const position = waiters.indexOf(check);
        if (position >= 0) waiters.splice(position, 1);
        resolve();
      };
      waiters.push(check);
    });
  };
  const waitForMessage = <T extends WorkerOutbound["type"]>(
    type: T,
    count = 1,
  ): Promise<Array<Extract<WorkerOutbound, { type: T }>>> =>
    waitFor((current) => current.filter((message) => message.type === type).length >= count).then(() =>
      framesOf(type),
    );

  let host: WorkflowWorkerHost;
  const harness: HostHarness = {
    get host(): WorkflowWorkerHost {
      return host;
    },
    messages,
    exitInfos,
    exit,
    waitFor,
    waitForMessage,
    framesOf,
  };
  host = new WorkflowWorkerHost({
    payload,
    ...(options.buildSource !== undefined ? { buildSource: options.buildSource } : {}),
    ...(options.workerData !== undefined ? { workerData: options.workerData } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    onMessage: (message) => {
      messages.push(message);
      notifyWaiters();
      options.onMessage?.(host, message, harness);
    },
    onExit: (info) => {
      exitInfos.push(info);
      resolveExit(info);
      notifyWaiters();
    },
  });
  return harness;
}

const payloadOf = (scriptSource: string): WorkerPayload => ({
  scriptSource,
  args: {},
  ctx: TEST_CTX,
});

async function runToExit(
  payload: WorkerPayload,
  options: HostOptions = {},
): Promise<{ harness: HostHarness; exit: WorkerExitInfo }> {
  const harness = createHarness(payload, options);
  harness.host.start();
  try {
    const exit = await harness.exit;
    return { harness, exit };
  } finally {
    await harness.host.dispose();
  }
}

describe("worker-host：start 幂等与正常退出", () => {
  it("start 重复调用只跑一份脚本，onExit 恰好上报一次", async () => {
    const harness = createHarness(payloadOf('phase("only"); return "done";'));
    harness.host.start();
    harness.host.start();
    harness.host.start();
    try {
      const exit = await harness.exit;
      expect(exit.exitCode).toBe(0);
      expect(exit.error).toBeUndefined();
      expect(harness.host.isExited).toBe(true);
      expect(harness.framesOf("phase")).toHaveLength(1);
      expect(harness.framesOf("return")).toHaveLength(1);
      expect(harness.exitInfos).toHaveLength(1);
    } finally {
      await harness.host.dispose();
    }
  });

  it("正常 return 后 worker 自行退出仍上报 exit 事实（exitCode 0）", async () => {
    const { harness, exit } = await runToExit(payloadOf('return "finished";'));
    const frame = harness.framesOf("return")[0];
    expect(frame?.value).toBe("finished");
    expect(exit).toEqual({ exitCode: 0 });
    expect(harness.exitInfos).toHaveLength(1);
  });
});

describe("worker-host：协议帧（phase / log / call / call-result / return）", () => {
  it("phase / log 透传，call 帧带当前 phase，call-result 信封原样交回脚本", async () => {
    const script = `
      phase("collect");
      log("working", 1);
      const first = await agent({ prompt: "a", name: "n" });
      phase("finish");
      const second = await effect("write-file", { path: "x" });
      return { first, second };
    `;
    const envelopes = new Map<number, StepOutcomeEnvelope>();
    const { harness } = await runToExit(payloadOf(script), {
      onMessage: (host, message) => {
        if (message.type !== "call") return;
        const envelope = message.kind === "agent" ? okEnvelope({ step: 1 }) : errorEnvelope("effect_failed", "boom");
        envelopes.set(message.callId, envelope);
        host.postCallResult(message.callId, envelope);
      },
    });

    const types = harness.messages.map((message) => message.type);
    expect(types).toEqual(["phase", "log", "call", "phase", "call", "return"]);

    expect(harness.framesOf("phase").map((frame) => frame.name)).toEqual(["collect", "finish"]);
    const logFrame = harness.framesOf("log")[0];
    expect(logFrame).toEqual({ type: "log", level: "log", message: "working 1" });

    const calls = harness.framesOf("call");
    // dispatchChain = 真实 worker 捕获的调用点帧链（脚本相对坐标，真机探针 e2e-align 实证）
    // ——按字段断言；链的具体数值由 dag/dispatch-frames 单测锚定，此处只锚「存在且非空」。
    expect(calls[0]).toMatchObject({
      type: "call",
      callId: 1,
      kind: "agent",
      opts: { prompt: "a", name: "n" },
      phase: "collect",
      causedByCallIds: [],
    });
    expect(calls[0]?.dispatchChain?.length ?? 0).toBeGreaterThan(0);
    expect(calls[1]).toMatchObject({
      type: "call",
      callId: 2,
      kind: "effect",
      name: "write-file",
      input: { path: "x" },
      phase: "finish",
      causedByCallIds: [1],
    });
    expect(calls[1]?.dispatchChain?.length ?? 0).toBeGreaterThan(0);

    const returned = harness.framesOf("return")[0]?.value as { first: StepOutcomeEnvelope; second: StepOutcomeEnvelope };
    expect(returned.first).toEqual(envelopes.get(1));
    expect(returned.second).toEqual(envelopes.get(2));
    expect(returned.second).toEqual(errorEnvelope("effect_failed", "boom"));
  });

  it("并发 call 乱序结算：结果按 callId 对应到各自调用", async () => {
    const script = `
      const [a, b] = await Promise.all([agent({ prompt: "first" }), effect("e", { n: 2 })]);
      return { a, b };
    `;
    const harness = createHarness(payloadOf(script));
    harness.host.start();
    try {
      const calls = await harness.waitForMessage("call", 2);
      const firstCall = calls[0];
      const secondCall = calls[1];
      expect(firstCall?.kind).toBe("agent");
      expect(secondCall?.kind).toBe("effect");
      const firstEnvelope = okEnvelope({ forCallId: firstCall?.callId });
      const secondEnvelope = okEnvelope({ forCallId: secondCall?.callId });
      // 故意倒序结算（后发先回）。
      harness.host.postCallResult(secondCall?.callId ?? -1, secondEnvelope);
      harness.host.postCallResult(firstCall?.callId ?? -1, firstEnvelope);
      await harness.exit;
      const returned = harness.framesOf("return")[0]?.value as { a: StepOutcomeEnvelope; b: StepOutcomeEnvelope };
      expect(returned.a).toEqual(firstEnvelope);
      expect(returned.b).toEqual(secondEnvelope);
    } finally {
      await harness.host.dispose();
    }
  });

  it("workerData 覆盖缝：缺省传 { args, ctx }，覆盖值优先", async () => {
    const payload: WorkerPayload = { scriptSource: "return $ARGS.v;", args: { v: 1 }, ctx: TEST_CTX };
    const { harness } = await runToExit(payload, { workerData: { args: { v: 2 }, ctx: TEST_CTX } });
    expect(harness.framesOf("return")[0]?.value).toBe(2);
  });
});

describe("worker-host：脚本异常与线程异常", () => {
  it("脚本 throw → error 帧 script_threw（非 Error 值同样可读）", async () => {
    const { harness } = await runToExit(payloadOf('throw "plain-string";'));
    const error = harness.framesOf("error")[0];
    expect(error?.code).toBe("script_threw");
    expect(error?.message).toBe("plain-string");
    expect(harness.framesOf("return")).toHaveLength(0);
  });

  it("脚本语法错误 → 线程 error 事件随 onExit 上报（exitCode 1）", async () => {
    const { harness, exit } = await runToExit(payloadOf("const = ;"));
    expect(exit.exitCode).toBe(1);
    expect(typeof exit.error).toBe("string");
    expect(exit.error?.length ?? 0).toBeGreaterThan(0);
    expect(harness.exitInfos).toHaveLength(1);
    expect(harness.framesOf("return")).toHaveLength(0);
  });

  it("脚本异步未捕获异常 → 线程 error 事件随 onExit 上报", async () => {
    const script = `
      setTimeout(() => { throw new Error("async-boom"); }, 0);
      await new Promise(() => {});
    `;
    const { exit } = await runToExit(payloadOf(script));
    expect(exit.exitCode).toBe(1);
    expect(exit.error).toContain("async-boom");
  });

  it("日志与错误大字符串（5000 字符）原样不截断", async () => {
    const longLog = "a".repeat(5000);
    const longError = "b".repeat(5000);
    const { harness } = await runToExit(payloadOf(`log(${JSON.stringify(longLog)}); throw new Error(${JSON.stringify(longError)});`));
    expect(harness.framesOf("log")[0]?.message).toBe(longLog);
    expect(harness.framesOf("error")[0]?.message).toBe(longError);
  });
});

describe("worker-host：abort 契约（在途 call 由 host 以 call-aborted 结算）", () => {
  it("abort 使在途 call 以 aborted 信封上报，signal.aborted 为真，postCallResult 被忽略", async () => {
    const script = `
      const env = await agent({ prompt: "slow" });
      return { env, aborted: signal.aborted, reason: signal.reason };
    `;
    const { harness } = await runToExit(payloadOf(script), {
      onMessage: (host, message) => {
        if (message.type !== "call") return;
        host.abort("user_stop");
        // abort 之后的迟到结算必须被忽略（worker 侧已自行以 aborted 结算）。
        host.postCallResult(message.callId, okEnvelope("late-result"));
      },
    });
    const call = harness.framesOf("call")[0];
    const abortedFrame = harness.framesOf("call-aborted")[0];
    expect(abortedFrame).toEqual({
      type: "call-aborted",
      callId: call?.callId,
      envelope: { ok: false, error: { code: "aborted", message: "user_stop" } },
    });
    const returned = harness.framesOf("return")[0]?.value as {
      env: StepOutcomeEnvelope;
      aborted: boolean;
      reason: unknown;
    };
    expect(returned.env).toEqual({ ok: false, error: { code: "aborted", message: "user_stop" } });
    expect(returned.aborted).toBe(true);
    expect(returned.reason).toBe("user_stop");
  });

  it("abort 结算全部在途 call（含 abort 后迟到的 call 帧立即结算）", async () => {
    const script = `
      const [a, b] = await Promise.all([agent({ prompt: "1" }), agent({ prompt: "2" })]);
      return { a, b };
    `;
    const { harness } = await runToExit(payloadOf(script), {
      onMessage: (host, message) => {
        if (message.type === "call") host.abort("stop-all");
      },
    });
    // 第一个 call 帧进入在途集合并被 onMessage 看到（触发 abort）；第二个帧在 aborting 后到达，
    // 不再作为 call 帧转发，直接以 call-aborted 结算（下游同样不必等待）。
    const calls = harness.framesOf("call");
    const abortedFrames = harness.framesOf("call-aborted");
    expect(calls.map((call) => call.callId)).toEqual([1]);
    expect(abortedFrames).toHaveLength(2);
    expect(abortedFrames.map((frame) => frame.callId).sort((left, right) => left - right)).toEqual([1, 2]);
    for (const frame of abortedFrames) {
      expect(frame.envelope).toEqual({ ok: false, error: { code: "aborted", message: "stop-all" } });
    }
    const returned = harness.framesOf("return")[0]?.value as { a: StepOutcomeEnvelope; b: StepOutcomeEnvelope };
    expect(returned.a).toEqual({ ok: false, error: { code: "aborted", message: "stop-all" } });
    expect(returned.b).toEqual({ ok: false, error: { code: "aborted", message: "stop-all" } });
  });
});

describe("worker-host：dispose 契约", () => {
  it("dispose 幂等（同一 promise）、terminate 一次、之后不再 onMessage、onExit 恰好一次", async () => {
    const harness = createHarness(payloadOf('phase("hanging"); await new Promise(() => {});'));
    harness.host.start();
    try {
      await harness.waitForMessage("phase");
      const firstDispose = harness.host.dispose();
      const secondDispose = harness.host.dispose();
      expect(secondDispose).toBe(firstDispose);
      await firstDispose;
      expect(harness.host.isExited).toBe(true);
      expect(harness.exitInfos).toHaveLength(1);

      const messageCount = harness.messages.length;
      harness.host.postCallResult(1, okEnvelope("late"));
      harness.host.abort("late-abort");
      harness.host.start();
      await Promise.resolve();
      expect(harness.messages.length).toBe(messageCount);
      expect(harness.exitInfos).toHaveLength(1);
      await expect(harness.host.dispose()).resolves.toBeUndefined();
      expect(harness.exitInfos).toHaveLength(1);
    } finally {
      await harness.host.dispose();
    }
  });
});

describe("worker-host：畸形帧字段守卫（causedByCallIds / dispatchChain 丢弃 + warn）", () => {
  it("畸形 causedByCallIds / dispatchChain 整字段丢弃并补 warn 日志；合法 dispatchChain 原值透传", async () => {
    const warns: Array<{ level: string; message: string }> = [];
    const harness = createHarness(payloadOf("return 1;"), {
      buildSource: (payload) => `
        const { parentPort } = require("node:worker_threads");
        parentPort.on("message", () => {});
        parentPort.postMessage({
          type: "call",
          callId: 1,
          kind: "agent",
          opts: { prompt: "p", name: "n" },
          causedByCallIds: "not-an-array",
          dispatchChain: [{ line: 0, column: "x" }],
        });
        parentPort.postMessage({
          type: "call",
          callId: 2,
          kind: "effect",
          name: "git.exec",
          input: {},
          dispatchChain: [{ line: 3, column: 17 }, { line: 12, column: 5 }],
        });
        parentPort.close();
      `,
      log: (level, message) => {
        warns.push({ level, message });
      },
    });
    harness.host.start();
    const exit = await harness.exit;
    expect(exit.exitCode).toBe(0);
    const calls = harness.framesOf("call");
    expect(calls).toHaveLength(2);
    // 畸形字段整字段丢弃（不半放行错位坐标）
    expect(calls[0]).not.toHaveProperty("causedByCallIds");
    expect(calls[0]).not.toHaveProperty("dispatchChain");
    // 合法链原值透传（内→外）
    expect(calls[1]?.dispatchChain).toEqual([
      { line: 3, column: 17 },
      { line: 12, column: 5 },
    ]);
    // 静默丢弃补 warn（两字段各一条）
    expect(warns.filter((w) => w.message.includes("causedByCallIds malformed"))).toHaveLength(1);
    expect(warns.filter((w) => w.message.includes("dispatchChain malformed"))).toHaveLength(1);
  });
});

describe("worker-host：出站形态守卫（buildSource 注入缝）", () => {
  it("非协议帧静默丢弃，合法帧透传", async () => {
    const customSource = `
      const { parentPort } = require("node:worker_threads");
      parentPort.postMessage(null);
      parentPort.postMessage({ type: "unknown-frame" });
      parentPort.postMessage({ type: "phase" });
      parentPort.postMessage({ type: "phase", name: "ok" });
      parentPort.postMessage({ type: "log", level: "warn", message: "m" });
      parentPort.postMessage({ type: "call", callId: "bad", kind: "agent" });
      parentPort.postMessage({ type: "call", callId: 1, kind: "effect", name: 7 });
      parentPort.postMessage({ type: "call-aborted", callId: 1, envelope: { ok: false } });
      parentPort.postMessage({ type: "return", value: { done: true } });
    `;
    const payload = payloadOf("return 'unused';");
    const harness = createHarness(payload, { buildSource: () => customSource });
    harness.host.start();
    try {
      await harness.exit;
      expect(harness.messages).toEqual([
        { type: "phase", name: "ok" },
        { type: "log", level: "warn", message: "m" },
        { type: "return", value: { done: true } },
      ]);
    } finally {
      await harness.host.dispose();
    }
  });
});

// ---- 以下为原 fake-subagent-driver.test.ts：事件驱动假派发驱动契约 ----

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
