import { describe, expect, it } from "vitest";
import { tierOrdinals } from "../pure.js";
import { buildThresholdReminder } from "../reminder.js";

describe("档位绝对序号（2026-11-29 实报缺陷回归）", () => {
  it("单独越过 600K → 第 3 档（不是第 1 档）", () => {
    expect(tierOrdinals([400_000, 500_000, 600_000], [600_000])).toEqual([3]);
  });
  it("跨两档 → 序号连续", () => {
    expect(tierOrdinals([400_000, 500_000, 600_000], [400_000, 500_000])).toEqual([1, 2]);
  });
  it("配置里查不到的值 → 空（不猜序号）", () => {
    expect(tierOrdinals([400_000, 500_000, 600_000], [350_000])).toEqual([]);
  });
  it("agent 文案输出「600K（第 3 档）」", () => {
    const msg = buildThresholdReminder([600_000], 613_523, 1_000_000, 0, [400_000, 500_000, 600_000]);
    expect(msg.split("\n")[0]).toContain("600K（第 3 档）");
    expect(msg).not.toContain("（第 1 档）");
  });
});
