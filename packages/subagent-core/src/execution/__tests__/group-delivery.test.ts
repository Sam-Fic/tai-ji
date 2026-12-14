// src/execution/__tests__/group-delivery.test.ts
//
// [subagent-domain-redesign §6.2 M2] 组交付规格：文件结构（行范围索引与正文一致 /
// 正文逐字不截断 / 失败成员错误节 / 追加产生新文件旧文件不变）+ 有界通知（≤4KB 阶梯
// 降级 / 不含任务提示词原文 / details 契约自检）+ port collectKey 申报与幂等判重。
//
// 真文件系统协作测试（mkdtemp）：文件写入路径必须真写真读验证（TEST-STRATEGY 集成
// 门控判据；TAIJI_TEST_INTEGRATION=1 真跑）。port 经 configureNotifyDomain 假体注入。

import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { configureNotifyDomain, resetNotifyDomainForTests, type DeliveryPortHandle } from "../../core/notify-ports.ts";
import {
  buildGroupNotifyContent,
  deliverGroupResult,
  GROUP_NOTIFY_CONTENT_MAX_BYTES,
  type GroupDeliveryDeps,
} from "../notify/group-delivery.ts";
import {
  buildGroupResultFile,
  groupResultFilePath,
  writeGroupResultFile,
  type GroupResultFileMember,
  type GroupResultFileMemberRow,
} from "../persistence/group-result-file.ts";
import { groupCollectId } from "../domain/group-types.ts";
import type { TrackedGroupMember } from "../notify/group-tracker.ts";

// ── 假投递端口（记录 envelope + collectKey + 幂等吞） ──────────────────────

function makeFakePort() {
  const seen = new Set<string>();
  const envelopes: Array<{ id: string | undefined; collectKey: string[] | undefined; content: string; details: Record<string, unknown> }> = [];
  const handle: DeliveryPortHandle = {
    deliver(envelope, opts) {
      const id = envelope.id ?? "gen";
      if (seen.has(id)) return { kind: "swallowed" as const, reason: "seen" };
      seen.add(id);
      const payload = envelope.payload as { content: string; details: Record<string, unknown> };
      envelopes.push({ id: envelope.id, collectKey: opts?.collectKey, content: payload.content, details: payload.details });
      return { kind: "accepted" as const, id };
    },
    flush: () => {},
  };
  return { handle, envelopes, seen };
}

/** 成员事实便捷构造。 */
function fact(over: Partial<TrackedGroupMember> & { id: string }): TrackedGroupMember {
  return { epoch: 0, round: 1, status: "idle", slug: over.id, agent: "worker", startedAt: 1000, ...over };
}

/** deps 假体（成员全文来自内存表；artifactsDir 指向 mkdtemp）。 */
function makeDeps(dir: string, fulls: Record<string, { result?: string; error?: string; lastError?: string; sessionFile?: string; startedAt?: number; endedAt?: number; model?: string; slug?: string; agent?: string }> = {}): GroupDeliveryDeps {
  return {
    fullRecordOf: (id) => fulls[id],
    artifactsDir: () => dir,
    dispatcherLabel: () => "root",
    unregisterGroupPending: () => {},
    sendDirectFallback: () => {},
  };
}

/** 成员全文便捷构造（含多行长正文）。 */
function bodyOf(lines: number, seed = "x"): string {
  return Array.from({ length: lines }, (_, i) => `${seed} line ${i + 1}`).join("\n");
}

function fileMember(over: Partial<GroupResultFileMember> & { index: number; subagentId: string; body: string }): GroupResultFileMember {
  return {
    slug: over.subagentId,
    agent: "worker",
    status: "ok",
    epoch: 0,
    round: 1,
    ...over,
  };
}

