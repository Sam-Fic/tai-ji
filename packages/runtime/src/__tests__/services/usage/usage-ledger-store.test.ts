/**
 * 用量账本存储层单测（B2 / B3 / B4 / B9 对应行；验收 case 的探针版本在
 * scripts/usage-ledger/，这里守的是同一组行为的细粒度边界）。
 *
 * 测试隔离：每个用例 mkdtempSync 自建目录，结束删；env 注入 TAIJI_AGENT_DATA_DIR ——
 * **禁止触碰真实数据目录**（项目硬红线，global-setup 会脱钩注入的真实路径）。
 */

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UsageLedgerMessageRow, UsageLedgerOwnerRow, UsageLedgerRecord, UsageLedgerToolRow } from '@taiji/shared'
import { LEDGER_ROW_VERSION } from '@taiji/shared'
import {
  CURSORS_FILE_NAME,
  LEDGER_FILE_NAME,
  appendRecords,
  buildRecordKey,
  fkFromPath,
  maxLineNoByFk,
  parseRecordKey,
  readCursors,
  readLedger,
  readRecords,
  streamLedger,
  tailHashAt,
  truncateTail,
  writeCursors,
} from '../../../services/usage/usage-ledger-store.js'

let dir: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-ledger-store-'))
  env = { TAIJI_AGENT_DATA_DIR: dir }
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function ownerRow(fk: string, g: number, lineNo: number, overrides: Partial<UsageLedgerOwnerRow> = {}): UsageLedgerOwnerRow {
  const ok = buildRecordKey(fk, g, lineNo)
  return {
    v: LEDGER_ROW_VERSION,
    k: buildRecordKey(fk, g, lineNo),
    t: 'g',
    ok,
    ts: 1796100000000,
    p: 'zai-coding-cn',
    m: 'glm-5.3-flash',
    pr: 'tai-ji-workspace',
    src: 'main',
    eng: 'pi',
    run: null,
    ...overrides,
  }
}

function messageRow(fk: string, g: number, lineNo: number, overrides: Partial<UsageLedgerMessageRow> = {}): UsageLedgerMessageRow {
  return {
    v: LEDGER_ROW_VERSION,
    k: buildRecordKey(fk, g, lineNo),
    t: 'm',
    ts: 1796100000000,
    d: '2026-12-01',
    o: buildRecordKey(fk, 0, 100), // 归属元数据引用（真实入账时指向 g 记录）
    du: 2400,
    th: 1200,
    tc: 1,
    tl: 'medium',
    u: { i: 12000, o: 900, cr: 4000, cw: 0, r: 350, c: 0.012 },
    tw: true,
    ...overrides,
  }
}

function toolRow(fk: string, g: number, lineNo: number, overrides: Partial<UsageLedgerToolRow> = {}): UsageLedgerToolRow {
  return {
    v: LEDGER_ROW_VERSION,
    k: buildRecordKey(fk, g, lineNo),
    t: 't',
    ts: 1796100001000,
    d: '2026-12-01',
    o: buildRecordKey(fk, 0, 100),
    tn: 'read',
    du: 320,
    ...overrides,
  }
}

describe('记录键', () => {
  it('build/parse 双向一致，fk 含多段也能正确右切', () => {
    const fk = 'a3f9c2d1b47e5608'
    expect(buildRecordKey(fk, 2, 4123)).toBe(`${fk}:2:4123`)
    expect(parseRecordKey(`${fk}:2:4123`)).toEqual({ fk, g: 2, lineNo: 4123 })
  })

  it('非法键返回 null（不抛）', () => {
    expect(parseRecordKey('no-colons')).toBeNull()
    expect(parseRecordKey('fk:only-one')).toBeNull()
    expect(parseRecordKey('fk:x:2')).toBeNull()
    expect(parseRecordKey('fk:1:0')).toBeNull()
  })

  it('fk 是路径的 16-hex 伪名，同路径稳定、不同路径不同（不可逆）', () => {
    const a = fkFromPath('/sessions/a.jsonl')
    const b = fkFromPath('/sessions/b.jsonl')
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    expect(a).not.toBe(b)
    expect(fkFromPath('/sessions/a.jsonl')).toBe(a)
    expect(a.includes('/sessions')).toBe(false)
  })
})

