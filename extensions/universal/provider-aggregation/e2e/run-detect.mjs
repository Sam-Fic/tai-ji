#!/usr/bin/env node
/**
 * run-detect.mjs —— 检测兜底真机探针（B-detect；真实 pi 进程 + 真实扩展 + 本地 mock
 * 额度服务 + 本地 mock LLM 服务，零外网零 token）。场景：
 *   partial                   D1：部分回落连续多轮只注入一条提醒（display:false，无可见行）
 *   no-candidate              D2：全员额度挡下 → 错误文案含 /quota-wait 指引，零提醒
 *   suppressed                D3：被挡 provider 本会话已有守望运行 → 提醒静默
 *   re-edge                   D4：恢复后再挡 → 提醒再出现一次（边沿）
 *   quiet                     D5：无额度阻塞的正常对话 → 零提醒（负向）
 *   no-candidate-zero-injection D6：无可用端点模型上下文零注入；恢复后 LLM 消息里无提醒文本
 *   tool-arm                  D7：提醒进模型上下文 → mock LLM 真实调用 quota_wait_arm →
 *                                守望启动 → 结束投递全链
 *   tool-single-slot          D8：工具入口单名额（撞运行中守望回「已在运行」child-count=1；
 *                                stop 后再经工具重起）
 *
 * 公共约定（acceptance.md）：mock LLM 按脚本应答并记录每次请求收到的消息与工具清单；
 * 提醒条目数按会话文件里 customType 为 quota-watch:hint 的条目统计（hint-count）；
 * llm-hint-count = mock LLM 请求消息里出现过的提醒文本去重数。探针命令在任务仓根执行。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ensureStagedCli,
  mockFetcherConfig,
  REPO_ROOT,
  ROUTE_MODEL_IDS,
  startMockQuotaServer,
  waitFor,
  watchEnv,
  windowBody,
  WATCH_FETCHER_ID,
} from './lib/harness.mjs'

const EXT = join(REPO_ROOT, 'extensions/universal/provider-aggregation')
const PI_BIN = join(REPO_ROOT, 'node_modules/.bin/pi')
const scenario = process.argv[2] ?? 'partial'
/** 提醒正文标记（hint 条目与 LLM 请求消息共用的断言锚；正文由 hint.ts 合成）。 */
const HINT_MARKER = '[quota-watch]'
/** 唤醒消息 customType（D7 全链断言锚；与 finished 探针同字面量）。 */
const FINISHED_CUSTOM_TYPE = 'quota-watch:finished'

// ── fixture：路由（两 quota 端点，阈值 50）与隔离数据目录（LLM 指向 mock LLM） ──

const routeMember = (id, providerId, modelId, extra = {}) => ({ id, providerId, modelId, type: 'none', ...extra })
const DETECT_ROUTE = {
  id: 'r1', name: 'Route Detect', modelId: 'r1', enabled: true, mode: 'advanced',
  members: [
    routeMember('m1', 'prov-a', 'ma-1', { type: 'quota', quota: { thresholdPercent: 50 } }),
    routeMember('m2', 'prov-b', 'mb-1', { type: 'quota', quota: { thresholdPercent: 50 } }),
  ],
  specials: [],
}
const DETECT_PROVIDERS = ['prov-a', 'prov-b']

/** 重写 quota-cache.json（D4/D6 恢复 / 再挡切换；lastFetchAt = 现在 → 新鲜快照）。 */
function writeQuotaCache(dataDir, quotaPct) {
  const cacheProviders = {}
  for (const id of DETECT_PROVIDERS) {
    cacheProviders[id] = { lastFetchAt: Date.now(), data: { wins: [{ pct: quotaPct[id] ?? 40, resetSec: 3600 }] } }
  }
  writeFileSync(join(dataDir, 'quota-cache.json'), JSON.stringify({ providers: cacheProviders }, null, 2))
}

/** 隔离数据目录：providers + routes 域 + 模型目录（路由端点指向 mock LLM）+ auth +
 * secrets + fetcher 覆盖（指向 mock 额度服务）+ quota-cache 快照。 */
