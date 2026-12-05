#!/usr/bin/env node
/**
 * B12 探针：core editAndResend 双态路由（edit-resend acceptance B12 行，设计难点 8）。
 *
 * 轻量形态：与 B10 同形态（脚本化 `chatApi` 端口替身驱动真实 `createUseChat` 与真实 chat
 * store），另以预置内核条目三态（queued / in-flight / 失败）驱动双态路由两分支——内核条目
 * 经真实 `session.delivery` 帧通路入派生视图（handleSessionDelivery → replaceDeliveryProjection
 * 单一数据源）。
 *
 * 哨兵（acceptance 断言清单 B12 行为准）：
 *   NONDELIVERED_TARGET_CANCEL_RESEND  未送达内核条目（queued / in-flight / 失败三态逐一）
 *                                      为编辑目标时 delivery.cancel 被调用且
 *                                      chatApi.editAndResend（树回退 RPC）未被调用，
 *                                      普通发送受理记账路径完成
 *   DELIVERED_TARGET_TREE_REWIND       目标条目 state === 'delivered'（或无内核条目）时
 *                                      chatApi.editAndResend 被调用且 delivery.cancel
 *                                      未被调用
 *
 * 运行（acceptance case 表命令，cwd = packages/core）：
 *   pnpm --filter @taiji/core exec tsx ../../scripts/probes/edit-resend/core-dual-route.mjs
 *
 * 退出码契约：0 = 哨兵全 PASS；1 = 任一 FAIL。
 */
import { effectScope } from 'vue'
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const coreSrc = resolve(here, '..', '..', '..', 'packages', 'core', 'src')
const { createChatStore } = await import(pathToFileURL(join(coreSrc, 'domain', 'chat', 'store.ts')).href)
const { createUseChat, ensureStreamSubscription, resetChatModuleStateForTest } = await import(
  pathToFileURL(join(coreSrc, 'domain', 'chat', 'useChat.ts')).href
)

const OLD_TEXT = 'OLD-MSG-7c1e 在途旧消息'
const EDITED_TEXT = 'EDITED-MSG-9d2f 编辑后的文本'
const TARGET_UUID = 'u-44444444-4444-4444-8444-444444444444'

