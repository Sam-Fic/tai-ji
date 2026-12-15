#!/usr/bin/env node
/**
 * p-uds-delivery.mjs — unified-delivery-semantics（投递语义统一）波 1 轻量验收探针。
 *
 * 形态（docs/acceptance.md「case 命令形态说明·轻量行」）：tsx 直跑；进程内驱动**真**
 * SessionDeliveryRegistry + 真 DeliveryStore（disk-store 落 mkdtemp 临时目录）+ 真
 * ClaimLedger；pi client / session view 为内存替身。判据只读对外可观察结果（投递回执、
 * 磁盘 JSONL 行、message.error 广播、prompt / sendCustomMessage 调用），不 mock 内部
 * 实现当判据。
 *
 * 数据目录自隔离（C-proc-26）：import 任何 runtime 模块之前自建 mkdtemp 并设
 * TAIJI_AGENT_DATA_DIR——宿主 shell 泄漏 prod 目录时 getDataDir() 会直接 throw。
 *
 * 检查项注册表（编号 → 场景一行；一条命令跑一项，逐项打印 `UDS-<编号> PASS/FAIL`，
 * 任一 FAIL 退出码非 0）：
 *   UDS-T4  早 ack 窗口：磁盘有终局行、会话记录无该文本 → 触发重放补投恰好一次；再触发不再补
 *   UDS-T6  会话记录读取失败（IO/权限）：锁箱 + 上报原因与恢复动作（不补投）；读恢复即解锁
 *   UDS-T8  id 差集对账：同目标 2 条记录、会话记录只命中 1 条 → 只补投缺失的 1 条
 *   UDS-T9  registry 侧重放过滤（跨会话早 ack）：custom 记录有终局、会话记录无该
 *           deliveryId → 不被终局行蒙住，补投；重启后记录命中 → 只销账不重投
 *   UDS-T10 重放单飞：并发触发两次 replayDeliveries(同一 target) → 总补投 = 缺失条数（不翻倍）
 *   UDS-T11 补投终止条件：append 持续失败，同进程连续触发 3 次 → 只补 1 次；重启后再补 1 次
 *   UDS-D3  Claim 注入时机：排队期间触发无关 settle 不兑现 armed；执行派发（prompt 受理）后才 injected
 *   UDS-D4  投递记录损坏：承诺行旁插乱码 → corruptLines > 0 → 隔离归档（.corrupt）+ 完好部分照常重放（D4 v2，不静默不永久停摆；隔离不可用 → 保守上报不重投）
 *   UDS-D6  失败日志脱敏：失败一次 → 日志含 id + len + 前 32 字，不含正文全文
 *   UDS-D8  persist 失败不产生假受理：persist 抛错 → 受理被拒（无队列行、无假「已受理」）
 *   UDS-D9  出站首败留队 + 显式上报；重启后重放接管补投
 *   UDS-D10 断连未知：回排队 + 上报「未知」（不标失败）；会话记录裁决补投
 *   UDS-D2 status 是投影：真 SubagentRecordStore 写点逐点核对（缓存值 == 事件流派生值）；
 *           构造 events/record 不一致 → 一致性检查报红（ok=false / 断言抛错）
 *   UDS-D5 结果可重建：多轮执行（真轮终物化）后 archive 写出父会话 settled entry——
 *           rebuildResult() 与该 entry 的 result 逐字相等（非末条，全部轮次拼接）
 *   UDS-B1 旧 delivery-outbox/ 启动 rename；旧目录一版兼容读（旧记录可读）；新写入只
 *           落 delivery-records/（含新旧目录并存时的兼容读形态）
 *   UDS-B2 旧 {"t":"ack"} 行读为终局且带 legacy 标记；新写只写 {"t":"settled",...}
 *   UDS-R1 message_manage pending 层撤回：排队承诺 revoke → api §2 回执 + 投递记录
 *           终局 + 耐久 discard 行 + 会话记录从未出现该文本（重放/放行双触不复活）
 *   UDS-R2 message_manage pending 层编辑耐久：未落会话记录时 edit → 磁盘记录同 id
 *           覆盖（rev 生效）；重启（新 registry 同磁盘文件）回放出**新** payload，id 不变
 *   UDS-R3 message_manage landed 层撤回（真 RevokeOrchestrator + pi 树内存仿真）：
 *           api §2 回执同形（原文 raw 含标记）；leaf 移到目标父节点；目标及其后
 *           离开活跃链；文件仍完整
 *   UDS-R4 能力不足显式声明：无导航命令通道（getCommands 无 __taiji_nav__）→
 *           {unsupported:"tree-navigation"}；零 nav 信令、零“追加忽略句”假装成功
 *   UDS-R5 rewind 前置：目标在跑（occupancy dispatching）→ {revoked:false,
 *           error:"busy"}；零 nav 信令零树操作（不杀在途执行）
 *   UDS-C1 C 档拆解（波 7）：类型面解体（ExecutionRecord 退役不设别名；
 *           SubagentSession 导出；SubagentExecutionStatus 值域 running|idle 保留）、
 *           角色标记跨包往返（core 写点 → runtime readAgentBinding 读回）、真
 *           SubagentRecordStore transition 写点驱动（顶层/嵌套父会话供源）、rebuildResult
 *           旧名在场、tsc --noEmit 绿
 *   UDS-C2 C 档静态门禁：subagent-core/src 全扫（排除 index/alias 文件名）零
 *           ExecutionRecord 字面（与 acceptance C2 grep 同语义）
 *
 * 运行：env -u TAIJI_PI_HOLDER_SOCKET pnpm --filter @taiji/runtime exec tsx src/__tests__/probes/p-uds-delivery.mjs UDS-T4
 * 退出码：0 = 该项 PASS；1 = 该项 FAIL 或编号未知
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// ── 数据目录自隔离：先于一切 runtime 模块加载（顶部静态 import 仅 node 内建）──
process.env.TAIJI_AGENT_DATA_DIR = mkdtempSync(join(tmpdir(), 'uds-probe-'))

const WORK_ROOT = mkdtempSync(join(tmpdir(), 'uds-probe-work-'))

let MOD = null
async function load() {
  if (MOD) return MOD
  const [regMod, claimsMod, sdMod, epMod, interpreterMod, coreMod, roMod, msMod] = await Promise.all([
    import('../../services/session/session-delivery-registry.js'),
    import('../../services/session/notify-claims.js'),
    import('@zhushanwen/session-delivery'),
    import('@zhushanwen/extension-protocol'),
    import('../../services/session/event-interpreter.js'),
    import('@zhushanwen/subagent-core'),
    import('../../services/session/revoke-orchestrator.js'),
    import('../../services/session/message-manage-service.js'),
  ])
  MOD = {
    createSessionDeliveryRegistry: regMod.createSessionDeliveryRegistry,
    createDiskDeliveryStoreForSession: regMod.createDiskDeliveryStoreForSession,
    createClaimLedger: claimsMod.createClaimLedger,
    createDiskDeliveryStore: sdMod.createDiskDeliveryStore,
    DeliveryPersistFailedError: sdMod.DeliveryPersistFailedError,
    CROSS_SEND_TYPE: epMod.SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
    applySessionOccupancyTransition: interpreterMod.applySessionOccupancyTransition,
    // D2/D5：真 subagent-core 写点与派生函数（不走 runtime 中转层）。
    SubagentRecordStore: coreMod.SubagentRecordStore,
    parseRecordEventFileLine: coreMod.parseRecordEventFileLine,
    deriveSubagentStatusFromEvents: coreMod.deriveSubagentStatusFromEvents,
    checkSubagentStatusProjection: coreMod.checkSubagentStatusProjection,
    assertStatusProjection: coreMod.assertStatusProjection,
    getFullText: coreMod.getFullText,
    rebuildResult: coreMod.rebuildResult,
    // 波 6（E 档）：真撤回编排 + message_manage 统一编排入口
    RevokeOrchestrator: roMod.RevokeOrchestrator,
    createMessageManageService: msMod.createMessageManageService,
  }
  // 波 7（C 档）：角色标记跨包往返的 runtime 读侧 + record 写面派生纯函数。
  const [sfiMod] = await Promise.all([import('../../infra/pi/session-file-utils.js')])
  MOD.readAgentBinding = sfiMod.readAgentBinding
  MOD.writeSubagentRoleBinding = coreMod.writeSubagentRoleBinding
  MOD.parentAgentSessionIdOf = coreMod.parentAgentSessionIdOf
  MOD.sessionIdOfPiSessionFile = coreMod.sessionIdOfPiSessionFile
  MOD.INITIAL_RECORD_EVENT_FOLD_STATE = coreMod.INITIAL_RECORD_EVENT_FOLD_STATE
  MOD.foldRecordEvents = coreMod.foldRecordEvents
  return MOD
}

// ── 断言 / 报告 ─────────────────────────────────────────────────────────────

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function assertEqual(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  assert(a === b, `${label}: expected ${b}, got ${a}`)
}

// ── 内存替身（只存在于本文件）────────────────────────────────────────────────

/** mock session view（occupancy 与 IManagedSessionView 结构兼容）。 */
function makeView(overrides = {}) {
  return {
    id: 's1',
    cwd: WORK_ROOT,
    label: 'probe',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
    ...overrides,
  }
}

/** 逐帧推进微任务队列（投递链各 await 段落地）。 */
async function flush(rounds = 40) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

function recordsDir(sessionTag) {
  return join(WORK_ROOT, `records-${sessionTag}`)
}

function recordsFile(sessionTag) {
  return join(recordsDir(sessionTag), `${sessionTag}.jsonl`)
}

