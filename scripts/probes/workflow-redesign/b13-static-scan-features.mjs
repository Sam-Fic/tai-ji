#!/usr/bin/env node
// scripts/probes/workflow-redesign/b13-static-scan-features.mjs
//
// B13 静态扫描：能力与模板裁剪彻底（阴性约束，替代人工全仓核对）。
// 扫描全仓确认已移除 workflow_script 工具注册、5 个通用模板、_shared/ 辅助 .cjs、
// skill-discovery.ts、parseWorkflowDag 与 R-A..R-G 方言硬闸、前端静态蓝图伴生模块、
// worker Error.prepareStackTrace 栈帧捕获、$BUDGET/Budget/budget-update、deliverables、
// pipeline()/parallel() 引擎原语、WorkflowAbortedError、module.exports.execute、
// registerAskSchemas、workerData.scriptPath 旧锚与 workerData.callCache 死双轨；
// 且保留面在场（review-fix-loop.js / review-fix-loop-utils.cjs /
// review-fix-loop.dwf.ts / thinkinglevel-probe.js / formatSchemaInstruction；
// batch.js 已随 subagent_batch 工具退役（subagent-domain-redesign M3），转入阴性断言。
//
// 判定口径（探针内统一声明，全程一致）：
// - 扫描域 = 仓内生产代码（packages/*/src + extensions/*/src + packages/*/workflows
//   模板目录），排除 node_modules / dist / 测试（__tests__、*.test.ts）/
//   scripts/probes（本探针族自引用豁免）/ .agents / docs / apps/electron/resources。
// - 阴性断言按「代码面字面」判定：import 语句、注册字面、类型/常量定义、文件存在性。
//   注释与文档中的历史叙述、测试名不构成违规（词表词允许出现在叙述性文本中）。
// - 运行：node scripts/probes/workflow-redesign/b13-static-scan-features.mjs
//   退出码 0 = B13_PASS；非 0 = 存在残留（明细见输出）。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");

// ── 扫描域收集 ────────────────────────────────────────────────

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules", "dist", "dist.bundle", "test-results", "__tests__", "__fixtures__", "mocks",
  ".git", "coverage", "docs", "probes", "bench", "resources", "skills",
]);
const EXCLUDED_DIR_PARTS = ["scripts/probes", ".agents", "apps/electron/resources"];
const EXCLUDED_FILE_RE = /(\.test\.ts|\.test\.tsx|\.spec\.ts|\.d\.cts|\.d\.ts)$|probes\/|\.md$|\.json$|\.dwf\.ts$/;

function walk(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    const rel = relative(repoRoot, p).replaceAll("\\", "/");
    if (e.isDirectory()) {
      if (EXCLUDED_DIR_NAMES.has(e.name)) continue;
      if (EXCLUDED_DIR_PARTS.some((part) => rel.includes(part))) continue;
      walk(p, acc);
    } else if (e.isFile()) {
      if (EXCLUDED_FILE_RE.test(e.name) || EXCLUDED_FILE_RE.test(rel)) continue;
      if (!/\.(ts|tsx|vue|js|mjs|cjs)$/.test(e.name)) continue;
      acc.push(p);
    }
  }
  return acc;
}

const scanFiles = [
  ...walk(join(repoRoot, "packages"), []),
  ...walk(join(repoRoot, "extensions"), []),
].filter((p) => {
  const rel = relative(repoRoot, p).replaceAll("\\", "/");
  // 模板产物目录与冻结产物零触碰（review-fix-loop.dwf.ts 冻结；.agents 仓外）
  if (rel.includes("review-fix-loop.dwf.ts")) return false;
  return true;
});

const violations = [];
const notes = [];

/** 注释行豁免（叙述性文本不构成代码面残留）。 */
function isCommentLine(trimmed) {
  return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

/** i18n 提示文案豁免：规范允许的注入提示不属引擎注册面。 */
function isStringHintLine(trimmed) {
  return trimmed.startsWith('"') || trimmed.includes("\\n");
}

/** 单文件扫描：命中任一 pattern 即记违规（每行至多记一条）。 */
function scanFileForLiterals(label, file, compiled, opts) {
  let src;
  try {
    src = readFileSync(file, "utf8");
  } catch {
    return;
  }
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (isCommentLine(trimmed)) continue;
    if (opts.skipStringLines && isStringHintLine(trimmed)) continue;
    for (const re of compiled) {
      if (re.test(line)) {
        violations.push(`${label}: ${relative(repoRoot, file)}:${i + 1} → ${trimmed.slice(0, 120)}`);
        break;
      }
    }
  }
}

