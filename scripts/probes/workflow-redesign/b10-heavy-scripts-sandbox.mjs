/**
 * B10（branch-templates-compat）：review-fix-loop 新沙箱实跑 + suggestion_ids 真校验闭环
 * + 通知首行脚本终局诚实披露 + 本地 require 现有 helper 冲突 fail-fast。
 *
 * 真实宿主 pi CLI（pi -ne --mode rpc）+ mock LLM + mkdtemp 全隔离。断言面
 * （acceptance.md B10 + 任务书）：
 * ① 新沙箱实跑 RFL（新 API：$CTX 恒信封 agent()，引擎已删 registerAskSchemas 与
 *   两字符串 agent(n,p)）：0 issue → 零修复批次 clean 收敛（reviewer 一次调用即 clean，
 *   无 aggregator/fixer 步骤）；另补最小片段实跑：消费 $CTX.{runId,model,workspace} 的
 *   恒信封 agent() 片段在真实 Worker 闭包沙箱（WorkflowWorkerHost）驱动，断言
 *   恒 resolve 统一信封（成功 value / 失败 error.code）与 $CTX 三字段透传；
 * ② 2+1 issues 一批修复后 clean：R1 报告 → 聚合台账（1 must-fix + 2 suggestion）→
 *   分组 fix → R2 对账 → clean；suggestion_ids 真校验 = fixer 任务文档收到的建议 id
 *   集合 ⊆ review 报告实际产出的 id 集合（S-1/S-2 真进修复文档——#01a2686c
 *   「suggestion 无台账即静默丢失」的反命题闭环）；
 * ③ aggregator 缺台账（must_fix>0 无 must_fix_ids）→ 带因重试一次仍缺 → 脚本
 *   aggregator-failure 终局 → workflow-result 通知首行含 [script: terminated=aggregator-failure]
 *   与防偷懒收尾提示（非误导性裸 done），流程中止（无 fix 阶段步骤）；
 * ④ 本地 require 现有 helper（review-fix-loop-utils.cjs）→ 沙箱静态检查 fail-fast 拒载
 *    （isError + 零 journal）。
 *
 * 运行：node scripts/probes/workflow-redesign/b10-heavy-scripts-sandbox.mjs（exit 0 + B10_PASS）
 */
import { writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { register } from 'node:module'
import {
  createRigDirs, spawnPi, waitReady, rootSessionId, runsDirOf,
  cleanup, obs, fact, finish, waitIdle, readJournal, repo,
} from './_lib.mjs'
import { startRigWithTps, readWorkflowNotifies } from './t2-lib.mjs'

// 宿主模式 env 隔离（与 t2 同款；card-07-A9 根因）：探针若在 workflow 子进程里执行
// （验收与 CI 的常规环境），`PI_WORKFLOW_SCHEMA` 会被 _lib.sanitizedEnv 原样透传给被测
// pi；structured-output 扩展据此进入 workflow 模式，在未成功调用 structured_output 的
// turn_end 注入 retry-reminder steer（最多 2 次）——被测会话多出模型回合，mock-1 剧本
// 逐回合错位（实测：clean 回合被提前吞掉、后续 journal 探测误认 run）。本探针的会话是
// 普通交互会话，不声明 workflow schema，必须剥掉该模式 env 再 spawn（不许改断言/加等待掩盖）。
delete process.env.PI_WORKFLOW_SCHEMA

const dirs = createRigDirs('b10')
let cleanupMock
let exitCode = 1
/** RFL run 目录（skill-data 根；探针收尾精确清理，不留共享目录残留）。 */
const rflRunDirs = []

function toolResults(pi, fromIndex) {
  return pi.lines
    .slice(fromIndex)
    .filter((l) => (l.type === 'message_start' || l.type === 'message_end') && l.message?.role === 'toolResult')
    .map((l) => JSON.stringify(l.message))
    .join('\n')
}

async function runTurn(pi, message, settleTimeoutMs = 60000) {
  const mark = pi.mark()
  await waitIdle(pi)
  await pi.call('prompt', { message })
  const settled = await pi.waitSettled(mark, settleTimeoutMs)
  if (!settled) throw new Error(`turn not settled: "${message.slice(0, 60)}"`)
  return mark
}

async function waitForRunSettled(pi, runsDir, runId, timeoutMs) {
  const journal = await pi.waitFor(() => {
    const j = readJournalByIdLocal(runsDir, runId)
    if (j === undefined) return undefined
    return j.events.some((e) => e.type === 'run.settled') ? j : undefined
  }, timeoutMs)
  if (journal === undefined) {
    const j = readJournalByIdLocal(runsDir, runId)
    const tail = j === undefined ? '<no journal>' : j.events.slice(-15).map((e) => `${e.seq}:${e.type}`).join(', ')
    throw new Error(`run.settled never appeared for ${runId}; tail: ${tail}`)
  }
  return journal
}

function readJournalByIdLocal(runsDir, runId) {
  const path = join(runsDir, `${runId}.jsonl`)
  if (!existsSync(path)) return undefined
  return { path, runId, events: readFileSync(path, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)) }
}

