#!/usr/bin/env node
// scripts/probes/workflow-redesign/b14-static-scan-architecture.mjs
//
// B14 静态扫描：真单文件持久化、闭包门禁与状态机单一化彻底（阴性约束，替代人工
// 全仓核对）。扫描全仓确认已移除独立 <runId>.log 写路径、packages/subagent-core 对
// proper-lockfile 的全部依赖、<runId>.json manifest 写点、主会话 workflow-record 与
// workflow-state-link 写点、orphan-run-reap.json、agentcall: 虚拟 ID 通道、no-op
// store.save()、settling/time_limited/DoneReason/agent-retrying 冗余词表及未接线
// packages/shared/src/execution/*（含门禁配置同步清扫）；全仓仅存唯一
// WORKFLOW_RUN_MACHINE 定义与唯一共享 reduce() 折叠实现；四个检查脚本全绿。
//
// 判定口径（探针内统一声明，全程一致）：
// - 扫描域 = 仓内生产代码（packages/*/src + extensions/*/src），排除 node_modules /
//   dist / 测试 / scripts/probes / docs / .agents / apps/electron/resources。
//   runtime（本枝禁触面）在读侧保留 workflow-record 词表消费——读侧不拦（写点
//   才是 B14 删除面），runtime 豁免写点类阴性断言的「消费命中」误报（按
//   WORKFLOW_RECORD_CUSTOM_TYPE 定义文件与 append 写点定位，不按 grep 词表词）。
// - 阴性断言按「代码面字面」判定（import/声明/写点字面）；注释与文档叙述豁免。
// - 运行：node scripts/probes/workflow-redesign/b14-static-scan-architecture.mjs
//   退出码 0 = B14_PASS；非 0 = 存在残留（明细见输出）。
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules", "dist", "test-results", "__tests__", "__fixtures__", "mocks",
  ".git", "coverage", "docs", "probes", "bench", "resources", "skills",
]);
const EXCLUDED_DIR_PARTS = ["scripts/probes", ".agents", "apps/electron/resources"];
const EXCLUDED_FILE_RE = /(\.test\.ts|\.test\.tsx|\.spec\.ts|\.d\.cts|\.d\.ts)$|\.md$|\.dwf\.ts$/;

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
      if (!/\.(ts|tsx|vue|js|mjs|cjs|json)$/.test(e.name)) continue;
      acc.push(p);
    }
  }
  return acc;
}

const scanFiles = [
  ...walk(join(repoRoot, "packages"), []),
  ...walk(join(repoRoot, "extensions"), []),
].filter((p) => !p.includes("review-fix-loop.dwf.ts"));

const violations = [];
const notes = [];

function assertNoLiteral(label, patterns, opts = {}) {
  const scope = opts.scope ?? scanFiles;
  const allowFiles = opts.allowFiles ?? null;
  const compiled = patterns.map((p) => new RegExp(p));
  for (const file of scope) {
    if (allowFiles && allowFiles.has(file)) continue;
    let src;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
      for (const re of compiled) {
        if (re.test(lines[i])) {
          violations.push(`${label}: ${relative(repoRoot, file)}:${i + 1} → ${trimmed.slice(0, 120)}`);
          break;
        }
      }
    }
  }
}

function assertNoFile(label, relPath) {
  if (existsSync(join(repoRoot, relPath))) {
    violations.push(`${label}: 文件仍存在 → ${relPath}`);
  }
}

// ══════════════════════════════════════════════════════════════
// 1. 独立 <runId>.log 写路径（真单文件持久化：workflow/runs/ 只写 .jsonl）
// ══════════════════════════════════════════════════════════════
assertNoLiteral("B14-01 <runId>.log 写路径", [
  String.raw`\$\{runId\}\.log`,
  String.raw`runId \+ "\.log"`,
  String.raw`runId\}\.log"`,
  String.raw`logPath.*runsDir|runsDir.*logPath`,
]);

// ══════════════════════════════════════════════════════════════
// 2. packages/subagent-core 对 proper-lockfile 的全部依赖
// ══════════════════════════════════════════════════════════════
{
  const pkg = JSON.parse(readFileSync(join(repoRoot, "packages/subagent-core/package.json"), "utf8"));
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.peerDependencies ?? {}) };
  if (deps["proper-lockfile"] !== undefined) {
    violations.push("B14-02: subagent-core package.json 仍声明 proper-lockfile");
  } else {
    notes.push("B14-02: package.json 零 proper-lockfile 声明 ✓");
  }
}
assertNoLiteral("B14-02 proper-lockfile import", [
  String.raw`from\s+"proper-lockfile"`,
  String.raw`require\("proper-lockfile"\)`,
], { scope: scanFiles.filter((p) => p.includes(join(repoRoot, "packages/subagent-core"))) });

