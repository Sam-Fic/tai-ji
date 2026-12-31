// lifecycle-predicates 单测（v4 B-1；W6 随拆依赖改写：读点改 core 侧状态镜像）。
// 验证 hasLiveProcessHandle 的判定逻辑（[D1c] isResumable 谓词已退役——续聊准入直读
// status，派生层删除）。
// 依赖 core 侧 spawnedChildren 镜像（engine/host/spawned-children.ts），
// beforeEach 重置隔离。
//（原 hasArmedIdleTimer 用例组随 idle timer 机制删除消亡。）

import { describe, it, expect, beforeEach, afterEach } from "vitest";

import {
  coreSpawnedChildrenMirror,
  _resetCoreSpawnedChildrenMirrorForTest,
} from "../pi/process/spawned-children.ts";

import { hasLiveProcessHandle } from "../lifecycle/lifecycle-predicates.ts";

describe("lifecycle-predicates (v4 B-1)", () => {
  beforeEach(() => {
    _resetCoreSpawnedChildrenMirrorForTest();
  });

  afterEach(() => {
    // 用例注册的镜像条目只靠下一用例 beforeEach 清——文件收尾后残留
    // 会泄漏进 shared 池同 worker 的后续文件（isolate:false，globalThis 跨文件复用）。
    _resetCoreSpawnedChildrenMirrorForTest();
  });

  describe("hasLiveProcessHandle（W6 改读镜像）", () => {
    it("no mirror entry → false", () => {
      expect(hasLiveProcessHandle("sa-test")).toBe(false);
    });

    it("mirror entry running (not killed) → true", () => {
      coreSpawnedChildrenMirror().register("sa-test", { pid: 1, killed: false });
      expect(hasLiveProcessHandle("sa-test")).toBe(true);
    });

    it("mirror entry killed → false", () => {
      coreSpawnedChildrenMirror().register("sa-test", { pid: 1, killed: true });
      expect(hasLiveProcessHandle("sa-test")).toBe(false);
    });

    it("mirror markKilled 置死后 → false", () => {
      coreSpawnedChildrenMirror().register("sa-test", { pid: 1, killed: false });
      coreSpawnedChildrenMirror().markKilled("sa-test");
      expect(hasLiveProcessHandle("sa-test")).toBe(false);
    });

  });

});

import type { ChildProcess } from "node:child_process";
import { vi } from "vitest";
import { createActiveChildRegistry } from "../pi/runner/active-children.ts";
import { markChildExitedInMirror } from "../pi/process/spawned-children.ts";
import { setModel, type ModelSwitchDeps, type ModelSwitchModelService } from "../service/model-switch.ts";
import { DialogGlobalQueue, registerActiveDialogQueue } from "../ui/dialog-queue.ts";
import type { ModelInfo } from "../assembly/model-resolver.ts";
import type { SubagentState } from "../domain/subagent-model.ts";

const MODEL_INFO: ModelInfo = { provider: "prov", id: "new-m" } as ModelInfo;

function fakeChild(pid: number): ChildProcess {
  return { pid, killed: false } as unknown as ChildProcess;
}

function makeSetModelDeps(portSetModel: ReturnType<typeof vi.fn>): ModelSwitchDeps {
  return {
    getModelService: () => ({
      getModelRegistry: (() => ({ getAvailable: () => [MODEL_INFO] })) as unknown as ModelSwitchModelService["getModelRegistry"],
      getAgentConfig: () => undefined,
      resolveModel: () => ({ model: MODEL_INFO, thinkingLevel: undefined }),
      setModelOverride: () => {},
    }),
    markModelOverride: () => true,
    resolveRunnerPort: () => ({
      setModel: portSetModel,
    }) as unknown as ReturnType<ModelSwitchDeps["resolveRunnerPort"]>,
  };
}

function runningRecord(id: string): SubagentState {
  return {
    id,
    status: "running",
    sessionFile: "/tmp/mock-session.jsonl",
    agent: "worker",
    model: "prov/old",
  } as unknown as SubagentState;
}

