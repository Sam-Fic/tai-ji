#!/usr/bin/env node
// scripts/purge-legacy-run-record-files.mjs
//
// legacy run 记录（Batch 3b）一次性幂等清除脚本：删除
//   <dataDir>/ext-sessions/<sessionId>/workflow/runs/*.record.jsonl
//
// 为什么是一次性脚本：旧格式 run 记录文件已停写、读面随 Batch 3b 收缩（wf2 引擎对
// 它们本就报 legacy_format_unsupported 拒读），终局证据由运行日志条目与 manifest
// 第二源承载——文件无权威角色（ADR-0190 白名单③「残留文件按龄清理」的一次性
// 回收形态）。幂等：重复执行无副作用（目标不存在即跳过）。
//
// 执行形态（方案 §6 B3b）：跑完即从仓删除本文件本体，不留死代码。
// 用法：node scripts/purge-legacy-run-record-files.mjs --data-dir <绝对路径> [--dry-run]
// 数据目录必须显式传入（禁缺省推导，防误清非目标目录）。

import { readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

// 与 shared session-store-paths.ts 的 PI_SESSION_ID_PATTERN 同式（一级目录名须为合法
// sessionId 形态，非合法形态目录一律跳过——ADR-0141 树内遍历点纪律）。
const PI_SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const LEGACY_RUN_RECORD_SUFFIX = ".record.jsonl";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dataDirIndex = args.indexOf("--data-dir");
const dataDirArg = dataDirIndex >= 0 ? args[dataDirIndex + 1] : undefined;
if (dataDirArg === undefined || dataDirArg === "") {
  console.error(
    "usage: node scripts/purge-legacy-run-record-files.mjs --data-dir <abs data dir> [--dry-run]",
  );
  process.exit(1);
}
const dataDir = resolve(dataDirArg);
const sessionsRoot = join(dataDir, "ext-sessions");

let sessionDirs;
try {
  sessionDirs = readdirSync(sessionsRoot, { withFileTypes: true });
} catch {
  console.log(`[purge-legacy-run-records] ext-sessions root absent, nothing to do: ${sessionsRoot}`);
  process.exit(0);
}

const removed = [];
const failed = [];
for (const sessionEntry of sessionDirs) {
  if (!sessionEntry.isDirectory() || !PI_SESSION_ID_PATTERN.test(sessionEntry.name)) continue;
  const runsDir = join(sessionsRoot, sessionEntry.name, "workflow", "runs");
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    continue; // 该会话无 workflow/runs 目录
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(LEGACY_RUN_RECORD_SUFFIX)) continue;
    const full = join(runsDir, entry.name);
    if (dryRun) {
      removed.push(full);
      continue;
    }
    try {
      unlinkSync(full);
      removed.push(full);
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") continue; // 并发删除已达成目标
      failed.push(`${full}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

for (const p of removed) console.log(`${dryRun ? "[would remove]" : "[removed]"} ${p}`);
console.log(
  `[purge-legacy-run-records] ${dryRun ? "dry-run" : "done"}: ${removed.length} file(s), ${failed.length} failure(s)`,
);
for (const f of failed) console.error(`[purge-legacy-run-records] failed: ${f}`);
if (failed.length > 0) process.exit(1);