/** 阴性断言：扫描域内零字面残留（按行级匹配，注释行豁免）。 */
function assertNoLiteral(label, patterns, opts = {}) {
  const scope = opts.scope ?? scanFiles;
  const allowFiles = opts.allowFiles ?? null; // 保留面文件（绝对路径集合）豁免
  const compiled = patterns.map((p) => new RegExp(p));
  for (const file of scope) {
    if (allowFiles && allowFiles.has(file)) continue;
    scanFileForLiterals(label, file, compiled, opts);
  }
}

/** 阴性断言：文件不存在。 */
function assertNoFile(label, relPath) {
  const p = join(repoRoot, relPath);
  if (existsSync(p)) {
    violations.push(`${label}: 文件仍存在 → ${relPath}`);
  }
}

/** 阳性断言：文件在场。 */
function assertFilePresent(label, relPath) {
  if (!existsSync(join(repoRoot, relPath))) {
    violations.push(`${label}: 保留面文件缺失 → ${relPath}`);
  } else {
    notes.push(`${label}: 保留面在场 ✓ ${relPath}`);
  }
}

// ══════════════════════════════════════════════════════════════
// 1. workflow_script 工具注册面
// ══════════════════════════════════════════════════════════════
assertNoFile("B13-01 workflow_script 工具文件", "extensions/universal/subagent-workflow/src/interface/tool/tool-workflow-script.ts");
assertNoLiteral("B13-01 workflow_script 注册字面", [
  String.raw`name:\s*"workflow_script"`,
  String.raw`registerWorkflowScriptTool\(`,
  String.raw`generateWorkflowScript`,
]);
// 注入提示文案中的 workflow_script 指引（生产注入字面）
assertNoLiteral("B13-01 workflow_script 提示指引", [
  String.raw`workflow_script action:generate`,
  String.raw`workflow_script generate`,
]);

// ══════════════════════════════════════════════════════════════
// 2. 5 个通用模板 + _shared 辅助 .cjs
// ══════════════════════════════════════════════════════════════
for (const t of ["chain.js", "parallel.js", "map-reduce.js", "scatter-gather.js", "fan-out.js"]) {
  assertNoFile(`B13-02 通用模板 ${t}`, `packages/subagent-core/workflows/${t}`);
}
assertNoFile("B13-03 _shared 辅助内核目录", "packages/subagent-core/workflows/_shared");
assertNoLiteral("B13-03 _shared 收集内核引用", [
  String.raw`_shared/agent-refs`,
  String.raw`_shared/batch-collect`,
]);

// ══════════════════════════════════════════════════════════════
// 3. skill-discovery.ts（skill 路径解析链随旧引擎派发退役）
// ══════════════════════════════════════════════════════════════
assertNoFile("B13-04 skill-discovery 文件", "packages/subagent-core/src/orchestration/skill-discovery.ts");
assertNoLiteral("B13-04 skill-discovery 消费", [
  String.raw`from\s+"[^"]*skill-discovery\.ts"`,
  String.raw`resolveSkillPath\(`,
  String.raw`clearSkillPathCache`,
]);

// ══════════════════════════════════════════════════════════════
// 4. parseWorkflowDag 与 R-A..R-G 方言硬闸（E28 整族拆除：全仓零字面）
//    [E28 收口] runtime 旧读臂已切 legacy_format_unsupported——解析器文件族本体
//    （5 文件）与 barrel 兼容导出（含「规格冲突消解」注释段）已拆除，方言硬闸
//    消费面与解析器本体一并全仓零字面（无豁免集——runtime 读侧不再消费该族）。
// ══════════════════════════════════════════════════════════════
assertNoFile("B13-05 方言解析器文件族", "packages/subagent-core/src/shared/workflow-dag-parser.ts");
assertNoFile("B13-05 方言解析器文件族", "packages/subagent-core/src/shared/workflow-dag-parser-scope.ts");
assertNoFile("B13-05 方言解析器文件族", "packages/subagent-core/src/shared/script-analysis.ts");
assertNoFile("B13-05 方言解析器文件族", "packages/subagent-core/src/shared/script-analysis-ast.ts");
assertNoFile("B13-05 方言解析器文件族", "packages/subagent-core/src/shared/script-analysis-rule-checks.ts");
assertNoFile("B13-05 workflow-record-entry 读侧分类族", "packages/subagent-core/src/orchestration/workflow-record-entry.ts");
{
  const dialectPatterns = [
    String.raw`from\s+"[^"]*workflow-dag-parser`,
    String.raw`\bparseWorkflowDag\(`,
    String.raw`from\s+"[^"]*script-analysis`,
    String.raw`\banalyzeWorkflowScript\(`,
    String.raw`\blintScript\(`,
    String.raw`generateWorkflowScript`,
  ].map((p) => new RegExp(p));
  for (const file of scanFiles) {
    let src2;
    try { src2 = readFileSync(file, "utf8"); } catch { continue; }
    const lines = src2.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
      for (const re of dialectPatterns) {
        if (re.test(lines[i])) {
          violations.push(`B13-05 方言硬闸消费面残留: ${relative(repoRoot, file)}:${i + 1} → ${trimmed.slice(0, 120)}`);
          break;
        }
      }
    }
  }
}

