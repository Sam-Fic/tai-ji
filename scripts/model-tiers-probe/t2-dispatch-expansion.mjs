// T2：派发展开（真机）。
// 同一 run 内 mock LLM 先后发 subagent_start({ model: "fast" }) 与
// subagent_start({ model: "mockllm/mock-deep:low" })；子进程的 LLM 请求（mock server
// 记录）model 与思考等级字段 = 展开值（fast → mockllm/mock-fast:medium；具体模型串
// 原样透传）。mock 模型条目 reasoning: true → 请求体 reasoning_effort 可取证。
// 预期 contains：RESULT fail=0 / CHILD_MODEL=mockllm/mock-fast:medium / PASSTHROUGH_CHILD_MODEL=mockllm/mock-deep:low
import { Probe, createMockLlm, setupDirs, startPi, rmRf, waitFor } from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

async function main() {
  mock = await createMockLlm({
    main: [
      { toolCalls: [{ name: 'subagent_start', args: { task: 'tier expansion check', slug: 't2-fast', model: 'fast' } }] },
      { toolCalls: [{ name: 'subagent_start', args: { task: 'passthrough check', slug: 't2-pass', model: 'mockllm/mock-deep:low' } }] },
    ],
  })
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers([
    { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
    { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
  ])
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 't2' })

  await pi.promptDialog('dispatch two subagents')

  // 等两个子进程请求都到达（展开派发是 bg 形态，主回合先收尾也继续等）。
  await waitFor(
    () =>
      mock.requests.some((r) => r.model === 'mock-fast') && mock.requests.some((r) => r.model === 'mock-deep'),
    60000,
    'both child-process LLM requests captured',
  )

  const fastChild = mock.requests.find((r) => r.model === 'mock-fast')
  const deepChild = mock.requests.find((r) => r.model === 'mock-deep')
  probe.assert(
    'CHILD_MODEL',
    fastChild !== undefined && fastChild.reasoningEffort === 'medium',
    `CHILD_MODEL=mockllm/mock-fast:medium observed=${fastChild ? `mock-fast:${fastChild.reasoningEffort ?? 'none'}` : 'absent'}`,
  )
  probe.assert(
    'PASSTHROUGH_CHILD_MODEL',
    deepChild !== undefined && deepChild.reasoningEffort === 'low',
    `PASSTHROUGH_CHILD_MODEL=mockllm/mock-deep:low observed=${deepChild ? `mock-deep:${deepChild.reasoningEffort ?? 'none'}` : 'absent'}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[t2] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
