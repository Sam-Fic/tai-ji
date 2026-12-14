// src/execution/__tests__/record-store-group-edges.test.ts
//
// [subagent-domain-redesign §6.3 M2 / MF-5] store 六原语组边沿发射规格（默认池）。
// 七处 emitMemberEdge（register×2 / round-started / round-idle / settled /
// settled-out / archived）逐原语驱动，钉边沿参数与时序：
//   - round-idle 在 rec.result 写后（观察者回调内现读 record.result）；
//   - register 首帧边沿在入索引后（.then 内——事件面假体手动放行落盘 promise）；
//   - 冷路径（磁盘已有创建帧）不发射；首帧失败不发射。
// 事件面（eventStreamFace）为私有字段，本文件经 Object.defineProperty 注入假体——
// register 首帧/冷路径的时序语义属 mock 型逻辑，真盘面归 record-store-persistence-suite。
// 装配链（service:387 接线 / reconcile 行为）见 group-assembly-wiring.test.ts 与
// group-tracker-fs.test.ts。

import { describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { createSubagentSession } from "../persistence/execution-record.ts";
import type { SubagentSession } from "../domain/record-model.ts";
import { SubagentRecordStore } from "../persistence/record-store.ts";
import type { MemberEdgeKind } from "../domain/group-types.ts";

function makeRecord(id: string): SubagentSession {
  return createSubagentSession(id, {
    agent: "worker",
    model: "m",
    mode: "background",
    taskPrompt: "t",
    slug: "group-edges",
    startedAt: 1000,
    rootSessionId: "sess-current",
  });
}

/** 边沿记录假体面（record + kind，观察者回调内可断言 store 现态）。 */
type EdgeLog = Array<{ rec: SubagentSession; kind: MemberEdgeKind; inIndexAtEmit: boolean }>;

function observe(store: SubagentRecordStore): EdgeLog {
  const log: EdgeLog = [];
  store.setMemberEdgeObserver((rec, kind) => {
    log.push({ rec, kind, inIndexAtEmit: store.getMutable(rec.id) !== undefined });
  });
  return log;
}

describe("store 六原语组边沿发射（MF-5：删任一 emit 行即红）", () => {
  it("register（纯内存形态）：同步发射 register，且入索引后才发射", async () => {
    const store = new SubagentRecordStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-reg");
    await store.register(rec);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ kind: "register" });
    expect(log[0].rec.id).toBe("sa-reg");
    // 入索引后发射（观察者回调时点现读内存表）。
    expect(log[0].inIndexAtEmit).toBe(true);
  });

  it("startRound：started=true 发射 round-started；unknown id（false）不发射", async () => {
    const store = new SubagentRecordStore(() => "/unused-sessions");
    const log = observe(store);
    await store.register(makeRecord("sa-sr"));
    expect(store.startRound("sa-sr")).toBe(true);
    expect(store.startRound("sa-unknown")).toBe(false);
    expect(log.map((e) => e.kind)).toEqual(["register", "round-started"]);
    expect(log[1].inIndexAtEmit).toBe(true);
  });

  it("settleRound：round-idle 在 rec.result 写后发射（回调内现读）；CAS 拒绝不发射", async () => {
    const store = new SubagentRecordStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-idle");
    await store.register(rec);
    expect(store.settleRound("sa-idle", { kind: "success", content: "round text" })).toBe(true);
    expect(log.map((e) => e.kind)).toEqual(["register", "round-idle"]);
    // 时序：观察者回调时点 result 已写（发射在 settleRoundImpl 之后）。
    expect((log[1].rec as SubagentSession).result).toBe("round text");
    // 重复 settle（CAS false）不发射。
    expect(store.settleRound("sa-idle", { kind: "failed", reason: "late" })).toBe(false);
    expect(log).toHaveLength(2);
  });

  it("settleSession：settled 发射（stopReason 入参原样）；CAS 拒绝不发射", async () => {
    const store = new SubagentRecordStore(() => "/unused-sessions");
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
    const store = new SubagentRecordStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-so");
    await store.register(rec);
    expect(store.settleOut(rec)).toBe(true);
    expect(store.settleOut(rec)).toBe(true); // 幂等恒 true（原语不拒绝重入）
    // 发射随 true 走：两次收口各一条 settled-out——组侧同指纹重投由 port 账本判重吞。
    expect(log.filter((e) => e.kind === "settled-out")).toHaveLength(2);
  });

  it("archive：archived 发射（内存出册；组身份不随出册消失由 tracker 侧承接）", async () => {
    const store = new SubagentRecordStore(() => "/unused-sessions");
    const log = observe(store);
    const rec = makeRecord("sa-arch");
    await store.register(rec);
    store.archive(rec);
    expect(log.map((e) => e.kind)).toEqual(["register", "archived"]);
  });

  it("观察者缺省 no-op：未注入观察者时六原语照常工作（发射点零副作用）", async () => {
    const store = new SubagentRecordStore(() => "/unused-sessions");
    const rec = makeRecord("sa-noop");
    await expect(store.register(rec)).resolves.toBeUndefined();
    expect(store.startRound("sa-noop")).toBe(true);
    expect(store.settleRound("sa-noop", { kind: "success", content: "x" })).toBe(true);
    expect(store.settleSession(rec, "interrupted")).toBe(false); // 回合已 idle，CAS 拒绝
    store.archive(rec);
    expect(store.getMutable("sa-noop")).toBeUndefined();
  });
});

