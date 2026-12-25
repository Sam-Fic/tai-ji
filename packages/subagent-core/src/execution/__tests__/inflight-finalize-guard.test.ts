// inflight-finalize-guard.test.ts
//
// 纯 mock 单测（零 fs / 零真实子进程 / 零 sleep，deferred 事件驱动释放）：
// trySettleLegacyClosed 已把成员 CAS 置 idle、doFinalizeRecord 仍在 Step 0 collectPatch
// 等 IO 的窗口内：
// ① SubagentStore.hasInFlightFinalize = true；
// ② resumeWorkflowMemberRecord 返回 inFlight 且不翻活（防旧 finalize 稍后覆写）；
// ③ findRunningMembers 判未释放；
// 窗口结束（完成或抛错）后跟踪按 promise 身份清除，成员可正常 resume。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { collectPatchMock } = vi.hoisted(() => ({ collectPatchMock: vi.fn() }));
vi.mock("../worktree/worktree-patch-collection.ts", () => ({
  collectWorktreePatch: (...args: unknown[]) => collectPatchMock(...args),
}));

import { createSubagentState, trySettleLegacyClosed } from "../persistence/subagent-execution.ts";
import { SubagentStore } from "../persistence/subagent-store.ts";
import { SubagentService } from "../subagent-service.ts";
import { SubagentLifecycle } from "../service/subagent-lifecycle.ts";
import { WorkflowDispatch } from "../service/workflow-dispatch.ts";
import { registerMemberRecord, resetMemberReusePoolsForTest } from "../service/member-reuse-pool.ts";
import type { MemberResumeOutcome, WorkflowDispatchDeps } from "../service/workflow-dispatch.ts";
import type { ModelConfigService } from "../assembly/model-config-service.ts";
import type { NotifyHost } from "../notify/notify-host.ts";
import type { WorktreeManager } from "../worktree/worktree-manager.ts";
import type { SubagentResult, SubagentState } from "../domain/subagent-model.ts";
import { makeDispatchPendingHarness } from "./helpers/workflow-dispatch-pending-harness.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMember(id: string, runId: string): SubagentState {
  const record = createSubagentState(id, {
    agent: "general-purpose",
    task: "调研",
    slug: "research",
    startedAt: 1000,
    engine: "zcode",
    origin: "workflow",
    parentRunId: runId,
  });
  record.status = "running";
  return record;
}

function resumeMemberViaService(store: SubagentStore, subagentId: string): MemberResumeOutcome {
  const fn = (
    SubagentService.prototype as unknown as {
      resumeWorkflowMemberRecord: (this: unknown, id: string) => MemberResumeOutcome;
    }
  ).resumeWorkflowMemberRecord;
  return fn.call({ store }, subagentId);
}

function makeLifecycle(store: SubagentStore): SubagentLifecycle {
  return new SubagentLifecycle({
    assertReady: () => {},
    getStore: () => store,
    getWorktreeManager: () => ({}) as WorktreeManager,
    getModelService: () => ({}) as ModelConfigService,
    getNotifyHost: () => ({ emitPendingUnregister: vi.fn() }) as unknown as NotifyHost,
    getSessionsDir: () => "",
    getPi: () => null,
    onRecordFinalizedCleanup: vi.fn(),
    abortContinuationTurn: vi.fn(),
    hasActiveContinuationTurn: () => false,
  });
}

const RESULT: SubagentResult = { text: "done", turns: 1, durationMs: 10, success: true, sessionId: "s", toolCalls: [] };

beforeEach(() => {
  collectPatchMock.mockReset();
  resetMemberReusePoolsForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMemberReusePoolsForTest();
});

