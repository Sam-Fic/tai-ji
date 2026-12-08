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
 *   SFI-L2 → sfiL2  includeArchived 双向：关 → 归档 id 不在结果且 total 不含；开 → 合并混排（archived true / status 'archived' / lastActiveAt=Date.parse(archivedAt)）+ 同 id 让位扫描面
 *   SFI-L3 → sfiL3  limit/offset 收窄：500→100、0→1、2.9→2、50 原值、缺省 20；offset -5→0、≥total→空页 hasMore false（不报错）
 *   SFI-L4 → sfiL4  search 大小写不敏感命中 label/id/cwd 三字段；空白串不过滤（total=全量）；无匹配 total 0 空页 hasMore false
 *   SFI-L5 → sfiL5  total/hasMore 口径（limit 2 时 total 仍全量 25）+ 同 lastActiveAt 并列按 id 升序（两页拼接无重叠无遗漏）
 *   SFI-L6 → sfiL6  includeArchived true 而 archiveService 缺席 → 显式错误不返回 sessions（不静默降级）
 *   SFI-C2 → sfiC2  父级维度：A、B 各 arm 一笔指向 X 的 claim，B 的 respond 失败孤儿化 → status(X) 由 A 查得 0、由 B 查得 1；list(A)=0、list(B)=1 且与 limit/search 无关
 *   SFI-C3 → sfiC3  settle 提取裁决：'user' 会话有在册债权 + sessionFile 在位 → 助手读文件返回 error → settle respond reason 'failed'（不再 completed）；无在册债权 → null 且不读文件（短路以替身 readOutcome 调用计数证明）
 *
 * 运行：pnpm --filter @taiji/runtime exec tsx src/__tests__/probes/p-sfi-handler.mjs SFI-E1
 * 退出码：0 = 该项 PASS；1 = 该项 FAIL 或编号未知
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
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
    extractSettleOutcomeFor: handlerMod.extractSettleOutcomeFor,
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

/** ArchiveService 替身：listArchiveEntries 返回注入簿记（E 组布尔形态 = 空；L 组传簿记数组）+ archive 记录调用（放行侧行为证明用）。
 *  archiveRoot = 真实临时目录（card-05-4：handler includeArchived 前置校验归档根可读性，替身缺字段会被判不可读而拒列表） */
function makeArchiveDouble(entries = []) {
  const bookkeeping = Array.isArray(entries) ? entries : []
  const calls = { archive: [] }
  return {
    svc: {
      listArchiveEntries: () => bookkeeping,
      archive: async (sessionId) => { calls.archive.push(sessionId) },
      archiveRoot: mkdtempSync(join(tmpdir(), 'sfi-probe-arch-')),
    },
    calls,
  }
}

/** 归档簿记条目替身（ArchiveSummary 消费面：handler list 只读 sessionId/name/cwd/archivedAt 四字段） */
function archiveLedger({ sessionId, name, cwd, archivedAt }) {
  return { sessionId, name, cwd, archivedAt, originalFile: `${sessionId}.jsonl`, rawBytes: 1024 }
}

