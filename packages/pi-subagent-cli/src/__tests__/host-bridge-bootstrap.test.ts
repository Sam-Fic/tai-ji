import { describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { bootstrapChildHostBridge } from "../host-bridge-bootstrap.ts";
import { HOST_BRIDGE_BOOTSTRAP_COMMAND } from "@zhushanwen/extension-protocol/host-bridge";

type FakeChild = {
  child: ChildProcess;
  writes: string[];
  emitExit(): void;
};

function makeFakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const writes: string[] = [];
  const child = {
    stdin: {
      write(line: string): boolean {
        writes.push(line);
        return true;
      },
    },
    once: (event: string, cb: (...args: unknown[]) => void) => emitter.once(event, cb),
    removeListener: (event: string, cb: (...args: unknown[]) => void) => emitter.removeListener(event, cb),
    removeAllListeners: (event?: string) => emitter.removeAllListeners(event),
  } as unknown as ChildProcess;
  return { child, writes, emitExit: () => emitter.emit("exit", 1) };
}

type Listener = (id: string, resolver: (data: unknown) => void) => void;

function listenerRegistry(): { add: Listener; answer(data: unknown): void; hasListener(): boolean } {
  let resolver: ((data: unknown) => void) | undefined;
  return {
    add: (_id, r) => {
      resolver = r;
    },
    answer: (data) => resolver?.(data),
    hasListener: () => resolver !== undefined,
  };
}

const grant = {
  address: "/tmp/hb.sock",
  runtimeEpoch: "epoch",
  processInstanceId: "child-1",
  ticket: "tkt",
  rootSessionId: "main-1",
  subagentId: "sa-1",
  runId: "sa-1",
  depth: 1,
};

