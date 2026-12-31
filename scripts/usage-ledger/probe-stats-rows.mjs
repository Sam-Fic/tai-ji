#!/usr/bin/env npx tsx
/**
 * statsRows 契约探针：临时数据目录 + 真实入账（ingestSync）+ 真实聚合器，验证
 * `UsageAnalysisResult.statsRows` 的字段、思考字符、工具名、四维 token、provider/model
 * 动态、过滤/世代语义。末行打印 `stats-rows-ok`，失败 exit 1。
 *
 * 夹具走全链（写 pi 会话 JSONL → 入账 → 聚合），不经 mock：探针要证明的是真实
 * 入账链路产出的 statsRows，而不是聚合器对内存记录的算法（那由单测覆盖）。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'probe-stats-rows-'))
mkdirSync(join(dir, 'usage-ledger'), { recursive: true })
const projDir = join(dir, 'agent', 'sessions', 'probe-proj')
mkdirSync(projDir, { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dir

let failures = 0
const check = (name, cond, detail) => {
  if (cond) console.log(`ok   ${name}`)
  else { console.log(`FAIL ${name} ${detail ?? ''}`); failures++ }
}

// ── 夹具：两个 provider / 三个模型 / 两天 / 工具 / 思考 ───────────────────────
const sessionPath = join(projDir, 's1.jsonl')
const assistant = (ts, provider, model, usage, extra = {}) => ({
  type: 'message', timestamp: ts,
  message: { role: 'assistant', provider, model, usage, ...extra },
})
const toolResult = (ts, toolCallId, toolName, durationMs) => ({
  type: 'message', timestamp: ts,
  message: { role: 'toolResult', toolCallId, toolName, durationMs, content: [] },
})
const lines = [
  { type: 'session', id: 's1', timestamp: '2026-12-10T00:00:00.000Z', cwd: '/work/probe' },
  // pa/m1：思考 1 次（2 块共 12 字）+ 工具调用（read×2、custom_tool×1）+ du
  assistant('2026-12-10T00:01:00.000Z', 'pa', 'm1', { input: 1000, output: 100, cacheRead: 200, cacheWrite: 50, cost: { total: 0.01 } },
    { durationMs: 2000, content: [{ type: 'thinking', thinking: 'abcdefgh' }, { type: 'thinking', thinking: 'ijkl' }, { type: 'text', text: '你好世界' }, { type: 'toolCall', id: 'c1', name: 'read' }, { type: 'toolCall', id: 'c2', name: 'read' }] }),
  toolResult('2026-12-10T00:01:05.000Z', 'c1', 'read', 300),
  toolResult('2026-12-10T00:01:06.000Z', 'c2', 'read', 200),
  // pa/m1 第二次调用：无思考、无 du（缺 du 按 0）
  assistant('2026-12-10T00:02:00.000Z', 'pa', 'm1', { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } },
    { content: [{ type: 'toolCall', id: 'c3', name: 'custom_tool' }] }),
  toolResult('2026-12-10T00:02:03.000Z', 'c3', 'custom_tool', 900),
  // pb/m2：同日另一 provider
  assistant('2026-12-10T00:03:00.000Z', 'pb', 'm2', { input: 300, output: 30, cacheRead: 0, cacheWrite: 10, cost: { total: 0.002 } }, { durationMs: 800 }),
  // pa/m1 次日
  assistant('2026-12-11T00:01:00.000Z', 'pa', 'm1', { input: 200, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
    { durationMs: 600, content: [{ type: 'thinking', thinking: 'xyz' }, { type: 'toolCall', id: 'c4', name: 'grep' }] }),
  toolResult('2026-12-11T00:01:02.000Z', 'c4', 'grep', 120),
  // pb/m3：第三模型，无工具无思考
  assistant('2026-12-11T00:02:00.000Z', 'pb', 'm3', { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } }, { durationMs: 400 }),
]
writeFileSync(sessionPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')

const { ingestSync } = await import('../../packages/runtime/src/services/usage/usage-ingest-service.ts')
const { aggregateAnalysis } = await import('../../packages/core/src/domain/usage/usage-analysis-math.ts')
const storeMod = await import('../../packages/runtime/src/services/usage/usage-ledger-store.ts')
const { buildComparison, aggregateStatsTotals, listModelCatalog, modelKeyOf } = await import('../../packages/core/src/domain/usage/stats-compare.ts')

const { USAGE_SOURCES } = await import('../../packages/shared/src/usage-ledger.ts')
const ALL = [...USAGE_SOURCES]
check('USAGE_SOURCES 精确为主会话/subagent/workflow（无 zcode）', JSON.stringify(ALL) === JSON.stringify(['main', 'subagent', 'workflow']), JSON.stringify(ALL))
const baseFilter = { rangeDays: 0, offProv: [], isolate: null, project: null, withThinking: false, withTools: false, sources: ALL }
const agg = async (filter) => aggregateAnalysis((await storeMod.readLedger(undefined)).records, filter)

try {
  const ingest = await ingestSync()
  // 主会话 1 文件入账；failed=1 是 zcode 库缺失（临时目录无该库），与 probe-sources 同口径
  check('入账成功（主会话 appended=1，errors 无（账本写失败会抛））', ingest.counters.appended === 1, JSON.stringify(ingest.counters))

  const all = await agg(baseFilter)
  const rows = all.statsRows
  // 排序契约：date asc / provider asc / model asc / src asc
  check('statsRows 4 行（2 日：pa/m1+pb/m2 / pa/m1+pb/m3）', rows.length === 4, `got ${rows.length}`)
  check('排序 date/provider/model/src 升序',
    JSON.stringify(rows.map((r) => `${r.date}|${r.provider}/${r.model}|${r.src}`)) === JSON.stringify([
      '2026-12-10|pa/m1|main', '2026-12-10|pb/m2|main', '2026-12-11|pa/m1|main', '2026-12-11|pb/m3|main',
    ]), rows.map((r) => `${r.date}|${r.provider}/${r.model}`).join(' '))

  const d10 = rows.find((r) => r.date === '2026-12-10' && r.provider === 'pa' && r.model === 'm1')
  check('pa/m1@12-10 存在', !!d10)
  if (d10) {
    check('calls = 2（m 型）', d10.calls === 2, `got ${d10.calls}`)
    check('durationMs = 2000 + 0（第二条缺 du 按 0）', d10.durationMs === 2000, `got ${d10.durationMs}`)
    check('thinkingChars = 12 / thinkingCount = 1', d10.thinkingChars === 12 && d10.thinkingCount === 1, `got ${d10.thinkingChars}/${d10.thinkingCount}`)
    check('toolCalls = 3（t 型条数）', d10.toolCalls === 3, `got ${d10.toolCalls}`)
    check('tools 按 count desc / name asc（read×2, custom_tool×1）', JSON.stringify(d10.tools) === JSON.stringify([{ name: 'read', count: 2 }, { name: 'custom_tool', count: 1 }]), JSON.stringify(d10.tools))
    check('四维 token = 两条 m 之和（input 1500 / output 150 / cacheRead 200 / cacheWrite 50）',
      d10.input === 1500 && d10.output === 150 && d10.cacheRead === 200 && d10.cacheWrite === 50,
      `${d10.input}/${d10.output}/${d10.cacheRead}/${d10.cacheWrite}`)
    check('costUSD 累加', Math.abs(d10.costUSD - 0.015) < 1e-9, `got ${d10.costUSD}`)
    check('tools 为数组形态（非对象）', Array.isArray(d10.tools))
    // 行为特征字段：thinkTurns=1（th=12），thinkingCharsSq=144，toolCallTurns=2（两条 m 均带工具），text 观测子集 2 行全有 tx
    check('行为特征字段：thinkTurns/toolCallTurns/text 配对子集正确',
      d10.thinkTurns === 1 && d10.thinkingCharsSq === 144 && d10.toolCallTurns === 2
      && d10.textCalls === 2 && d10.textChars === 4 && d10.textThinkChars === 12 && d10.textTokens === 150,
      JSON.stringify(d10))
    // 回复形态四象限（互斥 Σ=calls）：第一条 m 行思考+read → thinkTool；第二条无思考带 custom_tool → toolOnly
    check('四象限：thinkTool=1 / toolOnly=1（互斥，其余 0）',
      d10.replyThinkTool === 1 && d10.replyToolOnly === 1 && d10.replyThinkOnly === 0 && d10.replyTextOnly === 0,
      JSON.stringify([d10.replyTextOnly, d10.replyThinkOnly, d10.replyToolOnly, d10.replyThinkTool]))
  }

  const d11 = rows.find((r) => r.date === '2026-12-11' && r.provider === 'pa')
  check('pa/m1@12-11 思考 3 字 + grep×1', !!d11 && d11.thinkingChars === 3 && d11.toolCalls === 1 && d11.tools[0]?.name === 'grep')
  check('pa/m1@12-11 四象限：thinkTool=1（thinking 与 grep 同一条回复）',
    !!d11 && d11.replyThinkTool === 1 && d11.replyTextOnly + d11.replyThinkOnly + d11.replyToolOnly === 0,
    JSON.stringify(d11))
  const m2 = rows.find((r) => r.model === 'm2')
  check('pb/m2 四象限：textOnly=1（无思考无工具）',
    !!m2 && m2.replyTextOnly === 1 && m2.replyThinkOnly + m2.replyToolOnly + m2.replyThinkTool === 0,
    JSON.stringify(m2))
  const m3 = rows.find((r) => r.model === 'm3')
  check('pb/m3 无工具无思考（tools=[]、thinkingCount=0）', !!m3 && m3.tools.length === 0 && m3.thinkingCount === 0 && m3.thinkingChars === 0)
  check('pb/m3 四象限：textOnly=1',
    !!m3 && m3.replyTextOnly === 1 && m3.replyThinkOnly + m3.replyToolOnly + m3.replyThinkTool === 0,
    JSON.stringify(m3))

  // provider / model 动态（不硬编码）
  const catalog = listModelCatalog(rows)
  check('目录动态：providers=[pa,pb]，keys 含三模型', JSON.stringify(catalog.providers) === '["pa","pb"]' && catalog.keys.length === 3, JSON.stringify(catalog.keys))
  check('modelKeyOf = provider/model', modelKeyOf(d10) === 'pa/m1')

  // statsRows 与 totals 同源自洽
  const sumCalls = rows.reduce((a, r) => a + r.calls, 0)
  const sumTokens = rows.reduce((a, r) => a + r.input + r.output + r.cacheRead + r.cacheWrite, 0)
  check('Σ statsRows.calls = totals.calls', sumCalls === all.totals.calls, `${sumCalls} vs ${all.totals.calls}`)
  check('Σ statsRows 四维 token = totals 四维', sumTokens === all.totals.input + all.totals.output + all.totals.cacheRead + all.totals.cacheWrite, `${sumTokens}`)

  // 过滤：sources 子集 → statsRows 为空；isolate → 只剩该模型
  const none = await agg({ ...baseFilter, sources: [] })
  check('sources=[] → statsRows 空', none.statsRows.length === 0)
  const iso = await agg({ ...baseFilter, isolate: 'pb/m2' })
  check('isolate=pb/m2 → 仅 1 行', iso.statsRows.length === 1 && iso.statsRows[0].model === 'm2')
  const think = await agg({ ...baseFilter, withThinking: true })
  check('withThinking → 只含思考过的 m 型（pa/m1 两天）', think.statsRows.every((r) => r.model === 'm1') && think.statsRows.every((r) => r.thinkingCount === 1))

  // 世代：原地重写后旧世代不入 statsRows
  writeFileSync(sessionPath, [
    { type: 'session', id: 's1', timestamp: '2026-12-10T00:00:00.000Z', cwd: '/work/probe' },
    assistant('2026-12-10T00:01:00.000Z', 'pa', 'm1', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, { durationMs: 10 }),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  await ingestSync()
  const afterRewrite = await agg(baseFilter)
  check('重写后旧世代不入 statsRows（仅 1 行、calls=1、input=1）', afterRewrite.statsRows.length === 1 && afterRewrite.statsRows[0].calls === 1 && afterRewrite.statsRows[0].input === 1,
    JSON.stringify(afterRewrite.statsRows.map((r) => [r.model, r.calls, r.input])))

  // 对比域消费 statsRows（端到端：真实聚合器 → stats-compare）
  const cmp = buildComparison(rows, { start: '2026-12-10', end: '2026-12-11', dimension: 'model', selectedModels: new Set(['pa/m1', 'pb/m2']) }, 'calls')
  check('buildComparison 两模型序列', cmp.series.map((s) => s.id).join(',') === 'pa/m1,pb/m2', cmp.series.map((s) => s.id).join(','))
  check('aggregateStatsTotals 区间合计 calls=5', aggregateStatsTotals(rows, '2026-12-10', '2026-12-11').calls === 5)

  // ── 提取器版本回填：老游标（无 ev）触发世代 +1 全量重解补 tx，不双计；已删源文件记录保留且不进观测子集 ──
  const s2Path = join(projDir, 's2.jsonl')
  const richLine = assistant('2026-12-10T02:01:00.000Z', 'pa', 'm1', { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    { content: [{ type: 'thinking', thinking: 'abc' }, { type: 'text', text: 'hello' }] })
  writeFileSync(sessionPath, [
    { type: 'session', id: 's1', timestamp: '2026-12-10T00:00:00.000Z', cwd: '/work/probe' }, richLine,
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  writeFileSync(s2Path, [
    { type: 'session', id: 's2', timestamp: '2026-12-10T00:00:00.000Z', cwd: '/work/probe' },
    assistant('2026-12-10T03:01:00.000Z', 'pa', 'm1', { input: 7, output: 7, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      { content: [{ type: 'text', text: 'world!!' }] }),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n')
  await ingestSync()
  const callsBaseline = (await agg(baseFilter)).statsRows.reduce((a, r) => a + r.calls, 0)

  // 模拟旧版账本：剥掉 ledger 里 m 行的 tx 与游标的 ev；随后删除 s2 源文件（G2 已删会话保护场景）
  const fsMod = await import('node:fs')
  const ledgerFile = join(process.env.TAIJI_AGENT_DATA_DIR, 'usage-ledger', 'ledger.jsonl')
  const rawLedger = fsMod.readFileSync(ledgerFile, 'utf8').split('\n').filter(Boolean).map((line) => {
    const j = JSON.parse(line)
    if (j.t === 'm') delete j.tx
    return JSON.stringify(j)
  })
  fsMod.writeFileSync(ledgerFile, rawLedger.join('\n') + '\n')
  const cursorsFile = join(process.env.TAIJI_AGENT_DATA_DIR, 'usage-ledger', 'cursors.json')
  const curs = JSON.parse(fsMod.readFileSync(cursorsFile, 'utf8'))
  for (const k of Object.keys(curs)) if (!k.startsWith('__')) delete curs[k].ev
  fsMod.writeFileSync(cursorsFile, JSON.stringify(curs))
  fsMod.rmSync(s2Path)

  await ingestSync()
  const afterBackfill = await agg(baseFilter)
  const backRows = afterBackfill.statsRows
  check('版本回填不双计（calls 与入账基线完全一致）',
    backRows.reduce((a, r) => a + r.calls, 0) === callsBaseline,
    `got ${backRows.map((r) => `${r.calls}:${r.input}:${r.output}`).join(',')} expectedCalls=${callsBaseline}`)
  check('已删源文件 s2 的 m 行保留且不计入 text 观测子集（存在 textCalls < calls 桶）',
    backRows.some((r) => r.textCalls < r.calls))
  const m1Back = backRows.find((r) => r.textChars === 5)
  check('存活源文件经版本重扫回填出 tx=5（hello）与思考字符 th=3', !!m1Back && m1Back.textThinkChars === 3 && m1Back.textTokens === 20,
    JSON.stringify(backRows))

  console.log(failures === 0 ? 'stats-rows-ok' : `FAILURES=${failures}`)
} finally {
  delete process.env.TAIJI_AGENT_DATA_DIR
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
process.exit(failures === 0 ? 0 : 1)
