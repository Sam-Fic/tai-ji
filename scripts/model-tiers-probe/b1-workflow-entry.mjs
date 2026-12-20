// B1：workflow 入口（真机，E13 run 级 + 脚本逐调用 + resume，双路径验证）。
// 段1（pi1）：workflow_run({ model: "fast" }) → 首帧 model = 展开值 mockllm/mock-fast
//（RUN_MODEL_STORED）；脚本内 agent({ model: "deep" }) → 成员子进程请求 mock-deep
// + reasoning_effort=high（MEMBER_MODEL，:high 内联后缀进 spawn 词形的取证旁证）。
// 成员在途（mock 挂起应答）时 SIGTERM pi1 → 优雅 shutdown → run.interrupted。
// 段2（pi2，同会话恢复）：workflow_control({ action: "resume", model: "deep" }) →
// journal model.overridden 帧以展开值存储（RESUME_MODEL_STORED=mockllm/mock-deep，
// thinkingLevel=high）；:671 userOverride 形（run 级覆盖重咨询）对含 "/" 串透传，
// 无需重复展开（双路径中的另一路径由 resume 重派消费 run 级覆盖值实证）。
// 预期 contains：RESULT fail=0 / RUN_MODEL_STORED=mockllm/mock-fast /
// MEMBER_MODEL=mockllm/mock-deep:high / RESUME_MODEL_STORED=mockllm/mock-deep
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Probe,
  createMockLlm,
  setupDirs,
  startPi,
  rmRf,
  waitFor,
  readJournalEvents,
} from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi1, pi2
// pi1/pi2 共用的调用方自有会话目录（R1-N1）：resume 依赖 pi1.close() 后目录仍在
// （读 session 文件 + pi2 复用），harness 对 override 传入的目录收割零触碰——生命周期
// 归本探针，cleanup 自删（C-P13 泄漏本体仍被清理，不依赖 harness 兕底）。
let pi1SessionDir

async function cleanup() {
  await pi2?.close()
  await pi1?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
  if (pi1SessionDir) rmRf(pi1SessionDir)
}

function runsDir(sid) {
  return join(dirs.dataDir, 'ext-sessions', sid, 'workflow', 'runs')
}

function waitForRunJournal(runsDirAbs) {
  let journalPath
  return waitFor(() => {
    if (!existsSync(runsDirAbs)) return false
    const files = readdirSync(runsDirAbs).filter((f) => f.endsWith('.jsonl'))
    if (files.length !== 1) return false
    journalPath = join(runsDirAbs, files[0])
    return readJournalEvents(journalPath).some((e) => e.type === 'run.created')
  }, 30000, 'run journal on disk').then(() => journalPath)
}

function waitForResumedRunSettled(journalPath) {
  // resume 重派收敛（run 级覆盖重咨询路径——:671 壳对含 "/" 串透传，无需重复展开）：
  // 断点成员重派 → 新成员请求正常应答（hold 已解除）→ run 终局落盘。
  return waitFor(() => {
    try {
      const events = readJournalEvents(journalPath)
      return events.some((e) => e.type === 'run.settled' || e.type === 'run.completed')
    } catch {
      return false
    }
  }, 90000, 'resumed run settled')
}

function assertRedispatch() {
  const resumedMember = mock.requests.filter((r) => r.model === 'mock-deep')
  probe.assert(
    'RESUME_MEMBER_REDISPATCH',
    resumedMember.length >= 2 && resumedMember[1].reasoningEffort === 'high',
    `RESUME_MEMBER=mockllm/mock-deep:high requests=${resumedMember.length} thinking=${resumedMember[1]?.reasoningEffort ?? 'none'}`,
  )
}

