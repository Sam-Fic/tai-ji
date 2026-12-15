// src/workflow2/__tests__/engine-assembly-dispatch.test.ts
//
// [conformance MF-6 / §7 M2 顺带项] toDispatchResult 读取面规格：宿主 AgentResult.subagentId
// → 域面 StepDispatchResult.memberRecordId 的唯一映射点。
//
// 背景：journal step 帧写点（engine.ts step 帧 / envelopeOfDispatch 透传 / reduce）与
// GUI 成员详情入口（SubagentTab / AgentTabContent / WorkflowVizOverlayHost）的消费链
// 均已在位，此前唯独本读取面缺席——AgentResult 不携带 record id，memberRecordId 恒
// undefined（RW §2.1 断链）。修复 = AgentResult 增 subagentId + dispatch 链生产点透传
// + 本映射。下游透传已有 engine-resume.test.ts 锚定，本文件只锚映射两端。
//
// 纯函数规格（mock 型，默认池）：零 IO、零引擎装配。

import { describe, expect, it } from "vitest";

import { toDispatchResult } from "../engine-assembly.ts";
import type { AgentResult } from "@zhushanwen/subagent-core";

/** AgentResult 便捷构造（判据子集之外的字段给合法缺省）。 */
function makeResult(over: Partial<AgentResult> = {}): AgentResult {
  return {
    content: "body",
    durationMs: 5,
    ...over,
  };
}

describe("toDispatchResult（AgentResult → StepDispatchResult 映射）", () => {
  it("[MF-6] subagentId 在场 → memberRecordId 映射", () => {
    const r = toDispatchResult(makeResult({ subagentId: "sa-member-1", sessionId: "sess-1" }));
    expect(r.memberRecordId).toBe("sa-member-1");
    expect(r.ok).toBe(true);
    expect(r.sessionId).toBe("sess-1");
  });

  it("subagentId 缺席（旧调用方 / 失败早退形态）→ 键不落（JSON.stringify 零迁移）", () => {
    const r = toDispatchResult(makeResult());
    expect(r.memberRecordId).toBeUndefined();
    expect("memberRecordId" in r).toBe(false);
    expect(JSON.stringify(r)).not.toContain("memberRecordId");
  });

  it("失败结果同样携带 memberRecordId（GUI 对失败成员的详情入口同链）", () => {
    const r = toDispatchResult(
      makeResult({ error: "engine exploded", failureKind: "unknown", subagentId: "sa-member-2" }),
    );
    expect(r.ok).toBe(false);
    expect(r.memberRecordId).toBe("sa-member-2");
    expect(r.error).toMatchObject({ code: "unknown", message: "engine exploded" });
  });
});
