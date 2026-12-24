// core 侧 spawnedChildren 状态镜像单测（W6 建立；[W3 改写] 纯镜像形态）。
// 覆盖：注册记账、终止意图置死位、镜像整体置死、hasLiveProcessHandleCore 读点、
// 置死位同时发子进程退出通知（取消该 pid 挂起 dialog）。
// inproc 过渡桥（双写/委托杀/并读）随 inproc pi 引擎目录 删除消亡——实际终止在引擎进程内
// 经协议 interact cancel/close 承载，本模块只做镜像记账。

import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";

import type { ChildProcess } from "node:child_process";
import {
  _resetCoreSpawnedChildrenMirrorForTest,
  coreSpawnedChildrenMirror,
  hasLiveProcessHandleCore,
  markAllSpawnedChildrenDead,
  killRecordChildWithEscalation,
  registerSpawnedChildForRecord,
} from "../spawned-children.ts";
import {
  DialogGlobalQueue,
  registerActiveDialogQueue,
  type UiResponse,
} from "../../../ui/dialog-queue.ts";

/** 最小 ChildProcess fake（镜像注册只读 pid/killed）。 */
function fakeChild(id: string): ChildProcess {
  return { pid: 10_000 + (id.charCodeAt(0) % 1000), killed: false } as unknown as ChildProcess;
}

/** 建一个已登记的活跃队列，供下方通知用例共用（登记点是单槽，只一条队列能被通知到）。 */
function registerQueue(): DialogGlobalQueue {
  const queue = new DialogGlobalQueue();
  registerActiveDialogQueue(queue);
  return queue;
}

/** 在该队列的 pid 上挂一个等用户输入的 dialog（handler 永不 settle，只能靠取消通道释放）。 */
function pendingDialogForPid(
  queue: DialogGlobalQueue,
  pid: number,
  method: "select" | "confirm" = "select",
): { promise: Promise<UiResponse>; handler: ReturnType<typeof vi.fn> } {
  const handler = vi.fn((): Promise<UiResponse> => new Promise<UiResponse>(() => {}));
  const promise = queue.enqueue({ method, id: `q-${pid}`, title: `q-${pid}` }, handler, {
    child: { pid },
  });
  return { promise, handler };
}

describe("core 侧 spawnedChildren 状态镜像（W6；W3 纯镜像形态）", () => {
  beforeEach(() => {
    _resetCoreSpawnedChildrenMirrorForTest();
  });

  afterEach(() => {
    registerActiveDialogQueue(undefined);
  });

  it("registerSpawnedChildForRecord：写镜像（host/childSpawned 上报的同款落点）", () => {
    const child = fakeChild("sa-a");
    registerSpawnedChildForRecord("sa-a", child);
    expect(coreSpawnedChildrenMirror().getChildByRecord("sa-a")).toMatchObject({
      pid: child.pid,
      killed: false,
    });
  });

  it("hasLiveProcessHandleCore：镜像注册后 true；markKilled 后 false", () => {
    registerSpawnedChildForRecord("sa-a", fakeChild("sa-a"));
    expect(hasLiveProcessHandleCore("sa-a")).toBe(true);
    coreSpawnedChildrenMirror().markKilled("sa-a");
    expect(hasLiveProcessHandleCore("sa-a")).toBe(false);
  });

  it("killRecordChildWithEscalation：终止意图记账（镜像置死位；实际终止经协议承载）", () => {
    registerSpawnedChildForRecord("sa-a", fakeChild("sa-a"));
    killRecordChildWithEscalation("sa-a", "test escalation");
    expect(coreSpawnedChildrenMirror().getChildByRecord("sa-a")?.killed).toBe(true);
    expect(hasLiveProcessHandleCore("sa-a")).toBe(false);
  });

  it("markAllSpawnedChildrenDead：镜像整体置死（失效语义 2+3），返回清理条目数", () => {
    registerSpawnedChildForRecord("sa-a", fakeChild("sa-a"));
    registerSpawnedChildForRecord("sa-b", fakeChild("sa-b"));
    const killed = markAllSpawnedChildrenDead();
    expect(killed).toBe(2);
    expect(coreSpawnedChildrenMirror().snapshot()).toEqual([]);
    expect(hasLiveProcessHandleCore("sa-a")).toBe(false);
    expect(hasLiveProcessHandleCore("sa-b")).toBe(false);
  });

  it("不存在的子代理 killAll：返回 0（幂等）", () => {
    expect(markAllSpawnedChildrenDead()).toBe(0);
  });

  it("同 subagentId 重 spawn：镜像覆盖旧句柄（与引擎侧 Map 覆盖语义同构）", () => {
    registerSpawnedChildForRecord("sa-a", fakeChild("sa-a"));
    killRecordChildWithEscalation("sa-a", "old killed");
    const fresh = fakeChild("sa-b");
    registerSpawnedChildForRecord("sa-a", fresh);
    expect(coreSpawnedChildrenMirror().getChildByRecord("sa-a")?.pid).toBe(fresh.pid);
    expect(hasLiveProcessHandleCore("sa-a")).toBe(true);
  });

  it("killRecordChildWithEscalation：置死位同时发退出通知 → 该 pid 挂起 dialog 被取消", async () => {
    const child = fakeChild("sa-a");
    registerSpawnedChildForRecord("sa-a", child);
    const { promise, handler } = pendingDialogForPid(registerQueue(), child.pid!);
    expect(handler).toHaveBeenCalledTimes(1);

    killRecordChildWithEscalation("sa-a", "test escalation");

    await expect(promise).resolves.toEqual({ cancelled: true });
  });

  it("markAllSpawnedChildrenDead：整体置死逐 pid 发退出通知 → 全部挂起 dialog 被取消", async () => {
    const childA = fakeChild("sa-a");
    const childB = fakeChild("sa-b");
    registerSpawnedChildForRecord("sa-a", childA);
    registerSpawnedChildForRecord("sa-b", childB);
    // 同一队列上两个 pid 的 dialog（a 在上、b 排队）——整体置死后两者都要取消。
    const queue = registerQueue();
    const { promise: first, handler: firstHandler } = pendingDialogForPid(queue, childA.pid!);
    const { promise: second } = pendingDialogForPid(queue, childB.pid!, "confirm");
    expect(firstHandler).toHaveBeenCalledTimes(1);

    markAllSpawnedChildrenDead();

    await expect(first).resolves.toEqual({ cancelled: true });
    await expect(second).resolves.toEqual({ cancelled: true });
  });
});
