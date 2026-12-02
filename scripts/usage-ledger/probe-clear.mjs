#!/usr/bin/env npx tsx
/**
 * C1 + C2 验收探针：清除契约（文件不存在 + 零态）与幂等（二次清除不抛）。
 */
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-clear-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
mkdirSync(join(dir, 'agent', 'sessions'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const store = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const ingest = await import('../../packages/runtime/src/services/usage/usage-ingest-service.ts')
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

const fk = store.fkFromPath('/x.jsonl')
await store.appendRecords([{ v: 1, k: `${fk}:1:1`, t: 'm', ts: 1796100000000, d: '2026-12-01', o: `${fk}:0`, th: 0, tc: 0, u: { i: 1, o: 1, cr: 0, cw: 0, r: 0, c: 0 } }], undefined)
check('清除前账本存在', existsSync(join(dir, 'usage-ledger', 'ledger.jsonl')))

const first = await ingest.clearLedger()
check('清除返回 clearedAt', typeof first.clearedAt === 'number' && first.clearedAt > 0)
check('清除后 ledger.jsonl 不存在', !existsSync(join(dir, 'usage-ledger', 'ledger.jsonl')))
const after = await store.readLedger(undefined)
check('清除后读到零态', after.records.length === 0)

// 幂等：二次清除不抛
const second = await ingest.clearLedger()
check('二次清除成功（幂等，不抛）', typeof second.clearedAt === 'number')
const third = await ingest.clearLedger()
check('三次清除仍幂等', typeof third.clearedAt === 'number')

console.log(failures === 0 ? 'cleared\nidempotent-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
