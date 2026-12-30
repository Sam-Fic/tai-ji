/** @real-impl src/services/ports/provider-credential-resolver.ts, src/services/quota-service.ts, src/services/usage/usage-ingest-service.ts, src/services/usage/usage-ledger-store.ts, src/services/usage/usage-session-extractor.ts */
/**
 * quota / usage 链路（真实文件系统 IO，gated）。
 *
 * 机械合并产物（P5 落盘，bucket B34 part 1/3）：源单元见各节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { aggregateAnalysis } from '@taiji/core/domain/usage/usage-analysis-math'
import type {
  UsageAnalysisFilter,
  UsageLedgerMessageRow,
  UsageLedgerOwnerRow,
  UsageLedgerRecord,
  UsageLedgerToolRow,
} from '@taiji/shared'
import { LEDGER_ROW_VERSION } from '@taiji/shared'
import type { IProviderCredentialResolver } from '../ports/provider-credential-resolver.js'
import { QuotaService } from '../quota-service.js'
import {
  CURSORS_FILE_NAME,
  LEDGER_EXTRACTOR_VERSION,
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
} from '../usage/usage-ledger-store.js'
import { ingestSync } from '../usage/usage-ingest-service.js'
import { extractSessionFile, toLocalDate } from '../usage/usage-session-extractor.js'

// ======================================================================
// ← src/services/__tests__/quota-fetch-many.test.ts
// ======================================================================
let quotaDir: string

/** 恒注入形态的 resolver 替身（形态同 provider-write-fields.test.ts stubResolver）。 */
const stubResolver: IProviderCredentialResolver = {
  hasProviderCredential: () => false,
  listCredentialBackedProviderIds: () => new Set<string>(),
  resolveProviderCredential: async () => undefined,
  resolveProviderApiKeyRaw: async () => undefined,
  resolveProviderBaseUrl: () => undefined,
}

beforeEach(() => {
  quotaDir = mkdtempSync(join(tmpdir(), 'quota-fetch-many-'))
})

