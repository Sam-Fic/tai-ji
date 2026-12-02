#!/usr/bin/env npx tsx
/**
 * B3 验收探针：撕裂尾恢复双向（残缺末条不入统计 + 截断 + 截断后追加正常）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-b3-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const store = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const fk = store.fkFromPath('/sessions/torn.jsonl')
const row = (lineNo) => ({
  v: 1, k: store.buildRecordKey(fk, 1, lineNo), t: 'm', ts: 1796100000000, d: '2026-12-01',
  o: `${fk}:0`, th: 0, tc: 0, u: { i: 100, o: 10, cr: 0, cw: 0, r: 0, c: 0 },
})
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

await store.appendRecords([row(1), row(2)], undefined)
const ledgerPath = join(dir, 'usage-ledger', 'ledger.jsonl')
const complete = readFileSync(ledgerPath, 'utf8')
const torn = JSON.stringify(row(3))
// 模拟写入中断：末尾半条（无换行）
writeFileSync(ledgerPath, complete + torn.slice(0, torn.length - 10), 'utf8')

const first = await store.readLedger(undefined)
check('撕裂条不入统计（只有 2 条）', first.records.length === 2, `got ${first.records.length}`)
check('给出截断偏移', first.truncateTo === Buffer.byteLength(complete, 'utf8'), `got ${first.truncateTo}`)

await store.truncateTail(first.truncateTo, undefined)
check('截断后文件回到完整前缀', readFileSync(ledgerPath, 'utf8') === complete)

await store.appendRecords([row(3)], undefined)
const after = await store.readLedger(undefined)
check('截断后追加恢复正常（3 条）', after.records.length === 3, `got ${after.records.length}`)
check('恢复后无撕裂', after.truncateTo === null)

console.log(failures === 0 ? 'torn-tail-recovered' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
