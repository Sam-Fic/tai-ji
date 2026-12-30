#!/usr/bin/env npx tsx
/**
 * B9 验收探针：存储预算断言（平均记录字节 ≤160B 典型 / ≤200B 悲观 → 100× ≤1GB）。
 *
 * 顺带采集 rebuild 耗时与内存（D2 论据 A2/A6 的持续验证）。
 */
import { mkdtempSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-b9-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const store = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const fk = store.fkFromPath('/sessions/bench.jsonl')
const owner = {
  v: 1, k: `${fk}:g:1`, t: 'g', ok: `${fk}:0`, ts: 1796100000000,
  p: 'zai-coding-cn', m: 'glm-5.3-flash', pr: 'tai-ji-workspace', src: 'main', eng: 'pi', run: null,
}
const m = (n) => ({ v: 1, k: store.buildRecordKey(fk, 1, n), t: 'm', ts: 1796100000000, d: '2026-12-01',
  o: `${fk}:0`, th: 1200, tc: 1, tx: 600, tw: true, u: { i: 12000, o: 900, cr: 4000, cw: 0, r: 350, c: 0.012 } })
const t = (n) => ({ v: 1, k: store.buildRecordKey(fk, 1, n), t: 't', ts: 1796100000000, d: '2026-12-01',
  o: `${fk}:0`, tn: 'read', du: 320 })

// 1:2 混合（编码会话的典型形态），500 组
const rows = [owner]
for (let i = 1; i <= 500; i++) { rows.push(m(i * 3), t(i * 3 + 1), t(i * 3 + 2)) }
await store.appendRecords(rows, undefined)

const bytes = statSync(join(dir, 'usage-ledger', 'ledger.jsonl')).size
const avgEventBytes = bytes / (rows.length - 1) // owner 是分摊项，按事件数摊
const projected100x = avgEventBytes * 5_376_500
const avgB = Math.round(avgEventBytes)

let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }
check('平均每条事件记录 ≤200B（悲观上限）', avgEventBytes <= 200, `got ${avgB}B`)
check('100× 投影 ≤1GB', projected100x <= 1024 ** 3, `got ${(projected100x / 1024 ** 3).toFixed(2)}GB`)

// rebuild 吞吐 + 内存
const t0 = performance.now()
await store.streamLedger(() => {}, undefined)
const rebuildMs = performance.now() - t0
const heap = process.memoryUsage().heapUsed / 1024 ** 2
console.log(`avgEventBytes=${avgB} projected100x=${(projected100x / 1024 ** 3).toFixed(2)}GB rebuildMs=${rebuildMs.toFixed(0)} heapMB=${heap.toFixed(0)}`)
check('rebuild 吞吐在预算内（≤5s for 1.5k 行远低于）', rebuildMs < 5000, `got ${rebuildMs}ms`)

console.log(failures === 0 ? 'budget-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