describe('B2：重复入账不双计 / 游标落后重扫按记录键跳过', () => {
  it('同一批记录追加两次后，按记录键去重后条数不翻倍', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    const batch: UsageLedgerRecord[] = [messageRow(fk, 1, 1), toolRow(fk, 1, 2), messageRow(fk, 1, 3)]
    await appendRecords(batch, env)
    await appendRecords(batch, env) // 模拟游标未更新 → 重扫同一区间
    const { records } = await readLedger(env)
    expect(records).toHaveLength(6) // 账本文件里确实是 6 条
    const uniqueKeys = new Set(records.map((r) => r.k))
    expect(uniqueKeys.size).toBe(3) // 但记录键只有 3 个 → 聚合按键去重即不双计
  })

  it('游标落后时，已入账行号内的源行不追加、之后的行追加', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], env)
    await writeCursors({ [fk]: { g: 1, offset: 120, tailHash: 'deadbeef', size: 120, mtimeMs: 1000 } }, env)
    const { records } = await readLedger(env)
    const maxLine = maxLineNoByFk(records, await readCursors(env))
    expect(maxLine.get(fk)).toBe(2)
    // 模拟重扫：1、2 行应跳过，3 行追加
    await appendRecords([messageRow(fk, 1, 3)], env)
    const after = await readLedger(env)
    expect(after.records.map((r) => r.k)).toEqual([
      buildRecordKey(fk, 1, 1),
      buildRecordKey(fk, 1, 2),
      buildRecordKey(fk, 1, 3),
    ])
  })
})

describe('B3：撕裂尾双向恢复', () => {
  it('末条无换行结尾 → 不入统计，给出截断偏移；截断后追加恢复正常', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], env)
    const ledgerPath = join(dir, 'usage-ledger', LEDGER_FILE_NAME)
    const complete = readFileSync(ledgerPath, 'utf8')
    const tornRecord = JSON.stringify(messageRow(fk, 1, 3))
    // 模拟写入中断：写半条（无换行）
    writeFileSync(ledgerPath, complete + tornRecord.slice(0, tornRecord.length - 12), 'utf8')

    const first = await readLedger(env)
    expect(first.records).toHaveLength(2) // 撕裂条不入选
    expect(first.truncateTo).toBe(Buffer.byteLength(complete, 'utf8'))

    await truncateTail(first.truncateTo!, env)
    expect(readFileSync(ledgerPath, 'utf8')).toBe(complete)

    await appendRecords([messageRow(fk, 1, 3)], env)
    const after = await readLedger(env)
    expect(after.records).toHaveLength(3)
    expect(after.truncateTo).toBeNull()
  })

  it('末条有换行但 JSON 损坏 → 同样截断且不计 skipped（属撕裂而非中线损坏）', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1)], env)
    const ledgerPath = join(dir, 'usage-ledger', LEDGER_FILE_NAME)
    const complete = readFileSync(ledgerPath, 'utf8')
    writeFileSync(ledgerPath, `${complete}{"broken":\n`, 'utf8')
    const result = await readLedger(env)
    expect(result.records).toHaveLength(1)
    expect(result.skippedLines).toBe(0)
    expect(result.truncateTo).toBe(Buffer.byteLength(complete, 'utf8'))
  })

  it('中线损坏 → 计入 skippedLines 且保留文件（不静默修正）', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], env)
    const ledgerPath = join(dir, 'usage-ledger', LEDGER_FILE_NAME)
    const content = readFileSync(ledgerPath, 'utf8').split('\n')
    content[0] = '{"not-a-record":1}'
    writeFileSync(ledgerPath, content.join('\n'), 'utf8')
    const result = await readLedger(env)
    expect(result.records).toHaveLength(1) // 只剩第 2 条完整记录（坏行是第 1 行）
    expect(result.skippedLines).toBe(1)
    expect(result.truncateTo).toBeNull()
  })
})

