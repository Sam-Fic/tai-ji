// src/execution/persistence/group-result-file.ts
//
// [subagent-domain-redesign §6.2 M2] 组交付文件：路径公式 + 内容装配（含行范围）+
// 原子写。正文逐字不截断（截断是通知的事，不是文件的事——裁决④）；每成员节标题带
// 行范围，供 read offset/limit 精读单个成员（§8 判据 4）。
//
// 目录随会话树整树回收（ADR-0141 session 存储树 artifacts 域）；不做按龄清理——
// 通知里的路径指针必须长期有效（R 风险登记：无到期机制 = 无失效指针）。

import { chmodSync } from "node:fs";

import { join } from "node:path";

import { writeAtomicFileSync } from "../../shared/atomic-write.ts";

/** 每节固定开销行数（标题 1 + 节前空行 1 + 节尾空行 1——meta 行数另计）。 */
const SECTION_FIXED_LINES = 3;

/** 交付文件权限（0o600：会话树内容不跟 umask 放宽，与 spill/journal-store 同款）。 */
const RESULT_FILE_MODE = 0o600;

/** 交付文件名形态（唯一命名点）：`subagent-group-<groupId>-<n>.md`。
 *  n = 账本条数派生交付序号（1 起，与通知 details.delivery 同值）。 */
export function groupResultFileName(groupId: string, delivery: number): string {
  return `subagent-group-${groupId}-${delivery}.md`;
}

/** 交付文件绝对路径。artifactsDir = sessionArtifactsDir(mainSessionId)。 */
export function groupResultFilePath(artifactsDir: string, groupId: string, delivery: number): string {
  return join(artifactsDir, groupResultFileName(groupId, delivery));
}

/** 单成员的交付节输入（body = 成员正文逐字全文，不截断）。 */
export interface GroupResultFileMember { // oe-exempt:20261214:framework:交付节输入值对象（文件与通知 details 同源——域契约单实现合法）
  index: number;
  subagentId: string;
  slug: string;
  agent: string;
  model?: string;
  /** 成员三态（ok / failed / cancelled——与通知 details.members[].status 同源同值）。 */
  status: "ok" | "failed" | "cancelled";
  stopReason?: string;
  reopenGeneration: number;
  turn: number;
  startedAt?: number;
  endedAt?: number;
  /**
   * 回合落定时点（record.lastTurn.settledAt 透传——两态模型的收终事实，D17）。
   * undefined = 无已落定回合（零回合成员被中断）/ 旧数据。
   */
  settledAt?: number;
  sessionFile?: string;
  /** 失败成员的错误全文（多行压成字面 \n 转义保持 meta 块单行——全文不丢）。 */
  error?: string;
  /** 成员正文逐字全文（可为空串——无文本输出回合）。 */
  body: string;
}

export interface GroupResultFileInput { // oe-exempt:20261214:framework:文件装配入参（域契约单实现合法）
  groupId: string;
  /** 交付序号（账本条数派生，1 起）。 */
  delivery: number;
  /** 派发者身份（根层 "root"，否则派发 record id）。 */
  dispatcher: string;
  members: GroupResultFileMember[];
}

/** 装配产物：文件全文 + 每成员行范围（1-based 闭区间；空正文 = 0/0 哨兵）。 */
export interface GroupResultFileBuild { // oe-exempt:20261214:framework:文件装配产物（content + 行范围成员行——域契约单实现合法）
  content: string;
  members: Array<GroupResultFileMember & { chars: number; lineStart: number; lineEnd: number }>;
}

/** 装配产物成员行类型（group-delivery 通知组装消费——行范围与字符数已定）。 */
export type GroupResultFileMemberRow = GroupResultFileBuild["members"][number];

/** 单行转义：错误全文压入 meta 行（换行 → 字面 \n，全文不丢只转义）。 */
function escapeMetaLine(text: string): string {
  return text.replaceAll("\r\n", "\\n").replaceAll("\n", "\\n").replaceAll("\r", "\\n");
}

function memberStatusWord(member: GroupResultFileMember): string {
  if (member.stopReason !== undefined) return member.stopReason;
  return member.status === "ok" ? "completed" : member.status;
}

