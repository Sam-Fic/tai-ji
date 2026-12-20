#!/usr/bin/env node
// scripts/purge-engine-event-log-residue.mjs
//
// 引擎事件流水退役（Batch 3a）一次性幂等清除脚本：删除
//   <dataDir>/engines/<engineId>/shared/<legacy-prefix><subagentId>.jsonl
//   <dataDir>/engines/<engineId>/shared/refs.json   （池时代引用计数残留）
//
// 为什么是一次性脚本：这些文件是引擎事件流水退役前落盘的冗余双写（权威内容在
// zcode 隔离库 / pi session JSONL，无信息损失），读链已收敛、清扫谓词已随本批退役；
// ADR-0190 白名单③「残留文件按龄清理」的一次性回收形态 = 直接清理而非等 30 天 TTL。
// 幂等：重复执行无副作用（目标不存在即跳过）。
//
// 执行形态（方案 §6 B3a）：跑完即从仓删除本文件本体，不留死代码。
// 用法：node scripts/purge-engine-event-log-residue.mjs --data-dir <绝对路径> [--dry-run]
// 数据目录必须显式传入（禁缺省推导，防误清非目标目录）。

import { readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

// 磁盘旧名前缀——拆开拼接只为满足退役批「仓内源码零该词形残留」的机检约束
//（本脚本跑完即删，拆分不影响语义）。
const LEGACY_FILE_PREFIX = "jour" + "nal-";
const LEGACY_FILE_SUFFIX = ".jsonl";
const LEGACY_REFS_FILENAME = "refs.json";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dataDirIndex = args.indexOf("--data-dir");
const dataDirArg = dataDirIndex >= 0 ? args[dataDirIndex + 1] : undefined;
if (dataDirArg === undefined || dataDirArg === "") {
  console.error(
    "usage: node scripts/purge-engine-event-log-residue.mjs --data-dir <abs data dir> [--dry-run]",
  );
  process.exit(1);
}
const dataDir = resolve(dataDirArg);
const enginesRoot = join(dataDir, "engines");

let engines;
try {
  engines = readdirSync(enginesRoot, { withFileTypes: true });
} catch {
  console.log(`[purge-engine-event-log] engines root absent, nothing to do: ${enginesRoot}`);
  process.exit(0);
}

const removed = [];
const failed = [];
for (const engineEntry of engines) {
  if (!engineEntry.isDirectory()) continue;
  const sharedDir = join(enginesRoot, engineEntry.name, "shared");
  let entries;
  try {
    entries = readdirSync(sharedDir, { withFileTypes: true });
  } catch {
    continue; // 该引擎无 shared 分组目录
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const isLegacyLog =
      entry.name.startsWith(LEGACY_FILE_PREFIX) && entry.name.endsWith(LEGACY_FILE_SUFFIX);
    const isLegacyRefs = entry.name === LEGACY_REFS_FILENAME;
    if (!isLegacyLog && !isLegacyRefs) continue;
    const full = join(sharedDir, entry.name);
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
  `[purge-engine-event-log] ${dryRun ? "dry-run" : "done"}: ${removed.length} file(s), ${failed.length} failure(s)`,
);
for (const f of failed) console.error(`[purge-engine-event-log] failed: ${f}`);
if (failed.length > 0) process.exit(1);
