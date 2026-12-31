// src/execution/__tests__/subagent-store-group-edges.test.ts
//
// [subagent-domain-redesign §6.3 M2 / MF-5] store 六原语组边沿发射规格（默认池）。
// 七处 emitMemberEdge（register×2 / round-started / round-idle / settled /
// settled-out / archived）逐原语驱动，钉边沿参数与时序：
//   - round-idle 在 rec.result 写后（观察者回调内现读 record.result）；
//   - register 首事件边沿在入索引后（.then 内——事件面假体手动放行落盘 promise）；
//   - 冷路径（磁盘已有创建事件）不发射；首事件失败不发射。
// 事件面（eventStreamFace）为私有字段，本文件经 Object.defineProperty 注入假体——
// register 首事件/冷路径的时序语义属 mock 型逻辑，真盘面归 record-store-persistence-suite。
// 装配链（service:387 接线 / reconcile 行为）见 group-assembly-wiring.test.ts 与
// group-tracker-fs.test.ts。
// 另含 markResumed 异进程占用探针回归锚（S-1-1：死分支修复——同属 store 原语 mock 型
// 逻辑；真实 .alive 盘面归门控持久化套件）。

import { beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

// alive-store partial mock：探针/写权面换 spy（磁盘零触达）。既有用例不设 sessionFile
// 零触达；spies 由 markResumed 探针块自控基线。
const { foreignLiveSpy, writeAliveMarkerSpy, removeAliveMarkerSpy } = vi.hoisted(() => ({
  foreignLiveSpy: vi.fn<() => { pid: number; id: string; startedAt: number } | undefined>(),
  writeAliveMarkerSpy: vi.fn(),
  removeAliveMarkerSpy: vi.fn(),
}));
vi.mock("../persistence/alive-store.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../persistence/alive-store.ts")>();
  return {
    ...actual,
    findForeignLiveInstance: foreignLiveSpy,
    writeAliveMarker: writeAliveMarkerSpy,
    removeAliveMarker: removeAliveMarkerSpy,
  };
});

import { createSubagentState } from "../persistence/subagent-execution.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import { ReopenDeniedError } from "../domain/subagent-types.ts";
import { SubagentStore } from "../persistence/subagent-store.ts";
import type { MemberEdgeKind } from "../domain/group-types.ts";

function makeRecord(id: string): SubagentState {
  return createSubagentState(id, {
    agent: "worker",
    model: "m",
    task: "t",
    slug: "group-edges",
    startedAt: 1000,
    mainSessionId: "sess-current",
  });
}

/** 边沿记录假体面（record + kind，观察者回调内可断言 store 现态）。 */
type EdgeLog = Array<{ rec: SubagentState; kind: MemberEdgeKind; inIndexAtEmit: boolean }>;

function observe(store: SubagentStore): EdgeLog {
  const log: EdgeLog = [];
  store.setMemberEdgeObserver((rec, kind) => {
    log.push({ rec, kind, inIndexAtEmit: store.getMutable(rec.id) !== undefined });
  });
  return log;
}

