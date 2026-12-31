#!/usr/bin/env node
// Workflow 脚本门禁：pi 沙箱脚本产物契约检查。
//
// 扫描范围（白名单目录常量 WORKFLOW_SCRIPT_SCAN_DIRS）：
//   packages/subagent-core/workflows/ 与 scripts/workflows/ 顶层 *.js（排除 *.bak*，不递归子目录）。
// 所有内置沙箱脚本同一标准，无第二物种豁免：
//   1. parseResourceMeta(source, "workflow") 返回合法 workflow meta（name/description/phases 齐全）；
//   2. checkScriptStatic 零违规（禁时钟 / 禁随机 / 禁动态 import / 禁 process / 禁 require /
//      写执行类 API 必须经 effect()；规则权威 = workflow/sandbox/static-check.ts）；
//   3. new AsyncFunction(...WORKFLOW_FACADE_NAMES, source) 构造不抛 SyntaxError
//      （拦截顶层声明撞沙箱 facade 形参导致的重声明 SyntaxError）。
//
// 运行形态：node .githooks/check-workflow-scripts.mjs [--root <dir>]（缺省 cwd）。
// 检查器与 TS 源锚定脚本自身所在仓（import.meta.dirname/..），--root 只提供被扫目录。
// 无独立 SKIP_* 开关（总开关 SKIP_ALL_CHECKS 兜底）。

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";

function parseRootArg(argv) {
  const flagIndex = argv.indexOf("--root");
  if (flagIndex === -1) return process.cwd();
  const value = argv[flagIndex + 1];
  if (!value) {
    console.error("[check-workflow-scripts] --root 需要目录参数");
    process.exit(2);
  }
  return resolve(value);
}

const root = parseRootArg(process.argv);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const subagentSrc = (rel) => pathToFileURL(join(REPO_ROOT, "packages/subagent-core/src", rel)).href;

const [{ checkScriptStatic }, { WORKFLOW_FACADE_NAMES }, { parseResourceMeta }] = await Promise.all([
  tsImport(subagentSrc("workflow/sandbox/static-check.ts"), import.meta.url),
  tsImport(subagentSrc("workflow/sandbox/facade-names.ts"), import.meta.url),
  tsImport(subagentSrc("shared/meta-parser.ts"), import.meta.url),
]);

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export const WORKFLOW_SCRIPT_SCAN_DIRS = Object.freeze([
  "packages/subagent-core/workflows",
  "scripts/workflows",
]);

/** 违规规则 → 恢复动作（与 static-check 的 message 互补：message 说为什么禁，本表说改成什么）。 */
const RULE_SUGGESTIONS = {
  clock_access: "改用首帧冻结的 $CTX.createdAt（时钟会让回放两次执行分叉）",
  random_access: "用 $CTX.runId + stepIndex 派生 id，或在 effect(name, input) 内生成随机值",
  dynamic_import: "内联被加载代码，或把工作移入宿主 effect（await effect(name, input)）",
  process_access: "改用注入 facade（$ARGS / $CTX / agent / effect / phase / log / signal / fs / os / path）",
  require_access: "内联被引代码或改为构建期拼接，禁止运行时加载模块；写/执行移入 effect(name, input)",
  effect_required: '改写为 await effect("<name>", { ... })（外部副作用必须落 step 检查点）',
  parse_error: "修复脚本语法错误（沙箱脚本必须是可解析的单文件脚本体）",
  import_export: "沙箱脚本为单文件内联代码，禁止静态 import/export 语句；请内联或经构建器拼接",
  facade_shadow: "顶层声明与沙箱形参 facade 同名会 SyntaxError，删除该声明或改名",
  meta_invalid: "补齐合法的 /* @pi-meta */ YAML 块（kind=workflow 所需 name/description/phases 字段齐全）",
};

function listScripts(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.isDirectory() && e.name.endsWith(".js") && !e.name.includes(".bak"))
      .map((e) => e.name)
      .sort()
      .map((name) => ({ label: `${dir.replace(/\\/g, "/")}/${name}`, path: join(dir, name) }));
  } catch {
    return [];
  }
}

const scripts = WORKFLOW_SCRIPT_SCAN_DIRS.flatMap((rel) => listScripts(join(root, rel)));

const errors = [];
const checked = [];

async function checkBuiltinScript(target) {
  const source = readFileSync(target.path, "utf8");
  const meta = parseResourceMeta(source, "workflow");
  if (meta === null || meta.kind !== "workflow" || !Array.isArray(meta.phases)) {
    errors.push({
      label: target.label,
      ruleId: "meta_invalid",
      line: 1,
      message: "缺少合法的 @pi-meta workflow 元数据（parseResourceMeta 返回 null 或 phases 非法）",
      suggestion: RULE_SUGGESTIONS.meta_invalid,
    });
  }

  for (const v of await checkScriptStatic(source)) {
    errors.push({
      label: target.label,
      ruleId: v.ruleId,
      line: v.line,
      message: v.message,
      suggestion: RULE_SUGGESTIONS[v.ruleId] ?? "按 static-check 规则表修复",
    });
  }

  try {
    new AsyncFunction(...WORKFLOW_FACADE_NAMES, source);
  } catch (err) {
    errors.push({
      label: target.label,
      ruleId: "facade_shadow",
      line: 1,
      message: `AsyncFunction(...WORKFLOW_FACADE_NAMES, source) 构造抛 SyntaxError：${err instanceof Error ? err.message : String(err)}`,
      suggestion: RULE_SUGGESTIONS.facade_shadow,
    });
  }
  checked.push(target.label);
}

for (const target of scripts) await checkBuiltinScript(target);

console.log(`[check-workflow-scripts] 扫描 ${checked.length} 个脚本（${WORKFLOW_SCRIPT_SCAN_DIRS.join(" + ")} 顶层 .js：meta + 静态检查 + 沙箱形参构造）`);

if (errors.length > 0) {
  console.error(`[check-workflow-scripts] FAIL：${errors.length} 条违规`);
  for (const f of errors) {
    console.error(`  ✗ ${f.label}`);
    console.error(`    [${f.ruleId}] L${f.line}: ${f.message}`);
    console.error(`    Suggestion: ${f.suggestion}`);
  }
  console.error("[FIX] 按上方 ruleId + 行号修复脚本或重建产物后重试；规则误报修正检查本体，不得绕过。");
  process.exit(1);
}
console.log("[check-workflow-scripts] OK：零违规");
