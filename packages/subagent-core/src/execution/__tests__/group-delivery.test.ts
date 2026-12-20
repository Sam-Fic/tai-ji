// src/execution/__tests__/group-delivery.test.ts
//
// [subagent-domain-redesign §6.2 M2] 组交付真文件系统协作测试（集成池，
// TAIJI_TEST_INTEGRATION=1 真跑）：文件写入路径必须真写真读验证（TEST-STRATEGY 集成
// 门控判据）。port 经 configureNotifyDomain 假体注入。
//
// 纯函数规格（文件结构 / 有界通知）在 group-delivery-pure.test.ts（默认池；MF-6 拆分
// ——整文件连坐曾把 7 条纯函数用例拖入门控），共享假体在 group-delivery-fixtures.ts。

import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { configureNotifyDomain, resetNotifyDomainForTests } from "../../core/notify-ports.ts";
import { deliverGroupResult, GROUP_NOTIFY_CONTENT_MAX_BYTES, type GroupDeliveryDeps } from "../notify/group-delivery.ts";
import { groupResultFilePath, writeGroupResultFile } from "../persistence/group-result-file.ts";
import { groupCollectId } from "../domain/group-types.ts";
import { bodyOf, fact, makeDeps, makeFakePort } from "./group-delivery-fixtures.ts";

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
      "sa-bad": { error: "engine exploded", slug: "bad-slug", agent: "worker" },
    });
    const outcome = deliverGroupResult(
      { groupId: "g1", delivery: 1, notifyId: "group-done:g1:fp1", members: [fact({ id: "sa-ok", slug: "ok-slug" }), fact({ id: "sa-bad", slug: "bad-slug", stopReason: "error", turn: 0 })] },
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

  it("[conformance MF-2] 回合 1 失败 + 续聊回合 2 成功 → 交付 status 非 failed、文件无 error 节", () => {
    // 两态模型下的成员事实：回合 2 续聊成功——error 已被 startRound 清空（不落键）、
    // lastRound 是成功回合（无 failure）。修复前的 `error ?? lastError` 回退把该成员
    // 永远判 failed（文件 error 节 / 通知 status / GUI 红点三处连带）；修复后判据
    // 只读本交付回合事实，且 deps 窄面已结构性移除 lastError 键（回退通道编译不过）。
    const deps = makeDeps(dir, {
      "sa-recover": {
        result: bodyOf(2, "recovered"),
        lastTurn: { failure: undefined },
        slug: "recover-slug",
        agent: "worker",
      },
    });
    const outcome = deliverGroupResult(
      { groupId: "g-recover", delivery: 1, notifyId: "group-done:g-recover:fp1", members: [fact({ id: "sa-recover", turn: 2 })] },
      deps,
    );
    expect(outcome.receipt).toBe("accepted");
    const file = groupResultFilePath(dir, "g-recover", 1);
    const text = readFileSync(file, "utf-8");
    expect(text).toContain("members: 1 (ok 1 / failed 0 / cancelled 0)");
    expect(text).toContain(bodyOf(2, "recovered"));
    expect(text).not.toContain("- error:");
    const members = fake.envelopes[0].details.members as Array<{ subagentId: string; status: string; error?: string }>;
    expect(members[0]).toMatchObject({ subagentId: "sa-recover", status: "ok" });
    expect(members[0].error).toBeUndefined();
  });

  it("[conformance MF-2] 磁盘源形态：error 缺席 + lastRound.failure.raw 在场 → failed 且 error 节带分类原文", () => {
    // lastRound.failure.raw 是失败文本在磁盘重建源的可靠落点（error 不落盘，startRound
    // 清空后无痕）——判据的第二事实源，与上一用例（成功回合无 failure → ok）构成正反两向。
    const deps = makeDeps(dir, {
      "sa-failed": {
        result: "",
        lastTurn: { failure: { raw: "engine crashed mid-round" } },
        slug: "failed-slug",
        agent: "worker",
      },
    });
    const outcome = deliverGroupResult(
      { groupId: "g-diskfail", delivery: 1, notifyId: "group-done:g-diskfail:fp1", members: [fact({ id: "sa-failed", turn: 1 })] },
      deps,
    );
    expect(outcome.receipt).toBe("accepted");
    const text = readFileSync(groupResultFilePath(dir, "g-diskfail", 1), "utf-8");
    expect(text).toContain("members: 1 (ok 0 / failed 1 / cancelled 0)");
    expect(text).toContain("- error: engine crashed mid-round");
    const members = fake.envelopes[0].details.members as Array<{ subagentId: string; status: string }>;
    expect(members[0]).toMatchObject({ subagentId: "sa-failed", status: "failed" });
  });

  it("追加交付产生新文件、旧文件字节不变（§8 判据 6）", () => {
    const deps = makeDeps(dir, { "sa-a": { result: "first" } });
    deliverGroupResult(
      { groupId: "g1", delivery: 1, notifyId: "group-done:g1:fp1", members: [fact({ id: "sa-a", turn: 1 })] },
      deps,
    );
    const file1 = groupResultFilePath(dir, "g1", 1);
    const bytes1 = readFileSync(file1, "utf-8");
    // 账本记入首次交付（covered）后追加成员 → 第二次交付。
    const ledger = [{
      customType: "subagent-group-notify",
      details: { groupId: "g1", members: [{ subagentId: "sa-a", reopenGeneration: 0, turn: 1 }] },
    }];
    const trackerDeps = {
      fullRecordOf: (id: string) => (id === "sa-b" ? { result: "second" } : { result: "first" }),
      artifactsDir: () => dir,
      dispatcherLabel: () => "root",
      unregisterGroupPending: () => {},
      sendDirectFallback: () => {},
    };
    deliverGroupResult(
      { groupId: "g1", delivery: 2, notifyId: "group-done:g1:fp2", members: [fact({ id: "sa-a", turn: 1 }), fact({ id: "sa-b", turn: 1 })] },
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