// ══════════════════════════════════════════════════════════════
// 3. <runId>.json manifest 写点（workflow/runs/ 旧 manifest 面）
// ══════════════════════════════════════════════════════════════
// 域限定：workflow run 域（workflow2 / subagent-workflow / shared）——B14 的
// `<runId>.json` manifest 指 workflow/runs/ 目录内的旧 manifest 面（T1「稳态仅
// 1 文件」）。execution/persistence 的 manifest-store `${runId}.json` 是 subagent
// record 域的 record manifest（subagent-service 消费，保留面——另一域同名词）。
{
  const manifestScope = scanFiles.filter(
    (p) =>
      (p.includes(join(repoRoot, "packages/subagent-core/src/workflow2")) ||
        p.includes(join(repoRoot, "extensions/universal/subagent-workflow")) ||
        p.includes(join(repoRoot, "packages/shared/src"))) &&
      !p.includes(join(repoRoot, "packages/subagent-core/src/execution")),
  );
  assertNoLiteral("B14-03 <runId>.json manifest 写点", [
    String.raw`\$\{runId\}\.json(?!l)`,
    String.raw`writeAtomicFile[^;\n]*runId.*\.json(?!l)`,
  ], { scope: manifestScope });
}

// ══════════════════════════════════════════════════════════════
// 4. 主会话 workflow-record / workflow-state-link 写点
// ══════════════════════════════════════════════════════════════
// [规格冲突消解] workflow-record-entry.ts 本体保留（runtime 禁触面的读侧契约单源：
// classify + v2 类型族，零写点构造器）——见上方写点断言的豁免登记。
{
  // 豁免（读侧兼容锚，非写点）：runtime events-projection（本枝禁触面）的存量条目
  // 分类消费 + session-reader discovery（旧格式发现，B11④ 显式不兼容口径的兼容层）
  // ——写点构造器与 append 族才是 B14 删除面。
  const wrScope = scanFiles.filter(
    (p) =>
      !p.includes(join(repoRoot, "packages/runtime")) &&
      !p.includes(join(repoRoot, "extensions/universal/session-reader")) &&
      // 契约定义文件本体豁免（runtime 读侧消费锚——常量/类型/classify 单源）
      !p.includes(join(repoRoot, "packages/subagent-core/src/orchestration/workflow-record-entry.ts")),
  );
  assertNoLiteral("B14-04 workflow-record 写点", [
    String.raw`WORKFLOW_RECORD_CUSTOM_TYPE\s*=`,
    String.raw`buildWorkflowRecord(Registered|Settled|Interrupted)EntryData`,
    String.raw`appendWorkflowRecord(Registered|Settled|Interrupted)Entry`,
  ], { scope: wrScope });
}
assertNoLiteral("B14-04 workflow-state-link 写点", [
  String.raw`WORKFLOW_STATE_LINK_CUSTOM_TYPE\s*=`,
], { scope: scanFiles.filter(
  (p) => !p.includes(join(repoRoot, "packages/subagent-core/src/orchestration/workflow-record-entry.ts")),
) });

// ══════════════════════════════════════════════════════════════
// 5. orphan-run-reap.json（孤儿对账登记文件）
// ══════════════════════════════════════════════════════════════
assertNoLiteral("B14-05 orphan-run-reap.json", [
  String.raw`orphan-run-reap`,
  String.raw`\breapOrphanRuns\b`,
  String.raw`ORPHAN_REAP_REGISTRY_FILE`,
]);

// ══════════════════════════════════════════════════════════════
// 6. agentcall: 虚拟 ID 通道（白名单域：subagent-core + subagent-workflow +
//    shared 的通道写点构造；renderer/core/ui 的兼容消费面属本枝禁触，不在扫描域）
// ══════════════════════════════════════════════════════════════
{
  // 口径：通道「构造」清零（E23/A15 语义 = 全仓零活跃入口构造 agentcall:）——
  // shared/virtual-session-id 的谓词定义与 barrel 出口是存量消费面的导入兼容
  // （runtime vid 守卫测试消费），不是构造点。断言 = 白名单域内零构造调用字面
  // （模板字面 `agentcall:` 前缀拼接）。
  const scope = scanFiles.filter(
    (p) =>
      p.includes(join(repoRoot, "packages/subagent-core")) ||
      p.includes(join(repoRoot, "extensions/universal/subagent-workflow")),
  );
  assertNoLiteral("B14-06 agentcall: 通道构造", [
    String.raw`agentcall:`,
    String.raw`makeAgentCallVirtualId`,
  ], { scope });
}

