#!/usr/bin/env node
/**
 * check-host-strip-env-keys-sync.mjs —— 宿主剥离键词表三方对账检查（branch-review G2）。
 *
 * 背景：「宿主注入、子进程必剥」env 键有两份手抄消费表——scripts/quality-gates.mjs 的
 * HOST_ONLY_ENV_KEYS（gate 子进程 spawnSync env 剥离）与 test-guard/env-purity.ts 的
 * HOST_IDENTITY_ENV_KEYS（vitest setup 净化；该文件不 import 源码模块，保留字面量形态）。
 * 两表曾只靠注释人工同步，键集已实际分叉过一轮（TAIJI_AGENT_SUBAGENT 只在 env-purity
 * 侧；2026-12-08 dev-merge gates 三连假红同族），下一枚宿主注入变量可预期只补一处。
 * 本检查把三源拉齐变红灯：
 *   ① 登记表 test-guard/host-strip-env-keys.json 的 keys（单一登记，唯一手改点）；
 *   ② quality-gates.mjs 的 HOST_ONLY_ENV_KEYS 字面量；
 *   ③ env-purity.ts 的 HOST_IDENTITY_ENV_KEYS 字面量。
 * ②③ 任一与 ① 键集不一致（缺 / 多 / 漂移）即红；另断言两消费文件保留指向登记表与本
 * 检查的互指注释（注释腐烂 = 「下一枚键只补一处」的复发通道）。
 *
 * 用法：node scripts/check-host-strip-env-keys-sync.mjs [--root <dir>]（--root 供 fixture 单测）
 * 退出码：0 = 三方一致；1 = 漂移（逐条打印 + 恢复动作）。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const ARGS = process.argv.slice(2);
const ROOT_FLAG = ARGS.indexOf("--root");
const BASE = resolve(process.cwd(), ROOT_FLAG >= 0 ? ARGS[ROOT_FLAG + 1] : ".");

export const REGISTRY_REL = "test-guard/host-strip-env-keys.json";
export const GATE_REL = "scripts/quality-gates.mjs";
export const PURITY_REL = "test-guard/env-purity.ts";
export const GATE_DECL = "HOST_ONLY_ENV_KEYS";
export const PURITY_DECL = "HOST_IDENTITY_ENV_KEYS";
/** 互指注释必须保留的两根指针：登记表与对账检查（本脚本）。 */
export const POINTER_NEEDLES = ["host-strip-env-keys.json", "check-host-strip-env-keys-sync.mjs"];
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

/** `const <name> = [ ... ]` 声明体内的字符串字面量提取（容忍多行数组与 as const 后缀）。 */
export function extractArrayKeys(src, declName) {
  const declRe = new RegExp(`const\\s+${declName}\\s*=\\s*\\[([\\s\\S]*?)\\]`);
  const m = String(src).match(declRe);
  if (!m) return null;
  const keys = [];
  for (const lit of m[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)) keys.push(lit[1]);
  return keys;
}

function diffVsRegistry(registryKeys, tableKeys) {
  const registry = new Set(registryKeys);
  const table = new Set(tableKeys);
  const missing = registryKeys.filter((k) => !table.has(k));
  const extra = tableKeys.filter((k) => !registry.has(k));
  return { missing, extra };
}

/** 登记表自身键集校验（非空数组 / env 键形态 / 无重复）；非法到无法对账时返回 false。 */
function checkRegistryKeys(registryKeys, failures) {
  if (!Array.isArray(registryKeys) || registryKeys.length === 0) {
    failures.push(`${REGISTRY_REL} 的 keys 非法（须为非空字符串数组）`);
    return false;
  }
  const bad = registryKeys.filter((k) => !ENV_KEY_RE.test(k));
  if (bad.length > 0) failures.push(`${REGISTRY_REL} 的 keys 含非法 env 键形态：${bad.join(", ")}（须匹配 ${ENV_KEY_RE}）`);
  const dup = registryKeys.filter((k, i) => registryKeys.indexOf(k) !== i);
  if (dup.length > 0) failures.push(`${REGISTRY_REL} 的 keys 重复登记：${[...new Set(dup)].join(", ")}`);
  return true;
}