describe("register 首帧/冷路径边沿时序（事件面假体注入）", () => {
  /** 构造带假事件面的 store（foldOf/syncCreation 可编程；私有字段注入——mock 型单测）。 */
  function storeWithFakeFace(behavior: {
    identityAtFold: unknown;
    syncCreation?: (rec: SubagentSession) => Promise<void>;
  }): SubagentRecordStore {
    const store = new SubagentRecordStore(() => "/unused-sessions");
    const fakeFace = {
      foldOf: () => ({ identity: behavior.identityAtFold, bound: undefined, round: undefined, epoch: undefined, roundIdle: undefined, settled: undefined, reopened: undefined }),
      syncCreation: behavior.syncCreation ?? (() => Promise.resolve()),
      syncBoundEvent: vi.fn(),
      settleViaJournal: vi.fn(),
      appendJournal: vi.fn(),
    };
    Object.defineProperty(store, "eventStreamFace", { value: fakeFace, configurable: true });
    return store;
  }

  it("首帧路径：落盘 promise 放行前不入索引不发射；放行后入索引 → 边沿（.then 内）", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = storeWithFakeFace({ identityAtFold: undefined, syncCreation: () => gate });
    const log = observe(store);
    const rec = makeRecord("sa-first");

    const pending = store.register(rec);
    // 首帧未落盘：内存表空、零边沿（U5 不变量「内存有 ⟺ 磁盘有创建帧」的发射侧投影）。
    expect(store.getMutable("sa-first")).toBeUndefined();
    expect(log).toHaveLength(0);
    release();
    await pending;
    expect(log).toHaveLength(1);
    expect(log[0].kind).toBe("register");
    // 入索引后才发射（emit 在 .then 内、records.set 之后——观察者时点现读为证）。
    expect(log[0].inIndexAtEmit).toBe(true);
  });

  it("冷路径（磁盘已有创建帧）：零写入同步入索引，不发射 register 边沿", async () => {
    const syncCreation = vi.fn(() => Promise.resolve());
    const store = storeWithFakeFace({ identityAtFold: { id: "sa-cold" }, syncCreation });
    const log = observe(store);
    await store.register(makeRecord("sa-cold"));
    expect(syncCreation).not.toHaveBeenCalled(); // 幂等早退：不触达首帧写
    expect(log).toHaveLength(0); // 冷路径不发射（验收已记形态——revive/重启重注册免重复边沿）
    expect(store.getMutable("sa-cold")).toBeDefined();
  });

  it("首帧落盘失败：register 原样 reject，不入索引不发射（调用链响亮）", async () => {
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
