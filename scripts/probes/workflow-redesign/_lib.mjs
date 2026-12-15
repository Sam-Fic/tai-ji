/**
 * workflow-redesign 探针共用装配：真 pi（rpc 模式）+ mock LLM 驱动 + mkdtemp 全隔离。
 *
 * 数据目录全部落在 mkdtempSync 临时目录（PI_CODING_AGENT_DIR / --session-dir /
 * TAIJI_AGENT_DATA_DIR），不触真实 ~/.pi 与 ~/.taiji；零真实 LLM 调用（mock LLM
 * 是 HTTP 外部边界，引擎内部全真：worker 沙箱 / journal 落盘 / 子代理派发 /
 * delivery-port 投递）。事件等待一律条件轮询（禁盲 sleep）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const repo = resolve(here, '..', '..', '..')
const PI_BIN = join(repo, 'apps', 'electron', 'resources', 'pi', 'pi-darwin-arm64')
// workflow2 不是独立 extension 入口（域装配点 mountWorkflow2Domain 由包组合根 src/index.ts
// 消费）——探针挂包根正式入口，与 taiji 装载同源。
const WORKFLOW2_EXT = join(repo, 'extensions', 'universal', 'subagent-workflow', 'index.ts')
const BASE_TOOL_ENHANCE_EXT = join(repo, 'extensions', 'universal', 'base-tool-enhance', 'index.ts')
const PENDING_EXT = join(repo, 'extensions', 'universal', 'pending-notifications', 'src', 'index.ts')
// structured-output 是 subagent-workflow 的 optional peerDep（独立 pi 形态的 schema
// 强制唯一执行者）：成员孙进程 --extension 白名单从主 argv 受管集继承，不显式挂载
// 则带 schema 的 agent() 步骤被 spawn-runner schema-arming 断言② fail-fast。
const STRUCTURED_OUTPUT_EXT = join(repo, 'extensions', 'universal', 'structured-output', 'index.ts')
const { createMockLlm } = await import(join(repo, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'mock-llm.mjs'))

/** ok=true → 断言过；ok=false → FAIL。随记账（results）供 finish() 汇总退出码。 */
const results = []
export function obs(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'FAIL'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
/** 收尾判定：汇总并返回退出码（0 = 全部 obs 通过）。零断言（早退未过任何 obs）= 假绿，恒非零。 */
export function finish(label) {
  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
  if (results.length === 0) return 1
  return failed.length > 0 ? 1 : 0
}
export function fact(id, detail) {
  process.stdout.write(`FACT ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** taiji 宿主布局的 agentDir 权威锚（<dataDir>/agent；piHostedAgentDirIdentityEnv 同源）。 */
export function hostAgentDirOf(dirs) {
  return join(dirs.taijiDataDir, 'agent')
}

/** 探针隔离环境（mkdtemp 自建自清；PI_* env 全部落临时目录）。 */
export function createRigDirs(label) {
  const tmp = mkdtempSync(join(tmpdir(), `wf2-${label}-`))
  const agentDir = join(tmp, 'agent')
  const sessionsDir = join(tmp, 'sessions')
  const projectDir = join(tmp, 'project')
  const taijiDataDir = join(tmp, 'taiji-data')
  for (const d of [agentDir, sessionsDir, projectDir, taijiDataDir]) mkdirSync(d, { recursive: true })
  return { tmp, agentDir, sessionsDir, projectDir, taijiDataDir }
}

/**
 * 启动 mock LLM + 写 models.json/settings.json + 返回 spawnPi。
 * script = mock-llm 剧本（model-keyed：mock-1 = 主 agent 队列；mock-sub = 子代理成员队列）。
 */
export async function startRig(dirs, script) {
  const mock = await createMockLlm({ script, name: `wf2-${label(dirs)}` })
  // models/settings 落 taiji 宿主布局 <dataDir>/agent：引擎链 piHostedAgentDirIdentityEnv
  // 把 PI_CODING_AGENT_DIR 权威重锚到该目录（双源时权威值恒胜），写别处 grandchild 读空。
  const agentDir = hostAgentDirOf(dirs)
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'models.json'), `${JSON.stringify({
    providers: { mockllm: { name: 'Mock', api: 'openai-completions', baseUrl: mock.baseUrl, apiKey: 'k',
      models: [
        { id: 'mock-1', name: 'mock-1', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'mock-sub', name: 'mock-sub', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: 'mock-slow', name: 'mock-slow', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ] } },
  }, null, 2)}\n`)
  writeFileSync(join(agentDir, 'settings.json'), `${JSON.stringify({ defaultProvider: 'mockllm', defaultModel: 'mock-1', retry: { enabled: false } }, null, 2)}\n`)
  const cleanupMock = typeof mock.close === 'function' ? () => mock.close() : () => {}
  return { mock, cleanupMock }
}

function label(dirs) {
  return dirs.tmp.split('/').pop() ?? 'rig'
}

/**
 * 宿主身份 env 消毒（探针自身运行在 subagent 进程内时必需）：剥掉全部跨进程身份
 * 贯穿键（PI_SUBAGENT_* / TAIJI_SUBAGENT_* / PI_SESSION_FILE / TAIJI_AGENT_*），
 * 防被测 pi 把自己当成派发子进程、record/journal 落进宿主会话树。
 */
function sanitizedEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith('PI_SUBAGENT_') ||
      key.startsWith('TAIJI_SUBAGENT_') ||
      key === 'TAIJI_AGENT_SUBAGENT' ||
      key === 'PI_SESSION_FILE' ||
      key.startsWith('TAIJI_AGENT_PACKAGED') ||
      key === 'TAIJI_RUNTIME_TOKEN'
    ) continue
    env[key] = value
  }
  return env
}

/** RPC 模式启动真 pi（workflow2 + base-tool-enhance(delivery-port 绑定) + pending-notifications）。 */
export function spawnPi(dirs, piOverride) {
  const env = {
    ...sanitizedEnv(),
    PI_CODING_AGENT_DIR: hostAgentDirOf(dirs),
    PI_CODING_AGENT_SESSION_DIR: dirs.sessionsDir,
    TAIJI_AGENT_DATA_DIR: dirs.taijiDataDir,
    // 孙进程 pi 可执行文件 L0 锚定（生产 taiji 宿主同款语义）：不锚定则 grandchild
    // spawn 走 pi-invocation 分支 3 的 PATH 兜底，解析到宿主机器全局旧版 pi（如 nvm
    // 全局 1.1.0）→ 模型目录/扩展协议版本错配，成员全量启动即死。
    TAIJI_AGENT_PI_EXECUTABLE: piOverride ?? PI_BIN,
  }
  const child = spawn(PI_BIN, [
    '--mode', 'rpc',
    '--no-extensions',
    '--approve',
    '--no-skills',
    '--no-prompt-templates',
    '--extension', WORKFLOW2_EXT,
    '--extension', BASE_TOOL_ENHANCE_EXT,
    '--extension', PENDING_EXT,
    '--extension', STRUCTURED_OUTPUT_EXT,
    '--session-dir', dirs.sessionsDir,
    '--model', 'mockllm/mock-1',
  ], { cwd: dirs.projectDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  const stderrLog = []
  let buf = ''
  let nextId = 1
  const pending = new Map()
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { lines.push({ type: '<non-json>', line }); continue }
      lines.push(msg)
      if (msg.type === 'response' && pending.has(msg.id)) {
        const { resolve: r } = pending.get(msg.id)
        pending.delete(msg.id)
        r(msg)
      }
    }
  })
  child.stderr.on('data', (c) => stderrLog.push(c.toString('utf8')))
  child.stdin.on('error', () => {})
  child.on('error', () => {})
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })))
  return {
    child, lines, stderrLog, exited,
    mark: () => lines.length,
    call(type, payload = {}, timeoutMs = 30000) {
      const id = String(nextId++)
      return new Promise((resolveP, rejectP) => {
        const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`rpc timeout: ${type}`)) }, timeoutMs)
        pending.set(id, { resolve: (m) => { clearTimeout(timer); resolveP(m) } })
        child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`)
      })
    },
    async waitSettled(fromIndex, timeoutMs = 60000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (lines.slice(fromIndex).some((l) => l.type === 'agent_settled')) return true
        if (child.exitCode !== null) return false
        await sleep(25)
      }
      return false
    },
    /** 条件轮询（禁盲等）：fn 为真即返回其值；超时返回 undefined。 */
    async waitFor(fn, timeoutMs = 60000, intervalMs = 50) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const v = fn()
        if (v !== undefined && v !== false) return v
        if (child.exitCode !== null) return undefined
        await sleep(intervalMs)
      }
      return undefined
    },
    kill() { try { child.kill('SIGTERM') } catch { /* exited */ } },
  }
}

