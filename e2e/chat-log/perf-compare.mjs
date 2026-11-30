#!/usr/bin/env node
/**
 * e2e/chat-log/perf-compare.mjs —— 真机 P1（chat-log 性能对照）的**仓内薄壳**。
 *
 * 薄壳 / 剧本实体在 .agents（未入 git）：本文件只做参数转发，不承载任何断言。剧本本体 =
 * `.agents/skills/verify-taiji/scenarios/chat-log-perf-compare.mjs`（verify-taiji 技能的
 * scenario 层，靠技能的 instance / CDP / faux 原语驱动真实 Electron + 真 pi 子进程 +
 * scripts/render-sampling 的扩展版 lib 采样）。把原语复制进 e2e/ 会造成第六套验证体系
 * （verify-taiji SKILL.md §0 边界），故仓内只留这一层 spawnSync 转发壳；`.agents` 未入
 * git，缺失时本壳明确报错退出，不静默跳过、不伪造标记输出。
 *
 * 用法（acceptance.md P1 行）：
 *   node e2e/chat-log/perf-compare.mjs --repo . --baseline docs/chat-log/baseline/perf-before.json --out .run/chat-log-artifacts/perf-after.json
 *
 * 基线采集（改造前，同一扩展版 lib 同口径）：
 *   node e2e/chat-log/perf-compare.mjs --repo . --collect-baseline docs/chat-log/baseline/perf-before.json --delta-mode legacy
 *
 * runner 只认 --repo/--artifacts-dir/--name/--run-id/--timeout-ms/--data-dir/--scenario，
 * --baseline/--out/--collect-baseline/--delta-mode 由本壳译成 env 透给剧本（runner 的
 * 位置参数扫描会把未知 flag 的值当成 scenario 路径，故不能原样转发）。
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
const SCENARIO = path.join(SKILL_DIR, 'scenarios', 'chat-log-perf-compare.mjs')
const RUNNER = path.join(SKILL_DIR, 'scripts', 'run.mjs')

if (!fs.existsSync(SKILL_DIR) || !fs.existsSync(SCENARIO) || !fs.existsSync(RUNNER)) {
  process.stderr.write(
    [
      '[e2e/chat-log/perf-compare] 剧本实体缺失：verify-taiji 技能目录或剧本文件不在位。',
      `  期望路径：${SCENARIO}`,
      '  本壳是薄壳，断言逻辑不住仓内——.agents 是 workspace 级共享实体（未入 git）。',
      '  恢复（ADR-0086 skills-snapshot）：',
      '    git archive refs/skills-snapshot | tar -x -C <workspace 根>',
      '  或从其它 worktree 的 .agents/ 复制实体后重跑。',
    ].join('\n') + '\n',
  )
  process.exit(127)
}

/** 取 flag 值（--flag value 形态；flag 存在于 --flag 后一位且不是另一个 flag）。 */
function flagValue(argv, name) {
  const i = argv.indexOf(`--${name}`)
  if (i === -1) return undefined
  const v = argv[i + 1]
  if (v === undefined || v.startsWith('--')) return undefined
  return v
}

const argv = process.argv.slice(2)

/** 本壳私有 flag → env（剧本经 env 读；runner 不认这些 flag）。 */
const baseline = flagValue(argv, 'baseline')
const out = flagValue(argv, 'out')
const collectBaseline = flagValue(argv, 'collect-baseline')
const deltaMode = flagValue(argv, 'delta-mode')
const commit = flagValue(argv, 'commit')

if (collectBaseline !== undefined) process.env.TAIJI_VERIFY_PERF_OUT = collectBaseline
if (baseline !== undefined) process.env.TAIJI_VERIFY_PERF_BASELINE = baseline
if (out !== undefined) process.env.TAIJI_VERIFY_PERF_OUT = out
if (deltaMode !== undefined) process.env.TAIJI_VERIFY_PERF_DELTA_MODE = deltaMode
if (commit !== undefined) process.env.TAIJI_VERIFY_PERF_COMMIT = commit

/** 其余参数原样转发（--repo / --artifacts-dir / --name / --run-id / --timeout-ms / --keep）。 */
const passthrough = argv.filter((a, i) => {
  if (a === '--baseline' || a === '--out' || a === '--collect-baseline' || a === '--delta-mode' || a === '--commit') return false
  if (i > 0 && ['--baseline', '--out', '--collect-baseline', '--delta-mode', '--commit'].includes(argv[i - 1])) return false
  return true
})

const result = spawnSync(
  process.execPath,
  [RUNNER, '--scenario', SCENARIO, ...passthrough],
  { cwd: REPO_ROOT, stdio: 'inherit' },
)

if (result.error) {
  process.stderr.write(`[e2e/chat-log/perf-compare] runner 启动失败：${result.error.message}\n`)
  process.exit(126)
}
process.exit(result.status ?? 1)
