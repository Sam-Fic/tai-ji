// B6：档位目标失效（真机）。
// 档位 fast → 不在目录的模型（mockllm/mock-ghost）→ 展开值走既有 registry 全等裁决
// → not_found 分类错误，前置一行 tier "fast" → "mockllm/mock-ghost"（含档位名与配置
// 值）；档位 deep → 被 scopedModels 白名单排除 → scoped 排除分类错误（同样前置溯源
// 行）。派发数 0。
// 预期 contains：RESULT fail=0 / CLASS=not_found / CLASS=scoped_excluded /
// TIER_IN_ERROR=fast / DISPATCHES=0
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Probe, createMockLlm, setupDirs, startPi, rmRf } from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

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

async function main() {
  mock = await createMockLlm({})
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers([
    // fast 目标 = 目录外模型（registry 全等裁决 miss → not_found 分类）
    { id: 'fast', model: 'mockllm/mock-ghost' },
    { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
  ])
  // scoped 白名单排除 mock-deep（deep 的展开目标）——scopedModels 顶层字段，
  // readScopedModels 唯一消费字段。
  writeFileSync(
    join(dirs.agentDir, 'config', 'providers.json'),
    JSON.stringify({ scopedModels: ['mockllm/mock-main', 'mockllm/mock-fast', 'mockllm/mock-ghost'] }, null, 2),
  )
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 'b6' })

  // 回合 1：subagent_start({ model: "fast" }) → 展开 mockllm/mock-ghost → not_found
  mock.expect({ toolCalls: [{ name: 'subagent_start', args: { task: 'b6 ghost target', slug: 'b6-ghost', model: 'fast' } }] })
  const seq1 = mock.requests.length
  await pi.promptDialog('dispatch entry one')
  const t1 = lastMainTextSince(mock, seq1)
  const notFound =
    t1.includes('tier "fast" → "mockllm/mock-ghost"') &&
    t1.includes('is not a registry entry')
  probe.assert(
    'CLASSIFIED_NOT_FOUND',
    notFound,
    `CLASS=not_found TIER_IN_ERROR=fast configuredValue=${t1.includes('mockllm/mock-ghost')}`,
  )

  // 回合 2：subagent_start({ model: "deep" }) → 展开 mockllm/mock-deep → scoped 排除
  mock.expect({ toolCalls: [{ name: 'subagent_start', args: { task: 'b6 scoped target', slug: 'b6-scoped', model: 'deep' } }] })
  const seq2 = mock.requests.length
  await pi.promptDialog('dispatch entry two')
  const t2 = lastMainTextSince(mock, seq2)
  const scoped =
    t2.includes('tier "deep" → "mockllm/mock-deep"') &&
    t2.includes('outside the scoped-models allowlist')
  probe.assert(
    'CLASSIFIED_SCOPED',
    scoped,
    `CLASS=scoped_excluded TIER_IN_ERROR=deep configuredValue=${t2.includes('mockllm/mock-deep')}`,
  )

  // 派发数 0（两回合零子进程 spawn）
  const dispatched = mock.requests.filter((r) => r.model === 'mock-fast' || r.model === 'mock-deep' || r.model === 'mock-ghost').length
  probe.assert('ZERO_DISPATCH', dispatched === 0, `DISPATCHES=0 observed=${dispatched}`)
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b6] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