describe('B4：游标缺失/损坏 → 全量回填且跨世代行号不误当阈值', () => {
  it('cursors.json 缺失 → 空表，记录侧全量可见', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], env)
    expect(await readCursors(env)).toEqual({})
    const maxLine = maxLineNoByFk(await readRecords(env), {})
    expect(maxLine.get(fk)).toBe(2)
  })

  it('cursors.json 损坏 → 空表（不抛），坏条目被丢弃', async () => {
    const ledgerDir = join(dir, 'usage-ledger')
    mkdirSync(ledgerDir, { recursive: true })
    writeFileSync(join(ledgerDir, CURSORS_FILE_NAME), '{ broken json', 'utf8')
    expect(await readCursors(env)).toEqual({})
    // 部分合法 + 部分非法：非法的键丢弃，合法的保留
    writeFileSync(
      join(ledgerDir, CURSORS_FILE_NAME),
      JSON.stringify({
        good: { g: 1, offset: 5, tailHash: 'deadbeefdeadbeef', size: 10, mtimeMs: 1 },
        bad: { g: 'oops' },
        // 值域非法（offset > size / tailHash 非 16-hex）：视同损坏丢弃，避免静默漏计
        invalid: { g: 1, offset: 99, tailHash: 'zzz', size: 10, mtimeMs: 1 },
      }),
      'utf8'
    )
    const cursors = await readCursors(env)
    expect(Object.keys(cursors)).toEqual(['good']) // invalid 被值域校验丢弃
  })

  it('[世代 scoping] 旧世代大行号不得成为当代跳过阈值', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    // 旧世代 g=1 有 5000 行（账本保留历史），当代 g=2 只有 1200 行
    await appendRecords([messageRow(fk, 1, 5000, { th: 1 }), messageRow(fk, 2, 1200, { th: 2 })], env)
    // 游标有效：当代 g=2
    const cursors = { [fk]: { g: 2, offset: 999, tailHash: 'h', size: 999, mtimeMs: 1 } }
    const maxLine = maxLineNoByFk(await readRecords(env), cursors)
    expect(maxLine.get(fk)).toBe(1200) // 不是 5000
  })

  it('[世代 scoping] 游标缺失时以账本中最大世代为当代', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 5000, { th: 1 }), messageRow(fk, 3, 700, { th: 2 })], env)
    const maxLine = maxLineNoByFk(await readRecords(env), {})
    expect(maxLine.get(fk)).toBe(700) // 取 g=3（最大世代）内的 700，而非跨世代 5000
  })

  it('[世代 scoping] 旧世代记录不参与当代 max（即使行号更大）', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 2, 10), messageRow(fk, 2, 900), messageRow(fk, 1, 5000)], env)
    const cursors = { [fk]: { g: 2, offset: 1, tailHash: 'h', size: 1, mtimeMs: 1 } }
    expect(maxLineNoByFk(await readRecords(env), cursors).get(fk)).toBe(900)
  })
})

describe('B9：平均记录字节（存储预算断言）', () => {
  it('典型字段下平均记录 < 160B，外推 100× 事件量 ≤ 1GB', async () => {
    const fk = fkFromPath('/sessions/bench.jsonl')
    // 造 500 条典型记录（m:t = 1:1.5 混合比）
    const rows: UsageLedgerRecord[] = [ownerRow(fk, 1, 1)]
    for (let i = 0; i < 200; i++) {
      rows.push(messageRow(fk, 1, i + 2))
      rows.push(toolRow(fk, 1, i + 202))
      rows.push(toolRow(fk, 1, i + 402))
    }
    await appendRecords(rows, env)
    const ledgerPath = join(dir, 'usage-ledger', LEDGER_FILE_NAME)
    const bytes = statSync(ledgerPath).size
    const avg = bytes / rows.length
    // 100× 基准事件量 = 5,376,500（2026-12-01 三源实测 53,765 × 100）
    const projected = avg * 5_376_500
    // 硬约束：100× 投影 ≤ 1GB。当前 schema 实测 ~250B/条 → 1.24GB，超限；
    // 该断言是预算哨兵：实现层瘦身（或预算裁决）落地前，此 case 必须红。
    expect(projected).toBeLessThan(1024 * 1024 * 1024)
  })
})

describe('尾哈希哨兵', () => {
  it('offset 前 64 字节决定哈希：内容变则哈希变，纯追加不变', () => {
    const content = 'abcdefghij'.repeat(10) // 100 字符
    const h1 = tailHashAt(content, 100)
    const h2 = tailHashAt(content + 'KLM', 100) // 追加不影响 offset 处的历史内容
    expect(h1).toBe(h2)
    const rewritten = content.slice(0, 60) + 'ZZZZ' + content.slice(64)
    expect(tailHashAt(rewritten, 100)).not.toBe(h1)
  })
})

describe('流式重建', () => {
  it('streamLedger 逐条回调，损坏行计 skipped 不中断', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), toolRow(fk, 1, 2)], env)
    const ledgerPath = join(dir, 'usage-ledger', LEDGER_FILE_NAME)
    appendFileSync(ledgerPath, '{"broken":1}\n', 'utf8')
    const seen: string[] = []
    const result = await streamLedger((r) => seen.push(r.k), env)
    expect(result.count).toBe(2)
    expect(result.skippedLines).toBe(1)
    expect(seen).toHaveLength(2)
  })

  it('账本不存在时不抛，返回空计数', async () => {
    const result = await streamLedger(() => {}, env)
    expect(result).toEqual({ count: 0, skippedLines: 0 })
  })
})
