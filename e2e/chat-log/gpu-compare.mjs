#!/usr/bin/env node
/** G1 薄壳：断言实体在 verify-taiji scenario，本文件只转发参数。 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const skill = path.join(repo, '.agents/skills/verify-taiji')
const scenario = path.join(skill, 'scenarios/chat-log-gpu-compare.mjs')
const runner = path.join(skill, 'scripts/run.mjs')
if (!fs.existsSync(scenario) || !fs.existsSync(runner)) {
  process.stderr.write('[e2e/chat-log/gpu-compare] verify-taiji 剧本缺失；恢复 .agents 技能快照后重跑\n')
  process.exit(127)
}
const argv = process.argv.slice(2)
function flag(name) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined
}
const baseline = flag('baseline')
const out = flag('out') ?? flag('collect-baseline')
if (baseline) process.env.TAIJI_VERIFY_GPU_BASELINE = baseline
if (out) process.env.TAIJI_VERIFY_GPU_OUT = out
if (flag('commit')) process.env.TAIJI_VERIFY_GPU_COMMIT = flag('commit')
const passthrough = argv.filter((a, i) => {
  if (['--baseline', '--out', '--collect-baseline', '--commit'].includes(a)) return false
  return i === 0 || !['--baseline', '--out', '--collect-baseline', '--commit'].includes(argv[i - 1])
})
const result = spawnSync(process.execPath, [runner, '--scenario', scenario, ...passthrough], { cwd: repo, stdio: 'inherit', env: process.env })
if (result.error) { process.stderr.write(`[e2e/chat-log/gpu-compare] ${result.error.message}\n`); process.exit(126) }
process.exit(result.status ?? 1)
