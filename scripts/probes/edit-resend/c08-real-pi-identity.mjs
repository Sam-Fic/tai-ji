#!/usr/bin/env node
/**
 * 攻击探针 C08-PI（card-07 表单契约 / card-08 身份链）：真 pi 1.0.0 + 仓内 host-internals
 * （HEAD 两参 handler）+ 真 EditResendOrchestrator + 真 SessionDeliveryRegistry + 真
 * MessageDispatcher；IPiEngine 以 pi RPC 进程为后端的适配器替代（其余全真实）。
 *
 * 场景：
 *  S1 对照（快乐路径）：target = 末条 user entry（8 位 hex）→ ok、taiji:edited 锚在链、
 *     新 user 挂锚下、模型请求 #3 不含旧消息；新 entry 文本尾附裸标记，locateTarget(u-<uuid>)
 *     命中新 entry（通道 b，真实身份链）。
 *  S2 攻击（非 user 目标）：target = 第一轮 assistant entry → pi navigateTree 走 else 分支
 *     （leaf = 目标自身）→ 树被移动 + label 落盘，编排复核 target-on-chain 回 nav-failed。
 *     断言：reply nav-failed 且 entries 数 +1 且 leaf.parentId === 目标 且末轮离开活跃链。
 *  S3 攻击（label entry 为目标）：target = S1 落下的 label 锚 → 同 S2 形态，编辑轮被带走。
 *  S4 身份链：对编辑后消息（u-<uuid> 通道 b）二次编辑 → ok，二次 label 在链。
 *
 * 数据目录全部 mkdtempSync（PI_CODING_AGENT_DIR / --session-dir / TAIJI_AGENT_DATA_DIR），
 * 不触 ~/.pi 与 ~/.taiji；结束 kill pi 子进程。退出码：发现 = 0（攻击得手按 finding 记录），
 * 装配失败 = 2。
 *
 * 运行（cwd = packages/runtime，tsx 解析 @taiji/shared）：
 *   pnpm --filter @taiji/runtime exec tsx <abs>/c08-real-pi-identity.mjs
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')
const PI_BIN = join(repo, 'apps', 'electron', 'resources', 'pi', 'pi-darwin-arm64')
const runtimeSrc = join(repo, 'packages', 'runtime', 'src')
const { createMockLlm } = await import(join(repo, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'mock-llm.mjs'))
const { EditResendOrchestrator } = await import(pathToFileURL(join(runtimeSrc, 'services', 'session', 'edit-resend-orchestrator.ts')).href)
const { createSessionDeliveryRegistry } = await import(pathToFileURL(join(runtimeSrc, 'services', 'session', 'session-delivery-registry.ts')).href)
const { MessageDispatcher } = await import(pathToFileURL(join(runtimeSrc, 'services', 'session', 'message-dispatcher.ts')).href)
const { locateTarget, readTreeSnapshot } = await import(pathToFileURL(join(runtimeSrc, 'services', 'session', 'session-tree-snapshot.ts')).href)

const SID = 'probe-real-pi-s1'
const results = []
function check(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function info(id, detail) {
  process.stdout.write(`INFO ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

// ── 临时数据目录 ───────────────────────────────────────────────────────────
const tmp = mkdtempSync(join(tmpdir(), 'edit-resend-atk-pi-'))
const agentDir = join(tmp, 'agent'); const sessionsDir = join(tmp, 'sessions'); const projectDir = join(tmp, 'project'); const taijiDataDir = join(tmp, 'taiji-agent-data')
for (const d of [agentDir, sessionsDir, projectDir, taijiDataDir]) mkdirSync(d, { recursive: true })
info('tmp', tmp)

const mock = await createMockLlm({
  script: [
    { text: 'REPLY-ONE', stopReason: 'stop' },
    { text: 'REPLY-TWO', stopReason: 'stop' },
    { text: 'REPLY-EDITED', stopReason: 'stop' },
    { text: 'REPLY-EDITED-2', stopReason: 'stop' },
  ],
  name: 'edit-resend-atk',
})
writeFileSync(join(agentDir, 'models.json'), `${JSON.stringify({
  providers: { mockllm: { name: 'Mock', api: 'openai-completions', baseUrl: mock.baseUrl, apiKey: 'mock-key', models: [{ id: 'mock-1', name: 'mock-1', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } },
}, null, 2)}\n`)
writeFileSync(join(agentDir, 'settings.json'), `${JSON.stringify({ defaultProvider: 'mockllm', defaultModel: 'mock-1', retry: { enabled: false } }, null, 2)}\n`)
const extPath = join(repo, 'extensions', 'taiji', 'host-internals', 'index.ts')

// ── 真 pi RPC 进程 ─────────────────────────────────────────────────────────
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionsDir, TAIJI_AGENT_DATA_DIR: taijiDataDir }
const child = spawn(PI_BIN, ['--mode', 'rpc', '--no-extensions', '--approve', '--extension', extPath, '--session-dir', sessionsDir, '--model', 'mockllm/mock-1', '--no-skills', '--no-prompt-templates'], { cwd: projectDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
const lines = []; const eventListeners = new Set(); const stderrLog = []
let buf = ''; let nextId = 1; const pending = new Map()
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8'); let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    let msg; try { msg = JSON.parse(line) } catch { lines.push({ type: '<non-json>', line }); continue }
    lines.push(msg)
    if (msg.type === 'response' && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg) }
    else if (msg.type !== 'response') { for (const l of eventListeners) { try { l(msg) } catch { /* listener isolation */ } } }
  }
})
child.stderr.on('data', (c) => stderrLog.push(c.toString('utf8')))
const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })))
function rpc(type, payload = {}, timeoutMs = 60000) {
  const id = String(nextId++)
  return new Promise((resolveP, rejectP) => {
    const timer = setTimeout(() => { pending.delete(id); rejectP(new Error(`rpc timeout: ${type}`)) }, timeoutMs)
    pending.set(id, { timer, resolve: (m) => { clearTimeout(timer); resolveP(m) } })
    child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`)
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitSettled(fromIndex, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (lines.slice(fromIndex).some((l) => l.type === 'agent_settled')) return true
    if (child.exitCode !== null) return false
    await sleep(25)
  }
  return false
}
async function getEntriesData() { const r = await rpc('get_entries'); if (!r.success) throw new Error(`get_entries failed: ${JSON.stringify(r)}`); return r.data }
const textOf = (e) => { const c = e?.message?.content; if (typeof c === 'string') return c; if (Array.isArray(c)) return c.map((p) => (typeof p?.text === 'string' ? p.text : '')).join(''); return '' }
const chainOf = (entries, leafId) => { const byId = new Map(entries.map((e) => [e.id, e])); const ids = []; let cur = leafId; while (cur !== null && cur !== undefined) { if (!byId.has(cur)) { ids.push(`<missing:${cur}>`); break }; ids.push(cur); cur = byId.get(cur).parentId } return ids.reverse() }
const summarize = (entries, leafId) => entries.map((e) => `${e.id}:${e.type}${e.message ? `/${e.message.role}` : ''}${e.type === 'label' ? `[${e.label}→${e.targetId}]` : ''}(p=${e.parentId})`).join(' ') + ` || leaf=${leafId}`

// ── IPiEngine 适配器（pi RPC 后端；供 dispatcher / registry / orchestrator 消费）──────
const client = {
  prompt: async (text) => { const r = await rpc('prompt', { message: text }); return { success: r.success, data: r.data, command: 'prompt' } },
  getEntries: async () => { const r = await rpc('get_entries'); return { success: r.success, data: r.data, command: 'get_entries' } },
  getCommands: async () => [{ name: '__taiji_nav__', source: 'extension' }],
  touchActivity: () => {},
  clearQueue: async () => ({ steering: [], followUp: [] }),
  abort: async () => ({}),
  onEvent: (l) => { eventListeners.add(l); return () => eventListeners.delete(l) },
  onExit: () => () => {},
}
const view = { id: SID, cwd: projectDir, label: 'probe', modelId: 'mock-1', createdAt: 1, lastActiveAt: 1, tokenCount: 0, bashRunToken: undefined, occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false } }
const ensureActive = async () => client
const published = []
const messageBus = { publish: (sid, msg) => published.push(msg) }
const svc = { ensureActive, getSessionByClient: () => view, persistSessionOutcome: () => {}, clearSessionOutcome: () => {}, getSession: () => view, removeSessionEntry: () => {}, detachSession: () => {} }
const pm = { getClient: () => client }
const outboxMem = new Map()
const outboxStore = { load: (sid) => outboxMem.get(sid) ?? { pending: [], lastDelivered: null }, save: (sid, state) => { outboxMem.set(sid, state) } }
const registry = createSessionDeliveryRegistry(
  { getSession: (sid) => (sid === SID ? view : undefined), ensureActive, subscribeAgentSettled: () => () => {}, recordWorkspace: () => {}, getMessageBus: () => messageBus, outboxStore },
  { inject: async (_c, text) => ({ text, notices: [] }) },
)
const dispatcher = new MessageDispatcher(svc, pm, { record: () => {} }, messageBus)
dispatcher.setDeliveryRegistry(registry)
const stepLog = []
const realEnd = registry.endRevokeHold.bind(registry)
registry.endRevokeHold = (sid) => { stepLog.push('hold-release'); realEnd(sid) }
const invalidated = []
const orchestrator = new EditResendOrchestrator({
  getSession: (sid) => (sid === SID ? view : undefined),
  ensureActive,
  hasRunningWorkflow: async () => false,
  invalidateDerivedState: (sid) => { stepLog.push('invalidate-records'); invalidated.push(sid) },
  notifyEntryInvalidation: (sid) => { stepLog.push('invalidate-signal'); invalidated.push(sid) },
  registry: () => registry,
  sendSystemCommand: (sid, cmd, req) => dispatcher.sendSystemCommand(sid, cmd, req),
  sendMessage: (sid, content, images, uuid) => dispatcher.sendMessage(sid, content, images, uuid),
})

async function turn(text) { const m = lines.length; const r = await rpc('prompt', { message: text }); const ok = await waitSettled(m); if (!ok) throw new Error(`turn "${text}" not settled: ${JSON.stringify(r)}`) }

let fatal = null
try {
  let ready = false
  for (let i = 0; i < 200 && !ready; i++) { try { const r = await rpc('get_state', {}, 2000); ready = !!r.success } catch { /* 未就绪 */ } if (!ready) await sleep(50) }
  if (!ready) throw new Error('pi rpc not ready')
  check('P0 pi rpc ready + host-internals two-param handler registered', ready)

  await turn('ONE-ORIGINAL'); await turn('TWO-ORIGINAL')
  let data = await getEntriesData()
  const byText = (t, role) => data.entries.find((e) => e.type === 'message' && textOf(e).includes(t) && (!role || e.message.role === role))
  const U2 = byText('TWO-ORIGINAL', 'user'); const A1 = byText('REPLY-ONE', 'assistant'); const A2 = byText('REPLY-TWO', 'assistant')
  info('tree before S1', summarize(data.entries, data.leafId))

  // ── S1 对照：快乐路径 ─────────────────────────────────────────────────────
  const EDIT1 = 'u-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const out1 = await orchestrator.editAndResend(SID, U2.id, 'EDITED-TEXT-ONE', EDIT1)
  // 等内核出站（hold 释放边沿后 prompt）→ pi agent_settled
  // 等 mock 请求数到 3（编辑稿真打到模型）+ agent_settled
  for (let i = 0; i < 400 && mock.requests.length < 3; i++) await sleep(25)
  data = await getEntriesData()
  const L1 = data.entries.find((e) => e.type === 'label' && e.label === 'taiji:edited')
  const chain1 = chainOf(data.entries, data.leafId)
  const U3 = data.entries.find((e) => e.type === 'message' && e.message.role === 'user' && textOf(e).includes('EDITED-TEXT-ONE'))
  const req3 = JSON.stringify(mock.requests[2]?.messages ?? [])
  check('S1-CONTROL ok receipt (runtime-signed messageId)', out1?.ok === true && typeof out1.receipt?.messageId === 'string', out1)
  check('S1-CONTROL label taiji:edited on chain, parent = U2.parent, U2/A2 off chain', !!L1 && chain1.includes(L1.id) && L1.parentId === U2.parentId && !chain1.includes(U2.id) && !chain1.includes(A2.id), { chain: chain1 })
  check('S1-CONTROL new user under label anchor', !!U3 && U3.parentId === L1.id, { U3: U3?.id, parent: U3?.parentId, L1: L1?.id })
  check('S1-CONTROL model request #3 lacks old user/assistant, has edited text', !req3.includes('TWO-ORIGINAL') && !req3.includes('REPLY-TWO') && req3.includes('EDITED-TEXT-ONE'), { n: mock.requests.length })
  check('S1-CONTROL hold released', stepLog.includes('hold-release'))
  const snap1 = await readTreeSnapshot(client)
  const editId1 = out1.receipt?.messageId
  check('S1-IDENTITY new entry text ends with bare delivery marker (runtime-signed id)', !!U3 && typeof editId1 === 'string' && textOf(U3).trimEnd().endsWith(`<!--taiji:msg:${editId1}-->`), { tail: textOf(U3).slice(-70), id: editId1 })
  const loc1 = locateTarget(snap1, editId1)
  check('S1-IDENTITY locateTarget(messageId) → new entry via marker extraction', loc1?.entryId === U3?.id, { located: loc1?.entryId, U3: U3?.id })
  info('tree after S1', summarize(data.entries, data.leafId))

  // ── S3 攻击：label entry（S1 锚，在链上）为目标 ── P-07-2/P-04-03/A-01-06 wave-1 修复后
  // 信令前 role=user 校验拒绝（no-mapping，零信令零树操作）——修复前形态 = nav-failed 但
  // 回退已落盘（+1 label、编辑轮离链）。
  const before3 = data
  view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
  const out3 = await orchestrator.editAndResend(SID, L1.id, 'SHOULD-NEVER-SEND-2', 'u-cccccccc-cccc-4ccc-8ccc-cccccccccccc')
  data = await getEntriesData()
  check('S3-ATTACK reply = no-mapping pre-signal (role guard, no submit)', out3?.ok === false && out3?.error === 'no-mapping' && out3?.reason === 'edit target is not a user message entry', out3)
  check('S3-FINDING tree untouched: zero labels added, leaf unchanged', data.entries.length === before3.entries.length && data.leafId === before3.leafId, { leaf: data.entries.find((e) => e.id === data.leafId) })
  info('tree after S3', summarize(data.entries, data.leafId))

  // ── S2 攻击：非 user 目标（第一轮 assistant entry；此时编辑轮已离链，首轮仍在链）──────
  const before2 = data
  // harness：内核出站经 markDispatchingIfIdle 把 view.occupancy.turn 置 dispatching，生产由事件
  // 解释器在 agent_settled 复位 idle；本适配器无解释器，S2 前显式复位（对照 S1 已 settled）
  view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
  const out2 = await orchestrator.editAndResend(SID, A1.id, 'SHOULD-NEVER-SEND', 'u-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
  data = await getEntriesData()
  const labels2 = data.entries.filter((e) => e.type === 'label')
  const chain2 = chainOf(data.entries, data.leafId)
  const leaf2 = data.entries.find((e) => e.id === data.leafId)
  const treeMutated = data.entries.length !== before2.entries.length || data.leafId !== before2.leafId
  check('S2-ATTACK reply = no-mapping pre-signal (role guard, no submit)', out2?.ok === false && out2?.error === 'no-mapping' && out2?.reason === 'edit target is not a user message entry', out2)
  check('S2-FINDING tree untouched despite non-user target: zero labels, leaf unchanged', !treeMutated, { leaf: leaf2, labels: labels2.length })
  // S1 已合法回退（U2/A2 离链是编辑语义）；本断言 = S2 零改动（链与 before2 逐字节同）
  check('S2-FINDING remaining chain untouched (identical to pre-S2 chain)', JSON.stringify(chain2) === JSON.stringify(chainOf(before2.entries, before2.leafId)), { chain: chain2 })
  const snapBefore2 = { byId: new Map(before2.entries.map((e) => [e.id, { ...e, parentId: typeof e.parentId === 'string' ? e.parentId : null }])), leafId: before2.leafId }
  check('S2-FINDING locateTarget direct channel still returns non-user entry (guard lifted to orchestrator pre-signal check)', (() => { const l = locateTarget(snapBefore2, A1.id); return l?.entryId === A1.id && l?.content === '' })())
  // invalidated 计数 = invalidateDerived ×2 push（records + signal 恒配对）；S1 成功臂恰一次
  // invalidateDerived（= 2），S2/S3 拒绝路径零失效
  check('S2 hold released + zero derived invalidation on rejection path (tree untouched)', stepLog.filter((s) => s === 'hold-release').length >= 2 && invalidated.length === 2, { holds: stepLog.filter((s) => s === 'hold-release').length, invalidated: invalidated.length })
  info('tree after S2', summarize(data.entries, data.leafId))

  // ── S4 身份链：恢复到编辑轮（真 navigateTree 到 A3）后对编辑后消息二次编辑 ──────
  // 先把 leaf 挪回编辑轮末尾（A3），再以 u-<uuid> 通道 b 定位二次编辑
  const A3 = data.entries.find((e) => e.type === 'message' && e.message.role === 'assistant' && textOf(e).includes('REPLY-EDITED'))
  const rBack = await rpc('prompt', { message: `/__taiji_nav__ ${A3.id} taiji:edited` })
  data = await getEntriesData()
  // S2/S3 修复后不再挪 leaf：A3 即当前 leaf → handler navigateTree 同 leaf no-op（E-01），
  // 编辑轮本就在活跃链上，S4 直接对 EDIT1 二次编辑
  check('S4-PREP navigateTree(assistant A3) no-op (leaf already at edited turn; chain includes A3)', rBack.success && chainOf(data.entries, data.leafId).includes(A3.id), { leaf: data.leafId })
  // leaf 现为 A3 之下的 label 锚（编辑轮内容在链上）；二次编辑目标 = 编辑后 user（entry id 直用）
  view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
  const out4 = await orchestrator.editAndResend(SID, U3.id, 'EDITED-TEXT-TWO', 'u-dddddddd-dddd-4ddd-8ddd-dddddddddddd')
  for (let i = 0; i < 400 && mock.requests.length < 4; i++) await sleep(25)
  data = await getEntriesData()
  const chain4 = chainOf(data.entries, data.leafId)
  const U5 = data.entries.find((e) => e.type === 'message' && e.message.role === 'user' && textOf(e).includes('EDITED-TEXT-TWO'))
  check('S4-IDENTITY second edit of edited msg (entry id target) ok', out4?.ok === true && !!U5 && chain4.includes(U5.id) && !chain4.includes(U3.id), { out: out4, chain: chain4 })
  const req4 = JSON.stringify(mock.requests[3]?.messages ?? [])
  check('S4-IDENTITY model request #4 lacks first edited text, has second', !req4.includes('EDITED-TEXT-ONE') && req4.includes('EDITED-TEXT-TWO') && !req4.includes('TWO-ORIGINAL'), { n: mock.requests.length })
  // 旧消息（第一次编辑稿 U3，S4 编辑后已离链）再作为目标 → 信令前活跃链校验拒绝 no-mapping，零树改动
  view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
  const before5 = data
  const out5 = await orchestrator.editAndResend(SID, U3.id, 'EDITED-TEXT-THREE', 'u-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
  data = await getEntriesData()
  check('S5-IDENTITY re-edit of off-chain edited msg rejected pre-signal (not on active chain, zero tree mutation)', out5?.ok === false && out5?.error === 'no-mapping' && out5?.reason === 'target not on active chain' && data.entries.length === before5.entries.length && data.leafId === before5.leafId, { out: out5 })
  const loc5 = locateTarget(await readTreeSnapshot(client), U3.id)
  info('S5 locateTarget(U3.id) after S4 rewind (off-chain)', { located: loc5?.entryId, U3: U3?.id, U5: U5?.id })
  // ── S6 身份链（富消息）：经内核投递 → runtime 签发 messageId，user entry 文本尾
  //    裸 marker 落盘 → locateTarget(messageId) 按 marker 提取命中（识别分支在真 pi 上实际进入）
  view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
  const sent = await dispatcher.sendMessage(SID, 'RICH-MSG-ONE', undefined)
  for (let i = 0; i < 400 && mock.requests.length < 5; i++) await sleep(25)
  data = await getEntriesData()
  const richUser = data.entries.find((e) => e.type === 'message' && e.message.role === 'user' && textOf(e).includes('RICH-MSG-ONE'))
  const richId = sent?.receipt?.messageId
  check('S6-IDENTITY runtime signs messageId + user entry text keeps bare delivery marker at end (single identity carrier)', !!richUser && typeof richId === 'string' && textOf(richUser).trimEnd().endsWith(`<!--taiji:msg:${richId}-->`), { tail: textOf(richUser).slice(-80), id: richId })
  const snap6 = await readTreeSnapshot(client)
  const loc6 = locateTarget(snap6, richId)
  check('S6-IDENTITY locateTarget(messageId) hits rich user via marker extraction', loc6?.entryId === richUser?.id, { located: loc6?.entryId, richUser: richUser?.id })
  // 富消息再编辑：定位 → 回退 → 投递，模型请求 #6 不含 RICH-MSG-ONE
  view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
  const out6 = await orchestrator.editAndResend(SID, richUser.id, 'RICH-EDITED-TWO', 'u-77777777-7777-4777-8777-777777777777')
  for (let i = 0; i < 400 && mock.requests.length < 6; i++) await sleep(25)
  data = await getEntriesData()
  const chain6 = chainOf(data.entries, data.leafId)
  check('S6-IDENTITY rich edit via marker identity ok + old rich entry off chain', out6?.ok === true && !!richUser && !chain6.includes(richUser.id), { out: out6 })
  const req6 = JSON.stringify(mock.requests[5]?.messages ?? [])
  check('S6-IDENTITY model request #6 lacks RICH-MSG-ONE, has RICH-EDITED-TWO', !req6.includes('RICH-MSG-ONE') && req6.includes('RICH-EDITED-TWO'), { n: mock.requests.length })
} catch (e) {
  fatal = e
} finally {
  child.kill('SIGTERM')
  await Promise.race([exited, sleep(3000)])
  if (child.exitCode === null) child.kill('SIGKILL')
  await mock.close?.().catch(() => {})
  rmSync(tmp, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.ok)
console.log(`SUMMARY ${results.length - failed.length}/${results.length} checks true (c08-real-pi-identity)`)
if (fatal) { console.error('[c08-real-pi] fatal:', fatal?.stack ?? fatal); if (stderrLog.length) console.error(stderrLog.join('').slice(-2000)); process.exit(2) }
process.exit(0)
