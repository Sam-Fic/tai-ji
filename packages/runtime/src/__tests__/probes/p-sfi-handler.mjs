#!/usr/bin/env node
/**
 * p-sfi-handler.mjs — session-free-interconnect 轻量探针（存在性门 / 列表 / 债权父级维度）。
 *
 * 形态（acceptance.md「case 命令形态说明·轻量行」）：tsx 直跑，进程内驱动真
 * SessionManagerHandler + 真 createClaimLedger（notify-claims）；SessionService /
 * SessionDeliveryRegistry / ArchiveService 为内存替身（只存在于本文件内部）；
 * 判据只读对外可观察回执（sendExtensionUiResponse 的 respond JSON / 替身调用记录），
 * 不 mock 内部实现当判据。
 *
 * 数据目录自隔离（D2 环境事实 / fact-check A17）：必须在 import 任何 runtime 模块之前
 * 自建 mkdtemp 数据目录并设 TAIJI_AGENT_DATA_DIR（下方动态 import）——宿主 shell 泄漏
 * TAIJI_AGENT_DATA_DIR=~/.taiji 且无 PACKAGED 位时 getDataDir() 直接 throw
 * （paths.ts C-proc-26 prod 准入检查），不自隔离必红。
 *
 * 检查项注册表（编号 → 函数 → 场景一行；后续枝在同一文件追加 L/C 检查项）：
 *   SFI-E1 → sfiE1  冷会话放行：send（arm 成功 queued true + delivery 被调用）/history 返回消息/status 回扫描态
 *   SFI-E2 → sfiE2  冷会话 abort 显式 not running（不泄 dispatcher 内部文案）；活跃会话 abort 仍 success true
 *   SFI-E3 → sfiE3  已归档 id（两数据源皆无）send/history/abort/delete/archive 统一 not found（send 带 hint）、status not_found；恢复后同 id 放行
 *   SFI-E4 → sfiE4  自指与 R3：发起方作目标 send 放行（claim parentSid=目标，经真 respond 通道证明）；delete/archive 对 spawnSource 'user' 目标放行；status/history 自指放行
 *   SFI-E5 → sfiE5  watch respond 前二次校验两态：目标不在册 → 'exited'；仅磁盘在册 → 快照应答（settled 携 sessionId，无 cancelled 分支）
 *   SFI-E6 → sfiE6  发起方身份不可伪造：watch params 夹带 parentSid → invalid params（封闭单键）；list params 额外字段放行不过滤
 *   SFI-E7 → sfiE7  create 无门回归锁：任意发起方 create 成功，spawnSource:'agent' + parentAgentSessionId=路由上下文；params 伪造不生效
 *
 * 运行：pnpm --filter @taiji/runtime exec tsx src/__tests__/probes/p-sfi-handler.mjs SFI-E1
 * 退出码：0 = 该项 PASS；1 = 该项 FAIL 或编号未知
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ── 数据目录自隔离：先于一切 runtime 模块加载（顶部静态 import 仅 node 内建）──
process.env.TAIJI_AGENT_DATA_DIR = mkdtempSync(join(tmpdir(), 'sfi-probe-'))

// 动态 import（env 就位后才允许触达 runtime 模块图——handler 传递依赖 archive-service
// → @taiji/shared/paths，getDataDir 在调用期读 env）
let runtimeMod = null
async function loadRuntime() {
  if (runtimeMod) return runtimeMod
  const [handlerMod, claimsMod] = await Promise.all([
    import('../../transport/session-manager-handler.js'),
    import('../../services/session/notify-claims.js'),
  ])
  runtimeMod = {
    SessionManagerHandler: handlerMod.SessionManagerHandler,
    deliverRespondTargets: handlerMod.deliverRespondTargets,
    createClaimLedger: claimsMod.createClaimLedger,
  }
  return runtimeMod
}

// ── 断言与报告 ──────────────────────────────────────────────────────────────

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function assertDeepEqual(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  assert(a === b, `${label}: expected ${b}, got ${a}`)
}

/** notifyId（isSessionManagerNotifyId 词形门 sm-+UUID hex）：tag 派生确定性 hex，免随机 */
function notifyId(tag) {
  let hex = ''
  for (let i = 0; i < tag.length; i++) hex += (tag.charCodeAt(i) & 0xff).toString(16).padStart(2, '0')
  hex = (hex + tag.length.toString(16)).replace(/[^0-9a-f]/g, '').padEnd(32, '7').slice(0, 32)
  return `sm-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

// ── 内存替身（只存在于本文件）───────────────────────────────────────────────

/** SessionSummary 形态替身（字段对齐 @taiji/shared SessionSummary 消费面） */
function summary({ id, label, cwd, status, lastActiveAt, spawnSource, parentAgentSessionId, sessionFile }) {
  return {
    id,
    label: label ?? `label-${id}`,
    cwd: cwd ?? `/proj/${id}`,
    status: status ?? 'idle',
    lastActiveAt: lastActiveAt ?? 1000,
    ...(spawnSource !== undefined ? { spawnSource } : {}),
    ...(parentAgentSessionId !== undefined ? { parentAgentSessionId } : {}),
    ...(sessionFile !== undefined ? { sessionFile } : {}),
  }
}

/**
 * SessionService 内存替身：memory = 活跃面（getSummary/getSession），scanGroups =
 * 磁盘扫描面（listPersistedSessions，活数组——用例内 push 即模拟用户恢复），
 * historyBySession = getHistory 数据。calls 记录全部写路径调用（判据 = 调用记录）。
 */
function makeSessionServiceDouble({ memory = new Map(), scanGroups = [], historyBySession = new Map() } = {}) {
  const calls = { create: [], delete: [], abort: [], clearSessionOutcome: [] }
  const svc = {
    create: async (cwd, label, options) => {
      calls.create.push({ cwd, label, options })
      return summary({ id: `s-created-${calls.create.length}`, spawnSource: 'agent', parentAgentSessionId: options?.parentAgentSessionId })
    },
    delete: async (sessionId) => { calls.delete.push(sessionId) },
    abort: async (sessionId, source) => { calls.abort.push({ sessionId, source }) },
    clearSessionOutcome: (sessionId) => { calls.clearSessionOutcome.push(sessionId) },
    getSummary: (sessionId) => memory.get(sessionId),
    getSession: (sessionId) => (memory.has(sessionId) ? { id: sessionId } : undefined),
    listPersistedSessions: () => scanGroups,
    getHistory: async (sessionId) => ({
      messages: historyBySession.get(sessionId) ?? [],
      truncated: false,
      loadedTurns: (historyBySession.get(sessionId) ?? []).length,
      totalTurnsEstimate: (historyBySession.get(sessionId) ?? []).length,
    }),
  }
  return { svc, calls, memory, scanGroups, history: historyBySession }
}

/** SessionDeliveryRegistry 替身：sendChecked/sendDirect 记录调用并受理成功（resolve） */
function makeDeliveryDouble() {
  const calls = { getOrCreateDelivery: [], sendChecked: [], sendDirect: [] }
  const handles = new Map()
  const dbl = {
    getOrCreateDelivery: (sessionId) => {
      calls.getOrCreateDelivery.push(sessionId)
      if (!handles.has(sessionId)) {
        handles.set(sessionId, {
          sendChecked: async (message, opts) => { calls.sendChecked.push({ sessionId, message, opts }) },
        })
      }
      return handles.get(sessionId)
    },
    sendDirect: async (sessionId, prompt) => { calls.sendDirect.push({ sessionId, prompt }) },
  }
  return { dbl, calls }
}

/** sendExtensionUiResponse 替身：记录全部回写调用（判据 = respond JSON + 落点），恒成功 */
function makeRespondDouble() {
  const calls = []
  const fn = (sessionId, requestId, response, method) => {
    calls.push({ sessionId, requestId, response, method })
    return true
  }
  /** 解析 JSON respond 载荷（handler respond() 恒 JSON.stringify + 'select'） */
  const payloads = () =>
    calls
      .filter((c) => c.method === 'select' && typeof c.response === 'string')
      .map((c) => ({ dest: c.sessionId, requestId: c.requestId, body: JSON.parse(c.response) }))
  return { fn, calls, payloads }
}

/** ArchiveService 替身：listArchiveEntries 空簿记 + archive 记录调用（放行侧行为证明用） */
function makeArchiveDouble() {
  const calls = { archive: [] }
  return {
    svc: {
      listArchiveEntries: () => [],
      archive: async (sessionId) => { calls.archive.push(sessionId) },
    },
    calls,
  }
}

/** 单用例装配：真 handler + 真 ledger + 全套替身；返回素材并登记 ledger 供收尾 dispose */
const openLedgers = []
async function assemble(fix = {}) {
  const { SessionManagerHandler, deliverRespondTargets, createClaimLedger } = await loadRuntime()
  const claims = createClaimLedger()
  openLedgers.push(claims)
  const session = makeSessionServiceDouble(fix.session ?? {})
  const delivery = makeDeliveryDouble()
  const respond = makeRespondDouble()
  const archive = fix.archive ? makeArchiveDouble() : null
  const handler = new SessionManagerHandler({
    sessionService: session.svc,
    delivery: delivery.dbl,
    sendExtensionUiResponse: respond.fn,
    broadcastSessionList: () => {},
    claims,
    ...(archive ? { archiveService: archive.svc } : {}),
  })
  return { handler, claims, deliverRespondTargets, session, delivery, respond, archive }
}

/** 最近一次 respond 的 JSON 载荷（本探针每轮 handle 恰一次常规 respond） */
function lastPayload(respond) {
  const all = respond.payloads()
  assert(all.length > 0, 'no respond observed on select channel')
  return all[all.length - 1]
}

// ── 检查项（逐项语义以 acceptance.md 对应行为唯一权威）──────────────────────

/** SFI-E1 冷会话（仅磁盘扫描在册、getSummary 缺失）：send/history/status 放行 */
async function sfiE1() {
  const SID = 's-cold-e1'
  const a = await assemble({
    session: {
      scanGroups: [{ cwd: '/proj/e1', sessions: [summary({ id: SID, status: 'idle', lastActiveAt: 1000 })] }],
      historyBySession: new Map([[SID, [{ role: 'user', content: 'cold hello' }]]]),
    },
  })
  // send 放行：arm 成功（willNotify=true 即 arm 回执）+ queued true + delivery 被调用
  await a.handler.handle('req-e1-send', 'sid-parent-e1', 'send', { sessionId: SID, prompt: 'wake up', notifyId: notifyId('e1') })
  assertDeepEqual(lastPayload(a.respond).body, { queued: true, willNotify: true }, 'send respond')
  assert(a.delivery.calls.getOrCreateDelivery.includes(SID), 'delivery.getOrCreateDelivery not called for cold target')
  assert(a.delivery.calls.sendChecked.some((c) => c.sessionId === SID), 'delivery sendChecked not called for cold target')
  // history 放行返回消息
  await a.handler.handle('req-e1-hist', 'sid-parent-e1', 'history', { sessionId: SID })
  const hist = lastPayload(a.respond).body
  assert(!('error' in hist), `history unexpected error: ${hist.error}`)
  assert(hist.truncated === false, 'history truncated should be false')
  assert(Array.isArray(hist.messages) && hist.messages[0]?.content === 'cold hello', 'history messages missing cold content')
  // status 回扫描态状态而非 not_found
  await a.handler.handle('req-e1-status', 'sid-parent-e1', 'status', { sessionId: SID })
  const st = lastPayload(a.respond).body
  assert(st.status === 'idle' && st.status !== 'not_found', `status should be scanned-state 'idle', got ${st.status}`)
  assert(st.undeliveredResults === 0, 'status undeliveredResults should be 0')
}

/** SFI-E2 冷会话 abort 显式 not running；活跃会话 abort 仍 success true */
async function sfiE2() {
  const COLD = 's-cold-e2'
  const a = await assemble({
    session: { scanGroups: [{ cwd: '/proj/e2', sessions: [summary({ id: COLD, status: 'idle' })] }] },
  })
  await a.handler.handle('req-e2-cold', 'sid-parent-e2', 'abort', { sessionId: COLD })
  // 显式文案，不泄露 dispatcher 内部「Session <id> not found」
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session is not running — nothing to abort' }, 'cold abort respond')
  assert(a.session.calls.abort.length === 0, 'cold abort must not reach sessionService.abort')
  // 活跃会话 abort 仍回 success true
  const b = await assemble({
    session: { memory: new Map([['s-live-e2', summary({ id: 's-live-e2', status: 'active' })]]) },
  })
  await b.handler.handle('req-e2-live', 'sid-parent-e2', 'abort', { sessionId: 's-live-e2' })
  assertDeepEqual(lastPayload(b.respond).body, { success: true }, 'live abort respond')
  assertDeepEqual(b.session.calls.abort, [{ sessionId: 's-live-e2', source: 'agent' }], 'live abort call record')
}

/** SFI-E3 已归档 id 不可寻址（五 action + status not_found）；恢复后同 id 放行 */
async function sfiE3() {
  const SID = 's-arch-e3'
  const a = await assemble({ archive: true }) // 内存与扫描面均无 = 已归档不可寻址形态
  const HINT = 'the id is unknown, deleted, or archived — re-list with list_sessions instead of retrying the same id'
  await a.handler.handle('r1', 'sid-parent-e3', 'send', { sessionId: SID, prompt: 'x', notifyId: notifyId('e3') })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found', hint: HINT }, 'send respond')
  await a.handler.handle('r2', 'sid-parent-e3', 'history', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found' }, 'history respond')
  await a.handler.handle('r3', 'sid-parent-e3', 'abort', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found' }, 'abort respond')
  await a.handler.handle('r4', 'sid-parent-e3', 'delete', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found' }, 'delete respond')
  await a.handler.handle('r5', 'sid-parent-e3', 'archive', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found' }, 'archive respond')
  assert(a.session.calls.delete.length === 0, 'delete must not be called for unregistered target')
  assert(a.archive.calls.archive.length === 0, 'archive must not be called for unregistered target')
  await a.handler.handle('r6', 'sid-parent-e3', 'status', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { status: 'not_found', undeliveredResults: 0 }, 'status respond')
  // 模拟用户恢复（id 回到扫描面）后同一 id 放行
  a.session.scanGroups.push({ cwd: '/proj/e3', sessions: [summary({ id: SID, status: 'idle', lastActiveAt: 500 })] })
  a.session.history.set(SID, [{ role: 'user', content: 'restored' }])
  await a.handler.handle('r7', 'sid-parent-e3', 'history', { sessionId: SID })
  const hist = lastPayload(a.respond).body
  assert(!('error' in hist) && hist.messages[0]?.content === 'restored', 'history after restore should pass')
  await a.handler.handle('r8', 'sid-parent-e3', 'status', { sessionId: SID })
  const st = lastPayload(a.respond).body
  assert(st.status === 'idle' && st.status !== 'not_found', `status after restore should be scanned-state, got ${st.status}`)
}

/** SFI-E4 自指与 R3：发起方作目标放行；delete/archive 对 'user' 会话放行；status/history 自指放行 */
async function sfiE4() {
  const SELF = 's-self-e4'
  const USER = 's-user-e4'
  const a = await assemble({
    archive: true,
    session: {
      memory: new Map([
        [SELF, summary({ id: SELF, status: 'active', spawnSource: 'user' })],
        [USER, summary({ id: USER, status: 'idle', spawnSource: 'user' })],
      ]),
      historyBySession: new Map([[SELF, [{ role: 'user', content: 'self log' }]]]),
    },
  })
  // 自指 send 放行（Q5 响应：放行侧行为证明）
  const nid = notifyId('e4')
  await a.handler.handle('r1', SELF, 'send', { sessionId: SELF, prompt: 'self note', notifyId: nid })
  assertDeepEqual(lastPayload(a.respond).body, { queued: true, willNotify: true }, 'self send respond')
  // claim parentSid = 目标 sessionId 的可观察证明：watch 挂表 → 受理回执（生产 onSettled 锚同款
  // 公开 ledger 调用）→ settle → 经真 deliverRespondTargets + handler.watchRespond 通道落点 =
  // claim.parentSid（应答只回发起方通道）
  await a.handler.handle('w-e4', SELF, 'watch', { notifyId: nid })
  a.claims.markInjected(SELF, nid)
  const batch = a.claims.settle(SELF, 'done')
  a.deliverRespondTargets(a.claims, batch.targets, a.handler.watchRespond)
  const watchCall = a.respond.calls.find((c) => c.requestId === 'w-e4')
  assert(watchCall !== undefined, 'watch respond not delivered')
  assert(watchCall.sessionId === SELF, `claim parentSid (respond destination) should equal target sessionId ${SELF}, got ${watchCall.sessionId}`)
  const watchBody = JSON.parse(watchCall.response)
  assert(watchBody.reason === 'completed' && watchBody.sessionId === SELF, `watch payload should be completed snapshot for ${SELF}, got ${JSON.stringify(watchBody)}`)
  // delete 对 spawnSource 'user' 目标放行并调用 sessionService.delete
  await a.handler.handle('r2', SELF, 'delete', { sessionId: USER })
  assertDeepEqual(lastPayload(a.respond).body, { sessionId: USER, deleted: true }, 'delete user-session respond')
  assert(a.session.calls.delete.includes(USER), 'sessionService.delete not called for user-session target')
  // archive 对 spawnSource 'user' 目标放行并调用 archiveService.archive
  await a.handler.handle('r3', SELF, 'archive', { sessionId: USER })
  assertDeepEqual(lastPayload(a.respond).body, { sessionId: USER, archived: true }, 'archive user-session respond')
  assert(a.archive.calls.archive.includes(USER), 'archiveService.archive not called for user-session target')
  // status / history 对自指放行
  await a.handler.handle('r4', SELF, 'status', { sessionId: SELF })
  const st = lastPayload(a.respond).body
  assert(st.status === 'active' && st.status !== 'not_found', `self status should pass with memory status, got ${st.status}`)
  await a.handler.handle('r5', SELF, 'history', { sessionId: SELF })
  const hist = lastPayload(a.respond).body
  assert(!('error' in hist) && hist.messages[0]?.content === 'self log', 'self history should pass')
}

/** SFI-E5 watch 二次校验两态：不在册 → 'exited'；仅磁盘在册 → 快照应答（无 cancelled 分支） */
async function sfiE5() {
  const PARENT = 'sid-parent-e5'
  // 形态 A：claim 已 fulfilled 且目标内存与磁盘均无 → 'exited'
  const a = await assemble()
  const nidA = notifyId('e5a')
  a.claims.arm({ parentSid: PARENT, notifyId: nidA, kind: 'claim', sessionId: 's-gone-e5' })
  a.claims.markInjected(PARENT, nidA)
  a.claims.settle('s-gone-e5', 'done')
  await a.handler.handle('w-e5a', PARENT, 'watch', { notifyId: nidA })
  assertDeepEqual(lastPayload(a.respond).body, { reason: 'exited', sessionId: 's-gone-e5' }, 'watch respond (target gone)')
  // 形态 B：目标仅磁盘在册 → 快照应答（settled、携 sessionId）；在册目标不回 cancelled
  const b = await assemble({
    session: { scanGroups: [{ cwd: '/proj/e5', sessions: [summary({ id: 's-cold-e5', status: 'idle', lastActiveAt: 300 })] }] },
  })
  const nidB = notifyId('e5b')
  b.claims.arm({ parentSid: PARENT, notifyId: nidB, kind: 'claim', sessionId: 's-cold-e5' })
  b.claims.markInjected(PARENT, nidB)
  b.claims.settle('s-cold-e5', 'done')
  await b.handler.handle('w-e5b', PARENT, 'watch', { notifyId: nidB })
  const body = lastPayload(b.respond).body
  assertDeepEqual(body, { reason: 'completed', sessionId: 's-cold-e5', settleSeq: 1, fulfillsN: 1 }, 'watch respond (scanned target)')
  assert(body.reason !== 'cancelled', 'registered target must not be answered with cancelled (ownership branch removed)')
}

/** SFI-E6 发起方身份不可伪造：watch 封闭单键拒绝；list 额外字段放行不过滤 */
async function sfiE6() {
  const PARENT = 'sid-parent-e6'
  // watch params 夹带 parentSid → invalid params（封闭单键；arm 真 claim 证明拒绝来自 guard 而非 fail-closed）
  const a = await assemble()
  const nid = notifyId('e6')
  a.claims.arm({ parentSid: PARENT, notifyId: nid, kind: 'claim', sessionId: 's6' })
  a.claims.markInjected(PARENT, nid)
  a.claims.settle('s6', 'done')
  await a.handler.handle('w-e6', PARENT, 'watch', { notifyId: nid, parentSid: 'forged-parent' })
  assertDeepEqual(lastPayload(a.respond).body, { error: "invalid params for session-manager action 'watch'" }, 'watch forge respond')
  // list params 携带 parentSessionId 等额外字段 → 放行不报错、不产生过滤（仍列全部会话）
  const b = await assemble({
    session: {
      scanGroups: [
        {
          cwd: '/proj/e6',
          sessions: [
            summary({ id: 's-a-e6', status: 'idle', lastActiveAt: 3000 }),
            summary({ id: 's-b-e6', status: 'idle', lastActiveAt: 2000 }),
            summary({ id: 's-c-e6', status: 'idle', lastActiveAt: 1000 }),
          ],
        },
      ],
    },
  })
  await b.handler.handle('r-list', PARENT, 'list', { limit: 10, offset: 0, parentSessionId: 'forged-parent', spawnSource: 'user' })
  const body = lastPayload(b.respond).body
  assert(!('error' in body), `list with extra fields should pass, got error ${body.error}`)
  assert(body.total === 3 && body.sessions.length === 3, `list should not filter by forged fields, total=${body.total} page=${body.sessions.length}`)
  const ids = body.sessions.map((s) => s.id).sort()
  assertDeepEqual(ids, ['s-a-e6', 's-b-e6', 's-c-e6'], 'list page ids')
}

/** SFI-E7 create 无门回归锁：任意发起方成功；spawnSource/parentAgentSessionId 服务端注入，params 伪造不生效 */
async function sfiE7() {
  const a = await assemble() // 发起方 'sid-any-e7' 无需在册（任意发起方）
  await a.handler.handle('r-e7', 'sid-any-e7', 'create', {
    cwd: '/proj/e7',
    label: 'e7-child',
    parentAgentSessionId: 'sid-forged-e7', // params 伪造位：handler 不读取
  })
  const body = lastPayload(a.respond).body
  assert(!('error' in body), `create should succeed for arbitrary initiator, got error ${body.error}`)
  assert(body.status === 'created', `create respond status should be 'created', got ${body.status}`)
  assert(a.session.calls.create.length === 1, 'sessionService.create should be called exactly once')
  const opts = a.session.calls.create[0].options
  assert(opts.spawnSource === 'agent', `create options.spawnSource should be 'agent', got ${opts.spawnSource}`)
  assert(opts.parentAgentSessionId === 'sid-any-e7', `create options.parentAgentSessionId should be routing-context initiator 'sid-any-e7', got ${opts.parentAgentSessionId}`)
  assert(body.sessionId.startsWith('s-created-'), `create respond sessionId should come from service, got ${body.sessionId}`)
}

// ── 选择器与入口 ────────────────────────────────────────────────────────────

const REGISTRY = {
  'SFI-E1': { fn: sfiE1, scenario: 'cold session pass-through (send/history/status)' },
  'SFI-E2': { fn: sfiE2, scenario: 'cold abort explicit not-running; live abort success' },
  'SFI-E3': { fn: sfiE3, scenario: 'archived id unaddressable; restored id passes' },
  'SFI-E4': { fn: sfiE4, scenario: 'self-target & user-session pass-side proof' },
  'SFI-E5': { fn: sfiE5, scenario: 'watch recheck two states: exited vs snapshot' },
  'SFI-E6': { fn: sfiE6, scenario: 'identity not forgeable: watch closed key; list extra keys ignored' },
  'SFI-E7': { fn: sfiE7, scenario: 'create gate-free regression lock; server-side identity injection' },
}

async function main() {
  const target = process.argv[2]
  const entry = REGISTRY[target]
  if (!entry) {
    console.error(`unknown or missing probe selector: ${target ?? '(none)'} — known: ${Object.keys(REGISTRY).join(', ')}`)
    process.exit(1)
  }
  try {
    await entry.fn()
    console.log(`${target} PASS`)
  } catch (e) {
    console.error(`${target} FAIL — ${e instanceof Error ? e.message : String(e)}`)
    process.exitCode = 1
  } finally {
    while (openLedgers.length > 0) openLedgers.pop().dispose()
  }
}

await main()