function makeStore(sessionTag) {
  const { createDiskDeliveryStore } = MOD
  const dir = recordsDir(sessionTag)
  mkdirSync(dir, { recursive: true })
  return createDiskDeliveryStore({
    fs: { existsSync, mkdirSync, readFileSync, appendFileSync },
    dir,
    file: recordsFile(sessionTag),
    log: () => {},
  })
}

/**
 * 真 registry + 内存替身 client / view。
 * @param {{store?: unknown, getEntries?: () => unknown, promptError?: Error, claims?: unknown}} opts
 */
function makeHarness(opts = {}) {
  const view = makeView(opts.view)
  const published = []
  const promptCalls = []
  const customCalls = []
  const settledCbs = []
  const eventListeners = []
  let promptError = opts.promptError

  const client = {
    prompt: async (text, images, behavior) => {
      promptCalls.push([text, images, behavior])
      if (promptError) throw promptError
      return {}
    },
    getEntries: async () => {
      if (opts.getEntries) return await opts.getEntries()
      return { data: { entries: opts.transcript ?? [] } }
    },
    getCommands: async () => [{ name: '__taiji_cross_session_send__', source: 'extension' }],
    sendCustomMessage: async (payload) => {
      customCalls.push(payload)
      return { data: { disposition: 'handled' } }
    },
    clearQueue: async () => ({ steering: [], followUp: [] }),
    onEvent: (cb) => {
      eventListeners.push(cb)
      return () => {
        const i = eventListeners.indexOf(cb)
        if (i >= 0) eventListeners.splice(i, 1)
      }
    },
  }

  const injector = { inject: async (_client, text) => ({ text, notices: [] }) }

  const deps = {
    getSession: (sid) => (sid === view.id ? view : undefined),
    ensureActive: async () => client,
    subscribeAgentSettled: (cb) => {
      settledCbs.push(cb)
      return () => {}
    },
    recordWorkspace: () => {},
    getMessageBus: () => ({ publish: (_sid, msg) => published.push(msg) }),
    ...(opts.store !== undefined ? { createDeliveryStore: () => opts.store } : {}),
    ...(opts.claims !== undefined
      ? {
          onDispatchAccepted: (_sid, msg) => {
            const notifyId = typeof msg.meta?.notifyId === 'string' ? msg.meta.notifyId : undefined
            const parentSid = typeof msg.meta?.parentSid === 'string' ? msg.meta.parentSid : undefined
            if (notifyId === undefined || parentSid === undefined) return
            opts.claims.markInjected(parentSid, notifyId)
          },
          onSettledMessage: (sid, msg, outcome) => {
            // 生产组合根只透传上报面（D3/D9）：这里不消费
            void sid
            void msg
            void outcome
          },
        }
      : {}),
  }

  const registry = MOD.createSessionDeliveryRegistry(deps, injector)

  const emitSettled = (sid = view.id) => {
    for (const cb of [...settledCbs]) cb(sid)
  }
  const userMessageEnd = (text) => {
    for (const cb of [...eventListeners]) {
      cb({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } })
    }
  }
  const setPromptError = (err) => {
    promptError = err
  }
  return { registry, deps, view, client, published, promptCalls, customCalls, emitSettled, userMessageEnd, setPromptError }
}

/**
 * 附着（生产形态）：reconcile('pi-restored') 是重放的唯一生产触发点——它经
 * clientForAttachedTrigger 拿到 pi 句柄（rt.client）后尾接 replayDeliveries。
 * 未附着时重放按 T5「目标未挂载」直接 return（不报错），探针必须先附着再谈补投。
 */
async function attach(h, sid = 's1') {
  await h.registry.reconcile(sid, 'pi-restored')
  await flush()
}

// ── 磁盘行构造 ──────────────────────────────────────────────────────────────

/**
 * 探针内置 id 空间：投递身份必须是合法 uuid 形态（MSG_ID_TAG_RE 身份段 = uuid 或
 * `m-<base36>-<seq>` 收养形态）——随意构造 'u-t4-record' 会让裸标记不被识别，
 * 拆段/判重全部退化为「无 id」形态（判据失真）。
 */
function uid(seq) {
  const hex = seq.toString(16).padStart(8, '0')
  // 身份段形态 = 8-4-4-4-12（MSG_ID_UUID_SEGMENT 严格形态，最后一段 12 位）
  return `u-${hex}-0000-4000-8000-${hex}${hex.slice(0, 4)}`
}

/** 出站裸标记（与 registry withDeliveryMarker 同形：正文 + 换行 + 标记）。 */
function markerOf(id) {
  return `<!--taiji:msg:${id.replace(/^u-/, '')}-->`
}

/** 内核 persist 的文本记录形态：payload.content 含裸标记（受理时已拼，不是纯正文）。 */
function textRecord(id, content, extra = {}) {
  return {
    id,
    lane: 'direct',
    payload: { kind: 'text', content: `${content}\n${markerOf(id)}` },
    intent: 'after-run',
    recordedAt: Date.now(),
    receiptAnchor: 'marker',
    ...extra,
  }
}

function customRecord(id, content) {
  return {
    id,
    lane: 'direct',
    payload: {
      kind: 'custom',
      content,
      customType: MOD.CROSS_SEND_TYPE,
      details: { schemaVersion: 1, kind: 'agent-cross-session-send', sourceSessionId: 'parent', deliveryId: id },
    },
    intent: 'after-run',
    recordedAt: Date.now(),
    receiptAnchor: 'details-id',
  }
}

/** transcript user entry（文本标记扫描口径）。 */
function userEntry(text) {
  return { type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }
}

/** transcript custom_message entry（details.deliveryId 判重口径）。 */
function customEntry(deliveryId) {
  return {
    type: 'custom_message',
    customType: MOD.CROSS_SEND_TYPE,
    details: { schemaVersion: 1, kind: 'agent-cross-session-send', sourceSessionId: 'parent', deliveryId },
    content: `cross-send ${deliveryId}`,
  }
}

// ── 检查项 ──────────────────────────────────────────────────────────────────

/** UDS-T4：早 ack 窗口（磁盘有终局、会话记录无文本）→ 补投一次；连续触发不再补。 */
async function udsT4() {
  const store = makeStore('t4')
  store.persist(textRecord(uid(0x4), '早确认窗口正文'))
  store.ack(uid(0x4)) // 终局行（早 ack：受理回执已落，transcript 无该文本）
  const h = makeHarness({ store })
  h.registry.getOrCreateDelivery('s1')

  await attach(h) // 生产触发点：pi-restored 对账尾接重放
  assertEqual(h.promptCalls.length, 1, '早 ack 窗口应补投恰好一次')
  assert(h.promptCalls[0][0].includes('早确认窗口正文'), '补投文本 = 原正文')

  await h.registry.replayDeliveries('s1')
  await flush()
  assertEqual(h.promptCalls.length, 1, '同进程再触发不再补投（终止条件）')
}

/** UDS-T6：会话记录读取失败 → 锁箱 + 上报（不补投）；读恢复即解锁。 */
async function udsT6() {
  const store = makeStore('t6')
  store.persist(textRecord(uid(0x6), '读失败期间的消息'))
  let failRead = true
  const h = makeHarness({
    store,
    getEntries: async () => {
      if (failRead) throw new Error('EACCES: permission denied, open session.jsonl')
      return { data: { entries: [] } }
    },
  })
  h.registry.getOrCreateDelivery('s1')

  await attach(h)
  assertEqual(h.promptCalls.length, 0, '读取失败时不得补投（锁箱）')
  const lockErr = h.published.find((m) => m.type === 'message.error')
  assert(lockErr !== undefined, '读取失败必须上报（不静默）')
  assert(lockErr.payload.message.includes('会话记录读取失败'), '上报原因')
  assert(lockErr.payload.message.includes('恢复动作'), '上报恢复动作')

  // 锁箱生效：后续投递被拒（不盲投）
  h.registry.submit('s1', { content: '锁定期新消息', clientUuid: uid(0x60) })
  await flush()
  assertEqual(h.promptCalls.length, 0, '锁箱期间投递拒绝，不触达 pi')

  // 事实驱动解锁：读取恢复 + 重放即解锁
  failRead = false
  await h.registry.replayDeliveries('s1')
  await flush()
  h.registry.submit('s1', { content: '解锁后新消息', clientUuid: uid(0x61) })
  await flush()
  assert(
    h.promptCalls.some(([text]) => text.includes('解锁后新消息')),
    '读取恢复后投递放行',
  )
}

/** UDS-T8：id 差集对账——2 条记录、会话记录只命中 1 条 → 只补缺失的 1 条。 */
async function udsT8() {
  const store = makeStore('t8')
  store.persist(textRecord(uid(0x8a), '第一条正文', { receiptAnchor: 'marker' }))
  store.persist(textRecord(uid(0x8b), '第二条正文', { receiptAnchor: 'marker' }))
  // 会话记录里只有 A（裸标记命中）：A 判已送达销账，B 补投
  const A = uid(0x8a)
  const h = makeHarness({
    store,
    transcript: [userEntry(textRecord(A, '第一条正文').payload.content)],
  })
  h.registry.getOrCreateDelivery('s1')
  await attach(h)

  assertEqual(
    h.promptCalls.length,
    1,
    `只补投缺失的那条（id 差集）；实际投递：${JSON.stringify(h.promptCalls.map(([t]) => String(t).slice(0, 48)))}`,
  )
  assert(h.promptCalls[0][0].includes('第二条正文'), '补投的是 B')
  const all = store.loadAll()
  assert(all.okIds.includes(uid(0x8a)), '命中条目标 ok（已证实销账）')
  assert(!all.okIds.includes(uid(0x8b)), '缺失条目未标 ok')

  await h.registry.replayDeliveries('s1')
  await flush()
  assertEqual(h.promptCalls.length, 1, '补后两条全命中：不再补投')
}

