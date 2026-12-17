// src/execution/__tests__/record-group-identity-coldread.test.ts
//
// [subagent-domain-redesign G1 / conformance MF-1] 组身份跨重启（冷读路径）端到端规格。
// MF-1 修复前：groupId 只在纯 fold 重建路径读回，索引命中 / identity-entry 头部补齐 /
// 冷复活三条读路径全部丢字段——重启后 list {group} 查空、冷复活成员退化成员级通知 +
// 成员级 pending、tracker 边沿被忽略（G1「组身份不可变」跨重启失守）。
//
// 三条路径逐条覆盖（真 FS 协作，集成池 TAIJI_TEST_INTEGRATION=1）：
//   ① 索引命中路径：register + 扫描投影 → 索引落盘 → 新 store（重启形态）零内容读取
//      构造 light——identityBaseFromIndexEntry 携带 groupId → list {group} 命中；
//   ② identity-entry 头部补齐（probeAndCache）：子文件头 identity entry 不承载 groupId
//      （record-created 帧是唯一写源）→ 从 fold 补齐（S3b 同款）→ groupId 在位；
//      另含 fold 直读变体（无 identity entry，identityFromFold 自带 groupId）；
//   ③ 冷复活续聊：coldLookupForAction 全链（候选定位 → 准入 → resurrect 透传）→
//      record.groupId 在位 → toNotifyRecord 仍 undefined（成员级通知静默）→ 新回合
//      边沿经 tracker 触发组交付（deliver 被调 = tracker 边沿不再忽略该成员）。
//
// 用例间磁盘态互相独立（各 it 自建 mkdtemp）；写盘原语全部走生产写点（store.register
// / RecordEventsWriteFace / saveIndex），不手搓缓存内部形态。

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { createNotifyHost, type PiLike } from "../notify/notify-host.ts";
import { coldLookupForAction, type ColdLookupDeps } from "../assembly/cold-lookup.ts";
import { listHandler } from "../assembly/subagent-actions-core.ts";
import { createSubagentSession } from "../persistence/execution-record.ts";
import { ManifestStore } from "../persistence/manifest-store.ts";
import { SubagentRecordStore } from "../persistence/record-store.ts";
import { GROUP_MAX_MEMBERS } from "../../shared/run-vocabulary.ts";
import { GroupTracker } from "../notify/group-tracker.ts";
import type { SubagentSession } from "../domain/record-model.ts";
import type { SubagentService } from "../subagent-service.ts";
import type { SubagentRecordView } from "../assembly/types.ts";

// ── 磁盘 fixture（生产布局：<root>/sessions/ 子 jsonl + <root>/records/ 事件与 manifest；
// 索引落 sessionsDir 兄弟位置 = <root>/sessions-index.json——不写进共享 tmp 根）──

const ROOT_SESSION = "sess-root-cold";

/** 写子 session jsonl。identity entry 形态对齐生产（appendSubagentIdentityEntry：
 *  data 不含 groupId——组身份唯一写源是宿主 register 的 record-created 帧）。 */
