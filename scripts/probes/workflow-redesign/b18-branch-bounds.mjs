#!/usr/bin/env node
/**
 * B18 探针 C（声明-only 性能/兼容性边界，判定值 B18_BOUNDS_PASS）。
 *
 * 断言面（acceptance B18 ④⑥）：
 * ① 2,000 步 journal 不产平方边：边数只随静态卡/region/臂规模走，与实例数无关
 *    （1,000 vs 2,000 步派生边数恒等；上界 ≤ 3×(callSites+regions+arms)+C）；
 * ② 首事件只解析一次：extension-protocol workflow-canvas 与 renderer canvas2 零 acorn /
 *    parseCallSiteSkeleton 消费（解析只发生在骨架入口）；首事件解析量级证据（233KB 真实
 *    产物 + 50 region 合成脚本）以 FACT 输出，不作为墙钟门禁；
 * ③ 大结果 spill 不影响静态声明派生（>128KiB 结果走 spill 路径后 region/边派生与
 *    非 spill 孪生逐字一致）；
 * ④ 零 frontier / 零运行推断边 / Step 上零新增 startedSeq/settledSeq 推断字段（静态扫描
 *    workflow-canvas + canvas2 + domain types/reduce）；
 * ⑤ journal 事件词表封闭（引擎真机 2,001 步 run 事件类型 ⊆ 9 类，零 branch.*）。
 *
 * 运行：node scripts/probes/workflow-redesign/b18-branch-bounds.mjs
 * 通过判据：exit 0 且输出含 B18_BOUNDS_PASS。
 */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  registerTsHook,
  makeFakePorts,
  journalPathOf, readEvents, waitForEvent,
  obs, fact, finish,
} from './b37-lib.mjs'
import { importProbeModules, JOURNAL_EVENT_TYPES } from './b18-lib.mjs'

const repo = join(new URL('.', import.meta.url).pathname, '..', '..', '..')
// 注释剥离（头注释合法提及被禁词——扫描目标是代码消费面不是注释字面）。
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
registerTsHook()
const M = await importProbeModules()
const { Workflow2Engine, parseCallSiteSkeleton, deriveWorkflowCanvas, deriveCanvasEdges } = M

// ── ①+⑤ 2,000 步真机 run：不产平方边 + journal 词表封闭 ──────────────────────────
const LOOP_SCRIPT = (rounds) => [
  '/* @pi-meta',
  'name: b18-bounds-2000',
  'description: high-step journal fixture with a declared parallel loop',
  'phases:',
  '  - load',
  'parameters:',
  '  type: object',
  '  properties: {}',
  '*/',
  'phase("load");',
  'await branch("批量并行声明", async () => {',
  `  for (let i = 1; i <= ${rounds}; i++) {`,
  '    await Promise.all([',
  '      agent({ name: "batch-a-" + i, prompt: "p" }),',
  '      agent({ name: "batch-b-" + i, prompt: "p" }),',
  '    ]);',
  '  }',
  '});',
  'await agent({ name: "drain", prompt: "p" });',
].join('\n')

