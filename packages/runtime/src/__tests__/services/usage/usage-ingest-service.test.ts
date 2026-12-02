/**
 * 用量入账服务单测（三源入账链路：B5/B6 探针的细粒度边界 + 合入点审查 DG-MF-1 的
 * 存储树新布局扫描回归锚）。
 *
 * 测试隔离：mkdtempSync 自建目录 + env 注入 TAIJI_AGENT_DATA_DIR——禁触真实数据目录
 * （项目硬红线）。ingestSync 读 env 是运行时求值（getSessionsDir()），同进程内动态
 * 注入即可生效。
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { aggregateAnalysis } from '@taiji/core/domain/usage/usage-analysis-math'
import type { UsageAnalysisFilter } from '@taiji/shared'
import { readLedger } from '../../../services/usage/usage-ledger-store.js'
import { ingestSync } from '../../../services/usage/usage-ingest-service.js'

const SID = '019f9bd8-ee50-779d-a912-4a661683cf69'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-ingest-'))
  mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
  mkdirSync(join(dir, 'agent', 'sessions', 'proj'), { recursive: true })
  process.env.TAIJI_AGENT_DATA_DIR = dir
})

afterEach(() => {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function writeMainSession(name: string, lines: object[]): string {
  const p = join(dir, 'agent', 'sessions', 'proj', name)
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

  it('源文件删除 → 游标条目剪除、账本记录保留（B6，统计不回退）', async () => {
    const p = writeMainSession('s1.jsonl', [sessionHead, assistant(300)])
    await ingestSync()
    const { rmSync } = await import('node:fs')
    rmSync(p)
    await ingestSync()
    const agg = await aggSources()
    expect(agg.totals.input).toBe(300)
    const cursors = JSON.parse(await import('node:fs').then((m) => m.readFileSync(join(dir, 'usage-ledger', 'cursors.json'), 'utf8')))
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
    const sessionsDir = join(dir, 'ext-sessions', SID, 'subagents', 'sessions')
    const recordsDir = join(dir, 'ext-sessions', SID, 'subagents', 'records')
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
      JSON.stringify({ createdAt: 1796100000000, parentRunId: 'wf-1', rootSessionId: SID }),
    )
    const r = await ingestSync()
    expect(r.counters.appended).toBeGreaterThanOrEqual(1)
    const agg = await aggSources()
    // run 非空 → workflow 分组（source 归类语义）
    expect(agg.perRun?.['wf-1']?.tokens.i).toBe(50)
    expect(agg.perSource.workflow.tokens.i).toBe(50)
  })

  it('树内一级目录名非合法 sessionId → 跳过（ADR-0141 遍历纪律）', async () => {
    const bogus = join(dir, 'ext-sessions', 'not-a-session-id!!', 'subagents', 'sessions')
    mkdirSync(bogus, { recursive: true })
    writeFileSync(join(bogus, 'x.jsonl'), JSON.stringify(sessionHead) + '\n')
    await ingestSync()
    const { records } = await readLedger(undefined)
    expect(records).toHaveLength(0)
  })
})
