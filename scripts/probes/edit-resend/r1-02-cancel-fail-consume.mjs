#!/usr/bin/env node
/**
 * R1-02 翻转探针（受理后置契约版）：受理是编排最后一步，信号终态码（extension-missing /
 * pi-reclaimed）在受理之前失败——零受理零出站零派生态失效，finally 无受理条目可撤
 *（旧「编排 finally 消费 cancel 结果 → 撤销未兑现升级 nav-failed」族随受理后置退役）。
 *
 * 注入点仍保留：旧 DeliveryStore.ack 落盘失败注入（ackFail）已不可达（无受理步，零 ack），
 * 两种注入下行为同构。
 *
 * 运行（cwd = packages/runtime）：
 *   pnpm exec tsx ../../scripts/probes/edit-resend/r1-02-cancel-fail-consume.mjs
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  EditResendOrchestrator,
  createSessionDeliveryRegistry,
  MessageDispatcher,
  standardTree,
  mkResults,
  repoRoot,
} from './a-lib.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'r1-02-'))
process.env.TAIJI_AGENT_DATA_DIR = dataDir
// 与 runtime 同一模块实例（realpath 规避 symlink；instanceof 判定依赖类身份同一）
const kernelPkg = realpathSync(join(repoRoot, 'packages', 'runtime', 'node_modules', '@zhushanwen', 'session-delivery'))
const { DeliveryAckPersistError } = await import(pathToFileURL(join(kernelPkg, 'src', 'index.ts')).href)

const { check, info, finish } = mkResults()
const TARGET_UUID = 'u-22222222-2222-4222-8222-222222222222'
const EDIT_UUID = 'u-33333333-3333-4333-8333-333333333333'
const EDITED_TEXT = 'EDITED-R1-02 编辑后的文本'
const ticks = async (n = 30) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 3)) }

/** ackFail=true：persist 正常、ack（终局记录落盘）对编辑稿条目抛 DeliveryAckPersistError。 */
function build({ ackFail }) {
  const SID = 'probe-r1-02'
  const tree = standardTree(TARGET_UUID)
  const promptCalls = []
  const published = []
  const invalidations = []
  const view = {
    id: SID, cwd: '/probe/workspace', label: 'probe', modelId: 'm1', createdAt: 1, lastActiveAt: 1, tokenCount: 0,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
  }
  const client = {
    prompt: async (text) => {
      promptCalls.push(text)
      if (!String(text).startsWith('/__taiji_nav__')) {
        tree.entries = [...tree.entries, { type: 'message', id: `u${++tree.seq}`, parentId: tree.leafId, message: { role: 'user', content: text } }]
        tree.leafId = tree.entries[tree.entries.length - 1].id
      }
      return {}
    },
    getEntries: async () => ({ data: { entries: [...tree.entries], leafId: tree.leafId } }),
    touchActivity: () => {},
    getCommands: async () => [], // __taiji_nav__ 未注册 → 信令终态码 extension-missing（受理之后的失败分支）
    onEvent: () => () => {},
    clearQueue: async () => ({ steering: [], followUp: [] }),
    abort: async () => {},
  }
  const records = new Map()
  const terminal = new Set()
  const store = {
    persist: (r) => { records.set(r.id, r) },
    ack: (id) => {
      if (ackFail && id === EDIT_UUID) throw new DeliveryAckPersistError(id, 'cancelled')
      terminal.add(id); records.delete(id)
    },
    discard: (id) => { records.delete(id) },
    loadUndelivered: () => [...records.values()],
    loadTerminalIds: () => [...terminal],
    hasTerminal: (id) => terminal.has(id),
  }
  const messageBus = { publish: (_sid, msg) => published.push(msg) }
  const outboxMem = new Map()
  const outboxStore = {
    load: (sid) => outboxMem.get(sid) ?? { pending: [], lastDelivered: null },
    save: (sid, state) => { outboxMem.set(sid, state) },
  }
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === SID ? view : undefined),
      ensureActive: async () => client,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => messageBus,
      createDeliveryStore: () => store,
      outboxStore,
    },
    { inject: async (_c, text) => ({ text, notices: [] }) },
  )
  const svc = { ensureActive: async () => client, getSessionByClient: () => view, persistSessionOutcome: () => {}, clearSessionOutcome: () => {}, getSession: () => view, removeSessionEntry: () => {}, detachSession: () => {} }
  const dispatcher = new MessageDispatcher(svc, { getClient: () => client }, { record: () => {} }, messageBus)
  dispatcher.setDeliveryRegistry(registry)
  const orchestrator = new EditResendOrchestrator({
    getSession: (sid) => (sid === SID ? view : undefined),
    ensureActive: async () => client,
    hasRunningWorkflow: async () => false,
    invalidateDerivedState: (sid) => { invalidations.push('invalidateDerivedState:' + sid) },
    notifyEntryInvalidation: (sid) => { invalidations.push('notifyEntryInvalidation:' + sid) },
    registry: () => registry,
    sendSystemCommand: (sid, line, req) => dispatcher.sendSystemCommand(sid, line, req),
    sendMessage: (sid, content, images, clientUuid) => dispatcher.sendMessage(sid, content, images, clientUuid),
  })
  // 两态内核（outbox pending + 内核 active）：终态无 tombstone 分区，absent = 两处均无条目
  const stateOf = () => {
    const id = EDIT_UUID.startsWith('u-') ? EDIT_UUID.slice(2) : EDIT_UUID
    const full = registry.entries(SID)
    const a = full?.active.find((e) => e.id === id)?.state
    if (a) return `active:${a}`
    const pending = outboxMem.get(SID)?.pending?.find((m) => m.messageId === id)
    if (pending !== undefined) return pending.lastError !== undefined ? 'outbox:failed' : 'outbox:pending'
    return 'final:absent'
  }
  return { SID, tree, promptCalls, published, invalidations, registry, orchestrator, stateOf, records }
}

