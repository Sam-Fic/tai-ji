// B21：managed session 未定义档位名（真机，E14 失败语义）。
// create_managed_session({ model: "nope" }) 与 set_session_model({ model: "nope" }) →
// 钩子在 validate 与 marker 通道之前 throw tier_not_found（含可用档位清单）：
// 不创建会话（marker 通道零请求）、目标会话模型不变（无 setModel 通道请求）。
// 预期 contains：RESULT fail=0 / ERROR_KIND=tier_not_found / AVAILABLE=deep,fast / SESSIONS_CREATED=0
import { join } from 'node:path'
import {
  Probe,
  createMockLlm,
  setupDirs,
  startPi,
  rmRf,
  repoRoot,
} from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

const MARKER = '\x00TAIJI_SESSION_MANAGER'
const channelRequests = []

async function cleanup() {
  await pi?.close()
  await mock?.close()
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

function markerResponder(request) {
  if (request.method !== 'select' || request.title !== MARKER) return undefined
  try {
    channelRequests.push(JSON.parse(request.options[0]))
  } catch {
    return { value: JSON.stringify({ error: 'probe: unparseable marker payload' }) }
  }
  return { value: JSON.stringify({ sessionId: 'should-never-happen', status: 'idle' }) }
}

/** 工具错误回执取证：最近主请求 messages 里的 toolResult 文本含指定子串。 */
function lastMainMessagesContain(mock, needle, sinceSeq) {
  const hit = [...mock.requests]
    .reverse()
    .find((r) => r.model === 'mock-main' && r.seq >= sinceSeq)
  return hit !== undefined && JSON.stringify(hit.messages).includes(needle)
}

async function main() {
  mock = await createMockLlm({
    main: [
      { toolCalls: [{ name: 'create_managed_session', args: { cwd: '/tmp', model: 'nope' } }] },
      { toolCalls: [{ name: 'set_session_model', args: { model: 'nope' } }] },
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
    label: 'b21',
    extensions: [join(repoRoot(), 'extensions/universal/session-manager')],
  })
  pi.onUiRequest(markerResponder)

  // 回合 1：create 未定义档位名
  const seq1 = mock.requests.length
  await pi.promptDialog('create a managed session on tier nope')
  const createErr = lastMainMessagesContain(mock, 'tier_not_found', seq1)
  probe.assert(
    'CREATE_ERROR_KIND',
    createErr,
    `ERROR_KIND=tier_not_found create=${createErr}`,
  )

  // 回合 2：set_model 未定义档位名
  const seq2 = mock.requests.length
  await pi.promptDialog('switch the session model to tier nope')
  const setErr = lastMainMessagesContain(mock, 'tier_not_found', seq2)
  probe.assert(
    'SET_ERROR_KIND',
    setErr,
    `ERROR_KIND=tier_not_found set=${setErr}`,
  )

  // 可用档位清单随错误文本直达（两个入口的错误原文都含同一清单）
  const allText = JSON.stringify(mock.requests.map((r) => r.messages))
  const available = allText.includes('Available tiers: deep, fast')
  probe.assert('AVAILABLE_LIST', available, `AVAILABLE=deep,fast present=${available}`)

  // 零通道往返 = 不创建会话、目标会话模型不变（runtime 从未收到任何 marker 请求）
  probe.assert(
    'ZERO_CHANNEL_ROUNDTRIP',
    channelRequests.length === 0,
    `SESSIONS_CREATED=0 channelRequests=${channelRequests.length}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b21] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
