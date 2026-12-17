#!/usr/bin/env node
/**
 * e2e/file-live/excluded-dirs-silent-git-index-dirty.mjs —— 真机 T5（排除目录内变化零帧零重拉；外部 git add 只写 .git/index → 一帧、git 面暂存态翻转、树不重拉 .git 路径）的**仓内薄壳**。
 *
 * 薄壳 / 剧本实体在 .agents（未入 git）：本文件只做参数转发，不承载任何断言。剧本本体 =
 * `.agents/skills/verify-taiji/scenarios/rt-excluded-dirs-silent-git-index-dirty.mjs`（verify-taiji 技能的 scenario 层：后台
 * 起隔离 dev 实例 + faux 装配 + CDP 读 DOM 断言 + 协议通道帧计数 + 收尾按 PID 清理）。把原语
 * 复制进 e2e/ 会造成第六套验证体系（verify-taiji SKILL.md §0 边界），故仓内只留这一层
 * spawnSync 转发壳；`.agents` 未入 git，缺失时本壳明确报错退出，不静默跳过、不伪造标记输出。
 *
 * 用法（realtime-file-refresh acceptance.md T5 行）：
 *   node e2e/file-live/excluded-dirs-silent-git-index-dirty.mjs --repo . --artifacts-dir .run/file-live-artifacts/excluded-dirs-silent-git-index-dirty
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
const SCENARIO = path.join(SKILL_DIR, 'scenarios', 'rt-excluded-dirs-silent-git-index-dirty.mjs')
const RUNNER = path.join(SKILL_DIR, 'scripts', 'run.mjs')

if (!fs.existsSync(SKILL_DIR) || !fs.existsSync(SCENARIO) || !fs.existsSync(RUNNER)) {
  process.stderr.write(
    [
      '[e2e/file-live/excluded-dirs-silent-git-index-dirty] 剧本实体缺失：verify-taiji 技能目录或剧本文件不在位。',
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
  process.stderr.write(`[e2e/file-live/excluded-dirs-silent-git-index-dirty] runner 启动失败：${result.error.message}\n`)
  process.exit(126)
}
process.exit(result.status ?? 1)