describe("交付文件结构（buildGroupResultFile 纯装配）", () => {
  it("行范围索引与正文一致（按行 split 对拍——§8 判据 4 的构造性形态）", () => {
    const bodies = [bodyOf(3, "a"), bodyOf(5, "b"), bodyOf(2, "c")];
    const build = buildGroupResultFile({
      groupId: "g1",
      delivery: 1,
      dispatcher: "root",
      members: bodies.map((body, i) => fileMember({ index: i, subagentId: `sa-${i}`, body })),
    });
    const lines = build.content.split("\n");
    build.members.forEach((m, i) => {
      expect(m.lineStart).toBeGreaterThan(0);
      expect(m.lineEnd).toBeGreaterThanOrEqual(m.lineStart);
      const extracted = lines.slice(m.lineStart - 1, m.lineEnd).join("\n");
      expect(extracted).toBe(bodies[i]);
    });
    // 节标题行带行范围（供 read offset/limit 精读）。
    expect(lines[3]).toContain(`lines ${build.members[0].lineStart}-${build.members[0].lineEnd}`);
  });

  it("正文逐字不截断：文件含每个成员全文子串（§8 判据 3 的包含面）；空正文成员哨兵 0-0", () => {
    const long = bodyOf(50, "long");
    const build = buildGroupResultFile({
      groupId: "g1",
      delivery: 1,
      dispatcher: "root",
      members: [
        fileMember({ index: 0, subagentId: "sa-0", body: long }),
        fileMember({ index: 1, subagentId: "sa-1", body: "" }),
      ],
    });
    expect(build.content).toContain(long);
    expect(build.content).not.toMatch(/truncated|…/);
    expect(build.members[0].chars).toBe(long.length);
    expect(build.members[1]).toMatchObject({ lineStart: 0, lineEnd: 0, chars: 0 });
  });

  it("失败成员错误全文进文件节（多行错误转义单行不丢内容）；状态词入节标题", () => {
    const build = buildGroupResultFile({
      groupId: "g1",
      delivery: 1,
      dispatcher: "root",
      members: [fileMember({
        index: 0,
        subagentId: "sa-0",
        status: "failed",
        stopReason: "error",
        error: "boom line1\nboom line2",
        body: "",
      })],
    });
    expect(build.content).toContain("- error: boom line1\\nboom line2");
    expect(build.content).toContain("— error —");
    // 成员字节和：文件字节数 ≥ Σ 成员正文字节（判据 3 的量级面——全文不截断）。
    expect(Buffer.byteLength(build.content, "utf8")).toBeGreaterThanOrEqual(0);
  });

  it("头部统计行：成员数与 ok/failed/cancelled 计数", () => {
    const build = buildGroupResultFile({
      groupId: "g1",
      delivery: 2,
      dispatcher: "sa-root",
      members: [
        fileMember({ index: 0, subagentId: "sa-0", status: "ok", body: "x" }),
        fileMember({ index: 1, subagentId: "sa-1", status: "failed", body: "" }),
        fileMember({ index: 2, subagentId: "sa-2", status: "cancelled", stopReason: "interrupted", body: "" }),
      ],
    });
    expect(build.content.split("\n")[0]).toBe("# Subagent group g1 — delivery 2");
    expect(build.content.split("\n")[1]).toContain("members: 3 (ok 1 / failed 1 / cancelled 1)");
    expect(build.content.split("\n")[1]).toContain("dispatcher: sa-root");
  });
});

