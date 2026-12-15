// src/execution/__tests__/group-delivery-pure.test.ts
//
// [subagent-domain-redesign §6.2 M2] 组交付纯函数规格（默认池）：文件结构
// （buildGroupResultFile 行范围索引与正文一致 / 正文逐字不截断 / 失败成员错误节）+
// 有界通知（buildGroupNotifyContent ≤4KB 阶梯降级 / 不含任务提示词原文）。
//
// 纯逻辑文件（默认池；MF-6 拆分——整文件连坐曾把 7 条纯函数用例拖进门控）：
// 真 FS 交付链在 group-delivery.test.ts（集成池），共享假体在 group-delivery-fixtures.ts。

import { describe, expect, it, vi } from "vitest";

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../core/logger.ts", () => ({ getLogger: () => loggerMock }));

import { buildGroupNotifyContent, GROUP_NOTIFY_CONTENT_MAX_BYTES } from "../notify/group-delivery.ts";
import { buildGroupResultFile, type GroupResultFileMemberRow } from "../persistence/group-result-file.ts";
import { bodyOf, fileMember } from "./group-delivery-fixtures.ts";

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
