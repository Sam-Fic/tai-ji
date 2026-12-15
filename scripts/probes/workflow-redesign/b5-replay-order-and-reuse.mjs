#!/usr/bin/env node
/**
 * B5 真机探针：ReplaySettleOrder 并发回放顺序闸 + inputHash 漂移检测 + reuse 互斥真机验证。
 *
 * ① 真实 Worker Promise.all 两分支先落定 step1 后落定 step0（历史落定序 [1,0]），
 *   续跑按首次 step.settled 序释放缓存——脚本观测到的 resolve 序两次一致（不发生
 *   下游错位）；tail 断点（未落定）真实重派后 run done。
 * ② 非确定性输入（Date.now 拼进 prompt）→ inputHash 漂移 fail-fast failed
 *   (replay_mismatch) 并收敛在途步骤（I4）。
 * ③ 同 runId 对 running 成员并发 reuse: true 被拒返回 member_in_flight（零派发），
 *   步骤结束后可复用续写并校验 memberRecordId 透传（信封 + step.settled 事件）。
 *
 * 运行：node scripts/probes/workflow-redesign/b5-replay-order-and-reuse.mjs
 * 通过判据：exit 0 且输出含 B5_PASS。
 */
import { join } from 'node:path'
import {
  registerTsHook, importEngine, createEngineRig, makeFakePorts, deferred,
  journalPathOf, readEvents, waitForEvent, waitForView,
  writeWorkflowScript, obs, fact, finish,
} from './b37-lib.mjs'

const LABEL = 'B5'
registerTsHook()

// ── ① ReplaySettleOrder：Promise.all 反序落定 + 续跑按历史落定序释放 ─────────────

/** 反序落定门控行为：pa/pb/tail 各自等 gate + abort 信号即时回埨 aborted。 */
function makeOrderGateBehaviors(paGate, pbGate, tailGate) {
  return {
    behaviors: {
      pa: async (call) => {
        if (call.signal?.aborted) return { ok: false, error: { code: 'aborted', message: 'sig' }, durationMs: 1 }
        const v = await paGate.promise
        return { ok: true, value: `A:${v}`, rawText: 'A', durationMs: 5 }
      },
      pb: async (call) => {
        if (call.signal?.aborted) return { ok: false, error: { code: 'aborted', message: 'sig' }, durationMs: 1 }
        const v = await pbGate.promise
        return { ok: true, value: `B:${v}`, rawText: 'B', durationMs: 5 }
      },
      tail: async (call) => {
        if (call.signal?.aborted) return { ok: false, error: { code: 'aborted', message: 'sig' }, durationMs: 1 }
        await tailGate.promise
        return { ok: true, value: 'ok:tail', rawText: 'ok:tail', durationMs: 5 }
      },
    },
  }
}

/** 首跑：pb 先落定（step1 先于 step0）→ resolve 序锚点 + tail 启动。 */
async function firstRoundSettleOrder(jp, reduce, paGate, pbGate) {
  const bothStarted = await waitForView(jp, reduce, (v) => v.steps.get(0)?.status === 'running' && v.steps.get(1)?.status === 'running', 30000)
  if (!bothStarted) throw new Error('two branches never started')
  pbGate.resolve('r1')
  await waitForView(jp, reduce, (v) => v.steps.get(1)?.status === 'done', 30000)
  paGate.resolve('r2')
  const frontier = await waitForEvent(jp, (e) => e.type === 'run.logged' && String(e.message).startsWith('resolve-order:'), 30000)
  obs('b5_first_round_order', String(frontier?.message) === 'resolve-order:pb,pa', frontier?.message)
  const tailStarted = await waitForEvent(jp, (e) => e.type === 'step.started' && e.stepIndex === 2, 30000)
  if (!tailStarted) throw new Error('tail step never started')
}

