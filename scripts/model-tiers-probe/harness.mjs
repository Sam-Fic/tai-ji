// trunk 探针共享 harness（临时形态，不入库——入库版归探针枝 E25）。
//
// 真实 pi 进程 + 自带 mock LLM（OpenAI chat-completions SSE 最简形态，样板
// scripts/verify-provider-live-sync.mjs）。自建自删：os.tmpdir() 下 mkdtemp 出
// agentDir / sessionDir / taiji dataDir，不触碰 ~/.pi 与 ~/.taiji；pi 进程与 mock
// 服务按 PID 精确终止，临时目录递归删除——sessionDir 由 startPi 收割（close 内 +
// 装配失败 + 进程退出钩子兜底，C-P13：崩溃路径也按 PID 收割 + 递归删）；agentDir /
// dataDir 由探针自建自管，进程退出钩子仅对未收割条目兜底同删。
//
// 断言输出契约（acceptance.md）：每条断言一行 `PASS <id> <detail>` / `FAIL <id> <detail>`，
// 末行 `RESULT fail=M pass=N`（fail 前置——acceptance 预期列 contains:RESULT fail=0
// 按连续子串匹配）；全部通过退出码 0，否则 1。
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 仓库根：优先 cwd（acceptance 命令约定 cwd = 仓库根），否则从环境变量取。 */
export function repoRoot() {
  if (existsSync(join(process.cwd(), 'node_modules/.bin/pi'))) return process.cwd()
  if (process.env.TAIJI_PROBE_ROOT) return process.env.TAIJI_PROBE_ROOT
  throw new Error('probe must run with cwd = repo root (node_modules/.bin/pi not found)')
}

/** 探针退出码 2 = 装配失败（探针体启动前的基建错误，独立于 finish() 的 0/1 断言分码）。 */
export const ASSEMBLY_FAILURE_EXIT = 2
/** JSON.stringify 落盘缩进（夹具文件可读形态）。 */
export const JSON_PRINT_INDENT = 2

// 探针自身可能跑在 taiji 派发的进程里（bash env 继承 TAIJI_AGENT_DATA_DIR=真实
// 数据目录 / PI_SUBAGENT_SELF_RECORD_ID=本会话 record）：进程级直接删除这两个键，
// 断掉一切继承泄漏链（spawn 显式给的值不受影响）。探针本体不读这两个 env。
delete process.env.PI_SUBAGENT_SELF_RECORD_ID
delete process.env.PI_SUBAGENT_ROOT_SESSION_ID

const PI_BIN = () => join(repoRoot(), 'node_modules/.bin/pi')
const WF_EXT = () => join(repoRoot(), 'extensions/universal/subagent-workflow')

/** 断言收集器：PASS/FAIL 行 + RESULT 尾行 + 退出码。 */
export class Probe {
  constructor() {
    this.pass = 0
    this.fail = 0
  }

  assert(id, cond, detail = '') {
    const line = `${cond ? 'PASS' : 'FAIL'} ${id} ${detail}`.trimEnd()
    console.log(line)
    if (cond) this.pass += 1
    else this.fail += 1
  }

  finish() {
    console.log(`RESULT fail=${this.fail} pass=${this.pass}`)
    return this.fail === 0 ? 0 : 1
  }
}

