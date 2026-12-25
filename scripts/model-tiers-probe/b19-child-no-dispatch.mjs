// B19：子进程零派发件（真机）。
// 以 PI_SUBAGENT_SELF_RECORD_ID 非空 spawn 真实 pi + 同一 subagent-workflow 扩展 +
// 全局档位表在场：被派发子进程走 index.ts 主装配块之前的早返回分支
//（session-lifecycle.ts isDispatchedChildProcess，fact-check J5）——注入器与派发
// 工具一概不装配。断言 mock LLM 捕获的请求：系统提示无 <available_model_tiers> 段、
// 无 <available_provider_models> 段；工具表无派发工具。
// 预期 contains：RESULT fail=0 / CHILD_SEGMENT_ABSENT=1 / CHILD_DISPATCH_TOOLS_ABSENT=1
//
// 为什么不复用 harness.startPi：startPi 剥除 PI_SUBAGENT_*（防探针自身跑在 taiji
// 派发进程里被继承污染）——本探针要的恰是该键在场的子进程形态，故在 spawn env 显式
// 注入；env 剥除/锚定逻辑与 startPi 同源复制（TAIJI_*/PI_SUBAGENT_*/PI_CODING_AGENT/
// ELECTRON_RUN_AS_NODE 剥除后显式注入探针 tmp 值）。
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Probe, createMockLlm, setupDirs, rmRf, waitFor, repoRoot } from './harness.mjs'

const probe = new Probe()
let dirs, mock, pi

const GLOBAL_V1 = [
  { id: 'fast', model: 'mockllm/mock-fast', thinkingLevel: 'medium' },
  { id: 'deep', model: 'mockllm/mock-deep', thinkingLevel: 'high' },
]

/** 派发工具名全集（主 agent 侧工具；子进程一个都不该有）。 */
const DISPATCH_TOOL_NAMES = ['subagent_start', 'subagent_set_model', 'workflow_run', 'create_managed_session']

/** 与 harness.startPi 同源的 spawn（差异：PI_SUBAGENT_SELF_RECORD_ID 显式注入）。 */
function startChildModePi({ agentDir, dataDir, label, selfRecordId }) {
  const sessionDir = mkdtempSync(join(tmpdir(), `mt-probe-${label}-sessions-`))
  const inheritedEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (
      k.startsWith('TAIJI_')
      || k.startsWith('PI_SUBAGENT_')
      || k === 'PI_CODING_AGENT'
      || k === 'ELECTRON_RUN_AS_NODE'
    ) {
      continue
    }
    inheritedEnv[k] = v
  }
  const child = spawn(
    join(repoRoot(), 'node_modules/.bin/pi'),
    [
      '-ne',
      '--mode',
      'rpc',
      '--session-dir',
      sessionDir,
      '--model',
      'mockllm/mock-main',
      '--approve',
      '--extension',
      join(repoRoot(), 'extensions/universal/subagent-workflow'),
    ],
    {
      cwd: repoRoot(),
      env: {
        ...inheritedEnv,
        PI_CODING_AGENT_DIR: agentDir,
        TAIJI_AGENT_DATA_DIR: dataDir,
        TAIJI_AGENT_PI_EXECUTABLE: join(repoRoot(), 'node_modules/.bin/pi'),
        TAIJI_AGENT_ENGINE_ROOTS: join(repoRoot(), 'packages'),
        // B19 的被测形态：被派发子进程身份键非空 → 扩展走早返回分支（零派发件）
        PI_SUBAGENT_SELF_RECORD_ID: selfRecordId,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let stderrBuf = ''
  child.stderr.on('data', (d) => {
    stderrBuf += String(d)
  })
  const pending = new Map()
  let seq = 0
  let settles = 0
  let outBuf = ''
  child.stdout.on('data', (d) => {
    outBuf += String(d)
    let idx
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx)
      outBuf = outBuf.slice(idx + 1)
      const t = line.trim()
      if (!t) continue
      let msg
      try {
        msg = JSON.parse(t)
      } catch {
        continue
      }
      if (msg.type === 'response' && msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg)
        pending.delete(msg.id)
      }
      if (msg.type === 'agent_settled') settles += 1
    }
  })
  const rpc = (type, params = {}, timeoutMs = 30000) =>
    new Promise((resolveP, rejectP) => {
      const id = `c${++seq}`
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectP(new Error(`timeout: ${type}`))
      }, timeoutMs)
      pending.set(id, (msg) => {
        clearTimeout(timer)
        resolveP(msg)
      })
      child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n')
    })

  async function promptDialog(message, timeoutMs = 60000) {
    const before = settles
    let res = await rpc('prompt', { message }, timeoutMs)
    let attempts = 0
    while (res.success === false && /already processing/i.test(String(res.error ?? '')) && attempts < 5) {
      attempts += 1
      await waitFor(
        async () => {
          const st = await rpc('get_state')
          return st?.data?.isStreaming === false
        },
        timeoutMs,
        `agent idle before prompt retry ${attempts}: ${message}`,
      )
      res = await rpc('prompt', { message }, timeoutMs)
    }
    if (res.success === false) throw new Error(`prompt failed: ${res.error}`)
    await waitFor(() => settles > before, timeoutMs, `agent_settled after: ${message}`)
    await waitFor(
      async () => {
        const st = await rpc('get_state')
        return st?.data?.isStreaming === false
      },
      timeoutMs,
      `agent idle (isStreaming=false) after: ${message}`,
    )
  }

  async function close() {
    try {
      child.kill('SIGKILL')
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }

  return { child, sessionDir, rpc, promptDialog, stderr: () => stderrBuf, close }
}