/** journal 落定序证据：step.settled(1) 先于 step.settled(0)。 */
function settleOrderEvidence(jp) {
  const events = readEvents(jp) ?? []
  const settleSeq = events.filter((e) => e.type === 'step.settled').map((e) => e.stepIndex)
  obs('b5_historical_settle_order_1_first', JSON.stringify(settleSeq) === JSON.stringify([1, 0]), JSON.stringify(settleSeq))
}

/** 中断（tail 在途）→ 续跑：回放集 [1,0] 按历史落定序释放；tail（未落定断点）重派。 */
async function interruptAndResumeOrder(engine, rig, jp, reduce, run, fake, tailGate) {
  await engine.interruptRun(rig.rootSessionId, run.runId, 'shutdown', 'b5 probe interrupt')
  const interrupted = await waitForView(jp, reduce, (v) => v.lifecycle === 'interrupted', 30000)
  obs('b5_interrupted_with_two_settled', interrupted?.lifecycle === 'interrupted' && interrupted?.steps.get(0)?.status === 'done' && interrupted?.steps.get(1)?.status === 'done', interrupted?.lifecycle)
  const dispatchBefore = fake.dispatchLog.filter((d) => d.name === 'pa' || d.name === 'pb').length
  await engine.resumeRun({ rootSessionId: rig.rootSessionId, runId: run.runId })
  const settledPromise = waitForView(jp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  tailGate.resolve(undefined)
  const settled = await settledPromise
  obs('b5_resumed_done', settled?.outcome === 'done', `${settled?.lifecycle}/${settled?.outcome}`)
  // 续跑脚本观测的 resolve 序 = 历史落定序（释放不错位）：run.done 的 result.order
  obs('B5_replay_release_order_preserved', JSON.stringify(settled?.settlement?.result?.order) === JSON.stringify(['pb', 'pa']), JSON.stringify(settled?.settlement?.result?.order))
  // 已落定步骤零重派：pa/pb 全程恰一次派发（中断前）；tail 断点重派恰多一次
  const paDispatches = fake.dispatchLog.filter((d) => d.name === 'pa').length
  const pbDispatches = fake.dispatchLog.filter((d) => d.name === 'pb').length
  const tailDispatches = fake.dispatchLog.filter((d) => d.name === 'tail').length
  obs('b5_zero_redispatch_settled', paDispatches === 1 && pbDispatches === 1, `pa=${paDispatches},pb=${pbDispatches}`)
  obs('b5_tail_frontier_redispatched', tailDispatches === 2, tailDispatches)
  // 回放值保真（缓存释放序尾值）
  obs('b5_replay_values_faithful', settled?.settlement?.result?.tail === 'ok:tail', JSON.stringify(settled?.settlement?.result))
  fact('b5-dispatch-log', JSON.stringify(fake.dispatchLog))
}

async function replayOrderGate() {
  const rig = createEngineRig('b5order')
  const { reduce, Workflow2Engine } = await importEngine()
  const paGate = deferred()
  const pbGate = deferred()
  const tailGate = deferred()
  const fake = makeFakePorts(makeOrderGateBehaviors(paGate, pbGate, tailGate))
  const engine = new Workflow2Engine(fake.ports)
  const scriptPath = writeWorkflowScript(rig.projectDir, 'b5-order', `
log("round-start");
const order = [];
const p0 = agent({ prompt: "branch a", name: "pa" }).then((r) => { order.push("pa"); return r; });
const p1 = agent({ prompt: "branch b", name: "pb" }).then((r) => { order.push("pb"); return r; });
const pair = await Promise.all([p0, p1]);
log("resolve-order:" + order.join(","));
log("frontier");
const tail = await agent({ prompt: "tail", name: "tail" });
return { order, tail: tail.value };
`)
  const run = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: {} })
  const jp = journalPathOf(rig, run.runId)
  fact('order-runId', run.runId)
  await firstRoundSettleOrder(jp, reduce, paGate, pbGate)
  settleOrderEvidence(jp)
  await interruptAndResumeOrder(engine, rig, jp, reduce, run, fake, tailGate)
  rig.cleanup()
}

