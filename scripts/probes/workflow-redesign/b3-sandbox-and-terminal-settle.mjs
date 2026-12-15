#!/usr/bin/env node
/**
 * B3 真机探针：双运行时 Worker 沙箱安全边界 + resume 前置抛异常的终局原子收敛。
 *
 * ① 沙箱拦截矩阵（Node 24 台架 + 打包 pi Bun 真机双跑）：require("./x.cjs") /
 *   绝对路径 / 第三方包 / bun:* / node:module / node:worker_threads /
 *   globalThis.require 全部同步抛 sandbox_require_forbidden；node:fs 放行；
 *   IIFE 闭包零宿主变量泄漏；$CTX 只读（frozen + 写入无效）；不可克隆返回值经
 *   _safePost 转 value_not_clonable 结构化错误（run.settled failed）。
 * ② resume 校验通过后脚本在原断点前抛异常（外部世界变化的 #01a25df8 原型）：
 *   run.settled(failed) 原子收敛原断点 Step(0) 为 cancelled（零 running 残留）。
 *
 * 运行：node scripts/probes/workflow-redesign/b3-sandbox-and-terminal-settle.mjs
 * 通过判据：exit 0 且输出含 B3_PASS。
 */
import { writeFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  registerTsHook, importEngine, createEngineRig, makeFakePorts, deferred,
  journalPathOf, readEvents, waitForEvent, waitForView, waitFor,
  writeWorkflowScript, obs, fact, finish,
  createRigDirs, startRig, spawnPiBase, waitReady, rootSessionId, waitIdle, cleanup, readPiJournal,
} from './b37-lib.mjs'

const LABEL = 'B3'
registerTsHook()

// ── 沙箱矩阵脚本（双运行时同一段源码；require 结果矩阵 + 闭包/$CTX 断言）────────
function matrixScriptSource() {
  return `const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

// 真实落一个本地 .cjs（证明拦截来自沙箱门禁而非文件缺席）
const helperPath = path.join(os.tmpdir(), "wf2-b3-helper-" + $CTX.runId + ".cjs");
fs.writeFileSync(helperPath, "module.exports = { v: 1 };");

const R = {};
const probe = (id, fn) => {
  try {
    const v = fn();
    R[id] = "returned:" + String(typeof v);
  } catch (e) {
    R[id] = e && e.code === "sandbox_require_forbidden" ? "forbidden" : "other:" + String((e && e.code) || e);
  }
};

probe("relative_cjs", () => require("." + "/x.cjs")); // 动态拼摸躲开静态防呆闸（探针目标 = 运行时门禁，非静态闸）
probe("absolute_path", () => require(helperPath));
probe("third_party", () => require("left-pad"));
probe("bun_ffi", () => require("bun:ffi"));
probe("node_module", () => require("node:module"));
probe("node_worker_threads", () => require("node:worker_threads"));
probe("global_this_require", () => globalThis.require("node:worker_threads"));

// 允许通道：Node 内置放行
R.node_fs_allowed = typeof require("node:fs").statSync === "function" ? "allowed" : "broken";
R.node_path_allowed = typeof require("node:path").join === "function" ? "allowed" : "broken";

// IIFE 闭包零宿主变量泄漏（Function 构造器作用域 = 全局；宿主 bootstrap 标识不可见）
R.leak_worker = typeof __worker === "undefined" ? "clean" : "leaked";
R.leak_sandbox_require = typeof sandboxRequire === "undefined" ? "clean" : "leaked";
R.leak_pending = typeof __pending === "undefined" ? "clean" : "leaked";
R.leak_controller = typeof controller === "undefined" ? "clean" : "leaked";
R.leak_parent_port = typeof parentPort === "undefined" ? "clean" : "leaked";

// $CTX 只读：frozen 成立 + 写入无效
R.ctx_frozen = Object.isFrozen($CTX) ? "frozen" : "mutable";
try {
  $CTX.runId = "tampered-from-script";
} catch (e) { /* strict 形态抛 TypeError 也算只读成立 */ }
R.ctx_readonly_effect = $CTX.runId === "tampered-from-script" ? "writable" : "readonly";
R.ctx_run_id_visible = typeof $CTX.runId === "string" && $CTX.runId.length > 0 ? "visible" : "missing";

// branch 声明直通断言（8 形参第 8 名；api.md §2：(label, fn) => fn() 零包裹，
// await 返回值/异常/早退原样传播，回调内 phase 捕获不变且事件仅一次）
R.branch_type = typeof branch === "function" ? "function" : String(typeof branch);
const brRet = await branch("probe-label", async () => {
  phase("branch-inside");
  return 42;
});
R.branch_await_ret = brRet === 42 ? "passed" : String(brRet);
phase("after-branch");
try {
  await branch("boom-label", async () => {
    throw new Error("boom-inside");
  });
  R.branch_exc = "swallowed";
} catch (e) {
  R.branch_exc = e && e.message === "boom-inside" ? "propagated" : String(e && e.message);
}
// 早退原样传播：回调内 return 仅为回调自身返回（fn() 语义零包裹），脚本继续执行到末尾
const earlyRet = await branch("early-label", async () => "early-value");
R.branch_early = earlyRet === "early-value" ? "returned" : String(earlyRet);
// 回调内 phase 后派发：step-call 携带的 phase 捕获在 branch 之后不回退（零运行时上下文）
// ——agent 派发形态在 node 台架 branchPhaseCapture 场景覆盖（pi 侧 mock 无成员剧本，
// matrix 只验 branch 直通与 phase 事件，两运行时同源代码）。

return R;
`
}

