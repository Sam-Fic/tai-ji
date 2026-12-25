#!/usr/bin/env node
/**
 * e2e/model-tiers/b10-composer-popover.mjs —— 真机 B10（composer 档位入口与 popover）的**仓内薄壳**。
 *
 * 薄壳 / 剧本实体分工同 e2e/chat-log/switch-back.mjs：本文件只做参数转发，不承载任何断言。
 * 剧本本体 = `.agents/skills/verify-taiji/scenarios/model-tiers-b10-composer-popover.mjs`
 * （verify-taiji 技能 scenarios/ 层，草稿形态；正式登记归探针枝收口）。技能目录未入 git，
 * 缺失时本壳明确报错退出（127），不静默跳过、不伪造标记输出。
 *
 * 用法（acceptance.md B10 行）：
 *   node e2e/model-tiers/b10-composer-popover.mjs --repo . --artifacts-dir .run/model-tiers-artifacts/b10
 *
 * 退出码原样转发 runner（pass=0 / degraded=0 / fail=1；缺剧本 127）。
 * 退出标记（acceptance contains）：TIER_BUTTON_IN_BAR / TIER_POPOVER_STRUCTURE /
 * SOURCE_BADGE=session / OVERRIDE_FILE_WRITTEN / SAVED_FLASH。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SHELL_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SHELL_DIR, '..', '..')
const SKILL_DIR = path.join(REPO_ROOT, '.agents', 'skills', 'verify-taiji')
const SCENARIO = path.join(SKILL_DIR, 'scenarios', 'model-tiers-b10-composer-popover.mjs')
const RUNNER = path.join(SKILL_DIR, 'scripts', 'run.mjs')

if (!fs.existsSync(SKILL_DIR) || !fs.existsSync(SCENARIO) || !fs.existsSync(RUNNER)) {
  process.stderr.write(
    [
      '[e2e/model-tiers/b10] 剧本实体缺失：verify-taiji 技能目录或剧本文件不在位。',
      `  期望路径：${SCENARIO}`,
      '  本壳是薄壳，断言逻辑不住仓内——.agents 是 workspace 级共享实体（未入 git）。',
      '  恢复（ADR-0086 skills-snapshot）：',
      '    git archive refs/skills-snapshot | tar -x -C <workspace 根>',
      '  或从其它 worktree 的 .agents/ 复制实体后重跑。',
    ].join('\n') + '\n',
  )
  process.exit(127)
}

const passthrough = process.argv.slice(2)
const result = spawnSync(
  process.execPath,
  [RUNNER, '--scenario', SCENARIO, ...passthrough],
  { cwd: REPO_ROOT, stdio: 'inherit' },
)

if (result.error) {
  process.stderr.write(`[e2e/model-tiers/b10] runner 启动失败：${result.error.message}\n`)
  process.exit(126)
}
process.exit(result.status ?? 1)
