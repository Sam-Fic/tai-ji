// B5：未定义档位名（真机，两个入口）。
// subagent_start / subagent_set_model 两入口传 "nope" → 档位未命中走 N1 透传终审
// （isAdjudicableTierMiss：tier_not_found 不在壳层原样抛码，原串交 catalog 断言链否决），
// toolResult 错误回执前置 tierMissHintLine 语境行（model-tiers: "nope" is not a tier
// of this session + Available tiers: deep, fast + 恢复动作）并含 catalog 未命中原因；
// 派发数 0（零子进程 spawn）。
// 预期 contains：RESULT fail=0 / ENTRY_POINTS=2 / ERROR_KIND=tier_miss_fallthrough /
// AVAILABLE=deep,fast / DISPATCHES=0
import {
  Probe,
  createMockLlm,
  setupDirs,
  startPi,
  rmRf,
} from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

const TIERS = [
  { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
  { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
]

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

/** 最近一条主请求 messages 的 toolResult 文本（sinceSeq 之后的取证窗）。 */
function lastMainTextSince(mock, sinceSeq) {
  const hit = [...mock.requests].reverse().find((r) => r.model === 'mock-main' && r.seq >= sinceSeq)
  if (hit === undefined) return ''
  return hit.messages
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n')
}

/** 两入口共同的未命中档位错误回执判据：tierMissHintLine 语境行 + 可用清单 + catalog 否决原因。 */
function isTierMissReceipt(text) {
  return (
    text.includes('model-tiers: "nope" is not a tier of this session') &&
    text.includes('Available tiers: deep, fast') &&
    text.includes('is not a registry entry')
  )
}

async function main() {
  mock = await createMockLlm({})
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers(TIERS)
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 'b5' })

  // 入口 1：subagent_start({ model: "nope" }) —— 档位 miss 透传 + catalog 裁决回执
  mock.expect({ toolCalls: [{ name: 'subagent_start', args: { task: 'b5 start nope', slug: 'b5-start', model: 'nope' } }] })
  const seq1 = mock.requests.length
  await pi.promptDialog('dispatch entry one')
  const t1 = lastMainTextSince(mock, seq1)
  probe.assert(
    'ENTRY1_START',
    isTierMissReceipt(t1),
    `ERROR_KIND=tier_miss_fallthrough entry=subagent_start`,
  )

  // 入口 2：subagent_set_model({ subagentId, model: "nope" }) —— 模型解析先于目标定位，同源回执
  mock.expect({ toolCalls: [{ name: 'subagent_set_model', args: { subagentId: 'sa-nonexistent', model: 'nope' } }] })
  const seq2 = mock.requests.length
  await pi.promptDialog('dispatch entry two')
  const t2 = lastMainTextSince(mock, seq2)
  probe.assert(
    'ENTRY2_SET_MODEL',
    isTierMissReceipt(t2),
    `ERROR_KIND=tier_miss_fallthrough entry=subagent_set_model`,
  )

  // 全程派发数 0（两入口零子进程 spawn）
  const dispatched = mock.requests.filter((r) => r.model === 'mock-fast' || r.model === 'mock-deep').length
  probe.assert('ZERO_DISPATCH', dispatched === 0, `DISPATCHES=0 observed=${dispatched}`)

  // 可用档位清单 + 恢复动作直达两入口回执（tierMissHintLine 语境行）
  const allText = JSON.stringify(mock.requests.map((r) => r.messages))
  probe.assert(
    'AVAILABLE_LIST',
    allText.includes('Available tiers: deep, fast'),
    `AVAILABLE=deep,fast present=${allText.includes('Available tiers: deep, fast')}`,
  )
  const entryCount = [t1, t2].filter(isTierMissReceipt).length
  probe.assert('ENTRY_POINTS_COVERED', entryCount === 2, `ENTRY_POINTS=2 covered=${entryCount}`)
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b5] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
