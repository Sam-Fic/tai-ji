#!/usr/bin/env npx tsx
/**
 * B4 验收探针：游标缺失/损坏 → 全量回填不双计 + 跨世代行号不误当阈值（D2 修正项）。
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-b4-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const store = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const fk = store.fkFromPath('/sessions/cursor.jsonl')
const row = (g, lineNo) => ({
  v: 1, k: store.buildRecordKey(fk, g, lineNo), t: 'm', ts: 1796100000000, d: '2026-12-01',
  o: `${fk}:0`, th: 0, tc: 0, u: { i: 100, o: 10, cr: 0, cw: 0, r: 0, c: 0 },
})
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

await store.appendRecords([row(1, 5000), row(2, 1200)], undefined)
// 游标缺失 → 全量回填
const noCursor = await store.readCursors(undefined)
check('游标缺失返回空表', Object.keys(noCursor).length === 0)
const maxNoCursor = store.maxLineNoByFk(await store.readRecords(undefined), noCursor)
check('游标缺失时当代最大行号=1200（取最大世代 g=2，不是跨世代 5000）', maxNoCursor.get(fk) === 1200, `got ${maxNoCursor.get(fk)}`)

// 游标损坏 → 同类行为
writeFileSync(join(dir, 'usage-ledger', 'cursors.json'), '{ broken', 'utf8')
const corrupt = await store.readCursors(undefined)
check('游标损坏返回空表（不抛）', Object.keys(corrupt).length === 0)
const maxCorrupt = store.maxLineNoByFk(await store.readRecords(undefined), corrupt)
check('游标损坏时同样不误用旧世代行号', maxCorrupt.get(fk) === 1200, `got ${maxCorrupt.get(fk)}`)

// 记录键去重经真实聚合判定（Set 断言证明不了聚合去重，变异后仍绿）
const { records } = await store.readLedger(undefined)
const { aggregateAnalysis } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')
const owner = { v: 1, k: `${fk}:g:1`, t: 'g', ok: `${fk}:0`, ts: 1796100000000, p: 'p', m: 'm', pr: 'proj', src: 'main', eng: 'pi', run: null }
const agg = aggregateAnalysis([owner, ...records], {
  rangeDays: 0, offProv: [], isolate: null, project: null,
  withThinking: false, withTools: false, sources: ['main'],
})
check('聚合后 calls=1（旧世代不入统计 + 当代仅 1 条）', agg.perModel['p/m']?.calls === 1, `got ${agg.perModel['p/m']?.calls}`)
check('聚合后 input=100（不是 200）', agg.totals.input === 100, `got ${agg.totals.input}`)

console.log(failures === 0 ? 'rebuild-ok\nno-double-count' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