/** UDS-T9：registry 侧重放过滤（跨会话早 ack）——未被终局行蒙住；重启后命中只销账。 */
async function udsT9() {
  const store = makeStore('t9')
  store.persist(customRecord(uid(0x9), '跨会话早确认正文'))
  store.ack(uid(0x9)) // 终局行在盘（loadUndelivered 会跳过它）
  const h = makeHarness({ store })
  h.registry.getOrCreateDelivery('s1')

  await attach(h)
  assertEqual(h.customCalls.length, 1, '有终局但会话记录无 deliveryId → 必须补投（不被终局行蒙住）')
  assert(h.customCalls[0].content.includes('跨会话早确认正文'), '补投内容 = 原正文')

  // 重启（新 registry 同 store），会话记录已含该 deliveryId → 只销账、不重投
  const h2 = makeHarness({ store, transcript: [customEntry(uid(0x9))] })
  h2.registry.getOrCreateDelivery('s1')
  await attach(h2)
  assertEqual(h2.customCalls.length, 0, '会话记录命中 → 不重投')
  assert(store.loadAll().okIds.includes(uid(0x9)), '命中写 ok 行（已证实索引）')
}

/** UDS-T10：重放单飞——并发两次触发，总补投 = 缺失条数（不翻倍）。 */
async function udsT10() {
  const store = makeStore('t10')
  store.persist(textRecord(uid(0x10a), '单飞甲'))
  store.persist(textRecord(uid(0x10b), '单飞乙'))
  const h = makeHarness({ store })
  h.registry.getOrCreateDelivery('s1')
  // 先用一条无关消息附着 pi（生产里 rt.client 来自 reattach / 事件触发）
  h.registry.submit('s1', { content: '附着用消息', clientUuid: uid(0x10c) })
  await flush()
  assertEqual(h.promptCalls.length, 1, '附着消息已投递')
  // 并发触发两次重放（同一 target）→ 只跑一次：总补投 = 缺失条数（2），不翻倍
  const p1 = h.registry.replayDeliveries('s1')
  const p2 = h.registry.replayDeliveries('s1')
  await Promise.all([p1, p2])
  await flush()
  assertEqual(h.promptCalls.length, 3, '总补投 = 缺失条数（第二次直接返回）')
}

/** UDS-T11：补投终止条件——同进程只补一次；重启（新生命周期）再补一次。 */
async function udsT11() {
  const store = makeStore('t11')
  store.persist(textRecord(uid(0x11), '持续失败的消息'))

  const h1 = makeHarness({ store, promptError: new Error('append failed: ENOSPC') })
  h1.registry.getOrCreateDelivery('s1')
  await attach(h1) // 第一次触发（生产形态）
  for (let i = 0; i < 2; i += 1) {
    await h1.registry.replayDeliveries('s1')
    await flush()
  }
  assertEqual(h1.promptCalls.length, 1, '同进程连续触发 3 次只补投 1 次')
  assert(store.loadAll().records.some((r) => r.id === uid(0x11)), '补投失败承诺留队（未 discard）')

  // 重启 = 新生命周期：可再补一次
  const h2 = makeHarness({ store, promptError: new Error('append failed: ENOSPC') })
  h2.registry.getOrCreateDelivery('s1')
  await attach(h2)
  assertEqual(h2.promptCalls.length, 1, '重启后新生命周期可再补一次（at-least-once）')
}

/** UDS-D3：Claim 注入锚 = 执行派发——排队期间 settle 不兑现 armed；派发后才 injected。 */
async function udsD3() {
  const { createClaimLedger } = MOD
  const ledger = createClaimLedger()
  const NID_A = 'sm-00000000-0000-4000-8000-00000000d3a1'
  const NID_B = 'sm-00000000-0000-4000-8000-00000000d3b2'
  assert(ledger.arm({ parentSid: 'p1', notifyId: NID_A, kind: 'claim', sessionId: 's1' }).ok, 'arm A')
  assert(ledger.arm({ parentSid: 'p1', notifyId: NID_B, kind: 'claim', sessionId: 's1' }).ok, 'arm B')

  const h = makeHarness({ claims: ledger })
  const handle = h.registry.getOrCreateDelivery('s1')
  // 第一条：idle → 立即派发 → injected
  await handle.sendChecked(
    { payload: { kind: 'text', content: '已派发的一条' }, meta: { notifyId: NID_A, parentSid: 'p1' } },
    { id: uid(0xd3a), receiptAnchor: 'acceptance' },
  )
  await flush()
  assertEqual(h.promptCalls.length, 1, '第一条已派发')
  assertEqual(ledger.getClaim('p1', NID_A).state, 'injected', '派发成功 = injected')

  // 第二条：压缩持有 → 排队（未派发）。持有条目的 sendChecked 挂起到放行（内核设计内
  // 等待），这里不 await（生产 = 受理回执在出站受理时才回，提交方不阻塞等待）。
  MOD.applySessionOccupancyTransition(h.view, null, 'compacting-start')
  const heldSend = handle.sendChecked(
    { payload: { kind: 'text', content: '排队的一条' }, meta: { notifyId: NID_B, parentSid: 'p1' } },
    { id: uid(0xd3b), receiptAnchor: 'acceptance' },
  )
  await flush()
  assertEqual(h.promptCalls.length, 1, '第二条被持有，未派发')
  assertEqual(ledger.getClaim('p1', NID_B).state, 'armed', '未派发 = 仍 armed（受理不注入）')

  // 排队期间触发无关 settle：armed 不被兑现（D3 的 U5 误兑现根因消除）。
  // 已 injected 的 A 照常兑现（settle 语义本身不变），断言对象 = 排队中的 B。
  const batch = ledger.settle('s1', 'normal')
  assert(
    batch.fulfilled.every((c) => c.notifyId !== NID_B),
    '排队中的 claim 不被 settle 兑现',
  )
  assertEqual(ledger.getClaim('p1', NID_B).state, 'armed', 'settle 后 B 仍 armed（未注入即未兑现）')

  // 持有解除 → 派发 → injected
  MOD.applySessionOccupancyTransition(h.view, null, 'compacting-end')
  h.registry.notifyHoldRelease('s1')
  await heldSend
  await flush()
  assertEqual(h.promptCalls.length, 2, '持有解除后第二条派发')
  assertEqual(ledger.getClaim('p1', NID_B).state, 'injected', '派发后才 injected')
}

/** UDS-D4：投递记录损坏（corruptLines>0）→ 隔离归档（D4 v2）+ 完好部分重放；隔离不可用 → 保守上报不重投。 */
async function udsD4() {
  // D4 v2 主形态：坏行隔离归档 <file>.corrupt，完好承诺照常补投（不再永久停摆——旧语义
  // 「上报不重投」使损坏行之后新受理的承诺跨重启永不补投，C02-1/C05-1）。
  {
    const writer = makeStore('d4')
    const promiseId = uid(0xd4)
    writer.persist(textRecord(promiseId, '损坏文件里的完好承诺'))
    // 完好承诺行之后插乱码（投递记录文件自身损坏）——必须在**新实例首读**之前落盘
    // （磁盘 store 是懒加载一次后内存维护，已加载实例不会重读文件）
    appendFileSync(recordsFile('d4'), '{"t":"record","r":{broken\n')
    const store = makeStore('d4')
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')

    const all = store.loadAll()
    assert(all.corruptLines > 0, `corruptLines 应 > 0，实际 ${all.corruptLines}`)
    assert(all.records.some((r) => r.id === promiseId), '完好承诺仍在册（隔离不删完好行）')
    assert(existsSync(`${recordsFile('d4')}.corrupt`), '损坏行已归档到 <file>.corrupt（隔离可见，取证入口）')

    await attach(h)
    assertEqual(h.promptCalls.length, 1, '完好部分照常重放（隔离后不再永久停摆）')
    // 故障可见：隔离动作经运行日志上报（fail-visible），不静默吞
  }
  // 降级形态：无文件元数据的替身 store（隔离不可用）→ 维持保守上报不重投
  {
    const corruptStore = {
      persist() {},
      ack() {},
      discard() {},
      loadUndelivered: () => [],
      loadTerminalIds: () => [],
      hasTerminal: () => false,
      loadAll: () => ({ records: [], okIds: [], corruptLines: 2 }),
      markOk() {},
    }
    const h = makeHarness({ store: corruptStore })
    h.registry.getOrCreateDelivery('s1')
    await attach(h)
    assertEqual(h.promptCalls.length, 0, '隔离不可用 → 不重投（保守门保留）')
    const err = h.published.find((m) => m.type === 'message.error')
    assert(err !== undefined, '隔离不可用时损坏必须上报（不静默）')
    assert(err.payload.message.includes('投递记录文件损坏'), '上报损坏原因')
    assert(err.payload.message.includes('恢复动作'), '上报恢复动作')
  }
}

