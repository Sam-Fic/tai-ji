// src/shared/__tests__/run-vocabulary.test.ts
//
// [subagent-observability u-foundation] run-vocabulary 词表枚举完整性测试锚
// （设计 §3.4「FailureCause.kind 词表与 SettlementReason 结清枚举同款枚举完整性
// 测试锚」——run-vocabulary 同位）。
//
// 锁定范围：
//   ① SettlementReason 结清枚举封闭五值（completed/failed/cancelled/lost/no_result，
//      §3.3.6）+ 解析缺省 unknown 的 fail-visible 类型面（词表外 reason 不落五值）
//      + 与 extension-protocol SETTLEMENT_REASONS 的跨包对拍（词表漂移防线）；
//   ② WorkflowSettlementOutcome 四值（含 partially_succeeded 成员交付结算派生档，§3.3.8）+ 双包
//      对账的 core 侧成员集合（runtime workflow-outcome-vocab-parity 断言的 core
//      输入面）。
//
// [cleanup-legacy] DoneReason 三词表对拍段与 RunDoneReason 镜像锚随 DoneReason
// 权威词表退役（agent-call-types）删除；time_limited 成员（run 级超时终局）随
// 墙钟判死机制全仓退役（ADR-0190）从 WorkflowSettlementOutcome / RunErrorCode / RunDoneReason
// 三处一并收窄——历史事件解析按 ADR-0141 旧格式一刀切口径处置（legacy_format_
// unsupported），不再为已无写入方的成员保留解析词表。
//
// 纯常量/纯函数断言，零 fs / 零 timer——不触碰真实数据目录。

import { describe, expect, it } from "vitest";

import { SETTLEMENT_REASONS } from "@zhushanwen/extension-protocol";

import {
  ALL_RUN_OUTCOMES,
  ALL_SETTLEMENT_REASONS,
  type ResolvedSettlementReason,
} from "../run-vocabulary.ts";

describe("SettlementReason 结清枚举（§3.3.6 封闭五值）", () => {
  it("恰为五值：completed/failed/cancelled/lost/no_result（词表封闭——新增成员同 commit 登记常量与本断言）", () => {
    expect([...ALL_SETTLEMENT_REASONS]).toEqual([
      "completed",
      "failed",
      "cancelled",
      "lost",
      "no_result",
    ]);
    expect(new Set(ALL_SETTLEMENT_REASONS).size).toBe(ALL_SETTLEMENT_REASONS.length);
  });

  it("解析缺省 unknown 在 ResolvedSettlementReason 值域（fail-visible——词表外 reason 不落五值，不产假成功）", () => {
    const parsed: ResolvedSettlementReason = "unknown";
    expect(parsed).toBe("unknown");
    // unknown 不是结清事实——不在封闭五值内（解析缺省与结清词表分层）。
    expect(ALL_SETTLEMENT_REASONS).not.toContain("unknown");
  });

  it("lost 与 no_result 边界语义互异（lost = 有宿主重启事实；no_result = 无事实可依/被接管）", () => {
    expect(ALL_SETTLEMENT_REASONS).toContain("lost");
    expect(ALL_SETTLEMENT_REASONS).toContain("no_result");
    expect("lost").not.toBe("no_result");
  });

  it("双包词表对拍：core ALL_SETTLEMENT_REASONS 与 extension-protocol SETTLEMENT_REASONS 逐成员一致（词表漂移跨包防线）", () => {
    // core 是结清产值权威写侧、protocol 是落盘 reason 的解析权威通道——两侧各自
    // 持同值字面量（依赖方向 core → protocol，protocol 不反向引 core），漂移只能
    // 靠本对拍抓：任一侧增删/改名成员即红，强迫同批登记。
    expect([...ALL_SETTLEMENT_REASONS]).toEqual([...SETTLEMENT_REASONS]);
    expect(new Set(ALL_SETTLEMENT_REASONS).size).toBe(new Set(SETTLEMENT_REASONS).size);
  });
});

describe("WorkflowSettlementOutcome 枚举完整性（§3.3.8 成员交付派生档）", () => {
  it("四值：done/failed/cancelled + partially_succeeded（成员交付结算派生的独立档）", () => {
    expect([...ALL_RUN_OUTCOMES]).toEqual([
      "done",
      "failed",
      "cancelled",
      "partially_succeeded",
    ]);
  });

  it("interrupted 不在 outcome 词表（[D2] 移出入 lifecycle 暂停态——回归锚保持）", () => {
    expect(ALL_RUN_OUTCOMES).not.toContain("interrupted");
  });

  it("time_limited 不在 outcome 词表（[cleanup-legacy] 墙钟判死退役，无写入方成员删除）", () => {
    expect(ALL_RUN_OUTCOMES).not.toContain("time_limited");
  });
});

