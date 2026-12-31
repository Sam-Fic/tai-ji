// control-responses 单测：setModel / steer 的引擎进程级转发编排（等待表 + 存活二分）。
// child 用 EventEmitter + fake stdin（写入帧捕获后回灌 response），零真子进程。

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ChildProcess } from "node:child_process";

import {
  dispatchControlResponse,
  setModelOnActiveChild,
  steerActiveChild,
  type SetModelForwardOutcome,
} from "../control-responses.ts";
import type { ActiveChildRegistry } from "../active-children.ts";
import { makeFakeChild, writtenFrames, type FakeChild } from "./fake-child.ts";
import { extractPiStateSnapshot, modelRefOfSnapshot } from "../get-state-snapshot.ts";
import { getSubagentModelStamp, setSubagentModelStamp } from "../raw-stdout-relay.ts";

const fakeChild = (): FakeChild => makeFakeChild({ pid: 501 });


/** start_set_model 写入 + 成功应答灌注（回读段用例共用——metrics 重复块消重）。
 * 返回包装对象而非 promise 本体：async 透传会触发 await 扁平化，调用方将在
 * 「灌注回读应答」之前死等整条 set_model 流（三用例 5s 超时的根因）。 */
function startSetModelAndAckOk(child: FakeChild): { promise: Promise<SetModelForwardOutcome> } {
  const promise = startSetModel(child);
  dispatchControlResponse(lastFrameId(child), true, {}, undefined);
  return { promise };
}