/** UDS-D6：失败日志脱敏——含 id + 长度 + 前 32 字，不含正文全文。 */
async function udsD6() {
  const tail = 'TAIL_SECRET_SHOULD_NOT_APPEAR'
  const body = '头'.repeat(40) + tail
  const store = makeStore('d6')
  const h = makeHarness({ store, promptError: new Error('connection reset by peer') })
  h.registry.getOrCreateDelivery('s1')

  const logs = []
  const origWarn = console.warn
  console.warn = (...args) => logs.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '))
  try {
    // 生产失败通路（sendChecked 首败 → onDeliveryFailure 留痕）——D6 的脱敏日志点
    h.registry.submit('s1', { content: body, clientUuid: uid(0xd6) })
    await flush()
  } finally {
    console.warn = origWarn
  }

  const failureLog = logs.find((l) => l.includes('delivery failed (terminal)'))
  assert(failureLog !== undefined, `失败日志必须留痕（实际日志：${logs.join(' | ')}）`)
  assert(
    failureLog.includes('id=') && failureLog.includes(uid(0xd6)),
    `日志含投递 id（实际：${failureLog}）`,
  )
  // 长度口径 = 出站载荷全文（正文 + 裸标记），与 failureLogPreview 的 payloadText 同源
  const outboundLen = `${body}\n${markerOf(uid(0xd6))}`.length
  assert(failureLog.includes(`len=${outboundLen}`), `日志含正文长度（期望 ${outboundLen}）：${failureLog}`)
  assert(failureLog.includes('head="'), '日志含前 32 字摘要')
  assert(failureLog.includes('头'.repeat(32)), '摘要 = 前 32 字')
  assert(!failureLog.includes('头'.repeat(33)), '摘要严格截断在 32 字')
  assert(!failureLog.includes(tail), '日志不得含正文全文（脱敏）')
}

/** UDS-D8：persist 失败不产生假受理。 */
async function udsD8() {
  const brokenStore = {
    persist: () => {
      throw new Error('disk full')
    },
    ack: () => {},
    discard: () => {},
    loadUndelivered: () => [],
    loadTerminalIds: () => [],
    hasTerminal: () => false,
    loadAll: () => ({ records: [], okIds: [], corruptLines: 0 }),
    markOk: () => {},
  }
  const h = makeHarness({ store: brokenStore })
  const handle = h.registry.getOrCreateDelivery('s1')
  const { DeliveryPersistFailedError } = MOD
  let rejected = null
  try {
    await handle.sendChecked({ payload: { kind: 'text', content: '持久化失败的正文' } }, { id: uid(0xd8) })
  } catch (e) {
    rejected = e
  }
  assert(rejected instanceof DeliveryPersistFailedError, `应回 persist 分型拒绝，实际 ${String(rejected)}`)
  assert(String(rejected.message).includes('disk full'), '拒绝原因可见（可操作）')
  await flush()
  assertEqual(h.promptCalls.length, 0, '未产生假受理（不投递）')
  assertEqual(h.registry.entries('s1').active.length, 0, '不写队列（承诺未落盘）')

  await attach(h)
  assertEqual(h.promptCalls.length, 0, '后续重放不补投（无承诺）')
}

/** UDS-D9：出站首败留队 + 显式上报；重启后重放接管补投。 */
async function udsD9() {
  const store = makeStore('d9')
  const h = makeHarness({ store, promptError: new Error('ECONNRESET during prompt') })
  h.registry.getOrCreateDelivery('s1')
  h.registry.submit('s1', { content: '首败留队的正文', clientUuid: uid(0xd9) })
  await flush()

  const active = h.registry.entries('s1').active
  assertEqual(active.length, 1, '首败后承诺留队（无痕消失退役）')
  assertEqual(active[0].state, 'failed', '条目可见留守（failed 行）')
  const err = h.published.find((m) => m.type === 'message.error')
  assert(err !== undefined, '首败必须显式上报')
  assert(store.loadAll().records.some((r) => r.id === uid(0xd9)), '磁盘承诺保留（可重放）')

  // 重启：新生命周期重放接管补投
  const h2 = makeHarness({ store })
  h2.registry.getOrCreateDelivery('s1')
  await attach(h2)
  assertEqual(h2.promptCalls.length, 1, '重启后重放接管补投')
  assert(h2.promptCalls[0][0].includes('首败留队的正文'), '补投内容 = 原正文')
}

/** UDS-D10：断连未知 → 回排队 + 上报「未知」；会话记录裁决补投恰好一次。 */
async function udsD10() {
  const store = makeStore('d10')
  const h = makeHarness({ store })
  h.registry.getOrCreateDelivery('s1')
  h.registry.submit('s1', { content: '断连时未知的正文', clientUuid: uid(0xd10) })
  await flush()
  assertEqual(h.registry.entries('s1').active[0].state, 'delivering', '首投受理后在途')

  h.registry.onPiDisconnected('s1')
  await flush()
  assertEqual(
    h.registry.entries('s1').active[0].state,
    'queued',
    `断连未知 → 回排队（不标失败）；实际 ${JSON.stringify(h.registry.entries('s1').active.map((e) => e.state))}，prompts=${h.promptCalls.length}`,
  )
  const err = h.published.find((m) => m.type === 'message.error')
  assert(err !== undefined, '未知必须显式上报')
  assert(err.payload.message.includes('投递结果未知'), '上报「未知」而非失败')
  assertEqual(h.promptCalls.length, 1, '断连瞬间不得重发（等待裁决）')

  // 裁决 miss → 补投恰好一次
  await h.registry.replayDeliveries('s1')
  await flush()
  assertEqual(h.promptCalls.length, 2, '会话记录 miss → 补投一次')

  // 裁决命中（另一条同构记录）→ 只销账不重投
  const store2 = makeStore('d10b')
  const h2 = makeHarness({ store: store2 })
  h2.registry.getOrCreateDelivery('s1')
  h2.registry.submit('s1', { content: '断连但已落记录的正文', clientUuid: uid(0xd1b) })
  await flush()
  h2.registry.onPiDisconnected('s1')
  await flush()
  const sentText = h2.promptCalls[0][0]
  h2.client.getEntries = async () => ({ data: { entries: [userEntry(sentText)] } })
  await h2.registry.replayDeliveries('s1')
  await flush()
  assertEqual(h2.promptCalls.length, 1, '会话记录命中 → 不重投')
  assert(store2.loadAll().okIds.includes(uid(0xd1b)), '命中写 ok 行')
}

// ── 注册表 / 入口 ───────────────────────────────────────────────────────────

