// src/workflow2/storage/run-log-listing.ts
//
// runs 目录的 runId 枚举（新格式 `*.jsonl`，排除旧 `.record.jsonl` / 锁目录 / 异形）。
// 旧格式残留已一次性 purge 清除、legacy-guard 已删；排除旧后缀仍是读侧不变量
// （混入旧文件会让后续 strictRead 把目录当新 run 读而误报 stream_corrupted）。

import { readdirSync } from "node:fs";
import { isWorkflowRunId } from "../domain/ids.ts";

/** 目录扫描（status / sweep / 对账 / 留存清扫）：升序返回新格式 runId。 */
export function listNewFormatRunIds(runsDir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(runsDir);
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl") || entry.endsWith(".record.jsonl")) continue;
    const runId = entry.slice(0, -".jsonl".length);
    if (!isWorkflowRunId(runId)) continue;
    ids.push(runId);
  }
  return ids.sort();
}
