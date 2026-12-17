/**
 * 旧格式一刀切拒读（workflow-redesign trunk，裁决 2=A）。
 *
 * 同目录旧文件 `<runId>.record.jsonl` 与新 `<runId>.jsonl` 按后缀天然隔离；按 ID
 * 触达仅存 .record.jsonl 的旧 run 时返回可操作 LegacyFormatError（api.md「旧格式
 * 一刀切处置」）。零旧格式解码包袱。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LegacyFormatError } from "../domain/types.ts";
import { isWorkflowRunId } from "../domain/ids.ts";

/** 旧格式 journal 文件路径（仅作存在性探测，永不读取内容）。 */
export function legacyRecordPath(runsDir: string, runId: string): string {
  return join(runsDir, `${runId}.record.jsonl`);
}

/**
 * 按 ID 触达前的旧格式守卫：仅存 `.record.jsonl`（新 `.jsonl` 不存在）→ 抛
 * LegacyFormatError；两格式并存 → 以新格式为准放行；都不存在 → 放行（ENOENT 由
 * 调用方按缺失处理）。
 */
export function assertNotLegacyRunOnly(runsDir: string, runId: string): void {
  if (existsSync(join(runsDir, `${runId}.jsonl`))) return;
  if (existsSync(legacyRecordPath(runsDir, runId))) {
    throw new LegacyFormatError(
      `run ${runId} exists only in the legacy .record.jsonl format. ` +
				"New engine does not read legacy journals (upgrade裁决 2=A). " +
				"Recovery: re-issue the workflow as a new run; the legacy file ages out with the 30-day terminal retention window.",
    );
  }
}

/**
 * 目录扫描（status 列表 / startup sweep / 对账）：只解析新格式 `*.jsonl` 且排除
 * `*.record.jsonl` 与锁目录；返回新格式 runId 列表（升序）。
 */
export function listNewFormatRunIds(runsDir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(runsDir);
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    const runId = entry.slice(0, -".jsonl".length);
    if (runId.endsWith(".record")) continue;
    if (!isWorkflowRunId(runId)) continue;
    ids.push(runId);
  }
  return ids.sort();
}
