#!/usr/bin/env npx tsx
/**
 * F-03 / G2-F01 / G3-06 回归：zcode 表级游标按 rowid 前进（库不变时二次入账新增 0 行）。
 *
 * 造真实 sqlite（node:sqlite 内置），断言「二次入账不重追」——删除 rowid 选择后
 * 游标恒 0，本断言必红。
 */
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-zcode-'))
mkdirSync(join(dir, 'engines', 'zcode', 'session-db'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const dbPath = join(dir, 'engines', 'zcode', 'session-db', 'db.sqlite')
const sqlite = await import('node:sqlite')
const db = new sqlite.DatabaseSync(dbPath)
db.exec(`CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, status TEXT, started_at INTEGER,
  duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
  cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, tool_call_count INTEGER)`)
db.exec(`CREATE TABLE tool_usage (id TEXT, session_id TEXT, tool_name TEXT, status TEXT,
  started_at INTEGER, completed_at INTEGER)`)
const ins1 = db.prepare('INSERT INTO turn_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)')
for (let i = 0; i < 3; i++) ins1.run('s1', `t${i}`, 'completed', 1796100000000 + i, 100, 10, 1, 0, 0, 0, 0)
const ins2 = db.prepare('INSERT INTO tool_usage VALUES (?,?,?,?,?,?)')
for (let i = 0; i < 3; i++) ins2.run(`tc${i}`, 's1', 'read', 'completed', 1796100000000 + i, 1796100000100 + i)
db.close()

const { ingestSync } = await import('../../packages/runtime/src/services/usage/usage-ingest-service.ts')
const storeMod = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

const first = await ingestSync()
const rec1 = (await storeMod.readLedger(undefined)).records
const z1 = rec1.filter((r) => r.t !== 'g' && String(r.k).startsWith('zcode-'))
check('首次入账 6 条 zcode 记录（3 turn + 3 tool）', z1.length === 6, `got ${z1.length}`)
check('记录键互异（按 rowid，不撞 zcode-tool:0）', new Set(z1.map((r) => r.k)).size === 6, `keys=${z1.map((r) => r.k).join(',')}`)

const second = await ingestSync()
const rec2 = (await storeMod.readLedger(undefined)).records
const z2 = rec2.filter((r) => r.t !== 'g' && String(r.k).startsWith('zcode-'))
check('二次入账（库无变化）不新增（游标前进）', z2.length === 6, `got ${z2.length}`)
check('二次入账返回 append=0', second.counters.appended === 0, `appended=${second.counters.appended}`)

console.log(failures === 0 ? 'zcode-rowid-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
