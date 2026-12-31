#!/usr/bin/env npx tsx
/**
 * B5 + B6 验收探针：业绩翻新（原地重写）与源文件删除（账本保留）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-b56-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
mkdirSync(join(dir, 'agent', 'sessions', 'probe-proj'), { recursive: true })
writeFileSync(join(dir, 'agent', 'sessions', 'probe-proj', 'noop'), '')
process.env.TAIJI_AGENT_DATA_DIR = dir

const sessionPath = join(dir, 'agent', 'sessions', 'probe-proj', 's1.jsonl')
const write = (usageInput) => writeFileSync(sessionPath, [
  { type: 'session', id: 's1', timestamp: '2026-12-01T00:00:00.000Z', cwd: '/work/probe' },
  { type: 'message', timestamp: '2026-12-01T00:01:00.000Z', message: { role: 'assistant', provider: 'p', model: 'm', usage: { input: usageInput, output: 100 } } },
].map((l) => JSON.stringify(l)).join('\n') + '\n')

write(1000)
const { ingestSync } = await import('../../packages/runtime/src/services/usage/usage-ingest-service.ts')
const storeMod = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const { aggregateAnalysis } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')
const { USAGE_SOURCES } = await import('../../packages/shared/src/usage-ledger.ts')
let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }
const totalInput = async () => {
  const all = (await storeMod.readLedger(undefined)).records
  const agg = aggregateAnalysis(all, { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: [...USAGE_SOURCES] })
  return agg.totals.input
}

await ingestSync()
check('首次入账 input=1000', (await totalInput()) === 1000, `got ${await totalInput()}`)

// B5：原地重写（内容整体替换，size 变化且尾哈希不匹配）→ 世代翻新，旧世代不入统计
write(2000)
await ingestSync()
check('重写后 input=2000（旧世代 1000 不重复计）', (await totalInput()) === 2000, `got ${await totalInput()}`)

// B6：删除源文件 → 账本记录保留，数字不回退
rmSync(sessionPath)
await ingestSync()
check('删除源文件后统计不回退（仍 2000）', (await totalInput()) === 2000, `got ${await totalInput()}`)

console.log(failures === 0 ? 'generation-ok\npersisted' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
