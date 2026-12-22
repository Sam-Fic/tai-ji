#!/usr/bin/env node
// Workflow 脚本门禁（workflow 域重做 next 口径）：静态契约检查，单一规则权威 =
// packages/subagent-core/src/workflow/sandbox/static-check.ts 的 checkScriptStatic。
//
// 扫描范围（按脚本物种分流）：
//   ① packages/subagent-core/workflows/*.js —— 沙箱脚本（单文件确定性脚本，worker
//      沙箱执行）：全量 checkScriptStatic 规则断言零违规（禁时钟 / 禁随机 / 禁动态
//      import / 禁 process 通道 / 禁本地 require / 写执行类 API 必须经 effect()）。
//   ② .agents/workflows/*.js —— pi 平台 workflow 产物（仓外构建器产出，需 node 内建
//      通道，非沙箱脚本物种）：只查「零本地相对 require」（单文件自包含契约）。
//
// 检查项：
//   1. 沙箱脚本：checkScriptStatic 返回空数组（违规即红，携带 ruleId / 行号 / 文案；
//      源码不可解析产出 parse_error 违规，同样红）。
//   2. pi 平台产物：不得出现 `require("./…")` / `require("../…")`（相对路径加载会破坏
//      构建期自包含单文件契约；node 内建与绝对路径归运行时白名单）。
//
// 运行形态：node .githooks/check-workflow-scripts.mjs [--root <dir>]（缺省 cwd）。
// .agents/ 实体不入 git（ADR-0086）：目录不存在时跳过该源并计入 SKIPPED 输出。
//
// 无独立 SKIP_* 开关（R1 后惯例，总开关 SKIP_ALL_CHECKS 兜底）。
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

// TS 源锚定本脚本自身位置（import.meta.dirname/../ = 仓库根），扫描根（--root）
// 独立注入——检查本体与 acorn/tsx 依赖永远从真实仓库 node_modules 解析，fixture
// 树（tmp mirror / --root 注入）只提供被扫脚本，不复制 TS 源与依赖。
const REPO_ROOT = resolve(import.meta.dirname, "..");

const { checkScriptStatic } = await tsImport(
  pathToFileURL(join(REPO_ROOT, "packages/subagent-core/src/workflow/sandbox/static-check.ts")).href,
  import.meta.url,
);

/** 违规规则 → 恢复动作（与 static-check 的 message 互补：message 说为什么禁，本表说改成什么）。 */
const RULE_SUGGESTIONS = {
  clock_access: "改用首帧冻结的 $CTX.createdAt（时钟会让回放两次执行分叉）",
  random_access: "用 $CTX.runId + stepIndex 派生 id，或在 effect(name, input) 内生成随机值",
  dynamic_import: "内联被加载代码，或把工作移入宿主 effect（await effect(name, input)）",
  process_access: "改用注入 facade（$ARGS / $CTX / agent / effect / phase / log / signal / fs / os / path）",
  require_access: "内联被引代码或改为构建期拼接，禁止运行时加载模块；写/执行移入 effect(name, input)",
  effect_required: '改写为 await effect("<name>", { ... })（外部副作用必须落 step 检查点）',
  parse_error: "修复脚本语法错误（沙箱脚本必须是可解析的单文件脚本体）",
};

function listScripts(dir, exts) {
  try {
    return readdirSync(dir)
      .filter((name) => exts.some((ext) => name.endsWith(ext)) && !name.includes(".bak"))
      .sort()
      .map((name) => ({ label: `${dir.replace(/\\/g, "/")}/${name}`, path: join(dir, name) }));
  } catch {
    return null; // 目录不存在（.agents 未还原）→ 调用方计 SKIPPED
  }
}

const sandboxDir = join(root, "packages/subagent-core/workflows");
const piPlatformDir = join(root, ".agents/workflows");
const sandboxScripts = listScripts(sandboxDir, [".js"]) ?? [];
const piPlatformScripts = listScripts(piPlatformDir, [".js"]) ?? [];
const skippedSources = [];
if (listScripts(piPlatformDir, [".js"]) === null) {
  skippedSources.push(".agents/workflows（目录不存在——worktree 未还原或 CI 未拉 skills snapshot）");
}

const errors = [];
const checked = [];

/** ① 沙箱脚本：checkScriptStatic 全量规则（空违规 = 通过）。 */
function checkSandboxScript(target) {
  const source = readFileSync(target.path, "utf8");
  const violations = checkScriptStatic(source);
  for (const v of violations) {
    errors.push({
      label: target.label,
      ruleId: v.ruleId,
      line: v.line,
      message: v.message,
      suggestion: RULE_SUGGESTIONS[v.ruleId] ?? "按 static-check 规则表修复",
    });
  }
  checked.push(target.label);
}

/** ② pi 平台产物：零本地相对 require（构建期自包含单文件契约）。 */
function checkPiPlatformScript(target) {
  const source = readFileSync(target.path, "utf8");
  const localRequire = source.match(/require\(\s*["']\.{1,2}\//);
  if (localRequire) {
    errors.push({
      label: target.label,
      ruleId: "local-require",
      line: source.slice(0, localRequire.index).split("\n").length,
      message: "pi 平台 workflow 产物含本地相对 require——产物是构建期自包含单文件（零本地 require）",
      suggestion: "内联被引代码或改为构建期拼接（.agents/workflows/src 构建器），禁止运行时本地加载",
    });
  }
  checked.push(target.label);
}

for (const target of sandboxScripts) checkSandboxScript(target);
for (const target of piPlatformScripts) checkPiPlatformScript(target);

console.log(
  `[check-workflow-scripts] 扫描 ${checked.length} 个脚本（沙箱脚本静态检查 ${sandboxScripts.length} + pi 平台产物本地 require 闭包 ${piPlatformScripts.length}）`,
);
for (const note of skippedSources) console.log(`[check-workflow-scripts] SKIPPED ${note}`);

if (errors.length > 0) {
  console.error(`[check-workflow-scripts] FAIL：${errors.length} 条违规`);
  for (const f of errors) {
    console.error(`  ✗ ${f.label}`);
    console.error(`    [${f.ruleId}] L${f.line}: ${f.message}`);
    console.error(`    Suggestion: ${f.suggestion}`);
  }
  console.error("[FIX] 按上方 ruleId + 行号修复脚本后重试；规则误报登记到报告不得绕过本检查。");
  process.exit(1);
}
console.log("[check-workflow-scripts] OK：零违规");