describe("store 六原语组边沿发射（MF-5：删任一 emit 行即红）", () => {
  it("register（纯内存形态）：同步发射 register，且入索引后才发射", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-reg");
    await store.register(rec);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ kind: "register" });
    expect(log[0].rec.id).toBe("sa-reg");
    // 入索引后发射（观察者回调时点现读内存表）。
    expect(log[0].inIndexAtEmit).toBe(true);
  });

  it("startTurn：started=true 发射 round-started；unknown id（false）不发射", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const log = observe(store);
    await store.register(makeRecord("sa-sr"));
    expect(store.startTurn("sa-sr")).toBe(true);
    expect(store.startTurn("sa-unknown")).toBe(false);
    expect(log.map((e) => e.kind)).toEqual(["register", "turn-started"]);
    expect(log[1].inIndexAtEmit).toBe(true);
  });

  it("settleTurn：round-idle 在 rec.result 写后发射（回调内现读）；CAS 拒绝不发射", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-idle");
    await store.register(rec);
    expect(store.settleTurn("sa-idle", { kind: "success", content: "round text" })).toBe(true);
    expect(log.map((e) => e.kind)).toEqual(["register", "turn-ended"]);
    // 时序：观察者回调时点 result 已写（发射在 settleTurnImpl 之后）。
    expect((log[1].rec as SubagentState).result).toBe("round text");
    // 重复 settle（CAS false）不发射。
    expect(store.settleTurn("sa-idle", { kind: "failed", reason: "late" })).toBe(false);
    expect(log).toHaveLength(2);
  });

  it("settleSession：settled 发射（stopReason 入参原样）；CAS 拒绝不发射", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-ss");
    await store.register(rec);
    expect(store.settleSession(rec, "interrupted")).toBe(true);
    expect(log.map((e) => e.kind)).toEqual(["register", "settled"]);
    // 重复收口（CAS false）不发射。
    expect(store.settleSession(rec, "interrupted")).toBe(false);
    expect(log).toHaveLength(2);
  });

  it("settleOut：settled-out 发射；幂等重入同发射（同指纹由交付面 port 判重承接）", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-so");
    await store.register(rec);
    expect(store.settleOut(rec)).toBe(true);
    expect(store.settleOut(rec)).toBe(true); // 幂等恒 true（原语不拒绝重入）
    // 发射随 true 走：两次收口各一条 settled-out——组侧同指纹重投由 port 账本判重吞。
    expect(log.filter((e) => e.kind === "settled-out")).toHaveLength(2);
  });

  it("archive：archived 发射（内存出册；组身份不随出册消失由 tracker 侧承接）", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-arch");
    await store.register(rec);
    store.archive(rec);
    expect(log.map((e) => e.kind)).toEqual(["register", "archived"]);
  });

  it("观察者缺省 no-op：未注入观察者时六原语照常工作（发射点零副作用）", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const rec = makeRecord("sa-noop");
    await expect(store.register(rec)).resolves.toBeUndefined();
    expect(store.startTurn("sa-noop")).toBe(true);
    expect(store.settleTurn("sa-noop", { kind: "success", content: "x" })).toBe(true);
    expect(store.settleSession(rec, "interrupted")).toBe(false); // 回合已 idle，CAS 拒绝
    store.archive(rec);
    expect(store.getMutable("sa-noop")).toBeUndefined();
  });
});

describe("register 首事件/冷路径边沿时序（事件面假体注入）", () => {
  /** 构造带假事件面的 store（foldOf/syncCreation 可编程；私有字段注入——mock 型单测）。 */
  function storeWithFakeFace(behavior: {
    identityAtFold: unknown;
    syncCreation?: (rec: SubagentState) => Promise<void>;
  }): SubagentStore {
    const store = new SubagentStore(() => "/unused-sessions");
    const fakeFace = {
      foldOf: () => ({ identity: behavior.identityAtFold, anchor: undefined, turn: undefined, reopenGeneration: undefined, turnReceipt: undefined, settled: undefined, reopened: undefined }),
      syncCreation: behavior.syncCreation ?? (() => Promise.resolve()),
      syncAnchor: vi.fn(),
      settleViaRunLog: vi.fn(),
      appendRunLog: vi.fn(),
    };
    Object.defineProperty(store, "eventStreamFace", { value: fakeFace, configurable: true });
    return store;
  }

  it("首事件路径：落盘 promise 放行前不入索引不发射；放行后入索引 → 边沿（.then 内）", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = storeWithFakeFace({ identityAtFold: undefined, syncCreation: () => gate });
    const log = observe(store);
    const rec = makeRecord("sa-first");

    const pending = store.register(rec);
    // 首事件未落盘：内存表空、零边沿（U5 不变量「内存有 ⟺ 磁盘有创建事件」的发射侧投影）。
    expect(store.getMutable("sa-first")).toBeUndefined();
    expect(log).toHaveLength(0);
    release();
    await pending;
    expect(log).toHaveLength(1);
    expect(log[0].kind).toBe("register");
    // 入索引后才发射（emit 在 .then 内、records.set 之后——观察者时点现读为证）。
    expect(log[0].inIndexAtEmit).toBe(true);
  });

  it("冷路径（磁盘已有创建事件）：零写入同步入索引，不发射 register 边沿", async () => {
    const syncCreation = vi.fn(() => Promise.resolve());
    const store = storeWithFakeFace({ identityAtFold: { id: "sa-cold" }, syncCreation });
    const log = observe(store);
    await store.register(makeRecord("sa-cold"));
    expect(syncCreation).not.toHaveBeenCalled(); // 幂等早退：不触达首事件写
    expect(log).toHaveLength(0); // 冷路径不发射（验收已记形态——revive/重启重注册免重复边沿）
    expect(store.getMutable("sa-cold")).toBeDefined();
  });

  it("首事件落盘失败：register 原样 reject，不入索引不发射（调用链响亮）", async () => {
    const store = storeWithFakeFace({
      identityAtFold: undefined,
      syncCreation: () => Promise.reject(new Error("disk full")),
    });
    const log = observe(store);
    await expect(store.register(makeRecord("sa-fail"))).rejects.toThrow("disk full");
    expect(log).toHaveLength(0);
    expect(store.getMutable("sa-fail")).toBeUndefined();
  });
});

