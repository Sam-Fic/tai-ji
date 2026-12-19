// src/execution/__tests__/group-assembly-wiring.test.ts
//
// [MF-5] 组交付装配链接线存在性规格（默认池，源码结构断言——先例 smoke.test.ts
// barrel 断言）：store 边沿观察者接线 / tracker 装配 / reconcile 旁挂 / 组级 pending
// 键映射四处接线各占一行，删任一行（装配静默断链：边沿丢失、对账不跑、等待集
// 永不释放）本文件即红。行为面：边沿→交付在 subagent-store-group-edges.test.ts 与
// group-tracker*.test.ts；真 FS 对账在 group-tracker-fs.test.ts。

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const SERVICE_SOURCE = readFileSync(new URL("../subagent-service.ts", import.meta.url), "utf8");
const ASSEMBLY_SOURCE = readFileSync(new URL("../notify/group-assembly.ts", import.meta.url), "utf8");

describe("组交付装配链接线存在性（MF-5）", () => {
  it("store 边沿观察者接线：六原语发射 → tracker.onMemberEdge 的唯一注入点", () => {
    expect(SERVICE_SOURCE).toContain(
      "this.store.setMemberEdgeObserver((record, edge) => this.groupTracker.onMemberEdge(record, edge))",
    );
  });

  it("tracker 装配单点 + session_start 对账旁挂接线", () => {
    expect(SERVICE_SOURCE).toContain("createGroupTracker({");
    expect(SERVICE_SOURCE).toContain("runGroupSessionReconcileIn(this.groupTracker");
  });

  it("组级 pending 注销键映射：groupId → groupCollectId + completed（等待集释放键）", () => {
    expect(ASSEMBLY_SOURCE).toContain(
      `unregisterGroupPending: (groupId) => deps.unregisterPending(groupCollectId(groupId), "completed")`,
    );
  });
});
