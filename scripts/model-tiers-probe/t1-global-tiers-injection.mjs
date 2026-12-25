// T1：全局默认表注入（真机）。
// 无档位文件起步 → 探针写全局默认表（fast / deep）→ 真实 pi 进程下首条用户消息 run
// 的系统提示（mock LLM 捕获）含 <available_model_tiers> 段、条目与文件一致、按 id
// 码点序（deep, fast）；subagent_start 工具 description 含档位用法句。
// 预期 contains：RESULT fail=0 / SEGMENT_SOURCE=global / SEGMENT_ORDER=deep,fast / DESC_HINT=subagent_start
import { Probe, createMockLlm, setupDirs, startPi, rmRf, tierIdsInSegment, toolDescription, toolModelParamDescription } from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

async function main() {
  mock = await createMockLlm({ main: [{ text: 'ok' }] })
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers([
    { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
    { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
  ])
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 't1' })

  await pi.promptDialog('hello tiers')

  const mainReq = mock.requests.find((r) => r.model === 'mock-main')
  if (!mainReq) throw new Error('no main-process LLM request captured')

  const hasSegment = mainReq.system.includes('<available_model_tiers>')
  const ids = tierIdsInSegment(mainReq.system)
  probe.assert(
    'SEGMENT_SOURCE',
    hasSegment && ids !== null && ids.includes('fast') && ids.includes('deep'),
    `SEGMENT_SOURCE=global ids=${JSON.stringify(ids)} (probe wrote global table only, segment matches it)`,
  )
  probe.assert(
    'SEGMENT_ORDER',
    ids !== null && ids.join(',') === 'deep,fast',
    `SEGMENT_ORDER=${ids === null ? 'absent' : ids.join(',')}`,
  )
  const fastRow = /<tier><id>fast<\/id><model>mockllm\/mock-fast<\/model><thinkingLevel>medium<\/thinkingLevel><\/tier>/.test(mainReq.system)
  const deepRow = /<tier><id>deep<\/id><model>mockllm\/mock-deep<\/model><thinkingLevel>high<\/thinkingLevel><\/tier>/.test(mainReq.system)
  probe.assert('SEGMENT_ENTRIES_MATCH_FILE', fastRow && deepRow, `fastRow=${fastRow} deepRow=${deepRow}`)

  const desc = toolDescription(mainReq, 'subagent_start') + '\n' + toolModelParamDescription(mainReq, 'subagent_start')
  probe.assert(
    'DESC_HINT',
    desc.includes('available_model_tiers'),
    `DESC_HINT=subagent_start hintPresent=${desc.includes('available_model_tiers')}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[t1] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
