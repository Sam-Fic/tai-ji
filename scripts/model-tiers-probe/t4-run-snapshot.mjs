// T4：run 级快照（真机）。
// run1：mock server 收到首请求时把全局表 fast 改指向 mock-deep:high 并返回
// subagent_start({ model: "fast" }) → 本 run 内子进程仍为 mock-fast:medium（快照）；
// run2：下一条用户消息 → 段显示新表、子进程为 mock-deep:high；随后删档位 fast
// （保留 deep）→ run3 传该名报 tier_not_found。
// 预期 contains：RESULT fail=0 / RUN1_CHILD_MODEL=mockllm/mock-fast:medium /
// RUN2_CHILD_MODEL=mockllm/mock-deep:high / RUN3_ERROR_KIND=tier_not_found
import { Probe, createMockLlm, setupDirs, startPi, rmRf, tierIdsInSegment, waitFor } from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

const GLOBAL_V1 = [{ id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' }]
const GLOBAL_V2 = [{ id: 'fast', model: 'mockllm/mock-deep', thinkingLevel: 'high' }]
const GLOBAL_AFTER_DELETE = [{ id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' }]

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

async function main() {
  mock = await createMockLlm({
    // 删档位时点 = run2 子进程（mock-deep）首请求应答前——run2 内派发用快照不受影响，
    // run3 起新表生效（快照语义的时点锚，acceptance T4「同法删档位」）。
    childEffects: { 'mock-deep': () => dirs.writeGlobalTiers(GLOBAL_AFTER_DELETE) },
    main: [],
  })
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers(GLOBAL_V1)
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 't4' })

  // run1：改表（v2）+ 派发 fast —— 快照已在 before_agent_start 发布（v1）
  mock.expect({
    sideEffect: () => dirs.writeGlobalTiers(GLOBAL_V2),
    toolCalls: [{ name: 'subagent_start', args: { task: 'snapshot run1', slug: 't4-r1', model: 'fast' } }],
  })
  await pi.promptDialog('run1')
  await waitFor(
    () => mock.requests.some((r) => r.model === 'mock-fast'),
    60000,
    'run1 child request (mock-fast) captured',
  )
  const run1Child = mock.requests.find((r) => r.model === 'mock-fast')
  probe.assert(
    'RUN1_CHILD_MODEL',
    run1Child !== undefined && run1Child.reasoningEffort === 'medium',
    `RUN1_CHILD_MODEL=mockllm/mock-fast:medium observed=${run1Child ? `mock-fast:${run1Child.reasoningEffort ?? 'none'}` : 'absent'}`,
  )

  // run2：派发 fast —— 快照 v2（before_agent_start 现读改后的表）
  mock.expect({ toolCalls: [{ name: 'subagent_start', args: { task: 'snapshot run2', slug: 't4-r2', model: 'fast' } }] })
  const seqBeforeRun2 = mock.requests.length
  await pi.promptDialog('run2')
  await waitFor(() => mock.requests.filter((r) => r.model === 'mock-deep').length >= 1, 60000, 'run2 child request captured')
  // 取证窗口 = run2 的主请求（seqBeforeRun2 之后）；取**最早**含段者 = run2t1（派发
  // 决策所在请求）——bg-notify 再起的后序 turn 会重新现读（已是删后表），不可作取证。
  const run2Main = mock.requests
    .filter((r) => r.model === 'mock-main' && r.seq >= seqBeforeRun2 && r.system.includes('<available_model_tiers>'))[0]
  const run2Ids = run2Main ? tierIdsInSegment(run2Main.system) : null
  const run2FastRow = run2Main
    ? /<tier><id>fast<\/id><model>mockllm\/mock-deep<\/model><thinkingLevel>high<\/thinkingLevel>/.test(run2Main.system)
    : false
  probe.assert(
    'RUN2_SEGMENT',
    run2FastRow,
    `RUN2_SEGMENT_UPDATED=${run2FastRow} ids=${JSON.stringify(run2Ids)}`,
  )
  const run2Child = mock.requests.filter((r) => r.model === 'mock-deep')[0]
  probe.assert(
    'RUN2_CHILD_MODEL',
    run2Child !== undefined && run2Child.reasoningEffort === 'high',
    `RUN2_CHILD_MODEL=mockllm/mock-deep:high observed=${run2Child ? `mock-deep:${run2Child.reasoningEffort ?? 'none'}` : 'absent'}`,
  )

  // run3（删档位后）：派发 fast —— 快照已无 fast → 工具错误回执
  mock.expect({ toolCalls: [{ name: 'subagent_start', args: { task: 'snapshot run3', slug: 't4-r3', model: 'fast' } }] })
  const seqBeforeRun3 = mock.requests.length
  await pi.promptDialog('run3')
  const run3Main = [...mock.requests]
    .reverse()
    .find((r) => r.model === 'mock-main' && r.seq >= seqBeforeRun3)
  const run3ToolResult = run3Main ? JSON.stringify(run3Main.messages).includes('tier_not_found') : false
  probe.assert(
    'RUN3_ERROR_KIND',
    run3ToolResult,
    `RUN3_ERROR_KIND=tier_not_found inToolResult=${run3ToolResult}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[t4] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
