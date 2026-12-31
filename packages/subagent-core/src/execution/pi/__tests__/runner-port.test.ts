// PiRunnerPort 实装单测：装配点委托面（run/cancel/setModel/steer/listModels/validateModel/dispose）。
// 依赖模块用 vi.mock 替身断言委托关系；实例私有账本经 run() 三参透传捕获后登记子进程。

import { describe, expect, it, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

import type { ActiveChildRegistry } from "../runner/active-children.ts";

const mocks = vi.hoisted(() => ({
  runSpawnOnce: vi.fn(),
  setModelOnActiveChild: vi.fn(),
  steerActiveChild: vi.fn(),
  killPiProcess: vi.fn(),
  resolvePiAgentDir: vi.fn(() => "/agent"),
  listPiModels: vi.fn(),
  validatePiModel: vi.fn(),
}));

vi.mock("../runner/spawn-runner.ts", () => ({ runSpawnOnce: mocks.runSpawnOnce }));
vi.mock("../runner/control-responses.ts", () => ({
  setModelOnActiveChild: mocks.setModelOnActiveChild,
  steerActiveChild: mocks.steerActiveChild,
}));
vi.mock("@zhushanwen/pi-rpc", () => ({ killPiProcess: mocks.killPiProcess }));
vi.mock("../query/engine-query.ts", () => ({
  resolvePiAgentDir: mocks.resolvePiAgentDir,
  listPiModels: mocks.listPiModels,
  validatePiModel: mocks.validatePiModel,
}));

import { createPiRunnerPort } from "../runner-port.ts";
import { _resetCoreSpawnedChildrenMirrorForTest } from "../process/spawned-children.ts";

type FakeChild = EventEmitter & { pid: number | undefined; exitCode: number | null; signalCode: string | null };

function fakeChild(pid = 900): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

/** 经 run() 的第三参捕获 port 实例私有账本（装配点把 registry 透传给 runSpawnOnce）。 */
function portRegistryOf(port: ReturnType<typeof createPiRunnerPort>): ActiveChildRegistry {
  const params = { subagentId: "sa-capture", task: "t" };
  mocks.runSpawnOnce.mockResolvedValue({ exitCode: 0 });
  void port.run(params as never, {} as never);
  const args = mocks.runSpawnOnce.mock.calls[mocks.runSpawnOnce.mock.calls.length - 1] as unknown[];
  return args[2] as ActiveChildRegistry;
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetCoreSpawnedChildrenMirrorForTest();
});

