// src/execution/__tests__/stream-sink-retirement.test.ts
//
// widget 私货通道退役步骤 2（E 方案 §6.3）测试，两层：
//   判定层：createBackgroundStream 真实函数（vi.importActual 绕过文件级 mock）——
//   gui+control 激活不创建；tui / 非托管 / headless 原样创建；sink=null 恒降级。
//   接线层：SubagentService.execute（background → kickOffChatRound 同步段）透传
//   mode/streamSink 给工厂——mode 传错 = 判定失效，故接线点必须锁定。
//
// spawn 层 mock（FakeChild），与 nested-visibility-env-propagation.test.ts 同模式。

import type { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── mock modules ──

vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  class FakeChild extends EventEmitter {
    pid = 12345;
    stdout = new PassThrough();
    stdin = new PassThrough();
    stderr = new PassThrough();
    killed = false;
    killSignal: string | undefined;
    kill(sig?: string): boolean {
      this.killed = true;
      this.killSignal = sig;
      return true;
    }
  }

  return {
    spawn: vi.fn(() => new FakeChild()),
    execFile: vi.fn(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout?: string, stderr?: string) => void,
      ) => cb(new Error("execFile not configured in this test")),
    ),
  };
});

vi.mock("node:fs", async () => {
  const actual = await import("node:fs");
  // 真实 fs 全量展开 + 五个同步写/探测函数覆写：只给五个会让其它 fs 调用
  // （如全局配置读取的 readFileSync）在 mock 下抛「No export is defined」。
  const realExports: Record<string, unknown> = { ...actual };
  delete realExports["default"];
  const syncMocks = () => ({
    mkdirSync: vi.fn(),
    existsSync: vi.fn(() => false),
    appendFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    readdirSync: vi.fn(() => []),
  });
  return {
    ...realExports,
    ...syncMocks(),
    default: { ...actual, ...syncMocks() },
    promises: actual.promises,
  };
});

// 接线层观测点：工厂调用记录（参数透传断言用）。返回 stub 形状满足消费方
// （session-runner onDelta / subagent-service dispose）。判定层走 vi.importActual。
vi.mock("../assembly/stream-sink.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../assembly/stream-sink.ts")>();
  return {
    ...actual,
    createBackgroundStream: vi.fn((subagentId: string) => ({
      onDelta: () => {},
      dispose: () => {},
      subagentId,
    })),
  };
});

vi.mock("../persistence/alive-store.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../persistence/alive-store.ts")>();
  return {
    ...actual,
    writeAliveMarker: vi.fn(),
    removeAliveMarker: vi.fn(),
  };
});

vi.mock("../persistence/state-marker.ts", () => ({
  STATE_SIDECAR_EXT: ".state",
}));

vi.mock("../persistence/manifest-store.ts", () => {
  class FakeManifestStore {
    writeManifest = vi.fn(async () => {});
    readManifest = vi.fn(async () => null);
    listAllSync = vi.fn(() => []);
    sweepTmpFiles = vi.fn(async () => 0);
  }
  return {
    ManifestStore: vi.fn(function (_recordsDir: string) { return new FakeManifestStore(); }),
    // [sessionFile 发起即已知] createRegisteredRecord 创建期即把锚随 created 事件落盘 →
    // reportSessionTransition 物化 anchored manifest（materializeBoundRecordManifest）
    // 写侧被调用（本测试只观察 stream 工厂入参）。
    materializeBoundRecordManifest: vi.fn(() => false),
    withEventsWatermark: vi.fn((_dir: string, manifest: unknown) => manifest),
    MANIFEST_INDENT_SPACES: 2,
  };
});

import { spawn } from "node:child_process";

import { ModelConfigService } from "../assembly/model-config-service.ts";

import { SubagentService } from "../subagent-service.ts";
import { createBackgroundStream } from "../assembly/stream-sink.ts";
import {
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  setHostBridgeChannel,
  type HostBridgeChannel,
} from "@zhushanwen/extension-protocol/host-bridge";
import type { ExtensionMode } from "../assembly/host-mode.ts";
import { CTX_MODEL as ctxModel, emptyRegistry } from "./helpers/model-registry-mock.ts";
import { makePi } from "./helpers/pi-mock.ts";

const mockSpawn = vi.mocked(spawn);
const mockCreateStream = vi.mocked(createBackgroundStream);

interface FakeChild {
  pid: number;
  stdout: PassThrough;
  emit(event: string, ...args: unknown[]): boolean;
}

const CONTROL_ENV_KEYS = ["", ""] as const;


const CONTROL_ON: Record<string, string> = {};

function lastSpawnedChild(): FakeChild {
  const result = mockSpawn.mock.results.at(-1);
  if (!result) throw new Error("spawn was not called yet");
  return result.value as FakeChild;
}

function setupService(mode: ExtensionMode | undefined, sessionId = "retire-it"): SubagentService {
  const agentDir = "/tmp/stream-retire-it";
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  modelService.initModel({
    modelRegistry: emptyRegistry(),
    sessionId,
    ctxModel,
  });
  const service = new SubagentService({
    cwd: agentDir,
    modelService,
    getMainSessionFile: () => "/mock/main-session.jsonl",
  });
  service.initSession({
    pi: makePi(),
    sessionId,
    mode,
    streamSink: { setWidget: vi.fn() },
  });
  return service;
}