/** 从 journal 提取 RFL 终态 runDir（result.runDir；skill-data 精确清理锚）。 */
function runDirOf(journal) {
  const settled = journal.events.find((e) => e.type === 'run.settled')
  const result = settled?.result
  return result && typeof result === 'object' && typeof result.runDir === 'string' ? result.runDir : undefined
}

try {
  const sampleTxt = join(dirs.projectDir, 'sample.txt')
  writeFileSync(sampleTxt, 'const answer = 42\n')
  const reviewerMd = join(dirs.projectDir, 'b10-reviewer.md')
  writeFileSync(reviewerMd, `---
name: b10-reviewer
description: B10 probe reviewer (mock LLM returns structured verdicts)
---

You review the target and return the structured verdict.
`)

  // ── 成员结构化返回（structured_output 工具调用；每回合 = toolCall 步 + text 收尾步）──
  const rv = (payload) => [{ toolCalls: [{ name: 'structured_output', args: payload }], stopReason: 'toolUse' }, { text: 'review done', stopReason: 'stop' }]

  // reviewerSchema 根级 strict + required 恒含 report_file（T9 前缀稳定化）——mock 返回
  // 必须申报全部 required 字段（真实 LLM 场景由 schema-arming 提示自补）。
  const reviewerClean = () => rv({ report_file: '/tmp/b10-report-clean.md', report_content: '# clean\nno issues found', must_fix: 0, suggestion: 0, reconciliation: [], problems: [] })
  const reviewerFindings = () => rv({
    report_file: '/tmp/b10-report-findings.md',
    report_content: '# findings\n- MF-1 major: bad thing\n- S-1 minor: meh\n- S-2 minor: also meh',
    must_fix: 1, suggestion: 2, reconciliation: [], problems: [
      { ref: 'MF-1', level: 'major', title: 'bad thing' },
      { ref: 'S-1', level: 'minor', title: 'meh' },
      { ref: 'S-2', level: 'minor', title: 'also meh' },
    ],
  })
  const reviewerReconciled = () => rv({
    report_file: '/tmp/b10-report-reconciled.md',
    report_content: '# all fixed',
    must_fix: 0, suggestion: 0, reconciliation: [
      { prev_id: 'MF-1', status: 'fixed', evidence: 'verified: sample.txt rewritten' },
      { prev_id: 'S-1', status: 'fixed', evidence: 'verified: cleaned' },
      { prev_id: 'S-2', status: 'fixed', evidence: 'verified: cleaned' },
    ], problems: [],
  })
  const reviewerOneMustFix = () => rv({
    report_file: '/tmp/b10-report-defect.md',
    report_content: '# one must-fix',
    must_fix: 1, suggestion: 0, reconciliation: [], problems: [{ ref: 'MF-1', level: 'major', title: 'bad thing' }],
  })

  const aggLedger = (reportFile) => rv({
    report_file: reportFile,
    must_fix: 1, suggestion: 2,
    must_fix_ids: [{ id: 'MF-1', title: 'bad thing', severity: 'major', adjudication: 'evidence', files: ['sample.txt'], evidence: 'ev', guidance: 'fix it' }],
    suggestion_ids: [
      { id: 'S-1', title: 'meh', severity: 'minor', adjudication: 'evidence' },
      { id: 'S-2', title: 'also meh', severity: 'minor', adjudication: 'evidence' },
    ],
    groups: [{ id: 'G1', issueIds: ['MF-1', 'S-1', 'S-2'] }],
    fixes_caution: [], scores: [],
  })
  const aggEmpty = (reportFile) => rv({
    report_file: reportFile, must_fix: 0, suggestion: 0,
    must_fix_ids: [], suggestion_ids: [], groups: [], fixes_caution: [], scores: [],
  })
  const aggLedgerDefect = (reportFile) => rv({
    report_file: reportFile, must_fix: 1, suggestion: 0,
    // 台账缺陷形态：must_fix>0 但无 must_fix_ids（detectLedgerDefect must-fix 通道命中）
  })
  const fixerDone = () => rv({
    fixed_count: 3,
    fixes: [
      { issue_id: 'MF-1', description: 'fixed bad thing', self_check: 'grep -c bad sample.txt # 0', affected_files: ['sample.txt'] },
      { issue_id: 'S-1', description: 'cleaned meh', self_check: 'grep -c meh sample.txt # 0', affected_files: ['sample.txt'] },
      { issue_id: 'S-2', description: 'cleaned also meh', self_check: 'grep -c "also meh" sample.txt # 0', affected_files: ['sample.txt'] },
    ],
    deferred: [], disputed: [],
  })

  // 成员队列时序（mock-sub，跨场景严格按调用序）：
  // 场景① R1(clean 0/0)｜场景② R1(1+2) → agg(台账) → fixer → R2(对账 0/0) → agg2(空)｜场景③ R1(1MF) → agg(缺陷) → agg-retry(缺陷)
  const script = {
    'mock-1': [
      // turn 1：poison 脚本（本地 require 现有 helper → 静态检查拒载）
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<POISON>>', slug: 'b10-poison' } }], stopReason: 'toolUse' },
      { text: 'Poison rejected.', stopReason: 'stop' },
      // turn 2：RFL 零 issue
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<RFL>>', args: { targetType: 'file', target: '<<TARGET>>', batch1: '<<REVIEWER>>', maxRounds: 3, autoCommit: false }, model: 'mockllm/mock-sub', slug: 'b10-clean' } }], stopReason: 'toolUse' },
      { text: 'Clean workflow started.', stopReason: 'stop' },
      { text: 'Noticed clean completion.', stopReason: 'stop' },
      // turn 3：RFL 2+1 issues 一批修复
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<RFL>>', args: { targetType: 'file', target: '<<TARGET>>', batch1: '<<REVIEWER>>', maxRounds: 4, autoCommit: false }, model: 'mockllm/mock-sub', slug: 'b10-fix' } }], stopReason: 'toolUse' },
      { text: 'Fix workflow started.', stopReason: 'stop' },
      { text: 'Noticed fix completion.', stopReason: 'stop' },
      // turn 4：RFL aggregator 台账缺陷 → aggregator-failure
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<RFL>>', args: { targetType: 'file', target: '<<TARGET>>', batch1: '<<REVIEWER>>', maxRounds: 3, autoCommit: false }, model: 'mockllm/mock-sub', slug: 'b10-defect' } }], stopReason: 'toolUse' },
      { text: 'Defect workflow started.', stopReason: 'stop' },
      { text: 'Noticed defect completion.', stopReason: 'stop' },
    ],
    'mock-sub': [
      ...reviewerClean(),                                    // 场景① R1
      ...reviewerFindings(), ...aggLedger('/tmp/b10-agg-fix-r1.md'), ...fixerDone(), ...reviewerReconciled(), ...aggEmpty('/tmp/b10-agg-fix-r2.md'), // 场景②
      ...reviewerOneMustFix(), ...aggLedgerDefect('/tmp/b10-agg-def-r1.md'), ...aggLedgerDefect('/tmp/b10-agg-def-r1-retry.md'), // 场景③
    ],
  }

  const poisonPath = join(dirs.projectDir, 'poison-wf.js')
  // 现存 helper 作为被拒对象（_shared/agent-refs.cjs 已随 B13 退役）：静态检查的
  // local require 禁令与目标文件是否存在无关，用真实存在的单文件契约外依赖作靶。
  const poisonHelperPath = join(repo, 'packages', 'subagent-core', 'workflows', 'review-fix-loop-utils.cjs')
  writeFileSync(poisonPath, `/* @pi-meta
name: poison-wf
description: B10 negative probe — local require of an existing helper must be rejected by the sandbox static check.
phases: [work]
parameters:
  type: object
  properties: {}
*/

const refs = require(${JSON.stringify(poisonHelperPath)});
phase("work");
return { refs: typeof refs };
`)

  const rig = await startRigWithTps(dirs, script)
  cleanupMock = rig.cleanupMock
  const pi = spawnPi(dirs)
  try {
    if (!(await waitReady(pi))) {
      throw new Error(`pi not ready (exit=${pi.child.exitCode}) stderr=${pi.stderrLog.join('').slice(0, 800)}`)
    }
    const rootSid = rootSessionId(pi)
    fact('rootSessionId', rootSid)
    const runsDir = runsDirOf(dirs, rootSid)

    // 剧本占位回填
    for (const step of script['mock-1']) {
      if (step.toolCalls === undefined) continue
      for (const call of step.toolCalls) {
        const a = call.args
        if (typeof a?.name === 'string' && a.name === '<<POISON>>') a.name = poisonPath
        if (typeof a?.name === 'string' && a.name === '<<RFL>>') {
          a.name = join(repo, 'packages', 'subagent-core', 'workflows', 'review-fix-loop.js')
        }
        if (a?.args && typeof a.args.target === 'string' && a.args.target === '<<TARGET>>') a.args.target = sampleTxt
        if (a?.args && typeof a.args.batch1 === 'string' && a.args.batch1 === '<<REVIEWER>>') a.args.batch1 = reviewerMd
      }
    }

    // ══ 场景 ④：本地 require 现有 helper 冲突 → fail-fast 拒载 ═══════════
    const mark1 = await runTurn(pi, 'Run the poison workflow now.')
    const res1 = toolResults(pi, mark1)
    obs('B10/poison-rejected', /"isError":true/.test(res1) && /(local require|static check|sandbox)/i.test(res1), { hit: res1.slice(0, 260) })
    obs('B10/poison-zero-journal', !existsSync(runsDir) || readdirSync(runsDir).length === 0, { files: existsSync(runsDir) ? readdirSync(runsDir) : [] })

    // ══ 场景 ①：0 issue → 零修复批次 clean 收敛 ═══════════════════════
    await runTurn(pi, 'Start the clean review-fix-loop now.')
    const cleanRunId = await pi.waitFor(() => readJournal(runsDir)?.runId, 30000)
    if (cleanRunId === undefined) throw new Error(`no clean journal appeared; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('cleanRunId', cleanRunId)
    const cleanJournal = await waitForRunSettled(pi, runsDir, cleanRunId, 110000)
    const cleanResult = cleanJournal.events.find((e) => e.type === 'run.settled')?.result
    fact('cleanResult', cleanResult)
    obs('B10/clean-terminated', cleanResult?.terminated === 'clean', { terminated: cleanResult?.terminated })
    obs('B10/clean-total-fixed-zero', cleanResult?.totalFixed === 0, { totalFixed: cleanResult?.totalFixed })
    obs('B10/clean-one-review-step', cleanJournal.events.filter((e) => e.type === 'step.started').length === 1, { steps: cleanJournal.events.filter((e) => e.type === 'step.started').map((e) => e.name) })
    const cleanRunDir = runDirOf(cleanJournal)
    if (cleanRunDir) rflRunDirs.push(cleanRunDir)

    // ══ 场景 ②：2+1 issues 一批修复后 clean + suggestion_ids 真校验 ════
    await runTurn(pi, 'Start the review-fix-loop with findings now.')
    const fixRunId = await pi.waitFor(() => {
      const files = existsSync(runsDir) ? readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl') && f !== `${cleanRunId}.jsonl`) : []
      return files.length === 1 ? files[0].replace(/\.jsonl$/, '') : undefined
    }, 30000)
    if (fixRunId === undefined) throw new Error(`no fix journal appeared; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('fixRunId', fixRunId)
    const fixJournal = await waitForRunSettled(pi, runsDir, fixRunId, 110000)
    const fixResult = fixJournal.events.find((e) => e.type === 'run.settled')?.result
    fact('fixResult', fixResult)
    obs('B10/fix-terminated-clean', fixResult?.terminated === 'clean', { terminated: fixResult?.terminated })
    obs('B10/fix-total-fixed-three', fixResult?.totalFixed === 3, { totalFixed: fixResult?.totalFixed })

    // suggestion_ids 真校验：fixer 文档收到的 id 集合 ⊆ review 报告实际产出的 id 集合
    const fixRunDir = runDirOf(fixJournal)
    if (fixRunDir) rflRunDirs.push(fixRunDir)
    const fixerDocPath = fixRunDir ? join(fixRunDir, 'batch-1', 'round-1', 'aggregate-4-fixer-1.md') : undefined
    obs('B10/fixer-doc-present', fixerDocPath !== undefined && existsSync(fixerDocPath), { fixerDocPath })
    if (fixerDocPath !== undefined && existsSync(fixerDocPath)) {
      const doc = readFileSync(fixerDocPath, 'utf8')
      const idMatches = [...doc.matchAll(/\b(MF-1|S-1|S-2)\b/g)].map((m) => m[1])
      const docIds = [...new Set(idMatches)]
      const producedIds = ['MF-1', 'S-1', 'S-2'] // reviewer 报告 problems 实际产出（aggregator 台账原样承接）
      const subset = docIds.every((id) => producedIds.includes(id))
      obs('B10/suggestion-ids-subset', subset && docIds.includes('S-1') && docIds.includes('S-2'), { docIds, producedIds })
      fact('fixerDoc', doc.split('\n').slice(0, 24).join(' | '))
    }

    // ══ 场景 ③：aggregator 台账缺陷 → terminated 首行披露 + 流程中止 ═══
    await runTurn(pi, 'Start the review-fix-loop with a ledger-defect aggregator now.')
    const defectRunId = await pi.waitFor(() => {
      const files = existsSync(runsDir) ? readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl') && f !== `${cleanRunId}.jsonl` && f !== `${fixRunId}.jsonl`) : []
      return files.length === 1 ? files[0].replace(/\.jsonl$/, '') : undefined
    }, 30000)
    if (defectRunId === undefined) throw new Error(`no defect journal appeared; stderr=${pi.stderrLog.join('').slice(0, 400)}`)
    fact('defectRunId', defectRunId)
    const defectJournal = await waitForRunSettled(pi, runsDir, defectRunId, 110000)
    const defectResult = defectJournal.events.find((e) => e.type === 'run.settled')?.result
    fact('defectResult', defectResult)
    obs('B10/defect-terminated-tag', defectResult?.terminated === 'aggregator-failure', { terminated: defectResult?.terminated })
    // 流程中止：无 fix 阶段步骤（步骤只有 reviewer×1 + aggregator×2——重试一次后终判）
    const defectStepNames = defectJournal.events.filter((e) => e.type === 'step.started').map((e) => e.name)
    obs('B10/defect-flow-aborted', defectStepNames.length === 3, { steps: defectStepNames })

    const defectRunDir = runDirOf(defectJournal)
    if (defectRunDir) rflRunDirs.push(defectRunDir)
    // 通知首行：[script: terminated=aggregator-failure] + 防偷懒收尾提示
    const defectNotify = await pi.waitFor(() => readWorkflowNotifies(dirs).find((n) => n.details?.runId === defectRunId), 30000)
    obs('B10/defect-notify-delivered', defectNotify !== undefined, { seen: readWorkflowNotifies(dirs).map((n) => n.details?.runId) })
    if (defectNotify !== undefined) {
      const firstLine = String(defectNotify.content ?? '').split('\n')[0] ?? ''
      const fullText = String(defectNotify.content ?? '')
      fact('defectNotifyFirstLine', firstLine)
      obs('B10/notify-first-line-terminated-tag', firstLine.includes('[script: terminated=aggregator-failure]'), { firstLine })
      obs('B10/notify-non-clean-reminder', fullText.length > firstLine.length && /not (?:a )?task completion|防偷懒|do not/i.test(fullText.split('\n').slice(1).join('\n')), { tail: fullText.split('\n').slice(1, 3).join(' | ').slice(0, 240) })
    }
  } finally {
    pi.kill()
  }
} catch (err) {
  process.stdout.write(`FATAL ${err && err.stack ? err.stack : String(err)}\n`)
  obs('B10/fatal', false, String(err && err.message ? err.message : err).slice(0, 200))
} finally {
  // RFL run 目录（skill-data 根共享目录内的 runId 隔离树）：探针自建自清
  for (const d of rflRunDirs) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  cleanup(dirs, cleanupMock)
}

// ══ ⑤ 新 API 最小片段实跑（acceptance B10①：$CTX 恒信封 agent() 片段）═════════
// wfAgent 适配层已退役；此段在新 Worker 闭包沙箱（WorkflowWorkerHost + buildWorkerScript，
// 与引擎同一条沙箱代码路径）实跑消费 $CTX.{runId,model,workspace} 的恒信封 agent() 片段，
// 探针扮演宿主端口（step-call → step-result 信封回投），断言恒 resolve 统一信封与
// $CTX 三字段透传。TS 源导入经 data: URL resolve 钩子（与 b9 同款）。
try {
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
  const { WorkflowWorkerHost } = await import(join(repo, 'packages', 'subagent-core', 'src', 'workflow2', 'sandbox', 'worker-host.ts'))
  const ctxRunId = `wf2-b10-ctx-${Date.now().toString(36)}`
  const ctxModel = 'mockllm/mock-sub'
  const snippet = [
    'phase("work");',
    'log("ctx probe: " + $CTX.runId + " model=" + String($CTX.model ?? "none"));',
    'const withSchema = await agent({ name: "ctx-probe-schema", prompt: "echo " + $CTX.runId, schema: { type: "object", properties: { runId: { type: "string" } }, required: ["runId"], additionalProperties: false } });',
    'const failed = await agent({ name: "ctx-probe-fail", prompt: "will be rejected", reuse: true });',
    'return {',
    '  runId: $CTX.runId,',
    '  model: $CTX.model ?? null,',
    '  workspace: $CTX.workspace,',
    '  envelopeOk: withSchema.ok === true && withSchema.value && withSchema.value.runId === $CTX.runId,',
    '  envelopeFailShape: failed.ok === false && failed.error && failed.error.code === "member_in_flight",',
    '};',
  ].join('\n')
  const receivedOpts = []
  const sandboxMessages = []
  const sandboxDone = new Promise((resolveSandbox) => {
    const host = new WorkflowWorkerHost({
      payload: { scriptSource: snippet, args: {}, ctx: { runId: ctxRunId, model: ctxModel, workspace: dirs.projectDir } },
      onMessage: (message) => {
        if (message.type === 'step-call') {
          receivedOpts.push(message.opts)
          if (message.stepIndex === 0) host.postStepResult(0, { ok: true, value: { runId: ctxRunId }, rawText: JSON.stringify({ runId: ctxRunId }), durationMs: 4 }, false)
          else host.postStepResult(1, { ok: false, error: { code: 'member_in_flight', message: 'in-flight mutual exclusion' }, durationMs: 2 }, false)
          return
        }
        sandboxMessages.push(message)
        if (message.type === 'return' || message.type === 'error') resolveSandbox(message)
      },
      onExit: () => resolveSandbox({ type: 'exit-no-return' }),
    })
    host.start()
    // 断言语义超时（测试基建白名单⑤）：30s 无 return/error 判未完成（非运行时机制）
    setTimeout(() => resolveSandbox({ type: 'deadline' }), 30000)
  })
  const outcome = await sandboxDone
  obs('B10/ctx-envelope-opts', receivedOpts.length === 2 && receivedOpts[0]?.schema?.type === 'object' && receivedOpts[0]?.name === 'ctx-probe-schema' && receivedOpts[1]?.reuse === true, { receivedOpts })
  const returned = outcome.type === 'return' && typeof outcome.value === 'object' ? outcome.value : undefined
  obs('B10/ctx-envelope-constant-resolve', outcome.type === 'return' && !sandboxMessages.some((m) => m.type === 'error'), { outcome: outcome.type, messages: sandboxMessages.map((m) => m.type) })
  obs('B10/ctx-fields-passthrough', returned !== undefined && returned.runId === ctxRunId && returned.model === ctxModel && returned.workspace === dirs.projectDir, { returned })
  obs('B10/ctx-envelope-flags', returned !== undefined && returned.envelopeOk === true && returned.envelopeFailShape === true, { returned })
} catch (err) {
  obs('B10/ctx-segment-fatal', false, String(err && err.stack ? err.stack : err).slice(0, 400))
}

exitCode = finish('B10')
if (exitCode === 0) process.stdout.write('B10_PASS\n')
process.exit(exitCode)