async function cleanup() {
  await pi?.close()
  await mock?.close()
  // sessionDir 一并入回收范围（C-P13：mt-probe-<label>-sessions-* 含 pi 会话 JSONL
  // 全文，与声明「临时目录递归删除」对齐）。
  if (pi) rmRf(pi.sessionDir)
  if (dirs) rmRf(dirs.agentDir, dirs.dataDir)
}

async function main() {
  mock = await createMockLlm({})
  dirs = setupDirs({ mockPort: mock.port })
  dirs.writeGlobalTiers(GLOBAL_V1) // 全局表在场（acceptance 场景列前置）
  pi = startChildModePi({
    agentDir: dirs.agentDir,
    dataDir: dirs.dataDir,
    label: 'b19',
    selfRecordId: 'b19-probe-self-record',
  })

  await pi.promptDialog('b19 child mode probe')

  await waitFor(() => mock.requests.some((r) => r.model === 'mock-main'), 60000, 'child-process LLM request captured')
  const req = mock.requests.find((r) => r.model === 'mock-main')
  if (!req) throw new Error('unreachable: waitFor confirmed a mock-main request')

  // 系统提示无两个 available 段（档位段 + 模型清单段都不注入）
  const tiersAbsent = !req.system.includes('<available_model_tiers>')
  const modelsAbsent = !req.system.includes('<available_provider_models>')
  probe.assert(
    'CHILD_SEGMENT_ABSENT',
    tiersAbsent && modelsAbsent,
    `CHILD_SEGMENT_ABSENT=1 tiers=${tiersAbsent ? 'absent' : 'PRESENT'} providerModels=${modelsAbsent ? 'absent' : 'PRESENT'}`,
  )

  // 工具表无派发工具
  const toolNames = req.tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean)
  const presentTools = DISPATCH_TOOL_NAMES.filter((n) => toolNames.includes(n))
  probe.assert(
    'CHILD_DISPATCH_TOOLS_ABSENT',
    presentTools.length === 0,
    `CHILD_DISPATCH_TOOLS_ABSENT=1 presentTools=${JSON.stringify(presentTools)} checked=${JSON.stringify(DISPATCH_TOOL_NAMES)}`,
  )

  // 旁证：身份键确实生效（子进程请求发生了，说明进程活着且扩展加载了）
  probe.assert(
    'CHILD_PROCESS_LIVE',
    req.system.length > 0,
    `CHILD_PROCESS_LIVE=1 systemChars=${req.system.length} toolCount=${toolNames.length}`,
  )
}

main()
  .then(async () => {
    const code = probe.finish()
    await cleanup()
    process.exit(code)
  })
  .catch(async (err) => {
    console.error(`[b19] assembly failure (exit 2): ${err?.stack ?? err}`)
    console.error(`[b19] pi stderr tail: ${pi ? pi.stderr().slice(-2000) : '(not spawned)'}`)
    console.log(`RESULT fail=${probe.fail + 1} pass=${probe.pass}`)
    await cleanup()
    process.exit(2)
  })
