// host-bridge-bootstrap 单测：孙 pi Host Bridge bootstrap 全链（grant 校验 → get_commands
// 前置校验 → bootstrap 命令写入 → bridgeReady 长等待 / exit 竞态结算）。
// child 用 EventEmitter + fake stdin，回调全部内存 fake，零真子进程。

import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";

import {
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  decodeBootstrapArg,
} from "@zhushanwen/extension-protocol/host-bridge";

import { bootstrapChildHostBridge, type ChildBridgeBootstrapCallbacks } from "../host-bridge-bootstrap.ts";
import { makeFakeChild, writtenFrames, type FakeChild } from "./fake-child.ts";

const fakeChild = (): FakeChild => makeFakeChild({ pid: 700 });


const GRANT = {
  address: "ws://127.0.0.1:9",
  runtimeEpoch: "epoch-1",
  processInstanceId: "pi-1",
  ticket: "tkt",
  rootSessionId: "root-s",
  subagentId: "sa-1",
  runId: "run-1",
  depth: 1,
};

function makeCallbacks(overrides: Partial<ChildBridgeBootstrapCallbacks> = {}): ChildBridgeBootstrapCallbacks {
  return {
    openHostBridge: vi.fn(async () => ({ ...GRANT })),
    bridgeReady: vi.fn(async () => ({ ready: true })),
    ...overrides,
  };
}