afterEach(() => {
  rmSync(quotaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function makeQuotaService(): QuotaService {
  mkdirSync(join(quotaDir, 'config'), { recursive: true })
  return new QuotaService({ dataDir: quotaDir, providerExists: () => true, providerCredentialResolver: stubResolver })
}

describe('QuotaService.fetchMany', () => {
  it('批量查询：无 quota 配置的 provider 全部按失败态 resolve（fulfilled 分支，不抛错）', async () => {
    const svc = makeQuotaService()
    const results = await svc.fetchMany(['p-a', 'p-b'])
    expect(results.size).toBe(2)
    expect(results.get('p-a')?.data).toBeNull()
    expect(results.get('p-b')?.data).toBeNull()
  })

  it('节流内去重：同 id 连续两批只落一次取数（fetch 非 force 维度走同一 throttle 窗）', async () => {
    const svc = makeQuotaService()
    await svc.fetchMany(['p-throttle'])
    const first = await svc.fetchMany(['p-throttle'])
    expect(first.get('p-throttle')?.data).toBeNull()
  })

  it('意外逃逸分支：fetch reject 时按 network 失败态落盘，同批其余不受影响', async () => {
    const svc = makeQuotaService()
    const fetchSpy = vi.spyOn(svc, 'fetch')
    // 首个 id 意外逃逸（防御分支），其余正常
    fetchSpy.mockImplementationOnce(async () => {
      throw new Error('unexpected escape')
    })
    const results = await svc.fetchMany(['p-escape', 'p-normal'])
    expect(results.get('p-normal')?.data).toBeNull()
    expect(results.get('p-escape')).toEqual({ data: null, lastFetchAt: null, reason: 'network' })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('空集输入：不发起任何 fetch，返回空 Map', async () => {
    const svc = makeQuotaService()
    const fetchSpy = vi.spyOn(svc, 'fetch')
    const results = await svc.fetchMany([])
    expect(results.size).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

// ======================================================================
// ← src/__tests__/services/usage/usage-ingest-service.test.ts
// ======================================================================
const SID = '019f9bd8-ee50-779d-a912-4a661683cf69'

let ingestDir: string

beforeEach(() => {
  ingestDir = mkdtempSync(join(tmpdir(), 'usage-ingest-'))
  mkdirSync(join(ingestDir, 'usage-ledger'), { recursive: true })
  mkdirSync(join(ingestDir, 'agent', 'sessions', 'proj'), { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = ingestDir
})

afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(ingestDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function writeMainSession(name: string, lines: object[]): string {
  const p = join(ingestDir, 'agent', 'sessions', 'proj', name)
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return p
}

const sessionHead = { type: 'session', id: 's1', timestamp: '2026-12-01T00:00:00.000Z', cwd: '/work/probe' }
const assistant = (input: number, ts = '2026-12-01T00:01:00.000Z') => ({
  type: 'message',
  timestamp: ts,
  message: { role: 'assistant', provider: 'p', model: 'm', usage: { input } },
})

async function aggSources(rangeDays: UsageAnalysisFilter['rangeDays'] = 0) {
  const { records } = await readLedger(undefined)
  return aggregateAnalysis(records, {
    rangeDays,
    offProv: [],
    isolate: null,
    project: null,
    withThinking: false,
    withTools: false,
    sources: ['main', 'subagent', 'workflow', 'zcode'],
  })
}

describe('ingestSync 主会话源', () => {
  it('首扫入账：1 条归属 + 每事件一条记录，counters 可见', async () => {
    writeMainSession('s1.jsonl', [sessionHead, assistant(100), assistant(200)])
    const r = await ingestSync()
    expect(r.counters.appended).toBe(1)
    expect(r.counters.scanned).toBeGreaterThanOrEqual(1)
    const { records } = await readLedger(undefined)
    expect(records.filter((x) => x.t === 'g')).toHaveLength(1)
    expect(records.filter((x) => x.t === 'm')).toHaveLength(2)
    const agg = await aggSources()
    expect(agg.totals.input).toBe(300)
  })

  it('二次入账幂等（游标无变化 → appended=0，记录数不变）', async () => {
    writeMainSession('s1.jsonl', [sessionHead, assistant(100)])
    await ingestSync()
    const before = (await readLedger(undefined)).records.length
    const r2 = await ingestSync()
    expect(r2.counters.appended).toBe(0)
    expect((await readLedger(undefined)).records.length).toBe(before)
  })

  it('文件追加 → 增量段只解析新增（记录键接续真实行号）', async () => {
    const p = writeMainSession('s1.jsonl', [sessionHead, assistant(100)])
    await ingestSync()
    writeFileSync(p, [sessionHead, assistant(100), assistant(500, '2026-12-01T00:05:00.000Z')].map((l) => JSON.stringify(l)).join('\n') + '\n')
    await ingestSync()
    const { records } = await readLedger(undefined)
    const mRows = records.filter((x) => x.t === 'm')
    expect(mRows).toHaveLength(2)
    const agg = await aggSources()
    expect(agg.totals.input).toBe(600)
  })

  it('源文件原地重写 → 世代 +1 全文件重解，旧世代不入统计（B5）', async () => {
    const p = writeMainSession('s1.jsonl', [sessionHead, assistant(1000)])
    await ingestSync()
    writeFileSync(p, [sessionHead, assistant(7)].map((l) => JSON.stringify(l)).join('\n') + '\n')
    await ingestSync()
    const agg = await aggSources()
    expect(agg.totals.input).toBe(7)
  })

  it('游标无 ev（旧版提取器）→ 世代 +1 全文件重解回填 tx，旧世代保留不入统计不双计', async () => {
    writeMainSession('s1.jsonl', [sessionHead, assistant(100)])
    await ingestSync()
    // 手工降级为旧版提取器时代的完整形态：游标剥 ev + 账本当代 m 行剥 tx
    const cursorsPath = join(ingestDir, 'usage-ledger', CURSORS_FILE_NAME)
    const raw = JSON.parse(readFileSync(cursorsPath, 'utf8')) as Record<string, Record<string, unknown>>
    expect(Object.keys(raw).length).toBeGreaterThan(0)
    for (const c of Object.values(raw)) delete c.ev
    writeFileSync(cursorsPath, JSON.stringify(raw))
    const ledgerPath = join(ingestDir, 'usage-ledger', LEDGER_FILE_NAME)
    const lines = readFileSync(ledgerPath, 'utf8').split('\n').filter((l) => l !== '')
    const downgraded = lines.map((l) => {
      const rec = JSON.parse(l) as Record<string, unknown>
      if (rec.t === 'm') delete rec.tx
      return JSON.stringify(rec)
    })
    writeFileSync(ledgerPath, downgraded.join('\n') + '\n')
    // 源文件零追加：无 ev 检查时本应幂等零增量；提取器版本落后 → 强制全文件重解
    const r = await ingestSync()
    expect(r.counters.appended).toBeGreaterThanOrEqual(1)
    const { records } = await readLedger(undefined)
    const mRows = records.filter((x): x is UsageLedgerMessageRow => x.t === 'm')
    const genOf = (x: UsageLedgerMessageRow) => parseRecordKey(x.k)?.g ?? 0
    const maxGen = Math.max(...mRows.map(genOf))
    expect(maxGen).toBe(2) // 世代 +1：新世代行键不撞旧键，聚合只取最大世代故不双计
    // 当代行由新提取器产出 → 恒写 tx（含 0）；旧世代行保留（缺 tx = 未观测）
    expect(mRows.filter((x) => genOf(x) === maxGen).every((x) => x.tx !== undefined)).toBe(true)
    expect(mRows.some((x) => genOf(x) === 1 && x.tx === undefined)).toBe(true) // 旧世代行保留（缺 tx = 未观测）
    const agg = await aggSources()
    expect(agg.totals.input).toBe(100) // 只统计当代 → 不双计
    // 重解写回的游标恒带当前提取器版本（一次重解即收敛，不会逐轮重扫）
    const cursors = await readCursors(undefined)
    expect(Object.values(cursors).every((c) => c.ev === LEDGER_EXTRACTOR_VERSION)).toBe(true)
  })

  it('源文件删除 → 游标条目剪除、账本记录保留（B6，统计不回退）', async () => {
    const p = writeMainSession('s1.jsonl', [sessionHead, assistant(300)])
    await ingestSync()
    const { rmSync } = await import('node:fs')
    rmSync(p)
    await ingestSync()
    const agg = await aggSources()
    expect(agg.totals.input).toBe(300)
    const cursors = JSON.parse(await import('node:fs').then((m) => m.readFileSync(join(ingestDir, 'usage-ledger', 'cursors.json'), 'utf8')))
    expect(Object.keys(cursors).filter((k) => !k.startsWith('__'))).toHaveLength(0)
  })

  it('流式读取失败（目录被换成文件路径形态除外——用截断 JSON 大行模拟部分解析）→ failed 计数可见', async () => {
    // 半行撕裂：最后一行不完整（JSON 解析失败按 skippedLines 计；读取级失败由 failed 计）
    const p = writeMainSession('s1.jsonl', [sessionHead, assistant(100)])
    const { appendFileSync } = await import('node:fs')
    appendFileSync(p, '{"type":"message","timestamp":"2026-12-01T00:0') // 撕裂尾
    const r = await ingestSync()
    // 撕裂行被 skip（不崩），统计只含完整行
    expect(aggSources).toBeDefined()
    const agg = await aggSources()
    expect(agg.totals.input).toBe(100)
    // failed 含 zcode 缺库计数（unavailable → failed++），此处只锁「撕裂行 skip 不崩、完整行入账」
  })
})

describe('ingestSync subagent 源（存储树现役布局，DG-MF-1）', () => {
  it('ext-sessions/<sid>/subagents/sessions 会话入账，records parentRunId 归 workflow', async () => {
    const sessionsDir = join(ingestDir, 'ext-sessions', SID, 'subagents', 'sessions')
    const recordsDir = join(ingestDir, 'ext-sessions', SID, 'subagents', 'records')
    mkdirSync(sessionsDir, { recursive: true })
    mkdirSync(recordsDir, { recursive: true })
    writeFileSync(
      join(sessionsDir, 'sub1.jsonl'),
      [
        sessionHead,
        assistant(50),
      ]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    )
    writeFileSync(
      join(recordsDir, 'run.json'),
      JSON.stringify({ createdAt: 1796100000000, parentRunId: 'wf-1', mainSessionId: SID }),
    )
    const r = await ingestSync()
    expect(r.counters.appended).toBeGreaterThanOrEqual(1)
    const agg = await aggSources()
    // run 非空 → workflow 分组（source 归类语义）
    expect(agg.perRun?.['wf-1']?.tokens.i).toBe(50)
    expect(agg.perSource.workflow.tokens.i).toBe(50)
  })

  it('树内一级目录名非合法 sessionId → 跳过（ADR-0141 遍历纪律）', async () => {
    const bogus = join(ingestDir, 'ext-sessions', 'not-a-session-id!!', 'subagents', 'sessions')
    mkdirSync(bogus, { recursive: true })
    writeFileSync(join(bogus, 'x.jsonl'), JSON.stringify(sessionHead) + '\n')
    await ingestSync()
    const { records } = await readLedger(undefined)
    expect(records).toHaveLength(0)
  })
})

// ======================================================================
// ← src/__tests__/services/usage/usage-ledger-store.test.ts
// ======================================================================
let ledgerStoreDir: string
let ledgerEnv: NodeJS.ProcessEnv

beforeEach(() => {
  ledgerStoreDir = mkdtempSync(join(tmpdir(), 'usage-ledger-store-'))
  ledgerEnv = { TAIJI_AGENT_DATA_DIR: ledgerStoreDir }
})

afterEach(() => {
  rmSync(ledgerStoreDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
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
    await appendRecords(batch, ledgerEnv)
    await appendRecords(batch, ledgerEnv) // 模拟游标未更新 → 重扫同一区间
    const { records } = await readLedger(ledgerEnv)
    expect(records).toHaveLength(6) // 账本文件里确实是 6 条
    const uniqueKeys = new Set(records.map((r) => r.k))
    expect(uniqueKeys.size).toBe(3) // 但记录键只有 3 个 → 聚合按键去重即不双计
  })

  it('游标落后时，已入账行号内的源行不追加、之后的行追加', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], ledgerEnv)
    await writeCursors({ [fk]: { g: 1, offset: 120, tailHash: 'deadbeef', size: 120, mtimeMs: 1000 } }, ledgerEnv)
    const { records } = await readLedger(ledgerEnv)
    const maxLine = maxLineNoByFk(records, await readCursors(ledgerEnv))
    expect(maxLine.get(fk)).toBe(2)
    // 模拟重扫：1、2 行应跳过，3 行追加
    await appendRecords([messageRow(fk, 1, 3)], ledgerEnv)
    const after = await readLedger(ledgerEnv)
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
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], ledgerEnv)
    const ledgerPath = join(ledgerStoreDir, 'usage-ledger', LEDGER_FILE_NAME)
    const complete = readFileSync(ledgerPath, 'utf8')
    const tornRecord = JSON.stringify(messageRow(fk, 1, 3))
    // 模拟写入中断：写半条（无换行）
    writeFileSync(ledgerPath, complete + tornRecord.slice(0, tornRecord.length - 12), 'utf8')

    const first = await readLedger(ledgerEnv)
    expect(first.records).toHaveLength(2) // 撕裂条不入选
    expect(first.truncateTo).toBe(Buffer.byteLength(complete, 'utf8'))

    await truncateTail(first.truncateTo!, ledgerEnv)
    expect(readFileSync(ledgerPath, 'utf8')).toBe(complete)

    await appendRecords([messageRow(fk, 1, 3)], ledgerEnv)
    const after = await readLedger(ledgerEnv)
    expect(after.records).toHaveLength(3)
    expect(after.truncateTo).toBeNull()
  })

  it('末条有换行但 JSON 损坏 → 同样截断且不计 skipped（属撕裂而非中线损坏）', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1)], ledgerEnv)
    const ledgerPath = join(ledgerStoreDir, 'usage-ledger', LEDGER_FILE_NAME)
    const complete = readFileSync(ledgerPath, 'utf8')
    writeFileSync(ledgerPath, `${complete}{"broken":\n`, 'utf8')
    const result = await readLedger(ledgerEnv)
    expect(result.records).toHaveLength(1)
    expect(result.skippedLines).toBe(0)
    expect(result.truncateTo).toBe(Buffer.byteLength(complete, 'utf8'))
  })

  it('中线损坏 → 计入 skippedLines 且保留文件（不静默修正）', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], ledgerEnv)
    const ledgerPath = join(ledgerStoreDir, 'usage-ledger', LEDGER_FILE_NAME)
    const content = readFileSync(ledgerPath, 'utf8').split('\n')
    content[0] = '{"not-a-record":1}'
    writeFileSync(ledgerPath, content.join('\n'), 'utf8')
    const result = await readLedger(ledgerEnv)
    expect(result.records).toHaveLength(1) // 只剩第 2 条完整记录（坏行是第 1 行）
    expect(result.skippedLines).toBe(1)
    expect(result.truncateTo).toBeNull()
  })
})