async function segment1(scriptFile) {
  // 段1：detached（SIGTERM 优雅 shutdown 落 run.interrupted）。会话目录由探针自建
  //（override 传入 = 调用方自有，harness 收割零触碰，R1-N1）。
  pi1SessionDir = mkdtempSync(join(tmpdir(), 'mt-probe-b1a-sessions-'))
  pi1 = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 'b1a', detached: true, sessionDirOverride: pi1SessionDir })
  const sid = await pi1.findSessionId()

  mock.expect({
    toolCalls: [{ name: 'workflow_run', args: { name: scriptFile, slug: 'b1-run', model: 'fast' } }],
  })
  await pi1.promptDialog('start the workflow on tier fast')
  await waitFor(() => mock.heldCount() >= 1, 60000, 'member request held (run running)')

  const journalPath = await waitForRunJournal(runsDir(sid))
  const runId = journalPath.split('/').pop().replace(/\.jsonl$/, '')

  // RUN_MODEL_STORED：首帧 run.created.model = 展开值（provider/modelId，无 :level 后缀）
  const created = readJournalEvents(journalPath).find((e) => e.type === 'run.created')
  probe.assert(
    'RUN_MODEL_STORED',
    created?.model === 'mockllm/mock-fast',
    `RUN_MODEL_STORED=mockllm/mock-fast observed=${created?.model ?? 'absent'}`,
  )

  // MEMBER_MODEL：脚本逐调用展开 → 成员子进程请求 model=mock-deep + reasoning_effort=high
  const member = mock.requests.find((r) => r.model === 'mock-deep')
  probe.assert(
    'MEMBER_MODEL',
    member !== undefined && member.reasoningEffort === 'high',
    `MEMBER_MODEL=mockllm/mock-deep:high observed=${member ? `mock-deep:${member.reasoningEffort ?? 'none'}` : 'absent'}`,
  )

  // 段1 收尾：SIGTERM 优雅 shutdown（shutdownInterruptAll 落 run.interrupted）
  await pi1.close()
  await waitFor(
    () => existsSync(journalPath) && readJournalEvents(journalPath).some((e) => e.type === 'run.interrupted'),
    30000,
    'run.interrupted written by graceful shutdown',
  )
  mock.releaseHeld()
  return { journalPath, runId, sid }
}

async function segment2({ journalPath, runId, sid }) {
  // 段2：同会话恢复（rootSessionId 同源才能 resume pi1 的 run）
  const sessionFiles = readdirSync(pi1.sessionDir).filter((f) => f.endsWith('.jsonl'))
  if (sessionFiles.length !== 1) throw new Error(`expected exactly one session file, got ${sessionFiles.length}`)
  pi2 = await startPi({
    agentDir: dirs.agentDir,
    dataDir: dirs.dataDir,
    label: 'b1b',
    sessionDirOverride: pi1.sessionDir,
    resumeSessionFile: join(pi1.sessionDir, sessionFiles[0]),
    // workflow_control 是 deferred 暴露（tool-declaration-slimming D4）——mock LLM 无
    // tool_search 链路，强制激活（与真实宿主的检索激活等价的 CLI 形态）。
    extraArgs: ['-t', '+workflow_control'],
  })
  const sid2 = await pi2.findSessionId()
  probe.assert(
    'SAME_SESSION',
    sid2 === sid,
    `resumeRoot=sid2===sid (${sid2 === sid}) sid=${sid}`,
  )

  mock.expect({
    toolCalls: [{ name: 'workflow_control', args: { action: 'resume', runId, model: 'deep' } }],
  })
  await pi2.promptDialog('resume the run on tier deep')

  // RESUME_MODEL_STORED：model.overridden 帧以展开值存储（thinkingLevel 档位自带缺省）
  await waitFor(
    () => readJournalEvents(journalPath).some((e) => e.type === 'model.overridden'),
    60000,
    'model.overridden frame in journal',
  )
  const overridden = readJournalEvents(journalPath).find((e) => e.type === 'model.overridden')
  probe.assert(
    'RESUME_MODEL_STORED',
    overridden?.provider === 'mockllm' && overridden?.modelId === 'mock-deep',
    `RESUME_MODEL_STORED=mockllm/mock-deep observed=${overridden?.provider ?? '?'}/${overridden?.modelId ?? '?'} thinking=${overridden?.thinkingLevel ?? 'none'}`,
  )

  await waitForResumedRunSettled(journalPath)
  assertRedispatch()
}

async function main() {
  mock = await createMockLlm({ holdChildModels: ['mock-deep'] })
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers([
    { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
    { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
  ])
  const scriptPath = join(dirs.dataDir, 'wf-b1.js')
  writeFileSync(
    scriptPath,
    `/* @pi-meta
name: b1-tier-workflow
description: b1 workflow tier expansion probe script
phases:
  - run
*/
const r = await agent({ prompt: "b1 tier member", name: "m1", model: "deep" });
return { ok: r.ok === true };
`,
  )
  const first = await segment1(scriptPath)
  await segment2(first)
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b1] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
