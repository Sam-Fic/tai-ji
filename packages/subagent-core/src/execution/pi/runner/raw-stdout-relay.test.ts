import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  setHostBridgeChannel,
  type HostBridgeChannel,
} from "@zhushanwen/extension-protocol/host-bridge";
import { configureCore, resetCoreForTests } from "../../../core/host-services.ts";
import { createBridgeRawStdoutSender, createRawStdoutRelay, getSubagentModelStamp, setSubagentModelStamp, type RawStdoutSender } from "./raw-stdout-relay.ts";

const SLOT_KEY = Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY);

type Deferred = {
  promise: Promise<unknown>;
  resolve: (v?: unknown) => void;
  reject: (e: unknown) => void;
};

function makeDeferred(): Deferred {
  let resolve!: (v?: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function batchLinesOf(params: unknown): string[] {
  if (typeof params !== "object" || params === null) throw new Error("expected params object");
  const lines: unknown = Reflect.get(params, "lines");
  if (!Array.isArray(lines) || !lines.every((l) => typeof l === "string")) throw new Error("expected string[] lines");
  return lines;
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function installChannel(channel: HostBridgeChannel): void {
  setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel });
}

function makeChannel(overrides: Partial<HostBridgeChannel> & { state?: HostBridgeChannel["state"] } = {}): HostBridgeChannel {
  return {
    state: "ready",
    features: () => ["commands"],
    call: async () => ({}),
    on: () => () => {},
    registerMethod: () => () => {},
    ...overrides,
  };
}

describe("createBridgeRawStdoutSender（host-bridge 实时直连）", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, SLOT_KEY);
    resetCoreForTests();
  });

  it("串行 Promise chain 保序与背压：前批未完成不发后批，顺序与载荷精确", async () => {
    const calls: Array<{ args: unknown[]; d: Deferred }> = [];
    const call = vi.fn((...args: unknown[]): Promise<unknown> => {
      const d = makeDeferred();
      calls.push({ args, d });
      return d.promise;
    });
    installChannel(makeChannel({ call }));

    const send = createBridgeRawStdoutSender("sa-order");
    send(["batch-1"]);
    send(["batch-2a", "batch-2b"]);
    send(["batch-3"]);
    await drainMicrotasks();

    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(["subagent.raw_stdout", { subagentId: "sa-order", lines: ["batch-1"] }]);

    calls[0].d.resolve({});
    await drainMicrotasks();
    expect(calls).toHaveLength(2);
    expect(calls[1].args).toEqual(["subagent.raw_stdout", { subagentId: "sa-order", lines: ["batch-2a", "batch-2b"] }]);

    calls[1].d.resolve({});
    await drainMicrotasks();
    expect(calls).toHaveLength(3);
    expect(calls[2].args).toEqual(["subagent.raw_stdout", { subagentId: "sa-order", lines: ["batch-3"] }]);

    calls[2].d.resolve({});
    await drainMicrotasks();
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(c.args).toHaveLength(2);
  });

  it("channel 不存在 / 非 ready / 未启用 commands feature 时不抛错不发送，恢复 ready 后后续批次继续", async () => {
    const call = vi.fn(async (_method: string, _params?: unknown) => ({}));
    const send = createBridgeRawStdoutSender("sa-degraded");

    Reflect.deleteProperty(globalThis, SLOT_KEY);
    expect(() => send(["no-channel"])).not.toThrow();
    await drainMicrotasks();

    installChannel(makeChannel({ state: "connecting", call }));
    expect(() => send(["connecting"])).not.toThrow();
    installChannel(makeChannel({ state: "degraded", call }));
    send(["degraded"]);
    installChannel(makeChannel({ state: "ready", features: () => ["artifact"], call }));
    send(["no-commands-feature"]);
    await drainMicrotasks();
    expect(call).not.toHaveBeenCalled();

    installChannel(makeChannel({ state: "ready", call }));
    send(["ready-batch"]);
    await drainMicrotasks();
    // 断连期间已有降级：恢复后首个 pump 先补发降级标记帧（sticky），再发数据批
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(1, "subagent.raw_stdout", { subagentId: "sa-degraded", lines: [], degraded: true });
    expect(call).toHaveBeenNthCalledWith(2, "subagent.raw_stdout", { subagentId: "sa-degraded", lines: ["ready-batch"] });
  });

  it("channel.call 拒绝只记一次告警且吞错，绝不阻断后续批次，也不向外抛错", async () => {
    const log = vi.fn();
    configureCore({ dataRoot: () => "", log });
    let n = 0;
    const call = vi.fn(async (_method: string, _params?: unknown) => {
      n += 1;
      if (n <= 2) throw new Error("transport_closed");
      return {};
    });
    installChannel(makeChannel({ call }));

    const send = createBridgeRawStdoutSender("sa-reject");
    expect(() => {
      send(["fail-1"]);
      send(["fail-2"]);
      send(["ok-3"]);
    }).not.toThrow();
    await drainMicrotasks();

    // fail-1 拒绝后置降级 → 同一轮 pump 内顺序重试降级标记（有上界）：n=2 首次标记仍拒绝，
    // 下一次尝试（n=3）成功送达 → 再发后续数据批 fail-2 / ok-3。
    expect(call).toHaveBeenCalledTimes(5);
    expect(call).toHaveBeenNthCalledWith(1, "subagent.raw_stdout", { subagentId: "sa-reject", lines: ["fail-1"] });
    expect(call).toHaveBeenNthCalledWith(2, "subagent.raw_stdout", { subagentId: "sa-reject", lines: [], degraded: true });
    expect(call).toHaveBeenNthCalledWith(3, "subagent.raw_stdout", { subagentId: "sa-reject", lines: [], degraded: true });
    expect(call).toHaveBeenNthCalledWith(4, "subagent.raw_stdout", { subagentId: "sa-reject", lines: ["fail-2"] });
    expect(call).toHaveBeenNthCalledWith(5, "subagent.raw_stdout", { subagentId: "sa-reject", lines: ["ok-3"] });
    expect(log.mock.calls.filter((c) => c[0] === "warn")).toHaveLength(1);
  });

  it("空 lines 不发送；入参数组后续修改不影响已入队载荷副本", async () => {
    const call = vi.fn(async (_method: string, _params?: unknown) => ({}));
    installChannel(makeChannel({ call }));
    const send = createBridgeRawStdoutSender("sa-copy");

    send([]);
    const mutable = ["original"];
    send(mutable);
    mutable.push("mutated-after-send");
    await drainMicrotasks();

    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith("subagent.raw_stdout", { subagentId: "sa-copy", lines: ["original"] });
  });

  it("与 createRawStdoutRelay 组合：按行切批跨块拼接完整行，dispose 后不再产生桥调用", async () => {
    const call = vi.fn(async (_method: string, _params?: unknown) => ({}));
    installChannel(makeChannel({ call }));
    const relay = createRawStdoutRelay("sa-relay", createBridgeRawStdoutSender("sa-relay"));

    relay.tap(Buffer.from("{\"seq\":1}\n{\"seq\":"));
    relay.tap(Buffer.from("2}\n"));
    await drainMicrotasks();

    expect(call.mock.calls.map((c) => batchLinesOf(c[1]))).toEqual([
      ["{\"seq\":1}"],
      ["{\"seq\":2}"],
    ]);

    relay.dispose();
    relay.tap(Buffer.from("{\"seq\":3}\n"));
    await drainMicrotasks();
    expect(call).toHaveBeenCalledTimes(2);
  });
});

