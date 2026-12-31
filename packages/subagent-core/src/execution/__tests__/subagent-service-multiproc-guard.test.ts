// src/execution/__tests__/subagent-service-multiproc-guard.test.ts
//
// [u-svc / T5] 多进程共享文件检查（subagent-service 侧两项）：
//   - T5①/PS-8：子进程 initSession 跳过 recoverOrphanRecords（env PI_SUBAGENT_SELF_SUBAGENT_ID
//     判子进程身份）——恢复机制假设「单扫描者」，env 贯穿让每个子进程都成了扫描者，
//     兄弟记录 marker 缺失/超软超时被无关进程盖终态 sidecar；
//   - T5③/PS-7b：running 候选冷查补 findForeignLiveInstance 探针检查——异进程活实例在册
//     时拒绝 resurrect + resume spawn（防双写者窗口）。
//
// mock 形态沿用 subagent-service-message-close.test.ts；alive-store mock（findForeignLiveInstance
// 换 spy 控制探针命中）。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

const { foreignLiveSpy } = vi.hoisted(() => ({
  foreignLiveSpy: vi.fn<() => { pid: number; id: string; startedAt: number } | undefined>(),
}));
vi.mock("../persistence/alive-store.ts", () => ({
  writeAliveMarker: vi.fn(),
  removeAliveMarker: vi.fn(),
  readAliveMarker: vi.fn(() => undefined),
  isProcessAlive: vi.fn(() => false),
  findForeignLiveInstance: foreignLiveSpy,
}));

import { ModelConfigService } from "../assembly/model-config-service.ts";
import type { SubagentStore } from "../persistence/subagent-store.ts";
import { SubagentService } from "../subagent-service.ts";
import { ReopenDeniedError } from "../domain/subagent-types.ts";
import { makePi } from "./helpers/pi-mock.ts";

function makeTmpAgentDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "svc-multiproc-"));
}

function setup(): { agentDir: string; service: SubagentService; store: SubagentStore } {
  const agentDir = makeTmpAgentDir();
  const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
  const service = new SubagentService({ cwd: agentDir, modelService });
  service.initSession({ pi: makePi(), sessionId: "root-session" });
  const store = (service as unknown as { store: SubagentStore }).store;
  return { agentDir, service, store };
}

