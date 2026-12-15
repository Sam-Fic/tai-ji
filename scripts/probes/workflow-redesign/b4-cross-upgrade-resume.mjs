#!/usr/bin/env node
/**
 * B4 真机探针：跨应用升级无损 Resume 端到端（核心故障回归，#01a25df8 原型）。
 *
 * 真实 Worker 多步脚本在第 1 步落定、第 2 步在途时中断落 interrupted → 原地改写
 * 并删空磁盘原脚本与导出 → 携新 model resume：
 * - 只加载首帧 scriptSource（磁盘脚本已删改仍续跑成功）
 * - 第 1 步零重派回放（ReplaySettleOrder 缓存释放；零 dispatch）
 * - 切模型不误报漂移（inputHash 排除 model）
 * - 第 2 步（未落定断点）以新模型跑完 done
 * 反向注入 args 不一致 / 未知模型 / 已终局 → 前置拒绝零写入原态无损。
 *
 * 运行：node scripts/probes/workflow-redesign/b4-cross-upgrade-resume.mjs
 * 通过判据：exit 0 且输出含 B4_PASS。
 */
import { writeFileSync, readFileSync, existsSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  registerTsHook, importEngine, createEngineRig, makeFakePorts, deferred,
  journalPathOf, readEvents, waitForEvent, waitForView, waitFor,
  writeWorkflowScript, obs, fact, finish,
} from './b37-lib.mjs'

const LABEL = 'B4'
registerTsHook()

const rig = createEngineRig('b4')
const s2gate = deferred()
const modelGate = { deny: 'ghost/' }
const fake = makeFakePorts({
  behaviors: {
    s0: async (call) => {
      if (call.signal?.aborted) return { ok: false, error: { code: 'aborted', message: 'sig' }, durationMs: 1 }
      return { ok: true, value: 'A', rawText: 'A', memberRecordId: 'member-s0', durationMs: 5 }
    },
    s1: async (call) => {
      if (call.signal?.aborted) return { ok: false, error: { code: 'aborted', message: 'sig' }, durationMs: 1 }
      return { ok: true, value: 'B', rawText: 'B', memberRecordId: 'member-s1', durationMs: 5 }
    },
    s2: async (call) => {
      if (call.signal?.aborted) return { ok: false, error: { code: 'aborted', message: 'sig' }, durationMs: 1 }
      const v = await s2gate.promise
      return { ok: true, value: `C:${v}`, rawText: `C:${v}`, memberRecordId: 'member-s2', durationMs: 5 }
    },
  },
})
// 模型目录 fake：ghost/* 一律不在目录（fail-closed 校验面）
const rawAssert = fake.ports.assertModelAvailable
fake.ports.assertModelAvailable = (model) => {
  if (typeof model === 'string' && model.startsWith(modelGate.deny)) {
    const err = new Error(`model_not_available: ${model}`)
    err.code = 'model_not_available'
    throw err
  }
  rawAssert(model)
}

