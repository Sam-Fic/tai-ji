#!/usr/bin/env node
/**
 * e2e/chat-log/export-equiv.mjs —— 真机 R1（chat-log export(log) ≡ 文件重放）的**仓内薄壳**。
 *
 * 薄壳 / 剧本实体在 .agents（未入 git）：本文件只做参数转发，不承载任何断言。剧本本体 =
 * `.agents/skills/verify-taiji/scenarios/chat-log-export-equiv.mjs`（verify-taiji 技能的
 * scenario 层，靠技能的 instance / CDP / faux 原语驱动真实 Electron + 真 pi 子进程，并经
 * jiti 从仓库 TS 源码加载 fold / apply-entry 两条 SSOT 派生）。
 * 把原语复制进 e2e/ 会造成第六套验证体系（verify-taiji SKILL.md §0 边界），故仓内只留
 * 这一层 spawnSync 转发壳；`.agents` 未入 git，缺失时本壳明确报错退出，不静默跳过、
 * 不伪造标记输出。
 *
 * 用法（acceptance.md R1 行）：
 *   env -u TAIJI_AGENT_SUBAGENT node e2e/chat-log/export-equiv.mjs --repo . --artifacts-dir .run/chat-log-artifacts/export-equiv
 *
 * 退出码原样转发 runner（pass=0 / degraded=0 / fail=1）；runner 侧 verdict.json 与
 * summary.jsonl 镜像落 --artifacts-dir 根（verify-taiji SKILL.md §7 节点契约）。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SHELL_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SHELL_DIR, '..', '..')
const SKILL_DIR = path.join(REPO_ROOT, '.agents', 'skills', 'verify-taiji')
const SCENARIO = path.join(SKILL_DIR, 'scenarios', 'chat-log-export-equiv.mjs')
const RUNNER = path.join(SKILL_DIR, 'scripts', 'run.mjs')

if (!fs.existsSync(SKILL_DIR) || !fs.existsSync(SCENARIO) || !fs.existsSync(RUNNER)) {
  process.stderr.write(
    [
      '[e2e/chat-log/export-equiv] 剧本实体缺失：verify-taiji 技能目录或剧本文件不在位。',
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
  process.stderr.write(`[e2e/chat-log/export-equiv] runner 启动失败：${result.error.message}\n`)
  process.exit(126)
}
process.exit(result.status ?? 1)
