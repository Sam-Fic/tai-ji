// core↔shared SubagentLastTurn 形状对拍（[subagent-observability §3.3.6] assembly
// SubagentLastTurnView 注释声明的「跨包形状一致由对拍测试锚定」的承载文件）。
//
// 物理单源结构性不可行（@taiji/shared 为 private 包、subagent-core 为 npm 发布包，
// core 生产码不 import shared 主入口），两侧各自持同形接口——漂移只能靠本对拍抓：
//   ① 编译期 keyof 双向 Exclude 差集断言：shared 键集 ⊆ core 键集（无差集），
//      core 独有键恰为已登记偏差清单（未登记加键即类型报错，不依赖样例对象列全）；
//   ② 运行时样例键集对拍（样例带 stopReason 引擎原值）。
// 样例对象 satisfies 各自接口（任一侧接口收窄/改名即编译红），键集运行时可枚举。
// 纯类型/常量断言，零 fs / 零 timer——不触碰真实数据目录。
import { describe, expect, expectTypeOf, it } from "vitest";

import type { SubagentLastTurn } from "@taiji/shared";

import type { SubagentLastTurnView } from "../assembly/types.ts";

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** shared 独有键差集 = 空（shared 加键而 core 未同步 → 非 never → 下行断言编译红）。 */
type SharedOnlyKeys = Exclude<keyof SubagentLastTurn, keyof SubagentLastTurnView>;
/** core 独有键差集 = 已登记偏差（settledAt 组交付 durationMs 证据位 + stderrTeePath 诊断引用位）。 */
type CoreOnlyKeys = Exclude<keyof SubagentLastTurnView, keyof SubagentLastTurn>;

type AssertTrue<T extends true> = T;
type SharedSubsetOfCore = AssertTrue<Equal<SharedOnlyKeys, never>>;
type CoreOnlyIsRegistered = AssertTrue<Equal<CoreOnlyKeys, "settledAt" | "stderrTeePath">>;
type StopReasonShapesMatch = AssertTrue<Equal<SubagentLastTurn["stopReason"], SubagentLastTurnView["stopReason"]>>;

/** shared wire 契约键集样例（satisfies 编译锚——shared 侧收窄/改名即本文件编译红）。 */
const SHARED_LAST_TURN_SAMPLE = {
  stopReason: "stop",
  failure: { class: "provider", kind: "rate_limited", retryable: true, raw: "429" },
  promptDisposition: "handled",
  result: "round reply",
  turns: 2,
  usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, total: 4 },
  retryAttempts: 0,
  observations: [],
} as const satisfies SubagentLastTurn;

/** core list 读模型键集样例（satisfies 编译锚——core 侧收窄/改名即本文件编译红）。 */
const CORE_LAST_TURN_SAMPLE = {
  stopReason: "stop",
  failure: { class: "provider", kind: "rate_limited", retryable: true, raw: "429" },
  promptDisposition: "handled",
  result: "round reply",
  turns: 2,
  usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, total: 4 },
  retryAttempts: 0,
  observations: [],
  // [有意偏差] core 独有：settledAt / stderrTeePath = 组交付时长与诊断证据链字段。
  // [B4 已删除字段] swept（失联清点附注）派生视图随退役删除——读容忍位归
  // subagent-events 事件字段（B0 #19），core 侧样例同步移除。
  settledAt: 1234,
  stderrTeePath: "/tmp/tee.log",
} as const satisfies SubagentLastTurnView;

describe("SubagentLastTurnView（core）↔ SubagentLastTurn（shared）键集对拍", () => {
  it("shared wire 键集 ⊆ core list 键集（契约字段在读模型侧缺席即红）", () => {
    expectTypeOf<SharedSubsetOfCore>().toEqualTypeOf<true>();
    expectTypeOf<CoreOnlyIsRegistered>().toEqualTypeOf<true>();
    expectTypeOf<StopReasonShapesMatch>().toEqualTypeOf<true>();
    const sharedKeys = Object.keys(SHARED_LAST_TURN_SAMPLE);
    for (const key of sharedKeys) {
      expect(key in CORE_LAST_TURN_SAMPLE).toBe(true);
    }
  });

  it("core 独有键恰为已登记偏差清单（settledAt/stderrTeePath——未登记加键即红）", () => {
    const sharedKeys = new Set<string>(Object.keys(SHARED_LAST_TURN_SAMPLE));
    const coreOnly = Object.keys(CORE_LAST_TURN_SAMPLE).filter((key) => !sharedKeys.has(key));
    expect(coreOnly.sort()).toEqual(["settledAt", "stderrTeePath"]);
  });

  it("stopReason 值域收窄为引擎三态（completed/failed 不可赋给两侧契约）", () => {
    expectTypeOf<NonNullable<SubagentLastTurn["stopReason"]>>().toEqualTypeOf<"stop" | "error" | "aborted">();
    expectTypeOf<NonNullable<SubagentLastTurnView["stopReason"]>>().toEqualTypeOf<"stop" | "error" | "aborted">();
  });
});