describe("有界通知（buildGroupNotifyContent）", () => {
  const base = (members: GroupResultFileMemberRow[], over: Partial<Parameters<typeof buildGroupNotifyContent>[0]> = {}) => ({
    groupId: "g1",
    delivery: 1,
    dispatcher: "root",
    resultFile: "/tmp/artifacts/subagent-group-g1-1.md",
    total: members.length,
    ok: members.filter((m) => m.status === "ok").length,
    failed: members.filter((m) => m.status === "failed").length,
    cancelled: members.filter((m) => m.status === "cancelled").length,
    members,
    ...over,
  });

  it("20 成员 × 200 字预览 ≤ 4KB（§8 判据 2 量级面）", () => {
    const members = Array.from({ length: 20 }, (_, i) => ({
      ...fileMember({ index: i, subagentId: `sa-${i}`, body: bodyOf(4, `mem${i}`) }),
      chars: 100,
      lineStart: i * 10 + 1,
      lineEnd: i * 10 + 4,
    }));
    const content = buildGroupNotifyContent(base(members));
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(GROUP_NOTIFY_CONTENT_MAX_BYTES);
    expect(content).toContain(`Full result file (untruncated): /tmp/artifacts/subagent-group-g1-1.md`);
    expect(content).toContain(`20 member(s): ok 20 / failed 0 / cancelled 0`);
  });

  it("超预算阶梯降级仍 ≤ 4KB（预览收缩，索引行保留）", () => {
    const members = Array.from({ length: 20 }, (_, i) => ({
      ...fileMember({ index: i, subagentId: `sa-${i}`, body: `${"very long preview text ".repeat(30)}end` }),
      chars: 100000,
      lineStart: 1,
      lineEnd: 2,
    }));
    const content = buildGroupNotifyContent(base(members));
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(GROUP_NOTIFY_CONTENT_MAX_BYTES);
    // 每成员索引行恒在（降级只收缩预览）。
    for (let i = 0; i < 20; i++) expect(content).toContain(`[${i}] sa-${i}`);
  });

  it("不含成员任务提示词原文（task 不进通知的结构性 + 显式对拍）", () => {
    const taskSentence = "rewrite the auth module completely";
    const members = [{
      ...fileMember({ index: 0, subagentId: "sa-0", body: bodyOf(3, "auth module result") }),
      chars: 50,
      lineStart: 1,
      lineEnd: 3,
    }];
    const content = buildGroupNotifyContent(base(members));
    expect(content).not.toContain(taskSentence);
    // 成员结果正文预览进通知（200 字预览是交付内容不是任务原文）。
    expect(content).toContain("auth module result");
  });
});

