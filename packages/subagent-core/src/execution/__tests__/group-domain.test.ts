// src/execution/__tests__/group-domain.test.ts
//
// [subagent-domain-redesign §6.3 M2] 组判定纯函数表驱动规格：due 三态（全 idle 才交付 /
// 续聊重新 due / skip 判据）+ G5 事实指纹幂等键（稳定 / 事实变化即变）+ 账本解析
// （covered 集与交付序号，含 outbox 崩溃窗计数）。全部 mock 逻辑（纯函数 + 注入表），
// 零真 FS——TEST-STRATEGY 单测判据。

import { describe, expect, it } from "vitest";

import {
  GROUP_COLLECT_PREFIX,
  GROUP_ID_MAX_LENGTH,
  GROUP_DONE_KEY_PREFIX,
  coveredKeysOfMemberFact,
  groupCollectId,
  groupDoneKey,
  groupFingerprint,
  isGroupDue,
  isMemberSettled,
  isSkipStopReason,
  memberFactKey,
} from "../domain/group-types.ts";
import { readGroupLedger } from "../notify/group-tracker.ts";
import { GROUP_NOTIFY_CONTENT_MAX_BYTES } from "../notify/group-delivery.ts";
import { SLUG_MAX_LENGTH } from "../../shared/run-vocabulary.ts";

/** 成员事实便捷构造（表驱动行）。 */
function m(id: string, reopenGeneration = 0, turn = 0, status: "running" | "idle" = "idle") {
  return { id, reopenGeneration, turn, status };
}

describe("due 判定（表驱动：§6.3 settled/due/skip）", () => {
  const covered = new Set<string>();

  it("空成员组不交付（成员非空是 due 前提）", () => {
    expect(isGroupDue([], covered)).toBe(false);
  });

  it("任一成员 running → 不交付（全 idle 才交付）", () => {
    expect(isGroupDue([m("a", 0, 1), m("b", 0, 0, "running")], covered)).toBe(false);
  });

  it("全 idle + 存在未覆盖事实 → due（首次交付）", () => {
    expect(isGroupDue([m("a", 0, 1), m("b", 0, 1)], covered)).toBe(true);
  });

  it("全 idle 但全员事实已覆盖 → 不交付（无新事实不交付）", () => {
    const c = new Set([memberFactKey("a", 0, 1), memberFactKey("b", 0, 1)]);
    expect(isGroupDue([m("a", 0, 1), m("b", 0, 1)], c)).toBe(false);
  });

  it("续聊推进回合 → 新事实重新 due（追加/续聊产生下一次交付）", () => {
    const c = new Set([memberFactKey("a", 0, 1)]);
    expect(isGroupDue([m("a", 0, 1)], c)).toBe(false);
    expect(isGroupDue([m("a", 0, 2)], c)).toBe(true);
  });

  it("追加成员 → 新成员事实未覆盖 → due", () => {
    const c = new Set([memberFactKey("a", 0, 1)]);
    expect(isGroupDue([m("a", 0, 1), m("b", 0, 1)], c)).toBe(true);
  });

  it("用户取消（interrupted → idle，round 0）→ (e,0) 未覆盖 → 组仍交付", () => {
    // cancel 不跳过：被取消成员的事实（0 轮无完成回合）不在账本 → due 成立，文件含错误节。
    expect(isGroupDue([m("a", 0, 0)], covered)).toBe(true);
  });

  it("终局事实维度（攻击轮 A3）：完成过回合的成员被中断 → 终局键未覆盖 → 仍 due", () => {
    // 回合事实已交付（covered 含 a:0:1）后用户 cancel：round 无新事实，但宿主中断
    // 族落定本身是新事实（键 a:0:1:interrupted）——没有这一维度 restart 族对这类
    // 形态永不 due（空转）。
    const c = new Set([memberFactKey("a", 0, 1)]);
    expect(isGroupDue([{ id: "a", reopenGeneration: 0, turn: 1, status: "idle", stopReason: "interrupted" }], c)).toBe(true);
    // 终局键 covered 后静默（一次交付覆盖 plain + terminal 两键）。
    const c2 = new Set(coveredKeysOfMemberFact({ id: "a", reopenGeneration: 0, turn: 1, stopReason: "interrupted" }));
    expect(isGroupDue([{ id: "a", reopenGeneration: 0, turn: 1, status: "idle", stopReason: "interrupted" }], c2)).toBe(false);
    // interrupted-by-restart 与 interrupted 是不同终局事实（不同停因不同键）。
    expect(isGroupDue([{ id: "a", reopenGeneration: 0, turn: 1, status: "idle", stopReason: "interrupted-by-restart" }], c2)).toBe(true);
  });

  it("回合停因（stop/error/aborted）不产生终局维度（round 推进已表达）", () => {
    const c = new Set([memberFactKey("a", 0, 1)]);
    expect(isGroupDue([{ id: "a", reopenGeneration: 0, turn: 1, status: "idle", stopReason: "stop" }], c)).toBe(false);
  });
});

