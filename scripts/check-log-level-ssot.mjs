#!/usr/bin/env node
/**
 * check-log-level-ssot.mjs —— 日志级别词表（LogLevel）单一声明源对拍检查（branch-review G3）。
 *
 * 背景：LogLevel 四值（debug/info/warn/error）曾在四处各自手抄——SDK logger.ts、
 * core logger.ts、SDK reverse-channels.ts（HostLogParams.level 手写联合）、
 * extensions/shared/extension-logger（分层约束不能跨包 import SDK，保留本地副本）。
 * 本轮新增 info 档即需四处手改，漏一处静默漂移（host/log 的 info 帧在宿主落点降级 /
 * 类型不接受）。本检查把漂移变红灯：
 *   ① 唯一声明源 = packages/subagent-engine-sdk/src/logger.ts 的 LogLevel 联合成员集；
 *   ② SDK reverse-channels.ts 的 HostLogParams.level 必须引用 LogLevel（不得手写联合）；
 *   ③ core logger.ts 必须从 SDK re-export LogLevel（不得自持字面量联合）；
 *   ④ extensions/shared/extension-logger 的本地副本（C-ext-04 依赖分层约束免 import）
 *      值集必须与 ① 逐项一致。
 *
 * 用法：node scripts/check-log-level-ssot.mjs [--root <dir>]（--root 供 fixture 单测）
 * 退出码：0 = 四处一致；1 = 漂移（逐条打印 + 恢复动作）。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const ARGS = process.argv.slice(2);
const ROOT_FLAG = ARGS.indexOf("--root");
const ROOT = ROOT_FLAG >= 0 ? resolve(process.cwd(), ARGS[ROOT_FLAG + 1]) : join(fileURLToPath(import.meta.url), "..", "..");

const SDK_LOGGER_REL = "packages/subagent-engine-sdk/src/logger.ts";
const SDK_REVERSE_REL = "packages/subagent-engine-sdk/src/protocol/reverse-channels.ts";
const CORE_LOGGER_REL = "packages/subagent-core/src/core/logger.ts";
const EXT_LOGGER_REL = "extensions/shared/extension-logger/src/index.ts";

let failed = 0;
const fail = (msg) => {
  console.error(`  ✗ ${msg}`);
  failed = 1;
};
const ok = (msg) => console.log(`  ✓ ${msg}`);

function read(rel) {
  return readFileSync(join(ROOT, rel), "utf-8");
}

/** 提取 `type <Name> = "a" | "b"` 声明的成员集（容忍 export 前缀与分号）。无声明返回 null。 */
function extractUnionMembers(src, declName) {
  const re = new RegExp(`(?:export\\s+)?type\\s+${declName}\\s*=\\s*([^;]+);`);
  const m = src.match(re);
  if (!m) return null;
  const members = [...m[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((x) => x[1]);
  return members.length > 0 ? members : null;
}

/** 集合比较（不判顺序——级别顺序无语义）。 */
function sameSet(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((v) => sb.has(v));
}

const members = extractUnionMembers(read(SDK_LOGGER_REL), "LogLevel");
if (!members) {
  fail(`${SDK_LOGGER_REL}：未找到 LogLevel 联合声明（唯一声明源缺失/改形）——恢复：在此文件声明 export type LogLevel = "debug" | "info" | "warn" | "error"`);
}

if (members) {
  ok(`${SDK_LOGGER_REL}：LogLevel = ${members.join(" | ")}（唯一声明源）`);

  // ② reverse-channels.ts 的 HostLogParams.level 引用 LogLevel
  const reverse = read(SDK_REVERSE_REL);
  const literalReverse = extractUnionMembers(reverse, "LogLevel");
  if (literalReverse && !sameSet(literalReverse, members)) {
    fail(`${SDK_REVERSE_REL}：出现本地 LogLevel 字面量联合（与 SDK 声明不一致）——恢复：改为 import type { LogLevel } from "../logger.ts" 并删除副本`);
  }
  if (!/level\s*:\s*LogLevel\s*;/.test(reverse)) {
    fail(`${SDK_REVERSE_REL}：HostLogParams.level 未引用 LogLevel 类型——恢复：level: LogLevel（并 import type 自 ../logger.ts）`);
  } else {
    ok(`${SDK_REVERSE_REL}：HostLogParams.level 引用 LogLevel`);
  }

  // ③ core logger.ts re-export SDK 的 LogLevel（不自持字面量联合）
  const core = read(CORE_LOGGER_REL);
  const coreLiteral = extractUnionMembers(core, "LogLevel");
  if (coreLiteral) {
    fail(`${CORE_LOGGER_REL}：自持 LogLevel 字面量联合（与唯一声明源重复）——恢复：删本地声明，改从 @zhushanwen/subagent-engine-sdk import type + re-export`);
  }
  const coreImportsSdk = /import\s+type\s+\{[^}]*\bLogLevel\b[^}]*\}\s+from\s+["']@zhushanwen\/subagent-engine-sdk["']/.test(core);
  const coreReexports = /export\s+type\s*\{\s*LogLevel\s*\}/.test(core);
  if (!coreImportsSdk || !coreReexports) {
    fail(`${CORE_LOGGER_REL}：未从 @zhushanwen/subagent-engine-sdk re-export LogLevel——恢复：import type { LogLevel } + export type { LogLevel }`);
  } else {
    ok(`${CORE_LOGGER_REL}：re-export SDK LogLevel`);
  }

  // ④ extension-logger 副本值集一致（C-ext-04 依赖分层约束不能 import SDK）
  const ext = read(EXT_LOGGER_REL);
  const extMembers = extractUnionMembers(ext, "LogLevel");
  if (!extMembers) {
    fail(`${EXT_LOGGER_REL}：未找到 LogLevel 本地副本声明——恢复：type LogLevel = ${members.map((m) => `"${m}"`).join(" | ")}（与 SDK 声明同集）`);
  } else if (!sameSet(extMembers, members)) {
    fail(
      `${EXT_LOGGER_REL}：LogLevel 副本与 SDK 唯一声明源漂移（副本 = ${extMembers.join(" | ")}，SDK = ${members.join(" | ")}）` +
        `——恢复：两处同集同步（本包受 C-ext-04 依赖分层约束不 import SDK，副本由本检查对拍）`,
    );
  } else {
    ok(`${EXT_LOGGER_REL}：本地副本与 SDK 声明同集（${extMembers.length} 值）`);
  }
}

if (failed) {
  console.error("\nlog-level SSOT 检查未通过——按上方 ✗ 逐条修复后重跑 node scripts/check-log-level-ssot.mjs");
  process.exit(1);
}
console.log("\nlog-level SSOT 检查通过（4 处 LogLevel 声明一致）");
