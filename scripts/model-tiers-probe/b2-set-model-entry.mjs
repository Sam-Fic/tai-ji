// B2：set_model 入口（真机，E12 无独立代码的实证）。
// 在途 subagent 上 mock LLM 发 subagent_set_model({ model: "deep" }) → handler 首步
// 走壳 resolveModel（E11 壳展开覆盖 set_model 首次解析，D2 裁决 2：无独立展开代码），
// 覆盖记账 ref = mockllm/mock-deep、thinkingLevel = high（档位自带值），回执 details
// 为展开值。
// 预期 contains：RESULT fail=0 / OVERRIDE_REF=mockllm/mock-deep / OVERRIDE_THINKING=high /
// RECEIPT_MODEL=mockllm/mock-deep
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Probe, createMockLlm, setupDirs, startPi, rmRf, waitFor } from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

/** 最近主请求 messages 里含 needle 的 toolResult 文本段（set_model 回执取证）。 */
function receiptTextSince(mock, sinceSeq) {
  const hit = [...mock.requests].reverse().find((r) => r.model === 'mock-main' && r.seq >= sinceSeq)
  if (hit === undefined) return ''
  const lines = []
  for (const m of hit.messages) {
    const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
    if (content.includes('set_model') || content.includes('mock-deep') || content.includes('subagentId')) lines.push(content)
  }
  return lines.join('\n')
}

async function round1(sid) {
  // 回合 1：派发在途成员（fast → mock-fast:medium，挂起应答保持运行）
  mock.expect({ toolCalls: [{ name: 'subagent_start', args: { task: 'b2 in-flight member', slug: 'b2-member', model: 'fast' } }] })
  await pi.promptDialog('start a subagent on tier fast')
  await waitFor(() => mock.heldCount() >= 1, 60000, 'member request held (in-flight)')

  const recordsDir = join(dirs.dataDir, 'ext-sessions', sid, 'subagents', 'records')
  await waitFor(
    () => existsAnd(readdirSafe(recordsDir), (files) => files.some((f) => f.endsWith('.json'))),
    30000,
    'record manifest on disk',
  )
  const manifestFile = readdirSync(recordsDir).find((f) => f.endsWith('.json'))
  const manifest = JSON.parse(readFileSync(join(recordsDir, manifestFile), 'utf8'))
  probe.assert(
    'BASELINE_FAST',
    manifest.model?.id === 'mock-fast' || JSON.stringify(manifest).includes('mock-fast'),
    `baseline manifest=${manifestFile} modelOk=${JSON.stringify(manifest.model ?? null).includes('mock-fast')}`,
  )
  return { recordsDir, manifestFile, subagentId: manifest.id }
}

function readManifest(recordsDir, manifestFile) {
  return JSON.parse(readFileSync(join(recordsDir, manifestFile), 'utf8'))
}

async function round2({ recordsDir, manifestFile, subagentId }) {
  // 回合 2：subagent_set_model({ model: "deep" }) —— 壳展开（E12：无独立代码落点）
  mock.expect({
    toolCalls: [{ name: 'subagent_set_model', args: { subagentId, model: 'deep' } }],
  })
  const seq2 = mock.requests.length
  await pi.promptDialog('switch that subagent to tier deep')

  // 覆盖记账：manifest modelOverride = canonical ref + 档位自带 thinkingLevel（A10）
  await waitFor(
    () => readManifest(recordsDir, manifestFile).modelOverride !== undefined,
    30000,
    'modelOverride written to manifest',
  )
  const after = readManifest(recordsDir, manifestFile)
  const ref = after.modelOverride?.ref
  const refOk = ref?.provider === 'mockllm' && ref?.modelId === 'mock-deep'
  probe.assert(
    'OVERRIDE_REF',
    refOk,
    `OVERRIDE_REF=mockllm/mock-deep observed=${ref?.provider ?? '?'}/${ref?.modelId ?? '?'}`,
  )
  probe.assert(
    'OVERRIDE_THINKING',
    after.modelOverride?.thinkingLevel === 'high',
    `OVERRIDE_THINKING=high observed=${after.modelOverride?.thinkingLevel ?? 'none'}`,
  )

  // 回执 details 为展开值（RECEIPT_MODEL 从工具结果文本取证）
  const receipt = receiptTextSince(mock, seq2)
  probe.assert(
    'RECEIPT',
    receipt.includes('mockllm/mock-deep') || receipt.includes('mock-deep'),
    `RECEIPT_MODEL=mockllm/mock-deep present=${receipt.includes('mock-deep')}`,
  )
}

async function main() {
  mock = await createMockLlm({ holdChildModels: ['mock-fast'] })
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers([
    { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
    { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
  ])
  // detached：收尾杀组（挂起在 mock 上的子进程 pi 不残留）
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 'b2', detached: true })
  const sid = await pi.findSessionId()
  const first = await round1(sid)
  await round2(first)
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function existsAnd(value, predicate) {
  return predicate(value)
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b2] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