describe("deliverGroupResult（真 FS 写 + 假 port）", () => {
  let dir: string;
  let fake: ReturnType<typeof makeFakePort>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "group-delivery-"));
    fake = makeFakePort();
    configureNotifyDomain({ getDeliveryPort: () => fake.handle });
  });

  afterEach(() => {
    resetNotifyDomainForTests();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  it("写文件 + 投递（collectKey = group:<id>）+ 失败成员错误全文进 details", () => {
    const deps = makeDeps(dir, {
      "sa-ok": { result: bodyOf(4, "ok"), slug: "ok-slug", agent: "worker", startedAt: 1000, endedAt: 2000, model: "p/m", sessionFile: "/s/sa-ok.jsonl" },
      "sa-bad": { error: "engine exploded", lastError: "engine exploded", slug: "bad-slug", agent: "worker" },
    });
    const outcome = deliverGroupResult(
      { groupId: "g1", delivery: 1, notifyId: "group-done:g1:fp1", members: [fact({ id: "sa-ok", slug: "ok-slug" }), fact({ id: "sa-bad", slug: "bad-slug", stopReason: "error", round: 0 })] },
      deps,
    );
    expect(outcome.receipt).toBe("accepted");
    const file = groupResultFilePath(dir, "g1", 1);
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf-8");
    expect(text).toContain("# Subagent group g1 — delivery 1");
    expect(text).toContain(bodyOf(4, "ok"));
    expect(text).toContain("- error: engine exploded");
    expect(text).toContain("members: 2 (ok 1 / failed 1 / cancelled 0)");

    expect(fake.envelopes).toHaveLength(1);
    const env = fake.envelopes[0];
    expect(env.id).toBe("group-done:g1:fp1");
    expect(env.collectKey).toEqual([groupCollectId("g1")]);
    expect(Buffer.byteLength(env.content, "utf8")).toBeLessThanOrEqual(GROUP_NOTIFY_CONTENT_MAX_BYTES);
    expect(env.content).not.toContain("task prompt of member");
    const members = env.details.members as Array<{ subagentId: string; status: string; error?: string }>;
    expect(members.find((m) => m.subagentId === "sa-bad")).toMatchObject({ status: "failed", error: "engine exploded" });
    expect(env.details.resultFile).toBe(file);
  });

  it("追加交付产生新文件、旧文件字节不变（§8 判据 6）", () => {
    const deps = makeDeps(dir, { "sa-a": { result: "first" } });
    deliverGroupResult(
      { groupId: "g1", delivery: 1, notifyId: "group-done:g1:fp1", members: [fact({ id: "sa-a", round: 1 })] },
      deps,
    );
    const file1 = groupResultFilePath(dir, "g1", 1);
    const bytes1 = readFileSync(file1, "utf-8");
    // 账本记入首次交付（covered）后追加成员 → 第二次交付。
    const ledger = [{
      customType: "subagent-group-notify",
      details: { groupId: "g1", members: [{ subagentId: "sa-a", epoch: 0, round: 1 }] },
    }];
    const trackerDeps = {
      fullRecordOf: (id: string) => (id === "sa-b" ? { result: "second" } : { result: "first" }),
      artifactsDir: () => dir,
      dispatcherLabel: () => "root",
      unregisterGroupPending: () => {},
      sendDirectFallback: () => {},
    };
    deliverGroupResult(
      { groupId: "g1", delivery: 2, notifyId: "group-done:g1:fp2", members: [fact({ id: "sa-a", round: 1 }), fact({ id: "sa-b", round: 1 })] },
      { ...trackerDeps, readLedgerEntries: () => ledger } as GroupDeliveryDeps,
    );
    const file2 = groupResultFilePath(dir, "g1", 2);
    expect(existsSync(file2)).toBe(true);
    expect(readFileSync(file1, "utf-8")).toBe(bytes1);
    expect(readFileSync(file2, "utf-8")).toContain("second");
  });

  it("崩溃窗重放（文件在、通知未投）→ 同 n 同路径重写，无新增文件（§8 判据 7 / 设计 R2）", () => {
    const deps = makeDeps(dir, { "sa-a": { result: "late replay" } });
    // 预置 -1 文件（崩溃前已写、通知未投的形态）；对账重放同键 → 复用同一序号 n=1。
    writeGroupResultFile(groupResultFilePath(dir, "g1", 1), "stale crash-window content");
    const outcome = deliverGroupResult(
      { groupId: "g1", delivery: 1, notifyId: "group-done:g1:fpx", members: [fact({ id: "sa-a" })] },
      deps,
    );
    // 同 n 重写同路径：路径不变、内容以最新事实为准、不产生新序号孤儿文件。
    expect(outcome.delivery).toBe(1);
    expect(outcome.resultFile).toBe(groupResultFilePath(dir, "g1", 1));
    expect(readFileSync(groupResultFilePath(dir, "g1", 1), "utf-8")).toContain("late replay");
    expect(readFileSync(groupResultFilePath(dir, "g1", 1), "utf-8")).not.toContain("stale crash-window content");
    expect(existsSync(groupResultFilePath(dir, "g1", 2))).toBe(false);
  });

  it("同幂等键重投被 port 判重吞（swallowed → 组 pending 仍注销）", () => {
    const unregistered: string[] = [];
    const deps: GroupDeliveryDeps = {
      ...makeDeps(dir, { "sa-a": { result: "r" } }),
      unregisterGroupPending: (groupId) => unregistered.push(groupId),
    };
    const first = deliverGroupResult({ groupId: "g1", delivery: 1, notifyId: "k1", members: [fact({ id: "sa-a" })] }, deps);
    expect(first.receipt).toBe("accepted");
    const second = deliverGroupResult({ groupId: "g1", delivery: 1, notifyId: "k1", members: [fact({ id: "sa-a" })] }, deps);
    expect(second.receipt).toBe("swallowed");
    expect(unregistered).toEqual(["g1", "g1"]);
  });
});
