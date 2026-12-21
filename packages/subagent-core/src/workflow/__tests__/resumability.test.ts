// resumability 单测——inspectResumability 的 §6.3 四步判定顺序与失败码/原因。
//
// 断言面 = 纯函数对外行为：
// - 第 1 步（状态 × owner 活性）：interrupted / running+dead 继续，running+alive →
//   owner_alive，running+unknown / 缺省 → owner_unknown，终态 → already_terminal；
// - 第 2-4 步：replay_unavailable / run_already_running(frontier_active) / model_unavailable；
// - 顺序不可换：终态优先于第 2-4 步，第 1 步失败优先于第 2-4 步，第 2 步优先于第 3 步、
//   第 3 步优先于第 4 步；
// - 全通过时才 { resumable: true }（不带多余码）；纯函数（不改入参、多次调用同结果）。
//
// 不写真实 IO、不写盲等 / 超时（判定是纯函数，无异步面）。

import { describe, expect, it } from "vitest";

import { inspectResumability, type ResumabilityFacts } from "../domain/resumability.ts";
import type { OwnerLiveness, ResumabilityResult, RunStatus } from "../domain/types.ts";

/** 全通过基线事实（interrupted + 后三步全绿）；各用例只覆写关心的字段。 */
const PASSING: ResumabilityFacts = {
  status: "interrupted",
  settledReplayable: true,
  frontierReleased: true,
  modelAvailable: true,
};

const ALL_PASS: ResumabilityResult = { resumable: true };

describe("第 1 步：状态与归属", () => {
  it.each(["interrupted", "running"] as const)("%s + 后三步全绿 → 可续", (status) => {
    const facts: ResumabilityFacts = status === "running" ? { ...PASSING, status, ownerLiveness: "dead" } : PASSING;
    expect(inspectResumability(facts)).toStrictEqual(ALL_PASS);
  });

  it("running + ownerLiveness=alive → run_already_running(owner_alive)", () => {
    expect(inspectResumability({ ...PASSING, status: "running", ownerLiveness: "alive" })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_alive",
    });
  });

  it.each<[string, OwnerLiveness | undefined]>([
    ["unknown", "unknown"],
    ["缺省（undefined）", undefined],
  ])("running + ownerLiveness=%s → run_already_running(owner_unknown)（fail-closed）", (_label, ownerLiveness) => {
    expect(inspectResumability({ ...PASSING, status: "running", ownerLiveness })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_unknown",
    });
  });

  it.each<RunStatus>(["completed", "failed", "cancelled"])("终态 %s → already_terminal（无 reason）", (status) => {
    expect(inspectResumability({ ...PASSING, status })).toStrictEqual({
      resumable: false,
      code: "already_terminal",
    });
  });

  it("终态优先于后三步：终态 + 后三步全红仍报 already_terminal", () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      expect(
        inspectResumability({
          status,
          ownerLiveness: "alive",
          settledReplayable: false,
          frontierReleased: false,
          modelAvailable: false,
        }),
      ).toStrictEqual({ resumable: false, code: "already_terminal" });
    }
  });

  it("第 1 步优先于第 2-4 步：running + alive 且后三步全红仍报 owner_alive；unknown 同", () => {
    const red = { ...PASSING, status: "running" as const, settledReplayable: false, frontierReleased: false, modelAvailable: false };
    expect(inspectResumability({ ...red, ownerLiveness: "alive" })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_alive",
    });
    expect(inspectResumability({ ...red, ownerLiveness: "unknown" })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_unknown",
    });
    expect(inspectResumability({ ...red, ownerLiveness: undefined })).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_unknown",
    });
  });
});

/** 通过第 1 步的两条合法入口（后续步骤用例逐条覆盖，防只测 interrupted 漏掉 dead-owner 路径）。 */
const ENTERABLE: ReadonlyArray<[string, ResumabilityFacts]> = [
  ["interrupted", PASSING],
  ["running(dead)", { ...PASSING, status: "running", ownerLiveness: "dead" }],
];

describe("第 2-4 步：回放依据 / frontier 释放 / 模型可用", () => {
  describe.each(ENTERABLE)("第 1 步通过路径 = %s", (_label, base) => {
    it("第 2 步：settledReplayable=false → replay_unavailable（无 reason）", () => {
      expect(inspectResumability({ ...base, settledReplayable: false })).toStrictEqual({
        resumable: false,
        code: "replay_unavailable",
      });
    });

    it("第 3 步：frontierReleased=false → run_already_running(frontier_active)", () => {
      expect(inspectResumability({ ...base, frontierReleased: false })).toStrictEqual({
        resumable: false,
        code: "run_already_running",
        reason: "frontier_active",
      });
    });

    it("第 4 步：modelAvailable=false → model_unavailable（无 reason）", () => {
      expect(inspectResumability({ ...base, modelAvailable: false })).toStrictEqual({
        resumable: false,
        code: "model_unavailable",
      });
    });

    it("顺序：第 2 步优先于第 3、4 步", () => {
      expect(
        inspectResumability({ ...base, settledReplayable: false, frontierReleased: false, modelAvailable: false }),
      ).toStrictEqual({ resumable: false, code: "replay_unavailable" });
      expect(
        inspectResumability({ ...base, settledReplayable: false, modelAvailable: false }),
      ).toStrictEqual({ resumable: false, code: "replay_unavailable" });
    });

    it("顺序：第 3 步优先于第 4 步", () => {
      expect(inspectResumability({ ...base, frontierReleased: false, modelAvailable: false })).toStrictEqual({
        resumable: false,
        code: "run_already_running",
        reason: "frontier_active",
      });
    });

    it("后三步全绿 → { resumable: true }（不含 code / reason 键）", () => {
      const result = inspectResumability(base);
      expect(result).toStrictEqual({ resumable: true });
      expect(Object.keys(result)).toEqual(["resumable"]);
    });
  });
});

describe("纯函数性", () => {
  it("不修改入参事实，多次调用结果恒等", () => {
    const facts: ResumabilityFacts = { ...PASSING };
    const snapshot = { ...facts };
    const first = inspectResumability(facts);
    const second = inspectResumability(facts);
    expect(first).toStrictEqual(second);
    expect(facts).toStrictEqual(snapshot);
  });

  it("每次返回新对象（调用方改写返回值不串改下一次结果）", () => {
    const facts: ResumabilityFacts = { ...PASSING, status: "running", ownerLiveness: "alive" };
    const first = inspectResumability(facts);
    if (!first.resumable) {
      first.reason = "owner_unknown";
    }
    expect(inspectResumability(facts)).toStrictEqual({
      resumable: false,
      code: "run_already_running",
      reason: "owner_alive",
    });
  });
});