/**
 * 装配交付文件全文（纯函数，零 IO）。
 *
 * 行范围算法：各节 meta 块行数与正文行数先定（标题恒 1 行，行内数字替换不改行数），
 * 先以占位标题拼装 → 累计行号 → 回填真实行范围（构造性自洽，§8 判据 4）。
 * 空正文成员 lineStart = lineEnd = 0（无行可读，哨兵不指向文件任何真实行）。
 */
export function buildGroupResultFile(input: GroupResultFileInput): GroupResultFileBuild {
  const ok = input.members.filter((m) => m.status === "ok").length;
  const failed = input.members.filter((m) => m.status === "failed").length;
  const cancelled = input.members.filter((m) => m.status === "cancelled").length;
  const header = [
    `# Subagent group ${input.groupId} — delivery ${input.delivery}`,
    `dispatcher: ${input.dispatcher} | members: ${input.members.length} (ok ${ok} / failed ${failed} / cancelled ${cancelled}) | generated: ${new Date().toISOString()}`,
    "",
  ];

  const sections = input.members.map((member) => {
    const chars = member.body.length;
    // durationMs 两态语义（conformance D17）：有收终事实（legacy 终态 endedAt 或
    // 回合落定 settledAt）且 ≥ startedAt 才出数字——不产估算；否则输出 open（两态
    // 模型无终态冻结、duration 语义保持 running 起算——settleTurn「endedAt 不写」
    // 同款口径；此前恒 ? 的死字段由此变回真事实字段）。
    const endAt = member.endedAt ?? member.settledAt;
    const durationMs =
      member.startedAt !== undefined && endAt !== undefined && endAt >= member.startedAt
        ? String(endAt - member.startedAt)
        : "open";
    const title = `## [${member.index}] ${member.slug} — ${member.agent} — ${memberStatusWord(member)} — ${chars} chars — lines 0-0`;
    const meta: string[] = [
      `- subagentId: ${member.subagentId}   generation/turn: ${member.reopenGeneration}/${member.turn}`,
      `- model: ${member.model ?? "(none)"}   durationMs: ${durationMs}   status: ${member.status}${member.sessionFile ? `   sessionFile: ${member.sessionFile}` : ""}`,
    ];
    if (member.error !== undefined) meta.push(`- error: ${escapeMetaLine(member.error)}`);
    const bodyLines = member.body === "" ? [] : member.body.split("\n");
    return { member, chars, title, meta, bodyLines, lineStart: 0, lineEnd: 0 };
  });

  // 第一遍：占位标题累计行号（标题行数恒 1，回填数字不改行数）。
  // cursor = 已装配的最后一行行号（header 尽头 = header.length）。每节消耗
  // title(1) + meta(metaLen) + blank(1) + body(bodyLen) + 尾部 blank(1) 行。
  let cursor = header.length;
  for (const section of sections) {
    const bodyStart = cursor + section.meta.length + SECTION_FIXED_LINES;
    section.lineStart = section.bodyLines.length > 0 ? bodyStart : 0;
    section.lineEnd = section.bodyLines.length > 0 ? bodyStart + section.bodyLines.length - 1 : 0;
    cursor = bodyStart + section.bodyLines.length;
  }

  // 第二遍：回填真实行范围（同行替换，行号计算不受影响）。
  const parts: string[] = [...header];
  for (const section of sections) {
    parts.push(
      `## [${section.member.index}] ${section.member.slug} — ${section.member.agent} — ${memberStatusWord(section.member)} — ${section.chars} chars — lines ${section.lineStart}-${section.lineEnd}`,
    );
    parts.push(...section.meta);
    parts.push("");
    parts.push(...section.bodyLines);
    parts.push("");
  }

  const members = sections.map((s) => ({
    ...s.member,
    chars: s.chars,
    lineStart: s.lineStart,
    lineEnd: s.lineEnd,
  }));
  return { content: parts.join("\n"), members };
}

/**
 * 同步原子写交付文件（G6：交付路径全同步）+ chmod 0o600（与 spill 同款收敛权限）。
 * writeAtomicFileSync 内部 tmp+rename；失败原样抛出（调用方 tracker 包装留痕）。
 */
export function writeGroupResultFile(path: string, content: string): void {
  writeAtomicFileSync(path, content, { encoding: "utf8" });
  chmodSync(path, RESULT_FILE_MODE);
}
