#!/usr/bin/env npx tsx
/**
 * B14 + B15 验收探针：subagent 会话入账 + zcode 库只读入账。
 *
 * 用合成夹具（tmp dataDir + 自建 session/record/zcode 库），判定读对外可观察事实：
 * 账本记录里的 src/eng/run 归属字段与来源分组。
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-src-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
// 主会话目录（空，避免扫真实数据）
mkdirSync(join(dir, 'agent', 'sessions'), { recursive: true })
// subagent 夹具：一个 encodeCwd 目录 + 一个会话 + 一条 workflow 归属记录
const subDir = join(dir, 'agent', 'subagents', 'probe-worktree')
mkdirSync(join(subDir, 'sessions'), { recursive: true })
mkdirSync(join(subDir, 'records'), { recursive: true })
writeFileSync(join(subDir, 'records', 'sa-1.json'), JSON.stringify({
  id: 'sa-1', mainSessionId: 'root-1', parentRunId: 'wf-probe-1', origin: 'workflow', engine: 'pi', createdAt: 1,
}))
const sessionLines = [
  { type: 'session', id: 's1', timestamp: '2026-12-01T02:00:00.000Z', cwd: '/work/proj' },
  { type: 'message', timestamp: '2026-12-01T02:00:10.000Z', message: { role: 'assistant', provider: 'p', model: 'm', usage: { input: 100, output: 20, reasoning: 5 } } },
  { type: 'message', timestamp: '2026-12-01T02:00:11.000Z', message: { role: 'toolResult', toolCallId: 'x', toolName: 'read', durationMs: 50 } },
]
writeFileSync(join(subDir, 'sessions', 's1.jsonl'), sessionLines.map((l) => JSON.stringify(l)).join('\n') + '\n')
process.env.TAIJI_AGENT_DATA_DIR = dir

const { ingestSync } = await import('../../packages/runtime/src/services/usage/usage-ingest-service.ts')
const storeMod = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const { aggregateAnalysis } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')
const { USAGE_SOURCES } = await import('../../packages/shared/src/usage-ledger.ts')

let failures = 0
const check = (n, c, d) => { if (!c) { console.log(`FAIL ${n} ${d ?? ''}`); failures++ } else console.log(`ok   ${n}`) }

const result = await ingestSync()
const all = (await storeMod.readLedger(undefined)).records
const subEvents = all.filter((r) => r.t !== 'g')
const owners = all.filter((r) => r.t === 'g')
check('subagent 会话被入账（≥2 条事件）', subEvents.length >= 2, `got ${subEvents.length}`)
check('归属记录带 src=subagent', owners.some((o) => o.src === 'subagent'))
check('归属记录带 eng=pi', owners.some((o) => o.eng === 'pi'))
check('归属记录带 workflow runId（从 records 读取）', owners.some((o) => o.run === 'wf-probe-1'), `got ${owners.map((o) => o.run).join(',')}`)
check('工具事件带工具名', subEvents.some((e) => e.t === 't' && e.tn === 'read'))

// 来源分组：workflow（run 非空）与 subagent 分开计入
const agg = aggregateAnalysis(all, {
  rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false,
  sources: [...USAGE_SOURCES],
})
check('workflow 来源计数 ≥1（run 归属生效）', agg.perSource.workflow.calls >= 1, `got ${agg.perSource.workflow.calls}`)
check('subagent 来源不重复计同一批（run 非空的归 workflow）', agg.perSource.subagent.calls === 0, `got ${agg.perSource.subagent.calls}`)
check('perRun 含 wf-probe-1', Object.keys(agg.perRun ?? {}).includes('wf-probe-1'))


check('仅扫描 main/subagent 两源（本夹具仅 1 个 subagent 会话，无 zcode 源扫描与失败）', result.counters.scanned === 1 && result.counters.failed === 0, JSON.stringify(result.counters))
console.log(`ingest=${JSON.stringify(result.counters)} events=${subEvents.length} owners=${owners.length}`)

console.log(failures === 0 ? 'subagent-ingested\npi-mapped' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
