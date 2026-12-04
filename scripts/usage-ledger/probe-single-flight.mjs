#!/usr/bin/env npx tsx
/**
 * B12 验收探针：并发两次入账只触发一次扫描（单飞互斥）。
 */
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-b12-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
mkdirSync(join(dir, 'agent', 'sessions'), { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

const { ingestSync } = await import('../../packages/runtime/src/services/usage/usage-ingest-service.ts')
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

// 并发 5 次：单飞应让它们共享同一次执行（结果计数一致、记录数不翻倍）
const results = await Promise.all([ingestSync(), ingestSync(), ingestSync(), ingestSync(), ingestSync()])
const scannedValues = results.map((r) => r.counters.scanned)
check('并发 5 次返回同一份结果（scanned 一致）', new Set(scannedValues).size === 1, scannedValues.join(','))
check('记录数一致（未重复追加）', new Set(results.map((r) => r.recordCount)).size === 1, results.map((r) => r.recordCount).join(','))

console.log(failures === 0 ? 'single-flight-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
