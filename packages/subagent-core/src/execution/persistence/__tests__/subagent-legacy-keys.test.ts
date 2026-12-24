// src/execution/persistence/__tests__/subagent-legacy-keys.test.ts
//
// normalizeLegacyMainParentKeys 纯函数回归锚（Batch A 兼容读单源归一）：
//   ① 无旧键 → undefined（调用方原值透传，早退语义）；
//   ② 仅旧键 → mainSessionId / parentSubagentId 缺省回填，旧键剥除；
//   ③ 新键在场时新键优先（旧键仅作缺省回填，不覆盖新键）；
//   ④ 非字符串旧键（null）→ 回填 "" / 省略 parentSubagentId（非空 string 契约）；
//   ⑤ 归一产物不残留旧键、其余字段（含多余 JSON 键）原样透传。

import { describe, expect, it } from "vitest";

import { normalizeLegacyMainParentKeys } from "../subagent-legacy-keys.ts";

describe("normalizeLegacyMainParentKeys", () => {
  it("无旧键（rootSessionId / parentRecordId 均缺席）返回 undefined", () => {
    expect(normalizeLegacyMainParentKeys({ mainSessionId: "m-1" })).toBeUndefined();
    expect(normalizeLegacyMainParentKeys({})).toBeUndefined();
  });

  it("仅旧键 → 新键缺省回填，旧键剥除", () => {
    const out = normalizeLegacyMainParentKeys({
      rootSessionId: "sess-legacy",
      parentRecordId: "rec-legacy",
      task: "demo",
    });
    expect(out).toEqual({ mainSessionId: "sess-legacy", parentSubagentId: "rec-legacy", task: "demo" });
    expect(Object.keys(out!)).not.toContain("rootSessionId");
    expect(Object.keys(out!)).not.toContain("parentRecordId");
  });

  it("新键在场时新键优先，旧键仅缺省回填且仍被剥除", () => {
    const out = normalizeLegacyMainParentKeys({
      mainSessionId: "sess-new",
      parentSubagentId: "rec-new",
      rootSessionId: "sess-legacy",
      parentRecordId: "rec-legacy",
    });
    expect(out).toEqual({ mainSessionId: "sess-new", parentSubagentId: "rec-new" });
  });

  it("仅 parentRecordId 旧键 → mainSessionId 回填空串（非空 string 契约）", () => {
    const out = normalizeLegacyMainParentKeys({ parentRecordId: "rec-legacy" });
    expect(out).toEqual({ mainSessionId: "", parentSubagentId: "rec-legacy" });
  });

  it("仅 rootSessionId 旧键 → parentSubagentId 省略（undefined 不落键）", () => {
    const out = normalizeLegacyMainParentKeys({ rootSessionId: "sess-legacy" });
    expect(out).toEqual({ mainSessionId: "sess-legacy" });
    expect(out).not.toHaveProperty("parentSubagentId");
  });

  it("非字符串旧键（null）按缺席处理 → 回填空串 / 省略 parent", () => {
    const out = normalizeLegacyMainParentKeys({ rootSessionId: null, parentRecordId: null });
    expect(out).toEqual({ mainSessionId: "" });
    expect(out).not.toHaveProperty("parentSubagentId");
  });

  it("多余 JSON 键原样透传（归一只动身份键）", () => {
    const raw = { rootSessionId: "sess-legacy", extra: { nested: 1 }, flag: true };
    const out = normalizeLegacyMainParentKeys(raw);
    expect(out).toEqual({ mainSessionId: "sess-legacy", extra: { nested: 1 }, flag: true });
  });
});
