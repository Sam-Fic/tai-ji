#!/usr/bin/env node
/**
 * e2e/artifact-bench/artifact-comment-receipt-idempotent.mjs —— artifact-comment-receipt-idempotent 的仓内薄壳（spawnSync verify-taiji runner）。
 *
 * 剧本实体 = `.agents/skills/verify-taiji/scenarios/artifact-t1.mjs`（workspace 级共享、未入 git）。
 * `.agents` 缺失时 exit 127 明确报错（不静默跳过、不伪造标记输出）。
 *
 * 用法（acceptance.md T1 行）：
 *   node e2e/artifact-bench/artifact-comment-receipt-idempotent.mjs --repo . --artifacts-dir .run/artifact-bench-artifacts/artifact-comment-receipt-idempotent
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SHELL_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SHELL_DIR, '..', '..')
const SKILL_DIR = path.join(REPO_ROOT, '.agents', 'skills', 'verify-taiji')
const SCENARIO = path.join(SKILL_DIR, 'scenarios', 'artifact-comment-receipt-idempotent.mjs')
const RUNNER = path.join(SKILL_DIR, 'scripts', 'run.mjs')

if (!fs.existsSync(SKILL_DIR) || !fs.existsSync(SCENARIO) || !fs.existsSync(RUNNER)) {
  process.stderr.write(
    [
      '[e2e/artifact-bench/artifact-comment-receipt-idempotent] 剧本实体缺失：verify-taiji 技能目录或剧本文件不在位。',
      `  期望路径：${SCENARIO}`,
      '  恢复（ADR-0086 skills-snapshot）：',
      '    git archive refs/skills-snapshot | tar -x -C <workspace 根>',
    ].join('\n') + '\n',
  )
  process.exit(127)
}

const passthrough = process.argv.slice(2)
const result = spawnSync(process.execPath, [RUNNER, '--scenario', SCENARIO, ...passthrough], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
})
if (result.error) {
  process.stderr.write(`[e2e/artifact-bench/artifact-comment-receipt-idempotent] runner 启动失败：${result.error.message}\n`)
  process.exit(126)
}
process.exit(result.status ?? 1)