/** 轮询等待（测试基建断言超时，ADR-0190 白名单 ⑤；不满足超时抛错）。谓词可异步。 */
export async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now()
  let lastErr
  while (Date.now() - started < timeoutMs) {
    try {
      if (await predicate()) return true
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  if (lastErr) console.error('[probe] waitFor predicate error:', lastErr?.message ?? lastErr)
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`)
}

// ── mock LLM ────────────────────────────────────────────────────────────────

/** 请求体 → 取证记录（纯函数，无副作用；seq 由调用点按 push 时点补）。 */
function buildRecord(parsed) {
  const messages = Array.isArray(parsed.messages) ? parsed.messages : []
  const sysMsg = messages.find((m) => m.role === 'system' || m.role === 'developer')
  return {
    model: String(parsed.model ?? ''),
    system: typeof sysMsg?.content === 'string' ? sysMsg.content : JSON.stringify(sysMsg?.content ?? ''),
    messages,
    tools: Array.isArray(parsed.tools) ? parsed.tools : [],
    reasoningEffort: typeof parsed.reasoning_effort === 'string' ? parsed.reasoning_effort : undefined,
  }
}

/**
 * 自带 mock LLM。plan 按请求体 model 分流：
 * - plan.main[n]：主进程请求（body.model === mainModel）按序消费；每步可带
 *   `sideEffect(request)`（如改档位表）与 `toolCalls` / `text` 应答形态。
 * - 其余 model（子进程）：text 应答（childText 可覆写，缺省 'ok'）。
 * - 超出 main 计划的主请求一律 text 兜底（run 收尾）。
 * 每个请求记录 { seq, model, system, messages, tools, reasoningEffort }。
 */
export async function createMockLlm({ mainModel = 'mock-main', childText = 'ok', main = [], childEffects = {}, holdChildModels = [] } = {}) {
  const requests = []
  let mainServed = 0
  let pendingExpect // 探针显式下发的下一主请求应答（expect() 设置，消费后清空）
  const childEffectsFired = new Set()
  const heldModels = new Set(holdChildModels)
  const held = []

  // SSE 帧写侧小件（每个函数圈复杂度独立计量——原先全部内联在 server 回调里，
  // 单函数 29 超过 metrics-gate maxCyclomatic=15；拆分后语义逐字保持）
  const sseChunk = (res, record, delta, finish = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'mock-1',
        object: 'chat.completion.chunk',
        created: 0,
        model: record.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    )
  const endText = (res, record, text) => {
    sseChunk(res, record, { role: 'assistant', content: '' })
    if (text) sseChunk(res, record, { content: text })
    sseChunk(res, record, {}, 'stop')
    res.write('data: [DONE]\n\n')
    res.end()
  }
  const writeToolCalls = (res, record, step) => {
    sseChunk(res, record, { role: 'assistant', content: '' })
    for (let i = 0; i < step.toolCalls.length; i++) {
      const tc = step.toolCalls[i]
      sseChunk(res, record, {
        tool_calls: [
          {
            index: i,
            id: `call_${record.seq}_${i}`,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
          },
        ],
      })
    }
    sseChunk(res, record, {}, 'tool_calls')
    res.write('data: [DONE]\n\n')
    res.end()
  }
  const respondChild = (record, res) => {
    // 挂起形态（B1/B2）：记录后不响应——子进程 LLM 等待中 = 成员在途 = run/record
    // 保持 running。不执行 childEffects（挂起期间时点未到）。释放 = releaseHeld()。
    if (heldModels.has(record.model)) {
      held.push({ record, res })
      return
    }
    // 子进程侧副作用（按 model 触发一次，如 run 内改档位表的时点锚）
    const effect = childEffects[record.model]
    if (effect && !childEffectsFired.has(record.model)) {
      childEffectsFired.add(record.model)
      try {
        effect(record)
      } catch (err) {
        console.error('[mock-llm] childEffect failed:', err?.message ?? err)
      }
    }
    endText(res, record, childText)
  }
  const respondMain = (record, res) => {
    // 探针显式 expect 优先（run 级时序锚——bg-notify 会产生额外主请求，
    // 全局计数 plan 会错位）；无 expect 时回落计数 plan（T1/T2/T3 形态），
    // 两者都尽 → text 兜底。
    let step = pendingExpect
    pendingExpect = undefined
    if (step === undefined) {
      step = main[mainServed]
      mainServed += 1
      if (step === undefined) {
        endText(res, record, 'done')
        return
      }
    }
    try {
      step.sideEffect?.(record)
    } catch (err) {
      console.error('[mock-llm] sideEffect failed:', err?.message ?? err)
    }
    if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
      writeToolCalls(res, record, step)
      return
    }
    endText(res, record, step.text ?? 'done')
  }
  const handleChatCompletions = (res, raw) => {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      res.writeHead(400).end('{}')
      return
    }
    const record = buildRecord(parsed)
    record.seq = requests.length
    requests.push(record)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (record.model !== mainModel) {
      respondChild(record, res)
      return
    }
    respondMain(record, res)
  }

  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => {
      body += String(d)
    })
    req.on('end', () => {
      if (!req.url?.includes('/chat/completions')) {
        res.writeHead(404).end('{}')
        return
      }
      handleChatCompletions(res, body)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    server,
    port: server.address().port,
    requests,
    mainServed: () => mainServed,
    /** 释放全部挂起的子进程应答（B1 resume 段前解除 hold，成员重派正常收敛）。 */
    releaseHeld: () => {
      heldModels.clear()
      const items = held.splice(0)
      for (const { record, res } of items) {
        const chunk2 = (delta, finish = null) =>
          res.write(
            `data: ${JSON.stringify({
              id: 'mock-1',
              object: 'chat.completion.chunk',
              created: 0,
              model: record.model,
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`,
          )
        chunk2({ role: 'assistant', content: '' })
        chunk2({ content: childText })
        chunk2({}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      }
    },
    heldCount: () => held.length,
    /** 下发下一次主请求的应答（run 级时序锚；promptDialog 前设置）。 */
    expect: (step) => {
      pendingExpect = step
    },
    close: () => new Promise((r) => server.close(r)),
  }
}

// ── agentDir / dataDir 装配 ─────────────────────────────────────────────────

/**
 * 建临时 taiji 数据根（托管布局）：agentDir = `<dataDir>/agent`（models.json /
 * auth.json / config/model-tiers.json 落此），TAIJI_AGENT_DATA_DIR = dataDir。
 *
 * 为什么不用两个独立 mkdtemp：pi 宿主装配链给派发子进程注入的
 * PI_CODING_AGENT_DIR = `<dataDir>/agent`（pi-host.ts:488 契约），agentDir 与
 * dataDir 必须是同一数据根的父子关系——独立 mkdtemp 会让子进程读到不存在的
 * `<dataDir>/agent/models.json`（Model not found，子进程 exit 1）。
 *
 * models.json：mockllm 三模型，全部 reasoning: true（思考等级取证依赖请求体
 * reasoning_effort，见 acceptance 已知风险 1）+ auth.json（custom provider 凭据）。
 */
export function setupDirs({ mockPort }) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  const dataDir = mkdtempSync(join(tmpdir(), 'mt-probe-data-'))
  const agentDir = join(dataDir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify(
      {
        providers: {
          mockllm: {
            name: 'Mock LLM',
            api: 'openai-completions',
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            models: [
              { id: 'mock-main', name: 'Mock Main', reasoning: true },
              { id: 'mock-fast', name: 'Mock Fast', reasoning: true },
              { id: 'mock-deep', name: 'Mock Deep', reasoning: true },
            ],
          },
        },
      },
      null,
      2,
    ),
  )
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ mockllm: { type: 'api_key', key: 'sk-fake-mock' } }, null, 2))
  const globalTiersPath = join(agentDir, 'config', 'model-tiers.json')
  return {
    agentDir,
    dataDir,
    globalTiersPath,
    writeGlobalTiers(tiers) {
      mkdirSync(join(agentDir, 'config'), { recursive: true })
      writeFileSync(globalTiersPath, JSON.stringify({ version: 1, tiers }, null, 2))
    },
  }
}

/** 会话覆盖表（写方探针自任——runtime 写服务不在主干范围）。 */
export function writeSessionTiers(dataDir, sessionId, tiers) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  const dir = join(dataDir, 'ext-sessions', sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'model-tiers.json'), JSON.stringify({ version: 1, tiers }, null, 2))
}

export function deleteSessionTiers(dataDir, sessionId) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  const p = join(dataDir, 'ext-sessions', sessionId, 'model-tiers.json')
  if (existsSync(p)) rmSync(p)
}

// ── 崩溃路径兜底收割（C-P13）──────────────────────────────────────────────

/**
 * 存活 pi 装配登记表：startPi 每次 spawn 成功后登记 { child, sessionDir, ownsSessionDir,
 * agentDir, dataDir, detached }，close() 收割并注销。process exit 钩子对仍未收割的条目同步
 * 兑现（SIGKILL 按 PID + rmSync 递归删——exit 钩子只允许同步工作），探针 main 抛错
 * 未走 cleanup 的崩溃路径也不留进程与会话目录残留（含 pi 会话 JSONL 全文的
 * mt-probe-<label>-sessions-*，C-P13 的泄漏本体）。正常路径：探针 cleanup 先行
 * 收割后本钩子无条目可扫，零额外开销。
 */
const liveProbeEntries = new Set()
let probeExitHookInstalled = false

function reapProbeEntry(entry, { includeProbeDirs = false } = {}) {
  if (!liveProbeEntries.has(entry)) return
  liveProbeEntries.delete(entry)
  try {
    if (entry.detached && entry.child.pid !== undefined) process.kill(-entry.child.pid, 'SIGKILL')
    else entry.child.kill('SIGKILL')
  } catch {}
  // includeProbeDirs 仅 exit 钩子（崩溃路径）开启：agentDir/dataDir 由探针自建自管，
  // 正常路径探针 cleanup 自删；崩溃路径探针 cleanup 不会执行，此处兜底同删。
  // sessionDir 只删 harness 自建（mkdtemp）的目录：调用方经 sessionDirOverride 传入
  // 的自有目录零触碰（close()/exit 两条收割路径同规则——b1 close() 后还要读该目录
  // 做 resume，收割误删 = scandir ENOENT，R1-N1；崩溃路径同理，目录生命周期归调用方）。
  rmRf(
    ...(entry.ownsSessionDir ? [entry.sessionDir] : []),
    ...(includeProbeDirs ? [entry.agentDir, entry.dataDir] : []),
  )
}

function ensureProbeExitHook() {
  if (probeExitHookInstalled) return
  probeExitHookInstalled = true
  process.on('exit', () => {
    for (const entry of [...liveProbeEntries]) reapProbeEntry(entry, { includeProbeDirs: true })
  })
}

// ── pi 会话 ────────────────────────────────────────────────────────────────

/**
 * spawn 真实 pi（rpc 模式 + subagent-workflow 扩展）。stdin JSONL 发 prompt；回合
 * 完成以 agent_settled 事件帧计数为准（rpc 回执只是提交确认）。
 *
 * PI_SUBAGENT_SELF_RECORD_ID 必须剥除：探针自身可能跑在 taiji 派发的子进程里
 * （bash env 继承），该变量在场会让被 spawn 的 pi 走「被派发子进程」早返回分支
 * （只装 identity，零派发件——B19 保护行为），注入器与派发工具全部缺席。
 * 真实 taiji 宿主 spawn 主 pi 时也不带该变量（仅 spawn 派发子进程时注入），剥除
 * = 与主进程形态对齐。
 *
 * TAIJI_AGENT_ENGINE_NODE 必须注入：pi 宿主形态（矩阵①）spawn 派发子进程引擎
 * 时强制用该 env 指定的执行器（pi binary 本身不是 node 执行器，缺失 =
 * engine_not_found）；探针用当前 node 执行器，等价 runtime sidecar 注入形态。
 *
 * TAIJI_AGENT_PI_EXECUTABLE 必须锚定仓内 pi：引擎 spawn 子 pi 时若未锚定，
 * getPiInvocation 分支 3 走 PATH 兜底——探针运行环境 PATH 上存在全局同名 pi
 * （2026-12-07 undici 事故同款劫持：任意版本/任意 agentDir，无 mockllm）→
 * 子进程 Model not found exit 1。真实 taiji 形态由 runtime L0 注入同款锚定。
 */
export async function startPi({ agentDir, dataDir, label, extensions = [], detached = false, sessionDirOverride, resumeSessionFile, extraArgs = [] }) {
  // sessionDir 所有权二分（R1-N1）：override 传参 = 调用方自有目录（harness 只用不删，
  // 装配失败/收割两路径都零触碰）；缺省 mkdtemp = harness 自建自删（C-P13 泄漏本体
  // 仍归 harness 收割）。
  const ownsSessionDir = sessionDirOverride === undefined
  const sessionDir = sessionDirOverride ?? mkdtempSync(join(tmpdir(), `mt-probe-${label}-sessions-`))
  // 崩溃路径兜底登记（C-P13）：mkdtemp 之后任何装配失败（spawn ENOENT 等）都先递归删
  // sessionDir（仅自建目录）再重抛——不留半装配残留。
  try {
    return await assemblePi({ agentDir, dataDir, extensions, detached, sessionDir, ownsSessionDir, resumeSessionFile, extraArgs })
  } catch (err) {
    if (ownsSessionDir) rmRf(sessionDir)
    throw err
  }
}

async function assemblePi({ agentDir, dataDir, extensions, detached, sessionDir, ownsSessionDir, resumeSessionFile, extraArgs }) {
  // 剥掉 taiji 派发环境全套（探针自身可能跑在 taiji 会话里，bash env 继承）：
  // - PI_SUBAGENT_*：在场会让主 pi 走「被派发子进程」早返回分支（B19 保护行为，
  //   注入器/派发工具全部缺席）；身份键还会污染 record 的 rootSessionId 基线。
  // - TAIJI_AGENT_ENGINE_ROOTS / TAIJI_AGENT_ENGINE_NODE / TAIJI_PI_HOLDER_SOCKET /
  //   TAIJI_SUBAGENT_CONTROL_* / TAIJI_AGENT_DATA_DIR：真实 taiji 宿主注入，指向
  //   真实数据目录与打包引擎根——引擎发现会装载打包引擎 descriptor（其 dataDir
  //   解析与探针 tmp 树脱钩，子进程 Model not found）。剥除后 pi 引擎走仓内
  //   node_modules 发现（hostKind standalone，binPath = workspace pi-subagent-cli），
  //   全链 env 从主 pi（探针 tmp）继承。
  // - PI_CODING_AGENT / ELECTRON_RUN_AS_NODE：同为宿主链残留。
  // 之后显式注入探针值：tmp 数据根 + 锚定仓内 pi（getPiInvocation 分支 0，杜绝
  // PATH 上全局同名 pi 劫持——2026-12-07 事故同款）。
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
  const piExecutable = join(repoRoot(), 'node_modules/.bin/pi')
  const spawnArgs = [
    '-ne',
    '--mode',
    'rpc',
    '--session-dir',
    sessionDir,
    '--model',
    'mockllm/mock-main',
    '--approve',
    '--extension',
    WF_EXT(),
  ]
  // 附加扩展（B3/B21：session-manager 与 subagent-workflow 同进程）。
  for (const ext of extensions) spawnArgs.push('--extension', ext)
  // 恢复既有会话（B1 pi2 段：同 rootSessionId 才能 resume pi1 的 run）。
  if (resumeSessionFile !== undefined) spawnArgs.push('--session', resumeSessionFile)
  // 追加 CLI 参数（如 -t +workflow_control 强制激活 deferred 工具）。
  for (const arg of extraArgs) spawnArgs.push(arg)
  const child = spawn(PI_BIN(), spawnArgs, {
    cwd: repoRoot(),
    detached,
    env: {
        ...inheritedEnv,
        PI_CODING_AGENT_DIR: agentDir,
        TAIJI_AGENT_DATA_DIR: dataDir,
        TAIJI_AGENT_PI_EXECUTABLE: piExecutable,
        // 探针自身是 taiji GUI 宿主模拟（--mode rpc + markerResponder 应答 SESSION_MANAGER_MARKER）：
        // 显式声明宿主 env 腿（isTaijiGuiHost 判据），不依赖外层 shell 污染。
        TAIJI_AGENT_EXT_LOG: '1',
        // 引擎根指向仓内 packages：hoisted 布局下 @zhushanwen workspace 包链接在
        // 消费方本地 node_modules（extensions/universal/.../node_modules/@zhushanwen/），
        // 根 node_modules 无该 scope——L2 从 argv[1]（.bin/pi）上溯只能命中根层，
        // pi 引擎不被发现（engine_not_found）。L1 根 = packages/ 一级扫描命中
        // pi-subagent-cli / zcode-subagent-cli 两个 workspace 引擎包（其余包无
        // subagentEngine manifest 自然跳过），descriptor env = 主 pi env（tmp）。
        TAIJI_AGENT_ENGINE_ROOTS: join(repoRoot(), 'packages'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
  },
  )
  // 登记存活装配（崩溃路径兜底收割，C-P13）：close() 注销；进程退出钩子同步兑现行。
  const probeEntry = { child, sessionDir, ownsSessionDir, agentDir, dataDir, detached }
  ensureProbeExitHook()
  liveProbeEntries.add(probeEntry)
  let stderrBuf = ''
  child.stderr.on('data', (d) => {
    stderrBuf += String(d)
  })
  const pending = new Map()
  const uiHandlers = []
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
      // 扩展 UI 请求（B3/B21：marker 通道探针充任 runtime 应答方）。handler 返回
      // undefined → 回 cancelled（防通道挂死；未注册 marker 的请求不该存在）。
      if (msg.type === 'extension_ui_request') {
        let response
        for (const handler of uiHandlers) {
          response = handler(msg)
          if (response !== undefined) break
        }
        const value = response === undefined ? undefined : response.value
        child.stdin.write(
          JSON.stringify({ type: 'extension_ui_response', id: msg.id, ...(value === undefined ? { cancelled: true } : { value }) }) + '\n',
        )
      }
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

  /** 对话 prompt：bg-notify 投递会在 settled 后再起 turn，首发可能撞「Agent is
   *  already processing」确定性回执——按回执驱动重试（等 isStreaming 退出再重发，
   *  非时间窗驱动），有限次。 */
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

  /** rpc get_state 拿权威 sessionId（session 文件名带时间戳前缀，不可直接当 sid）。 */
  async function findSessionId() {
    const st = await rpc('get_state')
    const sid = st?.data?.sessionId
    if (typeof sid !== 'string' || sid === '') throw new Error('get_state returned no sessionId')
    return sid
  }

  async function close() {
    try {
      // detached spawn（B1）：SIGTERM 走 pi 优雅 shutdown 链（shutdownInterruptAll 落
      // run.interrupted——B1 的中断制造步），宽限后组内残留（挂死在 mock 上的成员）
      // SIGKILL 收割（测试基建进程收割升级窗，ADR-0190 白名单 ⑤⑦ 同族）；
      // 非 detached 直接 SIGKILL 本体（原行为）。
      if (detached) {
        process.kill(-child.pid, 'SIGTERM')
        await new Promise((r) => setTimeout(r, 3000))
        process.kill(-child.pid, 'SIGKILL')
      } else {
        child.kill('SIGKILL')
      }
    } catch {}
    // 收割登记条目：注销 + 递归删 sessionDir（仅 harness 自建目录——调用方
    // sessionDirOverride 传入的自有目录零触碰，R1-N1；startPi 自建自删的 harness 侧
    // 兑现——会话目录含 pi 会话 JSONL 全文，C-P13 泄漏本体；agentDir/dataDir 由探针自管，
    // 正常路径不在本点删，崩溃路径由 exit 钩子兜底）。
    reapProbeEntry(probeEntry)
    await new Promise((r) => setTimeout(r, 100))
  }

  return { child, sessionDir, rpc, promptDialog, findSessionId, onUiRequest: (h) => uiHandlers.push(h), stderr: () => stderrBuf, close }
}

/** 临时目录清理（mkdtemp 自建自删）。 */
export function rmRf(...dirs) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  for (const d of dirs) {
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
}

/** 从注入段文本提取条目 id 出现序（探针 detail 用）。 */
export function tierIdsInSegment(system) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  const segStart = system.indexOf('<available_model_tiers>')
  if (segStart < 0) return null
  const seg = system.slice(segStart)
  const ids = []
  const re = /<id>([^<]+)<\/id>/g
  let m
  while ((m = re.exec(seg)) !== null) ids.push(m[1])
  return ids
}

/** 工具表查找（name → description）。 */
export function toolDescription(request, name) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  const hit = request.tools.find((t) => t?.function?.name === name || t?.name === name)
  return hit?.function?.description ?? hit?.description ?? ''
}

/** 工具表中 name 工具的 model 参数 description（pi 工具表把 typebox schema 原样透传）。 */
export function toolModelParamDescription(request, name) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  const hit = request.tools.find((t) => t?.function?.name === name || t?.name === name)
  const fn = hit?.function ?? hit
  return fn?.parameters?.properties?.model?.description ?? ''
}

/** 读 workflow run log（JSONL 事件流；断言 run.created / model.overridden 等帧）。 */
export function readJournalEvents(path) { // oe-exempt:20261220:wip:B 系探针三枝并行入库即引用（探针枝收口前暂零仓内引用）
  const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '')
  return lines.map((l) => JSON.parse(l))
}
