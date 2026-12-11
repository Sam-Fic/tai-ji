#!/usr/bin/env node
/**
 * chat-log filelog-runtime F-N1：尾读预算与重同步延迟的仓内薄壳。
 *
 * 剧本实体住 workspace 级 verify-taiji scenario；本文件只转发参数并译出私有 flag。
 * 用法：
 *   node e2e/chat-log/tail-read-budget.mjs --repo . --artifacts-dir .run/chat-log-filelog-artifacts/tail-read-budget
 * 基线采集（任何尾读代码改动前）：
 *   node e2e/chat-log/tail-read-budget.mjs --repo . --collect-baseline docs/chat-log-filelog/baseline/resync-before.json --artifacts-dir .run/tree-plant/chat-log-filelog/exec/filelog-runtime-baseline
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SHELL_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SHELL_DIR, '..', '..')
const SKILL_DIR = path.join(REPO_ROOT, '.agents', 'skills', 'verify-taiji')
const SCENARIO = path.join(SKILL_DIR, 'scenarios', 'chat-log-tail-read-budget.mjs')
const RUNNER = path.join(SKILL_DIR, 'scripts', 'run.mjs')

if (!fs.existsSync(SKILL_DIR) || !fs.existsSync(SCENARIO) || !fs.existsSync(RUNNER)) {
  process.stderr.write([
    '[e2e/chat-log/tail-read-budget] 剧本实体缺失：verify-taiji 技能目录或剧本文件不在位。',
    `  期望路径：${SCENARIO}`,
    '  恢复：git archive refs/skills-snapshot | tar -x -C <workspace 根>',
  ].join('\n') + '\n')
  process.exit(127)
}

function flagValue(argv, name) {
  const index = argv.indexOf(`--${name}`)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

const argv = process.argv.slice(2)
const baseline = flagValue(argv, 'baseline')
const out = flagValue(argv, 'out')
const collectBaseline = flagValue(argv, 'collect-baseline')
const artifactsDir = flagValue(argv, 'artifacts-dir')
const resolvedOut = out ?? (artifactsDir !== undefined ? path.resolve(artifactsDir, 'resync-after.json') : undefined)

if (baseline !== undefined) process.env.TAIJI_VERIFY_TAIL_READ_BASELINE = baseline
if (collectBaseline !== undefined) process.env.TAIJI_VERIFY_TAIL_READ_BASELINE_OUT = collectBaseline
if (resolvedOut !== undefined) process.env.TAIJI_VERIFY_TAIL_READ_OUT = resolvedOut

const privateFlags = new Set(['--baseline', '--out', '--collect-baseline'])
const passthrough = argv.filter((value, index) =>
  !privateFlags.has(value) && (index === 0 || !privateFlags.has(argv[index - 1])),
)

const result = spawnSync(process.execPath, [RUNNER, '--scenario', SCENARIO, ...passthrough], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
})

if (result.error) {
  process.stderr.write(`[e2e/chat-log/tail-read-budget] runner 启动失败：${result.error.message}\n`)
  process.exit(126)
}
process.exit(result.status ?? 1)