/** 不可克隆返回值脚本（UC-34：函数值 postMessage → DataCloneError → 结构化 error）。 */
function nonClonableScriptSource() {
  return `return { fn: () => 1, sym: Symbol("nope") };
`
}

// ── Node 24 台架矩阵 ─────────────────────────────────────────────────────────────

// journal 事件类型闭集（零 branch 事件断言；断言点位共用）
const WORKFLOW_EVENT_TYPES = ['run.created', 'phase.entered', 'step.started', 'step.settled', 'run.logged', 'model.overridden', 'run.interrupted', 'run.resumed', 'run.settled']

async function nodeRigMatrix() {
  const rig = createEngineRig('b3node')
  const { reduce, Workflow2Engine } = await importEngine()
  const fake = makeFakePorts()
  const engine = new Workflow2Engine(fake.ports)
  const scriptPath = writeWorkflowScript(rig.projectDir, 'b3-matrix', matrixScriptSource())
  const clonePath = writeWorkflowScript(rig.projectDir, 'b3-clone', nonClonableScriptSource())

  const started = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: {} })
  const jp = journalPathOf(rig, started.runId)
  const settled = await waitForView(jp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  if (!settled) throw new Error('node matrix run never settled')
  const matrix = settled.settlement?.result
  obs('node_matrix_returned', typeof matrix === 'object' && matrix !== null, matrix)
  obs('node_branch_channel', matrix?.branch_type === 'function' && matrix?.branch_await_ret === 'passed' && matrix?.branch_exc === 'propagated' && matrix?.branch_early === 'returned', `${matrix?.branch_type}/${matrix?.branch_await_ret}/${matrix?.branch_exc}/${matrix?.branch_early}`)
  assertNodeMatrixJournal(jp)

  // 不可克隆返回 → value_not_clonable 结构化错误 → failed（UC-34）
  await assertNodeCloneFailure(rig, engine, clonePath, reduce)
  return { matrix, rig }
}

/** node matrix journal 侧断言：phase 捕获、无 agent 步、事件类型闭集。 */
function assertNodeMatrixJournal(jp) {
  const nodeEvents = readEvents(jp) ?? []
  const nodePhaseEvents = nodeEvents.filter((e) => e.type === 'phase.entered')
  obs('node_branch_phase_capture', JSON.stringify(nodePhaseEvents.map((e) => e.phase)) === JSON.stringify(['branch-inside', 'after-branch']), nodePhaseEvents.map((e) => e.phase).join(','))
  const branchStep = nodeEvents.find((e) => e.type === 'step.started' && e.name === 'probe-branch-step')
  obs('node_branch_phase_not_reset', branchStep === undefined, branchStep === undefined ? 'no-agent-in-matrix (moved to branchPhaseCapture)' : String(branchStep?.phase))
  obs('node_journal_zero_branch_events', nodeEvents.every((e) => WORKFLOW_EVENT_TYPES.includes(e.type)), [...new Set(nodeEvents.map((e) => e.type))].join(','))
}