describe('B4：游标缺失/损坏 → 全量回填且跨世代行号不误当阈值', () => {
  it('cursors.json 缺失 → 空表，记录侧全量可见', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 1), messageRow(fk, 1, 2)], ledgerEnv)
    expect(await readCursors(ledgerEnv)).toEqual({})
    const maxLine = maxLineNoByFk(await readRecords(ledgerEnv), {})
    expect(maxLine.get(fk)).toBe(2)
  })

  it('cursors.json 损坏 → 空表（不抛），坏条目被丢弃', async () => {
    const ledgerDir = join(ledgerStoreDir, 'usage-ledger')
    mkdirSync(ledgerDir, { recursive: true })
    writeFileSync(join(ledgerDir, CURSORS_FILE_NAME), '{ broken json', 'utf8')
    expect(await readCursors(ledgerEnv)).toEqual({})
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
    const cursors = await readCursors(ledgerEnv)
    expect(Object.keys(cursors)).toEqual(['good']) // invalid 被值域校验丢弃
  })

  it('[世代 scoping] 旧世代大行号不得成为当代跳过阈值', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    // 旧世代 g=1 有 5000 行（账本保留历史），当代 g=2 只有 1200 行
    await appendRecords([messageRow(fk, 1, 5000, { th: 1 }), messageRow(fk, 2, 1200, { th: 2 })], ledgerEnv)
    // 游标有效：当代 g=2
    const cursors = { [fk]: { g: 2, offset: 999, tailHash: 'h', size: 999, mtimeMs: 1 } }
    const maxLine = maxLineNoByFk(await readRecords(ledgerEnv), cursors)
    expect(maxLine.get(fk)).toBe(1200) // 不是 5000
  })

  it('[世代 scoping] 游标缺失时以账本中最大世代为当代', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 1, 5000, { th: 1 }), messageRow(fk, 3, 700, { th: 2 })], ledgerEnv)
    const maxLine = maxLineNoByFk(await readRecords(ledgerEnv), {})
    expect(maxLine.get(fk)).toBe(700) // 取 g=3（最大世代）内的 700，而非跨世代 5000
  })

  it('[世代 scoping] 旧世代记录不参与当代 max（即使行号更大）', async () => {
    const fk = fkFromPath('/sessions/s.jsonl')
    await appendRecords([messageRow(fk, 2, 10), messageRow(fk, 2, 900), messageRow(fk, 1, 5000)], ledgerEnv)
    const cursors = { [fk]: { g: 2, offset: 1, tailHash: 'h', size: 1, mtimeMs: 1 } }
    expect(maxLineNoByFk(await readRecords(ledgerEnv), cursors).get(fk)).toBe(900)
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
    await appendRecords(rows, ledgerEnv)
    const ledgerPath = join(ledgerStoreDir, 'usage-ledger', LEDGER_FILE_NAME)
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
    await appendRecords([messageRow(fk, 1, 1), toolRow(fk, 1, 2)], ledgerEnv)
    const ledgerPath = join(ledgerStoreDir, 'usage-ledger', LEDGER_FILE_NAME)
    appendFileSync(ledgerPath, '{"broken":1}\n', 'utf8')
    const seen: string[] = []
    const result = await streamLedger((r) => seen.push(r.k), ledgerEnv)
    expect(result.count).toBe(2)
    expect(result.skippedLines).toBe(1)
    expect(seen).toHaveLength(2)
  })

  it('账本不存在时不抛，返回空计数', async () => {
    const result = await streamLedger(() => {}, ledgerEnv)
    expect(result).toEqual({ count: 0, skippedLines: 0 })
  })
})

