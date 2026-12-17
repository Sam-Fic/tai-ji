#!/usr/bin/env node
/**
 * T15 真机探针：Stage 3 温路径与巨轮优化回归（frontend-incremental-impl 验收 T15，
 * 覆盖 W4 / W6 / H6；G4/F16/F17/F18）。
 *
 * 三段（断言源单份，路由双轨）：
 *   ① Trace 增量派生（W4/F18）：createTraceRowsDerivation 在 --trace-rows（5000）行
 *      追加时前缀 TraceRow 引用恒等 + 与 mapSessionTraceRows 全量输出标量等价 →
 *      TRACE_APPEND_INCREMENTAL；
 *   ② Workflow Gantt 记忆化（W6）：createMemoizedGanttSegments 同 events 引用派生命中
 *      缓存（返回同一结果对象）、新引用重算且与直接派生等价 → GANTT_MEMO_HIT；
 *   ③ 297-assistant 巨轮前缀复用（H6/F16）：createPrefixReusingTurnFlatten 末条变化时
 *      前缀 FlatBlock 引用 100% 复用 + 与 core flattenTurnBlocks 全量重算标量等价 →
 *      GIANT_TURN_PREFIX_REUSE。
 *
 * 驱动口径（探针头注释明示）：
 *   - CDP 路由（默认）：连接已运行 dev 实例 renderer，Runtime.evaluate 经 Vite /@fs URL
 *     import 纯函数模块后页内求值（引用恒等断言必须在页面内存里做——CDP returnByValue
 *     序列化会破坏对象身份）；
 *   - tsx 子进程降级路由：某段 import 失败（/@fs 被拒 / 模块图漂移）时，该段改由
 *     `node --import tsx` 子进程直驱同一断言源（绝对路径 import；node 进程内引用恒等
 *     天然成立），输出行带 route=tsx 说明。纯函数直驱不依赖实例行为，两路由断言逐字相同。
 *   - 探针不改任何生产文件；临时 driver 文件写 os.tmpdir() 自建自删。
 *
 * 预期 stdout 标记（逐字）：TRACE_APPEND_INCREMENTAL + GANTT_MEMO_HIT +
 * GIANT_TURN_PREFIX_REUSE；exit 0/1/3（3 = 拒绝弃测）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  connectRendererCdp,
  evaluatePage,
  parseFlags,
  resolveDevInstance,
} from './lib/harness.mjs'

function usage () {
  console.log(`用法：node scripts/perf-probes/warm-path-incremental.mjs --repo <worktree根> [选项]

必选：
  --repo <dir>            worktree 根
选项：
  --trace-rows <n>        Trace 行数规模（缺省 5000）
  --turn-assistants <n>   巨轮 assistant 条数（缺省 297）
  --cdp-port / --data-dir 显式覆盖实例参数（CDP 路由；连接失败自动降级 tsx 子进程）
  --offline               跳过 CDP 路由，三段全部走 tsx 子进程直驱
  --timeout <ms>          总等待预算（缺省 240000 = acceptance T15 超时）
  --help                  本说明

预期标记：TRACE_APPEND_INCREMENTAL / GANTT_MEMO_HIT / GIANT_TURN_PREFIX_REUSE；
exit 0=PASS 1=FAIL 3=拒绝弃测`)
}

// ── 断言源（CDP 注入与 tsx 子进程共用同一文本；__BINDINGS__ 由路由 prologue 提供）────
// bindings：traceRows（core domain/session-trace/trace-rows.ts）、gantt（renderer
// workflow-viz/gantt-segments.ts）、turnTrace（ui composables/use-turn-trace.ts）、
// flattenCore（core domain/chat/message-turns.ts）。
const ASSERTIONS_BODY = `
  const out = { trace: null, gantt: null, giant: null, errors: [] }

  // ① W4 Trace 增量：前缀引用恒等 + 与全量 mapSessionTraceRows 标量等价
  try {
    const { createTraceRowsDerivation, mapSessionTraceRows } = traceRows
    const n = __TRACE_ROWS__
    const msgEntry = (id, role, parentId) => ({ id, type: 'message', timestamp: 't-' + id, parentId, message: { role, content: 'content of ' + id } })
    const okLine = (lineNumber, entry) => ({ ok: true, lineNumber, entry })
    const entries = []
    let parent
    for (let i = 0; i < n; i++) {
      const id = 'e-' + i
      entries.push(msgEntry(id, i % 2 === 0 ? 'user' : 'assistant', parent))
      parent = id
    }
    const linesOf = (es) => es.map((e, i) => okLine(i + 1, e))
    const derivation = createTraceRowsDerivation()
    const half = Math.floor(n / 2)
    const first = derivation.derive({ lines: linesOf(entries.slice(0, half)), leafId: entries[half - 1].id })
    const full = derivation.derive({ lines: linesOf(entries), leafId: entries[n - 1].id })
    let reused = 0
    for (let i = 0; i < first.length; i++) if (full[i] === first[i]) reused++
    const reference = mapSessionTraceRows({ lines: linesOf(entries), leafId: entries[n - 1].id })
    let equivalent = full.length === reference.length
    if (equivalent) {
      for (let i = 0; i < full.length; i++) {
        if (full[i].seq !== reference[i].seq || full[i].key !== reference[i].key || full[i].headline !== reference[i].headline || full[i].inContext !== reference[i].inContext || full[i].shadowed !== reference[i].shadowed) { equivalent = false; break }
      }
    }
    out.trace = { rows: full.length, prefixRows: first.length, reused, prefixIdentity: reused === first.length, equivalent }
  } catch (e) { out.errors.push('trace: ' + ((e && e.message) || String(e))) }

  // ② W6 Gantt 记忆化：同引用命中缓存（同一结果对象）、新引用重算且内容等价
  try {
    const { createMemoizedGanttSegments, deriveWorkflowGanttSegments } = gantt
    const mk = (i) => ([
      { type: 'run-created', ts: 1000 + i * 1000, runId: 'run-' + i, workflowName: 'wf', argsSummary: '-' },
      { type: 'phase-started', ts: 1010 + i * 1000, phase: 'alpha' },
      { type: 'agent-started', ts: 1020 + i * 1000, taskIndex: i, agentName: 'reviewer-a', attempt: 1, phase: 'alpha' },
      { type: 'agent-settled', ts: 1100 + i * 1000, taskIndex: i, attempt: 1, outcome: 'done' },
      { type: 'phase-settled', ts: 1110 + i * 1000, phase: 'alpha', outcome: 'done' },
      { type: 'run-settled', ts: 1120 + i * 1000, outcome: 'done' },
    ])
    const events = []
    for (let i = 0; i < 50; i++) events.push(...mk(i))
    const memo = createMemoizedGanttSegments()
    const first = memo.derive(events)
    const second = memo.derive(events)
    const third = memo.derive([...events])
    const direct = deriveWorkflowGanttSegments(events)
    const equivalent = first !== direct
      && first.attemptSegments.length === direct.attemptSegments.length
      && first.phaseBands.length === direct.phaseBands.length
      && first.phaseCards.length === direct.phaseCards.length
      && JSON.stringify(first) === JSON.stringify(direct)
    out.gantt = { memoHit: second === first, recomputedOnNewRef: third !== first, equivalent }
  } catch (e) { out.errors.push('gantt: ' + ((e && e.message) || String(e))) }

  // ③ H6 巨轮前缀复用：末条变化时前缀 FlatBlock 引用 100% 复用 + 与全量重算标量等价
  try {
    const { createPrefixReusingTurnFlatten } = turnTrace
    const { flattenTurnBlocks } = flattenCore
    const nAssist = __TURN_ASSISTANTS__
    const assistant = (id, overrides) => Object.assign({
      id,
      role: 'assistant',
      content: 'text of ' + id,
      status: 'complete',
      timestamp: 1,
      toolCalls: [
        { id: 'tc-' + id, toolName: 'read', input: {}, status: 'completed', startTime: 1 },
        { id: 'tc2-' + id, toolName: 'bash', input: {}, status: 'completed', startTime: 2 },
      ],
    }, overrides || {})
    const tailId = 'a-' + (nAssist - 1)
    const prefix = Array.from({ length: nAssist - 1 }, (_, i) => assistant('a-' + i))
    const flatten = createPrefixReusingTurnFlatten()
    const before = flatten.flatten(prefix.concat([assistant(tailId, { status: 'streaming', content: 'delta 1' })]))
    const after = flatten.flatten(prefix.concat([assistant(tailId, { status: 'streaming', content: 'delta 1 longertext' })]))
    const firstTailIdx = before.findIndex((fb) => fb.assistantId === tailId)
    let prefixReused = firstTailIdx > 0 && before.length === after.length
    if (prefixReused) {
      for (let i = 0; i < firstTailIdx; i++) {
        if (before[i] !== after[i]) { prefixReused = false; break }
      }
    }
    const reference = flattenTurnBlocks(prefix.concat([assistant(tailId, { status: 'streaming', content: 'delta 1 longertext' })]))
    let equivalent = reference.length === after.length
    if (equivalent) {
      for (let i = 0; i < after.length; i++) {
        if (after[i].assistantId !== reference[i].assistantId) { equivalent = false; break }
      }
    }
    out.giant = { prefixBlocks: firstTailIdx, prefixReused, equivalent }
  } catch (e) { out.errors.push('giant: ' + ((e && e.message) || String(e))) }

  return out
`

const MODULES = [
  { binding: 'traceRows', rel: 'packages/core/src/domain/session-trace/trace-rows.ts' },
  { binding: 'gantt', rel: 'packages/renderer/src/components/panel/workflow-viz/gantt-segments.ts' },
  { binding: 'turnTrace', rel: 'packages/ui/src/features/chat/composables/use-turn-trace.ts' },
  // flattenTurnBlocks 实装在 trace-window.ts（message-turns.ts 只做 turn 分组，无拍平函数）。
  { binding: 'flattenCore', rel: 'packages/core/src/domain/chat/trace-window.ts' },
]

/** 组装断言源：substitutions = 规模参数；prologue 由路由提供（bindings 已就绪的上下文）。 */
function buildDriverSource ({ traceRows, turnAssistants, prologue }) {
  return `${prologue}
${ASSERTIONS_BODY.replace('__TRACE_ROWS__', String(traceRows)).replace('__TURN_ASSISTANTS__', String(turnAssistants))}`
}

