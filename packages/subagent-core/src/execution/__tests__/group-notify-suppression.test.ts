// src/execution/__tests__/group-notify-suppression.test.ts
//
// [组交付覆盖位 / 组派发通知重复修复] 抑制判据行为锁：
//   - 重复机理：本派发者组员的完成信号由组交付（subagent-group-notify + 组结果文件）
//     唯一承载；notify-reconcile 补投的送达痕迹三通道对组通知结构恒不命中（组通知
//     幂等键 = group-done:<groupId>:<指纹>、details 无顶层 id/notifyId 匹配成员键），
//     不排除则每个对账边沿（session_start / agent_settled / resume）把已落定组员
//     复活成第二条全文通知（closed 终态 "completed. Result:" 形态）——组语义双投。
//   - 判据单源：isGroupMemberOfOwnBaseline（G4 镜像——tracker 边沿 / toNotifyRecord
//     漏斗 / 对账候选三处共用同一实现，防手写漂移）；对账侧落位 =
//     isExcludedReconcileRecord 扩展位（排除位三），漏斗侧落位 = toNotifyRecord 静默。
//   - 对称性：漏斗静默与候选排除必须同集合——漏斗拦了、对账复活即修复无效。
//   - patchFile 豁免：组结果文件成员行不含 patch 字段，worktree 组员的 git apply
//     回收指引唯一承载通道是补投 closed 载荷的 patchHint（主路径回合应答是 running
//     形态不带 patchHint）——抑制该成员即丢指引，豁免单投。
//
// 纯 mock 文件（默认池）：编排假 source 零真进程零真磁盘（真文件协作用例在集成池
// notify-reconcile.test.ts，本文件不重复其 fs 面）。

import { describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import {
  isExcludedReconcileRecord,
  isReconcileCandidateRecord,
  runNotifyReconcileMaintenance,
  type NotifyReconcileResult,
  type NotifyReconcileSource,
  type ReconcileNotifyRecord,
} from "../notify/notify-reconcile.ts";
import { isGroupMemberOfOwnBaseline } from "../domain/group-types.ts";
import { NOTIFY_CUSTOM_TYPE, type BgNotifyRecord } from "../notify/notifier.ts";

// ── 假体（ReconcileNotifyRecord 判据子集构造；字段默认值对齐生产装配投影形态）──

function reconcileRecord(over: Partial<ReconcileNotifyRecord> = {}): ReconcileNotifyRecord {
  return {
    id: "sa-x",
    agent: "worker",
    startedAt: 1000,
    status: "idle",
    ...over,
  };
}

/** 组员形态（根层派发：parentSubagentId undefined === baseline undefined → 归属命中）。 */
function ownGroupMember(over: Partial<ReconcileNotifyRecord> = {}): ReconcileNotifyRecord {
  return reconcileRecord({ groupId: "g1", parentSubagentId: undefined, ...over });
}

function makeSource(records: ReconcileNotifyRecord[]): {
  source: NotifyReconcileSource;
  submits: Array<{ record: BgNotifyRecord }>;
} {
  const submits: Array<{ record: BgNotifyRecord }> = [];
  return {
    submits,
    source: {
      listReconcileRecords: () => records,
      readSessionEntries: () => [],
      // 送达痕迹/投递日志事实源留空 = 候选（若未排除）必补投——抑制判据的行为
      // 断言面：排除位命中与否直接由 submits 是否发生承载。
    },
  };
}

async function runReconcile(
  records: ReconcileNotifyRecord[],
  baselineSubagentId: string | undefined,
): Promise<{ result: NotifyReconcileResult; submits: Array<{ record: BgNotifyRecord }> }> {
  const { source, submits } = makeSource(records);
  const result = await runNotifyReconcileMaintenance({
    reason: "test",
    source,
    notifyCustomType: NOTIFY_CUSTOM_TYPE,
    submitNotify: (record) => submits.push({ record }),
    baselineSubagentId: () => baselineSubagentId,
  });
  return { result, submits };
}

// ── ① 组内成员终态通知被抑制（对账侧——重复修复的主落点）──

describe("对账候选排除：本派发者组员（组交付覆盖位）", () => {
  it("ok 形态组员（回合结束收尾 idle）不补投——组交付承载完成信号", async () => {
    const { result, submits } = await runReconcile(
      [ownGroupMember({ id: "sa-ok", round: 1 })],
      undefined,
    );
    // 候选状态位命中（idle 无 closedReason）但组交付覆盖位排除——不进补投。
    expect(isReconcileCandidateRecord({ status: "idle" })).toBe(true);
    expect(result.redelivered).toEqual([]);
    expect(submits).toHaveLength(0);
  });

  it("failed 形态组员（回合失败停因）不补投——组交付 failed 行已覆盖 error 事实", async () => {
    const { result, submits } = await runReconcile(
      [ownGroupMember({ id: "sa-failed", stopReason: "error", lastRound: { result: "partial" } })],
      undefined,
    );
    expect(result.redelivered).toEqual([]);
    expect(submits).toHaveLength(0);
  });

  it("cancelled 形态组员（宿主中断/重开族停因）不补投——组交付 cancelled 行已覆盖", async () => {
    const { result, submits } = await runReconcile(
      [ownGroupMember({ id: "sa-cancelled", stopReason: "interrupted" })],
      undefined,
    );
    expect(result.redelivered).toEqual([]);
    expect(submits).toHaveLength(0);
  });
});

// ── ② groupId 非空但非本 baseline → 不抑制（组交付不会覆盖它，抑制即丢通知）──

describe("跨派发者组员不排除（G4 不命中）", () => {
  it("补投照常发生（该 record 无组交付覆盖，补投是完成信号唯一恢复通道）", async () => {
    const { result, submits } = await runReconcile(
      // baseline=undefined（根层）下 parentSubagentId=sa-other 的组员属别的派发者树。
      [reconcileRecord({ id: "sa-foreign", groupId: "g1", parentSubagentId: "sa-other" })],
      undefined,
    );
    expect(result.redelivered).toEqual(["sa-foreign"]);
    expect(submits).toHaveLength(1);
    expect(submits[0].record.id).toBe("sa-foreign");
  });

  it("嵌套形态：baseline 命中本派发者嵌套组员、放过他树组员（同谓词两侧互斥）", async () => {
    const baseline = "sa-dispatcher";
    const { result, submits } = await runReconcile(
      [
        ownGroupMember({ id: "sa-nested-own", parentSubagentId: baseline }),
        reconcileRecord({ id: "sa-nested-foreign", groupId: "g1", parentSubagentId: "sa-someone-else" }),
      ],
      baseline,
    );
    expect(result.redelivered).toEqual(["sa-nested-foreign"]);
    expect(submits.map((s) => s.record.id)).toEqual(["sa-nested-foreign"]);
  });
});

// ── ③ status=running 回合应答不抑制（续聊通道；补投候选结构性不含 running）──

describe("running 回合应答不受组抑制影响", () => {
  it("running record 恒非补投候选（回合通知有下一回合边沿自然重发，不属补投对象）", () => {
    expect(isReconcileCandidateRecord({ status: "running" })).toBe(false);
    // 判据面锁定：组员抑制谓词不消费 status——running 载荷的投递通道（settleRoundFailed
    // 直投等）不在抑制集合的作用域内。
    expect(isGroupMemberOfOwnBaseline({ groupId: "g1", parentSubagentId: undefined }, undefined)).toBe(true);
  });
});

// ── ④ patchFile 豁免（worktree 组员 git apply 指引的唯一承载通道保持可达）──

describe("patchFile 豁免：抑制集合的例外面", () => {
  it("本派发者组员携带 patchFile → 仍补投（patchHint 指引不随抑制丢失）", async () => {
    const { result, submits } = await runReconcile(
      [ownGroupMember({ id: "sa-patch", patchFile: "/tmp/patches/sa-patch.diff" })],
      undefined,
    );
    expect(result.redelivered).toEqual(["sa-patch"]);
    expect(submits).toHaveLength(1);
    expect(submits[0].record.patchFile).toBe("/tmp/patches/sa-patch.diff");
    expect(submits[0].record.status).toBe("closed");
  });
});

// ── ⑤⑥ 对账对称 + 非组成员零变化（混合场景 + 旧真值表回归）──

describe("对账对称与非组成员零变化", () => {
  it("混合场景：只补投非组员（组员被排除、非组员照常——同一边沿同一编排）", async () => {
    const { result, submits } = await runReconcile(
      [
        ownGroupMember({ id: "sa-member" }),
        reconcileRecord({ id: "sa-plain" }),
      ],
      undefined,
    );
    expect(result.candidates).toBe(1);
    expect(result.redelivered).toEqual(["sa-plain"]);
    expect(submits.map((s) => s.record.id)).toEqual(["sa-plain"]);
  });

  it("非组成员不受 baseline 注入影响（旧调用形态不传 baseline 行为逐字节不变）", () => {
    expect(isExcludedReconcileRecord({ closedReason: "cancelled" })).toBe(true);
    expect(isExcludedReconcileRecord({ closedReason: "cancelled", origin: "workflow" })).toBe(true);
    expect(isExcludedReconcileRecord({ closedReason: "gc", origin: undefined })).toBe(false);
    expect(isExcludedReconcileRecord({ closedReason: undefined, origin: undefined })).toBe(false);
  });

  it("workflow origin 组员仍被成因/origin 位排除（排除位次序：先旧位后组位）", () => {
    // workflow record 不携带 groupId（G3 fail-fast），防御性断言 origin 位优先命中。
    expect(
      isExcludedReconcileRecord({ origin: "workflow", groupId: "g1", parentSubagentId: undefined }, undefined),
    ).toBe(true);
  });
});

// ── 谓词真值表（G4 镜像单源——三消费方的公共判据面）──

describe("isGroupMemberOfOwnBaseline 真值表", () => {
  it("groupId 非空且 parentSubagentId === baseline → 命中（根层 undefined 与嵌套 id 两种形态）", () => {
    expect(isGroupMemberOfOwnBaseline({ groupId: "g1", parentSubagentId: undefined }, undefined)).toBe(true);
    expect(isGroupMemberOfOwnBaseline({ groupId: "g1", parentSubagentId: "sa-d" }, "sa-d")).toBe(true);
  });

  it("parentSubagentId ≠ baseline → 不命中（跨派发者 / 跨进程树）", () => {
    expect(isGroupMemberOfOwnBaseline({ groupId: "g1", parentSubagentId: "sa-other" }, undefined)).toBe(false);
    expect(isGroupMemberOfOwnBaseline({ groupId: "g1", parentSubagentId: undefined }, "sa-d")).toBe(false);
  });

  it("groupId 缺席 / 空串 → 不命中（非组员恒不受组抑制）", () => {
    expect(isGroupMemberOfOwnBaseline({ parentSubagentId: undefined }, undefined)).toBe(false);
    expect(isGroupMemberOfOwnBaseline({ groupId: "", parentSubagentId: undefined }, undefined)).toBe(false);
  });
});

// ── 排除位三真值表（isExcludedReconcileRecord 扩展位）──

describe("isExcludedReconcileRecord 组交付覆盖位", () => {
  it("本派发者组员（无 patchFile）→ 排除；携带 patchFile → 豁免不排除", () => {
    expect(isExcludedReconcileRecord({ groupId: "g1", parentSubagentId: undefined }, undefined)).toBe(true);
    expect(
      isExcludedReconcileRecord({ groupId: "g1", parentSubagentId: undefined, patchFile: "/tmp/p.diff" }, undefined),
    ).toBe(false);
  });

  it("跨派发者组员 → 不排除（补投是完成信号唯一恢复通道）", () => {
    expect(isExcludedReconcileRecord({ groupId: "g1", parentSubagentId: "sa-other" }, undefined)).toBe(false);
    expect(isExcludedReconcileRecord({ groupId: "g1", parentSubagentId: undefined }, "sa-d")).toBe(false);
  });
});
