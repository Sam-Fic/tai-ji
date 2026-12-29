#!/usr/bin/env node
/**
 * check-ci-gate-parity.mjs — CI 确定性检查步 ↔ 本地执行面覆盖对账（D1）
 *
 * 背景（v0.13.8 发布线实战归因）：PR CI 四轮 8 失败中 5 个属确定性可本地拦截类，
 * 共同根因形态 = 「CI 加门本地面不跟」——shared-admission 门只在 CI 跑、builtin
 * plugins typecheck 本地面零覆盖等存量面差从未有人对过账。本检查器把对账机器化：
 *
 *   - 判定数据唯一登记处 = scripts/ci-gate-parity.json（key = <job>::<step name>）
 *   - 解析对象 = .github/workflows/ci.yml 全部带 run: 的步骤（uses-only 步骤不进
 *     登记；build/release/coverage 等独立 workflow 不在范围）
 *   - 双向差集即红：CI 新步骤未登记（加门不跟的复发形态）/ 登记指向已删除或改名
 *     的 CI 步骤（登记腐烂）
 *   - kind=local 的每条 surface 锚点必须在本地执行面文件中 grep 命中——登记谎称
 *     「pre-commit 段覆盖」而该段已删时红（锚点失配 = 执行面漂移）
 *   - kind=ci-only / infra 必须带非空 reason（CI-only 豁免不得静默）
 *
 * 本地执行面（SURFACE_FILES）：pre-commit 段模板 .githooks/install-hooks.sh、
 * pr-pre-merge.sh、quality-gates.mjs、test-suites.mjs（test-suite 快速守卫族清单）、
 * ci-pre-gate.mjs（pre-ci：pr-lifecycle push 前全量重跑的本地确定性 pre-CI 门）。
 *
 * 用法：node scripts/check-ci-gate-parity.mjs
 *   （--ci / --registry 仅测试注入用；生产固定读仓库路径）
 * 退出码：0 对账通过 / 1 差集或锚点失配 / 2 输入错误（文件缺失 / JSON 非法）
 *
 * 判定函数全部导出（errors 数组参数化——无模块级共享可变状态），
 * main 经 isMain guard 只在直接执行时运行，被测试 import 时不触发 process.exit。
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
export const CI_YAML_PATH = join(REPO_ROOT, ".github/workflows/ci.yml");
export const REGISTRY_PATH = join(REPO_ROOT, "scripts/ci-gate-parity.json");

/** 本地执行面 → 判定锚点文件（存在性由 main 统一读取）。 */
export const SURFACE_FILES = {
  "pre-commit": ".githooks/install-hooks.sh",
  premerge: "scripts/pr-pre-merge.sh",
  "quality-gates": "scripts/quality-gates.mjs",
  "test-suites": "scripts/test-suites.mjs",
  "pre-ci": "scripts/ci-pre-gate.mjs",
};

const KINDS = new Set(["local", "ci-only", "infra", "aggregate"]);

// ---------- ci.yml 步骤提取（零依赖行解析，与 check-ci-vitest-targets.mjs 同款取径） ----------

/**
 * 解析 ci.yml 全部带 run: 的步骤。key = `<job>::<step name>`（step name 全局不唯一、
 * job 内唯一——"Test"/"Install dependencies" 等在多个 job 重复出现）。
 * run 值为块标量（| / >-）时记 "<block>"；uses-only 步骤不产出条目。
 */
export function parseCiSteps(yamlText) {
  const lines = yamlText.split("\n");
  const steps = [];
  let job = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const jobMatch = /^  ([a-zA-Z][a-zA-Z0-9_-]*):\s*$/.exec(line);
    if (jobMatch) {
      job = jobMatch[1];
      continue;
    }
    const stepMatch = /^      - name: (.+)$/.exec(line) ?? /^        name: (.+)$/.exec(line);
    if (!stepMatch || !job) continue;
    const name = stepMatch[1].trim();
    let run = null;
    for (let j = i + 1; j < Math.min(i + 60, lines.length); j++) {
      const scan = lines[j];
      if (/^      - name: /.test(scan) || /^        name: /.test(scan) || /^  [a-zA-Z][a-zA-Z0-9_-]*:\s*$/.test(scan)) break;
      const runMatch = /^        run:(?: (.*))?$/.exec(scan);
      if (runMatch) {
        const v = (runMatch[1] ?? "").trim();
        run = v === "" || /^[|>][-+0-9]*$/.test(v) ? "<block>" : v;
        break;
      }
    }
    if (run !== null) steps.push({ key: `${job}::${name}`, job, name, run });
  }
  return steps;
}

// ---------- 对账判定 ----------

/** CI 侧步骤有、登记表无 → 「CI 加门本地面不跟」红一条（拆自 verifyParity）。 */
function collectUnregisteredSteps(ciSteps, reg, errors) {
  for (const s of ciSteps) {
    if (!reg[s.key]) {
      errors.push(
        `${s.key}: CI 步骤未登记——「CI 加门本地面不跟」的复发形态。恢复：在 scripts/ci-gate-parity.json ` +
          `登记本步骤（kind=local 带 surfaces 锚点，或 kind=ci-only/infra 带非空 reason）后重跑`,
      );
    }
  }
}

