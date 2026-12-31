// handled-settlement 单测：disposition=handled 的结算分派（结算门 → 事件位预筛 →
// get_state isStreaming 主判据 → EOF 收割）。child 用 EventEmitter + fake stdin。

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ChildProcess } from "node:child_process";

import { createHandledSettlement } from "../handled-settlement.ts";
import { makeFakeChild, writtenFrames, type FakeChild } from "./fake-child.ts";
import type { RunEndState, SessionIdentityTracker } from "../spawn-run-pump.ts";
import type { SpawnRunParams } from "../spawn-runner.ts";

const fakeChild = (): FakeChild => makeFakeChild({ pid: 801, withStdinEnd: true });


/** SessionIdentityTracker 最小 stub：登记表捕获 resolver 供测试回灌 get_state 应答。 */
function fakeIdentity() {
  const resolvers = new Map<string, (data: unknown) => void>();
  const identity: SessionIdentityTracker = {
    sessionId: undefined,
    sessionFile: undefined,
    noteHeader: () => {},
    addStateListener: (id: string, resolver: (data: unknown) => void) => {
      resolvers.set(id, resolver);
    },
    dispatchStateResponse: () => false,
    applyGetStateFields: () => {},
    fallbackSessionFileByHeaderId: () => {},
    clearStateListeners: () => {},
  };
  const answerLastQuery = (data: unknown): void => {
    const ids = [...resolvers.keys()];
    const last = ids[ids.length - 1];
    if (last === undefined) throw new Error("no state listener registered");
    resolvers.get(last)?.(data);
  };
  return { identity, answerLastQuery };
}

/** 装配 handled 结算分派并立即触发回调（回读段用例共用——metrics 重复块消重）。 */
function armAndTrigger(child: FakeChild, runEnd: RunEndState = makeRunEnd()) {
  const { identity, answerLastQuery } = fakeIdentity();
  createHandledSettlement(child as unknown as ChildProcess, makeParams(), identity, runEnd)();
  return { identity, answerLastQuery, runEnd };
}

function makeRunEnd(overrides: Partial<RunEndState> = {}): RunEndState {
  return {
    endedCleanly: false,
    bashPendingTaskIds: new Set<string>(),
    exitResolved: false,
    ...overrides,
  } as RunEndState;
}

function makeParams(signal?: AbortSignal): SpawnRunParams {
  return { subagentId: "sa-1", task: "task", ...(signal !== undefined ? { signal } : {}) } as unknown as SpawnRunParams;
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createHandledSettlement", () => {
  it("结算门：exitPromise 已结（exitResolved=true）→ 短路，不发 get_state", () => {
    const child = fakeChild();
    const { identity } = fakeIdentity();
    const runEnd = makeRunEnd({ exitResolved: true });
    createHandledSettlement(child as unknown as ChildProcess, makeParams(), identity, runEnd)();
    expect(writtenFrames(child)).toHaveLength(0);
    expect(runEnd.promptHandledNoRun).toBeUndefined();
  });

  it("结算门：取消赛跑（signal aborted）→ 短路", () => {
    const child = fakeChild();
    const { identity } = fakeIdentity();
    const ac = new AbortController();
    ac.abort();
    const runEnd = makeRunEnd();
    createHandledSettlement(child as unknown as ChildProcess, makeParams(ac.signal), identity, runEnd)();
    expect(writtenFrames(child)).toHaveLength(0);
    expect(runEnd.exitResolved).toBe(false);
  });

  it("事件位预筛：已见 run 活动（sawAgentActivity）→ 不做查询，继续等 settled", () => {
    const child = fakeChild();
    const { identity } = fakeIdentity();
    const runEnd = makeRunEnd({ sawAgentActivity: true });
    createHandledSettlement(child as unknown as ChildProcess, makeParams(), identity, runEnd)();
    expect(writtenFrames(child)).toHaveLength(0);
    expect(runEnd.exitResolved).toBe(false);
  });

  it("isStreaming=true（执行在途）→ 不结算（B 形态，继续等既有通路）", async () => {
    const child = fakeChild();
    const { identity, answerLastQuery, runEnd } = armAndTrigger(child);
    answerLastQuery({ isStreaming: true });
    await drainMicrotasks();
    expect(runEnd.exitResolved).toBe(false);
    expect(runEnd.promptHandledNoRun).toBeUndefined();
    expect(child.stdin?.end).not.toHaveBeenCalled();
  });

  it("isStreaming=undefined（无应答/失败帧）→ 不判定（事实不足不产推断）", async () => {
    const child = fakeChild();
    const { identity, answerLastQuery, runEnd } = armAndTrigger(child);
    answerLastQuery({ isStreaming: "not-a-boolean" });
    await drainMicrotasks();
    expect(runEnd.exitResolved).toBe(false);
  });

  it("isStreaming=false → A 形态立即轮终：置标记 + resolve(0) + stdin EOF 收割", async () => {
    const child = fakeChild();
    const resolveChatRun = vi.fn();
    const { identity, answerLastQuery, runEnd } = armAndTrigger(child, makeRunEnd({ resolveChatRun }));
    answerLastQuery({ isStreaming: false });
    await drainMicrotasks();
    expect(runEnd.promptHandledNoRun).toBe(true);
    expect(runEnd.exitResolved).toBe(true);
    expect(resolveChatRun).toHaveBeenCalledWith(0);
    expect(child.stdin?.end).toHaveBeenCalledTimes(1);
  });

  it("查询窗内 run 已结（exitResolved 赛跑短路）→ 应答迟到不动作", async () => {
    const child = fakeChild();
    const resolveChatRun = vi.fn();
    const { identity, answerLastQuery, runEnd } = armAndTrigger(child, makeRunEnd({ resolveChatRun }));
    runEnd.exitResolved = true;
    answerLastQuery({ isStreaming: false });
    await drainMicrotasks();
    expect(resolveChatRun).not.toHaveBeenCalled();
    expect(runEnd.promptHandledNoRun).toBeUndefined();
  });

  it("查询窗内宿主取消（signal aborted）→ 不结算", async () => {
    const child = fakeChild();
    const { identity, answerLastQuery } = fakeIdentity();
    const ac = new AbortController();
    const runEnd = makeRunEnd();
    createHandledSettlement(child as unknown as ChildProcess, makeParams(ac.signal), identity, runEnd)();
    ac.abort();
    answerLastQuery({ isStreaming: false });
    await drainMicrotasks();
    expect(runEnd.exitResolved).toBe(false);
  });

  it("stdin 写入同步抛错（通道死亡）→ 无应答不判定，不悬挂", async () => {
    const child = fakeChild();
    if (child.stdin !== null) {
      child.stdin.write = vi.fn(() => {
        const err = new Error("write after end") as NodeJS.ErrnoException;
        err.code = "EPIPE";
        throw err;
      });
    }
    const { identity } = fakeIdentity();
    const runEnd = makeRunEnd();
    createHandledSettlement(child as unknown as ChildProcess, makeParams(), identity, runEnd)();
    await drainMicrotasks();
    expect(runEnd.exitResolved).toBe(false);
    expect(runEnd.promptHandledNoRun).toBeUndefined();
  });
});
