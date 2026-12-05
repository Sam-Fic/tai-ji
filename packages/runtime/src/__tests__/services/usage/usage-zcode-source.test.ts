/**
 * zcode 引擎用量源单测（B15 探针的细粒度边界 + 合入点审查 AB3 的匿名化回归锚）。
 *
 * fixture：mkdtemp 内按引擎写侧布局建 sqlite 库（只读打开要求真实文件存在）。
 * 禁触真实数据目录：env 注入 TAIJI_AGENT_DATA_DIR 指向 tmp 树。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite'
import { ingestZcode, type ZcodeCursors } from '../../../services/usage/usage-zcode-source.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-zcode-'))
  process.env.TAIJI_AGENT_DATA_DIR = dir
})

afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

interface TurnSeed {
  session_id: string
  turn_id: string
  started_at: number
  duration_ms: number
  input_tokens: number
  output_tokens: number
  reasoning_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  tool_call_count: number
}
interface ToolSeed {
  id: string
  session_id: string
  tool_name: string
  status: string
  started_at: number
  completed_at: number
}

async function seedDb(rows: { turn: TurnSeed[]; tool: ToolSeed[] }): Promise<void> {
  const dbPath = join(dir, 'engines', 'zcode', 'session-db', 'db.sqlite')
  mkdirSync(join(dbPath, '..'), { recursive: true })
  const { DatabaseSync } = (await import('node:sqlite')) as unknown as { DatabaseSync: typeof DatabaseSyncType }
  const db = new DatabaseSync(dbPath)
  db.exec(
    'CREATE TABLE turn_usage (session_id TEXT, turn_id TEXT, started_at REAL, duration_ms REAL,' +
      ' input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,' +
      ' cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, tool_call_count INTEGER)',
  )
  db.exec(
    'CREATE TABLE tool_usage (id TEXT, session_id TEXT, tool_name TEXT, status TEXT,' +
      ' started_at REAL, completed_at REAL)',
  )
  for (const o of rows.turn) {
    db.prepare(
      'INSERT INTO turn_usage (session_id, turn_id, started_at, duration_ms, input_tokens, output_tokens,' +
        ' reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens, tool_call_count)' +
        ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(o.session_id, o.turn_id, o.started_at, o.duration_ms, o.input_tokens, o.output_tokens, o.reasoning_tokens, o.cache_read_input_tokens, o.cache_creation_input_tokens, o.tool_call_count)
  }
  for (const o of rows.tool) {
    db.prepare(
      'INSERT INTO tool_usage (id, session_id, tool_name, status, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(o.id, o.session_id, o.tool_name, o.status, o.started_at, o.completed_at)
  }
  db.close()
}

const ZERO: ZcodeCursors = { turnUsageRowId: 0, toolUsageRowId: 0 }
const turn = (sid: string, input: number) => ({
  session_id: sid,
  turn_id: 't1',
  started_at: 1796100000000,
  duration_ms: 1200,
  input_tokens: input,
  output_tokens: 10,
  reasoning_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  tool_call_count: 0,
})

describe('ingestZcode', () => {
  it('turn/tool 行产出记录，owner 键为匿名哈希（zc:<fk>，非明文 session_id）', async () => {
    await seedDb({
      turn: [turn('sess-abcdef', 400)],
      tool: [{ id: 'c1', session_id: 'sess-abcdef', tool_name: 'bash', status: 'completed', started_at: 1796100000001, completed_at: 1796100000100 }],
    })
    const r = await ingestZcode(ZERO)
    expect(r.unavailable).toBe(false)
    const mRows = r.records.filter((x) => x.t === 'm')
    const tRows = r.records.filter((x) => x.t === 't')
    expect(mRows).toHaveLength(1)
    expect(tRows).toHaveLength(1)
    const gRows = r.records.filter((x) => x.t === 'g')
    expect(gRows).toHaveLength(1)
    const ok = gRows[0].ok
    expect(ok.startsWith('zc:')).toBe(true)
    expect(ok).not.toContain('sess-abcdef')
    expect(r.cursors.turnUsageRowId).toBe(1)
    expect(r.cursors.toolUsageRowId).toBe(1)
  })

  it('游标推进 → 二次调用零增量', async () => {
    await seedDb({ turn: [turn('s', 100)], tool: [] })
    const r1 = await ingestZcode(ZERO)
    expect(r1.records.filter((x) => x.t !== 'g')).toHaveLength(1)
    const r2 = await ingestZcode(r1.cursors)
    expect(r2.records.filter((x) => x.t !== 'g')).toHaveLength(0)
  })

  it('started_at 非法行跳过（skippedRows 计数，不入账不伪 1970）', async () => {
    await seedDb({ turn: [{ ...turn('s', 100), started_at: Number.NaN }, turn('s', 200)], tool: [] })
    const r = await ingestZcode(ZERO)
    expect(r.skippedRows).toBe(1)
    expect(r.records.filter((x) => x.t === 'm')).toHaveLength(1)
  })

  it('库不存在 → unavailable=true 空源（合法缺省，不崩）', async () => {
    const r = await ingestZcode(ZERO)
    expect(r.unavailable).toBe(true)
    expect(r.records).toHaveLength(0)
  })
})
