#!/usr/bin/env node
/**
 * B8 验收探针（静态扫描）：明细不出 runtime + 案B 无 sid。
 *
 * 判据：UsageAnalysisResult 类型不含事件明细数组/会话标识；账本记录类型不含 sid 字段。
 */
import { readFileSync } from 'node:fs'

const contract = readFileSync('packages/shared/src/usage-ledger.ts', 'utf8')
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

// 1) 账本记录契约不含 sid 字段（案 B）
const recordBlock = contract.slice(contract.indexOf('export interface UsageLedgerRowBase'), contract.indexOf('export type UsageLedgerRecord'))
check('UsageLedgerRowBase 无 sid 字段', !/^\s*sid\??:/m.test(recordBlock))
check('记录契约无 sessionId 字段', !/^\s*sessionId\??:/m.test(recordBlock))

// 2) 分析响应不含事件明细数组
const resultBlock = contract.slice(contract.indexOf('export interface UsageAnalysisResult'))
check('UsageAnalysisResult 无 events 数组', !/\bevents\s*:/.test(resultBlock))
check('UsageAnalysisResult 无 records 数组', !/\brecords\s*:/.test(resultBlock))
check('UsageAnalysisResult 无 detailRows', !/\bd detail/.test(resultBlock))

console.log(failures === 0 ? 'no-leak-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