describe("skip 判据（边沿停因）", () => {
  it("interrupted-by-parent → skip（父 fork/new 拆树无消费方）", () => {
    expect(isSkipStopReason("interrupted-by-parent")).toBe(true);
  });
  it("restart 族不跳（重启后显式上报）", () => {
    expect(isSkipStopReason("interrupted-by-restart")).toBe(false);
  });
  it("用户 cancel 不跳（组仍交付）", () => {
    expect(isSkipStopReason("interrupted")).toBe(false);
  });
  it("正常停因 / 无停因不跳", () => {
    expect(isSkipStopReason("stop")).toBe(false);
    expect(isSkipStopReason("error")).toBe(false);
    expect(isSkipStopReason(undefined)).toBe(false);
  });

  it("skip 豁免只限该成员的事实贡献，不中断其余成员判定（攻击轮 A5）", () => {
    const covered = new Set<string>();
    // interrupted-by-parent 成员不贡献事实；同组 idle 成员有未覆盖事实 → 仍 due。
    expect(
      isGroupDue(
        [
          { id: "sa-skip", reopenGeneration: 0, turn: 0, status: "idle", stopReason: "interrupted-by-parent" },
          { id: "sa-b", reopenGeneration: 0, turn: 1, status: "idle" },
        ],
        covered,
      ),
    ).toBe(true);
    // 全员 skip → 无人贡献事实 → 不交付（父 fork/new 拆树无消费方）。
    expect(
      isGroupDue(
        [
          { id: "sa-s1", reopenGeneration: 0, turn: 0, status: "idle", stopReason: "interrupted-by-parent" },
          { id: "sa-s2", reopenGeneration: 0, turn: 0, status: "idle", stopReason: "interrupted-by-parent" },
        ],
        covered,
      ),
    ).toBe(false);
    // 其余成员 covered 后：仅剩 skip 成员未覆盖 → 不 due（skip 事实永不触发交付）。
    const c = new Set([memberFactKey("sa-b", 0, 1)]);
    expect(
      isGroupDue(
        [
          { id: "sa-skip", reopenGeneration: 0, turn: 0, status: "idle", stopReason: "interrupted-by-parent" },
          { id: "sa-b", reopenGeneration: 0, turn: 1, status: "idle" },
        ],
        c,
      ),
    ).toBe(false);
  });
});

describe("settled 判据", () => {
  it("idle ⟺ 无在途回合（两态直读）", () => {
    expect(isMemberSettled("idle")).toBe(true);
    expect(isMemberSettled("running")).toBe(false);
  });
});

