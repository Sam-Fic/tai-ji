import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SubagentStore } from "../subagent-store.ts";
import {
  buildFileCacheEntry,
  isFreshCache,
  sameStamp,
  statStamp,
  type Stamp,
} from "../subagent-store-rebuild.ts";
import { loadIndex, saveIndex, type SessionsIndexEntry, type SessionsIndexNegativeEntry } from "../sessions-index.ts";
import { detectIdentity } from "../subagent-store-rebuild.ts";
import type { IdentityHeaderRecon } from "../session-reconstructor.ts";

vi.mock("../sessions-index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions-index.ts")>();
  return { ...actual, saveIndex: vi.fn(async () => {}) };
});

vi.mock("../subagent-store-rebuild.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../subagent-store-rebuild.ts")>();
  return { ...actual, detectIdentity: vi.fn() };
});

const DIR = "/virtual-freshness/sessions";
const FILE_A = path.join(DIR, "a.jsonl");
const FILE_B = path.join(DIR, "b.jsonl");

function identityBase(task: string, file: string = FILE_A): IdentityHeaderRecon {
  return {
    id: file === FILE_B ? "sub-2" : "sub-1",
    agent: "worker",
    task,
    slug: "s",
    startedAt: 1000,
    mainSessionId: "main-1",
    parentRunId: "run-1",
    depth: 1,
    sessionFile: file,
    model: "prov/m1",
  } as IdentityHeaderRecon;
}

function makeBigintStat(mtimeNs: bigint, size = 100): fs.BigIntStats {
  return {
    mtimeNs,
    mtimeMs: Number(mtimeNs / 1_000_000n),
    size,
  } as unknown as fs.BigIntStats;
}

describe("SubagentStore dirStamp 快路径 per-file 新鲜度与 mtimeNs", () => {
  let dirMtimeNs: bigint;
  let fileStamps: Map<string, { mtimeNs: bigint; size: number }>;
  let readdirCalls: number;

  beforeEach(() => {
    dirMtimeNs = 10_000n;
    readdirCalls = 0;
    fileStamps = new Map([[FILE_A, { mtimeNs: 100_000n, size: 100 }]]);
    vi.mocked(detectIdentity).mockImplementation((file) => identityBase(file === FILE_B ? "task-b" : "initial-task", file));

    vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike) => {
      const s = String(p);
      if (s === DIR) return makeBigintStat(dirMtimeNs);
      const entry = fileStamps.get(s);
      if (entry === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return makeBigintStat(entry.mtimeNs, entry.size);
    }) as typeof fs.statSync);

    vi.spyOn(fs, "readdirSync").mockImplementation(((p: fs.PathLike) => {
      readdirCalls += 1;
      return [...fileStamps.keys()]
        .filter((f) => path.dirname(f) === String(p))
        .map((f) => path.basename(f));
    }) as typeof fs.readdirSync);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("目录 mtimeNs 不变（只重写已存在文件内容）时快路径仍逐个 scanFile 检查 per-file mtimeNs 并读到新内容", () => {
    const store = new SubagentStore(() => DIR);
    const first = store.collectRecordsByParentRunId("run-1", 10);
    expect(first.map((r) => r.task)).toEqual(["initial-task"]);
    expect(readdirCalls).toBe(1);

    // 同毫秒（mtimeMs 不变）但 mtimeNs 变化的内容更新，目录项未增删 → 目录 mtimeNs 不变。
    fileStamps.set(FILE_A, { mtimeNs: 100_500_000n, size: 100 });
    vi.mocked(detectIdentity).mockImplementation(() => identityBase("updated-task", FILE_A));

    const second = store.collectRecordsByParentRunId("run-1", 10);
    expect(second.map((r) => r.task)).toEqual(["updated-task"]);
    expect(readdirCalls).toBe(1); // 快路径仍省 readdirSync，只逐个 scanFile 验证新鲜度

    // 内容未变再读：命中内存 fileCache，不重跑 detectIdentity
    const callsAfterUpdate = vi.mocked(detectIdentity).mock.calls.length;
    store.collectRecordsByParentRunId("run-1", 10);
    expect(vi.mocked(detectIdentity).mock.calls.length).toBe(callsAfterUpdate);
    store.dispose();
  });

  it("目录 mtimeNs 变化（增删文件）走慢路径：readdirSync 纳入新文件并清理已删除文件的 fileCache 项", () => {
    const store = new SubagentStore(() => DIR);
    store.collectRecordsByParentRunId("run-1", 10);

    // 新增 b.jsonl → 目录 mtime 变化 → 慢路径扫到两份文件
    fileStamps.set(FILE_B, { mtimeNs: 200_000n, size: 100 });
    dirMtimeNs = 10_001n;
    const afterAdd = store.collectRecordsByParentRunId("run-1", 10);
    expect(afterAdd).toHaveLength(2);
    expect(readdirCalls).toBe(2);

    // 删除 a.jsonl → 目录 mtime 变化 → fileCache 清理 a，只返回 b
    fileStamps.delete(FILE_A);
    dirMtimeNs = 10_002n;
    const afterDelete = store.collectRecordsByParentRunId("run-1", 10);
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0]?.sessionFile).toBe(FILE_B);
    store.dispose();
  });
});