// ── [S-1-1 回归锚] markResumed 异进程占用探针：ReopenDeniedError 兜底复活 ──
//
// 历史缺陷：探针被 if (sessionFile === undefined) 包裹（死分支——锚缺失已先抛错），
// findForeignLiveInstance 永不执行，ReopenDeniedError 兜底失效。本块钉住修复后契约：
// foreign 在册 → 拒绝先于 acquire（「占用拒绝 ≠ acquire 失败」错误语义分离保持）；
// 探针放行 → 正常 acquire（self-pid 声明）+ resumeClosed 翻 running + 入册。
describe("markResumed 异进程占用探针（ReopenDeniedError 兜底复活）", () => {
  beforeEach(() => {
    foreignLiveSpy.mockReset().mockReturnValue(undefined);
    writeAliveMarkerSpy.mockReset();
    removeAliveMarkerSpy.mockReset();
  });

  /** resume 形态 record：锚在（sessionFile 必填——markResumed 锚检查前置）+ status=idle（resume CAS 源）。 */
  function makeResumeRecord(id: string): SubagentState {
    const rec = makeRecord(id);
    rec.sessionFile = `/unused-sessions/${id}.jsonl`;
    rec.status = "idle";
    return rec;
  }

  it("异进程活实例在册 → ReopenDeniedError（拒绝先于 acquire，不声明写权、不翻内存、不入册）", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const rec = makeResumeRecord("sa-resume-blocked");
    foreignLiveSpy.mockReturnValue({ pid: 4242, id: rec.id, startedAt: Date.now() });

    expect(() => store.markResumed(rec, true)).toThrow(ReopenDeniedError);
    // 探针以锚（sessionFile）为查询键；拒绝在 acquire 之前（写权零声明）。
    expect(foreignLiveSpy).toHaveBeenCalledWith("/unused-sessions/sa-resume-blocked.jsonl");
    expect(writeAliveMarkerSpy).not.toHaveBeenCalled();
    expect(rec.status).toBe("idle");
    expect(store.getMutable(rec.id)).toBeUndefined();
  });

  it("探针放行（无 foreign）→ 正常 acquire（self-pid 写权声明）+ resumeClosed 翻 running + 入册", async () => {
    const store = new SubagentStore(() => "/unused-sessions");
    const rec = makeResumeRecord("sa-resume-pass");

    store.markResumed(rec, true);

    // acquire-first：写权声明（self-pid，声明键 = sessionFile）先于内存翻边。
    expect(writeAliveMarkerSpy).toHaveBeenCalledTimes(1);
    expect(writeAliveMarkerSpy.mock.calls[0]?.[0]).toBe("/unused-sessions/sa-resume-pass.jsonl");
    expect(writeAliveMarkerSpy.mock.calls[0]?.[1]).toMatchObject({ pid: process.pid, id: rec.id });
    expect(rec.status).toBe("running");
    await vi.waitFor(() => expect(store.getMutable(rec.id)).toBeDefined());
  });
});
