#!/usr/bin/env node
/**
 * 探针：pi 1.0.0 实装二进制 navigateTree + label 锚 + appendMessage + RPC 回执时序（D2 外部接口簇）。
 *
 * 驱动真 pi（apps/electron/resources/pi/pi-darwin-arm64，rpc 模式，spawn 形态对齐 runtime：
 * `--mode rpc --no-extensions --approve --extension <path>`）+ verify-taiji 的 mock-llm（openai-completions）。
 * 数据目录全部落在 mkdtempSync 临时目录（PI_CODING_AGENT_DIR / --session-dir / TAIJI_AGENT_DATA_DIR），
 * 不触真实 ~/.pi 与 ~/.taiji；幂等可重跑。
 *
 * 覆盖论据：E-01 / E-02 / E-03 / E-05 / E-23 / E-25 / E-32，以及 G04（锚下挂新 prompt）/ G06（append-only）/
 * G07（重放 leaf = 文件尾）的机制面。
 *
 * 用法：node pi-nav-label-anchor.mjs [<repoRoot>] [<mode: real|synthetic>]
 *   real      = 加载仓内真实 host-internals 扩展（现状单参 handler，label 固定 taiji:revoked）
 *   synthetic = 加载探针自写的 N1 形态 handler（两参解析 + 闭集 label，仅验证 pi 侧语义）
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(process.argv[2] ?? join(here, '..', '..', '..', '..', '..'))
const mode = process.argv[3] ?? 'real'
const PI_BIN = join(repo, 'apps', 'electron', 'resources', 'pi', 'pi-darwin-arm64')
const { createMockLlm } = await import(join(repo, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'mock-llm.mjs'))

const results = []
function check(id, ok, detail) {
  results.push({ id, ok: !!ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function info(id, detail) {
  process.stdout.write(`INFO ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

// ── 临时数据目录（禁触真实 ~/.pi、~/.taiji）─────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), 'edit-resend-probe-'))
const agentDir = join(tmp, 'agent')
const sessionsDir = join(tmp, 'sessions')
const projectDir = join(tmp, 'project')
const taijiDataDir = join(tmp, 'taiji-agent-data')
for (const d of [agentDir, sessionsDir, projectDir, taijiDataDir]) mkdirSync(d, { recursive: true })
info('tmp', tmp)

// ── mock LLM（verify-taiji 同款通道；剧本 3 步，第 4 个 turn 走 404 = 失败 turn 形态）────
const mock = await createMockLlm({
  script: [
    { text: 'REPLY-ONE', stopReason: 'stop' },
    { text: 'REPLY-TWO', stopReason: 'stop' },
    { text: 'REPLY-EDITED', stopReason: 'stop' },
  ],
  name: 'edit-resend-probe',
})
writeFileSync(
  join(agentDir, 'models.json'),
  `${JSON.stringify({
    providers: {
      mockllm: {
        name: 'Mock LLM (edit-resend probe)',
        api: 'openai-completions',
        baseUrl: mock.baseUrl,
        apiKey: 'mock-key-not-needed',
        models: [{ id: 'mock-1', name: 'mock-1', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }, null, 2)}\n`,
)
writeFileSync(join(agentDir, 'settings.json'), `${JSON.stringify({ defaultProvider: 'mockllm', defaultModel: 'mock-1', retry: { enabled: false } }, null, 2)}\n`)

// ── 扩展：real = 仓内 host-internals；synthetic = 探针自写 N1 形态 ────────────
let extPath
if (mode === 'real') {
  extPath = join(repo, 'extensions', 'taiji', 'host-internals', 'index.ts')
} else {
  extPath = join(tmp, 'ext-nav-synthetic.js')
  writeFileSync(
    extPath,
    `export default function (pi) {
  const CLOSED = ['taiji:revoked', 'taiji:edited']
  pi.registerCommand('__taiji_nav__', {
    description: 'probe: N1-shaped two-token nav handler',
    handler: async (args, ctx) => {
      process.stderr.write('PROBE_NAV_ARGS ' + JSON.stringify(args) + '\\n')
      const parts = args.trim().split(/\\s+/)
      const entryId = parts[0]
      const label = parts[1] ?? 'taiji:revoked'
      if (!entryId || parts.length > 2 || !CLOSED.includes(label)) {
        throw new Error('probe nav: invalid args')
      }
      await ctx.navigateTree(entryId, { summarize: false, label })
    },
  })
}
`,
  )
}
info('mode', `${mode} ext=${extPath}`)

// ── pi RPC 客户端 ───────────────────────────────────────────────────────────
const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: agentDir,
  PI_CODING_AGENT_SESSION_DIR: sessionsDir,
  TAIJI_AGENT_DATA_DIR: taijiDataDir,
}
function startPi(extraArgs = []) {
  const stderrLog = []
  const child = spawn(
    PI_BIN,
    ['--mode', 'rpc', '--no-extensions', '--approve', '--extension', extPath, '--session-dir', sessionsDir, '--model', 'mockllm/mock-1', '--no-skills', '--no-prompt-templates', ...extraArgs],
    { cwd: projectDir, env, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  const lines = []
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
      try {
        msg = JSON.parse(line)
      } catch {
        lines.push({ type: '<non-json>', line })
        continue
      }
      lines.push(msg)
      if (msg.type === 'response' && pending.has(msg.id)) {
        const { resolve: r } = pending.get(msg.id)
        pending.delete(msg.id)
        r(msg)
      }
    }
  })
  child.stderr.on('data', (c) => stderrLog.push(c.toString('utf8')))
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })))
  return {
    child,
    lines,
    stderrLog,
    exited,
    mark: () => lines.length,
    call(type, payload = {}, timeoutMs = 30000) {
      const id = String(nextId++)
      return new Promise((resolveP, rejectP) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectP(new Error(`rpc timeout: ${type}`))
        }, timeoutMs)
        pending.set(id, {
          resolve: (m) => {
            clearTimeout(timer)
            resolveP(m)
          },
        })
        child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`)
      })
    },
    async waitSettled(fromIndex, timeoutMs = 30000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (lines.slice(fromIndex).some((l) => l.type === 'agent_settled')) return true
        if (child.exitCode !== null) return false
        await new Promise((r) => setTimeout(r, 25))
      }
      return false
    },
    kill() {
      child.kill('SIGTERM')
    },
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const textOf = (e) => {
  const c = e?.message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('')
  return ''
}
const activeChain = (entries, leafId) => {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const ids = []
  let cur = leafId
  while (cur !== null && cur !== undefined) {
    if (!byId.has(cur)) {
      ids.push(`<missing:${cur}>`)
      break
    }
    ids.push(cur)
    cur = byId.get(cur).parentId
  }
  return ids.reverse()
}
const summarize = (entries, leafId) => entries.map((e) => `${e.id}:${e.type}${e.message ? `/${e.message.role}${e.message.stopReason ? `(${e.message.stopReason})` : ''}` : ''}(parent=${e.parentId})`).join(' > ') + ` || leaf=${leafId}`

async function getEntries(pi) {
  const r = await pi.call('get_entries')
  if (!r.success) throw new Error(`get_entries failed: ${r.error}`)
  return r.data
}
function sessionFiles() {
  return existsSync(sessionsDir) ? readdirSync(sessionsDir, { recursive: true }).filter((f) => f.endsWith('.jsonl')).map((f) => join(sessionsDir, f)) : []
}

let pi = null
let fatal = null
try {
  pi = startPi()
  // 等 pi 就绪：get_state 可应答
  let ready = false
  for (let i = 0; i < 200 && !ready; i++) {
    try {
      const r = await pi.call('get_state', {}, 2000)
      ready = !!r.success
    } catch {
      /* 未就绪 */
    }
    if (!ready) await sleep(50)
  }
  check('P0 pi rpc ready', ready, `mode=${mode}`)
  if (!ready) throw new Error('pi not ready')

  // ①② 两个正常 turn
  for (const text of ['ONE-ORIGINAL', 'TWO-ORIGINAL']) {
    const m = pi.mark()
    const r = await pi.call('prompt', { message: text })
    check(`P1 prompt "${text}" response`, r.success && r.data?.disposition === 'started', r)
    const settled = await pi.waitSettled(m)
    check(`P1 prompt "${text}" settled`, settled)
  }
  const files1 = sessionFiles()
  check('P2 single session file after 2 turns', files1.length === 1, files1)
  const file = files1[0]
  const snap1 = readFileSync(file)
  let data = await getEntries(pi)
  const all = data.entries
  const byText = (t) => all.find((e) => e.type === 'message' && textOf(e).includes(t))
  const U1 = byText('ONE-ORIGINAL')
  const U2 = byText('TWO-ORIGINAL')
  info('P2 tree before nav', summarize(all, data.leafId))
  check('P3 E-05 get_entries shape', Array.isArray(data.entries) && typeof data.leafId === 'string', { count: all.length, leafId: data.leafId })
  check('P3 E-23 user appended under current leaf (U2.parentId === A1.id)', U2 && U2.parentId === byText('REPLY-ONE')?.id, { U2: U2?.id, parentId: U2?.parentId })
  // 实测修正：pi 1.0.0 会话首条 user 的 parentId 不是 null，而是前置的 message/system entry（其上游 model_change 才是根）。
  const U1Parent = U1 ? all.find((e) => e.id === U1.parentId) : undefined
  check('P3 first user entry parent is the system message entry (not null)', !!U1Parent && U1Parent.type === 'message' && U1Parent.message.role === 'system', { U1: U1?.id, parentId: U1?.parentId, parentType: U1Parent ? `${U1Parent.type}/${U1Parent.message?.role}` : null })
  const rootEntry = all.find((e) => e.parentId === null)
  info('P3 root entry (parentId null)', rootEntry ? `${rootEntry.id}:${rootEntry.type}` : 'none')
  const expectedLabel = mode === 'real' ? 'taiji:revoked' : 'taiji:edited'
  const navCommand = mode === 'real' ? `/__taiji_nav__ ${U2.id}` : `/__taiji_nav__ ${U2.id} taiji:edited`

  // ③ 回退信令（两参 / 单参）
  const m3 = pi.mark()
  const r3 = await pi.call('prompt', { message: navCommand })
  const extErr3 = pi.lines.slice(m3).filter((l) => l.type === 'extension_error')
  check('P4 E-03/E-07 nav command response = handled', r3.success === true && r3.data?.disposition === 'handled', r3)
  check('P4 nav command produced no extension_error', extErr3.length === 0, extErr3)
  data = await getEntries(pi)
  const L = data.entries.find((e) => e.type === 'label')
  check('P4 E-01 label anchor appended (one label entry)', data.entries.filter((e) => e.type === 'label').length === 1, data.entries.filter((e) => e.type === 'label'))
  check('P4 E-01 leafId === label anchor id', !!L && data.leafId === L.id, { leafId: data.leafId, labelId: L?.id })
  check('P4 E-01 label.parentId === target.parentId (A1)', !!L && L.parentId === U2.parentId, { labelParent: L?.parentId, expected: U2.parentId })
  check('P4 E-01 label.targetId === target user id', !!L && L.targetId === U2.id, { targetId: L?.targetId, expected: U2.id })
  check('P4 label value', !!L && L.label === expectedLabel, L?.label)
  const chainAfterNav = activeChain(data.entries, data.leafId)
  check('P4 active chain excludes U2 after nav', !chainAfterNav.includes(U2.id), chainAfterNav)
  info('P4 tree after nav', summarize(data.entries, data.leafId))

  // ④ 同 id no-op（target === 当前 leaf）
  const r4 = await pi.call('prompt', { message: `/__taiji_nav__ ${data.leafId}` })
  const data4 = await getEntries(pi)
  check('P5 E-01 target === leaf → no-op (entries count unchanged, leafId unchanged)', data4.entries.length === data.entries.length && data4.leafId === data.leafId, { r4, before: data.entries.length, after: data4.entries.length })

  // ⑤ handler 抛错形态
  const badCommand = mode === 'real' ? `/__taiji_nav__ deadbeef` : `/__taiji_nav__ deadbeef taiji:edited`
  const m5 = pi.mark()
  const r5 = await pi.call('prompt', { message: badCommand })
  await sleep(100)
  const extErr5 = pi.lines.slice(m5).filter((l) => l.type === 'extension_error')
  const data5 = await getEntries(pi)
  check('P6 E-03 throwing handler → prompt still resolves success/handled', r5.success === true && r5.data?.disposition === 'handled', r5)
  check('P6 E-03 extension_error emitted with event=command', extErr5.length === 1 && extErr5[0].event === 'command', extErr5)
  check('P6 E-03 tree unchanged after throw', data5.entries.length === data4.entries.length && data5.leafId === data4.leafId)
  if (mode === 'real') {
    const m5c = pi.mark()
    const r5c = await pi.call('prompt', { message: `/__taiji_nav__ ${U2.id} taiji:edited` })
    await sleep(100)
    const extErr5c = pi.lines.slice(m5c).filter((l) => l.type === 'extension_error')
    const data5c = await getEntries(pi)
    const labels5c = data5c.entries.filter((e) => e.type === 'label')
    const newest = labels5c[labels5c.length - 1]
    check('P6c 现行两参 handler + taiji:edited 透传：信令成功、零 extension_error、新增 taiji:edited 锚',
      r5c.success === true && extErr5c.length === 0 && labels5c.length === 2 && newest?.label === 'taiji:edited' && newest?.targetId === U2.id,
      { extErr: extErr5c.map((l) => l.error), labels: labels5c.map((l) => `${l.label}→${l.targetId}`), leaf: data5c.leafId })
  }
  if (mode === 'synthetic') {
    const m5b = pi.mark()
    const r5b = await pi.call('prompt', { message: `/__taiji_nav__ ${U1.id} not-in-closed-set` })
    await sleep(100)
    const extErr5b = pi.lines.slice(m5b).filter((l) => l.type === 'extension_error')
    const data5b = await getEntries(pi)
    check('P6b N1 closed-set violation → handler throws before navigateTree (tree unchanged)', r5b.success === true && extErr5b.length === 1 && data5b.entries.length === data5.entries.length, { extErr5b, count: data5b.entries.length })
  }

  // ⑥ 编辑后重发 → 新 user 挂在锚之下
  const m6 = pi.mark()
  const r6 = await pi.call('prompt', { message: 'EDITED-TEXT' })
  const settled6 = await pi.waitSettled(m6)
  check('P7 edited prompt settled', r6.success && settled6, r6)
  data = await getEntries(pi)
  const U3 = data.entries.find((e) => e.type === 'message' && e.message.role === 'user' && textOf(e).includes('EDITED-TEXT'))
  const A3 = data.entries.find((e) => e.type === 'message' && e.message.role === 'assistant' && textOf(e).includes('REPLY-EDITED'))
  const latestLabel = data.entries.filter((e) => e.type === 'label').at(-1) ?? L
  check('P7 E-23/G04 new user parentId === label anchor id', !!U3 && U3.parentId === latestLabel.id, { U3: U3?.id, parentId: U3?.parentId, labelId: latestLabel.id })
  const chain7 = activeChain(data.entries, data.leafId)
  check('P7/G04 active chain excludes old user U2 and old assistant A2', !chain7.includes(U2.id) && !chain7.includes(byText('REPLY-TWO')?.id), chain7)
  check('P7/G04 active chain includes U1, A1, label, U3, A3', [U1.id, byText('REPLY-ONE')?.id, latestLabel.id, U3?.id, A3?.id].every((id) => chain7.includes(id)), chain7)
  info('P7 tree after resend', summarize(data.entries, data.leafId))

  // ⑦ 模型请求体（E-25 观测面，G01 机制面）
  await sleep(50)
  const reqs = mock.requests
  check('P8 E-25 mock recorded 3 requests', reqs.length === 3, reqs.map((r) => ({ model: r.model, status: r.status, messageCount: r.messageCount })))
  const req2Text = JSON.stringify(reqs[1]?.messages ?? [])
  const req3Text = JSON.stringify(reqs[2]?.messages ?? [])
  check('P8/G01 request #2 (before rewind) carried TWO-ORIGINAL', req2Text.includes('TWO-ORIGINAL'))
  check('P8/G01 request #3 (after rewind+resend) lacks old user text and old assistant reply', !req3Text.includes('TWO-ORIGINAL') && !req3Text.includes('REPLY-TWO'), { messageCount: reqs[2]?.messageCount })
  check('P8/G01 request #3 carries EDITED-TEXT and keeps older history ONE-ORIGINAL', req3Text.includes('EDITED-TEXT') && req3Text.includes('ONE-ORIGINAL'))
  check('P8 label value never enters model request body', !req3Text.includes('taiji:revoked') && !req3Text.includes('taiji:edited'))
  info('P8 request #3 roles', (reqs[2]?.messages ?? []).map((m) => m.role))

  // ⑧ 文件 append-only
  const snap7 = readFileSync(file)
  check('P9/G06 session file count still 1', sessionFiles().length === 1)
  check('P9/G06 byte prefix unchanged (append-only)', snap7.length > snap1.length && snap7.subarray(0, snap1.length).equals(snap1), { before: snap1.length, after: snap7.length })
  const tailEntries = snap7.toString('utf8').trim().split('\n').map((l) => JSON.parse(l))
  const nonHeader = tailEntries.filter((e) => e.type !== 'session')
  check('P9/G06 file tail entry id === in-memory leafId (leaf = 文件尾)', nonHeader[nonHeader.length - 1].id === data.leafId, { tailId: nonHeader[nonHeader.length - 1].id, leafId: data.leafId })

  // ⑨ 失败 turn（剧本耗尽 → mock 404）：leaf 形态（E-32 / Q7）
  const m9 = pi.mark()
  const r9 = await pi.call('prompt', { message: 'THREE-FAIL' })
  const settled9 = await pi.waitSettled(m9)
  await sleep(200)
  data = await getEntries(pi)
  const U4 = data.entries.find((e) => e.type === 'message' && e.message.role === 'user' && textOf(e).includes('THREE-FAIL'))
  const afterU4 = U4 ? data.entries.slice(data.entries.findIndex((e) => e.id === U4.id) + 1).filter((e) => e.type === 'message') : []
  info('P10 failed turn tail', summarize(data.entries.slice(-4), data.leafId))
  info('P10 failed turn response/settled', { r9, settled9, mockStatus: mock.requests.at(-1)?.status, mockError: String(mock.requests.at(-1)?.error ?? '').slice(0, 80) })
  check('P10 E-32 failed turn appended an assistant entry with stopReason=error', afterU4.some((e) => e.message.role === 'assistant' && e.message.stopReason === 'error'), afterU4.map((e) => `${e.message.role}:${e.message.stopReason}`))
  check('P10 E-32 leaf after failed turn is NOT the user entry', !!U4 && data.leafId !== U4.id, { leafId: data.leafId, U4: U4?.id })
  const navU4 = mode === 'real' ? `/__taiji_nav__ ${U4.id}` : `/__taiji_nav__ ${U4.id} taiji:edited`
  const r9b = await pi.call('prompt', { message: navU4 })
  const data9b = await getEntries(pi)
  check('P10 E-32 navigateTree on failed-turn user entry works (leaf moves to its parent, U4 leaves chain)', r9b.success && data9b.leafId !== data.leafId && !activeChain(data9b.entries, data9b.leafId).includes(U4.id), { leafBefore: data.leafId, leafAfter: data9b.leafId })

  // ⑩ 根消息目标：resetLeaf + label(parentId null)
  const r10 = await pi.call('prompt', { message: mode === 'real' ? `/__taiji_nav__ ${U1.id}` : `/__taiji_nav__ ${U1.id} taiji:edited` })
  const data10 = await getEntries(pi)
  const L2 = data10.entries[data10.entries.length - 1]
  check('P11 E-01 first-message target → label anchor with parentId === U1.parentId becomes leaf', r10.success && L2.type === 'label' && L2.parentId === U1.parentId && data10.leafId === L2.id, { L2: { id: L2.id, parentId: L2.parentId, targetId: L2.targetId }, leafId: data10.leafId })
  const chain10 = activeChain(data10.entries, data10.leafId)
  // 首条消息被回退后，链上只剩前置 setup entry（model_change / thinking_level_change / system message）+ label 锚；全部 user/assistant 离开活跃链
  const leftoverMessages = data10.entries.filter((e) => chain10.includes(e.id) && e.type === 'message' && ['user', 'assistant'].includes(e.message.role))
  check('P11 active chain after first-message rewind keeps setup entries + label, drops every user/assistant', chain10[chain10.length - 1] === L2.id && leftoverMessages.length === 0, { chain10 })

  if (mode === 'synthetic') {
    const argsLines = pi.stderrLog.join('').split('\n').filter((l) => l.startsWith('PROBE_NAV_ARGS'))
    info('P-args E-02 raw args received by handler (verbatim remainder after first space)', argsLines.map((l) => JSON.parse(l.slice('PROBE_NAV_ARGS '.length))))
    const trailing = await pi.call('prompt', { message: `/__taiji_nav__ ${data10.leafId} taiji:edited ` })
    await sleep(100)
    const argsTail = pi.stderrLog.join('').split('\n').filter((l) => l.startsWith('PROBE_NAV_ARGS')).at(-1)
    check('P-args E-02 trailing space is NOT trimmed by pi (args verbatim; handler must normalize)', !!argsTail && JSON.parse(argsTail.slice('PROBE_NAV_ARGS '.length)).endsWith(' '), { trailing: argsTail })
    info('P-args trailing-space nav response', trailing)
  }

  // ⑪ 重启重放：新进程 --session <file>，leaf 应 = 文件尾
  const snapBeforeRestart = readFileSync(file)
  pi.kill()
  await Promise.race([pi.exited, sleep(5000)])
  pi = startPi(['--session', file])
  let ready2 = false
  for (let i = 0; i < 200 && !ready2; i++) {
    try {
      const r = await pi.call('get_state', {}, 2000)
      ready2 = !!r.success
    } catch {
      /* 未就绪 */
    }
    if (!ready2) await sleep(50)
  }
  check('P12 restarted pi ready', ready2)
  const data12 = await getEntries(pi)
  const fileNonHeader = snapBeforeRestart.toString('utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type !== 'session')
  const fileTailId = fileNonHeader[fileNonHeader.length - 1].id
  check('P12/G07 replay: leafId === file tail entry id', data12.leafId === fileTailId, { leafId: data12.leafId, fileTailId })
  check('P12/G07 replay: entries === file entries (count)', data12.entries.length === fileNonHeader.length, { rpc: data12.entries.length, file: fileNonHeader.length })
  const chain12 = activeChain(data12.entries, data12.leafId)
  const revived = data12.entries.filter((e) => chain12.includes(e.id) && e.type === 'message' && ['user', 'assistant'].includes(e.message.role))
  check('P12/G07 replay: no user/assistant on active chain after restart (old messages do not revive), chain ends at label', revived.length === 0 && chain12[chain12.length - 1] === fileTailId, chain12)
  await pi.call('prompt', { message: 'AFTER-RESTART' })
  await pi.waitSettled(0)
  await sleep(200)
  const data12b = await getEntries(pi)
  const U5 = data12b.entries.find((e) => e.type === 'message' && e.message.role === 'user' && textOf(e).includes('AFTER-RESTART'))
  check('P12/G07 post-restart prompt appended under replayed leaf (label anchor)', !!U5 && U5.parentId === fileTailId, { U5: U5?.id, parentId: U5?.parentId, fileTailId })
  info('P12 tree after restart + prompt', summarize(data12b.entries.slice(-3), data12b.leafId))
} catch (e) {
  fatal = String(e?.stack ?? e)
  check('P-fatal', false, fatal)
} finally {
  try {
    pi?.kill()
  } catch {
    /* 已退出 */
  }
  await mock.close().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.ok)
process.stdout.write(`\nSUMMARY mode=${mode} total=${results.length} failed=${failed.length}\n`)
process.exit(failed.length === 0 ? 0 : 1)