function writeSubSessionJsonl(
  sessionsDir: string,
  opts: { id: string; withIdentityEntry: boolean },
): string {
  const file = join(sessionsDir, `2026-01-01-${opts.id}.jsonl`);
  const lines: string[] = [
    JSON.stringify({ type: "session", version: 3, id: "sess-child", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" }),
  ];
  if (opts.withIdentityEntry) {
    lines.push(JSON.stringify({
      type: "custom",
      id: "id-1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: "subagent-identity",
      data: { id: opts.id, agent: "worker", mode: "background", task: "t", slug: opts.id, startedAt: 1000, rootSessionId: ROOT_SESSION, depth: 0, origin: "tool" },
    }));
  }
  lines.push(JSON.stringify({
    type: "message",
    id: "msg-1",
    parentId: "id-1",
    timestamp: "2026-01-01T00:00:02.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "member body" }],
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { total: 0 } },
      stopReason: "stop",
      timestamp: 2000,
    },
  }));
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

/** register 一个带组身份的成员 record（生产写点：record-created 帧 + manifest + v2 条目）。 */
async function registerGroupMember(store: SubagentRecordStore, id: string, groupId: string): Promise<SubagentSession> {
  const record = createSubagentSession(id, {
    agent: "worker",
    model: "p/m",
    mode: "background",
    taskPrompt: "t",
    slug: id,
    startedAt: 1000,
    rootSessionId: ROOT_SESSION,
    groupId,
  });
  await store.register(record);
  return record;
}

/** 条件轮询索引文件落盘（saveIndex 是 fire-and-forget 异步——事件驱动等待，无盲等）。 */
async function waitForIndexFile(rootDir: string): Promise<void> {
  const file = join(rootDir, "sessions-index.json");
  for (let i = 0; i < 200 && !existsSync(file); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(existsSync(file)).toBe(true);
}

/** 生产布局目录对：sessionsDir / recordsDir 同棵会话树（索引落 rootDir 兄弟位置）。 */
function makeLayout(rootDir: string): { sessionsDir: string; recordsDir: string } {
  const sessionsDir = join(rootDir, "sessions");
  const recordsDir = join(rootDir, "records");
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(recordsDir, { recursive: true });
  return { sessionsDir, recordsDir };
}

function makeStore(sessionsDir: string, recordsDir: string): SubagentRecordStore {
  return new SubagentRecordStore(() => sessionsDir, new ManifestStore(() => recordsDir), undefined, () => recordsDir);
}

/** listHandler 的 service 假体（queries.collectRecords 直连真 store——过滤语义端到端）。
 *  签名对齐 SubagentService.queries.collectRecords（第三参 = includeWorkflow）与
 *  store.collectRecords（第三参 = rootSessionFilter）的位差：service 面无 root 过滤。 */
function serviceOfStore(store: SubagentRecordStore): SubagentService {
  return {
    queries: {
      collectRecords: (
        limit: number,
        statusFilter: "running" | "all" | undefined,
        includeWorkflow?: boolean,
      ) => store.collectRecords(limit, statusFilter ?? "all", undefined, includeWorkflow),
      getFullRecord: (id: string) => store.getFullRecord(id),
      findRecord: () => undefined,
      lookupRecordAnyState: () => undefined,
      onChange: () => () => {},
    },
  } as unknown as SubagentService;
}

// ── 路径①：索引命中 ──────────────────────────────────────────────

describe("G1 冷读路径①：重启后索引命中（identityBaseFromIndexEntry）", () => {
  let dir: string;
  let sessionsDir: string;
  let recordsDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "grp-coldread-index-"));
    ({ sessionsDir, recordsDir } = makeLayout(dir));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("重启形态新 store 走索引命中：groupId 可读 + list {group} 命中", async () => {
    writeSubSessionJsonl(sessionsDir, { id: "sa-idx-a", withIdentityEntry: true });
    const store1 = makeStore(sessionsDir, recordsDir);
    await registerGroupMember(store1, "sa-idx-a", "g-cold");
    // 首扫触发探测（probeAndCache fold 补齐 groupId）→ 索引投影 → 落盘（兄弟位置）。
    expect(store1.collectRecords(100, "all", undefined).map((r) => r.id)).toContain("sa-idx-a");
    await waitForIndexFile(dir);

    // 重启形态：全新 store 实例（内存缓存空）→ 索引命中路径构造 light。
    const store2 = makeStore(sessionsDir, recordsDir);
    const found = store2.collectRecords(100, "all", undefined).find((r) => r.id === "sa-idx-a");
    expect(found).toBeDefined();
    expect(found?.groupId).toBe("g-cold");
    // O(1) 索引直查同样携带（findColdLookupCandidate 的首选源）。
    expect(store2.findLightById("sa-idx-a")?.groupId).toBe("g-cold");

    // list {group} 端到端：组过滤命中（修复前恒空）。
    const r = listHandler(serviceOfStore(store2), { groupId: "g-cold" });
    expect(r.response.items.map((i) => i.subagentId)).toContain("sa-idx-a");
    expect(r.response.items.map((i) => i.groupId)).toContain("g-cold");
  });
});

// ── 路径②：探测路径（identity-entry 头部补齐 + fold 直读变体）──────