function setupDetectDataDir(quotaPort, llmPort, opts = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'quota-watch-detect-e2e-'))
  const agentDir = join(dataDir, 'agent')
  mkdirSync(join(agentDir, 'config'), { recursive: true })
  mkdirSync(join(dataDir, 'secrets'), { recursive: true })
  mkdirSync(join(dataDir, 'remote-config'), { recursive: true })
  const providers = {}
  for (const id of DETECT_PROVIDERS) {
    providers[id] = { quota: { enabled: true, fetcher: WATCH_FETCHER_ID, credentialSource: 'exclusive', apiKeySet: true } }
  }
  writeFileSync(join(agentDir, 'config', 'providers.json'), JSON.stringify({
    version: 1, providers, routes: { version: 1, routes: opts.routes ?? [DETECT_ROUTE] },
  }, null, 2))
  // pi 启动需要「有可用模型」；路由端点 provider 指向 mock LLM（openai-completions SSE）
  const modelsProviders = {
    'e2e-base': {
      name: 'E2E Base Provider', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/e2e-unbound',
      models: [{ id: 'e2e-base-1', name: 'E2E Base One' }],
    },
  }
  for (const id of DETECT_PROVIDERS) {
    modelsProviders[id] = {
      name: `Detect ${id}`, api: 'openai-completions', baseUrl: `http://127.0.0.1:${llmPort}/v1`,
      models: [{ id: ROUTE_MODEL_IDS[id], name: `Detect ${id} model` }],
    }
  }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: modelsProviders }, null, 2))
  const auth = { 'e2e-base': { type: 'api_key', key: 'sk-e2e-fake' } }
  for (const id of DETECT_PROVIDERS) auth[id] = { type: 'api_key', key: `sk-${id}` }
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify(auth, null, 2))
  for (const id of DETECT_PROVIDERS) writeFileSync(join(dataDir, 'secrets', `${id}-apikey.txt`), `e2e-mock-key-${id}\n`)
  writeFileSync(join(dataDir, 'remote-config', 'quota-fetchers.json'), JSON.stringify({
    version: 1, fetchers: { [WATCH_FETCHER_ID]: mockFetcherConfig(quotaPort) },
  }, null, 2))
  writeQuotaCache(dataDir, opts.quotaPct ?? {})
  return { dataDir, agentDir }
}

// ── mock LLM（openai-completions SSE；记录每次请求的 messages 与 tools） ────────

/**
 * 脚本应答 mock LLM：plans 逐请求出队（耗尽后重复最后一项）。plan 形态：
 *   { kind: 'text', text }                       —— 普通 stop 回复
 *   { kind: 'tool', name, args }                 —— 返回一次工具调用（finish_reason tool_calls）
 * 记录 requests[{ messages, tools, at }] 供 llm-hint-count / tool-listed 断言。
 */
function startMockLlmServer(plans) {
  const requests = []
  let cursor = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += String(d) })
    req.on('end', () => {
      if (!req.url?.includes('/chat/completions')) { res.writeHead(404).end('{}'); return }
      let parsed = { messages: [], tools: [] }
      try { const p = JSON.parse(raw); parsed = { messages: p.messages ?? [], tools: p.tools ?? [] } } catch { /* 畸形请求按空记录 */ }
      requests.push({ messages: parsed.messages, tools: parsed.tools, at: Date.now() })
      const plan = plans[Math.min(cursor, plans.length - 1)] ?? { kind: 'text', text: 'ok' }
      cursor += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({
        id: `mock-llm-${cursor}`, object: 'chat.completion.chunk', created: 0, model: 'mock-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`)
      chunk({ role: 'assistant', content: '' })
      if (plan.kind === 'tool') {
        chunk({ tool_calls: [{ index: 0, id: `call_${cursor}`, type: 'function', function: { name: plan.name, arguments: JSON.stringify(plan.args ?? {}) } }] })
        chunk({}, 'tool_calls')
      } else {
        chunk({ content: plan.text ?? 'ok' })
        chunk({}, 'stop')
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolveP) => {
    server.listen(0, '127.0.0.1', () => resolveP({
      port: server.address().port,
      requests,
      close: () => new Promise((r) => server.close(r)),
    }))
  })
}

/** LLM 请求消息里出现过的提醒文本去重数（D6=0 / D7=1 的断言口径；提醒正文共享
 * HINT_MARKER 标记，去重后 = 出现过则为 1）。 */
function llmHintCount(requests) {
  return requests.some((req) => JSON.stringify(req.messages).includes(HINT_MARKER)) ? 1 : 0
}

/** LLM 工具清单里是否声明了 quota_wait_arm。 */
function llmListsTool(requests, toolName) {
  return requests.some((req) => JSON.stringify(req.tools).includes(toolName))
}

// ── 会话文件观察（hint 条目统计口径 = acceptance 公共约定） ──────────────────

/** 会话文件全集文本。 */
function sessionTextOf(sessionDir) {
  return readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(sessionDir, f), 'utf8')).join('\n')
}

