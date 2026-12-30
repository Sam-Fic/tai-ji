/**
 * zcode 引擎用量源（只读 SQL）
 *
 * 为什么必须单独接入：zcode 引擎派发的 subagent 消耗**不落 pi 会话文件**，只在
 * `<dataDir>/engines/zcode/session-db/db.sqlite` 的 `turn_usage` / `tool_usage` 两表里。
 * 不读它 = 「都要记录」漏掉整个 zcode 引擎的消耗。
 *
 * 只读纪律：以 `readonly` 打开数据库，绝不写——该库由 zcode 引擎自己维护，宿主侧
 * 任何写入都可能与引擎的事务竞争。
 */

import type { UsageLedgerMessageRow, UsageLedgerOwnerRow, UsageLedgerRecord, UsageLedgerToolRow } from '@taiji/shared'
import { LEDGER_ROW_VERSION } from '@taiji/shared'
import { getZcodeSessionDbPath } from '@taiji/shared/paths'
import { fkFromString } from './usage-ledger-store.js'
import { toLocalDate } from './usage-session-extractor.js'

/** zcode 表级游标：记录已入账的最大 rowid（表内自增，天然单调）。 */
export interface ZcodeCursors { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  turnUsageRowId: number
  toolUsageRowId: number
}

/** zcode 入账结果。 */
export interface ZcodeIngestResult { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  records: UsageLedgerRecord[]
  cursors: ZcodeCursors
  /** 库缺失/损坏 → true（空源，不上抛：第三方库不在本仓可控范围）。 */
  unavailable: boolean
  skippedRows: number
}

interface StatementLike { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  all(...params: unknown[]): unknown[]
}

interface DatabaseLike { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  prepare(sql: string): StatementLike
  close(): void
}

/** 动态加载 node:sqlite（Node 24 内置；不可用时返回 null 而非崩）。 */
async function openDatabase(path: string): Promise<DatabaseLike | null> {
  try {
    // 字面量 specifier 会被 esbuild CJS 输出剥成裸名 import("sqlite")（Node 动态
    // import 裸名不走内置 fallback）——变量间接规避，同 zcode-subagent-cli reader.ts
    const sqliteModuleId = 'node:sqlite'
    const mod = (await import(sqliteModuleId)) as unknown as {
      DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => DatabaseLike
    }
    if (!mod.DatabaseSync) return null
    return new mod.DatabaseSync(path, { readOnly: true })
  } catch {
    return null
  }
}

interface TurnUsageRow { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  session_id?: unknown
  turn_id?: unknown
  status?: unknown
  started_at?: unknown
  completed_at?: unknown
  duration_ms?: unknown
  input_tokens?: unknown
  output_tokens?: unknown
  reasoning_tokens?: unknown
  cache_read_input_tokens?: unknown
  cache_creation_input_tokens?: unknown
  tool_call_count?: unknown
  tool_error_count?: unknown
  error_type?: unknown
}

interface ToolUsageRow { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  id?: unknown
  session_id?: unknown
  tool_name?: unknown
  status?: unknown
  started_at?: unknown
  completed_at?: unknown
}

/**
 * 非负有限数值归一（F-03：负数/Infinity/1e308 会让聚合溢出成 Infinity → JSON 序列化成
 * null → 前端 fmtCost 抛错整块渲染失败）。越界值按 0 处理并计入不可知，不上抛。
 */
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(v, Number.MAX_SAFE_INTEGER) : 0)
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/** turn_usage 行 → m 型事件；timestamp 缺失/非法或日期无效 → null（计入跳过，不入账）。 */
function turnRowToRecord(
  row: TurnUsageRow & { rid?: unknown },
  rid: number,
  ownerFor: (sessionId: string) => string
): UsageLedgerMessageRow | null {
  const startedAt = row.started_at
  // 契约：源行无 timestamp 不入账（写 0 会伪造成 1970-01-01，30 天窗下不可见）
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null
  const day = toLocalDate(startedAt)
  if (day === null) return null
  const sessionId = str(row.session_id) ?? '(unknown)'
  const record: UsageLedgerMessageRow = {
    v: LEDGER_ROW_VERSION,
    k: `zcode-turn:${rid}`,
    t: 'm',
    ts: startedAt,
    d: day,
    o: ownerFor(sessionId),
    th: 0,
    tc: 0,
    u: {
      i: num(row.input_tokens),
      o: num(row.output_tokens),
      cr: num(row.cache_read_input_tokens),
      cw: num(row.cache_creation_input_tokens),
      r: num(row.reasoning_tokens),
      c: 0,
    },
  }
  const dur = typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms) ? row.duration_ms : null
  if (dur !== null) record.du = dur
  if (num(row.tool_call_count) > 0) record.tw = true
  return record
}