/** 等 kickOffChatRound 的 detached 轮次执行走到 spawn（stream 创建先于此）。 */
async function waitForSpawnCall(): Promise<void> {
  const baseline = mockSpawn.mock.calls.length;
  const deadline = Date.now() + 2000;
  while (mockSpawn.mock.calls.length <= baseline) {
    if (Date.now() > deadline) throw new Error("spawn was not called within 2000ms");
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function executeBackground(service: SubagentService): Promise<void> {
  await service.execute({ task: "retire test", slug: "test", ctxModel });
  await waitForSpawnCall();
  // 推进 detached runSpawn 收尾（FakeChild close），防句柄悬挂干扰后续用例
  lastSpawnedChild().emit("close", 0);
}

// ── 判定层：createBackgroundStream 真实函数（vi.importActual 绕过文件级 mock）──

describe("退役步骤 2 判定层：createBackgroundStream（widget 抑制绑定 bridge 实时流可用事实）", () => {
  const sink = { setWidget: vi.fn() };

  it("gui（mode=rpc）+ bridge raw stdout 可用 → 不创建（tee 供数，widget 私货停发）", async () => {
    const actual = await vi.importActual<typeof import("../assembly/stream-sink.ts")>("../assembly/stream-sink.ts");
    expect(actual.createBackgroundStream("rec-1", sink, "rpc", true)).toBeUndefined();
  });

  it("非托管 / 无 bridge 通道的 rpc 仍创建流（bridge 不可用时 widget 兜底，双通道不再全失）", async () => {
    const actual = await vi.importActual<typeof import("../assembly/stream-sink.ts")>("../assembly/stream-sink.ts");
    const stream = actual.createBackgroundStream("rec-nonmanaged-rpc", sink, "rpc", false);
    expect(stream).toBeInstanceOf(actual.SubagentStream);
    stream?.dispose();
  });

  it("tui（mode=tui）+ bridge 可用 → 原样创建（TUI widget 行是终端用户的实时预览）", async () => {
    const actual = await vi.importActual<typeof import("../assembly/stream-sink.ts")>("../assembly/stream-sink.ts");
    const stream = actual.createBackgroundStream("rec-1", sink, "tui", true);
    expect(stream).toBeInstanceOf(actual.SubagentStream);
    stream?.dispose();
    expect(sink.setWidget).toHaveBeenCalledWith(`subagent-stream-rec-1`, undefined);
  });

  it("headless（mode 未穿透）→ 原样创建（抑制条件精确等于 gui + bridge 可用）", async () => {
    const actual = await vi.importActual<typeof import("../assembly/stream-sink.ts")>("../assembly/stream-sink.ts");
    const stream = actual.createBackgroundStream("rec-1", sink, undefined, true);
    expect(stream).toBeInstanceOf(actual.SubagentStream);
    stream?.dispose();
  });

  it("sink=null 恒不创建（session_start 未注入降级，与退役判定正交）", async () => {
    const actual = await vi.importActual<typeof import("../assembly/stream-sink.ts")>("../assembly/stream-sink.ts");
    expect(actual.createBackgroundStream("rec-1", null, "tui", true)).toBeUndefined();
    expect(actual.createBackgroundStream("rec-1", null, "rpc", true)).toBeUndefined();
  });
});

describe("sendRawStdoutLinesFor 与 bridge 可用性同事实（无 bridge 不建不缓存死 sender）", () => {
  const SLOT_KEY = Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY);

  afterEach(() => {
    Reflect.deleteProperty(globalThis, SLOT_KEY);
  });

  it("无 bridge → undefined 且不缓存；bridge 就绪后 → 返回可用 sender 并逐帧带 mainSessionId；bridge 再断 → 不再返回缓存 sender", () => {
    const service = setupService("rpc", "rawstdout-avail-it");
    const lookup = service as unknown as { sendRawStdoutLinesFor(id: string): unknown };

    Reflect.deleteProperty(globalThis, SLOT_KEY);
    expect(lookup.sendRawStdoutLinesFor("sa-live-1")).toBeUndefined();

    const calls: Array<{ method: string; params: unknown }> = [];
    let chState: HostBridgeChannel["state"] = "ready";
    const channel: HostBridgeChannel = {
      state: "ready",
      features: () => ["commands"],
      call: async (method, params) => { calls.push({ method, params }); return {}; },
      on: () => () => {},
      registerMethod: () => () => {},
    };
    Object.defineProperty(channel, "state", { get: () => chState });
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel });

    const sender = lookup.sendRawStdoutLinesFor("sa-live-1") as ((lines: string[]) => unknown) | undefined;
    expect(typeof sender).toBe("function");
    sender!(["line-a"]);

    chState = "degraded";
    expect(lookup.sendRawStdoutLinesFor("sa-live-1")).toBeUndefined();
    expect(calls).toEqual([
      { method: "subagent.raw_stdout", params: expect.objectContaining({ subagentId: "sa-live-1", mainSessionId: "rawstdout-avail-it", lines: ["line-a"] }) },
    ]);
  });
});


import { FakeRunnerPort } from "./helpers/fake-runner-port.ts";

describe("退役步骤 2 接线层：kickOffChatRound 透传 mode/sink 给工厂", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of CONTROL_ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of CONTROL_ENV_KEYS) delete process.env[key];

    vi.restoreAllMocks();
  });

  it.each<[string, ExtensionMode | undefined]>([
    ["rpc", "rpc"],
    ["tui", "tui"],
    ["undefined（headless）", undefined],
  ])("mode=%s：工厂收到 initSession 注入的 mode 与 streamSink", async (_label, mode) => {

    void 0;
    const service = setupService(mode);
    await service.execute({ task: "retire test", slug: "test", ctxModel });
    await vi.waitFor(() => expect(mockCreateStream).toHaveBeenCalledTimes(1), { interval: 1 });
    const [subagentId, sinkArg, modeArg] = mockCreateStream.mock.calls[0]!;
    expect(typeof subagentId).toBe("string");
    expect(sinkArg).toHaveProperty("setWidget");
    expect(modeArg).toBe(mode);
  });
});