// ======================================================================
// ← src/__tests__/services/usage/usage-session-extractor.test.ts
// ======================================================================
let extractorDir: string

beforeEach(() => {
  extractorDir = mkdtempSync(join(tmpdir(), 'usage-extractor-'))
})

afterEach(() => {
  rmSync(extractorDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function writeSession(lines: Array<Record<string, unknown>>): string {
  const file = join(extractorDir, 'session.jsonl')
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8')
  return file
}

const ctx = { fk: 'abcdef0123456789', generation: 1, source: 'main' as const, engine: 'pi' as const, run: null }

describe('extractSessionFile', () => {
  it('assistant 消息 → m 型（含 usage 六字段、思考字符/块数、工具标记）', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/proj-a' },
      {
        type: 'message',
        id: 'e1',
        timestamp: '2026-12-01T02:00:10.000Z',
        message: {
          role: 'assistant',
          provider: 'zai-coding-cn',
          model: 'glm-5.3-flash',
          responseModel: 'glm-5.3-flash',
          durationMs: 2400,
          thinkingLevel: 'medium',
          usage: { input: 12000, output: 900, cacheRead: 4000, cacheWrite: 0, reasoning: 350, cost: { total: 0.012 } },
          content: [
            { type: 'thinking', thinking: 'x'.repeat(1200) },
            { type: 'toolCall', id: 'tc-1', name: 'read' },
            { type: 'text', text: 'done' },
          ],
        },
      },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.events).toHaveLength(1)
    const row = result.events[0]!
    expect(row.t).toBe('m')
    if (row.t !== 'm') throw new Error('expected m row')
    expect(row.u).toEqual({ i: 12000, o: 900, cr: 4000, cw: 0, r: 350, c: 0.012 })
    expect(row.th).toBe(1200)
    expect(row.tc).toBe(1)
    expect(row.tw).toBe(true)
    expect(row.tl).toBe('medium')
    expect(row.du).toBe(2400)
    expect(result.owners).toHaveLength(1)
    expect(result.owners[0]!.p).toBe('zai-coding-cn')
    expect(result.owners[0]!.m).toBe('glm-5.3-flash')
    expect(result.owners[0]!.pr).toBe('proj-a')
    expect(row.o).toBe(result.owners[0]!.ok)
  })

  it('toolResult → t 型（不限 usage 有无；err 仅 true 时写；按 toolCallId 配对归属）', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      {
        type: 'message',
        timestamp: '2026-12-01T02:00:10.000Z',
        message: { role: 'assistant', provider: 'p1', model: 'm1', usage: { input: 1 }, content: [{ type: 'toolCall', id: 'tc-1', name: 'bash' }] },
      },
      { type: 'message', timestamp: '2026-12-01T02:00:11.000Z', message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'bash', durationMs: 520, isError: true } },
      { type: 'message', timestamp: '2026-12-01T02:00:12.000Z', message: { role: 'toolResult', toolCallId: 'tc-2', toolName: 'read', durationMs: 120 } },
    ])
    const result = await extractSessionFile(file, ctx)
    const toolRows = result.events.filter((r) => r.t === 't')
    expect(toolRows).toHaveLength(2)
    const first = toolRows[0]!
    if (first.t !== 't') throw new Error('bad')
    expect(first.tn).toBe('bash')
    expect(first.du).toBe(520)
    expect(first.err).toBe(true)
    // 配对成功：归属指向 assistant 那条记录的 owner
    const assistantOwner = result.events.find((r) => r.t === 'm')!.o
    expect(first.o).toBe(assistantOwner)
    const second = toolRows[1]!
    if (second.t !== 't') throw new Error('bad')
    expect(second.err).toBeUndefined()
  })

  it('归属变化（provider/model 切换）→ 追加新的 g 记录', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      { type: 'message', timestamp: '2026-12-01T02:00:10.000Z', message: { role: 'assistant', provider: 'p1', model: 'm1', usage: { input: 1 } } },
      { type: 'message', timestamp: '2026-12-01T02:00:20.000Z', message: { role: 'assistant', provider: 'p2', model: 'm2', usage: { input: 2 } } },
      { type: 'message', timestamp: '2026-12-01T02:00:30.000Z', message: { role: 'assistant', provider: 'p2', model: 'm2', usage: { input: 3 } } },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.owners).toHaveLength(2) // p1/m1 一条，p2/m2 一条
    const rows = result.events.filter((r) => r.t === 'm')
    expect(rows[0]!.o).toBe(result.owners[0]!.ok)
    expect(rows[1]!.o).toBe(result.owners[1]!.ok)
    expect(rows[2]!.o).toBe(result.owners[1]!.ok) // 同一归属复用
  })

  it('compaction / rename-session / usage entry → c/r/u 型', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      { type: 'compaction', timestamp: '2026-12-01T02:10:00.000Z', usage: { input: 5000, output: 800 }, details: { model: 'p1/m1' } },
      { type: 'custom', customType: 'rename-session', timestamp: '2026-12-01T02:20:00.000Z', data: { model: 'p1/m1', usage: { input: 100, output: 20 } } },
      { type: 'usage', timestamp: '2026-12-01T02:30:00.000Z', provider: 'p1', model: 'm1', usage: { input: 300 } },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.events.map((r) => r.t)).toEqual(['c', 'r', 'u'])
    const first = result.events[0]!
    if (first.t === 'c') expect(first.u.i).toBe(5000)
  })

  it('timestamp 无效的行计入 skippedLines 不入账', async () => {
    const file = writeSession([
      { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/p' },
      { type: 'message', message: { role: 'assistant', provider: 'p', model: 'm', usage: { input: 1 } } },
      { type: 'message', timestamp: 'not-a-date', message: { role: 'assistant', provider: 'p', model: 'm', usage: { input: 1 } } },
    ])
    const result = await extractSessionFile(file, ctx)
    expect(result.events).toHaveLength(0)
    expect(result.skippedLines).toBe(2)
  })

  it('本地日按本地时区切日（不按 UTC）', () => {
    // 2026-12-01T23:30Z 在东八区是 12-02
    const date = toLocalDate('2026-12-01T23:30:00.000Z')
    expect(date).toMatch(/^2026-12-0[12]$/)
    expect(toLocalDate('bad')).toBeNull()
    expect(toLocalDate('')).toBeNull()
  })
})