describe("Stamp mtimeNs 比较与索引序列化兼容", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sameStamp / isFreshCache 在同 mtimeMs 同 size 但 mtimeNs 不同时判 stale；statStamp 用 bigint statSync", () => {
    const spy = vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: { bigint?: boolean }) => {
      expect(opts?.bigint).toBe(true);
      return makeBigintStat(123_456_789_000_001n, 42);
    }) as typeof fs.statSync);

    const s = statStamp("/virtual-file.jsonl");
    expect(spy).toHaveBeenCalledWith("/virtual-file.jsonl", { bigint: true });
    const expectedMs = process.versions.bun !== undefined ? 123_456_789 : 123_456_789 + 1 / 1_000_000;
    expect(s).toEqual({ mtimeNs: 123_456_789_000_001n, mtimeMs: expectedMs, size: 42 });

    const sameNs = { ...s! };
    const nextNs: Stamp = { ...s!, mtimeNs: s!.mtimeNs + 1n };
    expect(sameStamp(s!, sameNs)).toBe(true);
    expect(sameStamp(s!, nextNs)).toBe(false);

    const cached = buildFileCacheEntry(
      identityBase("t"),
      FILE_A,
      { jsonl: s!, binding: null },
      undefined,
      null,
    );
    expect(isFreshCache(cached, { jsonl: sameNs, binding: null }, null)).toBe(true);
    expect(isFreshCache(cached, { jsonl: nextNs, binding: null }, null)).toBe(false);
  });

  it("索引持久化只写可 JSON 序列化的 number/string（mtimeNs 字符串），新索引 round-trip 恢复，旧索引缺 mtimeNs 时不抛错且索引快命中按 stale 重扫", async () => {
    // 纯内存模拟 saveIndex 的文件内容，再喂给 loadIndex 验证 round-trip（零真实 IO）。
    const entries = new Map<string, SessionsIndexEntry>([[
      "a.jsonl",
      {
        mtimeMs: 123,
        size: 100,
        id: "sub-1",
        agent: "worker",
        task: "task-from-index",
        slug: "s",
        startedAt: 1000,
        mainSessionId: "main-1",
        parentSubagentId: undefined,
        depth: 1,
        model: "prov/m1",
        thinkingLevel: undefined,
      },
    ]]);

    const store = new SubagentStore(() => DIR);
    const internal = store as unknown as {
      fileCache: Map<string, unknown>;
      indexEntries: Map<string, SessionsIndexEntry | SessionsIndexNegativeEntry> | null;
      indexMtimeNs: Record<string, { jsonl: string; events?: string }> | undefined;
      projectIndexMtimeNs: () => Record<string, { jsonl: string; events?: string }>;
      buildEntryFromIndex: (file: string, stamps: unknown) => unknown;
    };
    const stamp: Stamp = { mtimeNs: 123_456_789_000_100n, mtimeMs: 123, size: 100 };
    internal.fileCache.set(FILE_A, buildFileCacheEntry(identityBase("task-from-index"), FILE_A, { jsonl: stamp, binding: null }, undefined, null));

    const mtimeNs = internal.projectIndexMtimeNs();
    const fileText = JSON.stringify({
      version: 6,
      pid: 1,
      entries: Object.fromEntries(entries),
      mtimeNs,
    });
    expect(() => JSON.stringify(stamp)).toThrow(/BigInt/); // 内存 Stamp 含 bigint，证明绝不能直接落盘 Stamp
    expect(() => JSON.stringify(JSON.parse(fileText))).not.toThrow();

    vi.spyOn(fs, "readFileSync").mockReturnValue(fileText);
    const loaded = loadIndex(DIR);
    expect(loaded.entries.get("a.jsonl")).toMatchObject({ task: "task-from-index" });
    expect(loaded.mtimeNs).toEqual({ "a.jsonl": { jsonl: "123456789000100" } });

    // 挂到新 store 上：mtimeNs 命中可走索引；同 mtimeMs 但 mtimeNs 不匹配则拒绝索引命中
    internal.indexMtimeNs = loaded.mtimeNs;
    internal.indexEntries = loaded.entries;
    expect(internal.buildEntryFromIndex(FILE_A, { jsonl: stamp, binding: null })).not.toBeUndefined();
    const staleNsStamp: Stamp = { ...stamp, mtimeNs: stamp.mtimeNs + 1n };
    expect(internal.buildEntryFromIndex(FILE_A, { jsonl: staleNsStamp, binding: null })).toBeUndefined();

    // 旧版本 sessions-index.json（无顶层 mtimeNs 字段）读回不抛错、不注入 mtimeNs，索引命中回退重扫
    const legacyText = JSON.stringify({ version: 6, pid: 1, entries: Object.fromEntries(entries) });
    vi.spyOn(fs, "readFileSync").mockReturnValue(legacyText);
    const legacy = loadIndex(DIR);
    expect(legacy.mtimeNs).toBeUndefined();
    internal.indexMtimeNs = legacy.mtimeNs;
    internal.indexEntries = legacy.entries;
    expect(internal.buildEntryFromIndex(FILE_A, { jsonl: stamp, binding: null })).toBeUndefined();
  });
});
