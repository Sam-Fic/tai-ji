// src/execution/__tests__/group-tracker-fs.test.ts
//
// [subagent-domain-redesign §6.3 M2] GroupTracker 真文件系统协作测试（集成池，
// TAIJI_TEST_INTEGRATION=1 真跑；MF-6 拆分——纯逻辑规格在 group-tracker.test.ts）。
// 覆盖：rebuildGroupMembers fold 重建（读 .events）、runGroupSessionReconcile 装配
// 行为（fold 重建 → 整表替换 → due 补投）、createGroupTracker 交付面接线
// （unregisterGroupPending 映射 + collectKey 申报——MF-5 装配链）。

import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { configureNotifyDomain, resetNotifyDomainForTests, type DeliveryPortHandle } from "../../core/notify-ports.ts";
import { createGroupTracker, runGroupSessionReconcile } from "../notify/group-assembly.ts";
import { rebuildGroupMembers } from "../notify/group-tracker.ts";
import { groupCollectId } from "../domain/group-types.ts";
import type { SubagentRecordView } from "../assembly/types.ts";
import { edgeRec, makeTracker } from "./group-tracker-fixtures.ts";

/** 成员全文假体（createGroupTracker deps 的 fullRecordOf 面 = SubagentRecordView）。 */
function fullRec(id: string, over: Partial<SubagentRecordView> = {}): SubagentRecordView {
  return {
    id,
    agent: "w",
    task: "t",
    slug: id,
    status: "idle",
    mode: "background",
    startedAt: 1000,
    rootSessionId: "sess-current",
    parentRecordId: undefined,
    depth: 0,
    endedAt: undefined,
    turns: 1,
    totalTokens: 0,
    model: undefined,
    thinkingLevel: undefined,
    eventLog: [],
    displayItems: [],
    sessionFile: "sess-1.jsonl",
    ...over,
  } as SubagentRecordView;
}

describe("rebuildGroupMembers（fold 重建，真 FS）", () => {
  it("带 groupId 帧按归属入表；崩溃即空闲（fold running → idle + interrupted-by-restart）", async () => {
    const { writeFileSync } = await import("node:fs");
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

describe("runGroupSessionReconcile（装配行为，真 FS fold）", () => {
  it("fold 重建进 tracker → due 补投；已 covered 不重投；装配窗外异常不挂", async () => {
    const { writeFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "grp-reconcile-"));
    try {
      const created = (id: string, groupId: string) => JSON.stringify({
        type: "record-created", seq: 1, ts: 1000, id, agent: "w", task: "t", slug: id,
        origin: "tool", rootSessionId: "s", depth: 0, mode: "background", startedAt: 1000, groupId,
      });
      const idle = (id: string) => JSON.stringify({ type: "record-execution-idle", seq: 2, ts: 2000, id, round: 1, stopReason: "stop" });
      writeFileSync(join(dir, "sa-a.events"), [created("sa-a", "g1"), idle("sa-a")].join("\n"));

      // ① 未 covered → 对账补投（唯一非边沿入口；deliver 假体不写账本 → ②仍 due）。
      const first = makeTracker([], undefined);
      runGroupSessionReconcile(first.tracker, { recordsDir: () => dir, baselineRecordId: () => undefined });
      expect(first.deliveries).toHaveLength(1);
      expect(first.deliveries[0]).toMatchObject({ groupId: "g1", delivery: 1 });
      expect(first.deliveries[0].members.map((m) => m.id)).toEqual(["sa-a"]);

      // ② 账本 covered（notify 条目）→ 对账不重投。
      const covered = makeTracker([{
        customType: "subagent-group-notify",
        details: { groupId: "g1", members: [{ subagentId: "sa-a", epoch: 0, round: 1 }] },
      }]);
      runGroupSessionReconcile(covered.tracker, { recordsDir: () => dir, baselineRecordId: () => undefined });
      expect(covered.deliveries).toHaveLength(0);

      // ③ 装配窗外异常（recordsDir 未定位 throw）→ 对账不挂（tracker 零触碰）。
      expect(() =>
        runGroupSessionReconcile(makeTracker().tracker, {
          recordsDir: () => {
            throw new Error("records dir unavailable");
          },
          baselineRecordId: () => undefined,
        }),
      ).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
});

describe("createGroupTracker（交付面接线，真 FS 文件 + 假 port）", () => {
  let dir: string;
  let fake: { handle: DeliveryPortHandle; envelopes: Array<{ id: string | undefined; collectKey: string[] | undefined; content: string; details: Record<string, unknown> }> };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "grp-assembly-"));
    const seen = new Set<string>();
    const envelopes: Array<{ id: string | undefined; collectKey: string[] | undefined; content: string; details: Record<string, unknown> }> = [];
    const handle: DeliveryPortHandle = {
      deliver(envelope, opts) {
        const id = envelope.id ?? "gen";
        if (seen.has(id)) return { kind: "swallowed" as const, reason: "seen" };
        seen.add(id);
        const payload = envelope.payload as { content: string; details: Record<string, unknown> };
        envelopes.push({ id: envelope.id, collectKey: opts?.collectKey, content: payload.content, details: payload.details });
        return { kind: "accepted" as const, id };
      },
      flush: () => {},
    };
    fake = { handle, envelopes };
    configureNotifyDomain({ getDeliveryPort: () => handle });
  });

  afterEach(() => {
    resetNotifyDomainForTests();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("边沿 due → 文件写 artifactsDir + collectKey 申报组键 + unregisterPending 收到 groupCollectId 映射（MF-5 装配链）", () => {
    const unregistered: Array<{ id: string; reason: string }> = [];
    const tracker = createGroupTracker({
      baselineRecordId: () => undefined,
      readLedgerEntries: () => [],
      fullRecordOf: (id) => (id === "sa-a" ? fullRec("sa-a", { result: "member body" }) : undefined),
      artifactsDir: () => dir,
      unregisterPending: (id, reason) => unregistered.push({ id, reason }),
      getPi: () => null,
    });
    tracker.onMemberEdge(edgeRec({ id: "sa-a", groupId: "g1", executionPhase: "idle", roundIndex: 1 }), "round-idle");

    // 文件写盘（交付主通道）+ port 载荷申报 collectKey = groupCollectId("g1")。
    expect(existsSync(join(dir, "subagent-group-g1-1.md"))).toBe(true);
    expect(readFileSync(join(dir, "subagent-group-g1-1.md"), "utf-8")).toContain("member body");
    expect(fake.envelopes).toHaveLength(1);
    expect(fake.envelopes[0].collectKey).toEqual([groupCollectId("g1")]);
    // 组级 pending 注销映射：tracker 的 groupId → 宿主通道的 groupCollectId + "completed"
    // （collect_results 等待集释放键；删该行映射 = 等待集永不释放）。
    expect(unregistered).toEqual([{ id: groupCollectId("g1"), reason: "completed" }]);
  });
});
