// B3：managed session 入口（真机，E14）。
// mock LLM 发 create_managed_session({ model: "fast" }) → 钩子在 validate 前展开：
// marker 通道 payload（探针充任 runtime 应答方）params.model = mockllm/mock-fast +
// params.thinkingLevel = medium；set_session_model({ model: "deep" }) → payload
// provider/modelId/thinkingLevel = mockllm / mock-deep / high（按调用方会话表）。
// 预期 contains：RESULT fail=0 / CREATE_MODEL=mockllm/mock-fast:medium / SET_MODEL=mockllm/mock-deep:high
import { join } from 'node:path'
import {
  Probe,
  createMockLlm,
  setupDirs,
  startPi,
  rmRf,
  waitFor,
  repoRoot,
} from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

// SESSION_MANAGER_MARKER 字面量（extension-protocol marker.ts 单源；探针不 import TS）
const MARKER = '\x00TAIJI_SESSION_MANAGER'

/** marker 通道收到的 create / setModel 请求（展开后串的取证点）。 */
const channelRequests = []

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

function markerResponder(request) {
  if (request.method !== 'select' || request.title !== MARKER) return undefined
  let payload
  try {
    payload = JSON.parse(request.options[0])
  } catch {
    return { value: JSON.stringify({ error: 'probe: unparseable marker payload' }) }
  }
  channelRequests.push(payload)
  if (payload.action === 'create') {
    const p = payload.params ?? {}
    return {
      value: JSON.stringify({
        sessionId: 'ms-probe-1',
        status: 'idle',
        modelId: typeof p.model === 'string' ? p.model.split('/')[1] : undefined,
        thinkingLevel: p.thinkingLevel,
        willNotify: false,
      }),
    }
  }
  if (payload.action === 'setModel') {
    const p = payload.params ?? {}
    return {
      value: JSON.stringify({
        sessionId: p.sessionId ?? 'self',
        model: typeof p.modelId === 'string' ? p.modelId : undefined,
        thinkingLevel: p.thinkingLevel,
      }),
    }
  }
  return { value: JSON.stringify({ error: `probe: unexpected action ${payload.action}` }) }
}

async function main() {
  mock = await createMockLlm({
    main: [
      { toolCalls: [{ name: 'create_managed_session', args: { cwd: '/tmp', model: 'fast' } }] },
      { toolCalls: [{ name: 'set_session_model', args: { model: 'deep' } }] },
    ],
  })
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers([
    { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
    { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
  ])
  pi = await startPi({
    agentDir: dirs.agentDir,
    dataDir: dirs.dataDir,
    label: 'b3',
    extensions: [join(repoRoot(), 'extensions/universal/session-manager')],
  })
  pi.onUiRequest(markerResponder)

  await pi.promptDialog('create a managed session on tier fast, then switch it to tier deep')
  await waitFor(() => channelRequests.length >= 2, 30000, 'both marker channel requests captured')

  const createReq = channelRequests.find((r) => r.action === 'create')
  const setReq = channelRequests.find((r) => r.action === 'setModel')
  const createModel =
    createReq?.params?.model !== undefined
      ? `${createReq.params.model}:${createReq.params.thinkingLevel ?? 'none'}`
      : 'absent'
  probe.assert(
    'CREATE_MODEL',
    createReq?.params?.model === 'mockllm/mock-fast' && createReq.params.thinkingLevel === 'medium',
    `CREATE_MODEL=${createModel}`,
  )
  const setModel =
    setReq?.params?.modelId !== undefined
      ? `${setReq.params.provider}/${setReq.params.modelId}:${setReq.params.thinkingLevel ?? 'none'}`
      : 'absent'
  probe.assert(
    'SET_MODEL',
    setReq?.params?.provider === 'mockllm' && setReq.params.modelId === 'mock-deep' && setReq.params.thinkingLevel === 'high',
    `SET_MODEL=${setModel}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b3] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
