// src/execution/__tests__/list-handler-group-filter.test.ts
//
// [MF-4] subagent_manage list 的组过滤语义规格（默认池）：组查询 = 全成员含已
// 落定（绕过默认 running filter）+ 组过滤在 limit 截断之前应用（先多取后过滤后截）。
// 修复前形态：collectRecords(limit, "running") 先截后滤——已交付组员被 running 过滤、
// limit 窗外组员被截丢，模型收到空/缺列表误判组不存在。

import { describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { listHandler, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT } from "../assembly/subagent-actions-core.ts";
import type { SubagentRecordView, SubagentListItem } from "../assembly/types.ts";
import type { SubagentService } from "../subagent-service.ts";

function makeRec(over: Partial<SubagentRecordView> = {}): SubagentRecordView {
  return {
    id: "sa-x",
    agent: "worker",
    task: "t",
    slug: "s",
    status: "running",
    mode: "background",
    startedAt: 1000,
    rootSessionId: "root-A",
    parentRecordId: undefined,
    depth: 0,
    endedAt: undefined,
    turns: 1,
    totalTokens: 0,
    model: undefined,
    thinkingLevel: undefined,
    eventLog: [],
    displayItems: [],
    sessionFile: "sess-1.jsonl",
    ...over,
  } as SubagentRecordView;
}

function makeService(collectRecords: ReturnType<typeof vi.fn>): SubagentService {
  return {
    queries: {
      collectRecords,
      getFullRecord: vi.fn(() => undefined as SubagentRecordView | undefined),
      findRecord: vi.fn(() => undefined),
      lookupRecordAnyState: vi.fn(() => undefined),
      onChange: vi.fn(() => () => {}),
    },
  } as unknown as SubagentService;
}

const itemIds = (items: SubagentListItem[]) => items.map((i) => i.subagentId);

describe("listHandler 组查询语义（MF-4）", () => {
  it("组含 running+delivered 成员 → 全返回（组查询绕过默认 running filter）", () => {
    // store 侧形态：全 record 流含 running + idle（已交付落定）成员。
    const records = [
      makeRec({ id: "sa-run", groupId: "g1", status: "running", startedAt: 3 }),
      makeRec({ id: "sa-done", groupId: "g1", status: "idle", endedAt: 5, startedAt: 2 }),
      // 他组 record（验证过滤正确性）。
      makeRec({ id: "sa-other", groupId: "g2", status: "idle", endedAt: 6, startedAt: 1 }),
    ];
    const collectRecords = vi.fn(() => records);
    const r = listHandler(makeService(collectRecords), { groupId: "g1" });
    // 修复前：默认 running filter 滤掉 sa-done → 组只剩 1 员（误导组不存在/不齐）。
    expect(itemIds(r.response.items)).toEqual(["sa-run", "sa-done"]);
    expect(collectRecords).toHaveBeenCalledWith(MAX_LIST_LIMIT, "all", false);
  });

  it("limit 小于成员数 → 组员不被他组 record 挤丢（组过滤在截断前）", () => {
    // 大量他组 record 占满窗口（模拟 limit 截断形态），目标组 3 员在窗口尾部。
    const crowd = Array.from({ length: 10 }, (_, i) => makeRec({ id: `sa-c${i}`, groupId: `g-crowd-${i}`, status: "idle", endedAt: 9, startedAt: 100 + i }));
    const members = [
      makeRec({ id: "sa-m1", groupId: "g1", status: "idle", endedAt: 8, startedAt: 3 }),
      makeRec({ id: "sa-m2", groupId: "g1", status: "running", startedAt: 2 }),
      makeRec({ id: "sa-m3", groupId: "g1", status: "idle", endedAt: 7, startedAt: 1 }),
    ];
    const collectRecords = vi.fn(() => [...crowd, ...members]);
    const r = listHandler(makeService(collectRecords), { groupId: "g1", limit: 2 });
    // 先组过滤（3 员全见）后截 limit=2——修复前 collectRecords 先 slice(2) 组员全灭。
    expect(itemIds(r.response.items)).toEqual(["sa-m1", "sa-m2"]);
    expect(collectRecords).toHaveBeenCalledWith(MAX_LIST_LIMIT, "all", false);
  });

  it("缺省（无 groupId）行为不回归：running filter + limit 直传", () => {
    const collectRecords = vi.fn(() => [] as SubagentRecordView[]);
    listHandler(makeService(collectRecords), undefined);
    expect(collectRecords).toHaveBeenCalledWith(DEFAULT_LIST_LIMIT, "running", false);
    expect(DEFAULT_LIST_LIMIT).toBe(20);
    expect(MAX_LIST_LIMIT).toBe(100);
  });
});