/** 单个消费表与登记表的键集对账（声明缺失或键集漂移 → failures）。 */
function checkTableSync(rel, declName, tableKeys, registryKeys, failures) {
  if (tableKeys === null) {
    failures.push(`${rel} 未找到 const ${declName} = [...] 声明（被改名/删除？）`);
    return;
  }
  const { missing, extra } = diffVsRegistry(registryKeys, tableKeys);
  if (missing.length > 0) failures.push(`${rel} ${declName} 缺登记键：${missing.join(", ")}`);
  if (extra.length > 0) failures.push(`${rel} ${declName} 多出未登记键：${extra.join(", ")}`);
}

/** 单个消费文件的互指注释检查（hasPointers 未传入时跳过——fixture 单测可省）。 */
function checkPointerComment(rel, declName, hasPointers, needle, failures) {
  if (hasPointers !== undefined && !hasPointers.includes(needle)) {
    failures.push(`${rel} 丢失互指注释「${needle}」——${declName} 处必须注明指向登记表与本检查`);
  }
}

/**
 * 对账核心（纯函数，全注入）。返回 failures: string[]；空数组 = 三方一致。
 */
export function reconcile({ registryKeys, gateKeys, purityKeys, gateHasPointers, purityHasPointers }) {
  const failures = [];
  if (!checkRegistryKeys(registryKeys, failures)) return failures;
  checkTableSync(GATE_REL, GATE_DECL, gateKeys, registryKeys, failures);
  checkTableSync(PURITY_REL, PURITY_DECL, purityKeys, registryKeys, failures);
  for (const needle of POINTER_NEEDLES) {
    checkPointerComment(GATE_REL, GATE_DECL, gateHasPointers, needle, failures);
    checkPointerComment(PURITY_REL, PURITY_DECL, purityHasPointers, needle, failures);
  }
  return failures;
}

function main() {
  let registrySrc;
  let gateSrc;
  let puritySrc;
  try {
    registrySrc = readFileSync(join(BASE, REGISTRY_REL), "utf8");
  } catch {
    console.error(`[host-strip-env-keys] 登记表缺失：${REGISTRY_REL}（宿主剥离键单一登记处被删除）`);
    process.exit(1);
  }
  try {
    gateSrc = readFileSync(join(BASE, GATE_REL), "utf8");
    puritySrc = readFileSync(join(BASE, PURITY_REL), "utf8");
  } catch (err) {
    console.error(`[host-strip-env-keys] 消费文件读取失败：${err.message}`);
    process.exit(1);
  }

  let registryKeys;
  try {
    registryKeys = JSON.parse(registrySrc).keys;
  } catch (err) {
    console.error(`[host-strip-env-keys] 登记表 JSON 解析失败：${REGISTRY_REL}（${err.message}）`);
    process.exit(1);
  }

  const gateKeys = extractArrayKeys(gateSrc, GATE_DECL);
  const purityKeys = extractArrayKeys(puritySrc, PURITY_DECL);
  const gateHasPointers = POINTER_NEEDLES.filter((n) => gateSrc.includes(n));
  const purityHasPointers = POINTER_NEEDLES.filter((n) => puritySrc.includes(n));

  const failures = reconcile({ registryKeys, gateKeys, purityKeys, gateHasPointers, purityHasPointers });
  if (failures.length > 0) {
    console.error("[host-strip-env-keys] 三方对账漂移：");
    for (const f of failures) console.error(`  - ${f}`);
    console.error(
      `[host-strip-env-keys] 恢复动作：以 ${REGISTRY_REL} 登记为准，${GATE_REL} ${GATE_DECL} 与 ` +
        `${PURITY_REL} ${PURITY_DECL} 两处字面量同批补齐（新增键同时在两处注释补泄漏症状）`,
    );
    process.exit(1);
  }
  console.log(`[host-strip-env-keys] OK：${registryKeys.length} 个宿主剥离键登记表 ↔ gate 表 ↔ env-purity 表三方一致`);
  process.exit(0);
}

// 被 fixture 单测 import 时只取导出函数，不执行 CLI 主流程。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
