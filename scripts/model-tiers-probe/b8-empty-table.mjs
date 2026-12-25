// B8：空表语义（真机）。
// 两份档位文件都不存在起步：系统提示不含 <available_model_tiers> 段；派发传
// "fast"（档位名形态）→ 工具错误回执 kind = no_tiers 且含恢复动作、零派发；派发
// 传 "mockllm/mock-deep"（具体模型串）→ 子进程正常启动（空表不等于停用派发）。
// 预期 contains：RESULT fail=0 / SEGMENT_ABSENT=1 / ERROR_KIND=no_tiers / CONCRETE_DISPATCH_OK=1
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
      // 步骤 1：档位名派发（空表 → 应得 no_tiers 错误回执，零派发）
      { toolCalls: [{ name: 'subagent_start', args: { task: 'tier dispatch on empty table', slug: 'b8-tier', model: 'fast' } }] },
      // 步骤 2：具体模型串派发（现有 catalog 校验照常通过 → 子进程启动）
      { toolCalls: [{ name: 'subagent_start', args: { task: 'concrete passthrough on empty table', slug: 'b8-concrete', model: 'mockllm/mock-deep' } }] },
    ],
  })
  // 不写任何档位文件（全局表与会话覆盖表都不存在）
  dirs = setupDirs({ mockPort: mock.port })
  pi = await startPi({ agentDir: dirs.agentDir, dataDir: dirs.dataDir, label: 'b8' })

  await pi.promptDialog('b8 empty table')

  // 等具体模型串的子进程请求到达（bg 派发，主回合先收尾也继续等）
  await waitFor(() => mock.requests.some((r) => r.model === 'mock-deep'), 60000, 'concrete-model child request captured')

  // 首条主进程请求：注入段缺席（空表不注入）
  const firstMain = mock.requests.find((r) => r.model === 'mock-main')
  const segmentAbsent = firstMain !== undefined && !firstMain.system.includes('<available_model_tiers>')
  probe.assert(
    'SEGMENT_ABSENT',
    segmentAbsent,
    `SEGMENT_ABSENT=1 observed=${firstMain ? (firstMain.system.includes('<available_model_tiers>') ? 'segment-present' : 'absent') : 'no-request'}`,
  )

  // 工具错误回执：后续主请求的消息里出现 no_tiers + 恢复动作
  const receiptReq = mock.requests.find(
    (r) => r.model === 'mock-main' && JSON.stringify(r.messages).includes('no_tiers'),
  )
  const recoveryHint =
    receiptReq !== undefined && JSON.stringify(receiptReq.messages).includes('Add tiers')
  probe.assert(
    'ERROR_KIND',
    receiptReq !== undefined,
    `ERROR_KIND=no_tiers inToolResult=${receiptReq !== undefined}`,
  )
  probe.assert(
    'RECOVERY_HINT',
    recoveryHint,
    `RECOVERY_HINT=add-tiers present=${recoveryHint}`,
  )

  // 零派发：档位名派发失败后无任何 mock-fast 子进程请求
  const leaked = mock.requests.some((r) => r.model === 'mock-fast')
  probe.assert('NO_DISPATCH', !leaked, `DISPATCHES_ON_TIER_NAME=0 observed=${leaked ? 'mock-fast-request' : 'none'}`)

  // 具体模型串照常派发（空表不停用派发）
  const deepChild = mock.requests.find((r) => r.model === 'mock-deep')
  probe.assert(
    'CONCRETE_DISPATCH_OK',
    deepChild !== undefined,
    `CONCRETE_DISPATCH_OK=1 childModel=${deepChild ? deepChild.model : 'absent'}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b8] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
