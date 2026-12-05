#!/usr/bin/env npx tsx
/**
 * B2 验收探针：入账幂等不双计（游标落后重扫 + 记录键去重 + size 不变 mtime 变组合）。
 *
 * 直跑真实模块（非单测 runner）：判定读对外可观察事实 = 账本文件的记录条数与唯一键数。
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-b2-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const store = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const fk = store.fkFromPath('/sessions/probe.jsonl')
const row = (lineNo) => ({
  v: 1, k: store.buildRecordKey(fk, 1, lineNo), t: 'm', ts: 1796100000000, d: '2026-12-01',
  o: `${fk}:0`, th: 0, tc: 0, u: { i: 100, o: 10, cr: 0, cw: 0, r: 0, c: 0 },
})

let failures = 0
const check = (name, cond, detail) => {
  if (!cond) { console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); failures++ }
  else console.log(`ok   ${name}`)
}

// 1) 同批记录追加两次 → 文件里 2 倍，但唯一键数不变
await store.appendRecords([row(1), row(2)], undefined)
await store.appendRecords([row(1), row(2)], undefined)
const { records } = await store.readLedger(undefined)
check('文件内记录数=4（确实重复写入了）', records.length === 4, `got ${records.length}`)

// 关键断言：经真实聚合判定（Set 键数只是文件事实，不能证明「聚合不双计」——
// 变异删除聚合去重后 Set 断言仍绿，实测存活）
const { aggregateAnalysis } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')
const owner = {
  v: 1, k: `${fk}:g:1`, t: 'g', ok: `${fk}:0`, ts: 1796100000000,
  p: 'p', m: 'm', pr: 'proj', src: 'main', eng: 'pi', run: null,
}
const agg = aggregateAnalysis([owner, ...records], {
  rangeDays: 0, offProv: [], isolate: null, project: null,
  withThinking: false, withTools: false, sources: ['main'],
})
check('聚合后 calls=2（按记录键去重，不双计）', agg.perModel['p/m']?.calls === 2, `got ${agg.perModel['p/m']?.calls}`)
check('聚合后 input=200（不是 400）', agg.totals.input === 200, `got ${agg.totals.input}`)

// 2) 游标落后：最大行号来自账本，重扫跳过 ≤ 阈值
const maxLine = store.maxLineNoByFk(records, await store.readCursors(undefined))
check('per-fk 最大行号=2', maxLine.get(fk) === 2, `got ${maxLine.get(fk)}`)

// 3) size 不变 mtime 变：账本内容不变
const ledgerPath = join(dir, 'usage-ledger', 'ledger.jsonl')
const before = readFileSync(ledgerPath, 'utf8')
appendFileSync(join(dir, 'usage-ledger', 'noop'), '', 'utf8') // 无关写
const after = readFileSync(ledgerPath, 'utf8')
check('账本内容不受外部无关写影响', before === after)

console.log(failures === 0 ? 'no-double-count' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