async function run(ackFail) {
  const h = build({ ackFail })
  const origWarn = console.warn
  const warns = []
  console.warn = (...a) => { warns.push(a.map(String).join(' ')) }
  const reply = await h.orchestrator.editAndResend(h.SID, TARGET_UUID, EDITED_TEXT, EDIT_UUID)
  await ticks()
  console.warn = origWarn
  const outbound = h.promptCalls.filter((t) => String(t).startsWith(EDITED_TEXT))
  return { h, reply, outbound, warns, invalidations: h.invalidations, records: h.records }
}

// ── 对照 / 注入：信号终态码 extension-missing 均在受理之前失败，两形态行为同构 ────────
for (const ackFail of [false, true]) {
  const label = ackFail ? '注入' : '对照'
  const { h, reply, outbound, invalidations, warns, records } = await run(ackFail)
  info(`${label}-reply`, reply)
  info(`${label}-entry-state`, h.stateOf())
  info(`${label}-invalidations`, invalidations)
  check(`${label}：reply edited:false / extension-missing（信令终态码原样透传）`,
    reply?.ok === false && reply?.error === 'extension-missing', reply)
  check(`${label}：零受理（outbox 与内核均无编辑稿条目）+ 零出站`,
    h.stateOf() === 'final:absent' && outbound.length === 0, { state: h.stateOf(), outbound: outbound.length })
  check(`${label}：零派生态失效（失败点在复核与失效段之前）`, invalidations.length === 0, invalidations)
  check(`${label}：零 ack 触达（受理步未到，旧 DeliveryStore 注入不可达）`,
    records.size === 0 && warns.every((w) => !w.includes('accepted entry not cancelled')), { records: [...records.keys()], warns })
  h.registry.dispose(h.SID)
}

rmSync(dataDir, { recursive: true, force: true })
process.exit(finish('r1-02-cancel-fail-consume'))