/** tool_usage 行 → t 型事件；timestamp 缺失/非法或日期无效 → null（计入跳过，不入账）。 */
function toolRowToRecord(
  row: ToolUsageRow & { rid?: unknown },
  rid: number,
  ownerFor: (sessionId: string) => string
): UsageLedgerToolRow | null {
  const startedAt = row.started_at
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null
  const day = toLocalDate(startedAt)
  if (day === null) return null
  const sessionId = str(row.session_id) ?? '(unknown)'
  const row2: UsageLedgerToolRow = {
    v: LEDGER_ROW_VERSION,
    k: `zcode-tool:${rid}`,
    t: 't',
    ts: startedAt,
    d: day,
    o: ownerFor(sessionId),
    tn: str(row.tool_name) ?? '(unknown)',
  }
  const endMs = typeof row.completed_at === 'number' && Number.isFinite(row.completed_at) ? row.completed_at : null
  if (endMs !== null) row2.du = Math.max(0, endMs - startedAt)
  const status = str(row.status)
  if (status !== null && status !== 'completed' && status !== 'success') row2.err = true
  return row2
}

/**
 * 从 zcode 库增量读取用量。
 *
 * 归属：zcode 的 turn_usage 没有 provider/model 字段（模型在 dwf_actor 表，需 join），
 * 本实现按 `(unknown)` 诚实回退——「引擎 + 会话」维度可信，模型归属不可信时不猜。
 * 这是设计已登记的口径（zcode 侧模型归属为二期增强）。
 */
export async function ingestZcode(cursors: ZcodeCursors): Promise<ZcodeIngestResult> {
  const dbPath = getZcodeSessionDbPath()
  const db = await openDatabase(dbPath)
  if (!db) return { records: [], cursors, unavailable: true, skippedRows: 0 }

  const records: UsageLedgerRecord[] = []
  let skippedRows = 0
  let turnMax = cursors.turnUsageRowId
  let toolMax = cursors.toolUsageRowId
  /** 归属元数据按 session 聚合（同一 session 一条 g 记录）。 */
  const ownerBySession = new Map<string, UsageLedgerOwnerRow>()

  const ownerFor = (sessionId: string): string => {
    const existing = ownerBySession.get(sessionId)
    if (existing) return existing.ok
    // session_id → 匿名 fk（明文标识不入账本：删会话不留可关联痕迹，案 B 语义）
    const anon = fkFromString(sessionId)
    const ok = `zc:${anon}`
    ownerBySession.set(sessionId, {
      v: LEDGER_ROW_VERSION,
      k: `zc:${anon}:1`,
      t: 'g',
      ok,
      ts: 0,
      p: '(unknown)',
      m: '(unknown)',
      pr: '(unknown)',
      src: 'zcode',
      eng: 'zcode',
      run: null,
    })
    return ok
  }

  try {
    // turn_usage：一次模型调用（含 token 与耗时）
    const turns = db
      .prepare(
        'SELECT rowid AS rid, session_id, turn_id, started_at, duration_ms, input_tokens, output_tokens, ' +
          'reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens, tool_call_count ' +
          'FROM turn_usage WHERE rowid > ? ORDER BY rowid'
      )
      .all(cursors.turnUsageRowId) as Array<TurnUsageRow & { rid?: unknown }>

    for (const row of turns) {
      const rid = num(row.rid)
      turnMax = Math.max(turnMax, rid)
      const record = turnRowToRecord(row, rid, ownerFor)
      if (record === null) {
        skippedRows++
        continue
      }
      records.push(record)
    }

    // tool_usage：一次工具执行
    const tools = db
      .prepare(
        // rowid 必须显式选出（F-01/G3-06：漏选时 row.rid 恒 undefined → 游标永不前进、
        // 键恒为 zcode-tool:0，每次 RPC 全表重读重追加）
        'SELECT rowid AS rid, id, session_id, tool_name, status, started_at, completed_at FROM tool_usage WHERE rowid > ? ORDER BY rowid'
      )
      .all(cursors.toolUsageRowId) as Array<ToolUsageRow & { rid?: unknown }>

    for (const row of tools) {
      const rid = num(row.rid)
      toolMax = Math.max(toolMax, rid)
      const record = toolRowToRecord(row, rid, ownerFor)
      if (record === null) {
        skippedRows++
        continue
      }
      records.push(record)
    }
  } catch {
    // 库损坏/表缺失 → 空源 + unavailable（不上抛，调用方据此计数）
    return { records: [], cursors, unavailable: true, skippedRows }
  } finally {
    try {
      db.close()
    } catch (err) {
      // 已关闭（或引擎已退出关闭）——清理动作失败不改变入账结果，仅记录可观测
      console.error('usage-zcode-source: db.close failed:', err)
    }
  }

  return {
    records: [...ownerBySession.values(), ...records],
    cursors: { turnUsageRowId: turnMax, toolUsageRowId: toolMax },
    unavailable: false,
    skippedRows,
  }
}
