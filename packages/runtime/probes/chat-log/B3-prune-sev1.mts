import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'chat-log-seed-fifo-'))
try {
  const sessions = join(root, 'agent', 'sessions', 'proj')
  mkdirSync(sessions, { recursive: true })
  const fifo = join(sessions, '2026-01-01T00-00-00-000Z_probe.jsonl')
  const made = spawnSync('mkfifo', [fifo])
  assert.equal(made.status, 0, made.stderr?.toString())
  const code = `
import { PiSessionStore } from './src/infra/pi/session-store.ts'
import { SessionHistoryReader } from './src/services/session/history-reader.ts'
const reader = new SessionHistoryReader({ pm:{ getClient:()=>undefined }, sessionStore:new PiSessionStore(), scanner:{ scanTurnBoundariesForward(){}, verifyTurnBoundaries(){} } })
console.log('BEFORE_SEED_READ')
const result = await reader.readSeedEntries('probe')
console.log('AFTER_SEED_READ')
if (result.entries.length !== 0) throw new Error('FIFO must not produce seed entries')
`
  // 2s 仅为测试基建防止变异体永久挂起；生产读取路径没有超时或判死机制（ADR-0190）。
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: process.cwd(), env: { ...process.env, TAIJI_AGENT_DATA_DIR: root }, encoding: 'utf8', timeout: 2000,
  })
  const evidence = { status: child.status, stdout: child.stdout, stderr: child.stderr, signal: child.signal }
  try {
    assert.equal(child.status, 0, 'seed read must finish without opening the FIFO')
    assert.match(child.stdout, /BEFORE_SEED_READ[\s\S]*AFTER_SEED_READ/)
    assert.match(child.stderr, /non-regular session file skipped/)
    console.log('OK:', JSON.stringify(evidence))
  } catch (err) {
    console.error('FAIL:', JSON.stringify(evidence), String(err))
    process.exitCode = 1
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
