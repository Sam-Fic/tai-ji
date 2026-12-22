#!/usr/bin/env node
/**
 * e2e/model-tiers/b13-settings-section.mjs —— 真机 B13（设置页「模型档位」分区）的**仓内薄壳**。
 *
 * 薄壳 / 剧本实体分层同 e2e/chat-log/switch-back.mjs：本文件只做参数转发，不承载任何断言。
 * 剧本本体 = `.agents/skills/verify-taiji/scenarios/model-tiers-b13-settings-section.mjs`
 * （verify-taiji 技能 scenario 层，靠技能的 instance / CDP / faux 原语驱动真实 Electron 实例）。
 * 剧本实体属探针登记枝（B23）的正式收口对象；本轮为 runner --scenario 内联形态（草稿），
 * 正式 scenarios/ 登记归探针枝。
 *
 * 用法（acceptance.md B13 行）：
 *   node e2e/model-tiers/b13-settings-section.mjs --repo . --artifacts-dir .run/model-tiers-artifacts/b13
 *
 * 断言面（剧本侧承载，acceptance 预期列）：SETTINGS_NAV=modelTiers / GLOBAL_FILE_WRITTEN /
 * STORAGE_NOTE_SHOWN / INVALID_NAME_REJECTED_UI；剧本结束时把全局默认表恢复为空
 * （B10–B17 共用 dev 实例，acceptance 已知风险 5 复位自律）。
 *
 * 退出码原样转发 runner（pass=0 / fail=1 / 剧本缺失 127）。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SHELL_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SHELL_DIR, '..', '..')
const SKILL_DIR = path.join(REPO_ROOT, '.agents', 'skills', 'verify-taiji')
const SCENARIO = path.join(SKILL_DIR, 'scenarios', 'model-tiers-b13-settings-section.mjs')
const RUNNER = path.join(SKILL_DIR, 'scripts', 'run.mjs')

if (!fs.existsSync(SKILL_DIR) || !fs.existsSync(SCENARIO) || !fs.existsSync(RUNNER)) {
  process.stderr.write(
    [
      '[e2e/model-tiers/b13-settings-section] 剧本实体缺失：verify-taiji 技能目录或剧本文件不在位。',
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
  process.stderr.write(`[e2e/model-tiers/b13-settings-section] runner 启动失败：${result.error.message}\n`)
  process.exit(126)
}
process.exit(result.status ?? 1)
