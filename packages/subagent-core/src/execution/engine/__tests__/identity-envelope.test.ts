// src/execution/engine/__tests__/identity-envelope.test.ts
//
// [D4 第三阶段] 宿主侧身份信封构造单点（identityEnvelopeOf）：
//   - 三处 run 组装点共用它 → 取值口径单点，防「某条派发链漏填某键」；
//   - `slug` 空串不上 wire（record 允许空 slug，空串会让壳写空标签）；
//   - `startedAt` 是 record 不变式字段，恒在（[Batch B-4] mode 段随 wire identity.mode 退役）。
import { describe, expect, it } from "vitest";

import { identityEnvelopeOf } from "../port.ts";

describe("identityEnvelopeOf（[D4] record → 身份信封）", () => {
  it("常规 record：两键齐全（[Batch B-4] mode 段随 wire identity.mode 退役）", () => {
    expect(
      identityEnvelopeOf({ slug: "fix-bug-42", startedAt: 1_700_000_000_000 }),
    ).toEqual({ slug: "fix-bug-42", startedAt: 1_700_000_000_000 });
  });

  it("空 slug 不上 wire（additive 语义：键缺席而非空串）", () => {
    const envelope = identityEnvelopeOf({ slug: "", startedAt: 1 });
    expect("slug" in envelope!).toBe(false);
    expect(envelope).toEqual({ startedAt: 1 });
  });

  it("mode 段不在信封（[Batch B-4] wire identity.mode 退役——键结构性缺席非仅值缺）", () => {
    const envelope = identityEnvelopeOf({ slug: "s", startedAt: 1 });
    expect("mode" in envelope!).toBe(false);
  });
});
