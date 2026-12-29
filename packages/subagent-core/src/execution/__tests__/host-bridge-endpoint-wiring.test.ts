// src/execution/__tests__/host-bridge-endpoint-wiring.test.ts
//
// 壳进程 Host Bridge 孙 bootstrap 应答端接线（Host Bridge 全量迁移 §8）：
//   - constructor 装配 openChildBridge / awaitChildReady（通道缺失/未 READY/特性未协商
//     → {unsupported:true}，引擎走 legacy 降级）；
//   - openChildBridge 通道 READY 且协商 child-bootstrap → 透传 host.issue_child_bootstrap；
//   - awaitChildReady 经 child-ready 结算槽（host.lifecycle 事件）结算 ready/failed；
//   - dispose 后应答端摘除（getHostBridgeEndpoint() → undefined）。
//
// 通道以真槽访问器装配（setHostBridgeChannel + version 校验），不走 vi.mock——
// 与生产装配同一 Symbol.for 槽位，覆盖的是槽位读取分支本身。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import {
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  setHostBridgeChannel,
  type HostBridgeChannel,
} from "@zhushanwen/extension-protocol/host-bridge";
import { ModelConfigService } from "../assembly/model-config-service.ts";
import { getHostBridgeEndpoint } from "../engine/host/host-bridge-endpoint.ts";
import { SubagentService } from "../subagent-service.ts";
import { makePi } from "./helpers/pi-mock.ts";

type LifecycleListener = (payload: unknown) => void;

function makeFakeChannel(
  overrides: Partial<Pick<HostBridgeChannel, "state" | "features" | "call">> = {},
): HostBridgeChannel {
  const listeners = new Map<string, LifecycleListener>();
  return {
    state: "ready",
    features: () => ["child-bootstrap"],
    call: vi.fn(async () => ({ granted: true, childUrl: "ws://127.0.0.1:1/bridge" })),
    on: vi.fn((stream: string, listener: LifecycleListener) => {
      listeners.set(stream, listener);
      return () => {
        listeners.delete(stream);
      };
    }),
    registerMethod: vi.fn(),
    ...overrides,
  };
}

function emitLifecycle(channel: HostBridgeChannel, payload: unknown): void {
  (channel.on as ReturnType<typeof vi.fn>).mock.calls
    .filter(([stream]) => stream === "host.lifecycle")
    .forEach(([, listener]) => (listener as LifecycleListener)(payload));
}