/** 深搜一个 JSON 值里 customType === customType 的对象（hint/finished 消息载荷）。 */
function findCustomMessage(value, customType, hits = []) {
  if (Array.isArray(value)) {
    for (const item of value) findCustomMessage(item, customType, hits)
    return hits
  }
  if (value === null || typeof value !== 'object') return hits
  if (value.customType === customType) hits.push(value)
  for (const v of Object.values(value)) findCustomMessage(v, customType, hits)
  return hits
}

/** hint 条目消息数组（customType quota-watch:hint 的载荷对象，逐条目）。 */
function hintMessagesOf(sessionDir) {
  const hits = []
  for (const f of readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl'))) {
    for (const line of readFileSync(join(sessionDir, f), 'utf8').split('\n')) {
      if (!line.includes('quota-watch:hint')) continue
      try { findCustomMessage(JSON.parse(line), 'quota-watch:hint', hits) } catch { /* 半截行忽略 */ }
    }
  }
  return hits
}

/** 守望 CLI 子进程计数（run-arm 同款 pgrep 口径）。 */
function watchChildCount() {
  const res = spawnSync('pgrep', ['-f', 'quota-watch-cli'], { encoding: 'utf8' })
  return res.status === 1 ? 0 : res.stdout.split('\n').filter((l) => l.trim() !== '').length
}

// ── pi rpc 会话装配（run-arm 同款结构） ─────────────────────────────────────

async function startDetectSession(name, { quotaResponses, llmPlans, quotaPct }) {
  const mockQuota = await startMockQuotaServer(quotaResponses)
  const mockLlm = await startMockLlmServer(llmPlans)
  const { dataDir } = setupDetectDataDir(mockQuota.port, mockLlm.port, { quotaPct })
  const sessionDir = mkdtempSync(join(tmpdir(), `quota-watch-detect-${name}-sessions-`))
  const child = spawn(PI_BIN, [
    '-ne', '--mode', 'rpc',
    '--session-dir', sessionDir,
    '--approve',
    '--extension', EXT,
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...watchEnv(dataDir) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderrBuf = ''
  child.stderr.on('data', (d) => { stderrBuf += String(d) })
  const pending = new Map()
  const notifies = []
  let seq = 0
  let settles = 0
  let outBuf = ''
  child.stdout.on('data', (d) => {
    outBuf += String(d)
    let idx
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx); outBuf = outBuf.slice(idx + 1)
      const t = line.trim(); if (!t) continue
      let msg
      try { msg = JSON.parse(t) } catch { continue }
      if (msg.type === 'response' && msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg); pending.delete(msg.id)
      }
      if (msg.type === 'extension_ui_request' && msg.method === 'notify') {
        notifies.push(String(msg.message ?? ''))
      }
      // 回合完成信号（prompt rpc 回执 = 提交确认，run 完成以 agent_settled 事件帧为准）
      if (msg.type === 'agent_settled') settles += 1
    }
  })
  const rpc = (type, params = {}, timeoutMs = 30000) => new Promise((resolveP, rejectP) => {
    const id = `c${++seq}`
    const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`timeout: ${type}`)) }, timeoutMs)
    pending.set(id, (msg) => { clearTimeout(timer); resolveP(msg) })
    child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n')
  })
  const extSessionsRoot = join(dataDir, 'ext-sessions')
  const watchDir = () => join(extSessionsRoot, readdirSync(extSessionsRoot)[0], 'quota-watch')
  const statePath = () => join(watchDir(), 'watch.json')
  return {
    mockQuota, mockLlm, dataDir, sessionDir, child, rpc, notifies,
    stderr: () => stderrBuf,
    settledCount: () => settles,
    sessionText: () => sessionTextOf(sessionDir),
    hintMessages: () => hintMessagesOf(sessionDir),
    llmRequests: mockLlm.requests,
    watchDir, statePath,
  }
}

async function teardown(sess, code) {
  try { sess.child.kill('SIGKILL') } catch {}
  await sess.mockQuota.close().catch(() => {})
  await sess.mockLlm.close().catch(() => {})
  rmSync(sess.dataDir, { recursive: true, force: true })
  rmSync(sess.sessionDir, { recursive: true, force: true })
  process.exit(code)
}

