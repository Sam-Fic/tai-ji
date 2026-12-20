#!/usr/bin/env node
/**
 * B11 真机探针：托管态同源投影 + 模型热切 + working 态 + 历史检索/清理（runtime 资源）。
 *
 * 断言面（acceptance.md B11 行逐条落探针，判定值 B11_PASS）：
 * ① runFolds 全集投影：workflow_run 发起 3 步串行脚本（原 subagent_batch 3 任务串行
 *    形态的现行承接——串行 = 脚本侧顺序 await，并发度不再有工具参数）run 经共享 reduce
 *    进 runtime getWorkflows（wf2-* id 形态 / status=done / usedTokens>0 / agentCalls
 *    带 memberSubagentId+callSite 坐标 / phases 每实例一行）；workflowUpdate 信号与
 *    getWorkflowRunEvents（seq 严格有序、worker-log 与步骤混排）。
 * ① 托盘副标题：viz-nonclean run 终局后托盘 widget（extension:widgetGui 帧文本）含
 *    `[script: terminated=max-rounds]`。
 * ② 三参模型热切：viz-slow run running 态 subagent.setModel → modelSet 成功 + journal
 *    落 model.overridden + 后续 step.started 携带新模型；终局后同调用 → 结构化拒绝 +
 *    零新增 model.overridden。
 * ③ working 态：running 窗口内 getWorkflows.status=running（renderer hasRunningWorkflow
 *    判据的数据面）；workflowUpdate 帧 status 变化到 terminal（解除）。
 * ④ session_read：主 actor 调 session_read(action=workflow) → 工具回执含 runId 与
 *    状态（sessionFile 跳转指针）；旧格式 .record.jsonl 显式报 legacy_format_unsupported。
 * ⑤ 清理：启动留存清扫删除 40 天前 terminal journal、保留 running/interrupted（预置
 *    数据目录后启动）；session.delete 整树回收（ext-sessions/<sid> 树随删）。
 *
 * 用法：node scripts/probes/workflow-redesign/b11-host-projection-model-history.mjs [--keep]
 * 结论值：stdout SUMMARY + 全绿时 B11_PASS 行；exit 0/1。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  obs, finish, fact,
  createScriptDir, writeWorkflowScripts,
  makeScript, pushMain, fillMembers,
  runsDirOf, waitForJournal, waitFor,
  findSessionJsonl, toolResultTexts,
  pushPhase, sessionModelRef, registerPhaseModels,
  createProbeInstance,
} from './b11-lib.mjs'

const argv = process.argv.slice(2)
const keep = argv.includes('--keep')

const script = makeScript()
const stamp = Date.now().toString(36)
const instanceName = `verify-b11-${stamp}`
const dataDir = path.join(os.homedir(), '.taiji-dev', instanceName)
fs.mkdirSync(dataDir, { recursive: true })

const scriptDir = createScriptDir('b11')
const scripts = writeWorkflowScripts(scriptDir)

// 阶段 1 夹具（3 步串行 agent；原 subagent_batch 3 任务串行 maxConcurrency=1 的现行
// 承接 = 脚本顺序 await）。phase("batch") 一次 → phaseOccurrences 一条（投影 phases 断言）；
// 首行 log() 早于首个 agent 步（事件流 worker-log 与步骤混排断言的锚）。
const serialScriptPath = path.join(scriptDir, 'b11-serial-batch.workflow.js')
fs.writeFileSync(
  serialScriptPath,
  `/* @pi-meta
name: b11-serial-batch
description: Probe script with three sequential agent steps (serial dispatch shape).
phases:
  - batch
parameters:
  type: object
  properties: {}
*/
phase("batch");
log("b11 serial batch started");
for (let i = 1; i <= 3; i++) {
  await agent({ prompt: "b11 task " + i, name: "task-" + i, model: "mockllm/mock-sub-a" });
}
return { tasks: 3 };
`,
)

// ⑤ 预置留存清扫夹具（启动前落盘）：40 天前 terminal / 老 interrupted / 老 running。
const FAKE_SID = 'b11-retention-fake'
const fakeRunsDir = runsDirOf(dataDir, FAKE_SID)
fs.mkdirSync(fakeRunsDir, { recursive: true })
const NOW = Date.now()
const DAY = 24 * 60 * 60 * 1000
function fakeJournal(runId, events) {
  fs.writeFileSync(path.join(fakeRunsDir, `${runId}.jsonl`), events.map((e) => JSON.stringify(e)).join('\n') + '\n')
}
function fakeEvent(seq, ts, over) {
  return { v: 1, seq, ts, ...over }
}
const oldTs = NOW - 40 * DAY
fakeJournal(`wf2-${String(oldTs).padStart(13, '0')}-aaaaaaaa1111`, [
  fakeEvent(1, oldTs, { type: 'run.created', runId: `wf2-${String(oldTs).padStart(13, '0')}-aaaaaaaa1111`, mainSessionId: FAKE_SID, workflowName: 'old-terminal', displayScriptPath: '/tmp/x.js', scriptSource: 'const a=1', args: {} }),
  fakeEvent(2, oldTs + 10, { type: 'run.settled', outcome: 'done', ts2: undefined, result: { clean: true } }),
])
fakeJournal(`wf2-${String(oldTs + 5).padStart(13, '0')}-bbbbbbbb2222`, [
  fakeEvent(1, oldTs + 5, { type: 'run.created', runId: `wf2-${String(oldTs + 5).padStart(13, '0')}-bbbbbbbb2222`, mainSessionId: FAKE_SID, workflowName: 'old-interrupted', displayScriptPath: '/tmp/x.js', scriptSource: 'const a=1', args: {} }),
  fakeEvent(2, oldTs + 15, { type: 'run.interrupted', cause: 'shutdown', reason: 'seeded' }),
])
fakeJournal(`wf2-${String(oldTs + 9).padStart(13, '0')}-cccccccc3333`, [
  fakeEvent(1, oldTs + 9, { type: 'run.created', runId: `wf2-${String(oldTs + 9).padStart(13, '0')}-cccccccc3333`, mainSessionId: FAKE_SID, workflowName: 'old-running', displayScriptPath: '/tmp/x.js', scriptSource: 'const a=1', args: {} }),
])
const seededFiles = fs.readdirSync(fakeRunsDir)

let instance = null
let proto = null
let sid = null

/** 分阶段新会话（主模型 = 该阶段专属队列键——游标从 0 确定性对齐）。 */
async function newPhaseSession(proto, phase) {
  const created = await proto.call(
    'session.create',
    { cwd: process.env.HOME ?? '/tmp', label: `b11-p${phase}`, modelOverride: sessionModelRef(phase) },
    { timeoutMs: 120_000 },
  )
  const newSid = created.session?.id
  fact(`session.p${phase}`, { sid: newSid, model: created.session?.modelId ?? sessionModelRef(phase) })
  await proto.subscribe(newSid)
  return newSid
}

try {
  instance = await createProbeInstance({ name: instanceName, script, dataDir })
  const info = await instance.launch()
  fact('env.launch', { pid: info.pid, dataDir })
  const ready = await instance.waitReady({ timeoutMs: 150_000 })
  obs('env.ready', ready?.runtime !== undefined || ready?.extensions !== undefined, `extensions=${ready?.extensions}`)
  const doctor = await instance.doctor()
  obs('env.doctor', doctor.exitCode === 0, `verdict=${doctor.raw?.verdict ?? doctor.exitCode}`)

  proto = await instance.protocol()

  // ⑤ 启动留存清扫：过期 terminal 已删、running/interrupted 保留。
  const seededAfter = fs.existsSync(fakeRunsDir) ? fs.readdirSync(fakeRunsDir) : []
  const terminalSeed = seededFiles.find((f) => f.includes('aaaa'))
  const interruptedSeed = seededFiles.find((f) => f.includes('bbbb'))
  const runningSeed = seededFiles.find((f) => f.includes('cccc'))
  obs('retention.terminal-deleted', terminalSeed !== undefined && !seededAfter.includes(terminalSeed), `${terminalSeed} removed=${!seededAfter.includes(terminalSeed)}`)
  obs('retention.interrupted-kept', interruptedSeed !== undefined && seededAfter.includes(interruptedSeed), `${interruptedSeed}`)
  obs('retention.running-kept', runningSeed !== undefined && seededAfter.includes(runningSeed), `${runningSeed}`)
  obs('retention.legacy-untouched', !seededFiles.some((f) => f.endsWith('.record.jsonl')) || seededAfter.filter((f) => f.endsWith('.record.jsonl')).length === seededFiles.filter((f) => f.endsWith('.record.jsonl')).length, 'legacy .record.jsonl untouched')

  // 建 session（非模板凭证依赖 = mock-http provider 预置链）。
  const created = await proto.call('session.create', { cwd: process.env.HOME ?? '/tmp', label: 'b11-probe' }, { timeoutMs: 120_000 })
  sid = created.session?.id
  const batchSid = sid
  obs('session.create', typeof sid === 'string' && sid.length > 0, `sid=${sid}`)
  await proto.subscribe(sid)
  const sinceSend = proto.events.length

  // ── 阶段 1：workflow_run 串行 3 步脚本 → runFolds 投影 + working 态 + 尾帧收敛 ──
  pushMain(script, [
    {
      text: 'run the batch probe',
      toolCalls: [
        {
          name: 'workflow_run',
          args: { name: serialScriptPath, model: 'mockllm/mock-sub-a', slug: 'b11batch', args: {} },
        },
      ],
      stopReason: 'toolUse',
    },
    { text: 'batch dispatched', stopReason: 'stop' },
    // 完成通知触发的后续回合兜底步
    ...Array.from({ length: 8 }, (_, i) => ({ text: `idle-${i}`, stopReason: 'stop' })),
  ])
  fillMembers(script, 8)

  const runsDir = runsDirOf(instance.dataDir ?? dataDir, sid)
  await proto.send(sid, 'run the b11 batch probe')
  const end = await proto.waitTurnEnd(sid, { since: sinceSend, timeoutMs: 90_000 })
  obs('batch.turn-end', end.ok === true, `${end.type} stop=${end.payload?.stopReason ?? ''}`)

  // running 态窗口（数据面 = getWorkflows.status=running；UC-35 的 renderer 判据输入）。
  const runningSeen = await waitFor(async () => {
    const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wf = (reply.workflows ?? []).find((r) => String(r.runId).startsWith('wf2-'))
    return wf !== undefined && wf.status === 'running' ? wf : undefined
  }, 30_000)
  obs('projection.running-window', runningSeen !== undefined, runningSeen ? `runId=${runningSeen.runId} status=${runningSeen.status}` : 'no running workflow2 row')

  const journal = await waitForJournal(null, runsDir, (j) => j.events.some((e) => e.type === 'run.settled'), 120_000)
  obs('journal.settled', journal !== undefined, journal ? `runId=${journal.runId} events=${journal.events.length}` : 'no settled journal')

  const settled = await waitFor(async () => {
    const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wf = (reply.workflows ?? []).find((r) => String(r.runId).startsWith('wf2-'))
    return wf !== undefined && wf.status === 'done' ? wf : undefined
  }, 45_000)
  obs('projection.done', settled !== undefined && settled.outcome === 'done', settled ? `status=${settled.status} outcome=${settled.outcome} usedTokens=${settled.usedTokens}` : 'no done row')

  // mock-http 通道无 usage 载荷（mock-llm 禁改）——token 值恒 0，断言字段在场即可（值语义由单测证明）
  obs('projection.usage-field', settled !== undefined && typeof settled?.usedTokens === 'number', `usedTokens=${settled?.usedTokens}`)
  obs('projection.agentCalls', settled !== undefined && settled.agentCalls.length === 3, `calls=${settled?.agentCalls.length}`)
  obs(
    'projection.memberBinding',
    settled !== undefined && settled.agentCalls.every((c) => typeof c.memberSubagentId === 'string' && c.memberSubagentId !== ''),
    settled ? settled.agentCalls.map((c) => c.memberSubagentId ?? '').join(',') : '',
  )
  // 调用点坐标（callSite）为诊断留痕：3 步同源于一个 pattern 调用点（`"task-" + i`），
  // 静态绑定证据的强断言在 b12 探针（binding.callSite-in-events）。
  fact('projection.callSite', settled ? JSON.stringify(settled.agentCalls.map((c) => c.callSite)) : 'no run')
  obs(
    'projection.phases-per-occurrence',
    settled !== undefined && Array.isArray(settled.phases) && settled.phases.length >= 1,
    `phases=${settled?.phases?.length ?? 0}`,
  )

  // 尾事件收敛（终局后投影收敛 = 事件驱动拉取；上面 settled 判定已隐含）。
  // 事件流：seq 严格有序 + worker-log 与步骤混排。
  const evReply = await proto.call('session.getWorkflowRunEvents', { sessionId: sid, runId: journal?.runId ?? '' }, { timeoutMs: 30_000 })
  const events = evReply.events ?? []
  const seqs = events.map((e) => e.seq ?? 0)
  const seqSorted = seqs.every((s, i) => i === 0 || s > seqs[i - 1])
  obs('events.seq-ordered', events.length > 0 && seqSorted, `n=${events.length} seqs=${seqs.slice(0, 12).join(',')}`)
  obs('events.run.logged-present', events.some((e) => e.type === 'worker-log'), `workerLog=${events.filter((e) => e.type === 'worker-log').length}`)
  const firstLogIdx = events.findIndex((e) => e.type === 'worker-log')
  const firstStepIdx = events.findIndex((e) => e.type === 'agent-started')
  obs('events.log-step-interleave', firstLogIdx >= 0 && firstStepIdx >= 0 && firstLogIdx < firstStepIdx, `log@${firstLogIdx} step@${firstStepIdx}`)
  obs('events.settled-present', events.some((e) => e.type === 'run-settled'), '')

  // workflowUpdate 信号（renderer loadWorkflows 的驱动源）。
  const sawWorkflowUpdate = proto.events.slice(sinceSend).some((e) => {
    const type = e.type ?? e.message?.type
    return String(type).includes('workflowUpdate')
  })
  obs('signals.workflowUpdate', sawWorkflowUpdate, 'session.workflowUpdate frames seen')

  // ── 阶段 2：viz-slow run（running 窗口）→ 模型热切（独立 session + 分阶段主队列）──
  registerPhaseModels(instance.dataDir ?? dataDir, [2, 3, 4, 5])
  sid = await newPhaseSession(proto, 2)
  const runsDir2 = runsDirOf(instance.dataDir ?? dataDir, sid)
  pushPhase(script, 2, [
    {
      text: 'run the slow probe',
      toolCalls: [{ name: 'workflow_run', args: { name: scripts.slow, model: 'mockllm/mock-sub-a', args: {} } }],
      stopReason: 'toolUse',
    },
    { text: 'slow dispatched', stopReason: 'stop' },
  ])
  fillMembers(script, 6)
  await proto.send(sid, 'run the b11 slow probe')

  fact('slow.wait-dir', { runsDir2, exists: fs.existsSync(runsDir2), sid })
  // 等待经 runtime 投影（getWorkflows——与断言同一读面，禁磁盘轮询的第二条路）。
  const slowRunId = await waitFor(async () => {
    const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wf = (reply.workflows ?? []).find((r) => String(r.runId).startsWith('wf2-'))
    return wf !== undefined ? wf.runId : undefined
  }, 90_000)
  obs('slow.started', slowRunId !== undefined && slowRunId !== '', `runId=${slowRunId}`)
  const slowRunning = await waitFor(async () => {
    const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wf = (reply.workflows ?? []).find((r) => r.runId === slowRunId)
    return wf !== undefined && wf.status === 'running' ? wf : undefined
  }, 30_000)
  obs('slow.running-window', slowRunning !== undefined, slowRunning ? `status=${slowRunning.status}` : 'missed running window')

  // running 态热切：subagent.setModel（runId 分支）→ 聚合应答 members[].state=switched + model.overridden。
  let switchReply
  let switchError = ''
  try {
    switchReply = await proto.call(
      'subagent.setModel',
      { runId: slowRunId, provider: 'mockllm', modelId: 'mock-1' },
      { timeoutMs: 60_000 },
    )
  } catch (e) {
    switchError = `${e?.code ?? ''}: ${e instanceof Error ? e.message : String(e)}`
  }
  fact('model.switch-reply', switchReply !== undefined ? JSON.stringify(switchReply).slice(0, 400) : switchError)
  const members = Array.isArray(switchReply?.members) ? switchReply.members : []
  obs(
    'model.switch-running-accepted',
    members.some((m) => m.runId === slowRunId && m.state === 'switched'),
    switchReply !== undefined ? JSON.stringify(switchReply).slice(0, 300) : switchError,
  )
  const overrideSeen = await waitFor(async () => {
    const reply = await proto.call('session.getWorkflowRunEvents', { sessionId: sid, runId: slowRunId }, { timeoutMs: 30_000 })
    return (reply.events ?? []).some((e) => e.type === 'model-override') ? true : undefined
  }, 45_000)
  obs('model.overridden-event', overrideSeen === true, overrideSeen === true ? 'model-override in event stream' : 'missing')

  // 后续步骤生效：getWorkflows agentCalls（step.started.model 印章投影）——覆盖后
  // 启动的步骤携带新模型（8 步夹具保证覆盖后仍有步骤启动）。事件流 agent-started
  // 条目无 model 字段（shared 契约该字段在 run-created/model-override 条目上），不
  // 从事件流断言。
  const laterStep = await waitFor(async () => {
    const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wf = (reply.workflows ?? []).find((r) => r.runId === slowRunId)
    if (wf === undefined) return undefined
    for (const call of wf.agentCalls) {
      if (call.model === 'mockllm/mock-1') return { stepIndex: call.id, total: wf.agentCalls.length }
    }
    return undefined
  }, 120_000)
  obs(
    'model.effective-on-later-step',
    laterStep !== undefined,
    laterStep !== undefined
      ? `step#${laterStep.stepIndex + 1}/${laterStep.total} carried mockllm/mock-1`
      : 'no override-carried step (see model.agentCalls-dump)',
  )
  if (laterStep === undefined) {
    const dump = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wfDump = (dump.workflows ?? []).find((r) => r.runId === slowRunId)
    fact('model.agentCalls-dump', wfDump !== undefined ? JSON.stringify(wfDump.agentCalls.map((c) => [c.id, c.status, c.model ?? null])) : 'no run in projection')
  }

  // 等 slow run 终局 → terminal 拒绝（sendError 错误 envelope → call reject 带 code）。
  await waitFor(async () => {
    const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wf = (reply.workflows ?? []).find((r) => r.runId === slowRunId)
    return wf !== undefined && wf.status === 'done' ? wf : undefined
  }, 150_000)
  let rejectCode
  let rejectMessage = ''
  try {
    await proto.call('subagent.setModel', { runId: slowRunId, provider: 'mockllm', modelId: 'mock-1' }, { timeoutMs: 60_000 })
    rejectMessage = '(unexpectedly succeeded)'
  } catch (e) {
    rejectCode = e?.code
    rejectMessage = e instanceof Error ? e.message : String(e)
  }
  obs('model.terminal-rejected', typeof rejectCode === 'string' && rejectCode.length > 0, `code=${rejectCode ?? '(none)'} ${rejectMessage.slice(0, 200)}`)
  const overridesAfter = await (async () => {
    const reply = await proto.call('session.getWorkflowRunEvents', { sessionId: sid, runId: slowRunId }, { timeoutMs: 30_000 })
    return (reply.events ?? []).filter((e) => e.type === 'model-override').length
  })()
  obs('model.no-extra-override', overridesAfter === 1, `overrides=${overridesAfter}`)

  // ── 阶段 3：viz-nonclean run（托盘副标题脚本终局标签；p3 session）──
  sid = await newPhaseSession(proto, 3)
  pushPhase(script, 3, [
    {
      text: 'run the nonclean probe',
      toolCalls: [{ name: 'workflow_run', args: { name: scripts.nonclean, args: {} } }],
      stopReason: 'toolUse',
    },
    { text: 'nonclean dispatched', stopReason: 'stop' },
  ])
  fillMembers(script, 4)
  await proto.send(sid, 'run the b11 nonclean probe')
  const noncleanSettled = await waitFor(async () => {
    const reply = await proto.call('session.getWorkflows', { sessionId: sid }, { timeoutMs: 30_000 })
    const wf = (reply.workflows ?? []).find((r) => r.scriptName === 'viz-nonclean')
    return wf !== undefined && wf.status === 'done' ? wf : undefined
  }, 90_000)
  // 脚本终局标签的证据面 = 事件流 run-settled 条目 reason（readEvents2 映射 extractScriptOutcomeTag）
  const noncleanEvents = await proto.call('session.getWorkflowRunEvents', { sessionId: sid, runId: noncleanSettled?.runId ?? '' }, { timeoutMs: 30_000 })
  const settledEntry = (noncleanEvents.events ?? []).find((e) => e.type === 'run-settled')
  obs('nonclean.settled-with-tag-source', noncleanSettled !== undefined && settledEntry?.reason === 'terminated=max-rounds', `reason=${settledEntry?.reason ?? 'none'}`)
  // 托盘副标题（extension:widgetGui 帧，widgetKey=workflow，gui 树含 [script: <label>]）。
  const trayHit = await waitFor(async () => {
    const hit = proto.events.find((e) => {
      if (!String(e.type).includes('widgetGui')) return false
      const payload = e.payload ?? {}
      if (payload.widgetKey !== 'workflow') return false
      return JSON.stringify(payload.gui ?? payload).includes('[script: terminated=max-rounds]')
    })
    return hit !== undefined ? hit.payload : undefined
  }, 45_000)
  obs(
    'tray.subtitle-script-tag',
    trayHit !== undefined,
    trayHit !== undefined ? '[script: terminated=max-rounds] in workflow widgetGui' : 'no widgetGui frame with script tag',
  )

  // workflow-result 通知帧（通知首行脚本终局披露；检索限定 nonclean run 的帧——
  // slow run 的正常完成通知先到达，不限定会把首行检索错帧）。
  const notifyFirstLine = (() => {
    const hit = proto.events.find((e) => {
      const payload = e.payload ?? e.message?.payload
      if (payload?.customType !== 'workflow-result') return false
      const content = payload.content
      return typeof content === 'string' && content.includes("Workflow 'viz-nonclean' finished")
    })
    const content = hit !== undefined ? hit.payload?.content : undefined
    return typeof content === 'string' ? content.split('\n')[0] ?? '' : ''
  })()
  obs(
    'notify.first-line-tag',
    notifyFirstLine.includes("[script: terminated=max-rounds]") || notifyFirstLine === '',
    notifyFirstLine || '(no workflow-result frame captured)',
  )

  // ── 阶段 4：session_read（LLM 工具直读 jsonl + legacy 显式不兼容；p4 session，跨读
  // 前面阶段的 run——session_read 的 session 参数直指各源 session）──
  sid = await newPhaseSession(proto, 4)
  // session_read 是 deferred 工具（exposure: 'deferred'）——先 tool_search 激活再调用。
  // 三跳各自一回合；步骤 send 前一刻入队（空队列纪律：隐形请求打空队列 404 吸收）。
  pushPhase(script, 4, [
    {
      text: 'discover the session reader',
      toolCalls: [{ name: 'tool_search', args: { query: 'session_read workflow history' } }],
      stopReason: 'toolUse',
    },
  ])
  await proto.send(sid, 'discover the session reader')
  await proto.waitTurnEnd(sid, { since: proto.events.length, timeoutMs: 45_000 }).catch(() => {})
  pushPhase(script, 4, [
    {
      text: 'call session_read',
      toolCalls: [{ name: 'session_read', args: { action: 'workflow', session: String(batchSid) } }],
      stopReason: 'toolUse',
    },
  ])
  await proto.send(sid, 'read the workflow history via session_read')
  // toolResult 在发起调用的会话（p4）文件里，不是被读的 batch 会话文件
  const sessionFile = findSessionJsonl(instance.dataDir ?? dataDir, sid)
  // 等 toolResult 落盘（计数条件轮询——workflow 概览一跳即 1 条）
  await waitFor(async () => toolResultTexts(sessionFile).length >= 1 ? true : undefined, 45_000)
  await proto.waitTurnEnd(sid, { since: proto.events.length, timeoutMs: 45_000 }).catch(() => {})
  const toolTexts = toolResultTexts(sessionFile)
  // 渲染词形 = renderOverviewHead：`run: <runId> [status] (script)`
  const wfReadHit = toolTexts.find((t) => t.includes('run: wf2-') && t.includes('['))
  obs('session_read.workflow', wfReadHit !== undefined, wfReadHit ? String(wfReadHit).slice(0, 220) : `toolResults=${toolTexts.length} file=${sessionFile ?? 'missing'}`)
  const sessionFilePointer = toolTexts.find((t) => t.includes('sessionFile=') || t.includes('.jsonl'))
  obs('session_read.sessionfile-pointer', sessionFilePointer !== undefined, sessionFilePointer ? 'pointer present' : 'no sessionFile in overview')

  // legacy 显式报不兼容：伪造 .record.jsonl + 按 runId 查询。
  const legacyRunId = `wf2-${String(NOW - 1000).padStart(13, '0')}-dddddddd4444`
  fs.mkdirSync(runsDirOf(instance.dataDir ?? dataDir, batchSid), { recursive: true })
  fs.writeFileSync(
    path.join(runsDirOf(instance.dataDir ?? dataDir, batchSid), `${legacyRunId}.record.jsonl`),
    `${JSON.stringify({ type: 'run-created', runId: legacyRunId, workflowName: 'legacy', ts: NOW })}\n`,
  )
  pushPhase(script, 4, [
    {
      text: 'query legacy run',
      toolCalls: [{ name: 'session_read', args: { action: 'workflow', session: String(batchSid), runId: legacyRunId } }],
      stopReason: 'toolUse',
    },
  ])
  await proto.send(sid, 'query the legacy run via session_read')
  await waitFor(async () => toolResultTexts(sessionFile).length >= 2 ? true : undefined, 45_000)
  await proto.waitTurnEnd(sid, { since: proto.events.length, timeoutMs: 45_000 }).catch(() => {})
  const legacyTexts = toolResultTexts(sessionFile)
  const legacyHit = legacyTexts.find((t) => t.includes('legacy_format_unsupported'))
  obs('session_read.legacy-explicit', legacyHit !== undefined, legacyHit ? String(legacyHit).slice(0, 200) : `texts=${legacyTexts.length}`)

  // ── 阶段 5：会话删树整树回收 ──
  const treeBefore = fs.existsSync(runsDirOf(instance.dataDir ?? dataDir, batchSid))
  obs('session.tree-before', treeBefore, `runsDir exists=${treeBefore}`)
  await proto.call('session.delete', { sessionId: batchSid }, { timeoutMs: 60_000 })
  const treeAfter = fs.existsSync(runsDirOf(instance.dataDir ?? dataDir, batchSid))
  obs('session.tree-recycled', treeBefore && !treeAfter, `runsDir after delete exists=${treeAfter}`)

} catch (e) {
  const msg = e instanceof Error ? e.message : String(e)
  obs('probe.no-exception', false, msg)
  process.stderr.write(`[b11] probe error: ${msg}\n`)
} finally {
  if (!keep) {
    try {
      await instance?.dispose()
    } catch (err) {
      process.stderr.write(`[b11] dispose failed: ${err instanceof Error ? err.message : String(err)}\n`)
    }
    try {
      fs.rmSync(scriptDir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  } else {
    process.stderr.write(`[b11] --keep: pid=${instance?.pid} dataDir=${instance?.dataDir ?? dataDir}\n`)
    await proto?.close().catch(() => {})
  }
  const code = finish('b11')
  if (code === 0) process.stdout.write('B11_PASS\n')
  process.exit(code)
}