/** 单用例装配：真 handler + 真 ledger + 全套替身；返回素材并登记 ledger 供收尾 dispose */
const openLedgers = []
async function assemble(fix = {}) {
  const { SessionManagerHandler, deliverRespondTargets, extractSettleOutcomeFor, createClaimLedger } = await loadRuntime()
  const claims = createClaimLedger()
  openLedgers.push(claims)
  const session = makeSessionServiceDouble(fix.session ?? {})
  const delivery = makeDeliveryDouble()
  const respond = makeRespondDouble()
  const archive = fix.archive ? makeArchiveDouble(fix.archive) : null
  const handler = new SessionManagerHandler({
    sessionService: session.svc,
    delivery: delivery.dbl,
    sendExtensionUiResponse: respond.fn,
    broadcastSessionList: () => {},
    claims,
    ...(archive ? { archiveService: archive.svc } : {}),
  })
  return { handler, claims, deliverRespondTargets, extractSettleOutcomeFor, session, delivery, respond, archive }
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
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found', hint: HINT }, 'history respond')
  await a.handler.handle('r3', 'sid-parent-e3', 'abort', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found', hint: HINT }, 'abort respond')
  await a.handler.handle('r4', 'sid-parent-e3', 'delete', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found', hint: HINT }, 'delete respond')
  await a.handler.handle('r5', 'sid-parent-e3', 'archive', { sessionId: SID })
  assertDeepEqual(lastPayload(a.respond).body, { error: 'target session not found', hint: HINT }, 'archive respond')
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

/** SFI-L2 includeArchived 双向：关 → 归档 id 不在结果且 total 不含；开 → 合并混排 + archived 形态 + 同 id 让位扫描面 */
async function sfiL2() {
  const PARENT = 'sid-parent-l2'
  const SCAN_NEW = 's-scan-l2-new'
  const SCAN_OLD = 's-scan-l2-old'
  const ARCH_MID = 's-arch-l2-mid'
  const ARCH_TAIL = 's-arch-l2-tail'
  const ARCH_AT_MID = 4_000
  const ARCH_AT_TAIL = 1_000
  const a = await assemble({
    archive: [
      archiveLedger({ sessionId: ARCH_MID, name: 'arch-mid', cwd: '/proj/l2-old', archivedAt: new Date(ARCH_AT_MID).toISOString() }),
      archiveLedger({ sessionId: ARCH_TAIL, name: 'arch-tail', cwd: '/proj/l2-old', archivedAt: new Date(ARCH_AT_TAIL).toISOString() }),
      // 同 id 让位探针：簿记 id 与扫描面重合且 archivedAt 折算值（9_000）最大——若未让位，
      // 该 id 会以归档形态（lastActiveAt 9_000 / status 'archived'）占据榜首
      archiveLedger({ sessionId: SCAN_NEW, name: 'dup-of-scanned', cwd: '/proj/l2-old', archivedAt: new Date(9_000).toISOString() }),
    ],
    session: {
      scanGroups: [{
        cwd: '/proj/l2',
        sessions: [
          summary({ id: SCAN_NEW, status: 'idle', lastActiveAt: 5_000 }),
          summary({ id: SCAN_OLD, status: 'idle', lastActiveAt: 3_000 }),
        ],
      }],
    },
  })
  // 关（缺省）：归档 id 不在结果且 total 不含
  await a.handler.handle('r-l2-off', PARENT, 'list', {})
  const off = lastPayload(a.respond).body
  assert(!('error' in off), `list with switch off should pass, got ${off.error}`)
  assert(off.total === 2, `switch-off total must exclude archive bookkeeping, expected 2, got ${off.total}`)
  const offIds = off.sessions.map((s) => s.id)
  assert(!offIds.includes(ARCH_MID) && !offIds.includes(ARCH_TAIL), `archived ids must not appear with switch off: ${offIds}`)
  assert(off.sessions.every((s) => s.archived === undefined), 'no archived entries with switch off')
  // 开：合并混排（archivedAt 折算 lastActiveAt 参与全局倒序）+ 同 id 让位
  await a.handler.handle('r-l2-on', PARENT, 'list', { includeArchived: true })
  const on = lastPayload(a.respond).body
  assert(!('error' in on), `list with switch on should pass, got ${on.error}`)
  assert(on.total === 4, `merged total should be 4 (2 scanned + 2 non-dup archived), got ${on.total}`)
  assertDeepEqual(on.sessions.map((s) => s.id), [SCAN_NEW, ARCH_MID, SCAN_OLD, ARCH_TAIL], 'merged order (lastActiveAt desc interleave)')
  const dupEntry = on.sessions[0]
  assert(dupEntry.lastActiveAt === 5_000 && dupEntry.status === 'idle', `duplicate id must yield to scanned entry (not the 9_000 archived ledger), got ${JSON.stringify(dupEntry)}`)
  const mid = on.sessions[1]
  assert(mid.archived === true, `merged archived entry should carry archived true, got ${JSON.stringify(mid)}`)
  assert(mid.status === 'archived', `merged archived entry status should be 'archived', got ${mid.status}`)
  assert(mid.lastActiveAt === Date.parse(new Date(ARCH_AT_MID).toISOString()), 'archived entry lastActiveAt must equal Date.parse(archivedAt)')
  const tail = on.sessions[3]
  assert(tail.archived === true && tail.status === 'archived' && tail.lastActiveAt === Date.parse(new Date(ARCH_AT_TAIL).toISOString()), 'tail archived entry shape')
}

/** SFI-L3 limit/offset 收窄双向：500→100、0→1、2.9→2、50 原值、缺省 20；offset -5→0、≥total→空页 hasMore false（不报错） */
async function sfiL3() {
  const PARENT = 'sid-parent-l3'
  // 105 条扫描面：100 上限收窄需 total > 100 才可观察（500 → 100 而非全量）
  const a = await assemble({
    session: {
      scanGroups: [{
        cwd: '/proj/l3',
        sessions: Array.from({ length: 105 }, (_, i) =>
          summary({ id: `s-l3-${String(i + 1).padStart(3, '0')}`, status: 'idle', lastActiveAt: 300_000 - i })),
      }],
    },
  })
  const pageOf = async (params, label) => {
    await a.handler.handle(`r-l3-${label}`, PARENT, 'list', params)
    const body = lastPayload(a.respond).body
    assert(!('error' in body), `list ${label} should not error, got ${body.error}`)
    return body
  }
  const limit500 = await pageOf({ limit: 500 }, 'limit500')
  assert(limit500.sessions.length === 100, `limit 500 must clamp to 100, got ${limit500.sessions.length}`)
  assert(limit500.hasMore === true, 'limit 500 page (100 of 105) should have hasMore true')
  const limit0 = await pageOf({ limit: 0 }, 'limit0')
  assert(limit0.sessions.length === 1, `limit 0 must clamp to 1, got ${limit0.sessions.length}`)
  const limitFloat = await pageOf({ limit: 2.9 }, 'limit2.9')
  assert(limitFloat.sessions.length === 2, `limit 2.9 must floor to 2, got ${limitFloat.sessions.length}`)
  const limit50 = await pageOf({ limit: 50 }, 'limit50')
  assert(limit50.sessions.length === 50, `limit 50 must stay 50, got ${limit50.sessions.length}`)
  const limitDefault = await pageOf({}, 'default')
  assert(limitDefault.sessions.length === 20, `default limit must be 20, got ${limitDefault.sessions.length}`)
  // offset -5 → 0（与 offset 0 同页）；offset ≥ total → 空页 hasMore false（不报错）
  const offsetNeg = await pageOf({ limit: 10, offset: -5 }, 'offset-5')
  const offsetZero = await pageOf({ limit: 10, offset: 0 }, 'offset0')
  assertDeepEqual(offsetNeg.sessions.map((s) => s.id), offsetZero.sessions.map((s) => s.id), 'offset -5 must clamp to 0 (same page as offset 0)')
  const offsetEq = await pageOf({ limit: 10, offset: 105 }, 'offset105')
  assert(offsetEq.total === 105 && offsetEq.sessions.length === 0 && offsetEq.hasMore === false, `offset === total must give empty page with hasMore false, got ${JSON.stringify({ total: offsetEq.total, len: offsetEq.sessions.length, hasMore: offsetEq.hasMore })}`)
  const offsetGt = await pageOf({ limit: 10, offset: 500 }, 'offset500')
  assert(offsetGt.sessions.length === 0 && offsetGt.hasMore === false, 'offset > total must give empty page with hasMore false')
}

/** SFI-L4 search 大小写不敏感命中 label/id/cwd 三字段；空白串不过滤；无匹配 total 0 空页 hasMore false */
async function sfiL4() {
  const PARENT = 'sid-parent-l4'
  const a = await assemble({
    session: {
      scanGroups: [{
        cwd: '/proj/l4',
        sessions: [
          summary({ id: 's-l4-alpha', label: 'auth-module', cwd: '/proj/core', status: 'idle', lastActiveAt: 5_000 }), // label 命中
          summary({ id: 's-l4-authz', label: 'beta-svc', cwd: '/proj/core', status: 'idle', lastActiveAt: 4_000 }), // id 命中
          summary({ id: 's-l4-gamma', label: 'delta-svc', cwd: '/proj/auth-service', status: 'idle', lastActiveAt: 3_000 }), // cwd 命中
          summary({ id: 's-l4-omega', label: 'nohit', cwd: '/proj/other', status: 'idle', lastActiveAt: 2_000 }), // 不命中
        ],
      }],
    },
  })
  const searchOf = async (search, label) => {
    await a.handler.handle(`r-l4-${label}`, PARENT, 'list', search === undefined ? {} : { search })
    const body = lastPayload(a.respond).body
    assert(!('error' in body), `search ${label} should not error, got ${body.error}`)
    return body
  }
  const upper = await searchOf('AUTH', 'upper')
  assertDeepEqual(upper.sessions.map((s) => s.id), ['s-l4-alpha', 's-l4-authz', 's-l4-gamma'], "search 'AUTH' must hit label/id/cwd case-insensitively")
  assert(upper.total === 3, `search total must be filtered total 3, got ${upper.total}`)
  const lower = await searchOf('auth', 'lower')
  assertDeepEqual(lower.sessions.map((s) => s.id), upper.sessions.map((s) => s.id), 'search must be case-insensitive (lowercase hits same set)')
  const blank = await searchOf('   ', 'blank')
  assert(blank.total === 4 && blank.sessions.length === 4, `whitespace search must not filter (total = full 4), got total ${blank.total} page ${blank.sessions.length}`)
  const none = await searchOf('zzz-no-such', 'none')
  assert(none.total === 0 && none.sessions.length === 0 && none.hasMore === false, `no-match search must give total 0 empty page hasMore false, got ${JSON.stringify(none)}`)
}

/** SFI-L5 total/hasMore 口径与并列稳定序：limit 2 时 total 仍全量 25；同 lastActiveAt 并列按 id 升序；两页拼接无重叠无遗漏 */
async function sfiL5() {
  const PARENT = 'sid-parent-l5'
  // 25 条：3 条并列同 lastActiveAt（输入序非 id 升序），22 条严格递减——期望序不是平凡 id 升序
  const TIE = 1_700_000_000_000
  const tieIds = ['s-l5-21', 's-l5-05', 's-l5-13'] // 并列组（期望序 = id 码元序升序）
  const restIds = Array.from({ length: 25 }, (_, k) => `s-l5-${String(k + 1).padStart(2, '0')}`).filter((id) => !tieIds.includes(id))
  const restSessions = restIds.map((id, k) => summary({ id, status: 'idle', lastActiveAt: TIE - 1_000 - k * 1_000 }))
  const tieSessions = tieIds.map((id) => summary({ id, status: 'idle', lastActiveAt: TIE }))
  // 输入序整体倒置：排序职责在 handler（扫描面按 cwd 分组丢失全局序）
  const a = await assemble({
    session: { scanGroups: [{ cwd: '/proj/l5', sessions: [...tieSessions, ...restSessions].reverse() }] },
  })
  // 期望全量序：并列组按 id 升序在最前，其余按 lastActiveAt 严格倒序（restSessions 已按降序构造）
  const expected = [...tieIds].sort().concat(restSessions.map((s) => s.id))
  const pages = []
  for (let offset = 0; offset < 25; offset += 2) {
    await a.handler.handle(`r-l5-${offset}`, PARENT, 'list', { limit: 2, offset })
    const body = lastPayload(a.respond).body
    assert(!('error' in body), `page offset ${offset} should not error, got ${body.error}`)
    assert(body.total === 25, `total must stay 25 regardless of limit/offset (page size 2), got ${body.total} at offset ${offset}`)
    pages.push(body)
  }
  assert(pages.length === 13, `13 pages of size 2 over 25 entries (last = 1), got ${pages.length}`)
  assert(pages[0].hasMore === true, 'offset 0 → hasMore true')
  assert(pages[0].sessions.length === 2, 'page size must equal limit 2')
  const lastPage = pages[pages.length - 1]
  assert(lastPage.sessions.length === 1 && lastPage.hasMore === false, `offset 24 → 1 entry with hasMore false, got ${JSON.stringify({ len: lastPage.sessions.length, hasMore: lastPage.hasMore })}`)
  const collected = pages.flatMap((p) => p.sessions.map((s) => s.id))
  assert(new Set(collected).size === 25, `two-page concatenation must have no overlap (25 unique), got ${new Set(collected).size}`)
  assertDeepEqual(collected, expected, 'concatenated pages must equal full expected order (no gap)')
  // 并列组跨页边界仍按 id 升序：首页恰为并列组前两条，次页首位恰为并列组末条
  assertDeepEqual(pages[0].sessions.map((s) => s.id), ['s-l5-05', 's-l5-13'], 'tie group page 1 (id ascending)')
  assert(pages[1].sessions[0]?.id === 's-l5-21', 'tie group continues id ascending across page boundary')
}

/** SFI-L6 includeArchived true 而 archiveService 缺席 → 显式错误不返回 sessions（不静默降级成「无归档」假象） */
async function sfiL6() {
  const PARENT = 'sid-parent-l6'
  // 无 archiveService 装配（assemble 缺省）+ 扫描面非空——必须整体报错而非回「无归档」列表
  const a = await assemble({
    session: {
      scanGroups: [{ cwd: '/proj/l6', sessions: [summary({ id: 's-l6-live', status: 'idle', lastActiveAt: 1_000 })] }],
    },
  })
  await a.handler.handle('r-l6', PARENT, 'list', { includeArchived: true })
  const body = lastPayload(a.respond).body
  assertDeepEqual(
    body,
    { error: 'archive service is not available in this runtime — includeArchived requires the taiji desktop runtime with archive wiring' },
    'includeArchived without archiveService must error verbatim',
  )
  assert(!('sessions' in body), 'error respond must not carry sessions (no silent degradation)')
}

/** SFI-C2 父级维度：A、B 各 arm 一笔指向 X 的 claim，B 的 respond 失败孤儿化 → 计数不跨父串数（status 按发起方分桶 / list 按发起方求和） */
async function sfiC2() {
  const X = 's-x-c2'
  const A = 'sid-parent-a-c2'
  const B = 'sid-parent-b-c2'
  const a = await assemble({
    session: { memory: new Map([[X, summary({ id: X, status: 'active' })]]) },
  })
  const nidA = notifyId('c2a')
  const nidB = notifyId('c2b')
  // 多父共管同一目标：A、B 各 arm 一笔指向 X 的 claim（真 arm 入口，同键重复拒绝的不变量旁证）
  assertDeepEqual(a.claims.arm({ parentSid: A, notifyId: nidA, kind: 'claim', sessionId: X }), { ok: true }, 'arm A→X')
  assertDeepEqual(a.claims.arm({ parentSid: B, notifyId: nidB, kind: 'claim', sessionId: X }), { ok: true }, 'arm B→X')
  a.claims.markInjected(A, nidA)
  a.claims.markInjected(B, nidB)
  // 各自 watch 挂表（真 handler 入口——settle 素材带 watchId 才有 respond 通道）
  await a.handler.handle('w-a-c2', A, 'watch', { notifyId: nidA })
  await a.handler.handle('w-b-c2', B, 'watch', { notifyId: nidB })
  const batch = a.claims.settle(X, 'done')
  assert(batch.targets.length === 2, `settle targets should cover both parents, got ${batch.targets.length}`)
  // A 的 respond 写成功、B 的写失败（模拟写失败 → onRespond(false) → B 的记录孤儿化 + (B,X) 桶 +1）
  a.deliverRespondTargets(a.claims, batch.targets, (parentSid) => parentSid !== B)
  // status(X)：由 A 查得 0、由 B 查得 1（不跨父串数）
  await a.handler.handle('st-a-c2', A, 'status', { sessionId: X })
  assertDeepEqual(lastPayload(a.respond).body, { status: 'active', undeliveredResults: 0 }, 'status(X) queried by A')
  await a.handler.handle('st-b-c2', B, 'status', { sessionId: X })
  assertDeepEqual(lastPayload(a.respond).body, { status: 'active', undeliveredResults: 1 }, 'status(X) queried by B')
  // list：A 恒 0、B 恒 1，且与 limit/offset/search 参数无关
  const navVariants = [{}, { limit: 1, offset: 0 }, { limit: 5, search: 'zzz-no-match' }]
  for (const [parent, expected] of [[A, 0], [B, 1]]) {
    for (const [vi, params] of navVariants.entries()) {
      await a.handler.handle(`li-${parent}-${vi}`, parent, 'list', params)
      const body = lastPayload(a.respond).body
      assert(!('error' in body), `list ${JSON.stringify(params)} by ${parent} should pass, got ${body.error}`)
      assert(body.undeliveredResults === expected, `list undeliveredResults by ${parent} must be ${expected} regardless of nav params ${JSON.stringify(params)}, got ${body.undeliveredResults}`)
    }
  }
}

/** SFI-C3 settle 提取裁决：在册债权 + sessionFile 在位（真实可读文件）→ 读文件返回 error → settle respond 'failed'（不再 completed）；无在册债权 → null 且不读文件（短路）。
 *  sessionFile 必须是真实存在的常规文件：card-05-1/DR2-1 修复后，stat 缺失/损坏依据在探测段就 fail-visible，不进 readOutcome——
 *  要验证「在册债权 → 读 outcome」主路径，文件需真实在盘且尾行 JSON 合法。 */
async function sfiC3() {
  const U = 's-user-c3' // spawnSource 'user' 的目标（旧 spawnSource 判据下不读 outcome → completed 谎报；新判据按在册债权读）
  const PARENT = 'sid-parent-c3'
  const c3dir = mkdtempSync(join(tmpdir(), 'sfi-probe-c3-'))
  const sessionFile = join(c3dir, 'fake.jsonl')
  writeFileSync(sessionFile, '{"type":"user","text":"seed"}\n')
  const a = await assemble({
    session: { memory: new Map([[U, summary({ id: U, status: 'idle', spawnSource: 'user', sessionFile })]]) },
  })
  const nid = notifyId('c3')
  assertDeepEqual(a.claims.arm({ parentSid: PARENT, notifyId: nid, kind: 'claim', sessionId: U }), { ok: true }, 'arm')
  a.claims.markInjected(PARENT, nid)
  await a.handler.handle('w-c3', PARENT, 'watch', { notifyId: nid })
  // 形态 A：在册债权 + sessionFile 在位 → 助手读文件返回 error；settle 后 respond reason 'failed'
  const readCalls = []
  const outcome = a.extractSettleOutcomeFor(a.claims, U, a.session.memory.get(U), (p) => {
    readCalls.push(p)
    return 'error'
  })
  assert(outcome === 'error', `adjudicated outcome should be 'error', got ${outcome}`)
  assertDeepEqual(readCalls, [sessionFile], 'readOutcome called exactly once with summary.sessionFile')
  const batch = a.claims.settle(U, outcome)
  assert(batch.targets.length === 1, `settled target should exist, got ${batch.targets.length}`)
  a.deliverRespondTargets(a.claims, batch.targets, a.handler.watchRespond)
  assertDeepEqual(
    lastPayload(a.respond).body,
    { reason: 'failed', sessionId: U, settleSeq: 1, fulfillsN: 1 },
    'settle respond reason must be failed (error outcome adjudicated from claims, not completed)',
  )
  // 形态 B：无在册债权的会话 → 助手返回 null 且不读文件（短路保持；sessionFile 在位也不读）
  const noClaim = summary({ id: 's-noclaim-c3', status: 'idle', spawnSource: 'user', sessionFile })
  const readCallsB = []
  const outcomeB = a.extractSettleOutcomeFor(a.claims, 's-noclaim-c3', noClaim, (p) => {
    readCallsB.push(p)
    return 'done'
  })
  assert(outcomeB === null, `no-claim outcome should be null, got ${outcomeB}`)
  assertDeepEqual(readCallsB, [], 'short-circuit: readOutcome must not be called without registered claims')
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
  'SFI-L2': { fn: sfiL2, scenario: 'includeArchived both directions: off excludes, on merges with id yield and archivedAt fold' },
  'SFI-L3': { fn: sfiL3, scenario: 'limit/offset clamping: 500→100, 0→1, 2.9→2, 50 as-is, default 20; offset -5→0, >=total empty page' },
  'SFI-L4': { fn: sfiL4, scenario: 'search case-insensitive over label/id/cwd; blank no filter; no match total 0' },
  'SFI-L5': { fn: sfiL5, scenario: 'total/hasMore semantics with limit 2 + tie-stable order (paged concat exact)' },
  'SFI-L6': { fn: sfiL6, scenario: 'includeArchived without archiveService → explicit error, no sessions' },
  'SFI-C2': { fn: sfiC2, scenario: 'parent-dim undelivered counting: A/B each arm a claim on X, B orphaned on respond failure — status(X) 0 by A / 1 by B; list per-parent, invariant to limit/search' },
  'SFI-C3': { fn: sfiC3, scenario: 'settle outcome adjudication: registered claims + sessionFile → read outcome (error → respond failed); no claims → null without reading (short-circuit proven by readOutcome call log)' },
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
