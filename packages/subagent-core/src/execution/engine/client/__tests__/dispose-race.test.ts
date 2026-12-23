// dispose-race.test.ts
//
// 纯 mock 单测（零真实子进程 / 零真实 fs / 零定时器）：
// 1. EngineClient.dispose 不可逆：在途 connect 成功或失败都不得把 state 覆写回 ready / unavailable / exited，
//    dispose 完成后 state === "disposed" 且 disposed === true，markUnavailable 与 assertConnectable 一致；
// 2. LocalEngineTransport：open 挂起在 resolveEngineNodeLaunch 时调 close → 不再 spawn；
//    spawn 后复检 closed（含 spawn 桩同步重入 close）→ 立即 killProcessTree + 清 child 引用与监听；
// 3. killLeakedChild 在 intentionalKill=true 但 transport 已 close 且 child 仍活（exitCode === null）时补杀不留孤儿。

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { killProcessTreeSpy, resolveLaunchMock, registerPidfileMock } = vi.hoisted(() => ({
  killProcessTreeSpy: vi.fn(),
  resolveLaunchMock: vi.fn(),
  registerPidfileMock: vi.fn(() => "/virtual/pidfile"),
}));

vi.mock("../reaper.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../reaper.ts")>();
  return { ...actual, killProcessTree: (...args: unknown[]) => killProcessTreeSpy(...(args as [])) };
});

vi.mock("../pid-file.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pid-file.ts")>();
  return {
    ...actual,
    registerEnginePidfile: registerPidfileMock,
    removePidfile: vi.fn(),
    sweepEnginePidfiles: vi.fn(() => ({ killed: [], removed: [] })),
  };
});

vi.mock("@zhushanwen/subagent-engine-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zhushanwen/subagent-engine-sdk")>();
  return {
    ...actual,
    resolveEngineNodeLaunch: (...args: unknown[]) => resolveLaunchMock(...(args as [])),
  };
});

import { EngineClient } from "../engine-client.ts";
import { LocalEngineTransport } from "../transport/local.ts";
import type { EngineLaunchSpec, EngineTransport } from "../transport/types.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeChild extends EventEmitter {
  readonly pid = 987_654_321;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
}

function makeSpec(): EngineLaunchSpec {
  return {
    engineId: "fake",
    entryPath: "/virtual/engine.mjs",
    args: [],
    cwd: "/virtual",
    envPrefixes: [],
    mainSessionId: "",
  };
}

function makeLocalTransport(overrides: Partial<ConstructorParameters<typeof LocalEngineTransport>[0]> = {}) {
  return new LocalEngineTransport({
    engineId: "fake",
    dataDir: "/virtual/engine-data",
    hostKind: "test",
    baseEnv: {},
    engineCmdlineMatcher: () => false,
    ...overrides,
  });
}