describe("T5① child process skips orphan recovery scan", () => {
  let agentDir: string;

  /** 构造 service 并在其 store 上挂 spy 后再 initSession（spy 必须先于触发点）。 */
  const makeServiceWithRecoverySpies = (): {
    service: SubagentService;
    recover: ReturnType<typeof vi.spyOn>;
    entryOnly: ReturnType<typeof vi.spyOn>;
  } => {
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    const svc = new SubagentService({ cwd: agentDir, modelService });
    const store = (svc as unknown as { store: SubagentStore }).store;
    const recover = vi.spyOn(store, "recoverOrphanRecords").mockImplementation(() => {});
    const entryOnly = vi.spyOn(store, "recoverEntryOnlyOrphans").mockImplementation(() => {});
    return { service: svc, recover, entryOnly };
  };

  beforeEach(() => {
    vi.stubEnv("PI_SUBAGENT_SELF_SUBAGENT_ID", "");
    agentDir = makeTmpAgentDir();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("root process (no self-record env) runs the orphan recovery scan", () => {
    const { service: root, recover, entryOnly } = makeServiceWithRecoverySpies();
    root.initSession({ pi: makePi(), sessionId: "root-session-2" });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(entryOnly).toHaveBeenCalledTimes(1);
  });

  it("child process (PI_SUBAGENT_SELF_SUBAGENT_ID set) skips the scan entirely", () => {
    vi.stubEnv("PI_SUBAGENT_SELF_SUBAGENT_ID", "sa-child-self");
    const { service: child, recover, entryOnly } = makeServiceWithRecoverySpies();
    child.initSession({ pi: makePi(), sessionId: "child-session" });
    expect(recover).not.toHaveBeenCalled();
    expect(entryOnly).not.toHaveBeenCalled();
  });
});

describe("T5③ cold-lookup running candidate foreign-instance guard", () => {
  let agentDir: string;
  let service: SubagentService;
  let store: SubagentStore;

  beforeEach(() => {
    // 身份 env 剥离：initSession 会把 PI_SUBAGENT_MAIN_SESSION_ID 读作 mainSessionId 基线
    //（env 优先于入参 sessionId）——宿主进程（taiji 子 agent 环境）泄漏的身份 env
    // 会让「root-session」桩记录归属校验恒不匹配 → 冷查用例误红（与 collect-coordinator-
    // service.test.ts 同款剥离纪律）。
    for (const k of [
      "PI_SUBAGENT_MAIN_SESSION_ID",
      "PI_SUBAGENT_SELF_SUBAGENT_ID",
      "PI_SUBAGENT_DEPTH",
      "PI_SUBAGENT_ROOT_CWD",
      "PI_SUBAGENT_FORK_DEPTH",
    ] as const) {
      delete process.env[k];
    }
    foreignLiveSpy.mockReset();
    foreignLiveSpy.mockReturnValue(undefined);
    ({ agentDir, service, store } = setup());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const stubColdCandidate = (record: {
    id: string;
    status: "running";
    sessionFile: string;
    mainSessionId: string;
    parentSubagentId?: string;
  }): void => {
    vi.spyOn(store, "findLightById").mockReturnValue(undefined);
    vi.spyOn(store, "collectRecords").mockReturnValue([record] as never);
  };

  it("denies resurrection with ReopenDeniedError when a foreign live instance holds the session", () => {
    stubColdCandidate({
      id: "sa-foreign",
      status: "running",
      sessionFile: "/tmp/fake-session.jsonl",
      mainSessionId: "root-session",
    });
    foreignLiveSpy.mockReturnValue({ pid: 4242, id: "sa-foreign", startedAt: Date.now() });

    expect(() => service["getRecordForAction"]("sa-foreign")).toThrow(ReopenDeniedError);
    try {
      service["getRecordForAction"]("sa-foreign");
    } catch (err) {
      expect((err as Error).message).toContain("4242");
      // [U4] 统一占用拒绝句式（设计 §3.1 唯一拒绝形态：错误 → 权威源 → 重试闭环）
      expect((err as Error).message).toContain("is writing this session");
      expect((err as Error).message).toContain("close it or wait for it to exit, then retry");
    }
    expect(foreignLiveSpy).toHaveBeenCalledWith("/tmp/fake-session.jsonl");
  });

  it("allows cold lookup when no foreign live instance (marker dead/stale)", () => {
    stubColdCandidate({
      id: "sa-cold",
      status: "running",
      sessionFile: "/tmp/fake-session-2.jsonl",
      mainSessionId: "root-session",
    });
    const found = service["getRecordForAction"]("sa-cold");
    expect(found.id).toBe("sa-cold");
  });
});

import {
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  setHostBridgeChannel,
  type HostBridgeChannel,
} from "@zhushanwen/extension-protocol/host-bridge";
import type { BridgeRawStdoutSender, RawStdoutSender } from "../pi/runner/raw-stdout-relay.ts";

const SLOT_KEY = Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY);

function makeModelServiceStub(): ModelConfigService {
  return {
    getAgentDir: () => "/tmp/mock-subagent-service-agent-dir",
    setOverrideRebuild: () => {},
  } as unknown as ModelConfigService;
}

function installChannel(call: HostBridgeChannel["call"]): void {
  setHostBridgeChannel({
    version: HOST_BRIDGE_CLIENT_SLOT_VERSION,
    channel: {
      state: "ready",
      features: () => ["commands"],
      call,
      on: () => () => {},
      registerMethod: () => () => {},
    },
  });
}

function senderAccessor(service: SubagentService): (id: string) => RawStdoutSender | undefined {
  return (service as unknown as { sendRawStdoutLinesFor: (id: string) => RawStdoutSender | undefined })
    .sendRawStdoutLinesFor.bind(service);
}

describe("SubagentService bridge raw stdout sender 复用与保序", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, SLOT_KEY);
  });

  it("同一 subagentId 跨轮复用同一 sender：轮 1 在飞 call 未完成时轮 2 入队也不超车", async () => {
    const delivered: string[] = [];
    let releaseTurn1: () => void = () => {};
    const turn1Gate = new Promise<void>((resolve) => { releaseTurn1 = resolve; });
    let first = true;
    installChannel(async (_method, params) => {
      const p = params as { lines: string[]; degraded?: boolean };
      if (p.degraded === true) return { ok: true };
      if (first) {
        first = false;
        await turn1Gate;
      }
      for (const line of p.lines) delivered.push(line);
      return { ok: true };
    });

    const service = new SubagentService({ cwd: "/tmp", modelService: makeModelServiceStub() });
    const senderFor = senderAccessor(service);
    const turn1 = senderFor("sa-order-1");
    expect(turn1).toBeDefined();
    turn1!(["turn1-batch-A"]);
    expect(senderFor("sa-order-1")).toBe(turn1);

    // 轮 2 开始时轮 1 的首批 call 仍挂起：必须排在轮 1 之后，不新建并发 pump 超车。
    const turn2 = senderFor("sa-order-1");
    expect(turn2).toBe(turn1);
    turn2!(["turn2-batch-B"]);

    releaseTurn1();
    await turn1!.drain?.();
    expect(delivered).toEqual(["turn1-batch-A", "turn2-batch-B"]);
    service.dispose();
  });

  it("sender 缓存生命周期：closeSubagent 关闭成功后 drain 并清缓存（引用相等才删），dispose 清空全部", async () => {
    installChannel(async () => ({ ok: true }));
    const service = new SubagentService({ cwd: "/tmp", modelService: makeModelServiceStub() });
    const senderFor = senderAccessor(service);
    const sa1 = senderFor("sa-clean-1") as BridgeRawStdoutSender;
    const sa2 = senderFor("sa-clean-2") as BridgeRawStdoutSender;
    expect(sa1).not.toBe(sa2);

    Reflect.set(service, "recordLifecycle", {
      closeSubagent: vi.fn(async () => ({ closed: true })),
      disposeAllRecords: vi.fn(() => 0),
    });
    const closeSubagent = (service as unknown as {
      closeSubagent: (record: { id: string }, force: boolean) => Promise<unknown>;
    }).closeSubagent.bind(service);

    sa1(["batch-before-close"]);
    await closeSubagent({ id: "sa-clean-1" }, false);
    expect(senderFor("sa-clean-1")).not.toBe(sa1);
    expect(senderFor("sa-clean-2")).toBe(sa2);

    service.dispose();
    service.dispose();
  });
});