describe("createPiRunnerPort（装配点委托面）", () => {
  it("run → runSpawnOnce(params, callbacks, registry) 三参透传", async () => {
    const port = createPiRunnerPort();
    const params = { subagentId: "sa-1", task: "t" };
    const callbacks = {};
    const result = { exitCode: 0 };
    mocks.runSpawnOnce.mockResolvedValue(result);
    await expect(port.run(params as never, callbacks as never)).resolves.toBe(result);
    const args = mocks.runSpawnOnce.mock.calls[mocks.runSpawnOnce.mock.calls.length - 1] as unknown[];
    expect(args[0]).toBe(params);
    expect(args[1]).toBe(callbacks);
    expect(args[2]).toBeDefined();
  });

  it("cancel：账本无该子进程 → no-op；有 → killPiProcess(child)", async () => {
    const port = createPiRunnerPort();
    await expect(port.cancel("sa-missing")).resolves.toBeUndefined();
    expect(mocks.killPiProcess).not.toHaveBeenCalled();

    const child = fakeChild();
    portRegistryOf(port).register("sa-1", child as never);
    mocks.killPiProcess.mockResolvedValue({ status: "signal-delivered" });
    await expect(port.cancel("sa-1")).resolves.toBeUndefined();
    expect(mocks.killPiProcess).toHaveBeenCalledTimes(1);
    expect(mocks.killPiProcess).toHaveBeenCalledWith(child);
  });

  it("setModel / steer → 委托 control-responses（同参）", async () => {
    const port = createPiRunnerPort();
    const model = { provider: "prov", modelId: "m1" };
    mocks.setModelOnActiveChild.mockResolvedValue({ kind: "not-active" });
    await expect(port.setModel("sa-1", model)).resolves.toEqual({ kind: "not-active" });
    expect(mocks.setModelOnActiveChild).toHaveBeenCalledWith(expect.anything(), "sa-1", model);

    const steerOut = { delivered: true, requestId: "r" };
    mocks.steerActiveChild.mockReturnValue(steerOut);
    expect(port.steer("sa-1", "msg")).toBe(steerOut);
    expect(mocks.steerActiveChild).toHaveBeenCalledWith(expect.anything(), "sa-1", "msg");
  });

  it("listModels：清单透传；查询面抛错 → null（辅助功能降级不抛断链）", () => {
    const port = createPiRunnerPort();
    const entries = [{ id: "prov/m1" }];
    mocks.listPiModels.mockReturnValueOnce(entries);
    expect(port.listModels()).toEqual(entries);
    expect(mocks.resolvePiAgentDir).toHaveBeenCalledTimes(1);

    mocks.listPiModels.mockImplementationOnce(() => {
      throw new Error("fs exploded");
    });
    expect(port.listModels()).toBeNull();
  });

  it("validateModel → 委托 validatePiModel(resolvePiAgentDir())", () => {
    const port = createPiRunnerPort();
    mocks.validatePiModel.mockReturnValueOnce({ canonicalRef: "prov/m1" });
    expect(port.validateModel("prov/m1")).toEqual({ canonicalRef: "prov/m1" });
    expect(mocks.validatePiModel).toHaveBeenCalledWith("prov/m1", "/agent");
  });

  it("cancelRun：只杀本 port 内 parentRunId 匹配的存活 task pi，镜像留待 unregister 清除", async () => {
    const port = createPiRunnerPort();
    const registry = portRegistryOf(port);
    const runAChild = fakeChild(910);
    const runBChild = fakeChild(911);
    registry.register("sa-runA", runAChild as never, "wf-run-A");
    registry.register("sa-runB", runBChild as never, "wf-run-B");
    mocks.killPiProcess.mockResolvedValue({ status: "signal-delivered" });

    await port.cancelRun!("wf-run-A");
    expect(mocks.killPiProcess).toHaveBeenCalledTimes(1);
    expect(mocks.killPiProcess).toHaveBeenCalledWith(runAChild);
    // 真实 close/unregister 前账本与镜像不提前移除
    expect(registry.get("sa-runA")).toBe(runAChild);
    registry.unregister("sa-runA", runAChild as never);
    expect(registry.get("sa-runA")).toBeUndefined();
    expect(registry.get("sa-runB")).toBe(runBChild);
  });

  it("dispose 幂等：重复 dispose 不重复杀同一批子进程", async () => {
    const port = createPiRunnerPort();
    const registry = portRegistryOf(port);
    const alive = fakeChild(912);
    registry.register("sa-once", alive as never);
    mocks.killPiProcess.mockResolvedValue({ status: "signal-delivered" });

    await Promise.all([port.dispose(), port.dispose()]);
    await port.dispose();
    expect(mocks.killPiProcess).toHaveBeenCalledTimes(1);
  });

  it("dispose → 实例账本 killAll：已退出的仅注销；存活的走 killPiProcess", async () => {
    const port = createPiRunnerPort();
    const registry = portRegistryOf(port);

    const exited = fakeChild();
    exited.exitCode = 0;
    registry.register("sa-done", exited as never);

    const alive = fakeChild();
    registry.register("sa-alive", alive as never);
    mocks.killPiProcess.mockResolvedValue({ status: "signal-delivered" });

    await expect(port.dispose()).resolves.toBeUndefined();
    expect(mocks.killPiProcess).toHaveBeenCalledTimes(1);
    expect(mocks.killPiProcess).toHaveBeenCalledWith(alive);
  });
});