describe("coreSpawnedChildrenMirror 与 ActiveChildRegistry 同步生命周期", () => {
  beforeEach(() => {
    _resetCoreSpawnedChildrenMirrorForTest();
    registerActiveDialogQueue(undefined);
  });

  afterEach(() => {
    _resetCoreSpawnedChildrenMirrorForTest();
    registerActiveDialogQueue(undefined);
  });

  it("runner 账本注册即写镜像：在飞期间 setModel 走 port.setModel 实时生效；unregister 清镜像并回到下次生效", async () => {
    const registry = createActiveChildRegistry();
    const child = fakeChild(48123);
    const portSetModel = vi.fn(async () => ({
      kind: "switched" as const,
      effectiveModel: "prov/new-m",
      effectiveThinkingLevel: undefined,
    }));
    const dialogReject = vi.fn();
    registerActiveDialogQueue({ rejectChildDialogs: dialogReject });

    registry.register("sa-live-1", child);
    expect(hasLiveProcessHandle("sa-live-1")).toBe(true);
    expect(coreSpawnedChildrenMirror().getChildByRecord("sa-live-1")?.pid).toBe(48123);

    const deps = makeSetModelDeps(portSetModel);
    const liveReply = await setModel(
      deps,
      { domain: "chat", record: runningRecord("sa-live-1") },
      { provider: "prov", modelId: "new-m" },
    );
    expect(portSetModel).toHaveBeenCalledTimes(1);
    expect(liveReply).toMatchObject({ scope: "chat", reply: { kind: "effective", effectiveModel: "prov/new-m" } });

    registry.unregister("sa-live-1", child);
    expect(coreSpawnedChildrenMirror().getChildByRecord("sa-live-1")).toBeUndefined();
    expect(hasLiveProcessHandle("sa-live-1")).toBe(false);
    expect(dialogReject).toHaveBeenCalledTimes(1);
    expect(dialogReject).toHaveBeenCalledWith({ pid: 48123 });

    const afterExitReply = await setModel(
      deps,
      { domain: "chat", record: runningRecord("sa-live-1") },
      { provider: "prov", modelId: "new-m" },
    );
    expect(portSetModel).toHaveBeenCalledTimes(1);
    expect(afterExitReply).toMatchObject({ scope: "chat", reply: { kind: "recorded" } });
  });

  it("先经 markChildExitedInMirror 标记退出再 unregister：退出通知只发一次、镜像最终移除", () => {
    const registry = createActiveChildRegistry();
    const child = fakeChild(48124);
    const dialogReject = vi.fn();
    registerActiveDialogQueue({ rejectChildDialogs: dialogReject });

    registry.register("sa-kill-1", child);
    markChildExitedInMirror("sa-kill-1", "unit-test cancel");
    expect(hasLiveProcessHandle("sa-kill-1")).toBe(false);
    expect(dialogReject).toHaveBeenCalledTimes(1);

    registry.unregister("sa-kill-1", child);
    expect(coreSpawnedChildrenMirror().getChildByRecord("sa-kill-1")).toBeUndefined();
    expect(dialogReject).toHaveBeenCalledTimes(1);
  });

  it("dialog-queue 退出判据：在飞子进程 dialog 正常处理，close 后活动与排队 dialog 立即取消", async () => {
    const registry = createActiveChildRegistry();
    const child = fakeChild(48125);
    registry.register("sa-dlg-1", child);
    const queue = new DialogGlobalQueue();
    registerActiveDialogQueue(queue);

    const firstHandler = vi.fn(async () => ({ value: "ok" }) as const);
    const first = queue.enqueue(
      { id: "d1", method: "confirm", params: {} } as unknown as Parameters<typeof queue.enqueue>[0],
      firstHandler,
      { child: { pid: 48125 } },
    );
    await expect(first).resolves.toEqual({ value: "ok" });
    expect(firstHandler).toHaveBeenCalledTimes(1);

    let releaseCurrent: (v: { value: string }) => void = () => {};
    const blocking = new Promise<{ value: string }>((resolve) => { releaseCurrent = resolve; });
    const activePromise = queue.enqueue(
      { id: "d2", method: "confirm", params: {} } as unknown as Parameters<typeof queue.enqueue>[0],
      () => blocking,
      { child: { pid: 48125 } },
    );
    const queuedPromise = queue.enqueue(
      { id: "d3", method: "confirm", params: {} } as unknown as Parameters<typeof queue.enqueue>[0],
      firstHandler,
      { child: { pid: 48125 } },
    );

    registry.unregister("sa-dlg-1", child);
    releaseCurrent({ value: "late" });

    await expect(activePromise).resolves.toEqual({ cancelled: true });
    await expect(queuedPromise).resolves.toEqual({ cancelled: true });
  });
});