/** 只用到 get 的最小 registry stub（等待表判定只查账本）。 */
function registryWith(child: FakeChild | undefined): ActiveChildRegistry {
  return {
    register: () => {},
    unregister: () => {},
    get: () => child as unknown as ChildProcess | undefined,
    killAll: async () => ({ killed: [], finished: [], leaked: [] }),
  };
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** 发起 setModel 并等 set_model 帧写入（Promise executor 同步执行到首个 await）。 */
function startSetModel(child: FakeChild): Promise<SetModelForwardOutcome> {
  const promise = setModelOnActiveChild(registryWith(child), "sa-1", { provider: "prov", modelId: "m2" });
  const frames = writtenFrames(child);
  const last = frames[frames.length - 1];
  if (last === undefined || last["type"] !== "set_model") throw new Error("set_model frame not written");
  return promise;
}

function lastFrameId(child: FakeChild): string {
  const frames = writtenFrames(child);
  const last = frames[frames.length - 1];
  if (last === undefined || typeof last["id"] !== "string") throw new Error("no frame id");
  return last["id"];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("setModelOnActiveChild", () => {
  it("账本无该 run / 子进程已死 → not-active（定位窗口退出）", async () => {
    expect(await setModelOnActiveChild(registryWith(undefined), "sa-1", { provider: "p", modelId: "m" })).toEqual({
      kind: "not-active",
    });
    const dead = fakeChild();
    dead.exitCode = 1;
    expect(await setModelOnActiveChild(registryWith(dead), "sa-1", { provider: "p", modelId: "m" })).toEqual({
      kind: "not-active",
    });
  });

  it("stdin 缺失（写入窗口退出）→ not-active", async () => {
    const child = fakeChild();
    child.stdin = null;
    expect(await setModelOnActiveChild(registryWith(child), "sa-1", { provider: "p", modelId: "m" })).toEqual({
      kind: "not-active",
    });
  });

  it("快乐路径：set_model 应答成功 + get_state 回读完整 → switched（生效值 = 回读值）", async () => {
    const child = fakeChild();
    const { promise } = startSetModelAndAckOk(child);
    await drainMicrotasks();
    // 回读窗：get_state 帧已写，回灌完整生效快照
    expect(writtenFrames(child).some((f) => f["type"] === "get_state")).toBe(true);
    dispatchControlResponse(lastFrameId(child), true, {
      model: { provider: "prov", id: "m2" },
      thinkingLevel: "high",
    }, undefined);
    expect(await promise).toEqual({
      kind: "switched",
      effectiveModel: { provider: "prov", modelId: "m2" },
      effectiveThinkingLevel: "high",
    });
  });

  it("set_model 应答成功但快照不完整（缺 thinkingLevel）→ readback-failed state-readback", async () => {
    const child = fakeChild();
    const { promise } = startSetModelAndAckOk(child);
    await drainMicrotasks();
    dispatchControlResponse(lastFrameId(child), true, { model: { provider: "prov", id: "m2" } }, undefined);
    expect(await promise).toEqual({
      kind: "readback-failed",
      stage: "state-readback",
      detail: expect.stringContaining("complete model/thinkingLevel"),
    });
  });

  it("get_state 应答失败帧 → readback-failed 透传 detail；空错误落 fallback 文案", async () => {
    const child = fakeChild();
    const { promise } = startSetModelAndAckOk(child);
    await drainMicrotasks();
    dispatchControlResponse(lastFrameId(child), false, {}, "get_state blew up");
    expect(await promise).toEqual({
      kind: "readback-failed",
      stage: "state-readback",
      detail: "get_state blew up",
    });

    const child2 = fakeChild();
    const promise2 = startSetModel(child2);
    dispatchControlResponse(lastFrameId(child2), true, {}, undefined);
    await drainMicrotasks();
    dispatchControlResponse(lastFrameId(child2), false, {}, undefined);
    expect(await promise2).toEqual({
      kind: "readback-failed",
      stage: "state-readback",
      detail: "get_state failed without an error message",
    });
  });

  it("set_model 错误应答分型：快照查找 / checkAuth / 残余未知", async () => {
    const snapshotMiss = fakeChild();
    const p1 = startSetModel(snapshotMiss);
    dispatchControlResponse(lastFrameId(snapshotMiss), false, {}, "Model not found: prov/m2");
    expect(await p1).toEqual({ kind: "model-not-in-snapshot", detail: "Model not found: prov/m2" });

    const credMiss = fakeChild();
    const p2 = startSetModel(credMiss);
    dispatchControlResponse(lastFrameId(credMiss), false, {}, "No API key for prov/m2");
    expect(await p2).toEqual({ kind: "credential-missing", detail: "No API key for prov/m2" });

    const unknown = fakeChild();
    const p3 = startSetModel(unknown);
    dispatchControlResponse(lastFrameId(unknown), false, {}, undefined);
    expect(await p3).toEqual({
      kind: "readback-failed",
      stage: "set-model-response",
      detail: "set_model failed without an error message",
    });
  });

  it("读应答窗内 close（无活进程）→ not-active；回读前 stdin 已毁同样 not-active", async () => {
    const closed = fakeChild();
    const p1 = startSetModel(closed);
    closed.emit("close", 1, null);
    expect(await p1).toEqual({ kind: "not-active" });

    const stdinGone = fakeChild();
    const p2 = startSetModel(stdinGone);
    dispatchControlResponse(lastFrameId(stdinGone), true, {}, undefined);
    stdinGone.stdin!.destroyed = true;
    expect(await p2).toEqual({ kind: "not-active" });
  });

  it("error 事件（spawn 失败形态）与 close 同判 → not-active", async () => {
    const child = fakeChild();
    const promise = startSetModel(child);
    child.emit("error", new Error("spawn failed"));
    expect(await promise).toEqual({ kind: "not-active" });
  });

  it("等待表一次性消费：同 id 重复 dispatch 只首帧生效", async () => {
    const child = fakeChild();
    const promise = startSetModel(child);
    const id = lastFrameId(child);
    dispatchControlResponse(id, true, {}, undefined);
    dispatchControlResponse(id, false, {}, "late frame ignored");
    await drainMicrotasks();
    dispatchControlResponse(lastFrameId(child), true, { model: { provider: "prov", id: "m2" }, thinkingLevel: "off" }, undefined);
    expect(await promise).toEqual({
      kind: "switched",
      effectiveModel: { provider: "prov", modelId: "m2" },
      effectiveThinkingLevel: "off",
    });
  });

  it("dispatchControlResponse：id 缺席 / 未登记 id 自弃（不炸）", () => {
    expect(() => dispatchControlResponse(undefined, true, {}, undefined)).not.toThrow();
    expect(() => dispatchControlResponse("unknown-id", true, {}, undefined)).not.toThrow();
  });

  it("生效模型 stamp 只认 switched 回读：switched 回写生效模型，readback-failed / 失败结局保留 last-known 不虚构", async () => {
    const subId = "sa-1"; // setModelOnActiveChild 按 runId（= subagentId）写 stamp；registryWith 忽略 key
    setSubagentModelStamp(subId, "prov/initial-verified");

    // 覆盖未生效（readback-failed 快照缺 thinkingLevel）→ 不覆盖 last-known
    const failedChild = fakeChild();
    const failed = startSetModelAndAckOk(failedChild);
    await drainMicrotasks();
    dispatchControlResponse(lastFrameId(failedChild), true, { model: { provider: "prov", id: "intent-only" } }, undefined);
    await failed.promise;
    expect(getSubagentModelStamp(subId)).toBe("prov/initial-verified");

    // set_model 本身拒绝（model-not-in-snapshot）→ 保持 last-known
    const missChild = fakeChild();
    const miss = startSetModel(missChild);
    dispatchControlResponse(lastFrameId(missChild), false, {}, "Model not found: prov/m2");
    await miss;
    expect(getSubagentModelStamp(subId)).toBe("prov/initial-verified");

    // switched（get_state 回读生效值 ≠ 请求意图 m2）→ 写回读生效值
    const okChild = fakeChild();
    const ok = startSetModelAndAckOk(okChild);
    await drainMicrotasks();
    dispatchControlResponse(lastFrameId(okChild), true, {
      model: { provider: "prov", id: "readback-actual" },
      thinkingLevel: "medium",
    }, undefined);
    const outcome = await ok.promise;
    expect(outcome.kind).toBe("switched");
    expect(getSubagentModelStamp(subId)).toBe("prov/readback-actual");
  });
});

describe("steerActiveChild", () => {
  it("无活跃子进程 → delivered:false 带原因", () => {
    const result = steerActiveChild(registryWith(undefined), "sa-1", "msg");
    expect(result.delivered).toBe(false);
    expect(result.reason).toContain("no active child process");
  });

  it("已死子进程 → delivered:false", () => {
    const dead = fakeChild();
    dead.exitCode = 0;
    expect(steerActiveChild(registryWith(dead), "sa-1", "msg").delivered).toBe(false);
  });

  it("送达成功 → delivered:true + requestId；帧为 prompt + steer 语义", () => {
    const child = fakeChild();
    const result = steerActiveChild(registryWith(child), "sa-1", "插播消息");
    expect(result.delivered).toBe(true);
    expect(result.requestId).not.toBe("");
    const frames = writtenFrames(child);
    expect(frames[frames.length - 1]).toMatchObject({ type: "prompt", message: "插播消息", streamingBehavior: "steer" });
  });

  it("stdin 已毁 → delivered:false（写入窗口退出，透传 requestId）", () => {
    const child = fakeChild();
    child.stdin!.destroyed = true;
    const result = steerActiveChild(registryWith(child), "sa-1", "msg");
    expect(result.delivered).toBe(false);
    expect(result.reason).toContain("stdin");
  });

  it("EPIPE throw → delivered:false 捕获留守（onMessage 链路不中断）", () => {
    const child = fakeChild();
    child.stdin!.write = vi.fn(() => {
      const err = new Error("broken pipe") as NodeJS.ErrnoException;
      err.code = "EPIPE";
      throw err;
    });
    const result = steerActiveChild(registryWith(child), "sa-1", "msg");
    expect(result.delivered).toBe(false);
    expect(result.reason).toContain("stdin write failed");
  });
});

// get-state-snapshot 单测：get_state 应答（pi RpcSessionState）的生效状态提取规则
// 单一来源（control-responses 与 get-state-handshake 双消费方共用）。

describe("extractPiStateSnapshot", () => {
  it("完整快照：provider/id/thinkingLevel 三字段全提", () => {
    expect(
      extractPiStateSnapshot({
        model: { provider: "prov", id: "m1", extra: "ignored" },
        thinkingLevel: "high",
      }),
    ).toEqual({ modelProvider: "prov", modelId: "m1", thinkingLevel: "high" });
  });

  it("null / 标量 data → 空快照（不可信外部输出容错，不抛）", () => {
    expect(extractPiStateSnapshot(null)).toEqual({});
    expect(extractPiStateSnapshot(42)).toEqual({});
    expect(extractPiStateSnapshot("str")).toEqual({});
    expect(extractPiStateSnapshot(undefined)).toEqual({});
  });

  it("model 非 null 但非对象 → 字段缺席；model 为 null 同样缺席", () => {
    expect(extractPiStateSnapshot({ model: "str" })).toEqual({});
    expect(extractPiStateSnapshot({ model: null })).toEqual({});
  });

  it("字段非 string 一律视为缺席（不虚构生效值）", () => {
    expect(extractPiStateSnapshot({ model: { provider: 1, id: 2 } })).toEqual({});
    expect(extractPiStateSnapshot({ model: { provider: "p" }, thinkingLevel: 3 })).toEqual({
      modelProvider: "p",
    });
  });

  it("部分字段在场的部分提取", () => {
    expect(extractPiStateSnapshot({ model: { id: "only-id" } })).toEqual({ modelId: "only-id" });
  });
});

describe("modelRefOfSnapshot", () => {
  it("provider/id 全在 → canonical provider/id", () => {
    expect(modelRefOfSnapshot({ modelProvider: "prov", modelId: "m1" })).toBe("prov/m1");
  });

  it("任一缺席 → undefined", () => {
    expect(modelRefOfSnapshot({ modelId: "m1" })).toBeUndefined();
    expect(modelRefOfSnapshot({ modelProvider: "prov" })).toBeUndefined();
    expect(modelRefOfSnapshot({})).toBeUndefined();
  });
});
