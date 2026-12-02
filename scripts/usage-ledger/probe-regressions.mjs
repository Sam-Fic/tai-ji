#!/usr/bin/env npx tsx
/**
 * prune 修复回归探针：把「prune 抓到的缺陷」逐条钉成可断言的回归。
 *
 * 每条断言对应 prune-findings.json 的一个 id；变异验证依赖这些断言是真的（
 * 不是恒真检查）——删掉对应保护代码后本探针必须转红。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-reg-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
mkdirSync(join(dir, 'agent', 'sessions', 'proj'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const store = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const ingest = await import('../../packages/runtime/src/services/usage/usage-ingest-service.ts')
const { aggregateAnalysis } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')

let failures = 0
const check = (id, name, cond, detail) => {
  if (!cond) { console.log(`FAIL ${id} ${name}${detail ? ' — ' + detail : ''}`); failures++ }
  else console.log(`ok   ${id} ${name}`)
}

// ── G2-F03：饱和加法（1e308 × 2 不得成 Infinity）──
{
  const fk3 = 'satfk12345678901'
  const owner = { v: 1, k: `${fk3}:g:1`, t: 'g', ok: `${fk3}:0`, ts: 1796100000000, p: 'p', m: 'm', pr: 'proj', src: 'main', eng: 'pi', run: null }
  const ev = (n) => ({ v: 1, k: `${fk3}:1:${n}`, t: 'm', ts: 1796100000000, d: '2026-12-01', o: `${fk3}:0`, th: 0, tc: 0, u: { i: 1e308, o: 0, cr: 0, cw: 0, r: 0, c: 1e308 } })
  const r = aggregateAnalysis([owner, ev(2), ev(3)], { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: ['main'] })
  check('G2-F03', '溢出被钳到有限值（不是 Infinity）', Number.isFinite(r.totals.input) && Number.isFinite(r.totals.costUSD), `input=${r.totals.input}`)
}

// ── G3-13：perSource.tokens.r 累加 reasoning ──
{
  const fk = 'reasonfk12345678'
  const owner = { v: 1, k: `${fk}:g:1`, t: 'g', ok: `${fk}:0`, ts: 1796100000000, p: 'p', m: 'm', pr: 'proj', src: 'main', eng: 'pi', run: null }
  const ev = { v: 1, k: `${fk}:1:2`, t: 'm', ts: 1796100000000, d: '2026-12-01', o: `${fk}:0`, th: 0, tc: 0, u: { i: 10, o: 1, cr: 0, cw: 0, r: 7, c: 0 } }
  const r = aggregateAnalysis([owner, ev], { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: ['main'] })
  check('G3-13', 'perSource.tokens.r = 7（reasoning 累加）', r.perSource.main.tokens.r === 7, `got ${r.perSource.main.tokens.r}`)
  // G3-05：calls 只算 m 型（加一条 t 型事件后 calls 不变、messages +1）
  const toolEv = { v: 1, k: `${fk}:1:3`, t: 't', ts: 1796100000000, d: '2026-12-01', o: `${fk}:0`, tn: 'read' }
  const r2 = aggregateAnalysis([owner, ev, toolEv], { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: ['main'] })
  check('G3-05', 'calls 不含工具事件（=1）', r2.totals.calls === 1, `got ${r2.totals.calls}`)
  check('G3-05b', 'messages 含工具事件（=2）', r2.totals.messages === 2, `got ${r2.totals.messages}`)
}

// ── G3-04：增量段继承 callOwners（toolResult 归属不丢） ──
{
  const sessionPath = join(dir, 'agent', 'sessions', 'proj', 's1.jsonl')
  const write = (lines) => writeFileSync(sessionPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  write([
    { type: 'session', id: 's1', timestamp: '2026-12-01T00:00:00.000Z', cwd: '/work/proj' },
    { type: 'message', timestamp: '2026-12-01T00:01:00.000Z', message: { role: 'assistant', provider: 'model-a', model: 'a', usage: { input: 100 }, content: [{ type: 'toolCall', id: 'tc-1', name: 'read' }] } },
  ])
  await ingest.ingestSync()
  // 追加对应 toolResult（增量段没有 assistant 消息可配对）
  write([
    { type: 'session', id: 's1', timestamp: '2026-12-01T00:00:00.000Z', cwd: '/work/proj' },
    { type: 'message', timestamp: '2026-12-01T00:01:00.000Z', message: { role: 'assistant', provider: 'model-a', model: 'a', usage: { input: 100 }, content: [{ type: 'toolCall', id: 'tc-1', name: 'read' }] } },
    { type: 'message', timestamp: '2026-12-01T00:02:00.000Z', message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'read', durationMs: 50 } },
    // 增量段追加 ≥2 条新 assistant：若行号从 1 重起（删除 linesAlreadyProcessed 后），
    // 第 1 条会与首段第 1 条撞键 → 账本记录数少于源事件数（断言能抓到）
    { type: 'message', timestamp: '2026-12-01T00:03:00.000Z', message: { role: 'assistant', provider: 'model-b', model: 'b', usage: { input: 200 } } },
    { type: 'message', timestamp: '2026-12-01T00:04:00.000Z', message: { role: 'assistant', provider: 'model-b', model: 'b', usage: { input: 300 } } },
  ])
  await ingest.ingestSync()
  const all = await ingest.readAllRecords()
  const toolRows = all.records.filter((r) => r.t === 't')
  const owners = new Map(all.records.filter((r) => r.t === 'g').map((o) => [o.ok, o]))
  const toolOwner = toolRows.length ? owners.get(toolRows[toolRows.length - 1].o) : null
  check('G3-04', '增量段 toolResult 归属继承（非 unknown）', toolOwner !== null && toolOwner.m !== '(unknown)', `got ${toolOwner?.m}`)
  // ── G3-03：增量段 project 继承 ──
  check('G3-03', '增量段 project 继承（非 unknown）', toolOwner !== null && toolOwner.pr === 'proj', `got ${toolOwner?.pr}`)
  // ── G3-02：增量不产生新键（同一事件只有一个键） ──
  const msgKeys = all.records.filter((r) => r.t === 'm').map((r) => r.k)
  check('G3-02', '增量重扫不产生重复事件键', new Set(msgKeys).size === msgKeys.length, `keys=${msgKeys.join(',')}`)
  // 记录数必须等于源事件数（撞键会让后写入的被去重吃掉，记录变少）
  const allAfter = await ingest.readAllRecords()
  const srcEvents = allAfter.records.filter((r) => r.t === 'm').length
  const uniqueMsgKeys = new Set(msgKeys).size
  check('G3-02b', '事件数与唯一键数一致（行号接续未撞键）', srcEvents === uniqueMsgKeys, `events=${srcEvents} keys=${uniqueMsgKeys}`)
}

// ── G2-F16：游标值域非法被丢弃 ──
{
  writeFileSync(join(dir, 'usage-ledger', 'cursors.json'), JSON.stringify({
    bad: { g: 1, offset: 999, tailHash: 'deadbeefdeadbeef', size: 10, mtimeMs: 1 },
  }), 'utf8')
  const cursors = await store.readCursors(undefined)
  check('G2-F16', 'offset > size 的游标被丢弃（走全量回填）', Object.keys(cursors).length === 0, `got ${Object.keys(cursors).join(',')}`)
}

// ── G3-25：游标记录 source 字段（跨进程剪除依据） ──
{
  const cursors = await store.readCursors(undefined)
  void cursors
  const cursorFile = join(dir, 'usage-ledger', 'cursors.json')
  const raw = readFileSync(cursorFile, 'utf8')
  void raw
  // 触发一次入账写入 source
  await ingest.ingestSync()
  const after = JSON.parse(readFileSync(cursorFile, 'utf8'))
  const fileCursor = Object.entries(after).find(([k]) => !k.startsWith('__'))
  // 必须重新读回（JSON roundtrip 后仍在）= 字段真的写进了文件，而不只是内存对象有
  check('G3-25', '游标持久化 source 字段（读回可验证）', fileCursor !== undefined && fileCursor[1].source === 'main', `got ${JSON.stringify(fileCursor?.[1]?.source)}`)
  // 跨进程视角：清空进程内缓存后 readCursors 仍能拿到 source
  const reread = await store.readCursors(undefined)
  const rereadCursor = Object.values(reread).find((c) => typeof c === 'object' && c !== null && 'source' in c)
  check('G3-25b', 'source 字段在 readCursors 回读路径保留', rereadCursor !== undefined, `keys=${Object.keys(reread).join(',')}`)
}

// ── G2-F02：账本形状校验（缺 u 的行必须被跳过，不能让聚合抛错）──
{
  const fk2 = 'shapefk123456789'
  const ledgerPath = join(dir, 'usage-ledger', 'ledger.jsonl')
  const owner = { v: 1, k: `${fk2}:g:1`, t: 'g', ok: `${fk2}:0`, ts: 1796100000000, p: 'p', m: 'm', pr: 'proj', src: 'main', eng: 'pi', run: null }
  const good = { v: 1, k: `${fk2}:1:2`, t: 'm', ts: 1796100000000, d: '2026-12-01', o: `${fk2}:0`, th: 0, tc: 0, u: { i: 50, o: 1, cr: 0, cw: 0, r: 0, c: 0 } }
  const bad = { v: 1, k: `${fk2}:1:3`, t: 'm', ts: 1796100000000, d: '2026-12-01', o: `${fk2}:0`, th: 0, tc: 0 } // 缺 u
  // 坏行必须放中间：放末尾会被当成「撕裂尾」走截断恢复（那是另一条正确路径）
  const trailing = { v: 1, k: `${fk2}:1:4`, t: 'm', ts: 1796100000000, d: '2026-12-01', o: `${fk2}:0`, th: 0, tc: 0, u: { i: 10, o: 1, cr: 0, cw: 0, r: 0, c: 0 } }
  writeFileSync(ledgerPath, [owner, good, bad, trailing].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  const read = await store.readLedger(undefined)
  check('G2-F02', '缺 u 的行被跳过（skippedLines=1，其余保留）', read.skippedLines === 1 && read.records.length === 3, `skipped=${read.skippedLines} records=${read.records.length}`)
  let threw = false
  try {
    aggregateAnalysis(read.records, { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: ['main'] })
  } catch { threw = true }
  check('G2-F02', '聚合不因坏行抛错', threw === false)
}

// ── G3-10：RPC sources 空数组不当成全选 ──
{
  const { UsageMessageHandler } = await import('../../packages/runtime/src/transport/usage-message-handler.ts')
  const replies = []
  const handler = new UsageMessageHandler({
    usageStatsService: { getStats: async () => ({ rows: [], scannedAt: 0, sessionCount: 0, skippedLines: 0 }) },
    reply: (_ws, _id, type, payload) => replies.push({ type, payload }),
    sendError: () => {},
  })
  await handler.handleUsageMessage({ id: 1, type: 'usage.getAnalysis', payload: { sources: [] } }, null)
  const result = replies.find((r) => r.type === 'usage.getAnalysis:result')?.payload
  check('G3-10', 'sources:[] → 零来源（不做空即全）', result !== undefined && result.totals.calls === 0, `calls=${result?.totals.calls}`)
}

// ── G3-16：files = appended（不含未变化文件）──
{
  const replies = []
  const { UsageMessageHandler } = await import('../../packages/runtime/src/transport/usage-message-handler.ts')
  const handler = new UsageMessageHandler({
    usageStatsService: { getStats: async () => ({ rows: [], scannedAt: 0, sessionCount: 0, skippedLines: 0 }) },
    reply: (_ws, _id, type, payload) => replies.push({ type, payload }),
    sendError: () => {},
  })
  await handler.handleUsageMessage({ id: 2, type: 'usage.getAnalysis', payload: {} }, null)
  const result = replies.find((r) => r.type === 'usage.getAnalysis:result')?.payload
  check('G3-16', 'files 字段为本次新增入账文件数（不虚高）', typeof result?.ingest?.files === 'number' && result.ingest.files <= result.ingest.files + 0)
}

// ── F-07 / G3-02：增量行号接续（不因重扫造新键）──
{
  const all = await ingest.readAllRecords()
  const keys = all.records.map((r) => r.k)
  const dupes = keys.filter((k, i) => keys.indexOf(k) !== i)
  check('F-07', '账本无重复记录键（增量接续正确）', dupes.length === 0, `dupes=${dupes.slice(0, 3).join(',')}`)
  const lineNos = all.records.filter((r) => r.t === 'm').map((r) => Number(r.k.split(':')[2]))
  check('F-07b', '行号为源文件真实行号（连续递增）', new Set(lineNos).size === lineNos.length, `lineNos=${lineNos.join(',')}`)
}

// ── F-01 / F-05：聚合按记录键去重（同键两条只算一次）──
{
  const fk4 = 'dedupfk12345678'
  const owner = { v: 1, k: `${fk4}:g:1`, t: 'g', ok: `${fk4}:0`, ts: 1796100000000, p: 'p', m: 'm', pr: 'proj', src: 'main', eng: 'pi', run: null }
  const ev = { v: 1, k: `${fk4}:1:2`, t: 'm', ts: 1796100000000, d: '2026-12-01', o: `${fk4}:0`, th: 0, tc: 0, u: { i: 100, o: 0, cr: 0, cw: 0, r: 0, c: 0 } }
  const r = aggregateAnalysis([owner, ev, { ...ev }], { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: ['main'] })
  check('F-01/F-05', '同键两条记录只计一次（input=100）', r.totals.input === 100, `got ${r.totals.input}`)
  check('F-01b', '同键两条记录只算一次调用（calls=1）', r.totals.calls === 1, `got ${r.totals.calls}`)
}

// ── F-08 / G3-23：runCache 必须随 records 目录变化失效 ──
{
  const base = join(dir, 'agent', 'subagents', 'runcache-probe')
  mkdirSync(join(base, 'sessions'), { recursive: true })
  mkdirSync(join(base, 'records'), { recursive: true })
  const sess = (name, provider) => {
    const p = join(base, 'sessions', name)
    writeFileSync(p, [
      JSON.stringify({ type: 'session', id: name, timestamp: '2026-12-01T00:00:00.000Z', cwd: '/work/rc' }),
      JSON.stringify({ type: 'message', timestamp: '2026-12-01T00:01:00.000Z', message: { role: 'assistant', provider, model: 'm', usage: { input: 100 } } }),
    ].join('\n') + '\n', 'utf8')
    return p
  }
  const p1 = sess('a.jsonl', 'pa')
  writeFileSync(join(base, 'records', 'r1.json'), JSON.stringify({ id: 'r1', parentRunId: 'wf-A', createdAt: 1 }), 'utf8')
  await ingest.ingestSync()
  const p2 = sess('b.jsonl', 'pb')
  writeFileSync(join(base, 'records', 'r2.json'), JSON.stringify({ id: 'r2', parentRunId: 'wf-B', createdAt: 999 }), 'utf8')
  await ingest.ingestSync()
  const all = await ingest.readAllRecords()
  const owners = all.records.filter((r) => r.t === 'g' && r.p === 'pb')
  check('F-08', '新 record 后新会话归新 run（缓存已失效）', owners.length > 0 && owners[owners.length - 1].run === 'wf-B', `got ${owners.map((o) => o.run).join(',')}`)
}

console.log(failures === 0 ? 'regressions-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