describe("SubagentService host-bridge endpoint wiring", () => {
  let agentDir: string;
  let service: SubagentService;

  const makeService = (): SubagentService => {
    const modelService = new ModelConfigService({ agentDir, cwd: agentDir });
    return new SubagentService({ cwd: agentDir, modelService });
  };

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "svc-hostbridge-"));
    Reflect.deleteProperty(globalThis, Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY));
  });

  afterEach(() => {
    service?.dispose();
    Reflect.deleteProperty(globalThis, Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY));
    fs.rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("constructor registers the endpoint; openChildBridge returns {unsupported:true} without a channel", async () => {
    service = makeService();
    const endpoint = getHostBridgeEndpoint();
    expect(endpoint).toBeDefined();
    await expect(endpoint!.openChildBridge({ subagentId: "sa-1", runId: "run-1" })).resolves.toEqual({
      unsupported: true,
    });
  });

  it("openChildBridge: channel ready + child-bootstrap negotiated → forwards host.issue_child_bootstrap", async () => {
    const channel = makeFakeChannel();
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel });
    service = makeService();
    const params = { subagentId: "sa-2", runId: "run-2", childPid: 4321 };
    const result = await getHostBridgeEndpoint()!.openChildBridge(params);
    expect(result).toEqual({ granted: true, childUrl: "ws://127.0.0.1:1/bridge" });
    expect(channel.call).toHaveBeenCalledTimes(1);
    expect((channel.call as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("host.issue_child_bootstrap");
    expect((channel.call as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual(params);
  });

  it("openChildBridge: channel connecting or feature not negotiated → {unsupported:true}", async () => {
    const connecting = makeFakeChannel({ state: "connecting", features: () => [] });
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: connecting });
    service = makeService();
    await expect(
      getHostBridgeEndpoint()!.openChildBridge({ subagentId: "sa-3", runId: "run-3" }),
    ).resolves.toEqual({ unsupported: true });
    expect(connecting.call).not.toHaveBeenCalled();

    const readyNoFeature = makeFakeChannel({ features: () => [] });
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: readyNoFeature });
    service.dispose();
    service = makeService();
    await expect(
      getHostBridgeEndpoint()!.openChildBridge({ subagentId: "sa-4", runId: "run-4" }),
    ).resolves.toEqual({ unsupported: true });
    expect(readyNoFeature.call).not.toHaveBeenCalled();
  });

  it("awaitChildReady: host.lifecycle child.ready event → {ready:true}", async () => {
    const channel = makeFakeChannel();
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel });
    service = makeService();
    const endpoint = getHostBridgeEndpoint()!;
    const pending = endpoint.awaitChildReady({ processInstanceId: "pid-ready" });
    emitLifecycle(channel, { type: "child.ready", childProcessInstanceId: "pid-ready" });
    await expect(pending).resolves.toEqual({ ready: true });
  });

  it("awaitChildReady: child.ready_failed event → rejects with the reported reason", async () => {
    const channel = makeFakeChannel();
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel });
    service = makeService();
    const endpoint = getHostBridgeEndpoint()!;
    const pending = endpoint.awaitChildReady({ processInstanceId: "pid-failed" });
    emitLifecycle(channel, {
      type: "child.ready_failed",
      childProcessInstanceId: "pid-failed",
      reason: "bridge handshake rejected",
    });
    await expect(pending).rejects.toThrow("bridge handshake rejected");
  });

  it("dispose removes the endpoint from the process slot", () => {
    service = makeService();
    expect(getHostBridgeEndpoint()).toBeDefined();
    service.dispose();
    expect(getHostBridgeEndpoint()).toBeUndefined();
    service = makeService();
  });

  // [signature 追平] 壳 deps 闭包对 runOrchestration.settleOneShotTurn 的 5 参数 1:1
  // 转发（expectation + pendingBashTaskIds 是本分支新增的转发参数）。聚合方法以 spy
  // 拦截——被测面是壳转发契约本身，不是 settle 链内部行为。
  it("shell deps forward settleOneShotTurn args 1:1 to runOrchestration (run + workflow dispatch)", async () => {
    service = makeService();
    const aggregate = (service as unknown as {
      runOrchestration: { settleOneShotTurn: (...args: unknown[]) => Promise<void> };
    }).runOrchestration;
    const spy = vi.spyOn(aggregate, "settleOneShotTurn").mockResolvedValue(undefined);
    const record = { id: "sa-x", origin: "tool" };
    const result = { success: true, text: "done" };
    const expectation = { turn: 3 };
    const pendingBashTaskIds = ["bash-1"];

    const dispatchDeps = (service as unknown as {
      workflowDispatch: { deps: { settleOneShotTurn: (...args: unknown[]) => Promise<void> } };
    }).workflowDispatch.deps;
    await dispatchDeps.settleOneShotTurn(record, result, false, expectation, pendingBashTaskIds);

    const chatTurnsDeps = (service as unknown as {
      chatTurns: { deps: { settleOneShotTurn: (...args: unknown[]) => Promise<void> } };
    }).chatTurns.deps;
    await chatTurnsDeps.settleOneShotTurn(record, result, true, undefined, undefined);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0]).toEqual([record, result, false, expectation, pendingBashTaskIds]);
    expect(spy.mock.calls[1]).toEqual([record, result, true, undefined, undefined]);
  });
});
