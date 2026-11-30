#!/usr/bin/env node
/** G3 薄壳：断言实体在 verify-taiji scenario，本文件只转发 runner 参数。 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const skill = path.join(repo, '.agents/skills/verify-taiji')
const scenario = path.join(skill, 'scenarios/chat-log-offscreen-turns.mjs')
const runner = path.join(skill, 'scripts/run.mjs')
if (!fs.existsSync(scenario) || !fs.existsSync(runner)) {
  process.stderr.write('[e2e/chat-log/offscreen-turns] verify-taiji 剧本缺失；恢复 .agents 技能快照后重跑\n')
  process.exit(127)
}
const result = spawnSync(process.execPath, [runner, '--scenario', scenario, ...process.argv.slice(2)], { cwd: repo, stdio: 'inherit', env: process.env })
if (result.error) { process.stderr.write(`[e2e/chat-log/offscreen-turns] ${result.error.message}\n`); process.exit(126) }
process.exit(result.status ?? 1)