/** UDS-B1：旧 delivery-outbox/ 启动 rename + 旧目录一版兼容读 + 新写入只落 delivery-records/。 */
async function udsB1() {
  const { createDiskDeliveryStoreForSession } = MOD
  const dataDir = process.env.TAIJI_AGENT_DATA_DIR
  const legacyDir = join(dataDir, 'delivery-outbox')
  const recordsDir = join(dataDir, 'delivery-records')
  const recordId = uid(0xb1)
  const freshId = uid(0xb11)

  // ① rename：旧目录 + 一条历史记录 → 装配（启动链）触发整目录 rename
  mkdirSync(legacyDir, { recursive: true })
  appendFileSync(
    join(legacyDir, 's-b1.jsonl'),
    `${JSON.stringify({ t: 'record', r: textRecord(recordId, '旧目录里的承诺') })}\n`,
  )
  const store = createDiskDeliveryStoreForSession('s-b1')
  assert(!existsSync(legacyDir), '旧 delivery-outbox/ 应已 rename（目录不再存在）')
  assert(existsSync(join(recordsDir, 's-b1.jsonl')), 'rename 后投递记录落在 delivery-records/')
  assert(store.loadAll().records.some((r) => r.id === recordId), 'rename 后旧记录仍可读（兼容读）')

  // 新写入只落新目录（旧目录不被重建）
  store.persist(textRecord(freshId, 'rename 后新写入'))
  const revived = createDiskDeliveryStoreForSession('s-b1')
  const revivedAll = revived.loadAll()
  assert(revivedAll.records.some((r) => r.id === recordId), '重启后旧记录仍可读')
  assert(revivedAll.records.some((r) => r.id === freshId), '新写入落 delivery-records/ 并可读')
  assert(!existsSync(legacyDir), '新写入不重建旧目录')

  // ② 兼容读：新旧目录并存（rename 跳过 / rename 失败）→ 旧记录可读，新写入只落新目录
  const originalDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = mkdtempSync(join(tmpdir(), 'uds-probe-b1-coexist-'))
  try {
    const coexistDataDir = process.env.TAIJI_AGENT_DATA_DIR
    const coexistLegacyDir = join(coexistDataDir, 'delivery-outbox')
    const coexistRecordsDir = join(coexistDataDir, 'delivery-records')
    const legacyOnlyId = uid(0xb12)
    const coexistFreshId = uid(0xb13)
    mkdirSync(coexistLegacyDir, { recursive: true })
    mkdirSync(coexistRecordsDir, { recursive: true })
    const legacyFile = join(coexistLegacyDir, 's-b1c.jsonl')
    appendFileSync(
      legacyFile,
      `${JSON.stringify({ t: 'record', r: textRecord(legacyOnlyId, '并存旧目录里的承诺') })}\n`,
    )
    const legacyBefore = readFileSync(legacyFile, 'utf8')
    const coexistStore = createDiskDeliveryStoreForSession('s-b1c')
    assert(existsSync(coexistLegacyDir), '新目录已存在时 rename 跳过（旧目录保留）')
    assert(
      coexistStore.loadAll().records.some((r) => r.id === legacyOnlyId),
      '兼容读：新旧目录并存时旧目录记录仍可读（一版兼容）',
    )

    coexistStore.persist(textRecord(coexistFreshId, '并存状态新写入'))
    const newFile = join(coexistRecordsDir, 's-b1c.jsonl')
    assert(existsSync(newFile), '新写入只在 delivery-records/ 建文件')
    const newLines = readFileSync(newFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assertEqual(newLines.length, 1, '新目录文件只含新写入行')
    assertEqual(newLines[0].r?.id, coexistFreshId, '新写入行 = 新承诺')
    assertEqual(readFileSync(legacyFile, 'utf8'), legacyBefore, '旧文件零改写（只读兼容层）')

    const coexistRevived = createDiskDeliveryStoreForSession('s-b1c')
    const coexistAll = coexistRevived.loadAll()
    assert(coexistAll.records.some((r) => r.id === legacyOnlyId), '重启后旧记录仍可读（兼容读）')
    assert(coexistAll.records.some((r) => r.id === coexistFreshId), '重启后新记录可读')
  } finally {
    process.env.TAIJI_AGENT_DATA_DIR = originalDataDir
  }
}

/** UDS-B2：旧 {"t":"ack"} 行读为终局且带 legacy 标记；新写只写 {"t":"settled",...}。 */
async function udsB2() {
  const legacyTerminalId = uid(0xb2a)
  const freshId = uid(0xb2b)
  // 历史文件形态：record + 旧 ack 行（写侧已不产生 ack 行，直接构造落盘）
  mkdirSync(recordsDir('b2'), { recursive: true })
  appendFileSync(
    recordsFile('b2'),
    `${JSON.stringify({ t: 'record', r: textRecord(legacyTerminalId, '旧行型终局正文') })}\n`,
  )
  appendFileSync(recordsFile('b2'), `{"t":"ack","id":"${legacyTerminalId}","at":5}\n`)

  const store = makeStore('b2')
  assert(store.hasTerminal(legacyTerminalId), '旧 {"t":"ack"} 行读为终局（判重凭据）')
  assert(store.loadTerminalIds().includes(legacyTerminalId), '旧 ack 行折叠进终局集（terminalIds，无独立 legacy 集）')
  assertEqual(store.loadUndelivered().length, 0, '终局行排除出待投集（行为正确，不重投）')

  // 新写入：ack() 只写 {"t":"settled"}
  store.persist(textRecord(freshId, '新行型正文'))
  store.ack(freshId)
  const lines = readFileSync(recordsFile('b2'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const terminalLines = lines.filter((l) => l.t === 'settled' || l.t === 'ack')
  const newTerminalLines = terminalLines.filter((l) => l.id === freshId)
  assertEqual(newTerminalLines.length, 1, '新承诺只产生一行终局行')
  assertEqual(newTerminalLines[0].t, 'settled', '写侧行型 = settled')
  assertEqual(newTerminalLines[0].id, freshId, 'settled 行 id = 新承诺')
  assert(typeof newTerminalLines[0].at === 'number', 'settled 行带 at')
  assertEqual(
    terminalLines.filter((l) => l.t === 'ack').length,
    1,
    '文件里唯一的 ack 行来自构造的历史文件（写侧不再产生 ack）',
  )
  assert(store.hasTerminal(freshId), '新 settled 行读为终局')

  // 重启读取：settled 行 = 终局（终局集折叠 settled/ack 两型同义，无独立 legacy 集）
  const revived = makeStore('b2')
  assert(revived.hasTerminal(freshId), '重启后 settled 行读为终局')
  assert(revived.loadTerminalIds().includes(freshId), '新 settled 行进终局集')
  assert(revived.loadTerminalIds().includes(legacyTerminalId), '旧 ack 行仍在终局集')
}

// ── D2 / D5：subagent-core 真实写点驱动（轻量；record 壳为内存替身，写点走真实现）──

/** turn 最小合法形态（与 SDK Turn 同形；D5 只看 text 聚合）。 */
function makeTurn(text) {
  return { text, thinking: '', toolCalls: [], usageDelta: undefined, closed: true, closedTs: 1 }
}

/**
 * 最小合法 subagent record（字段集与 core createSubagentSession 同形）。
 *
 * 不 import core 的 createSubagentSession：保持内核 barrel 导出面最小（D2/D5 的验收面
 * 只依赖投影函数与重建函数）；字段漂移由探针运行时失败显式上报。
 */
function makeSubagentRecord(id, over = {}) {
  return {
    id,
    agent: 'worker',
    model: 'probe/m1',
    modelSource: undefined,
    thinkingLevel: undefined,
    mode: 'background',
    task: 'probe task',
    slug: 'probe',
    startedAt: 1_700_000_000_000,
    // 绑定锚（轮终 settle 快照落 .record-binding sidecar——临时目录内，不触真实数据）。
    sessionFile: join(WORK_ROOT, `${id}.jsonl`),
    rootSessionId: 'root-w5',
    parentRecordId: undefined,
    depth: 0,
    engine: 'pi',
    origin: 'tool',
    parentRunId: undefined,
    stepIndex: undefined,
    status: 'running',
    turns: [makeTurn('')],
    turnCount: 0,
    totalTokens: 0,
    lastError: undefined,
    errors: [],
    round: 0,
    endedAt: undefined,
    result: undefined,
    error: undefined,
    agentResult: undefined,
    controller: undefined,
    ...over,
  }
}

/**
 * 真 SubagentRecordStore 装配：sessionsDir/manifestDir 均落 WORK_ROOT（临时目录），
 * pi 通道为内存替身（捕获 appendEntry 载荷 = 父会话条目写面）。
 * 事件文件（record journal）与 manifest 均真实落盘。
 */
function makeSubagentStore(tag, capturedEntries) {
  const { SubagentRecordStore } = MOD
  const sessionsDir = join(WORK_ROOT, `subagent-sessions-${tag}`)
  const recordsDir = join(WORK_ROOT, `subagent-records-${tag}`)
  mkdirSync(sessionsDir, { recursive: true })
  mkdirSync(recordsDir, { recursive: true })
  const pi = {
    appendEntry: (customType, data) => {
      capturedEntries.push({ customType, data })
    },
  }
  const store = new SubagentRecordStore(() => sessionsDir, undefined, pi, () => recordsDir)
  return { store, recordsDir }
}

/** 读真实 record 事件文件并解析（头行/坏行宽容；与生产读侧同一解析器）。 */
function readRecordEvents(recordsDir, id) {
  const file = join(recordsDir, `${id}.events`)
  if (!existsSync(file)) return []
  const events = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const event = MOD.parseRecordEventFileLine(line)
    if (event !== undefined) events.push(event)
  }
  return events
}

/**
 * UDS-D2：status 是投影。
 *
 * ① 真实写点逐点核对：register / startRound / settleRound 每次落账后，
 *    record.status（缓存值）与事件流派生值相等（ok=true，lastEvent 对应生命周期帧）。
 * ② 构造不一致：events 与 record 两个方向各造一次——一致性检查必须报红
 *    （ok=false，派生值指向事件流真值），断言函数必须抛错（不静默通过）。
 */
async function udsD2() {
  const id = 'sa-d2-w5'
  const captured = []
  const { store, recordsDir } = makeSubagentStore('d2', captured)
  const record = makeSubagentRecord(id)
  const checkpoints = []

  const verifyAtWritePoint = async (label) => {
    await flush(8)
    const events = readRecordEvents(recordsDir, id)
    const verdict = MOD.checkSubagentStatusProjection(record, events)
    assert(verdict.ok === true, `${label}: 一致性检查应放行（record=${record.status}, expected=${verdict.expected}）`)
    assertEqual(verdict.actual, verdict.expected, `${label}: 缓存值 == 事件流派生值`)
    assertEqual(
      MOD.deriveSubagentStatusFromEvents(events),
      verdict.expected,
      `${label}: 唯一派生点（fold.status）与核对值同源`,
    )
    checkpoints.push(`${label}=${verdict.actual}`)
  }

  store.register(record)
  await verifyAtWritePoint('register')

  store.startRound(id)
  await verifyAtWritePoint('round-started#1')

  store.settleRound(id, { kind: 'success', content: 'round 1' })
  await verifyAtWritePoint('round-idle#1')

  store.startRound(id)
  await verifyAtWritePoint('round-started#2')

  store.settleRound(id, { kind: 'success', content: 'round 2' })
  await verifyAtWritePoint('round-idle#2')

  const events = readRecordEvents(recordsDir, id)
  const lastLifecycle = events.filter((e) => e.type !== 'record-bound' && e.type !== 'record-model-override').at(-1)
  assertEqual(lastLifecycle?.type, 'record-execution-idle', '最后一条状态承载帧 = record-execution-idle')
  assertEqual(MOD.deriveSubagentStatusFromEvents(events), 'idle', '两轮结束后派生值 = idle')

  // 反例①：events 说 idle、record 缓存说 running（典型写点漂移）。
  const staleRunning = MOD.checkSubagentStatusProjection({ id, status: 'running' }, events)
  assert(staleRunning.ok === false, 'D2 不一致（record=running / events=idle）必须报红')
  assertEqual(staleRunning.actual, 'running', '报红：actual = 缓存值')
  assertEqual(staleRunning.expected, 'idle', '报红：expected = 事件流派生值')

  // 反例②：events 说 running（去掉所有轮终帧）、record 缓存说 idle。
  const startedOnly = events.filter((e) => e.type !== 'record-execution-idle')
  const staleIdle = MOD.checkSubagentStatusProjection({ id, status: 'idle' }, startedOnly)
  assert(staleIdle.ok === false, 'D2 不一致（record=idle / events=running）必须报红')
  assertEqual(staleIdle.expected, 'running', '报红：派生值 = running（最后一条状态帧是 round-started）')

  // 反例③：断言形态也必须报红（抛错），不是静默通过。
  let threw = false
  try {
    MOD.assertStatusProjection({ id, status: 'running' }, events)
  } catch (e) {
    threw = true
    assert(
      String(e instanceof Error ? e.message : e).includes('status projection mismatch'),
      'D2 断言错误文案标注 status 投影不一致',
    )
  }
  assert(threw, 'D2 断言不一致必须抛错（不静默通过）')

  // 剩余生命周期写点同样逐点核对（settled / reopened；status 与帧同点落账）。
  store.startRound(id)
  await verifyAtWritePoint('round-started#3')
  store.settleSession(record, 'completed')
  await verifyAtWritePoint('settled')
  store.markReopened(record, { engine: 'pi', sessionFile: record.sessionFile })
  await verifyAtWritePoint('reopened')

  const finalEvents = readRecordEvents(recordsDir, id)
  const finalLifecycle = finalEvents
    .filter((e) => e.type !== 'record-bound' && e.type !== 'record-model-override')
    .at(-1)
  assertEqual(finalLifecycle?.type, 'record-reopened', '最后一条状态承载帧 = record-reopened')
  assertEqual(MOD.deriveSubagentStatusFromEvents(finalEvents), 'idle', 'reopened 后派生值 = idle')

  console.log(`  UDS-D2 写点核对：${checkpoints.join(' → ')}`)
}

/**
 * UDS-D5：结果可重建。
 *
 * 三轮执行走真实轮终物化（startRound / settleRound）：每轮 content 按
 * 生产规则产出（collectOutcome 的 content = getFullText(record)），轮终写入
 * record.result；最后 endedAt + archive → 真实 settleViaJournal 写出父会话
 * settled entry（result 全文唯一落点）。断言：
 *   rebuildResult(record) === settledEntry.result（逐字）且包含首轮正文（非末条）。
 * 反例对照：只留末轮文本的缓存值与重建值不相等（断言有牙）。
 */
async function udsD5() {
  const id = 'sa-d5-w5'
  const captured = []
  const { store } = makeSubagentStore('d5', captured)
  const record = makeSubagentRecord(id)

  store.register(record)

  const rounds = [
    ['round 1 line A', 'round 1 line B'],
    ['round 2 answer'],
    ['', 'round 3 answer'],
  ]
  const resultAfterRound = []
  record.turns = []
  for (const texts of rounds) {
    store.startRound(id)
    record.turns.push(...texts.map(makeTurn))
    const content = MOD.getFullText(record) // 生产规则：collectOutcome 的 content
    store.settleRound(id, { kind: 'success', content })
    resultAfterRound.push(record.result)
  }
  await flush(8)

  const expected = 'round 1 line A\n\nround 1 line B\n\nround 2 answer\n\nround 3 answer'
  assertEqual(resultAfterRound.at(-1), expected, '最后一轮轮终物化 = 全部轮次文本拼接')
  assertEqual(MOD.rebuildResult(record), expected, 'rebuildResult = 全部执行文本按序拼接（非末条）')
  assert(MOD.rebuildResult(record).includes('round 1 line A'), 'D5 重建包含首轮文本（不是只取末条）')

  // 父会话 settled entry：真实 archive → settleViaJournal 写面（pi 通道为内存替身）。
  record.endedAt = 1_700_000_999_000
  store.archive(record)
  await flush(8)

  const settledEntries = captured.filter((e) => e.data?.kind === 'settled')
  assertEqual(settledEntries.length, 1, 'archive 恰好写出一条父会话 settled entry')
  const settledResult = settledEntries[0].data.result
  assertEqual(settledResult, MOD.rebuildResult(record), 'D5 断言：settled entry result 与 rebuildResult 逐字相等')
  assertEqual(settledResult, expected, 'D5 settled entry result = 全部轮次文本拼接')

  // 反例对照：只留末轮文本的缓存形态与重建值不等。
  const wrongCache = { ...record, result: 'round 3 answer' }
  assert(wrongCache.result !== MOD.rebuildResult(wrongCache), 'D5 反例：末条缓存 != 全量重建值')

  console.log(`  UDS-D5 轮次=${rounds.length}，settled result 长度=${settledResult.length}，逐字相等`)
}

// ── [v13.1 E档 波6] R 组：message_manage 撤回/编辑（pending 层 + landed 层）──────

/**
 * pi 树内存替身（R 组 landed 链用）：entries 树（id/parentId 链）+ leafId + 两个内部
 * 命令语义仿真——`/__taiji_nav__ <entryId>` = navigateTree（leaf 移到目标父节点，文件
 * 不动）；普通 prompt = user 落会话记录（可注入 promptError 模拟出站首败）。
 * getCommands 可配：缺省含 __taiji_nav__（host-internals 在场）；[] = 能力不足形态。
 */
function makeTreeClient(seedEntries, opts = {}) {
  const entries = [...seedEntries]
  let leafId = opts.leafId ?? (entries.at(-1)?.id ?? null)
  const navCommands = opts.navCommands ?? [{ name: '__taiji_nav__', source: 'extension' }]
  const navCalls = []
  const deliveryPromptCalls = []
  let promptError = opts.promptError
  let seq = entries.length
  const client = {
    prompt: async (text) => {
      if (typeof text === 'string' && text.startsWith('/__taiji_nav__ ')) {
        navCalls.push(text)
        const targetId = text.slice('/__taiji_nav__ '.length).trim().split(/\s+/)[0]
        const target = entries.find((e) => e.id === targetId)
        if (target) leafId = target.parentId // navigateTree 语义：leaf 移到目标父节点（文件不动）
        return {}
      }
      if (promptError) throw promptError
      deliveryPromptCalls.push(text)
      seq += 1
      const id = `t${seq.toString(16).padStart(8, '0')}`
      entries.push({ id, parentId: leafId, type: 'message', message: { role: 'user', content: text } })
      leafId = id
      return {}
    },
    getEntries: async () => ({ data: { entries, leafId } }),
    getCommands: async () => navCommands,
    get_state: async () => ({ data: { isStreaming: false } }),
    clearQueue: async () => ({ steering: [], followUp: [] }),
    onEvent: () => () => {},
    setPromptError: (err) => {
      promptError = err
    },
  }
  return {
    client,
    entries,
    leafIdOf: () => leafId,
    navCalls,
    deliveryPromptCalls,
    appendUser: (text) => {
      seq += 1
      const id = `t${seq.toString(16).padStart(8, '0')}`
      entries.push({ id, parentId: leafId, type: 'message', message: { role: 'user', content: text } })
      leafId = id
      return id
    },
    activeChainIds: () => {
      const ids = new Set()
      let cur = leafId
      while (cur !== null && !ids.has(cur)) {
        const entry = entries.find((e) => e.id === cur)
        if (!entry) break
        ids.add(cur)
        cur = entry.parentId
      }
      return ids
    },
  }
}

/**
 * R 组装汇：真 registry + 真磁盘投递记录 + 真 RevokeOrchestrator + 真
 * MessageManageService + pi 树内存替身（判据只读对外可观察结果：回执 / 磁盘 JSONL /
 * 树活跃链 / transcript 条目，不 mock 内部实现当判据；pi 与树导航为内存替身，
 * 真机 nav 链路在 uds-delivery-e2e 真机行覆盖）。
 */
function makeManageHarness(opts = {}) {
  const store = opts.store ?? makeStore(opts.tag)
  const tree = makeTreeClient(
    opts.seedEntries ?? [{ id: 'root0000', parentId: null, type: 'message', message: { role: 'user', content: 'R 组种子' } }],
    { navCommands: opts.navCommands, promptError: opts.promptError },
  )
  const view = makeView({ occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false } })
  const settledCbs = []
  const registry = MOD.createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === view.id ? view : undefined),
      ensureActive: async () => tree.client,
      subscribeAgentSettled: (cb) => {
        settledCbs.push(cb)
        return () => {}
      },
      recordWorkspace: () => {},
      getMessageBus: () => ({ publish: () => {} }),
      createDeliveryStore: () => store,
    },
    { inject: async (_client, text) => ({ text, notices: [] }) },
  )
  const invalidated = []
  // sendSystemCommand 仿真（与 MessageDispatcher.sendSystemCommand 同契约：命令探测
  // fail-closed → extension-missing；prompt 传输失败 → error；成功 → sent）
  const sendSystemCommand = async (_sessionId, commandLine, requireCommand) => {
    if (requireCommand !== undefined) {
      const commands = await tree.client.getCommands()
      if (!commands.some((c) => c.name === requireCommand)) return { kind: 'extension-missing' }
    }
    try {
      await tree.client.prompt(commandLine)
    } catch (e) {
      return { kind: 'error', message: String(e) }
    }
    return { kind: 'sent' }
  }
  const orchestrator = new MOD.RevokeOrchestrator({
    getSession: (sid) => (sid === view.id ? view : undefined),
    ensureActive: async () => tree.client,
    hasRunningWorkflow: async () => false,
    invalidateDerivedState: (sid) => invalidated.push(sid),
    notifyEntryInvalidation: () => {},
    registry: () => registry,
    sendSystemCommand,
  })
  const manage = MOD.createMessageManageService({
    registry: () => registry,
    revokeMessage: (sid, targetId) => orchestrator.revokeMessage(sid, targetId),
    editAndResend: async () => {
      throw new Error('R 组探针不驱动 landed edit（真机链归 e2e）')
    },
  })
  const attach = async (sid = view.id) => {
    await registry.reconcile(sid, 'pi-restored')
    await flush()
  }
  // 落定边沿仿真（真机 = agent_settled 事件：occupancy 回 idle + settled 多播）
  const settle = (sid = view.id) => {
    MOD.applySessionOccupancyTransition(view, null, 'idle')
    for (const cb of [...settledCbs]) cb(sid)
  }
  return { store, tree, view, registry, orchestrator, manage, invalidated, attach, settle }
}