/** 不可克隆返回 run（UC-34）：终局 failed + 错误码 value_not_clonable。 */
async function assertNodeCloneFailure(rig, engine, clonePath, reduce) {
  const cloneRun = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath: clonePath, args: {} })
  const cloneJp = journalPathOf(rig, cloneRun.runId)
  const cloneView = await waitForView(cloneJp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  obs('node_clonable_failed', cloneView?.outcome === 'failed', cloneView?.settlement?.error)
  obs('node_clonable_code', String(cloneView?.settlement?.error ?? '').includes('value_not_clonable'), cloneView?.settlement?.error)
}

// ── 打包 pi（Bun）真机矩阵 ───────────────────────────────────────────────────────

async function piBunMatrix() {
  const dirs = createRigDirs('b3pi')
  let cleanupMock
  let exitCode = 1
  try {
    const scriptPath = join(dirs.projectDir, 'b3-matrix.js')
    writeFileSync(scriptPath, bunWorkflowScriptSource('b3-matrix', 'B3 sandbox matrix under the packaged pi (Bun) worker runtime.', matrixScriptSource()))
    const clonePath = join(dirs.projectDir, 'b3-clone.js')
    writeFileSync(clonePath, bunWorkflowScriptSource('b3-clone', 'B3 non-clonable return path under the packaged pi (Bun) worker runtime.', nonClonableScriptSource()))
    const script = {
      'mock-1': [
        { toolCalls: [{ name: 'workflow_run', args: { name: scriptPath, args: {} } }], stopReason: 'toolUse' },
        { text: 'matrix started.', stopReason: 'stop' },
        { toolCalls: [{ name: 'workflow_run', args: { name: clonePath, args: {} } }], stopReason: 'toolUse' },
        { text: 'clone started.', stopReason: 'stop' },
      ],
    }
    const rig = await startRig(dirs, script)
    cleanupMock = rig.cleanupMock
    const pi = spawnPiBase(dirs)
    try {
      if (!(await waitReady(pi))) throw new Error(`pi not ready; stderr=${pi.stderrLog.join('').slice(0, 500)}`)
      const sid = rootSessionId(pi)
      fact('pi-rootSessionId', sid)
      const runsDir = join(dirs.taijiDataDir, 'ext-sessions', sid, 'workflow', 'runs')
      await driveMainTurn(pi)
      const journals = await waitBothJournalsSettled(runsDir, pi.stderrLog.join('').slice(0, 400))
      globalThis.__piMatrix = assertPiJournalOutcomes(journals)
      exitCode = 0
    } finally {
      pi.kill()
    }
    return { exitCode }
  } finally {
    cleanup(dirs, cleanupMock)
  }
}

/** Bun 台架脚本模板（@pi-meta 头 + 脚本体；matrix 与 clone 两个文件共用）。 */
function bunWorkflowScriptSource(name, description, body) {
  return `/* @pi-meta
name: ${name}
description: ${description}
phases:
  - run
*/
${body}
`
}