describe("bootstrapChildHostBridge", () => {
  it("falls back to legacy when host does not expose child bootstrap", async () => {
    const fake = makeFakeChild();
    const result = await bootstrapChildHostBridge({
      child: fake.child,
      subagentId: "sa-1",
      runId: "sa-1",
      childPid: 100,
      callbacks: {},
      addResponseListener: listenerRegistry().add,
      required: false,
    });
    expect(result).toEqual({ ok: true, bridged: false });
    expect(fake.writes).toHaveLength(0);
  });

  it("fails in required mode when host answers unsupported", async () => {
    const fake = makeFakeChild();
    const result = await bootstrapChildHostBridge({
      child: fake.child,
      subagentId: "sa-1",
      runId: "sa-1",
      childPid: 100,
      callbacks: {
        openHostBridge: async () => ({ unsupported: true }),
        bridgeReady: async () => ({ ready: true }),
      },
      addResponseListener: listenerRegistry().add,
      required: true,
    });
    expect(result.ok).toBe(false);
    expect(fake.writes).toHaveLength(0);
  });

  it("verifies the bootstrap command, writes the internal command and waits for ready", async () => {
    const fake = makeFakeChild();
    const listeners = listenerRegistry();
    let readyWaited = "";
    const pending = bootstrapChildHostBridge({
      child: fake.child,
      subagentId: "sa-1",
      runId: "sa-1",
      childPid: 100,
      callbacks: {
        openHostBridge: async () => grant,
        bridgeReady: async (p) => {
          readyWaited = p.processInstanceId;
          return { ready: true };
        },
      },
      addResponseListener: listeners.add,
      required: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(fake.writes).toHaveLength(1);
    expect(fake.writes[0]).toContain("get_commands");
    listeners.answer({ commands: [{ name: HOST_BRIDGE_BOOTSTRAP_COMMAND }] });
    const result = await pending;
    expect(result).toEqual({ ok: true, bridged: true });
    expect(readyWaited).toBe("child-1");
    const bootstrapLine = fake.writes[1] ?? "";
    expect(bootstrapLine).toContain(`/${HOST_BRIDGE_BOOTSTRAP_COMMAND} `);
  });

  it("passes openHostBridge runId and subagentId independently (grant runId decoupled from anchor)", async () => {
    const fake = makeFakeChild();
    const listeners = listenerRegistry();
    const openRequests: Array<{ subagentId: string; runId: string }> = [];
    const pending = bootstrapChildHostBridge({
      child: fake.child,
      // 锚与协议 runId 解耦注入：ctx.runId = X（wire 帧），子代理锚 = Y（续聊回合锚）
      subagentId: "sa-anchor-y",
      runId: "wire-run-x",
      childPid: 100,
      callbacks: {
        openHostBridge: async (p) => {
          openRequests.push({ subagentId: p.subagentId, runId: p.runId });
          return { ...grant, subagentId: "sa-anchor-y", runId: "wire-run-x" };
        },
        bridgeReady: async () => ({ ready: true }),
      },
      addResponseListener: listeners.add,
      required: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    listeners.answer({ commands: [{ name: HOST_BRIDGE_BOOTSTRAP_COMMAND }] });
    const result = await pending;
    expect(result).toEqual({ ok: true, bridged: true });
    expect(openRequests).toEqual([{ subagentId: "sa-anchor-y", runId: "wire-run-x" }]);
  });

  it("fails fast without writing bootstrap when the command is not registered", async () => {
    const fake = makeFakeChild();
    const listeners = listenerRegistry();
    const pending = bootstrapChildHostBridge({
      child: fake.child,
      subagentId: "sa-1",
      runId: "sa-1",
      childPid: 100,
      callbacks: {
        openHostBridge: async () => grant,
        bridgeReady: async () => ({ ready: true }),
      },
      addResponseListener: listeners.add,
      required: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    listeners.answer({ commands: [{ name: "other" }] });
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(fake.writes).toHaveLength(1);
  });

  it("settles verification failure on child exit", async () => {
    const fake = makeFakeChild();
    const listeners = listenerRegistry();
    const pending = bootstrapChildHostBridge({
      child: fake.child,
      subagentId: "sa-1",
      runId: "sa-1",
      childPid: 100,
      callbacks: {
        openHostBridge: async () => grant,
        bridgeReady: async () => ({ ready: true }),
      },
      addResponseListener: listeners.add,
      required: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    fake.emitExit();
    const result = await pending;
    expect(result.ok).toBe(false);
  });
});

describe("bootstrapChildHostBridge — MF-4② 子进程 exit 竞态（事件驱动，无 timer）", () => {
  it("bridgeReady 挂起期间子进程 exit → 竞态结算失败（required 拒发 prompt）", async () => {
    const fake = makeFakeChild();
    const listeners = listenerRegistry();
    let pending: Promise<unknown> = new Promise<unknown>(() => {});
    const bootstrap = bootstrapChildHostBridge({
      child: fake.child,
      subagentId: "sa-1",
      runId: "sa-1",
      childPid: 100,
      callbacks: {
        openHostBridge: async () => grant,
        bridgeReady: () => pending, // 永挂等待（真实 = host.lifecycle 事件结算）
      },
      addResponseListener: listeners.add,
      required: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    // 应答 verify 阶段 get_commands（命令在册）→ 进入 bridgeReady 等待
    listeners.answer({ commands: [{ name: "__taiji_host_bridge_bootstrap__" }] });
    await Promise.resolve();
    // 子进程在 bridgeReady 挂起期间 exit（真实时序：未连 socket 即死）→ race 结算
    fake.emitExit();
    const result = await bootstrap;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("child exited before bridge ready");
  });

  it("exit 后到达的 bridgeReady 结算不改变已失败结果（race 已定）", async () => {
    const fake = makeFakeChild();
    const listeners = listenerRegistry();
    let release: ((v: unknown) => void) | undefined;
    const bootstrap = bootstrapChildHostBridge({
      child: fake.child,
      subagentId: "sa-1",
      runId: "sa-1",
      childPid: 100,
      callbacks: {
        openHostBridge: async () => grant,
        bridgeReady: () => new Promise<unknown>((resolve) => {
          release = resolve;
        }),
      },
      addResponseListener: listeners.add,
      required: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    listeners.answer({ commands: [{ name: "__taiji_host_bridge_bootstrap__" }] });
    await Promise.resolve();
    fake.emitExit();
    // race 已定（失败）；迟到结算不再改变结果
    release?.({ ready: true });
    const result = await bootstrap;
    expect(result.ok).toBe(false);
  });
});