describe("SubagentStore.inFlightFinalize 跟踪", () => {
  it("trackInFlightFinalize 按 promise 身份删除：旧 promise settle 不清新 promise 条目", async () => {
    const store = new SubagentStore(() => "");
    const d1 = deferred();
    const d2 = deferred();
    store.trackInFlightFinalize("sa-x", d1.promise);
    expect(store.hasInFlightFinalize("sa-x")).toBe(true);
    store.trackInFlightFinalize("sa-x", d2.promise);

    d1.resolve();
    await d1.promise;
    expect(store.hasInFlightFinalize("sa-x")).toBe(true);

    d2.resolve();
    await d2.promise;
    expect(store.hasInFlightFinalize("sa-x")).toBe(false);
  });

  it("finalizeRecord 全程跟踪 doFinalizeRecord（完成与拒绝两条出口均清理）", async () => {
    const store = new SubagentStore(() => "");
    vi.spyOn(store, "markFinalized").mockReturnValue(true);
    const lifecycle = makeLifecycle(store);
    const record = makeMember("sa-finalize-1", "run-a");

    const gate = deferred();
    collectPatchMock.mockImplementationOnce(() => gate.promise);
    expect(trySettleLegacyClosed(record, "gc")).toBe(true);
    const p = lifecycle.finalizeRecord(record, RESULT, "closed", "gc");
    expect(record.status).toBe("idle");
    expect(store.hasInFlightFinalize(record.id)).toBe(true);
    gate.resolve();
    await p;
    expect(store.hasInFlightFinalize(record.id)).toBe(false);

    const record2 = makeMember("sa-finalize-2", "run-a");
    const gate2 = deferred();
    collectPatchMock.mockImplementationOnce(() => gate2.promise);
    expect(trySettleLegacyClosed(record2, "gc")).toBe(true);
    const p2 = lifecycle.finalizeRecord(record2, RESULT, "closed", "gc");
    expect(store.hasInFlightFinalize(record2.id)).toBe(true);
    gate2.reject(new Error("io failed"));
    await expect(p2).rejects.toThrow("io failed");
    expect(store.hasInFlightFinalize(record2.id)).toBe(false);
  });
});

describe("在途 finalize 窗口内 resume / findRunningMembers 竞态防护", () => {
  it("内存命中分支在 resumeClosed 翻活前检查 hasInFlightFinalize → 返回 inFlight 不改 status", async () => {
    const store = new SubagentStore(() => "");
    vi.spyOn(store, "markFinalized").mockReturnValue(true);
    const lifecycle = makeLifecycle(store);
    const record = makeMember("sa-race-1", "run-race");
    (store as unknown as { records: Map<string, SubagentState> }).records.set(record.id, record);

    const gate = deferred();
    collectPatchMock.mockImplementationOnce(() => gate.promise);
    trySettleLegacyClosed(record, "gc");
    const finalizePromise = lifecycle.finalizeRecord(record, RESULT, "closed", "gc");

    const blocked = resumeMemberViaService(store, record.id);
    if (blocked.kind !== "inFlight") throw new Error(`expected inFlight, got ${blocked.kind}`);
    expect(blocked.record.id).toBe(record.id);
    expect(record.status).toBe("idle");

    gate.resolve();
    await finalizePromise;
    expect(store.hasInFlightFinalize(record.id)).toBe(false);

    // 收尾结束后 resume 正常翻活
    const after = resumeMemberViaService(store, record.id);
    expect(after.kind).toBe("resumed");
    expect(record.status).toBe("running");
  });

  it("findRunningMembers 消费 store.hasInFlightFinalize：idle 但 finalize 在途的成员判未释放", async () => {
    const store = new SubagentStore(() => "");
    const record = makeMember("sa-race-2", "run-race-f");
    record.status = "idle";
    record.stopReason = "gc";
    (store as unknown as { records: Map<string, SubagentState> }).records.set(record.id, record);

    const d = deferred();
    store.trackInFlightFinalize(record.id, d.promise);

    const h = makeDispatchPendingHarness();
    const deps = h.deps as WorkflowDispatchDeps & { hasInFlightFinalize?: (id: string) => boolean };
    deps.hasInFlightFinalize = (id) => store.hasInFlightFinalize(id);
    (deps as { peekMemberMemory: (id: string) => SubagentState | undefined }).peekMemberMemory = (id: string) =>
      id === record.id ? record : undefined;
    await registerMemberRecord("run-race-f", "research", record.id, { scanEvents: async () => [] });

    const dispatch = new WorkflowDispatch(deps);
    expect(await dispatch.findRunningMembers("run-race-f", ["research"])).toEqual(["research"]);

    d.resolve();
    await d.promise;
    expect(await dispatch.findRunningMembers("run-race-f", ["research"])).toEqual([]);
  });
});
