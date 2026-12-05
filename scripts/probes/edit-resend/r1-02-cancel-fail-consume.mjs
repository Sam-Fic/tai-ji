#!/usr/bin/env node
/**
 * R1-02 wave-3 翻转探针（复审探针 r1-02-cancel-persist-failed-outbound 的修复语义版）：
 * 编排 finally 消费 cancel 结果——撤销未兑现（终局记录落盘失败）时 reply 升级不确定族
 * nav-failed + 防御性失效（invalidateDerived + notifyEntryInvalidation = UI 重拉收敛触发源）。
 *
 * 注入点不变：cancel 的终局记录落盘（DeliveryStore.ack）抛 DeliveryAckPersistError——条目
 * parkAsFailed 留守 active 集，hold 释放后 deliverOne 续走。该出站残余为内核 persist 失败期
 * 既有暴露面（登记取舍，见 design 显式不做表 card-05/3 行），本探针如实断言残余仍在：
 * 编排侧的可见面收敛（回执不再自述确定态 + 重拉触发）是部分修的交付面。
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
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === SID ? view : undefined),
      ensureActive: async () => client,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => messageBus,
      createDeliveryStore: () => store,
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
  const stateOf = () => {
    const full = registry.entries(SID)
    const a = full?.active.find((e) => e.id === EDIT_UUID)?.state
    return a ? `active:${a}` : `final:${full?.tombstones.find((t) => t.id === EDIT_UUID)?.state ?? 'absent'}`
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

// ── 对照：store 健康（撤销成功）───────────────────────────────────────────────
{
  const { h, reply, outbound, invalidations } = await run(false)
  check('对照：reply edited:false / extension-missing（撤销成功时失败点自述成立）', reply?.ok === false && reply?.error === 'extension-missing', reply)
  check('对照：受理条目撤销成功 → final:cancelled，零出站',
    h.stateOf() === 'final:cancelled' && outbound.length === 0, { state: h.stateOf(), outbound: outbound.length })
  check('对照：撤销成功路径不触发防御性失效（升级逻辑不误伤）', invalidations.length === 0, invalidations)
  h.registry.dispose(h.SID)
}

// ── 注入：终局记录落盘失败（撤销未兑现）──────────────────────────────────────
{
  const { h, reply, outbound, invalidations, warns } = await run(true)
  info('reply', reply)
  info('entry-state', h.stateOf())
  info('invalidations', invalidations)
  check('注入：cancel 未兑现 warn 留痕', warns.some((w) => w.includes('accepted entry not cancelled')), warns.filter((w) => w.includes('cancel')))
  check('注入：reply 升级不确定族 nav-failed（不再自述 extension-missing 确定态，R1-02 翻转点）',
    reply?.ok === false && reply?.error === 'nav-failed', reply)
  check('注入：防御性失效已触发（invalidateDerived + notifyEntryInvalidation = UI 重拉收敛触发源）',
    invalidations.includes('invalidateDerivedState:' + h.SID) && invalidations.includes('notifyEntryInvalidation:' + h.SID), invalidations)
  check('注入：条目 failed 留守 active（登记残余的内核形态如实呈现）', h.stateOf() === 'active:failed', { state: h.stateOf() })
  check('注入：出站残余仍发生（内核 persist 失败期出站不可阻——登记取舍，编排侧无出站闸）',
    outbound.length === 1, { outbound: outbound.length })
  check('注入：磁盘 outbox 仍留未终局记录（重启重放会再投一次——登记残余同面）', h.records.has(EDIT_UUID), [...h.records.keys()])
  h.registry.dispose(h.SID)
}

rmSync(dataDir, { recursive: true, force: true })
process.exit(finish('r1-02-cancel-fail-consume'))
