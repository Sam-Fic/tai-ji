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