beforeEach(() => {
  killProcessTreeSpy.mockReset();
  registerPidfileMock.mockClear();
  resolveLaunchMock.mockReset();
  resolveLaunchMock.mockResolvedValue({ command: "node", args: ["/virtual/engine.mjs"], electronRunAsNode: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LocalEngineTransport.close 与 open 竞态", () => {
  it("open 挂起在 launch resolve 时调 close，随后 resolve → 不 spawn、不写 pidfile、直接抛错", async () => {
    const launchGate = deferred<{ command: string; args: string[]; electronRunAsNode: boolean }>();
    resolveLaunchMock.mockReturnValueOnce(launchGate.promise);
    const spawnSpy = vi.fn(() => new FakeChild() as unknown as ChildProcess);
    const transport = makeLocalTransport({ spawnChildProcess: spawnSpy });

    const openPromise = transport.open(makeSpec());
    await transport.close("close while resolving launch");
    launchGate.resolve({ command: "node", args: ["/virtual/engine.mjs"], electronRunAsNode: false });

    await expect(openPromise).rejects.toThrow(/closed while resolving launch/);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(registerPidfileMock).not.toHaveBeenCalled();
    expect(transport.pid).toBeUndefined();
  });

  it("spawn 时已 closed（spawn 桩同步重入 close）→ 立即杀 child、清引用与监听、不写 pidfile 再抛错", async () => {
    const child = new FakeChild();
    let transport!: LocalEngineTransport;
    const spawnSpy = vi.fn(() => {
      void transport.close("reentrant close inside spawn");
      return child as unknown as ChildProcess;
    });
    transport = makeLocalTransport({ spawnChildProcess: spawnSpy });

    await expect(transport.open(makeSpec())).rejects.toThrow(/closed during open/);

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(killProcessTreeSpy).toHaveBeenCalledTimes(1);
    expect(killProcessTreeSpy).toHaveBeenCalledWith(
      child.pid,
      expect.stringContaining("closed during open"),
      { engineId: "fake" },
    );
    expect(transport.pid).toBeUndefined();
    expect((transport as unknown as { child: ChildProcess | undefined }).child).toBeUndefined();
    expect(child.eventNames()).toHaveLength(0);
    expect(child.stdout.listenerCount("data")).toBe(0);
    expect(registerPidfileMock).not.toHaveBeenCalled();
  });

  it("killLeakedChild：intentionalKill=true 且已 close 但 child 仍活（exitCode=null）时不跳过组杀", async () => {
    const child = new FakeChild();
    const transport = makeLocalTransport({
      spawnChildProcess: () => child as unknown as ChildProcess,
    });
    await transport.open(makeSpec());
    expect(transport.pid).toBe(child.pid);

    await transport.close("normal close");
    expect(killProcessTreeSpy).toHaveBeenCalledTimes(1); // close 首发组杀，child 尚未退出
    killProcessTreeSpy.mockClear();

    transport.killLeakedChild("teardown leaked child");
    expect(killProcessTreeSpy).toHaveBeenCalledTimes(1);
    expect(killProcessTreeSpy).toHaveBeenCalledWith(
      child.pid,
      "teardown leaked child",
      { engineId: "fake" },
    );
    expect(transport.pid).toBeUndefined();
    expect(child.eventNames()).toHaveLength(0);
  });
});

function makeFakeTransport(closeGate?: Promise<void>): EngineTransport {
  return {
    open: vi.fn(async () => ({})),
    writeFrame: vi.fn(() => true),
    onFrame: vi.fn(),
    onExit: vi.fn(),
    close: vi.fn(async () => {
      if (closeGate !== undefined) await closeGate;
    }),
  };
}

function makeClientWithTransport(transport: EngineTransport): EngineClient {
  class TestEngineClient extends EngineClient {
    protected override resolveTransport(): EngineTransport {
      return transport;
    }
  }
  return new TestEngineClient({
    engineId: "fake",
    command: "/virtual/engine.mjs",
    args: [],
    hostKind: "test",
    dataDir: "/virtual/engine-data",
    envPrefixes: [],
  });
}

describe("EngineClient.dispose 不可逆与在途 connect 竞态", () => {
  it("在途 connect 挂起时 dispose：connect 随后成功也不覆写 ready，dispose 后 state=disposed 且 disposed=true", async () => {
    const transport = makeFakeTransport();
    const client = makeClientWithTransport(transport);
    const initGate = deferred();
    (client as unknown as { spawnAndInitialize: () => Promise<void> }).spawnAndInitialize = () => initGate.promise;

    const connectOutcome = client.ensureConnected().then(
      () => "resolved" as const,
      (err: unknown) => err,
    );
    expect(client.currentState).toBe("connecting");

    await client.dispose();
    expect(client.currentState).toBe("disposed");

    initGate.resolve();
    const outcome = await connectOutcome;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain("is disposed");
    expect(client.currentState).toBe("disposed");
    expect((client as unknown as { disposed: boolean }).disposed).toBe(true);

    expect(() => (client as unknown as { assertConnectable: () => void }).assertConnectable()).toThrow(/is disposed/);
    (client as unknown as { markUnavailable: (e: Error) => void }).markUnavailable(new Error("late failure"));
    expect(client.currentState).toBe("disposed");

    // dispose 幂等（disposeRequested 已置位直接返回）
    await client.dispose();
    expect(client.currentState).toBe("disposed");
  });

  it("在途 connect 失败：catch 里也不把 state 覆写为 unavailable，抛 dispose 错给调用方", async () => {
    const transport = makeFakeTransport();
    const client = makeClientWithTransport(transport);
    const initGate = deferred();
    (client as unknown as { spawnAndInitialize: () => Promise<void> }).spawnAndInitialize = () => initGate.promise;

    const connectOutcome = client.ensureConnected().then(
      () => "resolved" as const,
      (err: unknown) => err,
    );
    await client.dispose();
    initGate.reject(new Error("handshake failed late"));

    const outcome = await connectOutcome;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain("is disposed");
    expect(client.currentState).toBe("disposed");
    expect((client as unknown as { disposed: boolean }).disposed).toBe(true);
  });

  it("dispose 尚未 await killAll 完时在途 connect 先失败：catch 同样强制收敛为 disposed 而非 exited/unavailable", async () => {
    const closeGate = deferred();
    const transport = makeFakeTransport(closeGate.promise);
    const client = makeClientWithTransport(transport);
    const initGate = deferred();
    (client as unknown as { spawnAndInitialize: () => Promise<void> }).spawnAndInitialize = () => initGate.promise;

    const connectOutcome = client.ensureConnected().then(
      () => "resolved" as const,
      (err: unknown) => err,
    );
    const disposePromise = client.dispose();
    initGate.reject(new Error("connect failed during dispose"));
    await Promise.resolve();
    expect(client.currentState).not.toBe("unavailable");
    closeGate.resolve();
    await disposePromise;

    await connectOutcome;
    expect(client.currentState).toBe("disposed");
    expect((client as unknown as { disposed: boolean }).disposed).toBe(true);
  });

  it("disposeRequested 置位即视为已 dispose（connectOnce 入口 fail-fast，不进入 connecting）", async () => {
    const transport = makeFakeTransport();
    const client = makeClientWithTransport(transport);
    (client as unknown as { disposeRequested: boolean }).disposeRequested = true;

    await expect(client.ensureConnected()).rejects.toThrow(/is disposed/);
    expect(client.currentState).toBe("idle");

    (client as unknown as { state: string }).state = "ready";
    (client as unknown as { markUnavailable: (e: Error) => void }).markUnavailable(new Error("late transport error"));
    expect(client.currentState).toBe("ready");
  });
});