// ── ② inputHash 漂移 fail-fast ─────────────────────────────────────────────────

async function inputHashDrift() {
  const rig = createEngineRig('b5drift')
  const { reduce, Workflow2Engine } = await importEngine()
  const nyGate = deferred()
  const fake = makeFakePorts({
    behaviors: {
      nx: async () => ({ ok: true, value: 'X', rawText: 'X', durationMs: 5 }),
      ny: async (call) => {
        if (call.signal?.aborted) return { ok: false, error: { code: 'aborted', message: 'sig' }, durationMs: 1 }
        await nyGate.promise
        return { ok: true, value: 'Y', rawText: 'Y', durationMs: 5 }
      },
    },
  })
  const engine = new Workflow2Engine(fake.ports)
  const scriptPath = writeWorkflowScript(rig.projectDir, 'b5-drift', `
const nonce = Date.now();
const x = await agent({ prompt: "n-" + nonce, name: "nx" });
log("drift-frontier");
const y = await agent({ prompt: "tail-" + nonce, name: "ny" });
return { x: x.value, y: y.value };
`)
  const run = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: {} })
  const jp = journalPathOf(rig, run.runId)
  const nyStarted = await waitForEvent(jp, (e) => e.type === 'step.started' && e.stepIndex === 1, 30000)
  if (!nyStarted) throw new Error('frontier never started')
  await engine.interruptRun(rig.rootSessionId, run.runId, 'shutdown', 'drift probe interrupt')
  await waitForView(jp, reduce, (v) => v.lifecycle === 'interrupted', 30000)

  await engine.resumeRun({ rootSessionId: rig.rootSessionId, runId: run.runId })
  const settled = await waitForView(jp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  obs('B5_drift_fail_fast', settled?.outcome === 'failed', `${settled?.lifecycle}/${settled?.outcome}`)
  obs('B5_replay_mismatch_code', String(settled?.settlement?.error ?? '').includes('replay_mismatch'), String(settled?.settlement?.error ?? '').slice(0, 120))
  const nyStep = settled?.steps.get(1)
  obs('B5_drift_collapses_in_flight', nyStep?.status === 'cancelled' && typeof nyStep?.settledAt === 'number', `${nyStep?.status}`)
  const runningResidue = [...(settled?.steps.values() ?? [])].filter((s) => s.status === 'running').length
  obs('b5_drift_zero_running_residue', runningResidue === 0, runningResidue)
  // 漂移发现在重放首步（step0），tail 零重派
  const nyDispatches = fake.dispatchLog.filter((d) => d.name === 'ny').length
  obs('b5_drift_no_tail_redispatch', nyDispatches === 1, nyDispatches)
  rig.cleanup()
}

// ── ③ reuse 互斥 + memberRecordId 透传 ─────────────────────────────────────────

/** reuse 互斥台架行为：worker 固定成员身份回埨。 */
function makeReuseBehaviors() {
  return {
    behaviors: {
      worker: async () => ({ ok: true, value: 'W', rawText: 'W', memberRecordId: 'member-worker-fixed', durationMs: 5 }),
    },
  }
}

/** reuse 互斥 + memberRecordId 透传断言面（结算 + 派发数 + journal 信封链）。 */
function reuseMutexAssertions(jp, fake, settled) {
  // 被拒并发步是真实步骤失败：2 done + 1 failed → partially_succeeded（诚实结算）
  obs('b5_reuse_run_partially_succeeded', reuseSettledOutcomeOk(settled), reuseSettledOutcomeDetail(settled))
  const result = settled?.settlement?.result
  // 并发同名 reuse：第二个立即被拒 member_in_flight
  obs('B5_reuse_in_flight_rejected', reuseInFlightOk(result), result?.secondErrorCode)
  // 拒绝零派发：worker 真实派发恰两次（first + third；clash 未派发）
  const workerDispatches = fake.dispatchLog.filter((d) => d.name === 'worker').length
  obs('b5_clash_zero_dispatch', workerDispatches === 2, workerDispatches)
  // 步骤结束后复用续写：third 与 first 同一成员身份（memberRecordId 透传）
  obs('B5_reuse_revive_same_member', reuseReviveOk(result), reuseReviveDetail(result))
  // 信封 → step.settled 事件透传链
  const events = readEvents(jp) ?? []
  const settledWithMember = journalSettledWithMember(events)
  obs('b5_member_record_id_in_journal', settledWithMember.length === 2, settledWithMember.length)
  const clashEnvelope = findClashEnvelope(events)
  obs('b5_clash_settled_failed_envelope', clashEnvelopeOk(clashEnvelope), clashEnvelopeDetail(clashEnvelope))
}