describe("G5 事实指纹与幂等键", () => {
  it("同集合不同顺序 → 同指纹（排序 canonical）", () => {
    const a = groupFingerprint([m("sa-b", 0, 1), m("sa-a", 0, 2)]);
    const b = groupFingerprint([m("sa-a", 0, 2), m("sa-b", 0, 1)]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("追加成员 / 回合推进 / 世代推进 / 终局停因 → 指纹变化（事实派生非序号派生）", () => {
    const base = groupFingerprint([m("sa-a", 0, 1)]);
    expect(groupFingerprint([m("sa-a", 0, 1), m("sa-b", 0, 1)])).not.toBe(base);
    expect(groupFingerprint([m("sa-a", 0, 2)])).not.toBe(base);
    expect(groupFingerprint([m("sa-a", 1, 1)])).not.toBe(base);
    // 终局维度（攻击轮 A3）：宿主中断族停因进指纹；回合停因（stop）不进（round 已表达）。
    expect(groupFingerprint([{ id: "sa-a", reopenGeneration: 0, turn: 1, stopReason: "interrupted" }])).not.toBe(base);
    expect(groupFingerprint([{ id: "sa-a", reopenGeneration: 0, turn: 1, stopReason: "stop" }])).toBe(base);
    // 不同终局停因 = 不同事实 = 不同键（同键跨重启不重投）。
    expect(groupFingerprint([{ id: "sa-a", reopenGeneration: 0, turn: 1, stopReason: "interrupted-by-restart" }]))
      .not.toBe(groupFingerprint([{ id: "sa-a", reopenGeneration: 0, turn: 1, stopReason: "interrupted" }]));
  });

  it("幂等键形态 group-done:<groupId>:<指纹>；collectId 前缀防 sa- 碰撞", () => {
    expect(groupDoneKey("review-r1", "abc")).toBe("group-done:review-r1:abc");
    expect(groupDoneKey("g", "x")).toMatch(new RegExp(`^${GROUP_DONE_KEY_PREFIX}`));
    expect(groupCollectId("review-r1")).toBe("group:review-r1");
    expect(groupCollectId("sa-anything")).toMatch(new RegExp(`^${GROUP_COLLECT_PREFIX}`));
    // 与成员 id 恒不相交：成员 id 形态 sa-<uuid>，collectId 形态 group:<name>。
    expect(groupCollectId("sa-x").startsWith("sa-")).toBe(false);
  });

  it("GROUP_ID_MAX_LENGTH 与 SLUG 同值（单一量级锚）", () => {
    expect(GROUP_ID_MAX_LENGTH).toBe(SLUG_MAX_LENGTH);
    expect(GROUP_ID_MAX_LENGTH).toBe(35);
  });

  it("通知 content 预算常量 = 4KB", () => {
    expect(GROUP_NOTIFY_CONTENT_MAX_BYTES).toBe(4096);
  });
});

describe("账本解析（readGroupLedger）", () => {
  const notifyEntry = (
    groupId: string,
    members: Array<{ subagentId: string; reopenGeneration: number; turn: number; stopReason?: string }>,
    id: string,
    delivery: number,
  ) => ({
    customType: "subagent-group-notify",
    details: { groupId, notifyId: id, delivery, members },
  });
  const outboxEntry = (groupId: string, id: string, delivery: number) => ({
    customType: "delivery-port-outbox",
    // outbox 载荷 = envelope.payload 原样（customType 在 payload 层，details 同构 producer）。
    data: { v: 2, id, payload: { kind: "custom", customType: "subagent-group-notify", content: "", display: true, details: { groupId, delivery } } },
  });

  it("已落账通知 → covered 键（plain + 终局维度）+ 交付计数", () => {
    const ledger = readGroupLedger([
      notifyEntry("g1", [{ subagentId: "sa-a", reopenGeneration: 0, turn: 1 }], "group-done:g1:k1", 1),
      notifyEntry("g1", [{ subagentId: "sa-a", reopenGeneration: 0, turn: 2 }], "group-done:g1:k2", 2),
      notifyEntry("g1", [{ subagentId: "sa-b", reopenGeneration: 0, turn: 1, stopReason: "interrupted" }], "group-done:g1:k3", 3),
    ]);
    expect(ledger.deliveryCount("g1")).toBe(3);
    expect(ledger.covered("g1").has(memberFactKey("sa-a", 0, 1))).toBe(true);
    expect(ledger.covered("g1").has(memberFactKey("sa-a", 0, 2))).toBe(true);
    // 终局维度键与 plain 键同批覆盖（coveredKeysOfMemberFact 同源）。
    expect(ledger.covered("g1").has(`${memberFactKey("sa-b", 0, 1)}:interrupted`)).toBe(true);
    expect(ledger.covered("g1").has(memberFactKey("sa-b", 0, 1))).toBe(true);
    expect(ledger.deliveryCount("g2")).toBe(0);
    expect(ledger.covered("g2").size).toBe(0);
    expect(ledger.deliveryNumberOf("g1", "group-done:g1:k2")).toBe(2);
    expect(ledger.deliveryNumberOf("g1", "missing")).toBeUndefined();
  });

  it("[Batch C-5/B-3 兼容读] 旧落盘成员键 epoch/round 归一 → covered 键与新键同值", () => {
    const ledger = readGroupLedger([
      {
        customType: "subagent-group-notify",
        details: {
          groupId: "g1", notifyId: "group-done:g1:k1", delivery: 1,
          members: [{ subagentId: "sa-a", epoch: 1, round: 2, stopReason: "interrupted" }],
        },
      },
    ]);
    expect(ledger.covered("g1").has(memberFactKey("sa-a", 1, 2))).toBe(true);
    expect(ledger.covered("g1").has(`${memberFactKey("sa-a", 1, 2)}:interrupted`)).toBe(true);
  });

  it("同幂等键的 outbox + notify 双介质归并只计 1（攻击轮 A1：序号连续不跳号）", () => {
    // 真实落盘形态：一次交付先落 outbox（port.deliver 受理）再落 notify 条目；
    // 双计会把下一交付序号推成 3（1,3,5… 跳号）。
    const ledger = readGroupLedger([
      outboxEntry("g1", "group-done:g1:k1", 1),
      notifyEntry("g1", [{ subagentId: "sa-a", reopenGeneration: 0, turn: 1 }], "group-done:g1:k1", 1),
    ]);
    expect(ledger.deliveryCount("g1")).toBe(1);
    expect(ledger.deliveryNumberOf("g1", "group-done:g1:k1")).toBe(1);
    expect(ledger.covered("g1").has(memberFactKey("sa-a", 0, 1))).toBe(true);
    // 归并后新交付序号 = count + 1 = 2（连续）。
    expect(ledger.deliveryCount("g1") + 1).toBe(2);
  });

  it("outbox 崩溃窗条目只计序号不进 covered（同键重放走 R2 同路径重写）", () => {
    const ledger = readGroupLedger([
      outboxEntry("g1", "group-done:g1:k1", 1),
      notifyEntry("g1", [{ subagentId: "sa-a", reopenGeneration: 0, turn: 1 }], "group-done:g1:k1", 1),
    ]);
    expect(ledger.deliveryCount("g1")).toBe(1);
    // 只有 outbox（notify 未落账）：covered 缺席 → 同键 due 重判 → deliveryNumberOf 命中既有 n。
    const crashWindow = readGroupLedger([outboxEntry("g1", "group-done:g1:k9", 2)]);
    expect(crashWindow.deliveryCount("g1")).toBe(1);
    expect(crashWindow.covered("g1").size).toBe(0);
    expect(crashWindow.deliveryNumberOf("g1", "group-done:g1:k9")).toBe(2);
  });

  it("坏条目宽容跳过（畸形 details / 非本域 customType）", () => {
    const ledger = readGroupLedger([
      { customType: "subagent-group-notify", details: null },
      { customType: "subagent-group-notify", details: {} },
      { customType: "other", details: { groupId: "g9" } },
      null,
      "str",
      notifyEntry("g1", [{ subagentId: "sa-a", reopenGeneration: 0, turn: 1 }], "group-done:g1:k1", 1),
    ]);
    expect(ledger.deliveryCount("g1")).toBe(1);
    expect(ledger.deliveryCount("g9")).toBe(0);
  });
});