async function fail(sess, message) {
  const sessionTail = sess.sessionText().slice(-1800)
  console.error(`[e2e] FAIL ${scenario}: ${message}\nstderr=${sess.stderr().slice(0, 1000)}\nsession-tail=${sessionTail}`)
  await teardown(sess, 1)
}

async function prompt(sess, message) {
  const res = await sess.rpc('prompt', { message })
  if (res.success === false) throw new Error(`prompt failed: ${res.error}`)
}

/**
 * 对话 prompt（走模型回合）：prompt rpc 回执只是提交确认（rpc-mode.js preflight），
 * 回合完成以 agent_settled 事件帧为准——提交前记录计数，等计数前进（防下一轮 prompt
 * 撞「Agent is already processing」）。
 */
async function promptDialog(sess, message) {
  const before = sess.settledCount()
  await prompt(sess, message)
  await waitFor(() => sess.settledCount() > before, 30000, `agent_settled after dialog: ${message}`)
}

// ── 场景 ─────────────────────────────────────────────────────────────────

const PARTIAL_PCT = { 'prov-a': 90, 'prov-b': 40 } // prov-a 剩余 10 < 50 挡下；prov-b 剩余 60 在用
const ALL_BLOCKED_PCT = { 'prov-a': 90, 'prov-b': 95 } // 双双剩余 < 50 → 无候选
const NONE_BLOCKED_PCT = { 'prov-a': 10, 'prov-b': 20 } // 双双剩余 ≥ 50 → 静

/** 打印并断言 hint 计数与形态（D1/D2/D3/D4/D5/D6 共用出口）。 */
function printHintAssertions(sess, { expectHintCount, checkDisplay = true }) {
  const hints = sess.hintMessages()
  const count = hints.length
  console.log(`hint-count=${count}`)
  if (count !== expectHintCount) throw new Error(`hint-count ${count} != ${expectHintCount}`)
  if (checkDisplay && count > 0) {
    const allHidden = hints.every((message) => message.display === false)
    console.log(`hint-display=${allHidden ? 'false' : 'mixed'}`)
    if (!allHidden) throw new Error('hint entries must all be display:false')
  }
  return hints
}

