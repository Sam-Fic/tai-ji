#!/usr/bin/env node
/**
 * B1 轻量探针：WORKFLOW_RUN_MACHINE 正反双向全转移 + 纯函数 reduce() 折叠验证。
 *
 * 轻量形态：零真实 pi、零 worker——直接 import workflow2 领域/存储/引擎模块驱动
 * （Node 24 strip-only 加载 TS；经 data: URL resolve 钩子补齐仓内 extensionless
 * TS import 的 .ts 扩展名，注册后仅影响本进程）。按 acceptance.md B1 行逐断言：
 *   - terminal 拒任何事件（9 类事件逐类枚举拒止）
 *   - interrupted 拒派发与 run.logged，允许 model.overridden / run.resumed /
 *     run.settled(cancelled)（guard：非 cancelled 一律表外拒止）
 *   - running 拒重复 run.resumed
 *   - phase.entered 生成独立 PhaseOccurrence（同 phase 重入不合并）
 *   - step.started.phaseOccurrenceIndex 强归属（越界/矛盾即拒）
 *   - 累计计数 steps.size 与 usageTotal.input 前后增长（后 > 前）
 *   - engine.setModel 模型覆盖发射路径（running/interrupted 允许、terminal 拒）
 *
 * mkdtemp 自建自清；TAIJI_AGENT_DATA_DIR 指向临时目录，绝不触碰 ~/.taiji。
 */
import { register } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')

// ── TS resolve 钩子（data: URL 注入；仅补 extensionless 相对 import 的 .ts）────
const HOOK_SRC = `
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[a-z]+$/.test(specifier)) {
    const parentPath = context.parentURL ? fileURLToPath(context.parentURL) : undefined;
    if (parentPath !== undefined) {
      const candidate = fileURLToPath(new URL(specifier, context.parentURL)) + '.ts';
      if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
    }
  }
  return nextResolve(specifier, context);
}
`
register('data:text/javascript,' + encodeURIComponent(HOOK_SRC), import.meta.url)

