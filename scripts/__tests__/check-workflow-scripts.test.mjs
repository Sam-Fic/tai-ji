// scripts/__tests__/check-workflow-scripts.test.mjs
//
// workflow 脚本门禁（.githooks/check-workflow-scripts.mjs，gate D-L pre-commit
// 位）的 fixture 单测：脚本原位运行（真实位置，TS 源从真实仓库 node_modules
// 解析），--root 注入 tmp fixture 树（mkdtemp 自建自删，同 scripts/__tests__
// 既有惯例）。锁定行为：
//   R1 真仓当前产物恒绿（6 个 workflow2 脚本 exit 0——红灯基线回归保护）
//   R2 本地相对 require 产物 → exit 1 + 输出含 ruleId 与行号
//   R3 非 .js 物种（.cjs 内核 / .bak）不入扫描，不误红
//   R4 语法破碎产物不红（零否决权契约：parsed:false 合法、解析器不抛）
//   R5 合法产物 + .agents 缺席共存 → exit 0 + SKIPPED 降级输出可见
//
// [cleanup-legacy] 语义迁移说明：旧方言 lintScript / analyzeWorkflowScript /
// parseWorkflowDag 与 `_shared/*.cjs` 方言段已随旧引擎整体退役（branch-cleanup-legacy
// B13/B14 验收裁决，方言 R-A..RG 门禁消费点在生产源码中列入负向组禁止回潮）。
// 检查器改写为 workflow2 单源静态契约（骨架解析零否决权 + 零本地 require 闭包
// 红线），本 fixture 同步改锁新契约——「违规检出 / 范围口径 / 恒绿保护」的测试
// 语义逐条对位迁移，非断言弱化。
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO_ROOT, ".githooks", "check-workflow-scripts.mjs");

function makeTree(files) {
  const dir = mkdtempSync(join(tmpdir(), "wf-scripts-guard-"));
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function run(rootArg) {
  return spawnSync(process.execPath, [SCRIPT, "--root", rootArg], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

const LOCAL_REQUIRE_BAD =
  'const helper = require("./helper.js");\nawait agent({ prompt: "x", description: "d" });\n';
const KERNEL_CJS = 'module.exports = { collectMembers(tasks, label) { return []; } };\n';
const GOOD = 'await agent({ prompt: "x", description: "d" });\n';
const PARSE_BROKEN = 'await agent({ prompt: "x" });\nconst = broken;\n';

describe("check-workflow-scripts", () => {
  it("R1 真仓当前产物恒绿（6 个 workflow2 脚本 exit 0）", () => {
    const r = run(REPO_ROOT);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK");
    // 口径计数：2 core 产物（batch.js / review-fix-loop.js）+ 4 .agents 产物
    // （dev-merge-gates / merge / pr-lifecycle / wait-until）；.bak 产物不入扫
    expect(r.stdout).toMatch(/扫描 6 个脚本（workflow2 骨架 \+ 闭包契约）/);
    // 真仓 worktree 的 .agents 经 symlink 物化，不应出现缺席降级
    expect(r.stdout).not.toContain("SKIPPED");
  });

  it("R2 本地相对 require 产物 → exit 1，输出含 ruleId 与行号", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/bad.js": LOCAL_REQUIRE_BAD });
    try {
      const r = run(dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("local-require");
      expect(r.stderr).toMatch(/L\d+/);
      expect(r.stderr).toContain("bad.js");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R3 非 .js 物种不入扫描（.cjs 内核 / .bak 产物不误红）", () => {
    const dir = makeTree({
      "packages/subagent-core/workflows/legacy-utils.cjs":
        'const x = require("./other.cjs");\nmodule.exports = { x };\n',
      // .bak 后缀不在扫描扩展名内，且含违规形态也不红（物种过滤优先于内容）
      "packages/subagent-core/workflows/old.js.bak": LOCAL_REQUIRE_BAD,
    });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("OK");
      expect(r.stdout).toMatch(/扫描 0 个脚本/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R4 语法破碎产物不红（零否决权契约：parsed:false 合法，解析器不抛）", () => {
    const dir = makeTree({ "packages/subagent-core/workflows/broken.js": PARSE_BROKEN });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("OK");
      expect(r.stdout).toMatch(/扫描 1 个脚本/);
      // 未抛异常 = skeleton-threw 违规未触发；解析失败以 parsed:false + 具名
      // parseError 表达（零否决权契约，失败产物交由运行时 / 构建器裁决）
      expect(r.stderr).not.toContain("skeleton-threw");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("R5 合法产物 + .agents 缺席共存 → exit 0 + SKIPPED 降级输出可见", () => {
    const dir = makeTree({
      "packages/subagent-core/workflows/good.js": GOOD,
      // .cjs 内核与全规则目标同树共存但不入扫描（两物种口径）
      "packages/subagent-core/workflows/legacy-utils.cjs": KERNEL_CJS,
    });
    try {
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/扫描 1 个脚本/);
      // tmp fixture 树无 .agents/workflows → 缺席降级必须出声（ADR-0086）
      expect(r.stdout).toContain("SKIPPED .agents/workflows");
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
});