/** 读投递记录磁盘文件行（R 组耐久断言用；不经 store 实例，直接看 JSONL）。 */
function readStoreLinesRaw(sessionTag) {
  const file = recordsFile(sessionTag)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l))
}

/** UDS-R1：pending 层撤回——回执 + 投递记录终局 + 耐久 discard + 会话记录零出现。 */
async function udsR1() {
  const tag = 'r1'
  const store = makeStore(tag)
  const ID = uid(0x1a)
  const TEXT = 'R1 待撤回的排队正文'
  const h = makeManageHarness({ store })
  const handle = h.registry.getOrCreateDelivery('s1')
  await h.attach() // 附着（locateEntry 经 rt.client 读会话记录）

  // 前提：压缩持有 → 排队（未落会话记录）
  MOD.applySessionOccupancyTransition(h.view, null, 'compacting-start')
  const heldSend = handle
    .sendChecked({ payload: { kind: 'text', content: TEXT }, meta: {} }, { id: ID, receiptAnchor: 'marker' })
    .catch(() => {}) // 撤销后 waiter 拒收（回收语义）——探针不消费
  await flush()
  assertEqual(h.tree.deliveryPromptCalls.length, 0, '排队前提：未出站')
  const locate = await h.registry.locateEntry('s1', { deliveryId: ID })
  assertEqual(locate?.layer, 'pending', `定位 = pending（实际 ${JSON.stringify(locate)}）`)

  const reply = await h.manage.manageMessage('s1', { action: 'revoke', deliveryId: ID })
  assertEqual(reply, { action: 'revoked', layer: 'pending', revoked: true, content: TEXT }, 'api §2 pending revoke 回执')

  assert(store.hasTerminal(ID), '投递记录有终局行（内核撤销终局）')
  const lines = readStoreLinesRaw(tag)
  assert(
    lines.some((l) => l.t === 'discard' && l.id === ID),
    `耐久撤销意图（discard 行在盘）：${JSON.stringify(lines.map((l) => l.t))}`,
  )
  assertEqual(store.loadAll().records.length, 0, '折叠层移除（重放不复活）')
  assertEqual(h.registry.entries('s1').active.length, 0, '内核条目离场')

  // 会话记录中从未出现该文本：放行 + 重放双触不发
  MOD.applySessionOccupancyTransition(h.view, null, 'compacting-end')
  h.registry.notifyHoldRelease('s1')
  await flush()
  await h.registry.replayDeliveries('s1')
  await flush()
  await heldSend
  assertEqual(h.tree.deliveryPromptCalls.length, 0, '已撤销消息不复活（放行/重放双触零投递）')
  const transcriptJson = JSON.stringify(h.tree.entries)
  assert(!transcriptJson.includes(TEXT), '会话记录从未出现该文本')
}