/** 诚实结算形态断言（2 done + 1 failed → partially_succeeded）。 */
function reuseSettledOutcomeOk(settled) {
  return settled?.outcome === 'partially_succeeded'
}

/** 结算形态 detail（lifecycle/outcome 串）。 */
function reuseSettledOutcomeDetail(settled) {
  return `${settled?.lifecycle}/${settled?.outcome}`
}

/** 并发同名 reuse 第二调被拒断言（member_in_flight）。 */
function reuseInFlightOk(result) {
  return result?.secondErrorCode === 'member_in_flight'
}

/** 复用续写同一成员身份断言（first/third 同 memberRecordId）。 */
function reuseReviveOk(result) {
  return result?.first === 'member-worker-fixed' && result?.third === 'member-worker-fixed'
}

/** 复用续写 detail（first/third 串）。 */
function reuseReviveDetail(result) {
  return `${result?.first}/${result?.third}`
}

/** journal 内携带固定 memberRecordId 的 step.settled 事件（恰两次）。 */
function journalSettledWithMember(events) {
  return events.filter((e) => e.type === 'step.settled' && e.memberRecordId === 'member-worker-fixed')
}

/** clash 被拒步的信封（step.settled + member_in_flight 错误）。 */
function findClashEnvelope(events) {
  return events.find((e) => e.type === 'step.settled' && String(e.error ?? '').includes('member_in_flight'))
}

/** clash 信封失败形态断言（在场 + outcome=failed）。 */
function clashEnvelopeOk(clashEnvelope) {
  return clashEnvelope !== undefined && clashEnvelope.outcome === 'failed'
}

/** clash 信封 detail（outcome/error 前 60 字）。 */
function clashEnvelopeDetail(clashEnvelope) {
  return `${clashEnvelope?.outcome}/${String(clashEnvelope?.error ?? '').slice(0, 60)}`
}

async function reuseMutexAndPassthrough() {
  const rig = createEngineRig('b5reuse')
  const { reduce, Workflow2Engine } = await importEngine()
  const fake = makeFakePorts(makeReuseBehaviors())
  const engine = new Workflow2Engine(fake.ports)
  const scriptPath = writeWorkflowScript(rig.projectDir, 'b5-reuse', `
log("reuse-round");
const first = agent({ prompt: "worker v1", name: "worker", reuse: true });
const clash = agent({ prompt: "worker v2", name: "worker", reuse: true });
const r1 = await first;
const r2 = await clash;
log("clash:" + (r2.ok ? "none" : r2.error.code));
const third = await agent({ prompt: "worker v3", name: "worker", reuse: true });
return {
  first: r1.memberRecordId,
  secondErrorCode: r2.ok ? null : r2.error.code,
  third: third.memberRecordId,
};
`)
  const run = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: {} })
  const jp = journalPathOf(rig, run.runId)
  const settled = await waitForView(jp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  reuseMutexAssertions(jp, fake, settled)
  rig.cleanup()
}

// ── 主编排 ───────────────────────────────────────────────────────────────────────

try {
  await inputHashDrift()
  await reuseMutexAndPassthrough()
  await replayOrderGate()
  process.stdout.write('B5_PASS\n')
  process.exit(finish(LABEL))
} catch (err) {
  process.stdout.write(`B5_ABORT ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
}
