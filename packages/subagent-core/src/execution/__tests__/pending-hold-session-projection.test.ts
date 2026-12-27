/** trellis-case:case-r3-04 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { pendingBashTaskIdsOf } from "@zhushanwen/extension-protocol";
import { ConversationContinuation, type ContinuationHost } from "../assembly/conversation-continuation.ts";
import { settleTurnToIdle } from "../persistence/subagent-finalize.ts";
import { SubagentStore } from "../persistence/subagent-store.ts";
import { createSubagentState } from "../persistence/subagent-execution.ts";
import { readSessionEntriesFromFile } from "../notify/notify-reconcile.ts";
import { collectActiveRegisterEntries } from "../registry-reconcile/reconcile-sweep.ts";
import type { SubagentState } from "../domain/subagent-model.ts";

function bashRegister(id: string): string {
  return JSON.stringify({
    type: "custom",
    customType: "pending:register",
    data: { id, type: "bash", name: "pnpm test", registeredAt: 1, sessionId: "s1" },
  });
}

function pendingRegister(id: string, type: string): string {
  return JSON.stringify({
    type: "custom",
    customType: "pending:register",
    data: { id, type, name: id, registeredAt: 1, sessionId: "s1" },
  });
}

function unregister(id: string): string {
  return JSON.stringify({
    type: "custom",
    customType: "pending:unregister",
    data: { id, reason: "completed", status: "completed" },
  });
}

function makeRecord(id: string, sessionFile?: string): SubagentState {
  const base = createSubagentState(id, {
    agent: "worker",
    model: "m",
    task: "t",
    slug: "test",
    startedAt: 1000,
    mainSessionId: "sess-current",
    controller: new AbortController(),
  });
  return { ...base, ...(sessionFile !== undefined ? { sessionFile } : {}) };
}

let dir: string;
let store: SubagentStore;

async function seed(id: string, sessionFile?: string): Promise<SubagentState> {
  const rec = makeRecord(id, sessionFile);
  await store.register(rec);
  store.startTurn(id);
  return rec;
}

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), "r3-pending-"));
  store = new SubagentStore(() => dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe("case-r3-04: pending-hold 会话条目投影门", () => {
  it("① Session 条目含 bash pending register → settleTurn 被拒（status 保持 running、无 turn-ended）", async () => {
    const file = join(dir, "s1.jsonl");
    writeFileSync(file, bashRegister("bt-1") + "\n");
    const rec = await seed("r1", file);
    expect(
      store.settleTurn("r1", { kind: "success", content: "done" }),
    ).toBe(false);
    expect(rec.status).toBe("running");
    expect(rec.turnIndex ?? 0).toBe(0);
    expect(rec.result).toBeUndefined();
  });

  it("② unregister 落盘后再 settle → 通过（idle、turnIndex+1）", async () => {
    const file = join(dir, "s2.jsonl");
    writeFileSync(file, bashRegister("bt-1") + "\n");
    const rec = await seed("r2", file);
    expect(store.settleTurn("r2", { kind: "success", content: "first" })).toBe(false);
    appendFileSync(file, unregister("bt-1") + "\n");
    expect(store.settleTurn("r2", { kind: "success", content: "done" })).toBe(true);
    expect(rec.status).toBe("idle");
    expect(rec.turnIndex).toBe(1);
  });

  it("③ 只有非 bash 域 pending → 不挂起", async () => {
    const file = join(dir, "s3.jsonl");
    writeFileSync(file, [pendingRegister("wf-1", "workflow"), pendingRegister("sa-1", "session")].join("\n") + "\n");
    const rec = await seed("r3", file);
    expect(store.settleTurn("r3", { kind: "success", content: "done" })).toBe(true);
    expect(rec.status).toBe("idle");
  });

  it("④ 无 pendingBashTaskIds 入参且无 pending 事实 → 现行行为", async () => {
    const file = join(dir, "s4.jsonl");
    writeFileSync(file, "");
    const rec = await seed("r4", file);
    expect(store.settleTurn("r4", { kind: "success", content: "done" })).toBe(true);
    expect(rec.status).toBe("idle");
  });

  it("⑤ 读不到 sessionFile → 不挂起且留痕（不等待、不重试）", async () => {
    const rec = await seed("r5", undefined);
    expect(store.settleTurn("r5", { kind: "success", content: "done" })).toBe(true);
    expect(rec.status).toBe("idle");
    expect(loggerMock.debug).toHaveBeenCalled();
  });

  it("⑥ CLI 泵共享投影与 core 现算对同一 entries 逐值相等（限 bash 域）", () => {
    const file = join(dir, "s6.jsonl");
    writeFileSync(
      file,
      [
        bashRegister("bt-1"),
        bashRegister("bt-2"),
        pendingRegister("wf-1", "workflow"),
        unregister("bt-1"),
      ].join("\n") + "\n",
    );
    const entries = readSessionEntriesFromFile(file);
    const cliProjection = pendingBashTaskIdsOf(entries);
    const coreActive = collectActiveRegisterEntries(file)
      .filter((e) => e.type === "bash")
      .map((e) => e.id);
    expect(cliProjection).toEqual(["bt-2"]);
    expect(cliProjection).toEqual(coreActive);
  });

  it("陈旧 register（盘中无注销）在调用方传入本次回合 ids=[] 时不阻塞 settle（调用方权威）", async () => {
    const file = join(dir, "s7.jsonl");
    writeFileSync(file, bashRegister("bt-stale") + "\n");
    const rec = await seed("r7", file);
    // 调用方（引擎/CLI 事件流）本次回合无 pending → 显式传 []，文件陈旧条目被忽略
    expect(
      store.settleTurn(
        "r7",
        { kind: "success", content: "done" },
        { expect: { reopenGeneration: 0, turn: 0 }, pendingBashTaskIds: [] },
      ),
    ).toBe(true);
    expect(rec.status).toBe("idle");
  });

  it("失败结算不受 pending 门限制（abort/失败可收终）", async () => {
    const file = join(dir, "s8.jsonl");
    writeFileSync(file, bashRegister("bt-1") + "\n");
    const rec = await seed("r8", file);
    expect(store.settleTurn("r8", { kind: "failed", reason: "aborted" })).toBe(true);
    expect(rec.status).toBe("idle");
  });

  it("生产包装 settleTurnToIdle：调用方传入 ids 为权威（陈旧 register 不阻塞）、缺省才读盘 fallback", async () => {
    const file = join(dir, "s9.jsonl");
    writeFileSync(file, bashRegister("bt-stale") + "\n");
    const rec = await seed("r9", file);
    const deps = {
      worktreeManager: {} as never,
      store,
      modelService: {} as never,
      pi: undefined,
      emitUnregister: vi.fn(),
    } as unknown as Parameters<typeof settleTurnToIdle>[0];
    // 调用方（引擎回报）本次回合 ids = [] → 权威，陈旧 register 不阻塞
    expect(
      await settleTurnToIdle(deps, rec, { kind: "success", content: "done" }, { pendingBashTaskIds: [] }),
    ).toBe(true);
    expect(rec.status).toBe("idle");
  });

  it("生产包装 settleTurnToIdle：未传 ids 时回退读盘（陈旧 register 被门住，返回 false）", async () => {
    const file = join(dir, "s10.jsonl");
    writeFileSync(file, bashRegister("bt-stale") + "\n");
    const rec = await seed("r10", file);
    const deps = {
      worktreeManager: {} as never,
      store,
      modelService: {} as never,
      pi: undefined,
      emitUnregister: vi.fn(),
    } as unknown as Parameters<typeof settleTurnToIdle>[0];
    expect(await settleTurnToIdle(deps, rec, { kind: "success", content: "done" })).toBe(false);
    expect(rec.status).toBe("running");
  });

  it("生产路径（ConversationContinuation）：引擎回报 bashPendingTaskIds 作为 gate 透传；落定 false 时不发完成通知", async () => {
    const record = makeRecord("r11", join(dir, "s11.jsonl"));
    record.status = "running";
    const gateCalls: unknown[] = [];
    const notifyComplete = vi.fn();
    let finalizeResult = false;
    const host: ContinuationHost = {
      dispatchChatTurn: vi.fn(),
      finalizeTurnOutcome: async (_rec, _outcome, gate) => {
        gateCalls.push(gate);
        return finalizeResult;
      },
      notifyComplete,
      notifyRecord: vi.fn(),
      killStaleChild: async () => {},
      engineSupportsConversation: () => true,
      resumeClosedRecord: vi.fn(),
      reopenRecord: () => false,
      startTurn: vi.fn(),
      rebuildWorktree: async () => ({ kind: "dispatch", freshSession: false, summaryPrefix: undefined, worktreeNotice: undefined }) as never,
      notifyWorktreeConflict: vi.fn(),
      chatSteerAvailable: () => false,
      issueChatSteer: vi.fn(),
    };
    const cont = new ConversationContinuation(record, host);
    cont.onRunSettled({ content: "ok", engineId: "pi", bashPendingTaskIds: [] } as never);
    await vi.waitFor(() => expect(gateCalls.length).toBe(1));
    // 直接 onRunSettled 不经派发（无捕获元组）→ expect 缺省；pending ids 由 outcome 透传
    expect(gateCalls[0]).toEqual({ pendingBashTaskIds: [] });
    // MF-3：finalize 返回 false（CAS 拒绝 / held）→ 不发完成通知
    expect(notifyComplete).not.toHaveBeenCalled();
    // 落定 true → 发完成通知（对照）
    record.status = "running";
    finalizeResult = true;
    cont.onRunSettled({ content: "ok", engineId: "pi", bashPendingTaskIds: [] } as never);
    await vi.waitFor(() => expect(gateCalls.length).toBe(2));
    expect(notifyComplete).toHaveBeenCalledTimes(1);
  });
});