// ══════════════════════════════════════════════════════════════
// 7. no-op store.save()（旧 RunStore port 契约：写侧 no-op 派生视图保存）
// ══════════════════════════════════════════════════════════════
assertNoLiteral("B14-07 store.save 调用点", [
  String.raw`\bstore\.save\(run\)`,
  String.raw`deps\.store\.save\(`,
  String.raw`await deps\.store\.save`,
]);
assertNoLiteral("B14-07 RunStore port no-op 契约", [
  String.raw`interface RunStore\b`,
  String.raw`type RunStore\b`,
]);

// ══════════════════════════════════════════════════════════════
// 8. settling / time_limited / DoneReason / agent-retrying 冗余词表
// ══════════════════════════════════════════════════════════════
{
  // 域限定（time_limited 的「workflow run 词表」语义）：
  // - 扫描域 = workflow run 域（subagent-core / subagent-workflow / renderer
  //   workflow-viz / shared/src）——这些域的 time_limited 成员是 run 终局词表成员；
  // - 豁免（非 run 词表域，域外语义）：
  //   · extensions/universal/pending-notifications（本枝禁触）——PendingStatus 的
  //     time_limited 是历史 reason 解析兼容通道；
  //   · base-tool-enhance / goal——bg 通知 reason 与 GoalStatus 是各自独立域词表；
  //   · packages/shared/src/workflow.ts 的 wire 协议词表（WorkflowRunOutcome /
  //     WorkflowDoneReason）——runtime（本枝禁触）派生视图与 renderer 的跨包契约
  //     类型，其 time_limited 成员随 runtime 派生视图消亡（写方已零），收窄归
  //     runtime 禁触面。
  const tlAllow = new Set([join(repoRoot, "packages/shared/src/workflow.ts")]);
  const tlScope = scanFiles.filter(
    (p) =>
      (p.includes(join(repoRoot, "packages/subagent-core")) ||
        p.includes(join(repoRoot, "packages/shared/src")) ||
        p.includes(join(repoRoot, "extensions/universal/subagent-workflow")) ||
        p.includes(join(repoRoot, "packages/renderer/src/components/panel/workflow-viz"))) &&
      !(tlAllow.has(p)),
  );
  assertNoLiteral("B14-08 time_limited 词表成员", [
    String.raw`"time_limited"`,
    String.raw`'time_limited'`,
  ], { scope: tlScope });
}
assertNoLiteral("B14-08 agent-retrying 事件词表", [
  String.raw`"agent-retrying"`,
  String.raw`AgentRetryingEvent`,
]);
// settling 口径限定 workflow run 域（packages/subagent-core + subagent-workflow）——
// runtime/renderer 的 SessionTurnPhase settling 是主会话回合占用态（另一域词表，
// B14 的 settling 指 workflow run state 的 running/settling 暂停迁移词表）。
{
  const wfScope = scanFiles.filter(
    (p) =>
      p.includes(join(repoRoot, "packages/subagent-core")) ||
      p.includes(join(repoRoot, "extensions/universal/subagent-workflow")),
  );
  assertNoLiteral("B14-08 settling 状态词表（workflow run 域）", [
    String.raw`"settling"`,
    String.raw`'settling'`,
  ], { scope: wfScope });
}
assertNoLiteral("B14-08 DoneReason 词表定义", [
  String.raw`type DoneReason\s*=`,
  String.raw`ALL_DONE_REASONS`,
  String.raw`isTerminalDoneReason`,
  String.raw`type RunDoneReason\s*=`,
  String.raw`runSettledOutcomeToDoneReason`,
  String.raw`doneReasonToRunOutcome`,
]);