describe("send 链积压上界（P2-1：丢旧保新，批数上界非时间窗）", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, SLOT_KEY);
    resetCoreForTests();
  });

  function installHangingCall(): { call: ReturnType<typeof vi.fn>; pending: Deferred[] } {
    const pending: Deferred[] = [];
    const call = vi.fn((_method: string, _params?: unknown): Promise<unknown> => {
      const d = makeDeferred();
      pending.push(d);
      return d.promise;
    });
    installChannel(makeChannel({ call }));
    return { call, pending };
  }

  it("积压封顶 MAX=200：超限丢最旧批、最新批必达、dropped 计数与 degraded 置位", async () => {
    // 只挂第 1 批（在飞），后续 call 立即完成——积压压力全部落在 sender 队列上
    const calls: Array<unknown[]> = [];
    let firstDeferred: Deferred | undefined;
    const call = vi.fn((_method: string, _params?: unknown): Promise<unknown> => {
      calls.push([_method, _params]);
      if (calls.length === 1) {
        firstDeferred = makeDeferred();
        return firstDeferred.promise;
      }
      return Promise.resolve({});
    });
    installChannel(makeChannel({ call }));
    const send = createBridgeRawStdoutSender("sa-bound");
    expect(send.degraded?.()).toBe(false);

    // 第 1 批立即被 pump 取走（call 挂起），后续 205 批全部入队
    send(["live-0"]);
    for (let i = 1; i <= 205; i++) send([`batch-${i}`]);

    // 队列封顶 200：live-0 在飞 + 队列里是 batch-6..batch-205（最旧 5 批被丢）
    expect(call).toHaveBeenCalledTimes(1);
    expect(batchLinesOf(calls[0]![1])).toEqual(["live-0"]);
    expect(send.degraded?.()).toBe(true);

    // 放行在飞批 → pump 先补发降级标记帧，再逐批送出剩余队列（后续 call 立即完成；
    // 每批一个微任务链，循环 drain 到全部发完——calls 长度收敛即 pump 排空）
    firstDeferred!.resolve({});
    for (let guard = 0; guard < 500 && calls.length < 202; guard++) await drainMicrotasks();

    expect(calls[1]![1]).toEqual({ subagentId: "sa-bound", lines: [], degraded: true }); // 降级标记先于积压数据批
    const sentLines: string[][] = calls.map((c) => batchLinesOf(c[1]));
    expect(sentLines[2]).toEqual(["batch-6"]); // 最旧 5 批（batch-1..5）已丢
    expect(sentLines[sentLines.length - 1]).toEqual(["batch-205"]); // 最新批必达
    expect(sentLines).toHaveLength(202); // 1 在飞 + 1 标记帧 + 200 队列，无一再丢
  });

  it("onDegrade 首次置位回调一次（不随持续丢批风暴）", async () => {
    const { pending } = installHangingCall();
    const onDegrade = vi.fn();
    const send = createBridgeRawStdoutSender("sa-notify", { onDegrade });

    send(["first"]);
    for (let i = 0; i < 205; i++) send([`b-${i}`]);
    expect(onDegrade).toHaveBeenCalledTimes(1);
    for (const d of pending) d.resolve({});
    await drainMicrotasks();
    expect(onDegrade).toHaveBeenCalledTimes(1);
  });

  it("降级标记单次失败在同轮 pump 内顺序重试必达，无需后续 send 唤醒", async () => {
    let n = 0;
    const call = vi.fn(async (_method: string, _params?: unknown) => {
      n += 1;
      if (n <= 2) throw new Error("transport hiccup"); // 首批与首个标记帧各拦一次
      return {};
    });
    installChannel(makeChannel({ call }));
    const send = createBridgeRawStdoutSender("sa-marker-retry");

    send(["live-0"]);
    await send.drain?.();
    expect(call).toHaveBeenCalledTimes(4);
    expect(call).toHaveBeenNthCalledWith(1, "subagent.raw_stdout", { subagentId: "sa-marker-retry", lines: ["live-0"] });
    expect(call).toHaveBeenNthCalledWith(2, "subagent.raw_stdout", { subagentId: "sa-marker-retry", lines: [], degraded: true });
    expect(call).toHaveBeenNthCalledWith(3, "subagent.raw_stdout", { subagentId: "sa-marker-retry", lines: [], degraded: true });
    expect(call).toHaveBeenNthCalledWith(4, "subagent.raw_stdout", { subagentId: "sa-marker-retry", lines: [], end: true });
  });

  it("降级标记连续失败：单轮 pump 最多 3 次有界重试后退出不空转，sticky 保留待下轮 drain/send 再试", async () => {
    let failMarkers = true;
    let failFirstData = true;
    const markerAttempts: number[] = [];
    const deliveredBatches: string[][] = [];
    let markerCalls = 0;
    const call = vi.fn(async (_method: string, params?: unknown) => {
      const p = params as { lines: string[]; degraded?: boolean };
      if (p.degraded === true) {
        markerCalls += 1;
        markerAttempts.push(markerCalls);
        if (failMarkers) throw new Error("marker unreachable");
        return {};
      }
      if (failFirstData) {
        failFirstData = false;
        throw new Error("data hiccup");
      }
      if (p.lines.length > 0) deliveredBatches.push(p.lines);
      return {};
    });
    installChannel(makeChannel({ call }));
    const send = createBridgeRawStdoutSender("sa-marker-bounded");

    send(["first-batch"]);
    await send.drain?.();
    expect(markerAttempts).toEqual([1, 2, 3]);

    // 桥恢复 ready 后，终态 drain 唤醒新一轮 pump 把 sticky 标记补发出去（无需再 send 新数据）。
    failMarkers = false;
    await send.drain?.();
    expect(markerCalls).toBe(4);
    // 失败的数据批不补发（live 丢批由降级标记 + reload 拉齐），本轮只补发降级标记。
    expect(deliveredBatches).toEqual([]);
  });

  it("drain：桥断开导致在飞 call reject 后 pump 退出，drain 正常 resolve 不悬挂且并发 drain 共享完成通知", async () => {
    let rejectInFlight: (e: unknown) => void = () => {};
    const inFlight = new Promise<unknown>((_resolve, reject) => { rejectInFlight = reject; });
    let channelState: HostBridgeChannel["state"] = "ready";
    const call = vi.fn(() => inFlight);
    const ch = makeChannel({ state: "ready", call });
    Object.defineProperty(ch, "state", { get: () => channelState });
    installChannel(ch);

    const send = createBridgeRawStdoutSender("sa-drain-disconnect");
    send(["blocked-batch"]);
    send(["queued-batch"]);
    let resolved = false;
    const drain1 = send.drain?.().then(() => { resolved = true; });
    const drain2 = send.drain?.();
    expect(resolved).toBe(false);

    channelState = "degraded";
    rejectInFlight(new Error("transport_closed: host bridge socket closed"));
    await drain1;
    await drain2;
    expect(resolved).toBe(true);
    await expect(send.drain?.()).resolves.toBeUndefined();
  });

  it("无数据批的降级（桥未 ready 后恢复）也补发标记帧：tee 不因零数据流而漏知缺口", async () => {
    // 场景受限说明：send 空批提前返回不唤醒 pump，纯标记补发只能搭数据 send 的 pump
    // 顺带送达（timer-free 约束）；桥断连期间全部丢弃 + 恢复后无后续 send 的终局，
    // 由 run 终态 reload 兑底，不在此测试。
    const call = vi.fn(async (_method: string, _params?: unknown) => ({}));
    const send = createBridgeRawStdoutSender("sa-marker-only");

    Reflect.deleteProperty(globalThis, SLOT_KEY);
    send(["dropped-on-unavailable"]);
    await drainMicrotasks();
    expect(call).not.toHaveBeenCalled();

    installChannel(makeChannel({ call }));
    send(["after-recovery"]);
    await drainMicrotasks();
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(1, "subagent.raw_stdout", { subagentId: "sa-marker-only", lines: [], degraded: true });
    expect(call).toHaveBeenNthCalledWith(2, "subagent.raw_stdout", { subagentId: "sa-marker-only", lines: ["after-recovery"] });
  });

  it("envelope：逐帧携带 mainSessionId 与进程内已验证 model stamp（stamp 更新即时生效），drain 尾帧发 end 且排在数据批之后", async () => {
    const sent: SubagentRawStdoutPayloadShape[] = [];
    const call = vi.fn(async (_method: string, params?: unknown) => {
      sent.push(params as SubagentRawStdoutPayloadShape);
      return {};
    });
    installChannel(makeChannel({ call }));
    const subId = "sa-envelope-stamp";
    setSubagentModelStamp(subId, "prov-a/m1");
    expect(getSubagentModelStamp(subId)).toBe("prov-a/m1");
    const send = createBridgeRawStdoutSender(subId, { mainSessionId: "root-sess-1" });

    send(["l1", "l2"]);
    setSubagentModelStamp(subId, "prov-b/m2");
    send(["l3"]);
    await send.drain();

    expect(sent).toHaveLength(3);
    expect(sent[0]).toEqual({ subagentId: subId, mainSessionId: "root-sess-1", model: "prov-a/m1", lines: ["l1", "l2"] });
    expect(sent[1]).toEqual({ subagentId: subId, mainSessionId: "root-sess-1", model: "prov-b/m2", lines: ["l3"] });
    expect(sent[2]).toEqual({ subagentId: subId, mainSessionId: "root-sess-1", model: "prov-b/m2", lines: [], end: true });
  });

  it("stamp 暂缺时不丢批不丢帧（不带 model 字段照发数据批）", async () => {
    const sent: SubagentRawStdoutPayloadShape[] = [];
    const call = vi.fn(async (_method: string, params?: unknown) => {
      sent.push(params as SubagentRawStdoutPayloadShape);
      return {};
    });
    installChannel(makeChannel({ call }));
    const subId = "sa-unseeded-stamp";
    const send = createBridgeRawStdoutSender(subId, { mainSessionId: "root-sess-2" });
    send(["early-batch"]);
    await send.drain();
    expect(sent[0]).toEqual({ subagentId: subId, mainSessionId: "root-sess-2", lines: ["early-batch"] });
    expect(sent.at(-1)).toMatchObject({ subagentId: subId, end: true });
  });
});