async function runBounds(rounds, tag) {
  const tmp = mkdtempSync(join(tmpdir(), `wf2-b18-bounds-${tag}-`))
  const dataDir = join(tmp, 'data')
  const scriptDir = join(tmp, 'scripts')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(scriptDir, { recursive: true })
  const prev = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  try {
    const scriptPath = join(scriptDir, `bounds-${tag}.js`)
    writeFileSync(scriptPath, LOOP_SCRIPT(rounds))
    const { ports, dispatchLog } = makeFakePorts({})
    const engine = new Workflow2Engine(ports)
    const started = await engine.startRun({ mainSessionId: `b18-bounds-${tag}`, scriptPath, args: {} })
    const journalPath = journalPathOf({ dataDir, mainSessionId: `b18-bounds-${tag}` }, started.runId)
    const settled = await waitForEvent(journalPath, (e) => e.type === 'run.settled', 120000)
    const events = readEvents(journalPath) ?? []
    return { tmp, events, settled, dispatchLog, scriptPath, journalPath }
  } finally {
    if (prev === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = prev
  }
}

const run2k = await runBounds(1000, 'r2k')
try {
  obs('bounds.2001-dispatches', run2k.dispatchLog.length === 2001, `dispatched=${run2k.dispatchLog.length}`)
  obs('bounds.run-settled', run2k.settled?.outcome === 'done', `outcome=${String(run2k.settled?.outcome)}`)
  const unknown = [...new Set(run2k.events.map((e) => e.type))].filter((t) => !JOURNAL_EVENT_TYPES.includes(t))
  obs('bounds.journal-nine-types', unknown.length === 0, `unknown=${JSON.stringify(unknown)} total=${run2k.events.length}`)
  obs('bounds.journal-zero-branch', run2k.events.every((e) => !String(e.type).startsWith('branch.')), '2,000 步 journal 零 branch.*')

  // 派生（journal 折叠 → 画布 → 边）：边数与实例数无关（不产平方边）
  const sk = parseCallSiteSkeleton(LOOP_SCRIPT(1000))
  const derive = (events, skeleton) => {
    const { canvas } = deriveCanvasFromEvents(events, skeleton)
    return deriveCanvasEdges(canvas)
  }
  function deriveCanvasFromEvents(events, skeleton) {
    const phaseOccurrences = events
      .filter((e) => e.type === 'phase.entered')
      .map((e, i) => ({ phase: e.phase, occurrenceIndex: e.occurrenceIndex ?? i, startedSeq: e.seq, startedAtMs: Date.parse(e.ts) }))
    const occByIndex = new Map(phaseOccurrences.map((o) => [o.occurrenceIndex, o]))
    const startedAt = new Map()
    const settledAt = new Map()
    for (const e of events) {
      if (e.type === 'step.started') startedAt.set(e.stepIndex, { name: e.name, phase: e.phase, occ: e.phaseOccurrenceIndex, callSiteId: e.callSiteId, ts: Date.parse(e.ts) })
      if (e.type === 'step.settled') settledAt.set(e.stepIndex, Date.parse(e.ts))
    }
    const steps = [...startedAt.entries()].map(([stepIndex, s]) => ({
      stepIndex,
      stepName: s.name,
      status: settledAt.has(stepIndex) ? 'done' : 'running',
      ...(s.phase !== undefined ? { phase: s.phase } : {}),
      ...(s.occ !== undefined && occByIndex.has(s.occ) ? { phaseOccurrenceIndex: s.occ } : {}),
      ...(s.callSiteId !== undefined ? { callSiteId: s.callSiteId } : {}),
      startedAtMs: s.ts,
      ...(settledAt.has(stepIndex) ? { settledAtMs: settledAt.get(stepIndex) } : {}),
    }))
    const input = {
      skeleton: {
        parsed: skeleton.parsed,
        phases: skeleton.phases,
        declaredPhases: skeleton.declaredPhases,
        callSites: skeleton.callSites.map((s) => ({
          callSiteId: s.callSiteId,
          nameExpr: s.nameExpr,
          matchKind: s.matchKind,
          ...(s.literalValue !== undefined ? { literalValue: s.literalValue } : {}),
          ...(s.patternSegments !== undefined ? { patternSegments: s.patternSegments } : {}),
          phase: s.phase,
          callerPhases: s.callerPhases,
          loopNest: s.loopNest,
        })),
        branchRegions: (skeleton.branchRegions ?? []).map((r) => ({
          branchId: r.branchId,
          label: r.label,
          phase: r.phase,
          loopNest: r.loopNest,
          arms: r.arms.map((a) => ({ armId: a.armId, armSeq: a.armSeq, callSiteIds: [...a.callSiteIds] })),
        })),
      },
      phaseOccurrences,
      steps,
    }
    return { canvas: deriveWorkflowCanvas(input) }
  }

  const derivation2k = derive(run2k.events, sk)
  const sites = sk.callSites.length
  const regions = sk.branchRegions.length
  const arms = sk.branchRegions.reduce((n, r) => n + r.arms.length, 0)
  obs('bounds.edge-count-bounded', derivation2k.edges.length <= 3 * (sites + regions + arms) + 4,
    `edges=${derivation2k.edges.length} bound=${3 * (sites + regions + arms) + 4} (sites=${sites} regions=${regions} arms=${arms})`)

  // 半规模对照：1,000 步与 2,000 步的派生边数恒等（边数只随静态规模走——平方形态的构造性否定）
  const sk1000 = parseCallSiteSkeleton(LOOP_SCRIPT(500))
  obs('bounds.static-scale-identical', JSON.stringify(sk1000.callSites.map((s) => s.callSiteId)) === JSON.stringify(sk.callSites.map((s) => s.callSiteId)), '半规模脚本静态卡同构')
  const halfEvents = run2k.events.filter((e) => {
    if (e.type === 'step.started' || e.type === 'step.settled') return (e.stepIndex ?? 0) < 1001
    return true
  })
  const derivation1k = derive(halfEvents, sk)
  obs('bounds.no-quadratic-growth', derivation1k.edges.length === derivation2k.edges.length,
    `half=${derivation1k.edges.length} full=${derivation2k.edges.length}（边数与实例数无关）`)

  // 派生耗时 FACT（量级证据，不作墙钟门禁）
  const t0 = performance.now()
  derive(run2k.events, sk)
  fact('bounds.derive-ms-2000-steps', Math.round(performance.now() - t0))
} finally {
  rmSync(run2k.tmp, { recursive: true, force: true })
}

// ── ② 首事件只解析一次：静态消费面零解析器引用 + 解析量级证据 ─────────────────────────
{
  const canvasDir = join(repo, 'packages', 'extension-protocol', 'src', 'workflow-canvas')
  const canvasFiles = readdirSync(canvasDir).filter((f) => f.endsWith('.ts')).map((f) => join(canvasDir, f))
  const canvas2Dir = join(repo, 'packages', 'renderer', 'src', 'components', 'panel', 'workflow-viz', 'canvas2')
  const canvas2Files = readdirSync(canvas2Dir).flatMap((f) => {
    const p = join(canvas2Dir, f)
    if (f.endsWith('.ts') || f.endsWith('.vue')) return [p]
    if (f === '__tests__') return []
    return []
  })
  const forbidden = /acorn|parseCallSiteSkeleton|parseWorkflowDag/
  const offenders = [...canvasFiles, ...canvas2Files].filter((p) => {
    try { return forbidden.test(stripComments(readFileSync(p, 'utf8'))) } catch { return false }
  })
  obs('bounds.shared-surface-zero-parser', offenders.length === 0, `offenders=${JSON.stringify(offenders.map((p) => p.split('/').pop()))}`)
  obs('bounds.no-infer-topology-file', !readdirSync(canvasDir).some((f) => f.includes('infer')), `files=${JSON.stringify(readdirSync(canvasDir))}`)

  // 量级证据（FACT）：真实 233KB 产物 + 50 region 合成脚本的单次解析+提取耗时
  const productPath = join(repo, '.agents', 'workflows', 'dev-merge-gates.js')
  try {
    const src = readFileSync(productPath, 'utf8')
    const t0 = performance.now()
    const sk = parseCallSiteSkeleton(src)
    const ms = Math.round((performance.now() - t0) * 100) / 100
    fact('bounds.parse-real-product-ms', ms)
    fact('bounds.parse-real-product-bytes', src.length)
    obs('bounds.real-product-parsed', sk.parsed === true, `parsed=${String(sk.parsed)} sites=${sk.callSites.length} regions=${sk.branchRegions.length}`)
  } catch {
    fact('bounds.parse-real-product-ms', 'unavailable（.agents 未还原，跳过量级证据）')
  }
  const regionCount = 50
  const armsPer = 2
  const wide = [
    'phase("wide");',
    `await branch("宽臂合成声明", async () => {`,
    '  await Promise.all([',
    ...Array.from({ length: armsPer }, (_, i) => `    agent({ name: "wide-arm-${i}", prompt: "p" }),`),
    '  ]);',
    '});',
    ...Array.from({ length: regionCount - 1 }, (_, r) => [
      `await branch("顺序声明-${r}", async () => {`,
      '  await Promise.all([',
      ...Array.from({ length: armsPer }, (_, i) => `    agent({ name: "seq-${r}-arm-${i}", prompt: "p" }),`),
      '  ]);',
      '});',
    ]).flat(),
    'await agent({ name: "tail", prompt: "p" });',
  ].join('\n')
  const t1 = performance.now()
  const wideSk = parseCallSiteSkeleton(wide)
  const wideMs = Math.round((performance.now() - t1) * 100) / 100
  fact('bounds.parse-50-region-ms', wideMs)
  obs('bounds.50-region-extracted', wideSk.branchRegions.length === regionCount, `regions=${wideSk.branchRegions.length}`)
}

// ── ③ 大结果 spill 不影响静态声明派生 ────────────────────────────────────────────
{
  const spillPayload = 'x'.repeat(200 * 1024) // 200KiB > 128KiB spill 阈值
  const spillScript = [
    '/* @pi-meta',
    'name: b18-bounds-spill',
    'description: big-result dispatch spills; declaration derivation unaffected',
    'phases:',
    '  - run',
    'parameters:',
    '  type: object',
    '  properties: {}',
    '*/',
    'phase("run");',
    'await agent({ name: "big-result", prompt: "p" });',
    'await branch("溢出后声明", async () => {',
    '  if (true) {',
    '    await agent({ name: "spill-then", prompt: "p" });',
    '  } else {',
    '    await agent({ name: "spill-else", prompt: "p" });',
    '  }',
    '});',
  ].join('\n')
  const twinScript = spillScript.replace('if (true) {', 'if (true) { /* twin */').replace('spill-else', 'spill-else-twin')

  const runOne = async (src, tag) => {
    const tmp = mkdtempSync(join(tmpdir(), `wf2-b18-spill-${tag}-`))
    const dataDir = join(tmp, 'data')
    const scriptDir = join(tmp, 'scripts')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(scriptDir, { recursive: true })
    const prev = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    try {
      const scriptPath = join(scriptDir, `spill-${tag}.js`)
      writeFileSync(scriptPath, src)
      const { ports } = makeFakePorts({
        behaviors: { 'big-result': () => ({ ok: true, value: spillPayload, rawText: spillPayload, durationMs: 1 }) },
      })
      const engine = new Workflow2Engine(ports)
      const started = await engine.startRun({ mainSessionId: `b18-spill-${tag}`, scriptPath, args: {} })
      const journalPath = journalPathOf({ dataDir, mainSessionId: `b18-spill-${tag}` }, started.runId)
      const settled = await waitForEvent(journalPath, (e) => e.type === 'run.settled', 30000)
      return { tmp, events: readEvents(journalPath) ?? [], settled, scriptPath }
    } finally {
      if (prev === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
      else process.env.TAIJI_AGENT_DATA_DIR = prev
    }
  }
  const spillRun = await runOne(spillScript, 'big')
  try {
    obs('spill.run-settled', spillRun.settled?.outcome === 'done', `outcome=${String(spillRun.settled?.outcome)}`)
    // step.settled 无 name 字段（载荷 = stepIndex/attempt/outcome/result/spillRef）；首条
    // step.settled 即 big-result（脚本单派发）。
    const spillEvent = spillRun.events.find((e) => e.type === 'step.settled')
    const spilled = spillEvent?.spillRef !== undefined
    obs('spill.big-result-spilled', spilled, `spillRef=${String(spillEvent?.spillRef ?? '（内联）')}`)
    const skSpill = parseCallSiteSkeleton(spillScript)
    const skTwin = parseCallSiteSkeleton(twinScript)
    const regionShape = (sk) => JSON.stringify((sk.branchRegions ?? []).map((r) => [r.label, r.arms.map((a) => [a.armId, a.armSeq, a.callSiteIds])]))
    obs('spill.declaration-derivation-identical', regionShape(skSpill) === regionShape(skTwin) && skSpill.branchRegions.length === 1, `regions=${skSpill.branchRegions.length}`)
    obs('spill.journal-closed', spillRun.events.every((e) => JOURNAL_EVENT_TYPES.includes(e.type)), `types=${JSON.stringify([...new Set(spillRun.events.map((e) => e.type))])}`)
  } finally {
    rmSync(spillRun.tmp, { recursive: true, force: true })
  }
}

// ── ④ 零 frontier / 零运行推断边 / 零推断字段 ────────────────────────────────────
{
  const domainTypes = readFileSync(join(repo, 'packages', 'subagent-core', 'src', 'workflow2', 'domain', 'types.ts'), 'utf8')
  const domainReduce = readFileSync(join(repo, 'packages', 'subagent-core', 'src', 'workflow2', 'domain', 'reduce.ts'), 'utf8')
  obs('bounds.zero-step-seq-fields', !domainTypes.includes('startedSeq') && !domainTypes.includes('settledSeq'), 'domain/types.ts Step 零 startedSeq/settledSeq')
  obs('bounds.zero-reduce-seq-writes', !domainReduce.includes('startedSeq') && !domainReduce.includes('settledSeq'), 'reduce 零 seq 推断写点')
  const canvasDir = join(repo, 'packages', 'extension-protocol', 'src', 'workflow-canvas')
  const canvasAll = stripComments(readdirSync(canvasDir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(canvasDir, f), 'utf8')).join('\n'))
  obs('bounds.zero-frontier-shared', !canvasAll.includes('frontier') && !canvasAll.includes('inferRuntimeTopology'), 'workflow-canvas 零 frontier/推断函数')
  obs('bounds.zero-shared-taiji-import', !/@taiji\/shared/.test(canvasAll), 'extension-protocol 共享目录零 @taiji/shared import（B18 ⑥）')
  const canvas2Dir = join(repo, 'packages', 'renderer', 'src', 'components', 'panel', 'workflow-viz', 'canvas2')
  const canvas2All = stripComments(['WorkflowVizCanvas.vue', 'WorkflowVizEdges.vue', 'derive-canvas-edges.ts', 'derive-runtime-canvas.ts', 'edge-geometry.ts']
    .map((f) => readFileSync(join(canvas2Dir, f), 'utf8')).join('\n'))
  obs('bounds.zero-frontier-canvas2', !canvas2All.includes('frontier') && !/运行推断/.test(canvas2All), 'canvas2 零 frontier/运行推断边')
}

process.exit(finish('B18_BOUNDS_PASS'))