/** UDS-R2：pending 层编辑耐久——同 id 覆盖（rev 生效）；重启回放出新 payload。 */
async function udsR2() {
  const tag = 'r2'
  const ID = uid(0x2a)
  const OLD = 'R2 重启前旧正文'
  const NEW = 'R2 重启后新正文'

  // ① 受理后崩前态：磁盘承诺在盘（未终局）、会话记录无该文本（轻量形态直接落盘，
  // 同 UDS-D1a fixture；内核路径 rev 累加由单测覆盖）。先附着再落盘——附着触发点的
  // 重放不得看见 OLD 记录（否则旧文本先被补投）。
  const store1 = makeStore(tag)
  const h1 = makeManageHarness({ store: store1 })
  h1.registry.getOrCreateDelivery('s1')
  await h1.attach()
  store1.persist(textRecord(ID, OLD))
  const reply = await h1.manage.manageMessage('s1', { action: 'edit', deliveryId: ID, content: NEW })
  assertEqual(reply, { action: 'edited', layer: 'pending', rev: 1 }, 'api §2 pending edit 回执（rev 生效）')

  const record = store1.loadAll().records.find((r) => r.id === ID)
  assert(record !== undefined, '编辑后记录仍在册（未终局）')
  assertEqual(record.id, ID, 'id 不变（同 id 覆盖）')
  assert(
    record.payload.content.includes(NEW) && !record.payload.content.includes(OLD),
    `磁盘记录 = 新 payload（实际 ${JSON.stringify(record.payload.content.slice(0, 40))}）`,
  )
  assertEqual(record.meta?.rev, 1, 'rev 代数递增（耐久）')
  assert(!record.hasTerminal, '无终局行')

  // ② kill -9 重启形态：新 registry + 同一磁盘文件的新 store 实例 + attach → 重放
  const store2 = makeStore(tag)
  const h2 = makeManageHarness({ store: store2 })
  h2.registry.getOrCreateDelivery('s1')
  await h2.attach()
  assertEqual(h2.tree.deliveryPromptCalls.length, 1, '重启回放补投恰一次')
  assert(
    h2.tree.deliveryPromptCalls[0].includes(NEW),
    `回放 = 新 payload（实际头部 ${String(h2.tree.deliveryPromptCalls[0]).slice(0, 40)}）`,
  )
  assert(!h2.tree.deliveryPromptCalls[0].includes(OLD), '回放不是旧文本')
  const transcriptJson = JSON.stringify(h2.tree.entries)
  assert(!transcriptJson.includes(OLD), '旧文本从未进会话记录')
  const revived = store2.loadAll().records.filter((r) => r.id === ID)
  assertEqual(revived.length, 1, '投递记录同 id 单调（未新增承诺行）')
}

/** UDS-R3：landed 层撤回（真编排 + pi 树仿真）——回执同形 + 树回退三断言。 */
async function udsR3() {
  const store = makeStore('r3')
  const ID = uid(0x3a)
  const TEXT = 'R3 已落会话记录的正文'
  const h = makeManageHarness({ store })
  h.registry.getOrCreateDelivery('s1')
  h.registry.submit('s1', { content: TEXT, clientUuid: ID })
  await flush()
  h.settle() // 落定边沿（occupancy 回 idle）
  await flush()
  assertEqual(h.tree.deliveryPromptCalls.length, 1, '前提：已落会话记录')
  const target = h.tree.entries[h.tree.entries.length - 1]
  const child = h.tree.appendUser('R3 目标之后的条目') // 目标后有离开者
  const beforeChain = h.tree.activeChainIds()
  assert(beforeChain.has(target.id) && beforeChain.has(child), '前提：目标在活跃链')

  const locate = await h.registry.locateEntry('s1', { deliveryId: ID })
  assertEqual(locate?.layer, 'landed', `定位 = landed（实际 ${JSON.stringify(locate?.layer)}）`)

  const reply = await h.manage.manageMessage('s1', { action: 'revoke', deliveryId: ID })
  assertEqual(
    reply,
    { action: 'revoked', layer: 'landed', revoked: true, content: `${TEXT}\n${markerOf(ID)}` },
    'api §2 landed 回执（与 revokeMessage 同形，原文 raw 含标记）',
  )

  // 树回退三断言：leaf 移到目标父节点；目标及其后离开活跃链；文件仍完整
  assertEqual(h.tree.leafIdOf(), target.parentId, 'leaf 移到目标的父节点')
  const chain = h.tree.activeChainIds()
  assert(!chain.has(target.id), '目标离开活跃链')
  assert(!chain.has(child), '目标之后条目离开活跃链')
  assert(
    h.tree.entries.some((e) => e.id === target.id) && h.tree.entries.some((e) => e.id === child),
    '文件仍完整（被撤条目仍在文件）',
  )
  assertEqual(h.tree.navCalls.length, 1, 'nav 信令恰一次')
  assert(h.invalidated.includes('s1'), '派生态失效已触发')
}

/** UDS-R4：能力不足显式声明——无导航通道 → unsupported，不假装成功。 */
async function udsR4() {
  const store = makeStore('r4')
  const ID = uid(0x4a)
  const TEXT = 'R4 子代理已落会话记录的正文'
  const h = makeManageHarness({ store, navCommands: [] }) // 无 __taiji_nav__（无导航通道形态）
  h.registry.getOrCreateDelivery('s1')
  h.registry.submit('s1', { content: TEXT, clientUuid: ID })
  await flush()
  h.settle() // 落定边沿
  await flush()
  assertEqual(h.tree.deliveryPromptCalls.length, 1, '前提：已落会话记录')
  const entriesBefore = h.tree.entries.length

  const reply = await h.manage.manageMessage('s1', { action: 'revoke', deliveryId: ID })
  assertEqual(reply, { unsupported: 'tree-navigation' }, '能力声明制回执')

  assertEqual(h.tree.navCalls.length, 0, '零 nav 信令（未假装已撤）')
  assertEqual(h.tree.entries.length, entriesBefore, '零“追加忽略句”（会话记录零新条目）')
  assertEqual(h.tree.deliveryPromptCalls.length, 1, '零追加投递')
}