/** pi 空闲探测：无 agent_start（初始态）或最后一个 agent_settled 晚于最后一个 agent_start
 * = 无在途回合；发下个 prompt 前必等——run 活跃期发出的 prompt 被 pi 按 steer 语义消费
 * 且回合结束后丢弃（实测），探针回合必须对齐空闲边界。条件确定性（事件形态判定），非时间窗。 */
export async function waitIdle(pi, timeoutMs = 30000) {
  const ok = await pi.waitFor(() => {
    let lastStart = -1
    let lastSettled = -1
    for (let i = 0; i < pi.lines.length; i++) {
      const t = pi.lines[i].type
      if (t === 'agent_start') lastStart = i
      else if (t === 'agent_settled') lastSettled = i
    }
    return lastStart === -1 || lastSettled > lastStart ? true : undefined
  }, timeoutMs)
  if (!ok) throw new Error(`pi not idle within ${timeoutMs}ms (agent_start pending without agent_settled)`)
}

/** 等待 pi 就绪（get_state 成功）。 */
export async function waitReady(pi) {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await pi.call('get_state', {}, 2000)
      if (r.success === true) return true
    } catch { /* not ready */ }
    if (pi.child.exitCode !== null) break
    await sleep(50)
  }
  return false
}

/** 当前 root session id（session 文件名末段 uuid）。 */
export function rootSessionId(pi) {
  const state = pi.lines.filter((l) => l.type === 'response' && l.success && l.data?.sessionId).pop()
  return state?.data?.sessionId
}