// ══════════════════════════════════════════════════════════════
// 5. 前端静态蓝图伴生模块
// ══════════════════════════════════════════════════════════════
assertNoFile("B13-06 blueprint-match", "packages/renderer/src/components/panel/workflow-viz/blueprint-match.ts");
assertNoFile("B13-06 blueprint-attribution", "packages/renderer/src/components/panel/workflow-viz/blueprint-attribution.ts");
assertNoFile("B13-06 WorkflowVizUnsupported", "packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizUnsupported.vue");
assertNoFile("B13-06 layout-edges", "packages/renderer/src/components/panel/workflow-viz/dag/layout-edges.ts");
assertNoFile("B13-06 旧 dag 画布目录", "packages/renderer/src/components/panel/workflow-viz/dag");
assertNoFile("B13-06 overlay-fallback-groups", "packages/renderer/src/components/panel/workflow-viz/overlay/overlay-fallback-groups.ts");
assertNoLiteral("B13-06 蓝图伴生消费", [
  String.raw`from\s+"[^"]*blueprint-match`,
  String.raw`matchInstancesToNodes\(`,
  String.raw`from\s+"[^"]*WorkflowVizUnsupported`,
  String.raw`from\s+"[^"]*dag/layout-edges`,
  String.raw`from\s+"\.\./dag/tone"`,
  String.raw`from\s+"\.\./dag/types"`,
]);

// ══════════════════════════════════════════════════════════════
// 6. worker Error.prepareStackTrace 栈帧捕获 / registerAskSchemas /
//    module.exports.execute / WorkflowAbortedError
// ══════════════════════════════════════════════════════════════
assertNoLiteral("B13-07 prepareStackTrace 栈帧捕获", [
  String.raw`Error\.prepareStackTrace`,
]);
// registerAskSchemas 全域阴性扫描（引擎与扩展运行时零字面残留；无豁免面——
// legacy 兼容桥及其 B 波次豁免已随原生切轨删除，产物迁移由仓外构建器翻译承接）。
assertNoLiteral("B13-08 registerAskSchemas（全域）", [
  String.raw`\bregisterAskSchemas\b`,
]);
assertNoFile("B13-08 legacy 桥文件", "extensions/universal/subagent-workflow/src/workflow2/legacy-script-bridge.ts");
assertNoLiteral("B13-08 运行时桥残留", [
  String.raw`\binstallLegacyScriptBridge\b`,
  String.raw`legacy-script-bridge`,
  String.raw`\[wf2-legacy-shim\]`,
  String.raw`\bscriptSourceOverride\b`,
]);
assertNoLiteral("B13-09 module.exports.execute 生成形态", [
  String.raw`module\.exports\.execute\s*=`,
]);
assertNoLiteral("B13-10 WorkflowAbortedError", [
  String.raw`\bWorkflowAbortedError\b`,
]);

// ══════════════════════════════════════════════════════════════
// 7. $BUDGET / Budget / budget-update / assertEntryTokenBudget（run 级预算链）
//    [F21/B14 词表收口] assertEntryTokenBudget 入口断言已随预算词表退役删除
//    （entry-guards 只余 assertSlugWithinLimit）。
// ══════════════════════════════════════════════════════════════
assertNoLiteral("B13-11 assertEntryTokenBudget 入口断言", [
  String.raw`\bassertEntryTokenBudget\b`,
]);
assertNoLiteral("B13-11 $BUDGET 注入", [
  String.raw`\$BUDGET`,
]);
assertNoLiteral("B13-11 budget-update 事件", [
  String.raw`budget-update`,
]);
// Budget 类引擎原语（orchestration/models/budget.ts 已删；workflow2 无预算原语）
assertNoLiteral("B13-11 Budget 类原语", [
  String.raw`class Budget\b`,
  String.raw`new Budget\(`,
  String.raw`from\s+"[^"]*models/budget\.ts"`,
  String.raw`rebuildBudget`,
  String.raw`runAccountingFromEvents`,
]);

// ══════════════════════════════════════════════════════════════
// 8. deliverables（批量部分交付事实提取）
// ══════════════════════════════════════════════════════════════
assertNoLiteral("B13-12 deliverables", [
  String.raw`\bdeliverables\b`,
], { allowFiles: new Set([
  // 保留面：SDK 协议契约类型（subagent-engine-sdk contract-types 的协议字段族，
  // 非引擎/模板侧 deliverables 提取机制）
  join(repoRoot, "packages/subagent-engine-sdk/src/protocol/contract-types.ts"),
]) });