/** kind=local 的 surfaces 锚点校验（拆自 verifyParity；非法名/缺锚点/读失败/失配四态）。 */
function validateLocalSurfaces(key, surfaces, surfaceContents, errors) {
  if (!Array.isArray(surfaces) || surfaces.length === 0) {
    errors.push(`${key}: kind=local 须给非空 surfaces（[{ surface, anchor }]）`);
    return;
  }
  for (const s of surfaces) {
    const file = s && SURFACE_FILES[s.surface];
    if (!file) {
      errors.push(`${key}: surface 非法 "${s?.surface}"（合法值 ${Object.keys(SURFACE_FILES).join(" | ")}）`);
      continue;
    }
    if (typeof s.anchor !== "string" || s.anchor === "") {
      errors.push(`${key}: anchor 须为非空字符串（${s.surface} 面锚点）`);
      continue;
    }
    const content = surfaceContents[s.surface];
    if (content === undefined) {
      errors.push(`${key}: 本地执行面文件读取失败（${file}）——恢复：确认文件存在后重跑`);
      continue;
    }
    if (!content.includes(s.anchor)) {
      errors.push(
        `${key}: 锚点失配——${s.surface} 面（${file}）找不到 "${s.anchor}"。` +
          `恢复：本地执行面已漂移则更新锚点；该面已不含此步则改判 ci-only 并写明理由`,
      );
    }
  }
}

/** ci-only / infra 豁免留痕校验（reason 必填；ci-only 还须显式 structural 布尔）。 */
function validateExemptEntry(key, kind, entry, errors) {
  if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
    errors.push(`${key}: kind=${kind} 须给非空 reason（CI-only 豁免与纯基建步必须留痕，跳过不得静默）`);
  }
  if (kind === "ci-only" && typeof entry.structural !== "boolean") {
    errors.push(
      `${key}: kind=ci-only 须显式声明 structural 布尔值（true = 结构性 CI-only 终态，` +
        "登记表 _meta.gapCandidates 载 2026-12-05 用户裁决终态清单；false = 缺口候选待本地化裁决）",
    );
  }
}

/** 登记表单条目按 kind 分派（拆自 verifyParity 的主体 switch）。 */
function validateRegisteredEntry(key, entry, surfaceContents, errors) {
  const kind = entry?.kind;
  if (!KINDS.has(kind)) {
    errors.push(`${key}: kind 非法 "${String(kind)}"（合法值 ${[...KINDS].join(" | ")}）`);
    return;
  }
  if (kind === "local") {
    validateLocalSurfaces(key, entry.surfaces, surfaceContents, errors);
    return;
  }
  if (kind === "ci-only" || kind === "infra") {
    validateExemptEntry(key, kind, entry, errors);
  }
}

/**
 * 双向差集 + 锚点/形态校验。ciSteps = parseCiSteps 产物；registry = 登记表 JSON；
 * surfaceContents = { <surface>: 文件全文 }（锚点 grep 数据源）。
 * 返回错误清单（空数组 = 通过）。判定子步骤 = collectUnregisteredSteps /
 * validateRegisteredEntry（→ validateLocalSurfaces / validateExemptEntry）。
 */
export function verifyParity(ciSteps, registry, surfaceContents) {
  const errors = [];
  const reg = registry?.steps;
  if (!reg || typeof reg !== "object" || Array.isArray(reg)) {
    errors.push("登记表结构非法（缺 steps 对象）——scripts/ci-gate-parity.json 须含 steps 映射");
    return errors;
  }
  const ciKeys = new Set(ciSteps.map((s) => s.key));
  collectUnregisteredSteps(ciSteps, reg, errors);
  for (const [key, entry] of Object.entries(reg)) {
    if (!ciKeys.has(key)) {
      errors.push(`${key}: 登记过期——ci.yml 已无此步骤（步骤被删或改名后未同步登记）。恢复：删除本条或改名为现步骤 key`);
      continue;
    }
    validateRegisteredEntry(key, entry, surfaceContents, errors);
  }
  return errors;
}

// ---------- main ----------

function main() {
  let yamlText;
  let registry;
  try {
    yamlText = readFileSync(CI_YAML_PATH, "utf-8");
  } catch (err) {
    console.error(`[ci-gate-parity] ci.yml 读取失败：${CI_YAML_PATH}（${err instanceof Error ? err.message : String(err)}）`);
    process.exit(2);
  }
  try {
    registry = JSON.parse(readFileSync(REGISTRY_PATH, "utf-8"));
  } catch (err) {
    console.error(`[ci-gate-parity] 登记表读取失败：${REGISTRY_PATH}（${err instanceof Error ? err.message : String(err)}）`);
    console.error("  恢复：修复 scripts/ci-gate-parity.json 的 JSON 语法后重跑 node scripts/check-ci-gate-parity.mjs");
    process.exit(2);
  }

  const surfaceContents = {};
  for (const [surface, file] of Object.entries(SURFACE_FILES)) {
    try {
      surfaceContents[surface] = readFileSync(join(REPO_ROOT, file), "utf-8");
    } catch {
      // 留 undefined：verifyParity 对引用该面的 local 条目报「读取失败」可操作错误
    }
  }

  const ciSteps = parseCiSteps(yamlText);
  const errors = verifyParity(ciSteps, registry, surfaceContents);

  if (errors.length > 0) {
    console.error(`[ci-gate-parity] CI 门禁覆盖对账失败（${errors.length} 处）：`);
    for (const e of errors) console.error(`  - ${e}`);
    console.error("  恢复：按上方明细同步 scripts/ci-gate-parity.json（CI 步骤 ↔ 本地执行面差集逐条登记）后重跑");
    process.exit(1);
  }
  const byKind = {};
  for (const entry of Object.values(registry.steps)) byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1;
  const kindLine = Object.entries(byKind)
    .map(([k, n]) => `${k}=${n}`)
    .join(" / ");
  console.log(`[ci-gate-parity] OK：ci.yml ${ciSteps.length} 步 ↔ 登记 ${Object.keys(registry.steps).length} 条（${kindLine}），双向差集为零、锚点全命中`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(join(process.argv[1])).href;
if (isMain) main();