try {
  const { reduce, Workflow2Engine } = await importEngine()
  const engine = new Workflow2Engine(fake.ports)

  // 导出伴生文件（旧引擎 scriptPath 锚 + 外部 .cjs 导出的原型）：首帧源码不消费它
  //（沙箱单文件契约），它只作为「外部世界」存在——中断后与脚本本体一起被改写/删除，
  // 构成跨升级现场。
  const companionPath = join(rig.projectDir, 'companion.cjs')
  writeFileSync(companionPath, 'exports.tag = "v1";\n')
  // 首帧源码不含本地 require（静态闸约束）；脚本本体只依赖冻结源码与 agent 编排。
  const scriptPath = writeWorkflowScript(rig.projectDir, 'b4-upgrade', `
log("v1-start");
const a = await agent({ prompt: "step zero", name: "s0" });
const b = await agent({ prompt: "step one", name: "s1" });
log("frontier");
const c = await agent({ prompt: "step two", name: "s2" });
return { a: a.value, b: b.value, c: c.value };
`)
  fact('scriptPath', scriptPath)

  // ── 发起：s0/s1 落定，s2 在途 ──────────────────────────────────────────────────
  const run = await engine.startRun({ rootSessionId: rig.rootSessionId, scriptPath, args: { topic: 'resume' } })
  const jp = journalPathOf(rig, run.runId)
  const frontierStarted = await waitForEvent(jp, (e) => e.type === 'step.started' && e.stepIndex === 2, 30000)
  if (!frontierStarted) throw new Error('frontier step.started(2) never appeared')
  fact('runId', run.runId)

  // ── 中断落 interrupted（第 2 步在途残留）────────────────────────────────────────
  await engine.interruptRun(rig.rootSessionId, run.runId, 'shutdown', 'app upgrade shutdown')
  const interrupted = await waitForView(jp, reduce, (v) => v.lifecycle === 'interrupted', 30000)
  obs('b4_interrupted', interrupted?.lifecycle === 'interrupted', interrupted?.lifecycle)
  obs('b4_frontier_running', interrupted?.steps.get(2)?.status === 'running', interrupted?.steps.get(2)?.status)
  obs('b4_first_steps_settled', interrupted?.steps.get(0)?.status === 'done' && interrupted?.steps.get(1)?.status === 'done', `${interrupted?.steps.get(0)?.status}/${interrupted?.steps.get(1)?.status}`)
  const bytesAtInterrupt = readFileSync(jp, 'utf8')

  // ── 反向注入：前置拒绝零写入原态无损 ────────────────────────────────────────────
  // ① args 与首帧不一致
  let rejected = 'no-throw'
  try {
    await engine.resumeRun({ rootSessionId: rig.rootSessionId, runId: run.runId, args: { topic: 'tampered' } })
  } catch (err) {
    rejected = String(err && err.code)
  }
  obs('b4_reject_args_mismatch', rejected === 'args_mismatch', rejected)
  obs('b4_args_zero_write', readFileSync(jp, 'utf8') === bytesAtInterrupt, 'journal bytes unchanged')

  // ② 未知模型（目录校验 fail-closed）
  rejected = 'no-throw'
  try {
    await engine.resumeRun({ rootSessionId: rig.rootSessionId, runId: run.runId, model: 'ghost/gone' })
  } catch (err) {
    rejected = String(err && err.code)
  }
  obs('b4_reject_unknown_model', rejected === 'model_not_available', rejected)
  obs('b4_model_zero_write', readFileSync(jp, 'utf8') === bytesAtInterrupt, 'journal bytes unchanged')

  // ── 原地改写并删空磁盘原脚本与导出（跨升级外部世界全变）───────────────────────────
  writeFileSync(scriptPath, `/* @pi-meta
name: b4-upgrade
description: THIS IS THE UPGRADED BROKEN SCRIPT — engine must never read it on resume
phases:
  - run
*/
const gone = require("." + "/companion.cjs");
module.exports.execute = gone.missingFn;
`)
  unlinkSync(companionPath)
  obs('b4_disk_script_corrupted', readFileSync(scriptPath, 'utf8').includes('UPGRADED BROKEN'), 'disk content swapped')
  obs('b4_disk_export_deleted', !existsSync(companionPath), 'companion.cjs removed')

  // ── 携新 model resume ─────────────────────────────────────────────────────────
  await engine.resumeRun({
    rootSessionId: rig.rootSessionId,
    runId: run.runId,
    model: 'mockllm/mock-slow',
    thinkingLevel: 'high',
  })
  const resumedEvent = await waitForEvent(jp, (e) => e.type === 'run.resumed', 30000)
  obs('b4_resumed_event', resumedEvent !== undefined, resumedEvent?.type)

  // 断点放行：第 2 步以新模型完成（fake 端口收尾值验证派发确实发生）
  s2gate.resolve('newmodel')
  const settled = await waitForView(jp, reduce, (v) => v.lifecycle === 'terminal', 30000)
  obs('B4_resumed_to_done', settled?.outcome === 'done', `${settled?.lifecycle}/${settled?.outcome}`)
  obs('b4_step2_done', settled?.steps.get(2)?.status === 'done', settled?.steps.get(2)?.status)
  obs('b4_no_replay_mismatch', !String(settled?.settlement?.error ?? '').includes('replay_mismatch'), settled?.settlement?.error ?? 'clean')

  const events = readEvents(jp) ?? []
  // 只加载首帧 scriptSource：全程恰 1 条 run.created，且其源码 ≠ 磁盘现行损坏内容
  const created = events.filter((e) => e.type === 'run.created')
  obs('b4_single_first_frame', created.length === 1, created.length)
  obs('b4_first_frame_is_frozen_source', created[0]?.scriptSource?.includes('v1-start') && !created[0]?.scriptSource?.includes('UPGRADED BROKEN'), 'frozen source intact')
  // 模型覆盖落盘 + 后续步骤吃到新模型
  const overridden = events.find((e) => e.type === 'model.overridden')
  obs('b4_model_overridden', overridden?.provider === 'mockllm' && overridden?.modelId === 'mock-slow' && overridden?.thinkingLevel === 'high', `${overridden?.provider}/${overridden?.modelId}/${overridden?.thinkingLevel}`)
  obs('b4_step_model_override_effective', settled?.modelOverride?.modelId === 'mock-slow', settled?.modelOverride?.modelId)
  // 第 1 步零重派回放（缓存释放）：s0/s1 恰一次派发（中断前），resume 后零再派
  const s0Dispatches = fake.dispatchLog.filter((d) => d.name === 's0').length
  const s1Dispatches = fake.dispatchLog.filter((d) => d.name === 's1').length
  const s2Dispatches = fake.dispatchLog.filter((d) => d.name === 's2').length
  obs('B4_step0_zero_redispatch', s0Dispatches === 1, s0Dispatches)
  obs('b4_step1_zero_redispatch', s1Dispatches === 1, s1Dispatches)
  obs('b4_frontier_redispatched_once', s2Dispatches === 2, s2Dispatches)
  // run.resumed 计数面：replayCount = 2（已落定集）
  obs('b4_resumed_replay_count', resumedEvent?.replayCount === 2, resumedEvent?.replayCount)
  // 回放值保真：s0/s1 从缓存释放（成员结果与首跑一致）
  obs('b4_replay_values_faithful', settled?.settlement?.result?.a === 'A' && settled?.settlement?.result?.b === 'B' && settled?.settlement?.result?.c === 'C:newmodel', JSON.stringify(settled?.settlement?.result))
  // memberRecordId 透传（步骤结算事件携带）
  const step0Settled = events.find((e) => e.type === 'step.settled' && e.stepIndex === 0)
  obs('b4_member_record_id_passthrough', step0Settled?.memberRecordId === 'member-s0', step0Settled?.memberRecordId)

  // ── 反向注入：已终局前置拒绝 ────────────────────────────────────────────────────
  const bytesAtTerminal = readFileSync(jp, 'utf8')
  rejected = 'no-throw'
  try {
    await engine.resumeRun({ rootSessionId: rig.rootSessionId, runId: run.runId })
  } catch (err) {
    rejected = String(err && err.code)
  }
  obs('b4_reject_already_terminal', rejected === 'already_terminal', rejected)
  obs('b4_terminal_zero_write', readFileSync(jp, 'utf8') === bytesAtTerminal, 'journal bytes unchanged')

  rig.cleanup()
  process.stdout.write('B4_PASS\n')
  process.exit(finish(LABEL))
} catch (err) {
  try { rig.cleanup() } catch { /* already cleaned */ }
  process.stdout.write(`B4_ABORT ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
}