// ══════════════════════════════════════════════════════════════
// 9. pipeline() / parallel() 引擎原语（旧 worker-script-builder 注入面）
// ══════════════════════════════════════════════════════════════
assertNoLiteral("B13-13 pipeline()/parallel() 引擎原语定义", [
  String.raw`const\s+(?:parallel|pipeline)\s*=\s*(?:async\s*)?\(`,
  String.raw`globalThis\.\$?parallel`,
  String.raw`inject(?:ion)?[^;\n]*\bparallel\(`,
  String.raw`"pipeline\(\) 数组含空位`,
]);

// ══════════════════════════════════════════════════════════════
// 10. workerData.scriptPath 旧锚 / workerData.callCache 死双轨
// ══════════════════════════════════════════════════════════════
assertNoFile("B13-14 旧 worker-host", "packages/subagent-core/src/orchestration/worker-host.ts");
assertNoFile("B13-14 旧 worker-script-builder", "packages/subagent-core/src/orchestration/worker-script-builder.ts");
assertNoFile("B13-14 旧 worker-message-pump", "packages/subagent-core/src/orchestration/worker-message-pump.ts");
assertNoLiteral("B13-14 require(workerData.scriptPath) 旧加载锚", [
  String.raw`require\(workerData\.scriptPath\)`,
]);
assertNoLiteral("B13-14 workerData.callCache 死双轨", [
  String.raw`workerData\.callCache`,
  String.raw`\bcallCache\b`,
]);

// ══════════════════════════════════════════════════════════════
// 保留面（阳性断言）
// ══════════════════════════════════════════════════════════════
assertFilePresent("B13-P1", "packages/subagent-core/workflows/review-fix-loop.js");
assertFilePresent("B13-P2", "packages/subagent-core/workflows/review-fix-loop-utils.cjs");
assertFilePresent("B13-P3", "packages/subagent-core/workflows/review-fix-loop.dwf.ts");
assertFilePresent("B13-P4", "e2e/fixtures/sample-project/.pi/workflows/thinkinglevel-probe.js");
assertFilePresent("B13-P5", "extensions/universal/structured-output/src/execute.ts");
// batch.js 阴性断言（subagent_batch 工具与执行体已随 M3 整体退役）
if (existsSync(join(repoRoot, "packages/subagent-core/workflows/batch.js"))) {
  violations.push("B13-P6 batch.js 已随 subagent_batch 退役（M3）——文件不应再存在");
}

// formatSchemaInstruction 跨包硬锁：定义在场 + 消费点在场
const fsDefFile = join(repoRoot, "extensions/universal/structured-output/src/execute.ts");
if (!existsSync(fsDefFile) || !readFileSync(fsDefFile, "utf8").includes("formatSchemaInstruction")) {
  violations.push("B13-P7 formatSchemaInstruction: 定义缺失（structured-output execute.ts）");
} else {
  notes.push("B13-P7: formatSchemaInstruction 跨包硬锁在场 ✓ structured-output execute.ts");
}

// workflow2 保留面（替换面在场即「删除面彻底」的结构性证据）
assertFilePresent("B13-P8", "packages/subagent-core/src/workflow2/engine/engine.ts");
assertFilePresent("B13-P9", "extensions/universal/subagent-workflow/src/workflow2/tools.ts");

// [E28 收口] runtime 旧读臂 legacy_format_unsupported 在场断言（裁决 2=A 结构化
// 拒读的真实落点——session-records 路由层 + shared 协议闭集双锚）
{
  const routingSrc = readFileSync(join(repoRoot, "packages/runtime/src/services/session/session-records.ts"), "utf8");
  if (!routingSrc.includes("legacy_format_unsupported")) {
    violations.push("B13-P10 runtime 旧格式路由缺 legacy_format_unsupported（session-records.ts）");
  } else {
    notes.push("B13-P10: runtime 旧格式路由 legacy_format_unsupported 在场 ✓ session-records.ts");
  }
  const protocolSrc = readFileSync(join(repoRoot, "packages/shared/src/protocol.ts"), "utf8");
  if (!protocolSrc.includes("'legacy_format_unsupported'")) {
    violations.push("B13-P10 shared 协议闭集缺 legacy_format_unsupported（protocol.ts）");
  } else {
    notes.push("B13-P10: shared 协议闭集 legacy_format_unsupported 在场 ✓ protocol.ts");
  }
}

// ══════════════════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════════════════
console.log(`[b13] 扫描 ${scanFiles.length} 个生产源文件`);
for (const n of notes) console.log(`[b13] ${n}`);
if (violations.length > 0) {
  console.error(`[b13] FAIL：${violations.length} 条残留`);
  for (const v of violations) console.error(`  ✗ ${v}`);
  process.exit(1);
}
console.log("[b13] B13_PASS：删除面零残留 + 保留面在场");