/** session 存储树的 workflow runs 目录。 */
export function runsDirOf(dirs, rootSid) {
  return join(dirs.taijiDataDir, 'ext-sessions', rootSid, 'workflow', 'runs')
}

/** 读 run journal（严格逐行 JSON parse；文件不存在返回 undefined）。 */
export function readJournal(runsDir) {
  if (!existsSync(runsDir)) return undefined
  const files = readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl'))
  if (files.length === 0) return undefined
  const path = join(runsDir, files[0])
  return {
    path,
    runId: files[0].replace(/\.jsonl$/, ''),
    events: readFileSync(path, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l)),
  }
}

/** 条件等待 journal 出现指定 type 的事件（条件轮询）。 */
export async function waitForEvent(pi, runsDir, type, timeoutMs = 90000) {
  return pi.waitFor(() => {
    const journal = readJournal(runsDir)
    if (journal === undefined) return undefined
    const event = journal.events.find((e) => e.type === type)
    return event === undefined ? undefined : journal
  }, timeoutMs)
}

/** 主会话 session JSONL 全文（workflow-record / workflow-result 通知检索用）。 */
export function sessionJsonlText(dirs) {
  const files = [];
  (function walk(dir) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (entry.name.endsWith('.jsonl')) files.push(p)
    }
  })(dirs.sessionsDir)
  return files.map((f) => readFileSync(f, 'utf8')).join('\n---\n')
}

/** 收尾清理（finally 用；失败不掩盖原错误）。 */
export function cleanup(dirs, cleanupMock) {
  try { cleanupMock?.() } catch { /* mock already closed */ }
  try { rmSync(dirs.tmp, { recursive: true, force: true }) } catch { /* best effort */ }
}

export { WORKFLOW2_EXT, BASE_TOOL_ENHANCE_EXT, PENDING_EXT, STRUCTURED_OUTPUT_EXT }