function cdpPrologue (repoRoot) {
  const imports = MODULES.map((m) => `  const ${m.binding} = await import('/@fs${path.posix.join(path.resolve(repoRoot), m.rel)}')`).join('\n')
  return `(async () => {\n${imports}\ntry {\n`
}

function cdpEpilogue () {
  return `\n} catch (e) { return { trace: null, gantt: null, giant: null, errors: ['route: ' + ((e && e.message) || String(e))] } }\n})()`
}

/** tsx 子进程 driver：bindings 走绝对路径 import（node 进程内引用恒等天然成立）。 */
function writeSubprocessDriver (repoRoot, traceRows, turnAssistants) {
  const imports = MODULES.map((m) => `const ${m.binding} = await import(${JSON.stringify(path.resolve(repoRoot, m.rel))})`).join('\n')
  const source = `${imports}\nconst out = await (async () => {\n${ASSERTIONS_BODY.replace('__TRACE_ROWS__', String(traceRows)).replace('__TURN_ASSISTANTS__', String(turnAssistants))}\n})()\nconsole.log(JSON.stringify(out))\n`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-path-probe-'))
  const file = path.join(dir, 'driver.mjs')
  fs.writeFileSync(file, source)
  return { file, dir }
}

function runSubprocessRoute (repoRoot, traceRows, turnAssistants, timeoutMs) {
  const { file, dir } = writeSubprocessDriver(repoRoot, traceRows, turnAssistants)
  try {
    const r = spawnSync('node', ['--import', 'tsx', file], { encoding: 'utf8', timeout: timeoutMs, cwd: repoRoot })
    if (r.status !== 0) {
      return { trace: null, gantt: null, giant: null, errors: [`tsx driver exit=${r.status}: ${(r.stderr || '').slice(-400)}`] }
    }
    const line = (r.stdout || '').trim().split('\n').pop() ?? ''
    try { return JSON.parse(line) } catch { return { trace: null, gantt: null, giant: null, errors: [`tsx driver 输出非 JSON: ${line.slice(0, 200)}`] } }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function judgeTraceSegment (res) {
  if (res.trace?.prefixIdentity && res.trace?.equivalent) return { ok: true, line: `TRACE_APPEND_INCREMENTAL rows=${res.trace.rows} prefixReused=${res.trace.reused}/${res.trace.prefixRows}` }
  return { ok: false, line: `TRACE_APPEND_FAIL ${JSON.stringify(res.trace ?? res.errors)}` }
}

function judgeGanttSegment (res) {
  if (res.gantt?.memoHit && res.gantt?.recomputedOnNewRef && res.gantt?.equivalent) return { ok: true, line: 'GANTT_MEMO_HIT' }
  return { ok: false, line: `GANTT_MEMO_FAIL ${JSON.stringify(res.gantt ?? res.errors)}` }
}

function judgeGiantSegment (res) {
  if (res.giant?.prefixReused && res.giant?.equivalent) return { ok: true, line: `GIANT_TURN_PREFIX_REUSE prefixBlocks=${res.giant.prefixBlocks}` }
  return { ok: false, line: `GIANT_TURN_FAIL ${JSON.stringify(res.giant ?? res.errors)}` }
}

function judgeSegment (name, res) {
  if (!res) return { ok: false, line: `${name.toUpperCase()}_FAIL missing` }
  if (name === 'trace') return judgeTraceSegment(res)
  if (name === 'gantt') return judgeGanttSegment(res)
  return judgeGiantSegment(res)
}

function parseCliOptions () {
  const flags = parseFlags()
  if (flags.help || flags.h) { usage(); process.exit(0) }
  const repo = String(flags.repo ?? '')
  if (!repo) { usage(); process.exit(2) }
  return {
    flags,
    repo,
    traceRows: Number(flags['trace-rows'] ?? 5000),
    turnAssistants: Number(flags['turn-assistants'] ?? 297),
    timeoutMs: Number(flags.timeout ?? 240_000),
    offline: flags.offline === true,
    startedAt: Date.now(),
  }
}

/** CDP 路由连接：不可用时打印降级行并返回 null（三段全部降级 tsx 子进程直驱）。 */
async function connectCdpRoute (repo, flags) {
  try {
    const inst = resolveDevInstance(repo, { dataDir: flags['data-dir'], cdpPort: flags['cdp-port'] })
    const cdp = await connectRendererCdp(inst.cdpPort)
    console.log('[probe] CDP route available')
    return cdp
  } catch (e) {
    console.log(`[probe] CDP 路由不可用（${e.message}）——三段全部降级 tsx 子进程直驱`)
    return null
  }
}

/** CDP 路由一次拿到三段；evaluate 失败时合成 errors 结果（与各段缺失同形）。 */
async function runCdpRoute (repo, cdp, traceRows, turnAssistants) {
  const source = buildDriverSource({ traceRows, turnAssistants, prologue: cdpPrologue(repo) }) + cdpEpilogue()
  const result = await evaluatePage(cdp, source).catch((e) => ({
    trace: null, gantt: null, giant: null, errors: [`cdp route: ${e.message}`],
  }))
  cdp.close()
  return result
}

/** 逐段取分：CDP 结果有该段即用，否则降级 tsx 子进程直驱。 */
function collectSegments ({ cdpResult, repo, traceRows, turnAssistants, timeoutMs, startedAt }) {
  const segments = {}
  for (const name of ['trace', 'gantt', 'giant']) {
    if (cdpResult && cdpResult[name]) {
      segments[name] = { res: cdpResult, route: 'cdp' }
      continue
    }
    console.log(`[probe] 段 ${name} CDP 路由不可用（${(cdpResult?.errors ?? ['no cdp']).find((x) => x.startsWith(name)) ?? 'route failed'}）——降级 tsx 子进程直驱`)
    const sub = runSubprocessRoute(repo, traceRows, turnAssistants, Math.max(30_000, timeoutMs - (Date.now() - startedAt)))
    segments[name] = { res: sub, route: 'tsx' }
  }
  return segments
}

/** 输出逐段判定行；任一段失败返回 false。 */
function reportJudgement (segments) {
  let ok = true
  const judge = { trace: judgeSegment('trace', segments.trace.res), gantt: judgeSegment('gantt', segments.gantt.res), giant: judgeSegment('giant', segments.giant.res) }
  for (const [name, j] of Object.entries(judge)) {
    console.log(`${j.line} [route=${segments[name].route}]`)
    if (!j.ok) ok = false
  }
  return ok
}

async function main () {
  const { flags, repo, traceRows, turnAssistants, timeoutMs, offline, startedAt } = parseCliOptions()
  const cdp = offline ? null : await connectCdpRoute(repo, flags)
  const cdpResult = cdp ? await runCdpRoute(repo, cdp, traceRows, turnAssistants) : null
  const segments = collectSegments({ cdpResult, repo, traceRows, turnAssistants, timeoutMs, startedAt })
  if (!reportJudgement(segments)) process.exit(1)
  console.log(`RESULT warm-path-incremental PASS rows=${traceRows} assistants=${turnAssistants} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
}

main().catch((e) => { console.error(`[probe] ${e.stack ?? e.message}`); process.exit(1) })