/** UDS-R5：rewind 前置——目标在跑 → busy；零树操作（不杀在途执行）。 */
async function udsR5() {
  const store = makeStore('r5')
  const ID = uid(0x5a)
  const TEXT = 'R5 在跑目标的已落正文'
  const h = makeManageHarness({ store })
  h.registry.getOrCreateDelivery('s1')
  h.registry.submit('s1', { content: TEXT, clientUuid: ID })
  await flush()
  h.settle() // 落定边沿（回到 idle 后再置位在跑）
  await flush()
  assertEqual(h.tree.deliveryPromptCalls.length, 1, '前提：已落会话记录')

  MOD.applySessionOccupancyTransition(h.view, null, 'dispatching') // 目标在跑
  const entriesBefore = h.tree.entries.length
  const linesBefore = readStoreLinesRaw('r5')

  const reply = await h.manage.manageMessage('s1', { action: 'revoke', deliveryId: ID })
  assertEqual(reply, { revoked: false, error: 'busy' }, 'api §2 busy 回执')

  assertEqual(h.tree.navCalls.length, 0, '零树操作（不杀在途执行）')
  assertEqual(h.tree.entries.length, entriesBefore, '会话记录零改动')
  assertEqual(readStoreLinesRaw('r5').length, linesBefore.length, '投递记录零改动')
}

/**
 * UDS-C1：C 档拆解（波 7）——v13.1 权威形态（api §3：ExecutionRecord 拆解退役不设
 * 别名；SubagentExecutionStatus 保留原名；列表/状态由 .agent.json 推导）。
 *
 * ① 类型面：barrel 导出 SubagentSession（拆解后形态）、旧名零出现（无别名）；
 * ② SubagentExecutionStatus 值域保留：出生 running / 轮终 idle（唯一派生点同源验证）；
 * ③ 角色标记跨包往返：core 写点（真 SubagentRecordStore transition 驱动 + 直调）写
 *    <sessionFile>.agent.json → runtime readAgentBinding 读回 spawnSource/parent；
 * ④ rebuildResult 旧签名在场（波 5 已落，拆解不搬不走）。
 * ⑤ tsc --noEmit 绿（subagent-core 包）。
 */
async function udsC1() {
  const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
  const coreSrc = join(repoRoot, 'packages', 'subagent-core', 'src')

  // ① 类型面：barrel 导出新名、旧名零出现（不设别名）。
  const barrel = readFileSync(join(coreSrc, 'index.ts'), 'utf8')
  assert(barrel.includes('export type { SubagentSession'), 'barrel 导出拆解后类型 SubagentSession')
  assert(!barrel.includes('ExecutionRecord'), 'barrel 零旧名字面（无 @deprecated 别名）')
  const recordModel = readFileSync(join(coreSrc, 'execution', 'domain', 'record-model.ts'), 'utf8')
  assert(recordModel.includes('export interface SubagentSession'), '拆解后类型本体在 record-model.ts')
  assert(!/export (interface|type|const) ExecutionRecord/.test(recordModel), '旧名零声明（不设 @deprecated 别名，v13.1 裁决）')

  // ② SubagentExecutionStatus 值域保留（两态词 running|idle，唯一派生点同源）。
  assertEqual(MOD.INITIAL_RECORD_EVENT_FOLD_STATE.status, 'running', '出生语义 = running')
  const createdEvent = {
    type: 'record-created', seq: 1, ts: 1, id: 'sa-c1', agent: 'a', task: 't', slug: 's',
    origin: 'tool', rootSessionId: 'r', depth: 0, mode: 'background', startedAt: 1,
  }
  const settledEvent = {
    type: 'record-settled', seq: 2, ts: 2, stopReason: 'completed', endedAt: 2, turns: 1, totalTokens: 1,
  }
  assertEqual(MOD.deriveSubagentStatusFromEvents([createdEvent, settledEvent]), 'idle', '轮终后派生 = idle')

  // ③ 角色标记跨包往返（真 SubagentRecordStore transition 写点驱动）。
  const sessionsDir = join(WORK_ROOT, 'c1-sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const parentFile = join(sessionsDir, '2026-12-09T10-00-00-000Z_parent-sid.jsonl')
  const childFile = join(sessionsDir, '2026-12-09T10-00-01-000Z_child-sid.jsonl')
  const nestedFile = join(sessionsDir, '2026-12-09T10-00-02-000Z_nested-sid.jsonl')
  for (const f of [parentFile, childFile, nestedFile]) writeFileSync(f, '')
  const captured = []
  const { store } = makeSubagentStore('c1', captured)
  const ROOT_SID = 'root-sid'

  // 顶层：父会话 = 根会话（rootSessionId 供源）。
  const child = makeSubagentRecord('sa-c1-child', { sessionFile: childFile, rootSessionId: ROOT_SID })
  store.register(child)
  store.reportSessionTransition(child)
  assertEqual(MOD.readAgentBinding(childFile), { spawnSource: 'agent', parentAgentSessionId: ROOT_SID },
    '顶层角色标记：core 写点 → runtime 读侧契约一致')

  // 嵌套：父会话 = 父 record 的 session id（sessionFile 文件名解析），非 rootSessionId
  //（供源差异是本断言的核心：nested 的 sidecar 指 parent-sid，不是 root-sid）。
  const parent = makeSubagentRecord('sa-c1-parent', { sessionFile: parentFile, rootSessionId: ROOT_SID })
  store.register(parent)
  store.reportSessionTransition(parent)
  const nested = makeSubagentRecord('sa-c1-nested', {
    sessionFile: nestedFile, rootSessionId: ROOT_SID, parentRecordId: 'sa-c1-parent', depth: 1,
  })
  store.register(nested)
  store.reportSessionTransition(nested)
  assertEqual(MOD.readAgentBinding(nestedFile), { spawnSource: 'agent', parentAgentSessionId: 'parent-sid' },
    '嵌套父会话供源 = 父 record 的 session id（非根回退）')
  // 直调面：解析纯函数与供源函数（不经 store 内部路径，证据更直接）。
  assertEqual(MOD.sessionIdOfPiSessionFile(parentFile), 'parent-sid', 'sessionFile → sessionId 解析')
  assertEqual(
    MOD.parentAgentSessionIdOf(nested, (id) => (id === 'sa-c1-parent' ? parentFile : undefined)),
    'parent-sid',
    '供源函数：嵌套 → 父 record session id；顶层 → rootSessionId',
  )
  assertEqual(
    MOD.parentAgentSessionIdOf(child, () => undefined),
    ROOT_SID,
    '供源函数：无父 record 时回落根会话',
  )

  // ④ rebuildResult 旧签名在场（波 5 已落；拆解不搬不走旧名）。
  assert(typeof MOD.rebuildResult === 'function', 'rebuildResult 旧名在场')
  const sample = makeSubagentRecord('sa-c1-result', {
    turns: [makeTurn('alpha'), makeTurn('beta')],
  })
  assertEqual(MOD.rebuildResult(sample), 'alpha\n\nbeta', 'rebuildResult 聚合规则不变')

  // ⑤ tsc --noEmit 绿（subagent-core 包）。
  const tc = spawnSync('npx', ['tsc', '--noEmit'], {
    cwd: join(repoRoot, 'packages', 'subagent-core'),
    encoding: 'utf8',
    timeout: 180_000,
  })
  assert(tc.status === 0, `tsc --noEmit 绿（exit=${tc.status}）\n${tc.stdout ?? ''}\n${tc.stderr ?? ''}`)
  console.log('  UDS-C1 类型面/角色标记往返/写点驱动/rebuildResult/tsc 全部通过')
}

/**
 * UDS-C2：C 档静态门禁——subagent-core/src 全扫（排除 index/alias 文件名）零旧名字面。
 * 与 acceptance C2 的 grep 同语义（fs-walk 实现，报告扫描面）。
 */
async function udsC2() {
  const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
  const rootDir = join(repoRoot, 'packages', 'subagent-core', 'src')
  const hits = []
  let scanned = 0
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) {
        walk(p)
        continue
      }
      if (!name.endsWith('.ts')) continue
      if (name.includes('index') || name.includes('alias')) continue
      scanned += 1
      const content = readFileSync(p, 'utf8')
      if (content.includes('ExecutionRecord')) hits.push(p)
    }
  }
  walk(rootDir)
  assert(hits.length === 0, `旧名字面必须零出现（命中 ${hits.length} 处）：\n${hits.join('\n')}`)
  console.log(`  UDS-C2 扫描 ${scanned} 个 .ts（排除 index/alias 文件名）：零旧名字面`)
}

const CASES = {
  'UDS-T4': udsT4,
  'UDS-T6': udsT6,
  'UDS-T8': udsT8,
  'UDS-T9': udsT9,
  'UDS-T10': udsT10,
  'UDS-T11': udsT11,
  'UDS-D3': udsD3,
  'UDS-D4': udsD4,
  'UDS-D6': udsD6,
  'UDS-D8': udsD8,
  'UDS-D9': udsD9,
  'UDS-D10': udsD10,
  'UDS-D2': udsD2,
  'UDS-D5': udsD5,
  'UDS-B1': udsB1,
  'UDS-B2': udsB2,
  'UDS-R1': udsR1,
  'UDS-R2': udsR2,
  'UDS-R3': udsR3,
  'UDS-R4': udsR4,
  'UDS-R5': udsR5,
  'UDS-C1': udsC1,
  'UDS-C2': udsC2,
}

async function main() {
  const target = process.argv[2]
  if (target === undefined) {
    console.error(`usage: p-uds-delivery.mjs <${Object.keys(CASES).join('|')}>`)
    process.exit(1)
  }
  const run = CASES[target]
  if (run === undefined) {
    console.error(`unknown case: ${target}`)
    process.exit(1)
  }
  await load()
  try {
    await run()
    console.log(`${target} PASS`)
    process.exit(0)
  } catch (e) {
    console.log(`${target} FAIL`)
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e))
    process.exit(1)
  }
}

await main()