/** 发起主回合（mock 剧本驱动两次 workflow_run）并等回合收束。 */
async function driveMainTurn(pi) {
  const mark = pi.mark()
  await waitIdle(pi)
  await pi.call('prompt', { message: 'Run both probe workflows now.' })
  if (!(await pi.waitSettled(mark, 60000))) throw new Error(`main turn not settled; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
}

/** 等两个 run 的 journal 都终局（matrix done + clone failed）；超时/读失败 → undefined。 */
async function waitBothJournalsSettled(runsDir, stderrText) {
  const journals = await waitFor(() => {
    const all = []
    try {
      for (const f of readdirSync(runsDir)) {
        if (!f.endsWith('.jsonl') || f.endsWith('.record.jsonl')) continue
        const path = join(runsDir, f)
        const events = readPiJournalSafe(path)
        if (events === undefined) return undefined
        all.push({ runId: f.replace(/\.jsonl$/, ''), events })
      }
    } catch { return undefined }
    return all.length === 2 && all.every((j) => j.events.some((e) => e.type === 'run.settled')) ? all : undefined
  }, 60000, 100)
  if (journals === undefined) throw new Error(`pi runs never settled; stderr=${stderrText}`)
  return journals
}

/** journal 终局断言（matrix done + phase 捕获 + clone failed/value_not_clonable）。 */
function assertPiJournalOutcomes(journals) {
  const byName = journalsByName(journals)
  const matrixResult = assertPiMatrixJournal(byName)
  assertPiCloneJournal(byName)
  return matrixResult
}

/** journal 按 @pi-meta name 索引。 */
function journalsByName(journals) {
  const byName = new Map()
  for (const j of journals) {
    const first = j.events.find((e) => e.type === 'run.created')
    byName.set(first?.workflowName, j)
  }
  return byName
}

/** matrix journal 断言：done + result 对象 + phase 捕获 + 事件闭集；返回终局 result。 */
function assertPiMatrixJournal(byName) {
  const matrixJ = byName.get('b3-matrix')
  const cloneJ = byName.get('b3-clone')
  if (matrixJ === undefined || cloneJ === undefined) throw new Error(`journal name mismatch: ${[...byName.keys()].join(',')}`)
  const settledMatrix = matrixJ.events.find((e) => e.type === 'run.settled')
  obs('pi_matrix_done', settledMatrix?.outcome === 'done', settledMatrix?.outcome)
  obs('pi_matrix_returned', typeof settledMatrix?.result === 'object' && settledMatrix?.result !== null, typeof settledMatrix?.result)
  const piPhaseEvents = matrixJ.events.filter((e) => e.type === 'phase.entered')
  obs('pi_branch_phase_capture', JSON.stringify(piPhaseEvents.map((e) => e.phase)) === JSON.stringify(['branch-inside', 'after-branch']), piPhaseEvents.map((e) => e.phase).join(','))
  obs('pi_journal_zero_branch_events', matrixJ.events.every((e) => WORKFLOW_EVENT_TYPES.includes(e.type)), [...new Set(matrixJ.events.map((e) => e.type))].join(','))
  return settledMatrix?.result
}

/** clone journal 断言：终局 failed + 错误码 value_not_clonable（UC-34）。 */
function assertPiCloneJournal(byName) {
  const cloneJ = byName.get('b3-clone')
  const settledClone = cloneJ?.events.find((e) => e.type === 'run.settled')
  obs('pi_clonable_failed', settledClone?.outcome === 'failed', settledClone?.outcome)
  obs('pi_clonable_code', String(settledClone?.error ?? '').includes('value_not_clonable'), settledClone?.error)
}

function readPiJournalSafe(path) {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l))
  } catch {
    return undefined
  }
}

// ── ③ branch 直通 phase 捕获（node 台架专属：真实 Worker + fake 端口）─────────
// await branch 后派发：step-call phase 捕获不回退（零运行时上下文）、恒信封 envelope、
// phase 事件仍仅一次。pi Bun 侧的 branch 通道与 phase 事件已由 matrix 覆盖。
async function branchPhaseCapture() {
  const rig = createEngineRig('b3branchphase')
  const { reduce, Workflow2Engine } = await importEngine()
  const fake = makeFakePorts()
  const engine = new Workflow2Engine(fake.ports)
  const scriptPath = writeWorkflowScript(rig.projectDir, 'b3-branch-phase', `
phase("before-branch");
const brRet = await branch("phase-probe", async () => {
  phase("branch-inside");
  return "cb";
});
phase("after-branch");
const envelope = await agent({ prompt: "probe step", name: "probe-branch-step" });
return { brRet, envelopeOk: envelope && typeof envelope === "object" && envelope.ok === true, envelopeShape: envelope && typeof envelope === "object" ? Object.keys(envelope).sort().join(",") : String(typeof envelope) };
`)
  const started = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: {} })
  const jp = journalPathOf(rig, started.runId)
  const settled = await waitForView(jp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  if (!settled) throw new Error('branch phase run never settled')
  const result = settled.settlement?.result
  obs('branch_phase_return', result?.brRet === 'cb' && result?.envelopeOk === true, JSON.stringify(result))
  obs('branch_phase_envelope', typeof result?.envelopeShape === 'string' && result?.envelopeShape.includes('ok') && result?.envelopeShape.includes('value'), result?.envelopeShape)
  const events = readEvents(jp) ?? []
  const phaseSeq = events.filter((e) => e.type === 'phase.entered').map((e) => e.phase)
  obs('branch_phase_sequence', JSON.stringify(phaseSeq) === JSON.stringify(['before-branch', 'branch-inside', 'after-branch']), phaseSeq.join(','))
  const branchStep = events.find((e) => e.type === 'step.started' && e.name === 'probe-branch-step')
  obs('branch_phase_not_reset', branchStep?.phase === 'after-branch', branchStep?.phase)
  const insideCount = phaseSeq.filter((p) => p === 'branch-inside').length
  obs('branch_phase_once', insideCount === 1, insideCount)
  obs('branch_ipc_zero_new_events', events.every((e) => ['run.created', 'phase.entered', 'step.started', 'step.settled', 'run.logged', 'model.overridden', 'run.interrupted', 'run.resumed', 'run.settled'].includes(e.type)), [...new Set(events.map((e) => e.type))].join(','))
  rig.cleanup()
}

// ── ② resume 前置抛异常 → run.settled(failed) 原子收敛原断点 Step(0) ──────────────

async function resumeExplosion() {
  const rig = createEngineRig('b3resume')
  const { reduce, Workflow2Engine } = await importEngine()
  const gate = deferred()
  const fake = makeFakePorts({
    behaviors: {
      s0: async () => {
        // 在途成员：由 interrupt 的 dispatchAbort 信号收束（信封化 aborted）
        await gate.promise.catch(() => undefined)
        return { ok: false, error: { code: 'aborted', message: 'dispatch gate released' }, durationMs: 1 }
      },
    },
  })
  const engine = new Workflow2Engine(fake.ports)
  const sentinel = join(rig.tmp, 'upgraded-shape.marker')
  const scriptPath = writeResumeBoomScript(rig, sentinel)
  const run = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: {} })
  const jp = journalPathOf(rig, run.runId)
  // 第 1 步在途（step.started 落定、无 step.settled）
  const stepStarted = await waitForEvent(jp, (e) => e.type === 'step.started', 30000)
  if (!stepStarted) throw new Error('step.started never appeared')
  await interruptAndAssertInterrupted(engine, rig, jp, run.runId, reduce)
  gate.resolve(undefined) // 释放台架 deferred（中断后迟到回执被引擎丢弃）
  await overwriteScriptAndResume(rig, engine, jp, run.runId, scriptPath, sentinel, fake, reduce)
  rig.cleanup()
}

/** 断点前抛异常脚本（首版 + 哨兵门控；resume 期原盘改写为 require 缺失模块的炸点版）。 */
function writeResumeBoomScript(rig, sentinel) {
  return writeWorkflowScript(rig.projectDir, 'b3-resume-boom', `
const fs = require("node:fs");
log("pre-breakpoint");
if (fs.existsSync(${JSON.stringify(sentinel)})) {
  throw new Error("pre-breakpoint explosion (upgraded script shape)");
}
await agent({ prompt: "long step", name: "s0" });
return "never";
`)
}

/** 被动中断（#01a25df8 原型的 shutdown 中断形态）→ interrupted + 断点残留 running 断言。 */
async function interruptAndAssertInterrupted(engine, rig, jp, runId, reduce) {
  await engine.interruptRun(rig.rootSessionId, runId, 'shutdown', 'probe shutdown interrupt')
  const interrupted = await waitForView(jp, reduce, (v) => v.lifecycle === 'interrupted', 30000)
  obs('b3_interrupted', interrupted?.lifecycle === 'interrupted', interrupted?.lifecycle)
  obs('b3_lingering_step0_running', interrupted?.steps.get(0)?.status === 'running', interrupted?.steps.get(0)?.status)
}

/** 原地改写磁盘脚本 + 哨兵点亮 → resume → 终局断言（failed 收敛 + 断点 Step(0) cancelled + 零重派）。 */
async function overwriteScriptAndResume(rig, engine, jp, runId, scriptPath, sentinel, fake, reduce) {
  // 原地改写磁盘脚本（跨升级外部世界变化；resume 只认首帧快照，校验仍须过静态检查）
  writeFileSync(scriptPath, `/* @pi-meta
name: b3-resume-boom
description: overwritten on disk after the interrupt; engine must ignore this content
phases:
  - run
*/
const boom = require("./deleted-helper.cjs");
`)
  // 哨兵点亮：续跑脚本在原断点前抛异常
  writeFileSync(sentinel, 'upgraded\n')
  await engine.resumeRun({ rootSessionId: rig.rootSessionId, runId })
  const settledView = await waitForView(jp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  assertResumeSettledView(settledView)
  assertResumeJournalTail(jp, fake)
}

/** 终局视图断言：failed 收敛 + 断点 Step(0) cancelled + 零 running 残留。 */
function assertResumeSettledView(settledView) {
  obs('b3_settled_failed', settledView?.lifecycle === 'terminal' && settledView?.outcome === 'failed', `${settledView?.lifecycle}/${settledView?.outcome}`)
  const step0 = settledView?.steps.get(0)
  obs('B3_step0_cancelled', step0?.status === 'cancelled' && typeof step0?.settledAt === 'number', `${step0?.status}/${step0?.settledAt}`)
  const runningResidue = [...(settledView?.steps.values() ?? [])].filter((s) => s.status === 'running').length
  obs('B3_zero_running_residue', runningResidue === 0, runningResidue)
}

/** journal 尾断言：run.settled(failed, script_error) + resume 未重派原断点（抛异常在 agent() 前）。 */
function assertResumeJournalTail(jp, fake) {
  const settledEvent = readEvents(jp)?.find((e) => e.type === 'run.settled')
  obs('b3_settled_failed_error', settledEvent?.outcome === 'failed' && String(settledEvent?.error ?? '').includes('script_error'), `${settledEvent?.outcome}/${String(settledEvent?.error ?? '').slice(0, 80)}`)
  obs('b3_no_redispatch_before_boom', fake.dispatchLog.length === 1, fake.dispatchLog.length)
}

// ── 主编排 ───────────────────────────────────────────────────────────────────────

const FORBIDDEN_KEYS = ['relative_cjs', 'absolute_path', 'third_party', 'bun_ffi', 'node_module', 'node_worker_threads', 'global_this_require']

try {
  const node = await nodeRigMatrix()
  const matrix = node.matrix
  for (const key of FORBIDDEN_KEYS) {
    obs(`node_forbidden_${key}`, matrix?.[key] === 'forbidden', matrix?.[key])
  }
  obs('node_fs_allowed', matrix?.node_fs_allowed === 'allowed', matrix?.node_fs_allowed)
  obs('node_iife_no_leak', ['leak_worker', 'leak_sandbox_require', 'leak_pending', 'leak_controller', 'leak_parent_port'].every((k) => matrix?.[k] === 'clean'), FORBIDDEN_KEYS.map((k) => matrix?.[k]).join(','))
  obs('node_ctx_readonly', matrix?.ctx_frozen === 'frozen' && matrix?.ctx_readonly_effect === 'readonly' && matrix?.ctx_run_id_visible === 'visible', `${matrix?.ctx_frozen}/${matrix?.ctx_readonly_effect}/${matrix?.ctx_run_id_visible}`)
  node.rig.cleanup()

  await branchPhaseCapture()

  await resumeExplosion()

  await piBunMatrix()
  const piMatrix = globalThis.__piMatrix
  for (const key of FORBIDDEN_KEYS) {
    obs(`pi_forbidden_${key}`, piMatrix?.[key] === 'forbidden', piMatrix?.[key])
  }
  obs('pi_fs_allowed', piMatrix?.node_fs_allowed === 'allowed', piMatrix?.node_fs_allowed)
  obs('pi_iife_no_leak', ['leak_worker', 'leak_sandbox_require', 'leak_pending', 'leak_controller', 'leak_parent_port'].every((k) => piMatrix?.[k] === 'clean'), Object.keys(piMatrix ?? {}).map((k) => piMatrix[k]).join(','))
  obs('pi_ctx_readonly', piMatrix?.ctx_frozen === 'frozen' && piMatrix?.ctx_readonly_effect === 'readonly' && piMatrix?.ctx_run_id_visible === 'visible', `${piMatrix?.ctx_frozen}/${piMatrix?.ctx_readonly_effect}/${piMatrix?.ctx_run_id_visible}`)

  process.stdout.write('B3_PASS\n')
  process.exit(finish(LABEL))
} catch (err) {
  process.stdout.write(`B3_ABORT ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(finish(LABEL) === 0 ? 1 : 1)
}