const results = []
function check(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

let sidSeq = 0

/**
 * harness：新 effectScope + 真实 store/useChat。deliveryEntries 预置内核条目态（经真实
 * session.delivery 帧到达）；cancelDelivery / editAndResend / submitDelivery 调用记录外露。
 */
function buildHarness({ deliveryEntries = [] } = {}) {
  const sid = `probe-b12-${++sidSeq}`
  const scope = effectScope(true)
  const chat = scope.run(() => createChatStore())
  const streamHandlers = new Map()
  const calls = { cancel: [], editAndResend: [], submitDelivery: [] }
  const restoreDraftCalls = []

  const chatApi = {
    cancelDelivery: async (s, clientUuid) => {
      calls.cancel.push({ sid: s, clientUuid })
      return { cancelled: true, content: OLD_TEXT }
    },
    editAndResend: async (...args) => {
      calls.editAndResend.push(args)
      return { sessionId: sid, edited: true, submit: { clientUuid: 'u-tree', state: 'in-flight', lane: 'direct' } }
    },
    submitDelivery: async (...args) => {
      calls.submitDelivery.push(args)
      return { clientUuid: 'u-resend', state: 'in-flight', lane: 'direct' }
    },
    getHistory: async () => ({ messages: [], truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }),
    streamSubscribe: (s, h) => {
      streamHandlers.set(s, h)
      return () => streamHandlers.delete(s)
    },
  }
  const deps = {
    chatApi,
    writeSegments: async () => undefined,
    getChatStore: () => chat,
    getSessionStore: () => ({ applySnapshot: () => {}, revive: () => {} }),
    getLiveStateStore: () => ({ applyLiveState: () => {}, liveStateOf: () => undefined, removeLiveState: () => {} }),
    toast: { error: () => {}, warning: () => {}, info: () => {} },
    t: (k) => k,
    restoreDraft: (s, payload) => restoreDraftCalls.push({ sid: s, ...payload }),
  }
  const useChat = createUseChat(deps)

  // 种子：目标 user 气泡（live 形态）→ 会话级流订阅（模块级 ensureStreamSubscription，与
  // 生产 send/editAndResend 同一入口）→ session.delivery 帧预置内核条目态（真实帧通路）
  chat.appendUser(sid, [{ type: 'text', text: OLD_TEXT }], TARGET_UUID)
  if (deliveryEntries.length > 0) {
    ensureStreamSubscription(sid, chat, deps.getSessionStore(), {
      chatApi: { streamSubscribe: chatApi.streamSubscribe, getHistory: chatApi.getHistory },
      liveState: deps.getLiveStateStore(),
      toast: deps.toast,
      t: deps.t,
    })
    streamHandlers.get(sid)?.({ type: 'session.delivery', payload: { sessionId: sid, entries: deliveryEntries } })
  }

  const submitEdit = () => useChat.editAndResend(sid, TARGET_UUID, [{ type: 'text', text: EDITED_TEXT }])
  const dispose = () => scope.stop()
  return {
    sid, chat, calls, submitEdit, dispose,
    partitionText: () => JSON.stringify(chat.getMessages(sid)),
    inflight: () => chat.getInflight(sid),
  }
}

// ── 1) NONDELIVERED_TARGET_CANCEL_RESEND：queued / in-flight / 失败三态逐一 ──
{
  // direct lane 失败条目（E-35：保留对话流气泡且无队列区重试行）+ queued/queued lane 两态
  const states = [
    { state: 'queued', lane: 'queued' },
    { state: 'in-flight', lane: 'queued' },
    { state: 'failed', lane: 'direct' },
  ]
  const perState = []
  for (const st of states) {
    const h = buildHarness({ deliveryEntries: [{ clientUuid: TARGET_UUID, preview: OLD_TEXT, state: st.state, lane: st.lane }] })
    const result = await h.submitEdit()
    const cancelCalled = h.calls.cancel.length === 1 && h.calls.cancel[0].clientUuid === TARGET_UUID
    const treeRpcNotCalled = h.calls.editAndResend.length === 0
    const normalSendAccepted = h.calls.submitDelivery.length === 1 && h.inflight() === 1
    perState.push({ state: st.state, result: result === true, cancelCalled, treeRpcNotCalled, normalSendAccepted })
    h.dispose()
    resetChatModuleStateForTest()
  }
  const allOk = perState.every((p) => p.result && p.cancelCalled && p.treeRpcNotCalled && p.normalSendAccepted)
  check('NONDELIVERED_TARGET_CANCEL_RESEND', allOk, perState)
}

// ── 2) DELIVERED_TARGET_TREE_REWIND：delivered 条目 + 无内核条目两形态 ───────
{
  const variants = [
    { label: 'delivered', deliveryEntries: [{ clientUuid: TARGET_UUID, preview: OLD_TEXT, state: 'delivered', lane: 'direct' }] },
    { label: 'no-entry', deliveryEntries: [] },
  ]
  const perVariant = []
  for (const v of variants) {
    const h = buildHarness({ deliveryEntries: v.deliveryEntries })
    const result = await h.submitEdit()
    const treeRpcCalled = h.calls.editAndResend.length === 1
      && h.calls.editAndResend[0][0] === h.sid
      && h.calls.editAndResend[0][2] === `EDITED-MSG-9d2f 编辑后的文本`
    const cancelNotCalled = h.calls.cancel.length === 0
    // 树回退路径成功臂：applyAcceptedSubmit 受理记账（新气泡上屏 + inflight 记账）
    const accepted = h.inflight() === 1
    perVariant.push({ label: v.label, result: result === true, treeRpcCalled, cancelNotCalled, accepted })
    h.dispose()
    resetChatModuleStateForTest()
  }
  const allOk = perVariant.every((p) => p.result && p.treeRpcCalled && p.cancelNotCalled && p.accepted)
  check('DELIVERED_TARGET_TREE_REWIND', allOk, perVariant)
}

const failed = results.filter((r) => !r.ok)
process.stdout.write(`SUMMARY ${results.length - failed.length}/${results.length} sentinels pass (core-dual-route)\n`)
process.exit(failed.length > 0 ? 1 : 0)
