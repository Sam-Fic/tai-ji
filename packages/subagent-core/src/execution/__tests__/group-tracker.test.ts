// src/execution/__tests__/group-tracker.test.ts
//
// [subagent-domain-redesign §6.3 M2] GroupTracker 行为规格（边沿 upsert → due → 交付
// 触发；deliver 回调注入假体，零真 FS 零真 port）。覆盖：全 idle 才交付 / 续聊重新
// 交付 / interrupted-by-parent 跳过 / 同指纹不重投（本进程受理集）/ fold 重建对账
// （整表替换 + 崩溃即空闲）/ 成员数与组快照。

import { describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { GroupTracker, rebuildGroupMembers, type TrackedGroupMember } from "../notify/group-tracker.ts";
import type { MemberEdgeRecord } from "../notify/group-tracker.ts";
import { groupDoneKey, groupFingerprint, memberFactKey } from "../domain/group-types.ts";

/** 边沿记录便捷构造（SubagentSession 判据子集）。 */
function edgeRec(over: Partial<MemberEdgeRecord> & { id: string; groupId?: string }): MemberEdgeRecord {
  return {
    parentRecordId: undefined,
    executionPhase: "idle",
    roundIndex: 0,
    reopenGeneration: 0,
    ...over,
  } as MemberEdgeRecord;
}

/** tracker + 交付记录假体装配（deliver 回调同步写回账本——模拟 port 受理 + notify
 *  条目落账的生产形态：details 含 notifyId/delivery/members，账本归并与序号派生的
 *  判据子集与 producer 同源）。同时记录账本读次棱（攻击轮 A4：必然 running 的边沿
 *  零账本读）。 */
function makeTracker(entries: unknown[] = [], baseline: string | undefined = undefined) {
  const deliveries: Array<{ groupId: string; delivery: number; notifyId: string; members: readonly TrackedGroupMember[] }> = [];
  let ledgerReads = 0;
  const tracker = new GroupTracker({
    baselineRecordId: () => baseline,
    readLedgerEntries: () => {
      ledgerReads += 1;
      return entries;
    },
    deliver: (request) => {
      deliveries.push(request);
      entries.push({
        customType: "subagent-group-notify",
        details: {
          groupId: request.groupId,
          notifyId: request.notifyId,
          delivery: request.delivery,
          members: request.members.map((m) => ({
            subagentId: m.id,
            epoch: m.epoch,
            round: m.round,
            ...(m.stopReason !== undefined ? { stopReason: m.stopReason } : {}),
          })),
        },
      });
    },
  });
  return { tracker, deliveries, entries, readsOf: () => ledgerReads };
}

describe("边沿 → due → 交付触发", () => {
  it("register（running）不交付；settleRound（idle）后全 idle → 交付一次；必然 running 的边沿零账本读", () => {
    const { tracker, deliveries, readsOf } = makeTracker();
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "running" }), "register");
    expect(deliveries).toHaveLength(0);
    tracker.onMemberEdge(edgeRec({ id: "sa-b", groupId: "g1", executionPhase: "running" }), "register");
    expect(deliveries).toHaveLength(0);
    // [攻击轮 A4] register / round-started 必然 running → 不可能 due → 零账本读（R4）。
    expect(readsOf()).toBe(0);
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "running", roundIndex: 2 }), "round-started");
    expect(readsOf()).toBe(0);
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(0); // sa-b 仍 running
    tracker.onMemberEdge(edgeRec({ id: "sa-b", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ groupId: "g1", delivery: 1 });
    expect(deliveries[0].members.map((m) => m.id).sort()).toEqual(["sa-a", "sa-b"]);
    expect(readsOf()).toBe(2); // 两次落定边沿各一次账本读（交付时点）
  });

  it("交付后同指纹重边沿不重投（本进程受理集 + 账本 covered 双保险）", () => {
    const { tracker, deliveries } = makeTracker();
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(1);
    // 同成员重复边沿（archive 等）→ 同指纹 → 不重投。
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "archived");
    expect(deliveries).toHaveLength(1);
  });

  it("账本预置已覆盖事实 → 不交付（重启不重投）", () => {
    const ledger = [
      {
        customType: "subagent-group-notify",
        details: { groupId: "g1", members: [{ subagentId: "sa-a", epoch: 0, round: 1 }] },
      },
    ];
    const { tracker, deliveries } = makeTracker(ledger);
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(0);
  });

  it("续聊推进回合 → 下一次交付（deliver 二次调用，序号 +1）", () => {
    const { tracker, deliveries } = makeTracker();
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(1);
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "running", roundIndex: 1 }), "round-started");
    expect(deliveries).toHaveLength(1); // 重新在途：非全 idle，不交付
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 2 }), "round-idle");
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1].delivery).toBe(2);
    expect(deliveries[1].notifyId).not.toBe(deliveries[0].notifyId);
  });

  it("interrupted-by-parent 边沿跳过本成员事实贡献，不吞其余成员的未覆盖事实（攻击轮 A5）", () => {
    const { tracker, deliveries } = makeTracker();
    // 成员 b 先完成回合但交付失败形态未发生（账本空）：b 的 round-idle 已触发过交付？
    // 造形态：b 的 round-idle 在 a skip 边沿之后才来——先验证 skip 边沿不阻断 b。
    tracker.onMemberEdge(
      edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", stopReason: "interrupted-by-parent" }),
      "settled",
    );
    expect(deliveries).toHaveLength(0); // a skip 豁免；b 尚未入表
    tracker.onMemberEdge(edgeRec({ id: "sa-b", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    // b 的事实未覆盖 → 组交付（a 的 skip 事实不阻断、也不触发）。
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].groupId).toBe("g1");
  });

  it("skip 边沿先于他员未覆盖事实到达：不提前 return，同边沿即判他员交付", () => {
    const { tracker, deliveries } = makeTracker();
    // b 先 idle 入表（事实未覆盖，但因 a running 不 due）……用两成员交錯构造：
    tracker.onMemberEdge(edgeRec({ id: "sa-b", groupId: "g1", executionPhase: "running" }), "register");
    tracker.onMemberEdge(edgeRec({ id: "sa-b", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(1); // b 单员即全组 idle → 交付
    // 交付后账本 covered b → 同事实不再重投；a skip 边沿不产生新交付。
    tracker.onMemberEdge(
      edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", stopReason: "interrupted-by-parent" }),
      "settled",
    );
    expect(deliveries).toHaveLength(1);
  });

  it("完成回合后被中断（settled 边沿）→ 终局事实触发交付（攻击轮 A3）", () => {
    const { tracker, deliveries } = makeTracker();
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(1); // 回合事实交付，账本 covered a:0:1
    // 用户 cancel：round 无推进，但宿主中断族落定是新事实 → 必须交付（restart 族同理由）。
    tracker.onMemberEdge(
      edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1, stopReason: "interrupted" }),
      "settled",
    );
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1].members[0]).toMatchObject({ id: "sa-a", round: 1, stopReason: "interrupted" });
  });

  it("崩溃窗对账重放（文件在、通知未投）→ 同幂等键复用既有序号（攻击轮 C / R2）", () => {
    // 账本已有 outbox 条目（受理已落投递日志、notify 未落账的崩溃窗）→ 重放键命中既有 n。
    // 幂等键与 tracker 同源推导（groupDoneKey × groupFingerprint）。
    const notifyId = groupDoneKey("g1", groupFingerprint([{ id: "sa-a", epoch: 0, round: 1 }]));
    const entries = [
      {
        customType: "delivery-port-outbox",
        data: { v: 2, id: notifyId, payload: { kind: "custom", customType: "subagent-group-notify", content: "", display: true, details: { groupId: "g1", delivery: 1 } } },
      },
    ];
    const { tracker, deliveries } = makeTracker(entries);
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].delivery).toBe(1); // 复用账本既有 n，不产生新序号
    expect(deliveries[0].notifyId).toBe(notifyId);
  });

  it("restart 族与用户 cancel 不跳（组仍交付）", () => {
    const { tracker, deliveries } = makeTracker();
    tracker.onMemberEdge(
      edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", stopReason: "interrupted-by-restart", roundIndex: 0 }),
      "settled",
    );
    expect(deliveries).toHaveLength(1);
    const t2 = makeTracker();
    t2.tracker.onMemberEdge(
      edgeRec({ id: "sa-b", groupId: "g2", executionPhase: "idle", stopReason: "interrupted", roundIndex: 0 }),
      "settled",
    );
    expect(t2.deliveries).toHaveLength(1);
  });

  it("归属判据（G4）：非本派发者（parentRecordId ≠ baseline）不入表；本派发者成员正常入表", () => {
    const { tracker, deliveries } = makeTracker([
      { customType: "subagent-group-notify", details: { groupId: "g1", members: [{ subagentId: "sa-b", epoch: 0, round: 1 }] } },
    ], "sa-parent");
    // 顶层进程 baseline=sa-parent 形态下，无父 record 不属本派发者 → 不入表不交付。
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", parentRecordId: undefined, executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(tracker.memberCount("g1")).toBe(0);
    expect(deliveries).toHaveLength(0);
    // 本派发者成员（parent === baseline）入表；事实已 covered → 不交付（只验归属面）。
    tracker.onMemberEdge(edgeRec({ id: "sa-b", groupId: "g1", parentRecordId: "sa-parent", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(tracker.memberCount("g1")).toBe(1);
    expect(deliveries).toHaveLength(0);
  });

  it("无 groupId 的边沿直接忽略（无组路径零开销）", () => {
    const { tracker, deliveries } = makeTracker();
    tracker.onMemberEdge(edgeRec({ id: "sa-a", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(deliveries).toHaveLength(0);
  });

  it("deliver 抛错不炸边沿（留痕 error，事实未覆盖自然重判）", () => {
    const tracker = new GroupTracker({
      baselineRecordId: () => undefined,
      readLedgerEntries: () => [],
      deliver: () => {
        throw new Error("fs boom");
      },
    });
    expect(() =>
      tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle"),
    ).not.toThrow();
    expect(loggerMock.error).toHaveBeenCalled();
  });
});

describe("memberCount / groupStats（派发前上限校验读数）", () => {
  it("含已出册成员（组身份不随 archive 消失）；running 计数反映在途", () => {
    const { tracker } = makeTracker();
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "running" }), "register");
    tracker.onMemberEdge(edgeRec({ id: "sa-b", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");
    expect(tracker.memberCount("g1")).toBe(2);
    expect(tracker.groupStats("g1")).toEqual({ size: 2, running: 1 });
    expect(tracker.memberCount("g-none")).toBe(0);
    expect(tracker.groupStats("g-none")).toEqual({ size: 0, running: 0 });
  });
});

describe("session_start 对账（reconcileGroups + rebuildGroupMembers）", () => {
  it("整表替换：旧表清空 + 重建事实进表 + due 即补投", () => {
    const ledger = [
      { customType: "subagent-group-notify", details: { groupId: "g-old", members: [{ subagentId: "sa-stale", epoch: 0, round: 9 }] } },
    ];
    const { tracker, deliveries } = makeTracker(ledger);
    tracker.onMemberEdge(edgeRec({ id: "sa-stale", groupId: "g-old", executionPhase: "idle", roundIndex: 9 }), "round-idle");
    expect(tracker.memberCount("g-old")).toBe(1);
    expect(deliveries).toHaveLength(0); // 旧组事实已 covered
    tracker.reconcileGroups(
      new Map([["g1", [
        { id: "sa-a", epoch: 0, round: 1, status: "idle", slug: "a", agent: "w", startedAt: 1 },
        { id: "sa-b", epoch: 0, round: 1, status: "idle", slug: "b", agent: "w", startedAt: 1 },
      ]]]),
    );
    expect(tracker.memberCount("g-old")).toBe(0);
    expect(tracker.memberCount("g1")).toBe(2);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].groupId).toBe("g1");
  });

  it("账本已覆盖 → 对账不重投（崩溃补投不重投）", () => {
    const ledger = [
      {
        customType: "subagent-group-notify",
        details: {
          groupId: "g1",
          members: [
            { subagentId: "sa-a", epoch: 0, round: 1 },
            { subagentId: "sa-b", epoch: 0, round: 1 },
          ],
        },
      },
    ];
    const { tracker, deliveries } = makeTracker(ledger);
    tracker.reconcileGroups(
      new Map([["g1", [
        { id: "sa-a", epoch: 0, round: 1, status: "idle", slug: "a", agent: "w", startedAt: 1 },
        { id: "sa-b", epoch: 0, round: 1, status: "idle", slug: "b", agent: "w", startedAt: 1 },
      ]]]),
    );
    expect(deliveries).toHaveLength(0);
  });

  it("账本只有 outbox+ack（collect 收取路径）→ 对账不重投不写文件（攻击轮 MF-2）", () => {
    // collect_results 收取路径：通知不落账（不进 push 管线），账本 = 受理日志 + 收取终局。
    // covered 必须从 ack 回指 outbox 载荷补齐——缺席会让每次 session_start 对账重投
    // 并先写孤儿序号文件（port 侧判重只吞通知不回收文件）。
    const notifyId = groupDoneKey("g1", groupFingerprint([{ id: "sa-a", epoch: 0, round: 1 }]));
    const outboxEntry = {
      customType: "delivery-port-outbox",
      data: { v: 2, id: notifyId, payload: { kind: "custom", customType: "subagent-group-notify", content: "", display: true, details: { groupId: "g1", delivery: 1, members: [{ subagentId: "sa-a", epoch: 0, round: 1 }] } } },
    };
    const withAck = makeTracker([
      outboxEntry,
      { customType: "delivery-port-ack", data: { v: 2, id: notifyId, outcome: "collected" } },
    ]);
    withAck.tracker.reconcileGroups(
      new Map([[
        "g1",
        [{ id: "sa-a", epoch: 0, round: 1, status: "idle", slug: "a", agent: "w", startedAt: 1 }],
      ]]),
    );
    expect(withAck.deliveries).toHaveLength(0); // covered 补齐 → 不重投（文件写在 deliver 内，不投即不写）

    // 对照：同账本去 ack（受理后崩溃于收取前）→ 仍 due 重投（covered 只由 collected ack 补）。
    const withoutAck = makeTracker([{ ...outboxEntry, data: { ...outboxEntry.data } }]);
    withoutAck.tracker.reconcileGroups(
      new Map([[
        "g1",
        [{ id: "sa-a", epoch: 0, round: 1, status: "idle", slug: "a", agent: "w", startedAt: 1 }],
      ]]),
    );
    expect(withoutAck.deliveries).toHaveLength(1);
    expect(withoutAck.deliveries[0].delivery).toBe(1); // 同键重放复用账本序号，不跳号

    // 不计数：ack covered sa-a 后新增未覆盖成员 → 新指纹交付序号 = outbox 唯一交付数 +1，
    // ack 不进序号事实（错计则这里跳到 3）。
    const growWithAck = makeTracker([
      outboxEntry,
      { customType: "delivery-port-ack", data: { v: 2, id: notifyId, outcome: "collected" } },
    ]);
    growWithAck.tracker.reconcileGroups(
      new Map([[
        "g1",
        [
          { id: "sa-a", epoch: 0, round: 1, status: "idle", slug: "a", agent: "w", startedAt: 1 },
          { id: "sa-b", epoch: 0, round: 1, status: "idle", slug: "b", agent: "w", startedAt: 1 },
        ],
      ]]),
    );
    expect(growWithAck.deliveries).toHaveLength(1);
    expect(growWithAck.deliveries[0].delivery).toBe(2);
  });

  it("rebuildGroupMembers：带 groupId 帧按归属入表；崩溃即空闲（fold running → idle + interrupted-by-restart）", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "grp-rebuild-"));
    try {
      const created = (id: string, groupId: string | undefined, parent?: string) => JSON.stringify({
        type: "record-created", seq: 1, ts: 1000, id, agent: "w", task: "t", slug: id,
        origin: "tool", rootSessionId: "s", depth: 0, mode: "background", startedAt: 1000,
        ...(groupId !== undefined ? { groupId } : {}),
        ...(parent !== undefined ? { parentRecordId: parent } : {}),
      });
      const idle = (id: string) => JSON.stringify({ type: "record-execution-idle", seq: 2, ts: 2000, id, round: 1, stopReason: "stop" });
      const running = (id: string) => JSON.stringify({ type: "record-execution-started", seq: 3, ts: 3000, id, round: 1, epoch: 0 });
      // 完成回合后被收终（settled 帧在后）：fold 同持 roundIdle(stop) 与 settled(interrupted)。
      const settled = (id: string, seq: number) => JSON.stringify({ type: "record-settled", seq, ts: 4000, id, stopReason: "interrupted", endedAt: 4000, turns: 1, totalTokens: 10 });
      writeFileSync(join(dir, "sa-a.events"), [created("sa-a", "g1"), idle("sa-a")].join("\n"));
      writeFileSync(join(dir, "sa-b.events"), [created("sa-b", "g1"), idle("sa-b"), running("sa-b")].join("\n"));
      writeFileSync(join(dir, "sa-c.events"), [created("sa-c", undefined)].join("\n"));
      writeFileSync(join(dir, "sa-d.events"), [created("sa-d", "g1", "sa-other-parent")].join("\n"));
      writeFileSync(join(dir, "sa-e.events"), [created("sa-e", "g1"), idle("sa-e"), settled("sa-e", 4)].join("\n"));

      const rebuilt = rebuildGroupMembers(dir, undefined);
      expect([...rebuilt.keys()]).toEqual(["g1"]);
      const members = rebuilt.get("g1")!;
      expect(members.map((m) => m.id).sort()).toEqual(["sa-a", "sa-b", "sa-e"]);
      const a = members.find((m) => m.id === "sa-a")!;
      expect(a).toMatchObject({ status: "idle", round: 1, stopReason: "stop" });
      const b = members.find((m) => m.id === "sa-b")!;
      // fold running = 本世代在途回合已死 → 崩溃即空闲 + restart 停因（显式上报）。
      expect(b).toMatchObject({ status: "idle", round: 1, stopReason: "interrupted-by-restart" });
      // [攻击轮 A2] 停因优先级：settled（收终）优先于 roundIdle（过程）——完成回合后
      // 中断的成员报中断停因，不是被过程帧伪装成 ok。
      const e = members.find((m) => m.id === "sa-e")!;
      expect(e).toMatchObject({ status: "idle", round: 1, stopReason: "interrupted" });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
});