/** fake addResponseListener：登记表 + 按写入帧 id 手动投递应答。 */
function makeResponseTable() {
  const resolvers = new Map<string, (data: unknown) => void>();
  const addResponseListener = (id: string, resolver: (data: unknown) => void): void => {
    resolvers.set(id, resolver);
  };
  const respondToLastFrame = (child: FakeChild, data: unknown): void => {
    const frames = writtenFrames(child);
    const last = frames[frames.length - 1];
    if (last === undefined) throw new Error("no frame written");
    const id = last["id"];
    if (typeof id !== "string") throw new Error("frame has no string id");
    const resolver = resolvers.get(id);
    if (resolver === undefined) throw new Error(`no resolver for ${id}`);
    resolver(data);
  };
  return { addResponseListener, respondToLastFrame };
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const baseArgs = (child: FakeChild) => ({
  child: child as unknown as ChildProcess,
  subagentId: "sa-1",
  runId: "run-1",
  childPid: 700,
});

describe("bootstrapChildHostBridge", () => {
  it("宿主回调缺席 + required → ok:false（不发任务 prompt）", async () => {
    const result = await bootstrapChildHostBridge({
      ...baseArgs(fakeChild()),
      callbacks: {},
      addResponseListener: () => {},
      required: true,
    });
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("host does not expose child bootstrap") });
  });

  it("宿主回调缺席 + 非 required → legacy 降级 ok:true bridged:false", async () => {
    const result = await bootstrapChildHostBridge({
      ...baseArgs(fakeChild()),
      callbacks: {},
      addResponseListener: () => {},
      required: false,
    });
    expect(result).toEqual({ ok: true, bridged: false });
  });

  it("openHostBridge 抛错 → ok:false 携带原因文本", async () => {
    const result = await bootstrapChildHostBridge({
      ...baseArgs(fakeChild()),
      callbacks: makeCallbacks({
        openHostBridge: vi.fn(async () => {
          throw new Error("channel down");
        }),
      }),
      addResponseListener: () => {},
      required: true,
    });
    expect(result).toEqual({ ok: false, reason: "host/openHostBridge failed: channel down" });
  });

  it("宿主回 unsupported → required 报 ok:false；非 required 降级 bridged:false（不重试）", async () => {
    const callbacks = makeCallbacks({ openHostBridge: vi.fn(async () => ({ unsupported: true })) });
    const required = await bootstrapChildHostBridge({
      ...baseArgs(fakeChild()),
      callbacks,
      addResponseListener: () => {},
      required: true,
    });
    expect(required).toEqual({ ok: false, reason: expect.stringContaining("unsupported") });

    const legacy = await bootstrapChildHostBridge({
      ...baseArgs(fakeChild()),
      callbacks,
      addResponseListener: () => {},
      required: false,
    });
    expect(legacy).toEqual({ ok: true, bridged: false });
  });

  it("grant 形态坏（缺字段 / 非对象）→ ok:false malformed grant", async () => {
    for (const bad of [{ address: "x" }, "string-form", 42]) {
      const result = await bootstrapChildHostBridge({
        ...baseArgs(fakeChild()),
        callbacks: makeCallbacks({ openHostBridge: vi.fn(async () => bad) }),
        addResponseListener: () => {},
        required: true,
      });
      expect(result).toEqual({ ok: false, reason: expect.stringContaining("malformed grant") });
    }
  });

  it("快乐路径：get_commands 校验过 → bootstrap prompt 写入（载荷可解码）→ bridged:true", async () => {
    const child = fakeChild();
    const table = makeResponseTable();
    const bridgeReady = vi.fn(async () => ({ ready: true }));
    const promise = bootstrapChildHostBridge({
      ...baseArgs(child),
      callbacks: makeCallbacks({ bridgeReady }),
      addResponseListener: table.addResponseListener,
      required: true,
    });
    // openHostBridge 为 async——先排空微任务让 verifyBootstrapCommand 完成登记
    await drainMicrotasks();
    // get_commands 应答：命令已注册
    table.respondToLastFrame(child, { commands: [{ name: "other-cmd" }, { name: HOST_BRIDGE_BOOTSTRAP_COMMAND }] });
    const result = await promise;
    expect(result).toEqual({ ok: true, bridged: true });
    expect(bridgeReady).toHaveBeenCalledWith({ processInstanceId: GRANT.processInstanceId });

    const frames = writtenFrames(child);
    const prompt = frames.find((f) => f["type"] === "prompt");
    expect(prompt).toBeDefined();
    const message = prompt?.["message"];
    expect(typeof message).toBe("string");
    const [cmd, encoded] = (message as string).split(" ");
    expect(cmd).toBe(`/${HOST_BRIDGE_BOOTSTRAP_COMMAND}`);
    const payload = decodeBootstrapArg(encoded ?? "");
    expect(payload).toMatchObject({
      address: GRANT.address,
      runtimeEpoch: GRANT.runtimeEpoch,
      processInstanceId: GRANT.processInstanceId,
      ticket: GRANT.ticket,
      kind: "subagent",
      rootSessionId: GRANT.rootSessionId,
      subagentId: GRANT.subagentId,
      runId: GRANT.runId,
      depth: GRANT.depth,
    });
  });

  it("get_commands 应答缺 bootstrap 命令 → ok:false（绝不把 slash 文本发给 LLM）", async () => {
    const child = fakeChild();
    const table = makeResponseTable();
    const promise = bootstrapChildHostBridge({
      ...baseArgs(child),
      callbacks: makeCallbacks(),
      addResponseListener: table.addResponseListener,
      required: true,
    });
    await drainMicrotasks();
    table.respondToLastFrame(child, { commands: [{ name: "unrelated" }] });
    const result = await promise;
    expect(result).toEqual({
      ok: false,
      reason: expect.stringContaining("does not expose the host bridge bootstrap command"),
    });
    // 未写 bootstrap prompt（校验不过即止）
    expect(writtenFrames(child).some((f) => f["type"] === "prompt")).toBe(false);
  });

  it("get_commands 应答畸形（非对象 / commands 非数组）→ ok:false", async () => {
    const child = fakeChild();
    const table = makeResponseTable();
    const promise = bootstrapChildHostBridge({
      ...baseArgs(child),
      callbacks: makeCallbacks(),
      addResponseListener: table.addResponseListener,
      required: true,
    });
    await drainMicrotasks();
    table.respondToLastFrame(child, { commands: "oops" });
    expect(await promise).toEqual({ ok: false, reason: expect.any(String) });
  });

  it("child 在 get_commands 应答前 exit → ok:false（exit 竞态结算）", async () => {
    const child = fakeChild();
    const promise = bootstrapChildHostBridge({
      ...baseArgs(child),
      callbacks: makeCallbacks(),
      addResponseListener: () => {},
      required: true,
    });
    await drainMicrotasks();
    child.emit("exit", 1, null);
    expect(await promise).toEqual({ ok: false, reason: expect.stringContaining("bootstrap command") });
  });

  it("stdin 写入抛错（EPIPE 形态）→ get_commands 校验直接判 false", async () => {
    const child = fakeChild();
    if (child.stdin !== null) {
      child.stdin.write = vi.fn(() => {
        const err = new Error("write after end") as NodeJS.ErrnoException;
        err.code = "EPIPE";
        throw err;
      });
    }
    const result = await bootstrapChildHostBridge({
      ...baseArgs(child),
      callbacks: makeCallbacks(),
      addResponseListener: () => {},
      required: true,
    });
    expect(result).toEqual({ ok: false, reason: expect.stringContaining("bootstrap command") });
  });

  it("bridgeReady reject → ok:false child bridge not ready", async () => {
    const child = fakeChild();
    const table = makeResponseTable();
    const promise = bootstrapChildHostBridge({
      ...baseArgs(child),
      callbacks: makeCallbacks({
        bridgeReady: vi.fn(async () => {
          throw new Error("ready_failed from runtime");
        }),
      }),
      addResponseListener: table.addResponseListener,
      required: true,
    });
    await drainMicrotasks();
    table.respondToLastFrame(child, { commands: [{ name: HOST_BRIDGE_BOOTSTRAP_COMMAND }] });
    const result = await promise;
    expect(result).toEqual({
      ok: false,
      reason: "child bridge not ready: ready_failed from runtime",
    });
  });

  it("bridgeReady 悬挂 + child exit 先到 → exit 竞态 reject（无墙钟等待）", async () => {
    const child = fakeChild();
    const table = makeResponseTable();
    const promise = bootstrapChildHostBridge({
      ...baseArgs(child),
      callbacks: makeCallbacks({
        // 永不结算的 ready 等待（宿主侧长等待），由 exit 事实收敛
        bridgeReady: () => new Promise<never>(() => {}),
      }),
      addResponseListener: table.addResponseListener,
      required: true,
    });
    await drainMicrotasks();
    table.respondToLastFrame(child, { commands: [{ name: HOST_BRIDGE_BOOTSTRAP_COMMAND }] });
    await drainMicrotasks();
    child.emit("exit", null, "SIGKILL");
    const result = await promise;
    expect(result).toEqual({
      ok: false,
      reason: expect.stringContaining("child exited before bridge ready"),
    });
  });
});
