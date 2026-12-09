// src/execution/__tests__/rebuild-result.test.ts
//
// [unified-delivery-semantics D5] 结果可重建（纯函数，无 FS）：
//   - rebuildResult = 全部执行文本按序拼接（非末条），与 getFullText 同源；
//   - 多轮 turns 累积后重建，settled entry 的 result（终态条目写侧构造器）与重建值
//     逐字相等；
//   - 反例对照：只保留末轮文本的缓存值与重建值不相等（断言有牙，不是同义反复）。
//
// 真实写点链路（RecordStore 轮终物化 → 终态条目）在轻量探针 UDS-D5 覆盖。

import { describe, expect, it } from "vitest";

import type { Turn } from "../assembly/types.ts";
import { createRecord } from "../persistence/execution-record.ts";
import { rebuildResult, getFullText } from "../persistence/execution-record.ts";
import { settledEntrySourceOf, toSettledEntryData } from "../persistence/record-entry-write.ts";

function turn(text: string): Turn {
  return { text, thinking: "", toolCalls: [], usageDelta: undefined, closed: true, closedTs: 1 };
}

function makeRecord(turns: Turn[]) {
  const record = createRecord("sa-d5", {
    agent: "worker",
    mode: "background",
    task: "multi round result",
    slug: "worker",
    startedAt: 1_780_000_000_000,
  });
  record.turns = turns;
  return record;
}

describe("rebuildResult：全部执行文本按序拼接", () => {
  it("多轮 turns 全量拼接（含首轮正文，不是末条），空文本 turn 过滤", () => {
    const record = makeRecord([
      turn("round 1 answer"),
      turn(""),
      turn("round 2 first"),
      turn("round 2 second"),
      turn("round 3 answer"),
    ]);
    expect(rebuildResult(record)).toBe(
      "round 1 answer\n\nround 2 first\n\nround 2 second\n\nround 3 answer",
    );
    expect(rebuildResult(record)).toContain("round 1 answer");
  });

  it("与 getFullText 同源（一个聚合规则，两个入口）", () => {
    const record = makeRecord([turn("a"), turn("b")]);
    expect(getFullText(record)).toBe(rebuildResult(record));
  });

  it("空 turns / 全空文本 → 空串", () => {
    expect(rebuildResult(makeRecord([]))).toBe("");
    expect(rebuildResult(makeRecord([turn(""), turn("")]))).toBe("");
  });
});

describe("D5 断言：重建值与父会话 settled entry 的 result 逐字相等", () => {
  it("多轮执行后：终态条目 result（写侧构造器） === rebuildResult(record)", () => {
    const record = makeRecord([turn("round 1 answer"), turn("round 2 answer"), turn("round 3 answer")]);
    // 轮终物化规则（markRoundIdle）：rec.result = outcome.content，其中
    // outcome.content = getFullText(record)（pi-subagent-cli collectOutcome）。
    record.result = getFullText(record);

    const entry = toSettledEntryData(settledEntrySourceOf(record), 1_780_000_123_456);
    expect(entry.kind).toBe("settled");
    expect(entry.result).toBe(rebuildResult(record));
    expect(entry.result).toBe("round 1 answer\n\nround 2 answer\n\nround 3 answer");
  });

  it("反例对照：缓存只留末轮文本时与重建值不等（断言可失败）", () => {
    const record = makeRecord([turn("round 1 answer"), turn("round 2 answer")]);
    record.result = "round 2 answer"; // 错误缓存形态（只留末条）
    const entry = toSettledEntryData(settledEntrySourceOf(record), 1_780_000_123_456);
    expect(entry.result).not.toBe(rebuildResult(record));
    expect(rebuildResult(record)).toBe("round 1 answer\n\nround 2 answer");
  });
});
