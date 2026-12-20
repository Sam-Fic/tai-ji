// src/__tests__/subagent-store.test.ts
//
// SubagentStore 专属测试。
// 覆盖：
//   - archive 立即移除（终态子代理不留内存，读时从 session.jsonl 重建）
//   - collectRecords 合并内存(running) + 磁盘(session.jsonl 重建)
//   - collectRecords statusFilter（"running" vs "all"）
//   - cancelled tombstone override
//   - compareRecords 排序（status priority + startedAt desc）
//   - 重建缓存（notifyChange 失效）
//
// 用 tmpdir + 真实 .jsonl fixture（隔离真实文件系统，同 session-reconstructor.test.ts 模式）。

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// [PS-14/T7③ / LC-9 等 T7 可观测性] Mock 共享 logger：sessions-index 写失败的
// warn 留痕可被断言（对齐 channel-registry-handshake.test.ts 模式）。
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({
  getLogger: () => loggerMock,
}));

// [PS-14] saveIndex 可注入失败（默认 resolve，零影响既有用例；loadIndex/常量保留 actual）。
const { saveIndexMock } = vi.hoisted(() => ({
  saveIndexMock: vi.fn(() => Promise.resolve()),
}));
vi.mock("../persistence/sessions-index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../persistence/sessions-index.ts")>();
  return { ...actual, saveIndex: saveIndexMock };
});

import { writeAliveMarker } from "../persistence/alive-store.ts";
import { BINDING_SIDECAR_EXT } from "../persistence/state-marker.ts";
// [W1 / U2a] 子代理事件文件观察点（u0 契约层 scan/路径原语——被测面独立性）。
import { createSubagentEventStream, subagentEventsPath } from "../persistence/subagent-events.ts";
import type { SubagentEvent } from "../persistence/subagent-events.ts";
import { completeLegacyClosed, createSubagentState, projectSettlementOutcome, trySettleLegacyClosed } from "../persistence/subagent-execution.ts";
import type { SubagentManifest } from "../persistence/manifest-store.ts";
import { ManifestStore } from "../persistence/manifest-store.ts";
import { getSubagentRecordsDir, getSubagentSessionDir } from "../assembly/path-encoding.ts";
import { SUBAGENT_RECORD_CUSTOM_TYPE, SUBAGENT_RECORD_ENTRY_VERSION } from "../persistence/subagent-entry.ts";
import type { StatusFilter } from "../persistence/subagent-store.ts";
import { SubagentStore } from "../persistence/subagent-store.ts";
import { seedTerminalRecord, seedTerminalRecordForSessionFile } from "./helpers/seed-terminal-subagent.ts";
import {
  baselineStatisticsFromFold,
  manifestToSubagent,
  receiptStatisticsFromFold,
  stateMarkerFromFold,
  v2PairToRecord,
} from "../persistence/subagent-store-rebuild.ts";
import type { V2EntryPair } from "../persistence/subagent-store-rebuild.ts";
import { foldSubagentEvents } from "../persistence/subagent-events.ts";
import type { SubagentState } from "../domain/subagent-model.ts";
import type { SubagentView } from "../assembly/types.ts";
import { writeLegacyCancelledSidecar, writeLegacyFinalizedSidecar } from "./helpers/legacy-sidecar.ts";
// [登记 §3.3] v2 两条登记条目播种辅助（v1 全量快照写点已随兼容层删除）。
import { v2RegisteredEntry, v2SettledEntry } from "./helpers/v2-subagent-entry.ts";

/** 构造 SubagentState（base 默认 running，over 覆盖任意字段）。 */
function makeRecord(over: Partial<SubagentState> = {}): SubagentState {
  const base = createSubagentState("r1", {
    agent: "worker",
    model: "m",
    task: "t",
    slug: "test",
    startedAt: 1000,
    mainSessionId: "sess-current",
    // 对齐生产 register 路径（subagent-service createSubagentState：one-shot 显式 false）
  });
  return { ...base, ...over };
}

/**
 * 构造最小 SubagentView（[登记 §3.3] v2 条目播种辅助的入参——helpers/v2-subagent-entry.ts
 * 只消费身份域 + 终局域字段；其余字段给合法缺省）。
 */
function makeSubagent(over: Partial<SubagentView> = {}): SubagentView {
  return {
    id: "sa-base",
    agent: "worker",
    task: "t",
    slug: "s",
    status: "running",
    startedAt: 1000,
    mainSessionId: "sess-current",
    parentSubagentId: undefined,
    depth: 0,
    endedAt: undefined,
    turns: 0,
    totalTokens: 0,
    model: undefined,
    thinkingLevel: undefined,
    eventLog: [],
    displayItems: [],
    ...over,
  };
}

/**
 * 写一个最小合法的 session.jsonl（含 identity custom entry + 1 个 assistant message）。
 * 用于 collectRecords 磁盘源重建测试。
 */
function writeSessionJsonl(
  filePath: string,
  identity: { id: string; agent: string; task: string; startedAt: number; mainSessionId?: string; parentSubagentId?: string; depth?: number; lastTs?: number; chatMode?: boolean },
  assistantText = "result text",
): void {
  const lastTs = identity.lastTs ?? identity.startedAt + 1000;
  const header = JSON.stringify({
    type: "session", version: 3, id: "sess-uuid", timestamp: new Date(identity.startedAt).toISOString(), cwd: "/tmp",
  });
  const identityData: Record<string, unknown> = {
    id: identity.id,
    agent: identity.agent,
    task: identity.task,
    startedAt: identity.startedAt,
  };
  if (identity.mainSessionId !== undefined) identityData.mainSessionId = identity.mainSessionId;
  if (identity.parentSubagentId !== undefined) identityData.parentSubagentId = identity.parentSubagentId;
  if (identity.depth !== undefined) identityData.depth = identity.depth;
  if (identity.chatMode !== undefined) identityData.chatMode = identity.chatMode;
  const identityEntry = JSON.stringify({
    type: "custom",
    id: "id-1",
    parentId: null,
    timestamp: new Date(identity.startedAt).toISOString(),
    customType: "subagent-identity",
    data: identityData,
  });
  const assistantMsg = JSON.stringify({
    type: "message",
    id: "msg-1",
    parentId: "id-1",
    timestamp: new Date(lastTs).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: assistantText }],
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { total: 0 } },
      stopReason: "stop",
      timestamp: lastTs,
    },
  });
  fs.writeFileSync(filePath, `${header}\n${identityEntry}\n${assistantMsg}\n`, "utf-8");
}