/** D1 partial：部分回落连续多轮只注入一条；无用户可见提示行。 */
async function runPartial() {
  const sess = await startDetectSession('partial', {
    quotaResponses: [{ body: windowBody(90, 600_000) }],
    llmPlans: [{ kind: 'text', text: 'ok-1' }, { kind: 'text', text: 'ok-2' }, { kind: 'text', text: 'ok-3' }],
    quotaPct: PARTIAL_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    await promptDialog(sess, '第一轮对话')
    await promptDialog(sess, '第二轮对话')
    await promptDialog(sess, '第三轮对话')
    printHintAssertions(sess, { expectHintCount: 1 })
    const visibleHits = sess.notifies.filter((m) => m.includes(HINT_MARKER))
    const llmHits = sess.llmRequests.filter((req) => JSON.stringify(req.messages).includes(HINT_MARKER))
    console.log(`no-visible-hint=${visibleHits.length === 0 ? 1 : 0} llm-requests=${sess.llmRequests.length} llm-hint-requests=${llmHits.length}`)
    if (visibleHits.length > 0) throw new Error('hint text leaked to a user-visible notify line')
    if (sess.llmRequests.length < 2) throw new Error('expected at least two dialog rounds routed to the fallback endpoint')
    console.log(`[e2e] run-detect partial: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

/** D2 no-candidate：无可用端点 → 错误文案含 /quota-wait 指引 + hint-count=0。 */
async function runNoCandidate() {
  const sess = await startDetectSession('no-candidate', {
    quotaResponses: [{ body: windowBody(90, 600_000) }],
    llmPlans: [{ kind: 'text', text: 'ok' }],
    quotaPct: ALL_BLOCKED_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    await promptDialog(sess, '这一轮应该路由失败')
    const text = sess.sessionText()
    const guidanceHit = text.includes('/quota-wait')
    console.log(`guidance-in-error=${guidanceHit ? 1 : 0}`)
    if (!guidanceHit) throw new Error('routing error text does not contain /quota-wait guidance')
    printHintAssertions(sess, { expectHintCount: 0, checkDisplay: false })
    if (sess.llmRequests.length !== 0) throw new Error('no-candidate round must not reach any LLM')
    console.log(`[e2e] run-detect no-candidate: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

/** D3 suppressed：被挡 provider 本会话已有守望运行 → 提醒静默（hint-count=0）。 */
async function runSuppressed() {
  const sess = await startDetectSession('suppressed', {
    quotaResponses: [{ body: windowBody(90, 600_000) }],
    llmPlans: [{ kind: 'text', text: 'ok-1' }, { kind: 'text', text: 'ok-2' }],
    quotaPct: PARTIAL_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    // 起守望（被挡端点 prov-a 显式指定；对话框本轮是命令零模型轮）
    const armRes = await sess.rpc('prompt', { message: '/quota-wait prov-a +10s' })
    if (armRes.success === false) throw new Error(`arm failed: ${armRes.error}`)
    await waitFor(() => { try { return sess.hintMessages !== undefined && JSON.parse(readFileSync(sess.statePath(), 'utf8')).status === 'running' } catch { return false } }, 15000, 'watch running')
    await promptDialog(sess, '守望期间的对话一轮')
    await promptDialog(sess, '守望期间的对话二轮')
    printHintAssertions(sess, { expectHintCount: 0, checkDisplay: false })
    if (sess.llmRequests.length < 2) throw new Error('expected dialog rounds routed to the fallback endpoint while watch runs')
    // 收尾：停守望再退（不留孤儿 CLI 写已删目录）
    await sess.rpc('prompt', { message: '/quota-wait stop' })
    await waitFor(() => watchChildCount() === 0, 15000, 'watch stopped')
    console.log(`[e2e] run-detect suppressed: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

/** D4 re-edge：恢复后再挡 → 提醒再出现一次（hint-count=2）。 */
async function runReEdge() {
  const sess = await startDetectSession('re-edge', {
    quotaResponses: [{ body: windowBody(90, 600_000) }],
    llmPlans: [{ kind: 'text', text: 'ok-1' }, { kind: 'text', text: 'ok-2' }, { kind: 'text', text: 'ok-3' }],
    quotaPct: PARTIAL_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    await promptDialog(sess, '第一轮（prov-a 被挡）')
    await waitFor(() => sess.hintMessages().length >= 1, 15000, 'first hint')
    writeQuotaCache(sess.dataDir, NONE_BLOCKED_PCT) // 恢复
    await promptDialog(sess, '第二轮（prov-a 已恢复）')
    await waitFor(() => sess.llmRequests.length >= 2, 15000, 'second round reached llm')
    if (sess.hintMessages().length !== 1) throw new Error(`recovered round must not hint (count=${sess.hintMessages().length})`)
    writeQuotaCache(sess.dataDir, PARTIAL_PCT) // 再挡
    await promptDialog(sess, '第三轮（prov-a 再次被挡）')
    printHintAssertions(sess, { expectHintCount: 2 })
    console.log(`[e2e] run-detect re-edge: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

/** D5 quiet：无额度阻塞 → 零提醒（负向）。 */
async function runQuiet() {
  const sess = await startDetectSession('quiet', {
    quotaResponses: [{ body: windowBody(10, 600_000) }],
    llmPlans: [{ kind: 'text', text: 'ok-1' }, { kind: 'text', text: 'ok-2' }],
    quotaPct: NONE_BLOCKED_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    await promptDialog(sess, '正常对话一轮')
    await promptDialog(sess, '正常对话二轮')
    printHintAssertions(sess, { expectHintCount: 0, checkDisplay: false })
    if (sess.llmRequests.length !== 2) throw new Error(`expected 2 llm requests, got ${sess.llmRequests.length}`)
    console.log(`[e2e] run-detect quiet: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

/** D6 no-candidate-zero-injection：无候选零注入；恢复后 LLM 消息里无提醒文本。 */
async function runNoCandidateZeroInjection() {
  const sess = await startDetectSession('no-candidate-zero-injection', {
    quotaResponses: [{ body: windowBody(90, 600_000) }],
    llmPlans: [{ kind: 'text', text: 'ok' }],
    quotaPct: ALL_BLOCKED_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    await promptDialog(sess, '这一轮应该路由失败')
    printHintAssertions(sess, { expectHintCount: 0, checkDisplay: false })
    if (sess.llmRequests.length !== 0) throw new Error('blocked round must not reach any LLM')
    writeQuotaCache(sess.dataDir, NONE_BLOCKED_PCT) // 全体恢复
    await promptDialog(sess, '恢复后的对话')
    await waitFor(() => sess.llmRequests.length >= 1, 15000, 'recovered round reached llm')
    const hints = sess.hintMessages()
    console.log(`hint-count=${hints.length} llm-hint-count=${llmHintCount(sess.llmRequests)} llm-requests=${sess.llmRequests.length}`)
    if (hints.length !== 0) throw new Error(`recovered phase must not hint (count=${hints.length})`)
    if (llmHintCount(sess.llmRequests) !== 0) throw new Error('recovered round LLM messages must not contain hint text')
    console.log(`[e2e] run-detect no-candidate-zero-injection: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

/** D7 tool-arm：提醒进模型上下文 → mock LLM 调用 quota_wait_arm → 守望 → 投递全链。 */
async function runToolArm() {
  const sess = await startDetectSession('tool-arm', {
    // 守望缺省截止路径：首查 resetMs 3000 + 缓冲 300 → 约 3.3s 到点退出
    quotaResponses: [{ body: windowBody(90, 3_000) }],
    llmPlans: [
      { kind: 'text', text: 'ok-1' },
      { kind: 'tool', name: 'quota_wait_arm', args: { provider: 'prov-a' } },
      { kind: 'text', text: '守望已挂上，等恢复通知' },
    ],
    quotaPct: PARTIAL_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    await promptDialog(sess, '第一轮对话（注入提醒）')
    await waitFor(() => sess.hintMessages().length >= 1, 15000, 'hint injected')
    // 第二轮：mock LLM 读到工具清单与提醒文本，按脚本返回 quota_wait_arm 调用
    await promptDialog(sess, '任务需要等 prov-a，起守望')
    await waitFor(() => sess.llmRequests.length >= 2, 15000, 'tool-call turn reached llm')
    const toolRequest = sess.llmRequests[1]
    const toolListed = llmListsTool([toolRequest], 'quota_wait_arm')
    const hintInMessages = JSON.stringify(toolRequest.messages).includes(HINT_MARKER)
    console.log(`tool-listed=${toolListed ? 'quota_wait_arm' : 'missing'} tool-call=quota_wait_arm`)
    if (!toolListed) throw new Error('quota_wait_arm not declared in the llm tool list')
    if (!hintInMessages) throw new Error('hint text not present in the tool-call turn messages')
    console.log(`llm-hint-count=${llmHintCount(sess.llmRequests)}`)
    // 工具处理函数真实启动守望（target=explicit provider=prov-a）
    await waitFor(() => { try { return existsState(sess) && JSON.parse(readFileSync(sess.statePath(), 'utf8')).status === 'running' } catch { return false } }, 15000, 'watch armed by tool')
    const state = JSON.parse(readFileSync(sess.statePath(), 'utf8'))
    console.log(`target=${state.target.kind} provider=${state.providerId}`)
    if (state.target.kind !== 'explicit' || state.providerId !== 'prov-a') throw new Error(`unexpected watch target: ${JSON.stringify(state.target)}`)
    // 结束投递全链：唤醒消息进会话
    await waitFor(() => { try { return JSON.parse(readFileSync(sess.statePath(), 'utf8')).status !== 'running' } catch { return false } }, 30000, 'watch finished')
    await waitFor(() => sess.sessionText().includes(FINISHED_CUSTOM_TYPE), 20000, 'wake message delivered')
    const result = JSON.parse(readFileSync(join(sess.watchDir(), 'result.json'), 'utf8'))
    console.log(`${FINISHED_CUSTOM_TYPE}=1 reason=${result.reason}`)
    if (result.reason !== 'deadline') throw new Error(`watch reason ${result.reason} != deadline`)
    console.log(`[e2e] run-detect tool-arm: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

/** existsState 的文件存在性探测（waitFor 谓词用）。 */
function existsState(sess) {
  try { readFileSync(sess.statePath(), 'utf8'); return true } catch { return false }
}

/** D8 tool-single-slot：工具撞运行中守望回「已在运行」child-count=1；stop 后经工具重起。
 * 时序前提：首个守望用 +30s 截止（唤醒消息不插队消耗脚本计划——deadline 唤醒会触发
 * 新回合）；重起段走缺省截止（quota 响应 cursor 落到 resetMs 3000 → 约 3.3s 到点）。 */
async function runToolSingleSlot() {
  const sess = await startDetectSession('tool-single-slot', {
    quotaResponses: [{ body: windowBody(90, 600_000) }, { body: windowBody(90, 3_000) }],
    llmPlans: [
      { kind: 'tool', name: 'quota_wait_arm', args: { provider: 'prov-a' } },
      { kind: 'text', text: '已在运行，知道了' },
      { kind: 'tool', name: 'quota_wait_arm', args: { provider: 'prov-a' } },
      { kind: 'text', text: '守望已重挂' },
      { kind: 'text', text: '唤醒收到' },
      { kind: 'text', text: '唤醒收到' },
    ],
    quotaPct: PARTIAL_PCT,
  })
  try {
    await sess.rpc('set_model', { provider: 'aggregation', modelId: 'r1' })
    // 命令先起守望（+30s 截止；工具调用撞它，场景在它到点前完成本段断言并 stop）
    const armRes = await sess.rpc('prompt', { message: '/quota-wait prov-a +30s' })
    if (armRes.success === false) throw new Error(`arm failed: ${armRes.error}`)
    await waitFor(() => existsState(sess) && JSON.parse(readFileSync(sess.statePath(), 'utf8')).status === 'running', 15000, 'first watch running')
    const firstStartedAtMs = JSON.parse(readFileSync(sess.statePath(), 'utf8')).startedAtMs

    // 对话轮直接返回 quota_wait_arm 工具调用（请求 1）→ 单名额判定回「已在运行」→ 续轮（请求 2）
    await promptDialog(sess, '帮我也守一下 prov-a')
    await waitFor(() => sess.llmRequests.length >= 2, 15000, 'tool-call turn reached llm')
    if (!llmListsTool([sess.llmRequests[0]], 'quota_wait_arm')) throw new Error('quota_wait_arm not in tool list')
    const sessionText = sess.sessionText()
    const alreadyRunning = sessionText.includes('守望已在运行')
    const count = watchChildCount()
    console.log(`already-running=${alreadyRunning ? 1 : 0} child-count=${count}`)
    if (!alreadyRunning) throw new Error('tool result did not report an already-running watch')
    if (count !== 1) throw new Error(`expected exactly 1 watch child, got ${count}`)
    const stateAfterDup = JSON.parse(readFileSync(sess.statePath(), 'utf8'))
    if (stateAfterDup.startedAtMs !== firstStartedAtMs) throw new Error('duplicate tool call must not start a second watch')

    // stop 解除后再经工具重起（D8 后半：re-armed-by-tool）
    const stopRes = await sess.rpc('prompt', { message: '/quota-wait stop' })
    if (stopRes.success === false) throw new Error(`stop failed: ${stopRes.error}`)
    await waitFor(() => watchChildCount() === 0, 15000, 'first watch stopped')
    await promptDialog(sess, '现在重新守 prov-a')
    await waitFor(() => {
      try {
        const s = JSON.parse(readFileSync(sess.statePath(), 'utf8'))
        return s.status === 'running' && s.startedAtMs > firstStartedAtMs
      } catch { return false }
    }, 15000, 'second watch armed by tool')
    console.log(`re-armed-by-tool=1 started-at=${JSON.parse(readFileSync(sess.statePath(), 'utf8')).startedAtMs}`)
    await waitFor(() => { try { return JSON.parse(readFileSync(sess.statePath(), 'utf8')).status !== 'running' } catch { return false } }, 30000, 'second watch finished')
    console.log(`[e2e] run-detect tool-single-slot: PASS`)
    await teardown(sess, 0)
  } catch (err) {
    await fail(sess, err.message)
  }
}

// ── 入口 ─────────────────────────────────────────────────────────────────

const RUNNERS = {
  partial: runPartial,
  'no-candidate': runNoCandidate,
  suppressed: runSuppressed,
  're-edge': runReEdge,
  quiet: runQuiet,
  'no-candidate-zero-injection': runNoCandidateZeroInjection,
  'tool-arm': runToolArm,
  'tool-single-slot': runToolSingleSlot,
}

if (RUNNERS[scenario] === undefined) {
  console.error(`unknown scenario: ${scenario}（partial / no-candidate / suppressed / re-edge / quiet / no-candidate-zero-injection / tool-arm / tool-single-slot）`)
  process.exit(1)
}

await ensureStagedCli()
await RUNNERS[scenario]()