// ══════════════════════════════════════════════════════════════
// 9. 未接线 packages/shared/src/execution/*（含门禁配置同步清扫）
// ══════════════════════════════════════════════════════════════
assertNoFile("B14-09 shared/execution 目录", "packages/shared/src/execution");
{
  // 六处门禁配置清扫：package.json exports / vitest include / fs-pool 登记 /
  // e2e-map 登记 / s2 工具单源引用 / check-test-extremes 豁免行
  const sharedPkg = readFileSync(join(repoRoot, "packages/shared/package.json"), "utf8");
  if (sharedPkg.includes('"./execution"')) violations.push("B14-09: shared package.json 仍声明 ./execution exports");
  const sharedVitest = readFileSync(join(repoRoot, "packages/shared/vitest.config.ts"), "utf8");
  if (sharedVitest.includes("src/execution")) violations.push("B14-09: shared vitest.config 仍 include src/execution");
  const fsPool = readFileSync(join(repoRoot, "test-guard/integration-fs-pool.json"), "utf8");
  if (fsPool.includes("shared/src/execution")) violations.push("B14-09: integration-fs-pool.json 仍登记 shared/execution");
  const e2eMap = readFileSync(join(repoRoot, "docs/testing/e2e-map.json"), "utf8");
  if (e2eMap.includes("shared/src/execution")) violations.push("B14-09: e2e-map.json 仍登记 shared/execution 资产");
  if (existsSync(join(repoRoot, "scripts/s2-session-entry-diff.mjs"))) {
    // s2 工具白名单单源指向已删文件 = 未同步清扫（工具本体随单源退役删除，负存在断言）
    violations.push("B14-09: s2-session-entry-diff.mjs 未随 baseline 单源退役删除");
  } else {
    notes.push("B14-09: s2-session-entry-diff.mjs 已随 baseline 单源退役删除 ✓");
  }
  const extremes = readFileSync(join(repoRoot, ".githooks/check-test-extremes.mjs"), "utf8");
  if (extremes.includes("shared/src/execution")) violations.push("B14-09: check-test-extremes.mjs 仍登记 shared/execution 豁免");
}
assertNoLiteral("B14-09 shared/execution 生产 import", [
  String.raw`from\s+"[^"]*shared/src/execution`,
  String.raw`@taiji/shared/execution`,
], { scope: scanFiles });

// ══════════════════════════════════════════════════════════════
// 10. 状态机单一化：唯一 WORKFLOW_RUN_MACHINE 定义 + 唯一共享 reduce()
// ══════════════════════════════════════════════════════════════
{
  const machineDefRe = /(?:const|export const)\s+WORKFLOW_RUN_MACHINE\s*[=:]/;
  const machineDefs = [];
  const reduceDefs = [];
  const reduceRe = /export\s+(?:function|const)\s+reduce\s*[(=]/;
  for (const file of scanFiles) {
    let src;
    try { src = readFileSync(file, "utf8"); } catch { continue; }
    const lines = src.split("\n");
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
      if (machineDefRe.test(line) && !/\btype\s+WORKFLOW_RUN_MACHINE\b/.test(line)) machineDefs.push(file);
      if (reduceRe.test(line)) reduceDefs.push(file);
    }
  }
  const uniqMachine = [...new Set(machineDefs.map((p) => relative(repoRoot, p)))];
  const uniqReduce = [...new Set(reduceDefs.map((p) => relative(repoRoot, p)))];
  if (uniqMachine.length !== 1) {
    violations.push(`B14-10 WORKFLOW_RUN_MACHINE 定义不唯一（${uniqMachine.length} 处）：${uniqMachine.join(", ")}`);
  } else {
    notes.push(`B14-10: WORKFLOW_RUN_MACHINE 唯一定义 ✓ ${uniqMachine[0]}`);
  }
  if (uniqReduce.length !== 1) {
    violations.push(`B14-10 共享 reduce() 定义不唯一（${uniqReduce.length} 处）：${uniqReduce.join(", ")}`);
  } else {
    notes.push(`B14-10: 共享 reduce() 唯一定义 ✓ ${uniqReduce[0]}`);
  }
}

// ══════════════════════════════════════════════════════════════
// 11. 四个检查脚本逐个跑绿
// ══════════════════════════════════════════════════════════════
for (const script of [
  "scripts/check-subagent-core-closure.mjs",
  ".githooks/check-workflow-scripts.mjs",
  "scripts/check-record-write-surface.mjs",
  "scripts/validate-e2e-map.mjs",
]) {
  if (!existsSync(join(repoRoot, script))) {
    violations.push(`B14-11 检查脚本缺失: ${script}`);
    continue;
  }
  try {
    const out = execSync(`node ${script}`, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 50_000 });
    notes.push(`B14-11: ${script} ✓ ${out.trim().split("\n").pop()?.slice(0, 80) ?? ""}`);
  } catch (err) {
    violations.push(`B14-11 检查脚本红: ${script} → ${String(err?.stdout ?? err?.message ?? err).slice(0, 300)}`);
  }
}

// ══════════════════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════════════════
console.log(`[b14] 扫描 ${scanFiles.length} 个生产源文件`);
for (const n of notes) console.log(`[b14] ${n}`);
if (violations.length > 0) {
  console.error(`[b14] FAIL：${violations.length} 条残留`);
  for (const v of violations) console.error(`  ✗ ${v}`);
  process.exit(1);
}
console.log("[b14] B14_PASS：架构删除面零残留 + 状态机单一化 + 检查脚本全绿");