type SubagentRawStdoutPayloadShape = { subagentId: string; mainSessionId?: string; model?: string; lines: string[]; end?: boolean };

describe("relay 降级信号（P2-1②③：queued:false / 同步 throw / 异步 call 失败）", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, SLOT_KEY);
    resetCoreForTests();
  });

  it("send 返回 queued:false（桥未 ready）→ relay.degraded() 置位 + onDegrade 一次", () => {
    Reflect.deleteProperty(globalThis, SLOT_KEY); // 无 channel → bridge 丢批
    const onDegrade = vi.fn();
    const relay = createRawStdoutRelay("sa-queue-false", createBridgeRawStdoutSender("sa-queue-false", { onDegrade }));
    relay.tap(Buffer.from("x\n"));
    expect(relay.degraded()).toBe(true);
    expect(onDegrade).toHaveBeenCalledTimes(1);
  });

  it("自定义 sender 同步 throw → 降级置位且后续 tap 继续转发（不再永久停流）", async () => {
    const call = vi.fn(async (_method: string, _params?: unknown) => ({}));
    installChannel(makeChannel({ call }));
    let throwOnce = true;
    const flaky: RawStdoutSender = (lines) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("sync boom");
      }
      void lines;
    };
    const relay = createRawStdoutRelay("sa-throw", flaky);
    relay.tap(Buffer.from("bad\n"));
    expect(relay.degraded()).toBe(true);
    relay.tap(Buffer.from("good\n"));
    // flaky sender 不经桥（void 形态），桥 call 不被触发；降级态恒 true
    expect(call).not.toHaveBeenCalled();
    expect(relay.degraded()).toBe(true);
  });

  it("bridge call 异步拒绝 → sender.degraded() 置位 → relay.tap 轮询后可见", async () => {
    const call = vi.fn(async (_method: string, _params?: unknown) => {
      throw new Error("transport_closed");
    });
    installChannel(makeChannel({ call }));
    const relay = createRawStdoutRelay("sa-async", createBridgeRawStdoutSender("sa-async"));
    expect(relay.degraded()).toBe(false);
    relay.tap(Buffer.from("line\n"));
    await drainMicrotasks();
    // 下一块 tap 时机轮询到 sender 的异步降级态
    relay.tap(Buffer.from("line2\n"));
    expect(relay.degraded()).toBe(true);
  });
});