describe("G1 冷读路径②：probeAndCache 身份补齐（无索引探测）", () => {
  let dir: string;
  let sessionsDir: string;
  let recordsDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "grp-coldread-probe-"));
    ({ sessionsDir, recordsDir } = makeLayout(dir));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("identity entry 头部命中（无 groupId 键）→ fold 补齐 groupId（S3b 同款）", () => {
    writeSubSessionJsonl(sessionsDir, { id: "sa-probe-a", withIdentityEntry: true });
    const store = makeStore(sessionsDir, recordsDir);
    // register（写 record-created 帧进 .events）先于扫描——探测时 fold 在场。
    return registerGroupMember(store, "sa-probe-a", "g-probe").then(() => {
      const found = store.collectRecords(100, "all", undefined).find((r) => r.id === "sa-probe-a");
      expect(found).toBeDefined();
      expect(found?.groupId).toBe("g-probe");
    });
  });

  it("无 identity entry（fold 直读）→ identityFromFold 自带 groupId", () => {
    writeSubSessionJsonl(sessionsDir, { id: "sa-probe-b", withIdentityEntry: false });
    const store = makeStore(sessionsDir, recordsDir);
    return registerGroupMember(store, "sa-probe-b", "g-fold").then(() => {
      const found = store.collectRecords(100, "all", undefined).find((r) => r.id === "sa-probe-b");
      expect(found).toBeDefined();
      expect(found?.groupId).toBe("g-fold");
    });
  });
});

// ── 路径③：冷复活续聊 ────────────────────────────────────────────

describe("G1 冷读路径③：冷复活续聊组身份保留", () => {
  let dir: string;
  let sessionsDir: string;
  let recordsDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "grp-coldread-resur-"));
    ({ sessionsDir, recordsDir } = makeLayout(dir));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function coldLookupDeps(store: SubagentRecordStore): ColdLookupDeps {
    return {
      findLightById: (id) => store.findLightById(id),
      collectRecords: (limit, statusFilter, rootFilter) => store.collectRecords(limit, statusFilter, rootFilter, true),
      register: (record) => store.register(record),
      reportSessionTransition: () => {},
      markResurrected: (record, wasClosed) => store.markResurrected(record, wasClosed),
      getSessionRootId: () => ROOT_SESSION,
      getBaselineRecordId: () => undefined,
    };
  }

  it("coldLookupForAction 全链：record.groupId 在位 + toNotifyRecord 静默 + tracker 边沿触发组交付", async () => {
    writeSubSessionJsonl(sessionsDir, { id: "sa-resur-a", withIdentityEntry: true });
    const storeDisk = makeStore(sessionsDir, recordsDir);
    const rec = await registerGroupMember(storeDisk, "sa-resur-a", "g-resur");
    // 落定成员（idle）：收尾边沿后出内存（重启形态）。
    storeDisk.settleSession(rec, "stop");
    storeDisk.archive(rec);

    // 重启形态：新实例走冷复活（候选定位 → 准入 → resurrect 透传）。
    const store2 = makeStore(sessionsDir, recordsDir);
    const record = coldLookupForAction(coldLookupDeps(store2), "sa-resur-a", false);
    expect(record).toBeDefined();
    if (record === undefined) return;
    expect(record.groupId).toBe("g-resur");

    // (a) 成员级通知静默：toNotifyRecord 对组员恒 undefined（G1 修复前 undefined 的
    // groupId 使漏斗放行 → 成员级通知 + 成员级 pending 回潮）。
    const pi = {
      events: { emit: vi.fn() },
      sendMessage: vi.fn(),
    } as unknown as PiLike;
    const host = createNotifyHost({ getPi: () => pi, getIsIdle: () => undefined });
    expect(host.toNotifyRecord(record)).toBeUndefined();
    expect(pi.events.emit).not.toHaveBeenCalled();

    // (b) 新回合边沿触发组交付：tracker 收到成员（groupId 在位，不再被 handleEdge
    // 头部判据忽略）→ idle 落定 → due → deliver 被调。
    const entries: unknown[] = [];
    const deliveries: string[] = [];
    const tracker = new GroupTracker({
      baselineRecordId: () => undefined,
      readLedgerEntries: () => entries,
      deliver: (request) => {
        deliveries.push(request.groupId);
        entries.push({
          customType: "subagent-group-notify",
          details: {
            groupId: request.groupId,
            notifyId: request.notifyId,
            delivery: request.delivery,
            members: request.members.map((m) => ({ subagentId: m.id, epoch: m.epoch, round: m.round })),
          },
        });
      },
    });
    tracker.onMemberEdge({ ...record, executionPhase: "idle" } as SubagentSession, "round-idle");
    expect(deliveries).toEqual(["g-resur"]);
  });

  it("组上限（GROUP_MAX_MEMBERS=20 常量守恒锚）", () => {
    expect(GROUP_MAX_MEMBERS).toBe(20);
  });
});