describe("SubagentStore", () => {
  let rootDir: string;
  let tmpDir: string;

  beforeEach(() => {
    // [DS3] 两层布局：tmpDir 深一层（对齐生产 <enc> 段结构），sessions-index.json 落
    // dirname(tmpDir)=rootDir 内随 afterEach 清理（含 MF-3/S-20 的嵌套 <enc> 段索引）。
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-test-"));
    tmpDir = path.join(rootDir, "sessions");
    fs.mkdirSync(tmpDir);
  });
  afterEach(() => {
    // maxRetries：fire-and-forget 的 sessions-index 写可能与删除并发（ENOTEMPTY 竞态）
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    // [PS-14] 恢复 saveIndex 默认 resolve 实现 + 清 logger 断言（用例间隔离）
    saveIndexMock.mockReset();
    saveIndexMock.mockImplementation(() => Promise.resolve());
    loggerMock.debug.mockClear();
    loggerMock.warn.mockClear();
    loggerMock.error.mockClear();
  });

  // ============================================================
  // archive 立即移除
  // ============================================================
  describe("archive 立即移除", () => {
    it("archive 后子代理立即从内存移除（不再 linger）", async () => {
      const store = new SubagentStore(() => tmpDir);
      const r = makeRecord({ id: "sync-1", status: "idle" });
      await store.register(r);
      expect(store.getMutable("sync-1")).toBeDefined();
      store.archive(r);
      expect(store.getMutable("sync-1")).toBeUndefined();
    });

    it("background 子代理同样立即移除（不再 FIFO）", async () => {
      const store = new SubagentStore(() => tmpDir);
      const r = makeRecord({ id: "bg-1", status: "idle" });
      await store.register(r);
      store.archive(r);
      expect(store.getMutable("bg-1")).toBeUndefined();
    });
  });

  // ============================================================
  // collectRecords：内存(running) + 磁盘(重建) 合并
  // ============================================================
  describe("collectRecords 合并", () => {
    it("内存 running 子代理出现在结果中", async () => {
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "run-1", startedAt: 1000 }));
      const ids = store.collectRecords(100).map((r) => r.id);
      expect(ids).toContain("run-1");
    });

    it("磁盘 session.jsonl 重建的子代理出现在结果中（无 sidecar → idle + interrupted-by-restart，§3.2.4 单规则）", () => {
      const sessionFile = path.join(tmpDir, "2026-01-01-uuid-a.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "worker", task: "do it", startedAt: 5000,
      });
      // 无 sidecar → 重建单规则兜底 idle + interrupted-by-restart（§3.2.4「文件不存在」行）
      const store = new SubagentStore(() => tmpDir);
      const found = store.collectRecords(100).find((r) => r.id === "bg-1");
      expect(found).toBeDefined();
      expect(found?.status).toBe("idle");
      expect(found?.stopReason).toBe("interrupted-by-restart");
      expect(found?.agent).toBe("worker");
      // [perf] 列表是 light（头部 identity，详情字段缺省）——turns/tokens/result 走 getFullRecord 懒加载
      expect(found?.turns).toBe(0);
      expect(found?.result).toBeUndefined();
      const full = store.getFullRecord("bg-1");
      expect(full?.turns).toBe(1);
      expect(full?.totalTokens).toBe(30);
      expect(full?.result).toBe("result text");
      expect(full?.status).toBe("idle"); // 单规则在全量路径同样套用
    });

    it("statusFilter='running' 只剩内存 running（§3.2.4：磁盘重建恒 idle，running 只在回合在飞时有意义）", async () => {
      const sessionFile = path.join(tmpDir, "2026-01-01-uuid-a.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "worker", task: "do it", startedAt: 5000,
      });
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "run-1", startedAt: 1000 }));
      const filter: StatusFilter = "running";
      const ids = store.collectRecords(100, filter).map((r) => r.id);
      // 磁盘 bg-1 重建为 idle（单规则），filter=running 只剩内存 run-1
      expect(ids).toEqual(["run-1"]);
    });

    it("statusFilter='all'（默认）返回内存 + 磁盘", async () => {
      const sessionFile = path.join(tmpDir, "2026-01-01-uuid-a.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "worker", task: "do it", startedAt: 5000,
      });
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "run-1", startedAt: 1000 }));
      const ids = store.collectRecords(100).map((r) => r.id);
      expect(ids).toContain("run-1");
      expect(ids).toContain("bg-1");
    });

    it("内存 running 优先于磁盘同 id（内存覆盖）", async () => {
      const sessionFile = path.join(tmpDir, "2026-01-01-uuid-a.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "dup-1", agent: "worker", task: "from disk", startedAt: 5000,
      });
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "dup-1", status: "running", startedAt: 5000 }));
      const found = store.collectRecords(100).find((r) => r.id === "dup-1");
      expect(found?.status).toBe("running"); // 内存 running 覆盖磁盘 idle（SP-2）
    });

    it("[MF-3/S-20] 跨进程组合：子进程（worktree）写入 mainSessionId 树的深层子代理被 ROOT store 重建，同 mainSessionId 全树可见、他树被排除", () => {
      // [session-store-layout-inversion] 分区键 = mainSessionId（旧 enc(cwd) 分区退役）：
      // worktree 子进程把其子子代理的 session 文件写到同一 mainSessionId 树
      // （`<root>/<rootSid>/subagents/sessions/`），ROOT 进程的 store 扫同一目录重建；
      // 他树（不同 mainSessionId）子代理靠 mainSessionFilter 排除（隔离不破坏）。
      const rootSid = "root-main";
      const sessionsDir = getSubagentSessionDir(rootSid, tmpDir);
      const recordsDir = getSubagentRecordsDir(rootSid, tmpDir);

      // 父子代理 A（ROOT 自己 spawn，parentSubagentId 缺省=顶层）+ 孙子代理 C（B 子进程写入，
      // 同 mainSessionId、parentSubagentId=A、depth=2）+ 他树子代理 X（mainSessionId 不同）
      fs.mkdirSync(sessionsDir, { recursive: true });
      writeSessionJsonl(path.join(sessionsDir, "2026-01-01-uuid-a.jsonl"), {
        id: "sa-A", agent: "worker", task: "level1", startedAt: 1000, mainSessionId: "root-main",
      });
      writeSessionJsonl(path.join(sessionsDir, "2026-01-01-uuid-c.jsonl"), {
        id: "sa-C", agent: "worker", task: "level3", startedAt: 3000,
        mainSessionId: "root-main", parentSubagentId: "sa-A", depth: 2,
      });
      writeSessionJsonl(path.join(sessionsDir, "2026-01-01-uuid-x.jsonl"), {
        id: "sa-X", agent: "worker", task: "other root", startedAt: 4000, mainSessionId: "root-other",
      });

      // ROOT 进程的 store：sessionsDir/recordsDir 与子进程写盘目录同段（getSubagentSessionDir 同源）
      const store = new SubagentStore(() => sessionsDir, new ManifestStore(() => recordsDir), undefined);
      const recs = store.collectRecords(10, "all", "root-main");
      const ids = recs.map((r) => r.id);

      // 全树可见：A（顶层）与 C（深度 2，跨进程写入）都在列表，身份字段正确
      expect(ids).toContain("sa-A");
      expect(ids).toContain("sa-C");
      const c = recs.find((r) => r.id === "sa-C");
      expect(c?.parentSubagentId).toBe("sa-A");
      expect(c?.depth).toBe(2);
      // 他树子代理被 mainSessionFilter 排除（隔离不破坏）
      expect(ids).not.toContain("sa-X");
    });
  });

  // ============================================================
  // cancelled tombstone override
  // ============================================================

  // ============================================================
  // evidence 取证指针附加（[subagent-observability §3.3.6] 查询漏斗单点）
  // ============================================================
  describe("collectRecords evidence 取证指针", () => {
    it("事件面接线的 store：collectRecords 附加 eventsFile（D3 落点）+ lastSeq（fold 水位）", async () => {
      const recordsDir = path.join(rootDir, "records");
      fs.mkdirSync(recordsDir, { recursive: true });
      const store = new SubagentStore(() => tmpDir, undefined, undefined, () => recordsDir);
      // register 写 subagent-created 事件（D3 表行 1）→ fold lastSeq ≥ 1
      await store.register(makeRecord({ id: "ev-1", startedAt: 1000 }));
      const found = store.collectRecords(100).find((r) => r.id === "ev-1");
      expect(found?.evidence).toBeDefined();
      expect(found?.evidence?.eventsFile).toBe(subagentEventsPath(recordsDir, "ev-1"));
      expect(found?.evidence?.lastSeq).toBeGreaterThanOrEqual(1);
    });

    it("事件面未接线（无 manifestDir 纯内存形态）→ evidence 缺省（不产死指针）", async () => {
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "ev-2", startedAt: 1000 }));
      const found = store.collectRecords(100).find((r) => r.id === "ev-2");
      expect(found?.evidence).toBeUndefined();
    });
  });

  // ============================================================
  // compareRecords 排序稳定性（内存 running 子代理）
  // ============================================================
  describe("compareRecords 排序", () => {
    it("status priority（running < closed）", async () => {
      const store = new SubagentStore(() => tmpDir);
      // 被测对象 = compareRecords 的状态优先级：两条内存记录即可表达（磁盘终态投影
      // 已由事件流承载，与本用例的比较逻辑无关——不再借 sidecar fixture 造形态）。
      const running = makeRecord({ id: "run-1", startedAt: 3000, status: "running" });
      const closed = makeRecord({
        id: "done-1",
        startedAt: 5000,
        status: "idle",
        stopReason: "completed",
        closedReason: "gc",
      });
      await store.register(running);
      await store.register(closed);
      const ids = store.collectRecords(100).map((r) => r.id);
      expect(ids[0]).toBe("run-1"); // running(0) 排在 closed(3) 前
    });

    it("同 status 时 startedAt desc（新→旧）", () => {
      const store = new SubagentStore(() => tmpDir);
      writeSessionJsonl(path.join(tmpDir, "old.jsonl"), {
        id: "old", agent: "w", task: "t", startedAt: 1000,
      });
      writeSessionJsonl(path.join(tmpDir, "new.jsonl"), {
        id: "new", agent: "w", task: "t", startedAt: 9000,
      });
      // 两个都是 running（磁盘重建，无 sidecar → SP-2 兜底 running，旧 idle 折入），按 startedAt desc
      const ids = store.collectRecords(100).map((r) => r.id);
      expect(ids).toEqual(["new", "old"]);
    });
  });

  // ============================================================
  // running 态子代理（M2-A chatMode 续聊；v4 B-1：旧 idle 折入 running）
  // ============================================================
  describe("running 态子代理（旧 idle 折入，等待续聊）", () => {
    it("getMutable 能查到 running 子代理（不筛 status，running 子代理留内存不 archive）", async () => {
      const store = new SubagentStore(() => tmpDir);
      const r = makeRecord({ id: "idle-1", status: "running" });
      await store.register(r);
      // running 子代理不 archive → getMutable 仍可查（续聊定位依赖此）
      expect(store.getMutable("idle-1")).toBe(r);
    });

    it("running 子代理经 collectRecords(statusFilter=all) 可见", async () => {
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "idle-2", status: "running" }));
      const ids = store.collectRecords(100, "all").map((r) => r.id);
      expect(ids).toContain("idle-2");
    });

    it("running 子代理经 collectRecords(statusFilter=running) 可见（v4 B-1：旧 idle 折入 running）", async () => {
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "idle-3", status: "running" }));
      const ids = store.collectRecords(100, "running").map((r) => r.id);
      expect(ids).toContain("idle-3");
    });
  });


  // ============================================================
  // 重建缓存
  // ============================================================
  describe("重建缓存", () => {
    it("新 session.jsonl 无需内存事件即立即可见（[perf] stat 校验取代 notifyChange 整体失效）", () => {
      const store = new SubagentStore(() => tmpDir);
      // 首次 collect：空目录
      expect(store.collectRecords(100)).toHaveLength(0);
      // 写新 session.jsonl（模拟外部进程/子进程写入——不经本进程任何内存事件）
      writeSessionJsonl(path.join(tmpDir, "new.jsonl"), {
        id: "bg-1", agent: "w", task: "t", startedAt: 1000,
      });
      // [perf] 旧实现：reconCache 建立后只能靠 register/archive 触发 notifyChange 失效，
      // 否则永远 stale（外部进程写入的文件对本进程不可见）。新实现：每次 collectRecords
      // 都 readdir + stat 校验，新文件立即可见（同时修复跨进程可见性）。
      const ids = store.collectRecords(100).map((r) => r.id);
      expect(ids).toContain("bg-1");
    });
  });

  // ============================================================
  // dispose / revive
  // ============================================================
  describe("dispose / revive", () => {
    it("dispose 后 notifyChange 不再触发 listener", async () => {
      const store = new SubagentStore(() => tmpDir);
      let count = 0;
      store.onChange(() => { count++; });
      await store.register(makeRecord({ id: "r1", startedAt: 1000 }));
      expect(count).toBe(1);
      store.dispose();
      await store.register(makeRecord({ id: "r2", startedAt: 2000 }));
      expect(count).toBe(1); // dispose 后不再通知
    });
  });

  // ============================================================
  // [U3 / §3.2.4] 重建单规则：重建一律得 idle——落定自事件流折叠派生（无落定
  // 则 interrupted-by-restart 兜底）；`.state` sidecar 读侧已退场（写面族随事件
  // 流改造不再产出），下列历史 sidecar 输入形态构造的文件读侧零消费，用例锁定
  // 「其存在不干扰折叠判定」
  // ============================================================
  describe("重建单规则（§3.2.4）", () => {
    const SESSION_ID = "bg-1";
    const STARTED_AT = 1000;

    function writeBaseSession(): string {
      const sessionFile = path.join(tmpDir, "2026-01-01-uuid-sidecar.jsonl");
      writeSessionJsonl(sessionFile, {
        id: SESSION_ID, agent: "worker", task: "do it", startedAt: STARTED_AT,
      });
      return sessionFile;
    }

    // ── 输入 1: 历史 `.state` 新格式落定 {status:"idle", reason} 文件（写面已随
    //    事件流改造退场——读侧零消费，锁定其存在不干扰折叠判定）──
    it(".state 新格式 stopReason 非法值（外部损坏）→ idle + interrupted-by-restart 兜底", () => {
      const sessionFile = writeBaseSession();
      fs.writeFileSync(`${sessionFile}.state`, JSON.stringify({ status: "idle", reason: "garbage-reason" }), "utf-8");
      const store = new SubagentStore(() => tmpDir);
      const found = store.collectRecords(100).find((r) => r.id === SESSION_ID);
      expect(found?.status).toBe("idle");
      expect(found?.stopReason).toBe("interrupted-by-restart");
    });

    // ── 输入 2/2b/3: 旧 finalized / 旧 cancelled sidecar——读侧零消费，「上行
    //    映射 / legacy 投影判据」分支已随 `.state` 读侧退场（无对应用例；此类文件
    //    与输入 1 同落「无有效落定 → 兜底 idle + interrupted-by-restart」一支）──
    // ── 输入 4: 无 sidecar → idle + interrupted-by-restart（崩溃在途 / 尚未收口）──
    it("无任何 sidecar → idle + interrupted-by-restart（§3.2.4「文件不存在」行；.alive 不影响判定）", () => {
      const sessionFile = writeBaseSession();
      // .alive 在持（异宿主探活形态）不参与 status 判定——探活读面走 findForeignLiveInstance 现查
      writeAliveMarker(sessionFile, { pid: process.pid, id: SESSION_ID, startedAt: STARTED_AT });
      const store = new SubagentStore(() => tmpDir);
      const found = store.collectRecords(100).find((r) => r.id === SESSION_ID);
      expect(found?.status).toBe("idle");
      expect(found?.stopReason).toBe("interrupted-by-restart");
      expect(found?.closedReason).toBeUndefined();
      expect(found?.endedAt).toBeUndefined();
      expect(found).not.toHaveProperty("externalInstance");
    });

    it(".alive + 死 pid（崩溃残留）→ 同款 idle + interrupted-by-restart", () => {
      const sessionFile = writeBaseSession();
      writeAliveMarker(sessionFile, { pid: 9999999, id: SESSION_ID, startedAt: STARTED_AT });
      const store = new SubagentStore(() => tmpDir);
      const found = store.collectRecords(100).find((r) => r.id === SESSION_ID);
      expect(found?.status).toBe("idle");
      expect(found?.stopReason).toBe("interrupted-by-restart");
    });

    // ── 兼容读回归：存量旧名共存时 .cancelled 优先于 .finalized ──
    // ── 新名权威：.state 与存量旧名共存时 .state 胜出 ──
  });

  // ============================================================
  // session 隔离（问题 1 修复）
  // ============================================================
  describe("session 隔离（mainSessionId 过滤）", () => {
    it("磁盘源：只返回 mainSessionId 匹配的子代理", () => {
      writeSessionJsonl(path.join(tmpDir, "mine.jsonl"), {
        id: "mine", agent: "w", task: "t", startedAt: 1000, mainSessionId: "sess-A",
      });
      writeSessionJsonl(path.join(tmpDir, "other.jsonl"), {
        id: "other", agent: "w", task: "t", startedAt: 2000, mainSessionId: "sess-B",
      });
      const store = new SubagentStore(() => tmpDir);
      const ids = store.collectRecords(100, "all", "sess-A").map((r) => r.id);
      expect(ids).toEqual(["mine"]); // other 属于 sess-B，被隔离
    });

    it("磁盘源：mainSessionId 缺失（旧文件）被排除（无法判定归属）", () => {
      writeSessionJsonl(path.join(tmpDir, "legacy.jsonl"), {
        id: "legacy", agent: "w", task: "t", startedAt: 1000, // 无 mainSessionId
      });
      const store = new SubagentStore(() => tmpDir);
      const ids = store.collectRecords(100, "all", "sess-A").map((r) => r.id);
      expect(ids).toEqual([]); // 旧文件被排除
    });

    it("磁盘源：不传 filter（undefined）不过滤（向后兼容）", () => {
      writeSessionJsonl(path.join(tmpDir, "legacy.jsonl"), {
        id: "legacy", agent: "w", task: "t", startedAt: 1000,
      });
      writeSessionJsonl(path.join(tmpDir, "tagged.jsonl"), {
        id: "tagged", agent: "w", task: "t", startedAt: 2000, mainSessionId: "sess-A",
      });
      const store = new SubagentStore(() => tmpDir);
      const ids = store.collectRecords(100).map((r) => r.id);
      expect(ids.sort()).toEqual(["legacy", "tagged"]); // 全返回，不过滤
    });

    it("内存源：只返回 mainSessionId 匹配的 running 子代理", async () => {
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "mine", startedAt: 1000, mainSessionId: "sess-A" }));
      await store.register(makeRecord({ id: "other", startedAt: 2000, mainSessionId: "sess-B" }));
      const ids = store.collectRecords(100, "all", "sess-A").map((r) => r.id);
      expect(ids).toEqual(["mine"]);
    });

    it("内存+磁盘混合：同时按 session 过滤", async () => {
      writeSessionJsonl(path.join(tmpDir, "disk-A.jsonl"), {
        id: "disk-A", agent: "w", task: "t", startedAt: 1000, mainSessionId: "sess-A",
      });
      writeSessionJsonl(path.join(tmpDir, "disk-B.jsonl"), {
        id: "disk-B", agent: "w", task: "t", startedAt: 2000, mainSessionId: "sess-B",
      });
      const store = new SubagentStore(() => tmpDir);
      await store.register(makeRecord({ id: "mem-A", startedAt: 3000, mainSessionId: "sess-A" }));
      await store.register(makeRecord({ id: "mem-B", startedAt: 4000, mainSessionId: "sess-B" }));
      const ids = store.collectRecords(100, "all", "sess-A").map((r) => r.id).sort();
      expect(ids).toEqual(["disk-A", "mem-A"]);
    });

    it("重建缓存：不同 filter 共享缓存，不交叉污染", () => {
      writeSessionJsonl(path.join(tmpDir, "a.jsonl"), {
        id: "a", agent: "w", task: "t", startedAt: 1000, mainSessionId: "sess-A",
      });
      writeSessionJsonl(path.join(tmpDir, "b.jsonl"), {
        id: "b", agent: "w", task: "t", startedAt: 2000, mainSessionId: "sess-B",
      });
      const store = new SubagentStore(() => tmpDir);
      // 先查 sess-A（建缓存）
      expect(store.collectRecords(100, "all", "sess-A").map((r) => r.id)).toEqual(["a"]);
      // 再查 sess-B（复用缓存基底，过滤不交叉）
      expect(store.collectRecords(100, "all", "sess-B").map((r) => r.id)).toEqual(["b"]);
      // 不带 filter（复用缓存，全量）
      expect(store.collectRecords(100).map((r) => r.id).sort()).toEqual(["a", "b"]);
    });
  });

  // ============================================================
  // endedAt 重建（问题 2 修复：终态耗时不再随墙钟增长）
  // [② 读侧换源] 统计域源 = 折叠落定（subagent-settled / 回合落定事件）：
  //   idle 落定形态 → 正向断言（值来自折叠）；在途/中断无落定形态 → 保持 undefined。
  // ============================================================
  describe("endedAt 重建（耗时不再无限增长）", () => {
    it("无落定事件（在途中断）→ endedAt 保持 undefined（非终态，与内存 settle 形态一致）", () => {
      const sessionFile = path.join(tmpDir, "crash.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "w", task: "t",
        startedAt: 5000, lastTs: 9000, mainSessionId: "sess-A",
      });
      const store = new SubagentStore(() => tmpDir);
      const found = store.collectRecords(100, "all", "sess-A").find((r) => r.id === "bg-1");
      expect(found?.status).toBe("idle");
      // 非终态语义：endedAt 保持 undefined（待续聊；与内存 settleSession 形态一致）
      expect(found?.endedAt).toBeUndefined();
    });

    it(".alive 在持 → endedAt 保持 undefined（.alive 不参与 status 判定，耗时继续增长是正确的）", () => {
      const sessionFile = path.join(tmpDir, "alive.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "w", task: "t",
        startedAt: Date.now() - 1000, lastTs: Date.now(), mainSessionId: "sess-A",
      });
      writeAliveMarker(sessionFile, { pid: process.pid, id: "bg-1", startedAt: Date.now() - 1000 });
      const store = new SubagentStore(() => tmpDir);
      const found = store.collectRecords(100, "all", "sess-A").find((r) => r.id === "bg-1");
      expect(found?.status).toBe("idle");
      expect(found?.endedAt).toBeUndefined();
    });

    it("[② 读侧换源] subagent-settled 落定在场 → endedAt/turns/totalTokens 正向取折叠终值", () => {
      const sessionFile = path.join(tmpDir, "settled.jsonl");
      const recordsDir = path.join(tmpDir, "records");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "w", task: "t",
        startedAt: 5000, lastTs: 9000, mainSessionId: "sess-A",
      });
      seedTerminalRecordForSessionFile(sessionFile, recordsDir, {
        stopReason: "completed",
        endedAt: 9000,
        turns: 4,
        totalTokens: 60725,
      });
      const store = new SubagentStore(() => tmpDir, undefined, undefined, () => recordsDir);
      const found = store.collectRecords(100, "all", "sess-A").find((r) => r.id === "bg-1");
      expect(found?.status).toBe("idle");
      expect(found?.stopReason).toBe("completed");
      expect(found?.endedAt).toBe(9000);
      expect(found?.turns).toBe(4);
      expect(found?.totalTokens).toBe(60725);
    });

    it("[② 读侧换源] 回合落定是最后一条事件 → endedAt 取 round-idle ts（回合结束留存形态）", () => {
      const sessionFile = path.join(tmpDir, "round-idle.jsonl");
      const recordsDir = path.join(tmpDir, "records");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "w", task: "t",
        startedAt: 5000, lastTs: 9000, mainSessionId: "sess-A",
      });
      seedTerminalRecordForSessionFile(sessionFile, recordsDir, {
        stopReason: "completed",
        idleTurn: { turn: 2, ts: 8800, turns: 2, totalTokens: 300 },
      });
      const store = new SubagentStore(() => tmpDir, undefined, undefined, () => recordsDir);
      const found = store.collectRecords(100, "all", "sess-A").find((r) => r.id === "bg-1");
      expect(found?.status).toBe("idle");
      expect(found?.endedAt).toBe(8800);
      expect(found?.turns).toBe(2);
      expect(found?.totalTokens).toBe(300);
      expect(found?.turnIndex).toBe(2);
    });

    it("[② 读侧换源] 回合落定之后又回合开始（在途续回合）→ 统计不投影（0/undefined，round 取当前回合）", () => {
      const sessionFile = path.join(tmpDir, "round-idle-then-start.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "bg-1", agent: "w", task: "t",
        startedAt: 5000, lastTs: 9000, mainSessionId: "sess-A",
      });
      // 手写事件序：created → round-started(1) → round-idle → round-started(2)——在途续回合。
      const id = "bg-1";
      const frames = [
        JSON.stringify({ type: "subagent-created", seq: 1, ts: 5000, id, agent: "w", task: "t", slug: "s", origin: "tool", mainSessionId: "sess-A", depth: 0, startedAt: 5000 }),
        JSON.stringify({ type: "subagent-turn-started", seq: 2, ts: 5100, turn: 1, reopenGeneration: 0 }),
        JSON.stringify({ type: "subagent-turn-ended", seq: 3, ts: 5200, turn: 1, stopReason: "completed", turns: 7, totalTokens: 999 }),
        JSON.stringify({ type: "subagent-turn-started", seq: 4, ts: 5300, turn: 2, reopenGeneration: 0 }),
      ];
      fs.mkdirSync(path.join(tmpDir, "records"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "records", `${id}.events`),
        `${JSON.stringify({ type: "subagent-events", id })}\n${frames.join("\n")}\n`,
        "utf-8",
      );
      const store = new SubagentStore(() => tmpDir, undefined, undefined, () => path.join(tmpDir, "records"));
      const found = store.collectRecords(100, "all", "sess-A").find((r) => r.id === "bg-1");
      expect(found?.status).toBe("idle"); // 重建单规则兜底（无落定 → interrupted-by-restart 展示）
      expect(found?.stopReason).toBe("interrupted-by-restart");
      // 上一回合的统计不投影（lastEvent 守卫）；round 取当前回合（round-started 携带）。
      expect(found?.endedAt).toBeUndefined();
      expect(found?.turns).toBe(0);
      expect(found?.totalTokens).toBe(0);
      expect(found?.turnIndex).toBe(2);
    });
  });

  // ============================================================
  // [BL-M1] 修复：损坏 manifest 上报 pi.appendEntry（用户可见）
  // collectRecords 跳过 mapManifestStatus 返回 null 的 manifest 时，除 console.warn
  // 外还需调 pi.appendEntry("subagent:manifest-invalid-status", ...) 让用户能在 session
  // 内复盘事故——避免磁盘陈旧/损坏 manifest 被静默吞掉。
  // ============================================================
  describe("manifest status 越界（损坏 manifest）", () => {
    /** 构造一个 status 越界的 manifest mock。
     *  SubagentManifest.status union 是 4 态，运行时却可能收到陈旧 "error" / 意外 "crashed"
     * 等越界值——isValidManifest 当前挡掉了大部分，但 manifestStore.listAllSync 与
     *  mapManifestStatus 之间仍有防御层（[BL-M1] 修复记录）。本测试用 unknown-cast 模拟
     *  一个越过 SubagentManifest 静态类型的对象，验证 collectRecords 反应正确。 */
    function brokenManifest(): SubagentManifest {
      // eslint-disable-next-line taste/no-unsafe-cast -- intentional: cast status 越界值模拟磁盘损坏 manifest（测试目的本身）
      return {
        id: "broken-1",
        mainSessionId: "sess-current",
        agent: "worker",
        status: "crashed", // 越界值（union 不含 "crashed"，SP-1 后 valid statuses = running/closed/cancelled）
        createdAt: 1000,
      } as unknown as SubagentManifest;
    }

    /** Mock ManifestStore 让测试不依赖 fs 路径 + isValidManifest 守卫。
     *  source/target 类型不兼容是 intentional（ManifestStore 有多个方法，测试仅需 listAllSync），
     *  `as unknown as ManifestStore` 是 vitest mock 标准 pattern。*/
    function makeManifestStoreMock(manifests: SubagentManifest[]): ManifestStore {
      // eslint-disable-next-line taste/no-unsafe-cast -- intentional: ManifestStore 有多个方法，测试仅需 listAllSync
      return {
        // 复制 manifests 防调用方意外 mutate 共享数组；vi.fn 每次调用返回独立数组
        listAllSync: vi.fn(() => [...manifests]),
      } as unknown as ManifestStore;
    }

    it("collectRecords 跳过越界 status 时调用 pi.appendEntry('subagent:manifest-invalid-status', ...)", () => {
      const pi = { appendEntry: vi.fn() };
      // Mock ManifestStore：listAllSync 返回损坏 manifest，绕开真实 fs 路径与 isValidManifest 守卫。
      const manifestStore = makeManifestStoreMock([brokenManifest()]);
      const store = new SubagentStore(() => tmpDir, manifestStore, pi);

      const result = store.collectRecords(100);

      // 损坏 manifest 不出现在结果中（status 越界被跳过，不降级为 failed——避免误告警）
      expect(result.find((r) => r.id === "broken-1")).toBeUndefined();
      // appendEntry 被调用，customType + data 字段正确
      expect(pi.appendEntry).toHaveBeenCalledTimes(1);
      expect(pi.appendEntry).toHaveBeenCalledWith("subagent:manifest-invalid-status", {
        id: "broken-1",
        status: "crashed",
        mainSessionId: "sess-current",
        agent: "worker",
      });
    });

    it("pi 为 null/undefined 时不抛错（向后兼容：不注入 pi 的旧调用路径）", () => {
      const manifestStore = makeManifestStoreMock([brokenManifest()]);
      // 不传 pi（undefined）—— 模拟 SubagentService 构造期 session_start 未触发的场景。
      const store = new SubagentStore(() => tmpDir, manifestStore);
      expect(() => store.collectRecords(100)).not.toThrow();
      // 损坏 manifest 仍被跳过（不降级）
      const result = store.collectRecords(100);
      expect(result.find((r) => r.id === "broken-1")).toBeUndefined();
    });

    it("setPi() 后 appendEntry 切换到新 pi（覆盖初始 undefined）", () => {
      const pi1 = { appendEntry: vi.fn() };
      const pi2 = { appendEntry: vi.fn() };
      const manifestStore = makeManifestStoreMock([brokenManifest()]);
      const store = new SubagentStore(() => tmpDir, manifestStore, pi1);
      store.setPi(pi2);

      store.collectRecords(100);

      // 切换后只调 pi2（pi1 不再被调用）
      expect(pi1.appendEntry).not.toHaveBeenCalled();
      expect(pi2.appendEntry).toHaveBeenCalledTimes(1);
      expect(pi2.appendEntry).toHaveBeenCalledWith(
        "subagent:manifest-invalid-status",
        expect.objectContaining({ id: "broken-1" }),
      );
    });
  });

  // ============================================================
  // [U3 / §3.2.4] 重建单规则回归锚（原 SP-2 兜底 running 语义随单规则收敛为 idle）
  // ============================================================
  describe("重建单规则回归锚（原 SP-2）", () => {
    // TC-1: 无 sidecar 兜底输出 idle（非 crashed——两态下无派生终态）
    it("TC-1: 无 sidecar + 死 pid → reconstructAll 输出 idle + interrupted-by-restart（可冷路径续聊）", () => {
      const sessionFile = path.join(tmpDir, "sp2-tc1.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "sa-sp2-1", agent: "worker", task: "cross-restart task",
        startedAt: 1000, mainSessionId: "sess-sp2",
      });
      // 无任何 sidecar marker → 单规则兜底
      const store = new SubagentStore(() => tmpDir);
      const found = store.collectRecords(100, "all", "sess-sp2").find((r) => r.id === "sa-sp2-1");
      expect(found).toBeDefined();
      expect(found?.status).toBe("idle");
      expect(found?.stopReason).toBe("interrupted-by-restart");
      // 非终态：endedAt 保持 undefined
      expect(found?.endedAt).toBeUndefined();
    });

    // TC-2: 旧 .state marker（finalized） → idle（上行映射不回归）
    // TC-2b: 旧 .state marker（cancelled） → idle + closedReason=cancelled + stopReason=interrupted
  });

  // ============================================================
  // [U3 / §3.2.4 + 登记 §3.3] 孤儿恢复两入口：journal 在场收编（recoverOrphanRecords）
  // 与 entry-only 纠偏（recoverEntryOnlyOrphans）——一律保留 idle，锚在等 revive。
  // 播种全部走 v2 两条登记条目（注册条目定界 + 非 interrupted 终态条目构成收口证据）。
  // ============================================================
  describe("recoverOrphanRecords 孤儿 entry 纠偏", () => {
    /** 播种用 SubagentView（孤儿场景缺省 mainSessionId=sess-orphan）。 */
    function seedRecord(over: Partial<SubagentView> = {}): SubagentView {
      return makeSubagent({ mainSessionId: "sess-orphan", task: "orphan task", ...over });
    }

    /** 带真实磁盘 fixture + appendEntry 捕获的 store（recordsDir 接线 = 事件 journal 面在场）。 */
    function makeRecoveryStore(): { store: SubagentStore; appended: Array<{ customType: string; data: Record<string, unknown> }> } {
      const appended: Array<{ customType: string; data: Record<string, unknown> }> = [];
      const recordsDir = path.join(rootDir, "records");
      fs.mkdirSync(recordsDir, { recursive: true });
      const store = new SubagentStore(() => tmpDir, undefined, {
        appendEntry: (customType: string, data: unknown) => {
          appended.push({ customType, data: data as Record<string, unknown> });
        },
      } as never, () => recordsDir);
      return { store, appended };
    }

    /** 写主 session fixture（含指定 v2 subagent-record entry 序列）。 */
    function writeMainSession(entries: unknown[]): string {
      const mainFile = path.join(tmpDir, "main-session.jsonl");
      const lines = entries.map((d) => JSON.stringify({ type: "custom", id: `e-${Math.random()}`, parentId: null, customType: SUBAGENT_RECORD_CUSTOM_TYPE, data: d }));
      fs.writeFileSync(mainFile, lines.join("\n") + "\n", "utf-8");
      return mainFile;
    }

    /**
     * [登记 §3.3] 给子代理播种真实事件 journal（收编入口 recoverOrphanRecords 的在场
     * 前提）：created 事件携带身份域 → fold 的 lastSeq>0 且 identity 在场，收编可落地。
     */
    function seedRecordJournal(id: string, over: Record<string, unknown> = {}): void {
      const recordsDir = path.join(rootDir, "records");
      fs.mkdirSync(recordsDir, { recursive: true });
      const created = {
        type: "subagent-created",
        seq: 1,
        ts: 1000,
        id,
        agent: "worker",
        task: "orphan task",
        slug: "s",
        origin: "tool",
        mainSessionId: "sess-orphan",
        depth: 0,
        startedAt: 1000,
        ...over,
      };
      fs.writeFileSync(
        subagentEventsPath(recordsDir, id),
        `${JSON.stringify({ type: "subagent-events", id })}\n${JSON.stringify(created)}\n`,
        "utf-8",
      );
    }

    it("in-flight 孤儿（注册条目残留 running + journal 在场）→ 收编 idle entry + interrupted-by-restart，无直断无 sidecar（[F3] 旧 closed+gc+error 直断退役）", () => {
      const sessionFile = path.join(tmpDir, "orphan-done.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "sa-orphan-1", agent: "worker", task: "orphan done",
        startedAt: 1000, mainSessionId: "sess-orphan",
      });
      seedRecordJournal("sa-orphan-1", { task: "orphan done" });
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-orphan-1", task: "orphan done", startedAt: 1000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverOrphanRecords("sess-orphan", mainFile);

      const entry = appended.find((c) => c.data.id === "sa-orphan-1");
      expect(entry?.customType).toBe("subagent-record");
      // 收编产物 = v2 终态条目；一律保留 idle（锚在，等 revive）：不写死因 error
      expect(entry?.data.kind).toBe("settled");
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      expect(entry?.data.error).toBeUndefined();
      // 不写 .state 防重锚（writeFinalizedState(file,"gc") 写点已删——磁盘重建面已收敛 idle）
      expect(fs.existsSync(`${sessionFile}.state`)).toBe(false);
      // 幂等：收编追加 subagent-settled 事件后 fold 已 settled，二次调用自然不再命中
      const again = [...appended];
      store.recoverOrphanRecords("sess-orphan", mainFile);
      expect(appended.length).toBe(again.length);
      const found = store.collectRecords(100, "all", "sess-orphan").find((r) => r.id === "sa-orphan-1");
      expect(found?.status).toBe("idle");
    });

    it("SP-5 完成态残留（注册条目 + journal 在场）→ 同款 idle 收编；result 全文落点迁至子 session 文件（v1 快照 merge 已随兼容层删除）", () => {
      const sessionFile = path.join(tmpDir, "orphan-sp5.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "sa-orphan-sp5", agent: "worker", task: "sp5 done",
        startedAt: 6000, mainSessionId: "sess-orphan",
      }, "final answer text");
      seedRecordJournal("sa-orphan-sp5", { task: "sp5 done", startedAt: 6000 });
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-orphan-sp5", task: "sp5 done", startedAt: 6000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverOrphanRecords("sess-orphan", mainFile);

      const entry = appended.find((c) => c.data.id === "sa-orphan-sp5");
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      expect(entry?.data.error).toBeUndefined();
      // v2 下 result 全文的载体 = 子 session 文件（收编是状态迁移不是信息重建）：读面仍拿得到
      const found = store.collectRecords(100, "all", "sess-orphan").find((r) => r.id === "sa-orphan-sp5");
      expect(found?.status).toBe("idle");
      expect(store.getFullRecord("sa-orphan-sp5")?.result).toBe("final answer text");
    });

    it("在飞残留 running（无产出）→ 收编 idle（[U5/D4] resumable 字段退役——可续聊资格由 idle 直读承载）", () => {
      const sessionFile = path.join(tmpDir, "orphan-resumable.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "sa-orphan-res", agent: "worker", task: "resumable orphan",
        startedAt: 7000, mainSessionId: "sess-orphan",
      });
      seedRecordJournal("sa-orphan-res", { task: "resumable orphan", startedAt: 7000 });
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-orphan-res", task: "resumable orphan", startedAt: 7000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverOrphanRecords("sess-orphan", mainFile);

      const entry = appended.find((c) => c.data.id === "sa-orphan-res");
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      expect(fs.existsSync(`${sessionFile}.state`)).toBe(false);
    });

    it("[P4-② ⛔ two-state-convergence U5] W4 纳管态孤儿（failed/error 只在内存，entry-born 无锚）跨重启 → entry-only 纠偏 idle + interrupted-by-restart", () => {
      // [subagent-observability u3 退役注记] 原 W4 新态产点 adoptEngineDeath 写点已随
      // 判定事实化退役删除（引擎死亡走正常回合结束——error 停因 + 失败事实写入记录，跨回合
      // 可见）；本用例锁定的「纳管态孤儿跨重启 → entry-only 纠偏 idle +
      // interrupted-by-restart」归宿语义不变（[W1/D2] 过程 entry 停写：回合结束事实只在
      // 事件流/内存，v2 注册条目结构上不承载）。
      // 设计 D6a 登记：W4 跨重启归宿 = 孤儿纠偏 idle 等 revive（非 readopt——
      // isBootReadoptable 现状空转）。
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-orphan-w4", task: "w4 adopt orphan", slug: "w4", startedAt: 8000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      // entry-born 无子文件锚形态 → recoverEntryOnlyOrphans（finalizeEntryOnlyOrphan）
      store.recoverEntryOnlyOrphans(mainFile, "sess-orphan");

      const entry = appended.find((c) => c.data.id === "sa-orphan-w4");
      // 纠偏 idle 等 revive（非 readopt、非直断）——message 冷查链 idle 全候选可复活
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      expect(entry?.data.error).toBeUndefined();
      // [U5/D4] resumable 字段退役——可续聊复活资格由 idle 直读承载，无需独立信号位
      expect(entry?.data.status).toBe("idle");
    });

    it("子文件末行截断 → 收编与子文件正文解耦：照常 idle、无截断 error（末行判读路径已删）", () => {
      const sessionFile = path.join(tmpDir, "orphan-truncated.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "sa-orphan-2", agent: "worker", task: "orphan truncated",
        startedAt: 2000, mainSessionId: "sess-orphan",
      });
      // 制造截断：append 半行 JSON（无换行结尾）——旧实现判「truncated」落 error
      fs.appendFileSync(sessionFile, '{"type":"message","id":"msg-2","pare', "utf-8");
      seedRecordJournal("sa-orphan-2", { task: "orphan truncated", startedAt: 2000 });
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-orphan-2", task: "orphan truncated", startedAt: 2000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverOrphanRecords("sess-orphan", mainFile);

      const entry = appended.find((c) => c.data.id === "sa-orphan-2");
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      expect(entry?.data.error).toBeUndefined();
    });

    it("chatMode 孤儿 → 同款 idle 收编（无 running/chatMode 分流），entry 无 chatMode 残留键", () => {
      const sessionFile = path.join(tmpDir, "orphan-chat.jsonl");
      writeSessionJsonl(sessionFile, {
        id: "sa-orphan-3", agent: "worker", task: "orphan chat",
        startedAt: 3000, mainSessionId: "sess-orphan", chatMode: true,
      });
      seedRecordJournal("sa-orphan-3", { task: "orphan chat", startedAt: 3000 });
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-orphan-3", task: "orphan chat", startedAt: 3000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverOrphanRecords("sess-orphan", mainFile);

      const entry = appended.find((c) => c.data.id === "sa-orphan-3");
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      // [modeless 波1] chatMode 停写——entry 无此键（旧 entry 残留键读侧忽略）
      expect(entry?.data.chatMode).toBeUndefined();
      expect(fs.existsSync(`${sessionFile}.state`)).toBe(false);
    });

    it("entry 已收口（注册 + 非 interrupted 终态）/ 无 entry 残留 → 不进判定（零 append）", () => {
      const closedFile = path.join(tmpDir, "orphan-closed.jsonl");
      writeSessionJsonl(closedFile, {
        id: "sa-orphan-4", agent: "worker", task: "already settled",
        startedAt: 4000, mainSessionId: "sess-orphan",
      });
      seedTerminalRecord(path.join(rootDir, "records"), { id: "sa-orphan-4", startedAt: 4000, stopReason: "disconnected" });
      const noEntryFile = path.join(tmpDir, "orphan-noentry.jsonl");
      writeSessionJsonl(noEntryFile, {
        id: "sa-orphan-6", agent: "worker", task: "no main entry",
        startedAt: 4500, mainSessionId: "sess-orphan",
      });
      // sa-orphan-6 的收口证据 = 注册 + 非 interrupted 终态条目；journal 也在场
      //（终态证据判据回归则收编被放行 → 本用例红）。
      seedRecordJournal("sa-orphan-6", { task: "no main entry", startedAt: 4500 });
      const mainFile = writeMainSession([
        // sa-orphan-4 无注册条目；sa-orphan-6 注册 + completed 终态
        v2RegisteredEntry(seedRecord({ id: "sa-orphan-6", task: "no main entry", startedAt: 4500, status: "idle", stopReason: "completed" })),
        v2SettledEntry(seedRecord({ id: "sa-orphan-6", task: "no main entry", startedAt: 4500, status: "idle", stopReason: "completed", endedAt: 4600 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverOrphanRecords("sess-orphan", mainFile);
      expect(appended.find((c) => c.data.id === "sa-orphan-4")).toBeUndefined();
      expect(appended.find((c) => c.data.id === "sa-orphan-6")).toBeUndefined();
    });

    it("entry-born 孤儿（无子文件 + 无 journal，spawn 窗口期死亡）→ idle + interrupted-by-restart（直断 closed+gc+error 退役）", () => {
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-entryonly-1", task: "spawn interrupted", slug: "s", startedAt: 6000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverEntryOnlyOrphans(mainFile, "sess-orphan");

      const entry = appended.find((c) => c.data.id === "sa-entryonly-1");
      // 保持 idle 可见（无锚判据的续聊拒绝文案归 U4 准入判据，不在恢复面直断）
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      expect(entry?.data.error).toBeUndefined();
      // 防重：orphanJudged 缓存拦截二次判定
      const count = appended.length;
      store.recoverEntryOnlyOrphans(mainFile, "sess-orphan");
      expect(appended.length).toBe(count);
    });

    it("entry-born 各形态统一 idle（原 chatMode-resumable 分流并入单规则）", () => {
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-entryonly-2", task: "chat spawn interrupted", slug: "s", startedAt: 7000 })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverEntryOnlyOrphans(mainFile, "sess-orphan");

      const entry = appended.find((c) => c.data.id === "sa-entryonly-2");
      expect(entry?.data.status).toBe("idle");
      expect(entry?.data.stopReason).toBe("interrupted-by-restart");
      expect(entry?.data.error).toBeUndefined();
    });

    it("有子文件锚 / 末条已收口 / 他 session 的 entry-born id 不进判定", () => {
      const anchoredFile = path.join(tmpDir, "orphan-anchored.jsonl");
      writeSessionJsonl(anchoredFile, {
        id: "sa-anchored", agent: "worker", task: "has file",
        startedAt: 8000, mainSessionId: "sess-orphan",
      });
      const mainFile = writeMainSession([
        v2RegisteredEntry(seedRecord({ id: "sa-anchored", task: "has file", slug: "s", startedAt: 8000 })),
        v2RegisteredEntry(seedRecord({ id: "sa-settled", task: "settled", slug: "s", startedAt: 8100, status: "idle", stopReason: "completed" })),
        v2SettledEntry(seedRecord({ id: "sa-settled", task: "settled", slug: "s", startedAt: 8100, status: "idle", stopReason: "completed", endedAt: 8200 })),
        v2RegisteredEntry(seedRecord({ id: "sa-foreign", task: "other session", slug: "s", startedAt: 8200, mainSessionId: "sess-other" })),
      ]);
      const { store, appended } = makeRecoveryStore();
      store.recoverEntryOnlyOrphans(mainFile, "sess-orphan");
      expect(appended.find((c) => c.data.id === "sa-anchored")).toBeUndefined();
      expect(appended.find((c) => c.data.id === "sa-settled")).toBeUndefined();
      expect(appended.find((c) => c.data.id === "sa-foreign")).toBeUndefined();
    });

    it("[A11] 损坏 entry（身份域缺失）→ warn 留痕跳过：不抛错、不纠偏、不重判", () => {
      // task 缺失 = v2PairToRecord 拒绝重建（null）——注册条目身份域损坏的子代理
      // 永远无法被纠偏落 idle，静默 continue 会把损坏伪装成「无孤儿可判」，
      // 排障无从下手（warn 必须含 id）。
      const mainFile = writeMainSession([
        {
          v: SUBAGENT_RECORD_ENTRY_VERSION, kind: "registered", id: "sa-corrupt-1",
          agent: "worker", slug: "s", origin: "tool",
          mainSessionId: "sess-orphan", depth: 0, startedAt: 9000,
          // task 缺失 = 身份域损坏
        },
      ]);
      const { store, appended } = makeRecoveryStore();
      expect(() => store.recoverEntryOnlyOrphans(mainFile, "sess-orphan")).not.toThrow();
      expect(appended).toHaveLength(0); // 不纠偏
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining("sa-corrupt-1"),
      );
      // 防重：orphanJudged 已标记，二次扫描不重复 warn
      loggerMock.warn.mockClear();
      store.recoverEntryOnlyOrphans(mainFile, "sess-orphan");
      expect(loggerMock.warn).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // [A11] reconstructAll 目录级读失败分通道：ENOENT = 合法缺省（静默空表）；
  // 非 ENOENT（ENOTDIR/EACCES 等）= 真 IO 故障（warn 留痕——空表不得伪装 not-found）
  // ============================================================
  describe("reconstructAll 目录读失败分通道（collectRecords 冷查链消费）", () => {
    it("sessions 目录不存在（ENOENT）→ 空表且零 warn（合法缺省静默）", () => {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      const store = new SubagentStore(() => tmpDir);
      expect(store.collectRecords(100)).toEqual([]);
      expect(loggerMock.warn).not.toHaveBeenCalled();
    });

    it("sessions 目录位被文件占据（ENOTDIR）→ 空表 + warn 留痕（IO 故障可诊断）", () => {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      fs.writeFileSync(tmpDir, "not a directory");
      const store = new SubagentStore(() => tmpDir);
      expect(store.collectRecords(100)).toEqual([]);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining("reconstructAll"),
      );
    });
  });

  // ============================================================
  // W16 [D4]：subagent-record 自描述 appendEntry 上报（状态迁移点）
  // ============================================================
  describe("[W1/D1] subagent-record v2 两条登记条目 appendEntry 上报（W16 v1 快照停写）", () => {
    /** appendEntry 捕获（RecordStorePi 最小实现）。 */
    interface AppendedCall {
      customType: string;
      data: unknown;
    }

    /** 构造带 appendEntry 捕获的 store（pi 注入通道，对齐生产 setPi 后形态）。 */
    function makeStoreWithPi(): { store: SubagentStore; appended: AppendedCall[] } {
      const appended: AppendedCall[] = [];
      const store = new SubagentStore(() => tmpDir, undefined, {
        appendEntry: (customType: string, data: unknown) => {
          appended.push({ customType, data });
        },
      });
      return { store, appended };
    }

    /** unknown → 对象的运行时 guard（taste/no-unsafe-cast：断言前先收窄）。 */
    function asEntryData(d: unknown): Record<string, unknown> {
      if (typeof d !== "object" || d === null) throw new Error("entry data is not an object");
      return d as Record<string, unknown>;
    }

    it("register：append v2 注册条目（kind=registered，身份域字段集；运行态/死字节零携带）", async () => {
      const { store, appended } = makeStoreWithPi();
      await store.register(makeRecord());

      expect(appended).toHaveLength(1);
      // 写点字面量与 subagent-entry.ts 常量等值（钉住双源一致性）
      expect(appended[0]?.customType).toBe(SUBAGENT_RECORD_CUSTOM_TYPE);
      // [E2E 实测教训] 必须先 JSON 序列化再断言：appendEntry 捕获的是内存对象，
      // undefined 值的键名仍在；真实 JSONL 会丢 undefined 值键，此处对齐生产行为。
      const data = asEntryData(JSON.parse(JSON.stringify(appended[0]?.data)));
      // [W1/D1] v2 注册条目字段集 = 身份与锚点（D1 条目契约表）；turns/status/
      // eventLog/displayItems 等运行态与死字节零携带（turns 投影停写点）。
      // 字段集断言（双侧字典序——键序契约 = 集合相等，非产出顺序）
      expect(Object.keys(data).sort()).toEqual([
        "agent", "depth", "id", "kind", "mainSessionId",
        "origin", "slug", "startedAt", "task", "v",
      ]);
      expect(data).toMatchObject({
        v: 2,
        kind: "registered",
        id: "r1",
        agent: "worker",
        task: "t",
        startedAt: 1000,
        mainSessionId: "sess-current",
        origin: "tool",
        depth: 0,
      });
    });

    it("archive：真终局（endedAt 已冻结）append v2 终态条目；one-shot 生命周期共 2 次 append", async () => {
      const { store, appended } = makeStoreWithPi();
      const r = makeRecord();
      await store.register(r);
      // 模拟正常终态路径：trySettleLegacyClosed CAS → completeLegacyClosed 冻结 → archive（D-017 时序）
      trySettleLegacyClosed(r, "gc");
      completeLegacyClosed(r, { text: "task done", turns: 1, durationMs: 500, success: true, sessionId: "r1", toolCalls: [] }, "gc");
      store.archive(r);

      // 探针基线（单测级）：one-shot 生命周期 = register + archive = 2 次 append
      expect(appended).toHaveLength(2);
      const data = asEntryData(JSON.parse(JSON.stringify(appended[1]?.data)));
      expect(data).toMatchObject({
        v: 2,
        kind: "settled",
        id: "r1",
        status: "idle",
        stopReason: "gc",
        result: "task done",
        endedAt: expect.any(Number) as number,
      });
    });

    it("reportSessionTransition：[W1/D2 停写写点] 零 entry 追加（过程面改走事件文件通道）", () => {
      const { store, appended } = makeStoreWithPi();
      const r = makeRecord({ turnIndex: 1 });
      store.reportSessionTransition(r);

      // v1 快照 entry（turns/engineHandle 过程投影）停写——可观测面移交事件文件
      // （锚字段随 created / 落定类事件落盘——bound 事件已退役）。
      expect(appended).toHaveLength(0);
    });

    it("pi 未注入（session_start 前）：三写点均安全降级不抛错", () => {
      const store = new SubagentStore(() => tmpDir);
      const r = makeRecord();
      expect(() => store.register(r)).not.toThrow();
      expect(() => store.archive(r)).not.toThrow();
      expect(() => store.reportSessionTransition(r)).not.toThrow();
    });
  });

  // ============================================================
  // [PS-14/T7③] sessions-index 写失败可观测（warn 而非仅 debug）
  // ============================================================
  // flushIndexAfterScan 触发链：collectRecords 全量扫描（首扫 dirStamp===null）→
  // scanFile 探测置 indexDirty → 扫描尾 flush（lastIndexWriteAt=0 天然过 60s 节流窗）
  // → saveIndex（mock reject）→ .catch 恢复 dirty + warn。
  describe("PS-14: sessions-index 写失败可观测", () => {
    it("saveIndex reject → warn（不再仅 debug），detail 含 dir 与 error", async () => {
      saveIndexMock.mockRejectedValueOnce(new Error("EACCES: permission denied"));
      writeSessionJsonl(path.join(tmpDir, "sa-ps14.jsonl"), {
        id: "ps14",
        agent: "worker",
        task: "t",
        startedAt: 1000,
      });

      const store = new SubagentStore(() => tmpDir);
      const records = store.collectRecords(100);
      expect(records).toHaveLength(1); // 扫描本身不受索引写失败影响

      // fire-and-forget saveIndex：等 .catch 执行
      await vi.waitFor(() => {
        expect(loggerMock.warn).toHaveBeenCalledWith(
          expect.stringContaining("sessions-index write failed"),
          expect.objectContaining({
            detail: expect.objectContaining({
              error: expect.stringContaining("EACCES: permission denied"),
            }),
          }),
        );
      }, { interval: 1 });
      // 升级语义：warn 而非 debug（debug 层不再承载该信号）
      const debugIndexMsgs = loggerMock.debug.mock.calls.filter((c) =>
        String(c[0]).includes("sessions-index write failed"),
      );
      expect(debugIndexMsgs).toHaveLength(0);
    });

    it("saveIndex 成功 → 零 warn（正常路径不制造噪音）", async () => {
      writeSessionJsonl(path.join(tmpDir, "sa-ps14-ok.jsonl"), {
        id: "ps14ok",
        agent: "worker",
        task: "t",
        startedAt: 1000,
      });

      const store = new SubagentStore(() => tmpDir);
      store.collectRecords(100);
      await vi.waitFor(() => expect(saveIndexMock).toHaveBeenCalled(), { interval: 1 });

      const warnIndexMsgs = loggerMock.warn.mock.calls.filter((c) =>
        String(c[0]).includes("sessions-index write failed"),
      );
      expect(warnIndexMsgs).toHaveLength(0);
    });
  });
});

// ============================================================
// [U4/R4-D6③] model 水合往返：entry/manifest 读侧空串归一缺席
// （写侧 undefined 经 JSON 缺省落盘 → 重建仍 undefined；旧数据 "" 残留 → 归一
// undefined，不再以 `?? ""` 复活——「压掉 defaultModelSelection」的空串复活链切断）
// ============================================================
describe("model 水合往返（subagent-store-rebuild 读侧归一）", () => {
  // [登记 §3.3] entry 读侧通道已 v2 化（v1 全量快照重建 rebuildEntryRecord 已删）：
  // 身份域在注册条目，model 归终局域——有值时落 v2 终态条目携带；空串/缺席归一仍是
  // v2PairToRecord 内的 modelOrUndefined（R4/D6③ 空串复活链切断）。
  it.each([
    { label: "无 model（注册条目 + 无终态条目，新写侧缺席形态）", model: undefined, expected: undefined },
    { label: "model=\"\"（旧写侧空串残留）", model: "", expected: undefined },
    { label: "model 有值（显式留痕）", model: "prov/model-1", expected: "prov/model-1" },
  ])("entry 投影：$label → $expected", ({ model, expected }) => {
    const registered = v2RegisteredEntry(
      makeSubagent({ id: "sa-model-roundtrip", mainSessionId: "sess-m" }),
    );
    const pair: V2EntryPair =
      model === undefined
        ? { registered }
        : {
            registered,
            settled: {
              ...v2SettledEntry(
                makeSubagent({ id: "sa-model-roundtrip", mainSessionId: "sess-m", status: "idle", stopReason: "completed" }),
              ),
              model,
            },
          };
    const rec = v2PairToRecord("sa-model-roundtrip", pair);
    expect(rec).not.toBeNull();
    expect(rec?.model).toBe(expected);
  });

  it("manifest 投影：model 缺失/空串 → undefined；有值 → 透传", () => {
    const base: SubagentManifest = {
      id: "sa-mani-m",
      mainSessionId: "sess-m",
      agent: "worker",
      status: "closed",
      createdAt: 1000,
      completedAt: 2000,
      task: "t",
      slug: "s",
    };
    expect(manifestToSubagent(base)?.model).toBeUndefined();
    expect(manifestToSubagent({ ...base, model: "" })?.model).toBeUndefined();
    expect(manifestToSubagent({ ...base, model: "prov/model-1" })?.model).toBe("prov/model-1");
  });
});

// ── [W1 / U2a] v2 写点断言段专属 helper（v2* 前缀防与上文重名）──────

function v2MakeRecord(over: Partial<SubagentState> = {}): SubagentState {
  const base = createSubagentState("bg-v2", {
    agent: "worker",
    model: "m",
    task: "t",
    slug: "v2-journal",
    startedAt: 1000,
    mainSessionId: "sess-v2",
  });
  return { ...base, ...over };
}

function v2CapturePi(captured: unknown[]): { appendEntry: (customType: string, data: unknown) => void } {
  return {
    appendEntry: (customType: string, data: unknown) => {
      captured.push({ customType, data });
    },
  };
}

function v2ScanEvents(recordsDir: string, id: string): Promise<readonly SubagentEvent[]> {
  return createSubagentEventStream(() => recordsDir).scan(id);
}

function v2ReadEventLines(recordsDir: string, id: string): SubagentEvent[] {
  const content = fs.readFileSync(subagentEventsPath(recordsDir, id), "utf8");
  const out: SubagentEvent[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    out.push(JSON.parse(trimmed) as SubagentEvent);
  }
  return out;
}

describe("子代理写侧 v2：事件写点映射逐点（W1 D3 表对照）", () => {
  let rootDir: string;
  let sessionsDir: string;
  let recordsDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "record-v2-journal-"));
    sessionsDir = path.join(rootDir, "sessions");
    recordsDir = path.join(rootDir, "records");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(recordsDir, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function makeStore(captured: unknown[] = []): SubagentStore {
    const store = new SubagentStore(() => sessionsDir, undefined, v2CapturePi(captured), () => recordsDir);
    return store;
  }

  it("register → subagent-created 事件 + v2 注册条目（同点双写：事件是事实、条目是锚）", async () => {
    const captured: unknown[] = [];
    const store = makeStore(captured);
    await store.register(
      v2MakeRecord({ id: "sa-v2-reg", origin: "workflow", parentRunId: "run-1", stepIndex: 2 }),
    );

    const events = await v2ScanEvents(recordsDir, "sa-v2-reg");
    const created = events.find((e) => e.type === "subagent-created");
    expect(created).toMatchObject({
      type: "subagent-created",
      id: "sa-v2-reg",
      agent: "worker",
      origin: "workflow",
      parentRunId: "run-1",
      stepIndex: 2,
      mainSessionId: "sess-v2",
      depth: 0,
      startedAt: 1000,
    });

    // v2 注册条目：身份与锚点，无 turns/engineHandle 等运行态（D1 契约字段集）。
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      customType: "subagent-record",
      data: {
        v: 2,
        kind: "registered",
        id: "sa-v2-reg",
        origin: "workflow",
        parentRunId: "run-1",
        stepIndex: 2,
        mainSessionId: "sess-v2",
        startedAt: 1000,
      },
    });
    // 首行头行形态（D3：无 .jsonl 后缀的自描述补偿）。
    const firstLine = fs
      .readFileSync(subagentEventsPath(recordsDir, "sa-v2-reg"), "utf8")
      .split("\n")[0]!;
    expect(JSON.parse(firstLine)).toEqual({ type: "subagent-events", id: "sa-v2-reg" });
  });

  it("register 幂等：revive / 重启后重注册不重复落 created 事件与注册条目", async () => {
    const captured: unknown[] = [];
    const storeA = makeStore(captured);
    await storeA.register(v2MakeRecord({ id: "sa-v2-idem" }));

    // 模拟重启：全新 store 实例（fold 缓存空），同 id register（markResumed → register 链）。
    const capturedB: unknown[] = [];
    const storeB = makeStore(capturedB);
    await storeB.register(v2MakeRecord({ id: "sa-v2-idem" }));

    const events = await v2ScanEvents(recordsDir, "sa-v2-idem");
    expect(events.filter((e) => e.type === "subagent-created")).toHaveLength(1);
    expect(capturedB).toHaveLength(0); // 注册条目不重复写（journal 已有创建事件）
  });

  it("[复活登记] startTurn → pending:register 补发（rounds ctx 注入位被调用；与回合结束注销成对）", async () => {
    const revived: SubagentState[] = [];
    const store = makeStore();
    store.setPendingResumeRegister((record) => revived.push(record));
    const rec = v2MakeRecord({ id: "sa-revive-round" });
    // 写权声明锚：session 文件必须在盘（acquire-first 语义见 markResumedImpl）
    const sessionFile = path.join(sessionsDir, "sa-revive-round.jsonl");
    rec.sessionFile = sessionFile;
    fs.writeFileSync(sessionFile, '{"type":"session","version":3}\n', "utf8");
    await store.register(rec);
    store.reportSessionTransition(rec);

    // 发射缝 = 回合开始写点（R2 裁决）：markResumed 是 message / close / model-switch
    // 共用冷查原语，close/model-switch 不跑回合、无配对注销，发射即永久活跃幻影
    //（goal 永久 defer）。回合开始与簿记⑧回合结束注销同点成对——差集只在「回合在飞」期间计入。
    store.startTurn("sa-revive-round");
    expect(revived).toHaveLength(1);
    expect(revived[0]!.id).toBe("sa-revive-round");

    // 回合结束 → 下回合开始：同一 id 第二世再登记（世代推进，每次回合开始各一条）
    store.settleTurn("sa-revive-round", { kind: "success", content: "r0" });
    store.startTurn("sa-revive-round");
    expect(revived).toHaveLength(2);

    // 未注入闭包时 no-op（纯内存测试形态），不抛错
    const bareStore = makeStore();
    const bareRec = v2MakeRecord({ id: "sa-revive-bare" });
    const bareSession = path.join(sessionsDir, "sa-revive-bare.jsonl");
    bareRec.sessionFile = bareSession;
    fs.writeFileSync(bareSession, '{"type":"session","version":3}\n', "utf8");
    await bareStore.register(bareRec);
    bareStore.reportSessionTransition(bareRec);
    expect(() => bareStore.startTurn("sa-revive-bare")).not.toThrow();
  });

  it("[bound 事件退役] 创建期已知锚随 created 事件落盘（sessionFile / engine / reopenGeneration），事件流无 bound", async () => {
    const store = makeStore();
    const sessionFile = path.join(sessionsDir, "sa-created-anchor.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"session","version":3}\n', "utf8");
    // 生产形态：createRegisteredRecord 在 register 前写入 sessionFile（创建期即知）。
    const rec = v2MakeRecord({ id: "sa-created-anchor", engine: "pi", sessionFile });
    await store.register(rec);

    const events = await v2ScanEvents(recordsDir, "sa-created-anchor");
    expect(events.map((e) => e.type)).toEqual(["subagent-created"]);
    expect(events[0]).toMatchObject({
      type: "subagent-created",
      sessionFile,
      engine: "pi",
      reopenGeneration: 0,
    });
  });

  it("spawn 回填（reportSessionTransition 锚定物化）→ 无 bound 事件、manifest 落盘；晚知锚随 turn-ended 落盘", async () => {
    const captured: unknown[] = [];
    const store = makeStore(captured);
    const rec = v2MakeRecord({ id: "sa-v2-anchor", engine: "pi" });
    await store.register(rec);

    // spawn 应答回填：sessionFile + engineHandle（writeBindingForRecord 之后的
    // reportSessionTransition 感知链）。
    const sessionFile = path.join(sessionsDir, "sa-v2-anchor.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"session","version":3}\n', "utf8"); // 锚定就绪（子文件在盘）
    rec.sessionFile = sessionFile;
    store.reportSessionTransition(rec);

    // [bound 事件退役] 本写点不再追加锚事件——created 是唯一已有事件（本 fixture 注册后
    // 才回填 sessionFile，故创建期锚缺席）。
    const events = await v2ScanEvents(recordsDir, "sa-v2-anchor");
    expect(events.map((e) => e.type)).toEqual(["subagent-created"]);

    // bound manifest 落盘（D2 决策 9）：running 投影落 records/<id>.json。
    const manifestPath = path.join(recordsDir, "sa-v2-anchor.json");
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(manifestPath, "utf8") as string)).toMatchObject({
      id: "sa-v2-anchor",
      status: "running",
      executionStatus: "running",
      sessionFile,
    });

    // 锚未变的重复 transition：零追加（高频 turns 归约不放大事件面）。
    store.reportSessionTransition(rec);
    const eventsAfter = await v2ScanEvents(recordsDir, "sa-v2-anchor");
    expect(eventsAfter).toHaveLength(1);

    // 晚知锚并入回合落定事件（turn-ended 载荷带 sessionFile / engine）。
    store.settleTurn("sa-v2-anchor", { kind: "success", content: "done" });
    const afterTurn = await v2ScanEvents(recordsDir, "sa-v2-anchor");
    expect(afterTurn.find((e) => e.type === "subagent-turn-ended")).toMatchObject({
      sessionFile,
      engine: "pi",
    });
  });

  it("startTurn → subagent-turn-started 事件；settleTurn → subagent-turn-ended 事件（回合统计快照）", async () => {
    const store = makeStore();
    const rec = v2MakeRecord({ id: "sa-v2-round" });
    await store.register(rec);
    const sessionFile = path.join(sessionsDir, "sa-v2-round.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"session","version":3}\n', "utf8");
    rec.sessionFile = sessionFile;
    store.reportSessionTransition(rec);

    store.startTurn("sa-v2-round");
    // 回合内 usage 累积（updateFromEvent 归约的近似——直接写字段等价）。
    rec.turnCount = 3;
    rec.totalTokens = 4200;
    store.settleTurn("sa-v2-round", { kind: "success", content: "round output" });

    const events = await v2ScanEvents(recordsDir, "sa-v2-round");
    expect(events.map((e) => e.type)).toEqual([
      "subagent-created",
      "subagent-turn-started",
      "subagent-turn-ended",
    ]);
    expect(events[1]).toMatchObject({ type: "subagent-turn-started", turn: 0, reopenGeneration: 0 });
    expect(events[2]).toMatchObject({
      type: "subagent-turn-ended",
      stopReason: "completed",
      turns: 3,
      totalTokens: 4200,
    });

    // 回合落定 = subagent-turn-ended 事件（③：`.state` 已退场，落定不再落 sidecar）。
    expect(events[2]).toMatchObject({ type: "subagent-turn-ended", stopReason: "completed" });
  });

  it("settleSession → subagent-settled 事件 + v2 终态条目；archive 真终局同款（endedAt 判定）", async () => {
    const captured: unknown[] = [];
    const store = makeStore(captured);
    const rec = v2MakeRecord({ id: "sa-v2-settled" });
    await store.register(rec);
    const sessionFile = path.join(sessionsDir, "sa-v2-settled.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"session","version":3}\n', "utf8");
    rec.sessionFile = sessionFile;
    store.reportSessionTransition(rec);
    rec.result = "final output text";

    store.settleSession(rec, "interrupted");

    let events = await v2ScanEvents(recordsDir, "sa-v2-settled");
    expect(events.map((e) => e.type)).toEqual([
      "subagent-created",
      "subagent-settled",
    ]);
    expect(events[1]).toMatchObject({
      type: "subagent-settled",
      stopReason: "interrupted",
      turns: 0,
      totalTokens: 0,
    });
    const settledEntry = captured.at(-1);
    expect(settledEntry).toMatchObject({
      customType: "subagent-record",
      data: {
        v: 2,
        kind: "settled",
        id: "sa-v2-settled",
        status: "idle",
        stopReason: "interrupted",
        sessionFile,
        result: "final output text",
      },
    });

    // 幂等：settled 后重复终局写点（archive 真终局）不再追加——fold settled 守卫。
    rec.endedAt = Date.now();
    store.archive(rec);
    events = await v2ScanEvents(recordsDir, "sa-v2-settled");
    expect(events.filter((e) => e.type === "subagent-settled")).toHaveLength(1);
  });

  it("archive 真终局（completeLegacyClosed 已冻结 endedAt）→ subagent-settled 事件；内存回收（endedAt 未设）零事件", async () => {
    const captured: unknown[] = [];
    const store = makeStore(captured);
    const rec = v2MakeRecord({ id: "sa-v2-arch" });
    await store.register(rec);
    // completeLegacyClosed 桥接形态：冻结终局字段（含 endedAt）。
    rec.status = "idle";
    rec.stopReason = "completed";
    rec.settlementOutcome = "completed";
    rec.endedAt = 12345;
    rec.result = "done text";
    rec.turnCount = 2;
    rec.totalTokens = 300;
    store.archive(rec);

    const events = await v2ScanEvents(recordsDir, "sa-v2-arch");
    expect(events.map((e) => e.type)).toEqual(["subagent-created", "subagent-settled"]);
    expect(events[1]).toMatchObject({
      type: "subagent-settled",
      stopReason: "completed",
      turnOutcome: "completed",
      endedAt: 12345,
      turns: 2,
      totalTokens: 300,
    });
    expect(captured.at(-1)).toMatchObject({
      data: { v: 2, kind: "settled", id: "sa-v2-arch", endedAt: 12345, turns: 2, totalTokens: 300, result: "done text" },
    });

    // 非终局 archive（endedAt 未设）：零事件零条目。
    const captured2: unknown[] = [];
    const store2 = makeStore(captured2);
    const rec2 = v2MakeRecord({ id: "sa-v2-evict" });
    await store2.register(rec2);
    store2.archive(rec2);
    const events2 = await v2ScanEvents(recordsDir, "sa-v2-evict");
    expect(events2.map((e) => e.type)).toEqual(["subagent-created"]);
  });

  it("markReopened → subagent-reopened 事件（epoch 递增 + round 归零）；重开后 round-started 清除 settled", async () => {
    const store = makeStore();
    const rec = v2MakeRecord({ id: "sa-v2-reopen" });
    await store.register(rec);
    const sessionFile = path.join(sessionsDir, "sa-v2-reopen.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"session","version":3}\n', "utf8");
    rec.sessionFile = sessionFile;
    store.reportSessionTransition(rec);
    store.settleSession(rec, "completed");

    const newSessionFile = path.join(sessionsDir, "sa-v2-reopen-2.jsonl");
    fs.writeFileSync(newSessionFile, '{"type":"session","version":3}\n', "utf8");
    expect(
      store.markReopened(rec, { engine: "pi", sessionFile: newSessionFile }),
    ).toBe(true);

    let events = await v2ScanEvents(recordsDir, "sa-v2-reopen");
    expect(events.map((e) => e.type)).toEqual([
      "subagent-created",
      "subagent-settled",
      "subagent-reopened",
    ]);
    expect(events[2]).toMatchObject({ type: "subagent-reopened", reopenGeneration: 1, turn: 0 });

    // 重开后的新回合：round-started 事件（fold 侧清除 settled——可续实体回边）。
    store.startTurn("sa-v2-reopen");
    events = await v2ScanEvents(recordsDir, "sa-v2-reopen");
    expect(events.at(-1)).toMatchObject({ type: "subagent-turn-started", turn: 0, reopenGeneration: 1 });
  });

  it("seq 单调递增（子代理侧对称断言）：全部事件行 seq 严格递增且自 1 起", async () => {
    const store = makeStore();
    const rec = v2MakeRecord({ id: "sa-v2-seq" });
    await store.register(rec);
    const sessionFile = path.join(sessionsDir, "sa-v2-seq.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"session","version":3}\n', "utf8");
    rec.sessionFile = sessionFile;
    store.reportSessionTransition(rec);
    store.startTurn("sa-v2-seq");
    store.settleTurn("sa-v2-seq", { kind: "failed", reason: "boom" });
    // 下一回合在飞中断：round-started → settleSession（CAS 仅 running 可收口）。
    store.startTurn("sa-v2-seq");
    store.settleSession(rec, "interrupted-by-parent");

    const events = v2ReadEventLines(recordsDir, "sa-v2-seq").filter(
      (e) => (e.type as string) !== "subagent-events",
    );
    // 事件行（排除头行后 5 条）seq = 1..5 严格递增。
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.map((e) => e.type)).toEqual([
      "subagent-created",
      "subagent-turn-started",
      "subagent-turn-ended",
      "subagent-turn-started",
      "subagent-settled",
    ]);
  });

  it("验收②：主 session 新写 entry 无 eventLog/displayItems 字节", async () => {
    const captured: unknown[] = [];
    const store = makeStore(captured);
    const rec = v2MakeRecord({ id: "sa-v2-bytes" });
    await store.register(rec);
    store.settleTurn("sa-v2-bytes", { kind: "success", content: "r" });
    rec.endedAt = Date.now();
    store.archive(rec);

    // 捕获的全部 subagent-record 条目（注册 + 终态）序列化产物不含死字节键。
    for (const { data } of captured as Array<{ customType: string; data: unknown }>) {
      if ((data as { kind?: string }).kind === undefined) continue;
      const serialized = JSON.stringify(data);
      expect(serialized).not.toContain("eventLog");
      expect(serialized).not.toContain("displayItems");
    }
    // 登记条目恰两条（注册 + 终态）——settleTurn 等过程写点零条目。
    expect(captured).toHaveLength(2);
  });
});

// ============================================================
// created 事件自承载绑定侧独有字段（.binding 退场的前置）
// ============================================================

describe("subagent-created 事件承载绑定侧独有字段（model / thinkingLevel / worktree）", () => {
  let fieldRoot: string;
  let fieldSessions: string;
  let fieldRecords: string;

  beforeEach(() => {
    fieldRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sa-created-fields-"));
    fieldSessions = path.join(fieldRoot, "sessions");
    fieldRecords = path.join(fieldRoot, "records");
    fs.mkdirSync(fieldSessions, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(fieldRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  function makeStoreForFields(): SubagentStore {
    return new SubagentStore(() => fieldSessions, undefined, v2CapturePi([]), () => fieldRecords);
  }

  it("指定模型/档位且启用 worktree → 三个字段进 created 事件", async () => {
    const store = makeStoreForFields();
    await store.register(
      v2MakeRecord({
        id: "sa-v2-fields",
        model: "prov/model-a",
        thinkingLevel: "xhigh",
        hadWorktree: true,
      }),
    );

    const created = (await v2ScanEvents(fieldRecords, "sa-v2-fields")).find(
      (e) => e.type === "subagent-created",
    );
    expect(created).toMatchObject({
      type: "subagent-created",
      model: "prov/model-a",
      thinkingLevel: "xhigh",
      worktree: true,
    });
  });

  it("未指定模型/档位、未启用 worktree → 不落键（缺省语义，不写空值）", async () => {
    const store = makeStoreForFields();
    await store.register(v2MakeRecord({ id: "sa-v2-fields-empty", model: undefined }));

    const created = (await v2ScanEvents(fieldRecords, "sa-v2-fields-empty")).find(
      (e) => e.type === "subagent-created",
    ) as Record<string, unknown> | undefined;
    expect(created).toBeDefined();
    expect(created).not.toHaveProperty("model");
    expect(created).not.toHaveProperty("thinkingLevel");
    expect(created).not.toHaveProperty("worktree");
  });
});

// ============================================================
// 折叠 → 终态落定投影（.state sidecar 退场的桥，① 读侧换源）
// ============================================================

describe("stateMarkerFromFold（折叠状态 → 终态落定）", () => {
  const idleEvent = {
    type: "subagent-turn-ended" as const,
    seq: 2,
    ts: 2000,
    turn: 1,
    stopReason: "completed" as const,
    turns: 1,
    totalTokens: 10,
  };
  const settledEvent = {
    type: "subagent-settled" as const,
    seq: 3,
    ts: 3000,
    stopReason: "completed" as const,
    endedAt: 3000,
    turns: 1,
    totalTokens: 10,
  };

  it("settled 在场 → 终局落定（reason/endedAt 取 settled）", () => {
    const fold = foldSubagentEvents([idleEvent, settledEvent]);
    expect(stateMarkerFromFold(fold)).toEqual({
      status: "idle",
      reason: "completed",
      endedAt: 3000,
    });
  });

  it("仅 round-idle 在场 → 回合落定（endedAt 取该事件时间）", () => {
    const fold = foldSubagentEvents([idleEvent]);
    expect(stateMarkerFromFold(fold)).toEqual({
      status: "idle",
      reason: "completed",
      endedAt: 2000,
    });
  });

  it("回合落定之后又有回合开始 → undefined（续回合记录不继承上一回合停因）", () => {
    const fold = foldSubagentEvents([
      idleEvent,
      { type: "subagent-turn-started", seq: 3, ts: 3000, turn: 2, reopenGeneration: 0 },
    ]);
    expect(stateMarkerFromFold(fold)).toBeUndefined();
  });

  it("无落定事件 / 无折叠 → undefined（在途中断，与 sidecar 缺席同语义）", () => {
    expect(stateMarkerFromFold(undefined)).toBeUndefined();
    expect(stateMarkerFromFold(foldSubagentEvents([]))).toBeUndefined();
  });
});

describe("[② 读侧换源] receiptStatisticsFromFold / baselineStatisticsFromFold（统计域投影）", () => {
  const created = {
    type: "subagent-created" as const,
    seq: 1,
    ts: 1000,
    id: "sa-stats",
    agent: "w",
    task: "t",
    slug: "s",
    origin: "tool" as const,
    mainSessionId: "root",
    depth: 0,
    mode: "background" as const,
    startedAt: 1000,
  };
  const turnReceipt = {
    type: "subagent-turn-ended" as const,
    seq: 2,
    ts: 2000,
    turn: 1,
    stopReason: "completed" as const,
    turns: 3,
    totalTokens: 450,
  };
  const settled = {
    type: "subagent-settled" as const,
    seq: 3,
    ts: 3000,
    stopReason: "completed" as const,
    endedAt: 3000,
    turns: 5,
    totalTokens: 900,
  };

  it("落定形（receiptStatistics）：settled 在场 → 终值 turns/tokens + endedAt=settled.endedAt", () => {
    const stats = receiptStatisticsFromFold(foldSubagentEvents([created, turnReceipt, settled]));
    // round 取 round-idle 事件自带的累计回合数（[② 读侧换源] 回合落定承载回合计数）。
    expect(stats).toEqual({ turn: 1, turns: 5, totalTokens: 900, endedAt: 3000 });
  });

  it("落定形：仅回合落定且是最后一条事件 → 回合结束快照（endedAt 取 round-idle ts）", () => {
    const stats = receiptStatisticsFromFold(foldSubagentEvents([created, turnReceipt]));
    expect(stats).toEqual({ turn: 1, turns: 3, totalTokens: 450, endedAt: 2000 });
  });

  it("落定形：回合落定之后又有回合开始（在途续回合）→ 统计不投影、round 仍携带", () => {
    const stats = receiptStatisticsFromFold(
      foldSubagentEvents([created, turnReceipt, { type: "subagent-turn-started", seq: 3, ts: 3000, turn: 2, reopenGeneration: 0 }]),
    );
    expect(stats).toEqual({ turn: 2, turns: undefined, totalTokens: undefined, endedAt: undefined });
  });

  it("落定形：无落定 / 无折叠 → 全 undefined（在途中断不误投影）", () => {
    expect(receiptStatisticsFromFold(undefined)).toEqual({
      turn: undefined,
      turns: undefined,
      totalTokens: undefined,
      endedAt: undefined,
    });
    expect(receiptStatisticsFromFold(foldSubagentEvents([created]))).toEqual({
      turn: undefined,
      turns: undefined,
      totalTokens: undefined,
      endedAt: undefined,
    });
  });

  it("基线形（baselineStatistics）：无 last-event 守卫——回合中崩溃取最近回合结束快照（revive 水合语义）", () => {
    // round-idle 之后又 round-started（回合中崩溃形态）：基线仍取上一条 round-idle。
    const inFlightCrash = foldSubagentEvents([
      created,
      turnReceipt,
      { type: "subagent-turn-started", seq: 3, ts: 3000, turn: 2, reopenGeneration: 0 },
    ]);
    expect(baselineStatisticsFromFold(inFlightCrash)).toEqual({
      turn: 2,
      turns: 3,
      totalTokens: 450,
      endedAt: 2000,
    });
    // settled 在场取终值。
    expect(baselineStatisticsFromFold(foldSubagentEvents([created, settled]))).toEqual({
      turn: undefined,
      turns: 5,
      totalTokens: 900,
      endedAt: 3000,
    });
    expect(baselineStatisticsFromFold(undefined)).toEqual({
      turn: undefined,
      turns: undefined,
      totalTokens: undefined,
      endedAt: undefined,
    });
  });
});

// ============================================================
// [④ 纯索引水位] manifest 水位（写侧嵌入 + 读侧校验）
// ============================================================

describe("[④ 纯索引水位] manifest 水位（写侧嵌入 + 读侧校验）", () => {
  let wmDir: string;
  let wmSessions: string;
  let wmRecords: string;

  beforeEach(() => {
    wmDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-manifest-watermark-"));
    wmSessions = path.join(wmDir, "sessions");
    wmRecords = path.join(wmDir, "records");
    fs.mkdirSync(wmSessions, { recursive: true });
    fs.mkdirSync(wmRecords, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(wmDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const manifestPath = (id: string): string => path.join(wmRecords, `${id}.json`);

  /** 生产形态 store（manifestStore + manifestDir 双接线——水位校验的前提）。 */
  function newWmStore(): SubagentStore {
    return new SubagentStore(() => wmSessions, new ManifestStore(() => wmRecords), undefined, () => wmRecords);
  }

  /** 播种 settled 子代理（created + settled 事件，无子 session 文件——manifest 源独占可见）。 */
  function seedSettledRecord(id: string): void {
    seedTerminalRecord(wmRecords, {
      id,
      startedAt: 1000,
      stopReason: "completed",
      turns: 2,
      totalTokens: 120,
    });
  }

  it("settleSession 落盘嵌 <id>.events 水位（写点构造性新鲜——先事件后投影写序）", async () => {
    const store = newWmStore();
    const rec = makeRecord({ id: "sa-wm" });
    await store.register(rec);
    expect(store.settleSession(rec, "gc")).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath("sa-wm"), "utf-8")) as {
      eventsStamp?: { mtimeMs: number; size: number };
    };
    expect(manifest.eventsStamp).toBeDefined();
    // 水位 = settled 事件落盘后的事件文件 stat（先事件后投影 → 构造性新鲜）。
    const events = fs.statSync(path.join(wmRecords, "sa-wm.events"));
    expect(manifest.eventsStamp?.size).toBe(events.size);
    expect(manifest.eventsStamp?.mtimeMs).toBe(events.mtimeMs);
    store.dispose();
  });

  it("水位不符（半更新窗）→ manifest 源跳过（陈旧快照不投影）；无水位存量 → 照常投影", () => {
    seedSettledRecord("sa-wm-fresh");
    seedSettledRecord("sa-wm-stale");
    seedSettledRecord("sa-wm-legacy");

    // fresh：手写带正确水位的 manifest → 投影。
    const events = fs.statSync(path.join(wmRecords, "sa-wm-fresh.events"));
    fs.writeFileSync(
      manifestPath("sa-wm-fresh"),
      JSON.stringify({
        id: "sa-wm-fresh", mainSessionId: "sess-current", agent: "worker",
        status: "running", createdAt: 1000,
        eventsStamp: { mtimeMs: events.mtimeMs, size: events.size },
      }),
      "utf-8",
    );
    // stale：手写错水位（半更新窗形态）→ 跳过。
    fs.writeFileSync(
      manifestPath("sa-wm-stale"),
      JSON.stringify({
        id: "sa-wm-stale", mainSessionId: "sess-current", agent: "worker",
        status: "running", createdAt: 1000,
        eventsStamp: { mtimeMs: 1, size: 1 },
      }),
      "utf-8",
    );
    // legacy：无水位（存量形态）→ 照常投影（宽容存量，行为零变化）。
    fs.writeFileSync(
      manifestPath("sa-wm-legacy"),
      JSON.stringify({
        id: "sa-wm-legacy", mainSessionId: "sess-current", agent: "worker",
        status: "running", createdAt: 1000,
      }),
      "utf-8",
    );

    const store = newWmStore();
    const ids = store.collectRecords(10, "all").map((r) => r.id).sort();
    expect(ids).toEqual(["sa-wm-fresh", "sa-wm-legacy"]);
  });
});

// ============================================================
// [S3b origin 补齐] identity entry 写点缺 origin 期的冷查重建保真
//
// 背景：subagent-workflow appendSubagentIdentityEntry（子进程 session_start hook）
// 写成员 session.jsonl 的 identity entry 载荷缺 origin/parentRunId（env 键表
// SUBAGENT_IDENTITY_ENV 无此二键），而探测身份基底 = identity entry 命中即权威
// （probeAndCache 两级判据），fold（subagent-created 事件，宿主 register 恒写 origin）
// 不参与——workflow 成员收尾出内存后冷查重建 origin=undefined，D7 域边界检查
// （messageHandler record.origin === "workflow"）不命中，成员被误续聊
//（S3b 真机实证：subagent_message 返回受理成功回执并成功 round 2）。
// ============================================================
describe("[S3b origin 补齐] identity entry 缺 origin 时从 fold 补齐", () => {
  let rootDir: string;
  let tmpDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-store-origin-"));
    tmpDir = path.join(rootDir, "sessions");
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 手写子代理事件文件（宿主 register 产物形态：subagent-created 事件恒带 origin 二值）。 */
  function writeSubagentEvents(recordsDir: string, id: string, origin: "workflow" | "tool", parentRunId?: string): void {
    fs.mkdirSync(recordsDir, { recursive: true });
    const frames = [
      JSON.stringify({
        type: "subagent-created", seq: 1, ts: 5000, id, agent: "w", task: "t", slug: "s",
        origin, ...(parentRunId !== undefined ? { parentRunId } : {}),
        mainSessionId: "sess-A", depth: 0, startedAt: 5000,
      }),
    ];
    fs.writeFileSync(
      path.join(recordsDir, `${id}.events`),
      `${JSON.stringify({ type: "subagent-events", id })}\n${frames.join("\n")}\n`,
      "utf-8",
    );
  }

  it("identity entry 无 origin（现行子进程 hook 产物）+ fold subagent-created origin=workflow → 补齐 origin + parentRunId", () => {
    // getSessionsDir = rootDir 本身（既有测试同款：session 文件直接落 tmpDir 根）
    const sessionFile = path.join(tmpDir, "wf-member.jsonl");
    writeSessionJsonl(sessionFile, {
      id: "sa-wf-1", agent: "w", task: "t",
      startedAt: 5000, mainSessionId: "sess-A",
    });
    const recordsDir = path.join(rootDir, "records");
    writeSubagentEvents(recordsDir, "sa-wf-1", "workflow", "wf-run-1");
    const store = new SubagentStore(() => tmpDir, undefined, undefined, () => recordsDir);
    // collectRecords 先行（候选定位兜底腿 = 同一装配单点；同时热 idToFile 索引——
    // findLightById 在索引未热时按契约返回 undefined，真机 S3b 时点索引已由 session
    // 期扫描热起，冷查第一优先走它）
    // includeWorkflow:true——collectRecords 缺省排除 workflow 来源（D1 派生视图过滤），
    // 补齐生效的构造性证据：不传该参时本子代理恰好被过滤为不可见。
    const listed = store
      .collectRecords(100, "all", "sess-A", true)
      .find((r) => r.id === "sa-wf-1");
    expect(listed?.origin, "workflow 成员冷查重建必须保真 origin（D7 域边界检查的输入）").toBe("workflow");
    expect(listed?.parentRunId).toBe("wf-run-1");
    const found = store.findLightById("sa-wf-1");
    expect(found?.origin).toBe("workflow");
    expect(found?.parentRunId).toBe("wf-run-1");
  });

  it("tool 来源（fold origin=tool）→ 补齐谓词收窄，origin 保持 undefined（零行为变化）", () => {
    const sessionFile = path.join(tmpDir, "tool-member.jsonl");
    writeSessionJsonl(sessionFile, {
      id: "sa-tool-1", agent: "w", task: "t",
      startedAt: 5000, mainSessionId: "sess-A",
    });
    const recordsDir = path.join(rootDir, "records");
    writeSubagentEvents(recordsDir, "sa-tool-1", "tool");
    const store = new SubagentStore(() => tmpDir, undefined, undefined, () => recordsDir);
    const found = store.findLightById("sa-tool-1");
    expect(found?.origin, "tool 来源 undefined 与 'tool' 读侧同义，维持 undefined 即现状语义").toBeUndefined();
  });

  it("identity entry 与 fold 均无 origin（纯 identity entry 形态）→ undefined 维持（补齐无源不硬造）", () => {
    const sessionFile = path.join(tmpDir, "plain-member.jsonl");
    writeSessionJsonl(sessionFile, {
      id: "sa-plain-1", agent: "w", task: "t",
      startedAt: 5000, mainSessionId: "sess-A",
    });
    const store = new SubagentStore(() => rootDir, undefined, undefined, () => path.join(rootDir, "records"));
    const found = store.findLightById("sa-plain-1");
    expect(found?.origin).toBeUndefined();
  });
});

// ============================================================
// [B2 identity 反查回填] fork sessionFile 空窗闭合（读侧惰性反查）
// ============================================================
//
// fork 派发不预写 record.sessionFile（pi fork 分支先 return、--session 被忽略——
// 预写路径 pi 永不写）；闭合机制 = 读取链（getMutable）惰性反查：子 pi 启动期立即
// 落盘（forkFrom 同步写盘）+ session_start hook 把子代理 id 写进 identity custom
// entry（PI_SUBAGENT_SELF_SUBAGENT_ID 注入链，fork 派发同链），反查即命中。write-back
// 与创建点预写链同构（binding 快照 + manifest 锚定；事件面晚知锚随 turn-ended /
// settled 落盘——bound 事件已退役）；runtime 抽屉的磁盘派生视图即见 sessionFile。
describe("[B2 identity 反查回填] fork sessionFile 空窗闭合", () => {
  let tmpDir: string;
  let rootDir: string;
  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "b2-fork-"));
    tmpDir = path.join(rootDir, "sessions");
    fs.mkdirSync(tmpDir);
  });
  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** 反查目录 = getSubagentSessionDir(mainSessionId)（与创建点路径公式同源；测试
   *  环境 dataDir 经 global-setup 固定 tmp，目录按 mainSessionId 唯一隔离）。 */
  function forkFixture(mainSessionId: string, recordId: string): string {
    const sessionsDir = getSubagentSessionDir(mainSessionId);
    const file = path.join(sessionsDir, `2026-01-01T00-00-00-000Z_${recordId}.jsonl`);
    fs.mkdirSync(sessionsDir, { recursive: true });
    writeSessionJsonl(file, { id: recordId, agent: "worker", task: "t", startedAt: 1000, mainSessionId });
    return file;
  }

  function forkRecord(mainSessionId: string, id: string, engine?: string): SubagentState {
    return createSubagentState(id, {
      agent: "worker",
      task: "t",
      slug: "b2-fork",
      startedAt: 1000,
      mainSessionId,
      ...(engine !== undefined ? { engine } : {}),
    });
  }

  it("fork 子代理（无预写锚）读取触发反查回填 + write-back（binding sidecar + manifest）；晚知锚随 turn-ended 落盘", async () => {
    const mainSessionId = `sess-b2-${randomUUID()}`;
    const record = forkRecord(mainSessionId, "sa-b2-fork-hit");
    const expectedFile = forkFixture(mainSessionId, record.id);
    const recordsDir = getSubagentRecordsDir(mainSessionId);
    // 事件面接线（getManifestDir = recordsDir）：write-back 的 manifest 锚定落盘依赖
    const store = new SubagentStore(() => tmpDir, undefined, undefined, () => recordsDir);
    await store.register(record);

    expect(record.sessionFile, "fork 派发形态：创建点不预写").toBeUndefined();

    const got = store.getMutable(record.id);
    expect(got?.sessionFile).toBe(expectedFile); // 反查命中 = identity 所在文件（pi 实际落盘路径，与引擎 outcome.sessionFile 同路径语义）

    // write-back 面 ①：binding sidecar（身份快照，跨重启 id→file 映射）
    expect(fs.existsSync(`${expectedFile}${BINDING_SIDECAR_EXT}`)).toBe(true);
    // write-back 面 ②：manifest 锚定落盘（锚定就绪即写 running 投影）
    expect(fs.existsSync(path.join(recordsDir, `${record.id}.json`))).toBe(true);
    // [bound 事件退役] 事件面锚字段随落定类事件落盘（本写点不追加锚事件）：
    // 回合落定后 turn-ended 携带 sessionFile（fork 运行中发现的晚知锚）。
    store.startTurn(record.id);
    store.settleTurn(record.id, { kind: "success", content: "done" });
    const events = await createSubagentEventStream(() => recordsDir).scan(record.id);
    expect(events.some((e) => e.type === "subagent-bound")).toBe(false);
    expect(events.filter((e) => e.type === "subagent-turn-ended").at(-1)).toMatchObject({
      sessionFile: expectedFile,
    });
  });

  it("write-back 生效：二次读取零扫盘（readdirSync 计数不增——sessionFile 有值短路）", async () => {
    const mainSessionId = `sess-b2-${randomUUID()}`;
    const record = forkRecord(mainSessionId, "sa-b2-fork-twice");
    forkFixture(mainSessionId, record.id);
    const store = new SubagentStore(() => tmpDir);
    await store.register(record);

    store.getMutable(record.id); // 首读：反查 + write-back
    expect(record.sessionFile).toBeDefined();

    const readdir = vi.spyOn(fs, "readdirSync");
    try {
      store.getMutable(record.id); // 二次读：短路
      store.getMutable(record.id);
      expect(readdir).not.toHaveBeenCalled();
    } finally {
      readdir.mockRestore();
    }
  });

  it("反查未命中保持 undefined（诚实未知）；后续读取按需再探命中（无负缓存锁死）", async () => {
    const mainSessionId = `sess-b2-${randomUUID()}`;
    const record = forkRecord(mainSessionId, "sa-b2-fork-miss");
    const store = new SubagentStore(() => tmpDir);
    await store.register(record);

    // 子 pi 尚未落盘（启动极窄窗）：undefined
    expect(store.getMutable(record.id)?.sessionFile).toBeUndefined();

    // 文件落盘后（identity hook 完成）：下一次读取命中——读取驱动的按需探测，
    // 无后台重试/轮询机制，也未因前次未命中被锁死。
    forkFixture(mainSessionId, record.id);
    expect(store.getMutable(record.id)?.sessionFile).toBeDefined();
  });

  it("非 pi 引擎（engine:'zcode'，锚归 engineHandle）不反查：文件在盘也不回填", async () => {
    const mainSessionId = `sess-b2-${randomUUID()}`;
    const record = forkRecord(mainSessionId, "sa-b2-zcode", "zcode");
    forkFixture(mainSessionId, record.id); // 同名文件在盘——非 pi 不消费该目录
    const store = new SubagentStore(() => tmpDir);
    await store.register(record);

    expect(store.getMutable(record.id)?.sessionFile).toBeUndefined();
  });
});