// ── 隔离环境（mkdtemp 自建自清；env 数据根指向临时目录）────────────────────────
const rig = mkdtempSync(join(tmpdir(), 'wf2-b1-'))
const dataDir = join(rig, 'data')
mkdirSync(dataDir, { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dataDir

const wf2 = join(repo, 'packages', 'subagent-core', 'src', 'workflow2')
const { transitionLifecycle } = await import(join(wf2, 'domain', 'machine.ts'))
const { reduce, applyEvent } = await import(join(wf2, 'domain', 'reduce.ts'))
const { generateWorkflowRunId } = await import(join(wf2, 'domain', 'ids.ts'))
const { IllegalTransitionError, JournalCorruptedError } = await import(join(wf2, 'domain', 'types.ts'))
const { JournalWriter, readJournalEvents, workflowRunJournalPath } = await import(join(wf2, 'storage', 'journal-store.ts'))
const { Workflow2Engine, Workflow2Error } = await import(join(wf2, 'engine', 'engine.ts'))

// ── 断言记账（含失败结构化诊断）──────────────────────────────────────────────
const results = []
function obs(id, ok, detail) {
  results.push({ id, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'FAIL'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function finish(label) {
  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
  if (failed.length > 0) {
    for (const f of failed) process.stdout.write(`DIAG FAIL ${f.id} :: ${f.detail}\n`)
    return 1
  }
  if (results.length === 0) return 1 // 零断言 = 假绿，恒非零
  return 0
}
function throwsIllegal(fn) {
  try {
    fn()
    return false
  } catch (err) {
    return err instanceof IllegalTransitionError
  }
}

// ── 事件工厂（seq 从 1 严格 +1；ts 单调）────────────────────────────────────
function makeFactory() {
  let seq = 0
  const baseTs = 1_700_000_000_000
  return (payload) => ({ v: 1, seq: ++seq, ts: baseTs + seq, ...payload })
}

function createdPayload(runId) {
  return {
    type: 'run.created', runId, rootSessionId: 'probe-b1-session', workflowName: 'b1-demo',
    displayScriptPath: '/display-only/b1-demo.js', scriptSource: 'log("b1");', args: { topic: 'x' },
  }
}

/** 折叠一段事件流（严格按序 applyEvent 链）。 */
function fold(events) {
  let view
  for (const e of events) view = applyEvent(view, e)
  return view
}

/** 深比较（覆盖 Map / 数组 / plain object）。 */
function deepEqual(a, b) {
  if (a === b) return true
  if (!bothObjects(a, b)) return false
  if (a instanceof Map && b instanceof Map) return mapsEqual(a, b)
  if (Array.isArray(a) !== Array.isArray(b)) return false
  return plainObjectsEqual(a, b)
}

function bothObjects(a, b) {
  return typeof a === 'object' && typeof b === 'object' && a !== null && b !== null
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false
  for (const [k, v] of a) if (!b.has(k) || !deepEqual(v, b.get(k))) return false
  return true
}

function plainObjectsEqual(a, b) {
  const ka = Object.keys(a), kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (!deepEqual(a[k], b[k])) return false
  return true
}

const allEventTypes = ['run.created', 'phase.entered', 'step.started', 'step.settled', 'run.logged', 'model.overridden', 'run.interrupted', 'run.resumed', 'run.settled']

function sampleEvent(next, type, prevSeq) {
  // 表外拒止断言的逐类最小载荷：机器转移先于载荷校验（applyEvent 首行 transitionLifecycle），
  // 非法转移在载荷判定前抛出——最小载荷足以证明「状态位拒止」本身。
  switch (type) {
    case 'run.created': return next(createdPayload('wf2-1999999999999-aaaaaaaaaaaa'))
    case 'phase.entered': return next({ type, occurrenceIndex: 99, phase: 'ghost' })
    case 'step.started': return next({ type, stepIndex: 99, attempt: 1, name: 'ghost', inputHash: 'h', reuse: false })
    case 'step.settled': return next({ type, stepIndex: 99, attempt: 1, outcome: 'done', durationMs: 1 })
    case 'run.logged': return next({ type, level: 'log', message: 'm' })
    case 'model.overridden': return next({ type, provider: 'p', modelId: 'm' })
    case 'run.interrupted': return next({ type, cause: 'shutdown', reason: 'r' })
    case 'run.resumed': return next({ type, host: 'pid-1', replayCount: 0, redispatchCount: 0 })
    case 'run.settled': return next({ type, outcome: 'done' })
    default: throw new Error(`unknown event type: ${type} (seq anchor ${prevSeq})`)
  }
}

// ═══ 1. 正向：8 条合法转移逐条（正反双向的「正」半边）═════════════════════════
{
  const positives = [
    ['init→running(run.created)', 'init', { type: 'run.created' }, 'running'],
    ['running→running(phase.entered)', 'running', { type: 'phase.entered', occurrenceIndex: 0, phase: 'p' }, 'running'],
    ['running→running(step.started)', 'running', { type: 'step.started', stepIndex: 0, attempt: 1, name: 's', inputHash: 'h', reuse: false }, 'running'],
    ['running→running(step.settled)', 'running', { type: 'step.settled', stepIndex: 0, attempt: 1, outcome: 'done', durationMs: 1 }, 'running'],
    ['running→running(run.logged)', 'running', { type: 'run.logged', level: 'log', message: 'm' }, 'running'],
    ['running→running(model.overridden)', 'running', { type: 'model.overridden', provider: 'p', modelId: 'm' }, 'running'],
    ['running→interrupted(run.interrupted)', 'running', { type: 'run.interrupted', cause: 'shutdown', reason: 'r' }, 'interrupted'],
    ['running→terminal(run.settled)', 'running', { type: 'run.settled', outcome: 'done' }, 'terminal'],
    ['interrupted→interrupted(model.overridden)', 'interrupted', { type: 'model.overridden', provider: 'p', modelId: 'm' }, 'interrupted'],
    ['interrupted→running(run.resumed)', 'interrupted', { type: 'run.resumed', host: 'pid-1', replayCount: 0, redispatchCount: 0 }, 'running'],
    ['interrupted→terminal(run.settled cancelled)', 'interrupted', { type: 'run.settled', outcome: 'cancelled' }, 'terminal'],
  ]
  const bad = positives.filter(([label, from, event, want]) => {
    try { return transitionLifecycle(from, event) !== want } catch { return true }
  })
  obs('b1.machine.positive-edges', bad.length === 0, bad.length === 0 ? `${positives.length} legal edges all reach expected state` : `failed edges: ${bad.map((b) => b[0]).join(', ')}`)
}

// ═══ 2. terminal 拒任何事件（逐事件类枚举拒止）══════════════════════════════
{
  const next = makeFactory()
  const runId = generateWorkflowRunId()
  const events = [
    next(createdPayload(runId)),
    next({ type: 'phase.entered', occurrenceIndex: 0, phase: 'review' }),
    next({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', inputHash: 'h0', reuse: false }),
    next({ type: 'step.settled', stepIndex: 0, attempt: 1, outcome: 'done', durationMs: 5 }),
    next({ type: 'run.settled', outcome: 'done' }),
  ]
  const terminalView = fold(events)
  obs('b1.terminal.setup', terminalView.lifecycle === 'terminal' && terminalView.outcome === 'done',
    `lifecycle=${terminalView.lifecycle} outcome=${terminalView.outcome}`)
  for (const type of allEventTypes) {
    let rejected = false
    let detail = 'no throw'
    try {
      const e = sampleEvent(makeFactoryAt(events.length + 1), type)
      applyEvent(terminalView, e)
    } catch (err) {
      rejected = err instanceof IllegalTransitionError
      detail = err instanceof IllegalTransitionError ? 'IllegalTransitionError' : `wrong error: ${err?.constructor?.name}: ${err?.message}`
    }
    obs(`b1.terminal.reject.${type}`, rejected, rejected ? 'absorbed (IllegalTransitionError)' : detail)
  }
}
/** 带起始 seq 的工厂（对已折叠流的后续事件构造）。 */
function makeFactoryAt(startSeq) {
  let seq = startSeq - 1
  const baseTs = 1_700_000_000_000
  return (payload) => ({ v: 1, seq: ++seq, ts: baseTs + seq, ...payload })
}

// ═══ 3. interrupted 受限出边（拒派发与日志；允许三边）═════════════════════════
{
  const next = makeFactory()
  const runId = generateWorkflowRunId()
  const events = [
    next(createdPayload(runId)),
    next({ type: 'phase.entered', occurrenceIndex: 0, phase: 'review' }),
    next({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', phaseOccurrenceIndex: 0, inputHash: 'h0', reuse: false }),
    next({ type: 'run.interrupted', cause: 'shutdown', reason: 'shutdown requested' }),
  ]
  const interruptedView = fold(events)
  obs('b1.interrupted.setup', interruptedView.lifecycle === 'interrupted' && interruptedView.interruptCause === 'shutdown',
    `lifecycle=${interruptedView.lifecycle} cause=${interruptedView.interruptCause}`)

  // 拒：派发族 + 日志（+ 阶段推进同属表外）
  for (const type of ['phase.entered', 'step.started', 'step.settled', 'run.logged']) {
    obs(`b1.interrupted.reject.${type}`, throwsIllegal(() => applyEvent(interruptedView, sampleEvent(makeFactoryAt(events.length + 1), type))),
      'dispatch/log/phase edges are off-table from interrupted')
  }

  // 允许边 ①：model.overridden → 后写覆盖（折叠进 modelOverride）
  {
    const after = applyEvent(interruptedView, makeFactoryAt(events.length + 1)({ type: 'model.overridden', provider: 'prov-a', modelId: 'model-a', thinkingLevel: 'low' }))
    obs('b1.interrupted.allow.model-overridden',
      after.lifecycle === 'interrupted' && after.modelOverride?.provider === 'prov-a' && after.modelOverride?.modelId === 'model-a' && after.modelOverride?.thinkingLevel === 'low',
      `lifecycle=${after.lifecycle} modelOverride=${JSON.stringify(after.modelOverride)}`)
  }
  // 允许边 ②：run.resumed → running
  {
    const after = applyEvent(interruptedView, makeFactoryAt(events.length + 1)({ type: 'run.resumed', host: 'pid-42', replayCount: 0, redispatchCount: 1 }))
    obs('b1.interrupted.allow.resume', after.lifecycle === 'running', `lifecycle=${after.lifecycle}`)
  }
  // 允许边 ③：run.settled(cancelled) → terminal + I4 在途步骤原子收敛
  {
    const after = applyEvent(interruptedView, makeFactoryAt(events.length + 1)({ type: 'run.settled', outcome: 'cancelled', error: 'user abort' }))
    const step = after.steps.get(0)
    obs('b1.interrupted.allow.settle-cancelled',
      after.lifecycle === 'terminal' && after.outcome === 'cancelled' && step?.status === 'cancelled' && typeof step?.settledAt === 'number',
      `lifecycle=${after.lifecycle} outcome=${after.outcome} step0=${step?.status} settledAt=${typeof step?.settledAt}`)
  }
  // guard：interrupted + run.settled 非 cancelled 一律表外
  {
    const badOutcomes = ['done', 'partially_succeeded', 'failed'].filter((outcome) =>
      !throwsIllegal(() => applyEvent(interruptedView, makeFactoryAt(events.length + 1)({ type: 'run.settled', outcome }))))
    obs('b1.interrupted.guard.settled-noncancelled', badOutcomes.length === 0,
      badOutcomes.length === 0 ? 'done/partially_succeeded/failed all rejected by guard' : `leaked outcomes: ${badOutcomes.join(',')}`)
  }
}

// ═══ 4. running 拒重复 run.resumed ══════════════════════════════════════════
{
  const next = makeFactory()
  const fresh = fold([next(createdPayload(generateWorkflowRunId()))])
  obs('b1.running.reject.resume-on-running',
    throwsIllegal(() => applyEvent(fresh, makeFactoryAt(2)({ type: 'run.resumed', host: 'pid-1', replayCount: 0, redispatchCount: 0 }))),
    'running + run.resumed is off-table (no duplicate resume edge)')

  // resume 后再次 resume：同一条边（running 态 + run.resumed）拒止
  const next2 = makeFactory()
  const events2 = [
    next2(createdPayload(generateWorkflowRunId())),
    next2({ type: 'run.interrupted', cause: 'crash', reason: 'worker died' }),
    next2({ type: 'run.resumed', host: 'pid-1', replayCount: 0, redispatchCount: 0 }),
  ]
  const resumedOnce = fold(events2)
  obs('b1.running.reject.resume-after-resume',
    resumedOnce.lifecycle === 'running' && throwsIllegal(() => applyEvent(resumedOnce, makeFactoryAt(events2.length + 1)({ type: 'run.resumed', host: 'pid-2', replayCount: 0, redispatchCount: 0 }))),
    `after first resume lifecycle=${resumedOnce.lifecycle}; second run.resumed rejected`)
}

// ═══ 5. phase.entered 独立 PhaseOccurrence（同 phase 重入不合并）══════════════
{
  const next = makeFactory()
  const mkStep = (idx, occ) => next({ type: 'step.started', stepIndex: idx, attempt: 1, name: `s${idx}`, phaseOccurrenceIndex: occ, reuse: false })
  const events = [
    next(createdPayload(generateWorkflowRunId())),
    next({ type: 'phase.entered', occurrenceIndex: 0, phase: 'review' }),   // Cycle 1 review
    mkStep(0, 0),
    next({ type: 'phase.entered', occurrenceIndex: 1, phase: 'fix' }),
    mkStep(1, 1),
    next({ type: 'phase.entered', occurrenceIndex: 2, phase: 'review' }),   // Cycle 2 review（同名重入）
    mkStep(2, 2),
    mkStep(3, 2),
  ]
  const view = fold(events)
  const occ = view.phaseOccurrences
  const distinctObjects = occ[0] !== occ[2] && occ[0].occurrenceIndex !== occ[2].occurrenceIndex
  obs('b1.phase.independent-occurrences',
    occ.length === 3
    && occ.every((o, i) => o.occurrenceIndex === i)
    && occ[0].phase === 'review' && occ[2].phase === 'review' && distinctObjects
    && deepEqual(occ[0].stepIndices, [0]) && deepEqual(occ[1].stepIndices, [1]) && deepEqual(occ[2].stepIndices, [2, 3]),
    `occurrences=${occ.length} phases=[${occ.map((o) => o.phase).join(',')}] stepIndices=[${occ.map((o) => JSON.stringify(o.stepIndices)).join(',')}]`)

  // occurrenceIndex 回退（非单调）→ 流漂移硬拒
  const next2 = makeFactory()
  const drift = [
    next2(createdPayload(generateWorkflowRunId())),
    next2({ type: 'phase.entered', occurrenceIndex: 0, phase: 'a' }),
    next2({ type: 'phase.entered', occurrenceIndex: 0, phase: 'b' }),
  ]
  let monotonicRejected = false
  try { fold(drift) } catch (err) { monotonicRejected = err instanceof JournalCorruptedError }
  obs('b1.phase.occurrence-monotonic', monotonicRejected, 'non-monotonic occurrenceIndex → JournalCorruptedError')
}

// ═══ 6. step.started.phaseOccurrenceIndex 强归属 ═════════════════════════════
{
  const next = makeFactory()
  const events = [
    next(createdPayload(generateWorkflowRunId())),
    next({ type: 'phase.entered', occurrenceIndex: 0, phase: 'review' }),
    next({ type: 'phase.entered', occurrenceIndex: 1, phase: 'fix' }),
    next({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', phaseOccurrenceIndex: 1, reuse: false }),
  ]
  const view = fold(events)
  const step = view.steps.get(0)
  const strongBind = deepEqual(view.phaseOccurrences[1].stepIndices, [0])
    && deepEqual(view.phaseOccurrences[0].stepIndices, [])
    && step.phaseOccurrenceIndex === 1 && step.phase === 'fix'
  obs('b1.step.attribution.strong-bind', strongBind,
    `step0 occ=${step?.phaseOccurrenceIndex} phase=${step?.phase} occ1.stepIndices=${JSON.stringify(view.phaseOccurrences[1].stepIndices)}`)

  // 越界归属（实例不存在）→ 硬拒
  const next2 = makeFactory()
  let unknownRejected = false
  try {
    fold([
      next2(createdPayload(generateWorkflowRunId())),
      next2({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', phaseOccurrenceIndex: 7, reuse: false }),
    ])
  } catch (err) { unknownRejected = err instanceof JournalCorruptedError }
  obs('b1.step.attribution.unknown-index', unknownRejected, 'binding unknown occurrenceIndex → JournalCorruptedError')

  // phase 矛盾（step.phase 与归属实例 phase 不一致）→ 硬拒
  const next3 = makeFactory()
  let contradictionRejected = false
  try {
    fold([
      next3(createdPayload(generateWorkflowRunId())),
      next3({ type: 'phase.entered', occurrenceIndex: 0, phase: 'review' }),
      next3({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', phaseOccurrenceIndex: 0, phase: 'fix', reuse: false }),
    ])
  } catch (err) { contradictionRejected = err instanceof JournalCorruptedError }
  obs('b1.step.attribution.phase-contradiction', contradictionRejected, 'contradictory step phase vs bound occurrence → JournalCorruptedError')
}

// ═══ 7. 累计计数：steps.size 与 usageTotal.input 前后增长（后 > 前）═══════════
{
  const next = makeFactory()
  const events = [next(createdPayload(generateWorkflowRunId()))]
  const beforeSteps = fold(events).steps.size
  const beforeInput = fold(events).usageTotal.input
  events.push(
    next({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', reuse: false }),
    next({ type: 'step.settled', stepIndex: 0, attempt: 1, outcome: 'done', durationMs: 3, usage: { input: 120, output: 30, totalTokens: 150 } }),
    next({ type: 'step.started', stepIndex: 1, attempt: 1, name: 's1', reuse: false }),
    next({ type: 'step.settled', stepIndex: 1, attempt: 1, outcome: 'done', durationMs: 4, usage: { input: 80, output: 20, totalTokens: 100 } }),
  )
  const mid = fold(events.slice(0, 3))
  const after = fold(events)
  obs('b1.counter.steps-grow', beforeSteps === 0 && mid.steps.size === 1 && after.steps.size === 2 && after.steps.size > beforeSteps,
    `steps.size before=${beforeSteps} mid=${mid.steps.size} after=${after.steps.size} (after>before)`)
  obs('b1.counter.usage-grows', beforeInput === 0 && mid.usageTotal.input === 120 && after.usageTotal.input === 200 && after.usageTotal.totalTokens === 250 && after.usageTotal.input > mid.usageTotal.input && mid.usageTotal.input > beforeInput,
    `usageTotal.input before=${beforeInput} mid=${mid.usageTotal.input} after=${after.usageTotal.input} (strictly increasing; totalTokens after=${after.usageTotal.totalTokens})`)
}

// ═══ 8. 单源折叠：reduce(全流) ≡ 增量 applyEvent 链 ══════════════════════════
{
  const next = makeFactory()
  const events = [
    next(createdPayload(generateWorkflowRunId())),
    next({ type: 'phase.entered', occurrenceIndex: 0, phase: 'review' }),
    next({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', phaseOccurrenceIndex: 0, reuse: false }),
    next({ type: 'run.logged', level: 'log', message: 'working', phaseOccurrenceIndex: 0, phase: 'review' }),
    next({ type: 'step.settled', stepIndex: 0, attempt: 1, outcome: 'done', durationMs: 3, usage: { input: 5, output: 5, totalTokens: 10 } }),
    next({ type: 'model.overridden', provider: 'p', modelId: 'm' }),
    next({ type: 'run.interrupted', cause: 'shutdown', reason: 'r' }),
    next({ type: 'run.resumed', host: 'pid-1', replayCount: 1, redispatchCount: 0 }),
    next({ type: 'run.settled', outcome: 'done' }),
  ]
  const viaReduce = reduce(events)
  const viaChain = fold(events)
  const same = deepEqual(viaReduce, viaChain)
    && viaReduce.lifecycle === 'terminal' && viaReduce.outcome === 'done'
    && viaReduce.logs.length === 1 && viaReduce.modelOverride?.modelId === 'm'
  obs('b1.fold.reduce-equals-incremental', same,
    `reduce(events) ≡ chained applyEvent; terminal=${viaReduce.lifecycle}/${viaReduce.outcome} logs=${viaReduce.logs.length}`)
}

// ═══ 9. engine.setModel 模型覆盖发射路径（running/interrupted 允许、terminal 拒）══
{
  const sid = 'probe-b1-session'
  const runsDir = join(dataDir, 'ext-sessions', sid, 'workflow', 'runs')
  const stubPorts = {
    dispatchStep: async () => { throw new Error('dispatch not used in B1') },
    assertModelAvailable: () => {},
    registerPending: () => {},
    unregisterPending: () => {},
    deliverSettlement: () => {},
    workspace: rig,
  }
  // 路径护栏：env 通道与显式 dataDir 公式同目录，且整个落点在临时隔离区内
  const explicitPath = workflowRunJournalPath(sid, generateWorkflowRunId(), dataDir)
  obs('b1.rig.path-guard', explicitPath.startsWith(rig) && explicitPath.startsWith(runsDir) && existsSync(dataDir),
    `journal path formula inside rig: ${explicitPath}`)

  const engine = new Workflow2Engine(stubPorts)
  obs('b1.engine.setModel.signature', typeof engine.setModel === 'function' && engine.setModel.length === 5,
    `setModel type=${typeof engine.setModel} arity=${engine.setModel.length} (rootSessionId, runId, provider, modelId, thinkingLevel?)`)

  // interrupted 态磁盘 run → setModel 落 model.overridden 并进折叠
  {
    const runId = generateWorkflowRunId()
    const path = workflowRunJournalPath(sid, runId, dataDir)
    const writer = new JournalWriter(path, 1)
    await writer.append({ type: 'run.created', runId, rootSessionId: sid, workflowName: 'b1-model', displayScriptPath: '/d/m.js', scriptSource: 'log(1);', args: {} })
    await writer.append({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', inputHash: 'h', reuse: false })
    await writer.append({ type: 'run.interrupted', cause: 'shutdown', reason: 'paused' })
    await writer.flush()
    await engine.setModel(sid, runId, 'mockprov', 'mock-model-b', 'high')
    const events = readJournalEvents(path)
    const view = reduce(events)
    const last = events[events.length - 1]
    obs('b1.engine.setModel.interrupted',
      last.type === 'model.overridden' && last.seq === 4
      && view.modelOverride?.provider === 'mockprov' && view.modelOverride?.modelId === 'mock-model-b' && view.modelOverride?.thinkingLevel === 'high'
      && view.lifecycle === 'interrupted',
      `last event=${last.type}#${last.seq} modelOverride=${JSON.stringify(view.modelOverride)} lifecycle=${view.lifecycle}`)
  }
  // running 态磁盘 run → M6 稳态单写者归属后 fail-fast（running = 活宿主 worker 推进中，
  // 外部进程 editJournal 就是第二写者）；探针直写 settler 收终后 terminal → 拒且零写入。
  {
    const runId = generateWorkflowRunId()
    const path = workflowRunJournalPath(sid, runId, dataDir)
    const writer = new JournalWriter(path, 1)
    await writer.append({ type: 'run.created', runId, rootSessionId: sid, workflowName: 'b1-model-run', displayScriptPath: '/d/m2.js', scriptSource: 'log(1);', args: {} })
    await writer.flush()
    const bytesBeforeRunning = readFileSync(path)
    let runningRejected = false
    let runningCode = ''
    try {
      await engine.setModel(sid, runId, 'prov-r', 'model-r')
    } catch (err) {
      runningRejected = err instanceof Workflow2Error && err.code === 'run_already_running'
      runningCode = err instanceof Workflow2Error ? err.code : err?.message
    }
    obs('b1.engine.setModel.running', runningRejected && bytesBeforeRunning.equals(readFileSync(path)),
      `running disk setModel → ${runningRejected ? `rejected (${runningCode})` : 'NOT rejected'}; journal bytes unchanged=${bytesBeforeRunning.equals(readFileSync(path))}`)
    // 外部追加后 seq 计数与旧 writer 脱钩：按当前事件数重建 settler（生产同式）——探针直写等价
    // 「属主宿主自己收终」，绕开磁盘写门归属判定（第二写者禁令针对的是外部进程写活 run）。
    const settler = new JournalWriter(path, readJournalEvents(path).length + 1)
    await settler.append({ type: 'run.settled', outcome: 'done' })
    await settler.flush()
    const bytesBefore = readFileSync(path)
    let terminalRejected = false
    let code = ''
    try {
      await engine.setModel(sid, runId, 'prov-x', 'model-x')
    } catch (err) {
      terminalRejected = err instanceof Workflow2Error && err.code === 'already_terminal'
      code = err instanceof Workflow2Error ? err.code : err?.message
    }
    const bytesAfter = readFileSync(path)
    obs('b1.engine.setModel.terminal-reject', terminalRejected && bytesBefore.equals(bytesAfter),
      `terminal setModel → ${terminalRejected ? `rejected (${code})` : 'NOT rejected'}; journal bytes unchanged=${bytesBefore.equals(bytesAfter)}`)
  }
}

// ── 收尾：清理 + 终判 ────────────────────────────────────────────────────────
rmSync(rig, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
const code = finish('b1')
process.stdout.write(`${code === 0 ? 'B1_PASS' : 'B1_FAIL'}\n`)
process.exit(code)
