// B9：损坏档位文件不回落（真机）。
// 阶段 A：会话覆盖文件非法 JSON、全局表合法 → 读取状态 invalid、注入段不出现、
// 派发回执 kind = tier_table_invalid 带会话文件路径与原因、不回落全局表（零派发）。
// 阶段 B：删会话文件、全局文件 schema 外（tiers 非数组）→ 同形态（global 路径 + 原因）。
// 预期 contains：RESULT fail=0 / READ_STATUS=invalid / SEGMENT_ABSENT=1 /
// ERROR_KIND=tier_table_invalid / FALLBACK_TO_GLOBAL=0
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Probe, createMockLlm, setupDirs, startPi, rmRf, waitFor } from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

const GLOBAL_V1 = [
  { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
  { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
]

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

/** 派发 fast 的工具调用步骤（acceptance 场景列固定参数）。 */
const dispatchFast = (slug) => ({
  toolCalls: [{ name: 'subagent_start', args: { task: `corrupt-table dispatch (${slug})`, slug, model: 'fast' } }],
})

async function main() {
  mock = await createMockLlm({})
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers(GLOBAL_V1)
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 'b9' })

  // ① 预热消息（仅为让 pi 会话文件落盘拿权威 sessionId；此 run 注入段正常出现，不取证）
  await pi.promptDialog('b9 warmup')
  const sid = await pi.findSessionId()
  const sessionTiersPath = join(dirs.dataDir, 'ext-sessions', sid, 'model-tiers.json')

  // ② 阶段 A：会话覆盖文件非法 JSON（全局表合法在场）
  mkdirSync(join(dirs.dataDir, 'ext-sessions', sid), { recursive: true })
  writeFileSync(sessionTiersPath, '{"version": 1, "tiers": [BROKEN', 'utf-8')

  mock.expect(dispatchFast('b9-a'))
  const seqA = mock.requests.length
  await pi.promptDialog('b9 corrupt session')
  await waitFor(
    () =>
      mock.requests.some(
        (r) => r.model === 'mock-main' && r.seq >= seqA && JSON.stringify(r.messages).includes('tier_table_invalid'),
      ),
    60000,
    'tier_table_invalid receipt after corrupt-session dispatch',
  )

  // 注入段缺席（invalid 不注入；全局表在场也不回落渲染）
  const firstRunA = mock.requests.find((r) => r.model === 'mock-main' && r.seq >= seqA)
  const segAbsentA = firstRunA !== undefined && !firstRunA.system.includes('<available_model_tiers>')
  probe.assert(
    'SEGMENT_ABSENT',
    segAbsentA,
    `SEGMENT_ABSENT=1 source=session-corrupt observed=${firstRunA ? (firstRunA.system.includes('<available_model_tiers>') ? 'segment-present' : 'absent') : 'no-request'}`,
  )

  // 回执带路径与原因（invalid JSON）
  const receiptA = mock.requests.find(
    (r) => r.model === 'mock-main' && r.seq >= seqA && JSON.stringify(r.messages).includes('tier_table_invalid'),
  )
  const receiptTextA = receiptA ? JSON.stringify(receiptA.messages) : ''
  const hasPathA = receiptTextA.includes(sessionTiersPath)
  const hasReasonA = receiptTextA.includes('invalid JSON')
  probe.assert(
    'READ_STATUS',
    receiptA !== undefined && hasPathA && hasReasonA,
    `READ_STATUS=invalid pathInError=${hasPathA} reasonInError=${hasReasonA}`,
  )
  probe.assert(
    'ERROR_KIND',
    receiptA !== undefined,
    `ERROR_KIND=tier_table_invalid inToolResult=${receiptA !== undefined}`,
  )

  // 不回落全局表：注入段缺席 + 零派发（无 mock-fast 子进程请求）+ 回执不是 no_tiers
  const leakedA = mock.requests.some((r) => r.model === 'mock-fast')
  const fellBackToNoTiers = receiptTextA.includes('no_tiers')
  probe.assert(
    'FALLBACK_TO_GLOBAL',
    !leakedA && !fellBackToNoTiers,
    `FALLBACK_TO_GLOBAL=0 childDispatches=${leakedA ? 1 : 0} wrongKind=${fellBackToNoTiers}`,
  )

  // ③ 阶段 B：删会话文件 + 全局文件 schema 外（tiers 非数组）
  rmSync(sessionTiersPath)
  writeFileSync(dirs.globalTiersPath, '{"version": 1, "tiers": "not-an-array"}', 'utf-8')

  mock.expect(dispatchFast('b9-b'))
  const seqB = mock.requests.length
  await pi.promptDialog('b9 corrupt global')
  // 取证谓词须同时含 tier_table_invalid + 全局路径：pi 每条请求携带全量历史消息，
  // 阶段 A 的旧回执（会话路径）会出现在后续每条请求里，仅匹配错误码会命中旧证据。
  await waitFor(
    () =>
      mock.requests.some(
        (r) =>
          r.model === 'mock-main'
          && r.seq >= seqB
          && JSON.stringify(r.messages).includes('tier_table_invalid')
          && JSON.stringify(r.messages).includes(dirs.globalTiersPath),
      ),
    60000,
    'tier_table_invalid receipt with global path after corrupt-global dispatch',
  )

  // reason 断言用无引号片段：JSON.stringify 会把消息内层双引号转义成 \"，
  // 含引号原串永远匹配不上。另取"最后一条"匹配请求（最新消息窗口）而非首条。
  const matchingB = mock.requests.filter(
    (r) =>
      r.model === 'mock-main'
      && r.seq >= seqB
      && JSON.stringify(r.messages).includes('tier_table_invalid')
      && JSON.stringify(r.messages).includes(dirs.globalTiersPath),
  )
  const receiptB = matchingB[matchingB.length - 1]
  const receiptTextB = receiptB ? JSON.stringify(receiptB.messages) : ''
  const hasPathB = receiptTextB.includes(dirs.globalTiersPath)
  const hasReasonB = receiptTextB.includes('is not an array')
  const firstRunB = mock.requests.find((r) => r.model === 'mock-main' && r.seq >= seqB)
  const segAbsentB = firstRunB !== undefined && !firstRunB.system.includes('<available_model_tiers>')
  probe.assert(
    'GLOBAL_SCHEMA_INVALID',
    receiptB !== undefined && hasPathB && hasReasonB && segAbsentB,
    `GLOBAL_INVALID_RECEIPT=1 pathInError=${hasPathB} reasonInError=${hasReasonB} segmentAbsent=${segAbsentB}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b9] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
