// src/execution/persistence/session-file-lookup.ts
//
// session 文件身份反查原语（[T1/PS-9] 提升为共享——原 subagent-finalize module-private
// 本体逐字迁移，消费方：终态链序言 resolveMissingSessionFile + store 读侧惰性反查回填
// （fork sessionFile 空窗闭合，B2 identity 反查回填））。
//
// 匹配依据：session JSONL 的 identity custom entry 携带 record id（子进程 session_start
// hook 写入，宿主经 PI_SUBAGENT_SELF_SUBAGENT_ID env 注入——fork 派发同链路），探测函数
// 与 SubagentStore 列表扫描同源（readIdentityHeader 头部 64KB → readIdentityTail 尾部
// 64KB；续聊场景 identity 靠尾）。readIdentityAnywhere 需全文读，反查是 best-effort
// 定向探测，不做。

import * as fs from "node:fs";
import * as path from "node:path";

import { readIdentityHeader, readIdentityTail } from "./session-reconstructor.ts";

/**
 * 按 record 身份在 sessionDir 反查 session 文件（record.sessionFile 缺失时用）。
 *
 * @param sessionDir 目标目录（getSubagentSessionDir(mainSessionId)——与创建点路径公式
 *        同源；fork 派发的文件由 pi 启动期立即创建（forkFrom 同步写盘），identity
 *         entry 由子进程 session_start hook 落——spawn 后反查即可命中）。
 * @param subagentId record id（identity entry 的 data.id 匹配键）。
 * @returns 匹配到的 session 文件绝对路径；目录不可读 / 无匹配返回 undefined（不抛，
 *          不重试不轮询——调用方按需触发，未命中保持诚实未知）。
 */
export function findSessionFileBySubagentIdentity(
  sessionDir: string,
  subagentId: string,
): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(sessionDir);
  } catch {
    return undefined; // 目录缺失/不可读 → 反查跳过，行为退回无反查
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(sessionDir, name);
    const recon = readIdentityHeader(full) ?? readIdentityTail(full);
    if (recon?.id === subagentId) return full;
  }
  return undefined;
}
