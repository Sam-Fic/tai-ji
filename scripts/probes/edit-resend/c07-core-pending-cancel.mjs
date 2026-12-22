#!/usr/bin/env node
/**
 * 攻击探针 C07-CORE（core useChat.editAndResend 双态路由的未送达分支）+ C09-SIDECAR（card-09）。
 *
 * 场景 X（card-07 契约 / card-08 身份）：目标为未送达内核条目，delivery.cancel reply 为
 *  {cancelled:false, reason:'already delivered'}（点击瞬间条目已注入的竞态落败形态）。断言：
 *  P-07-1/P-08-1 wave-1 修复后 editAndResendPendingTarget 消费 reply.cancelled——cancelled:false
 *  → 不截断不重发 + 按态 toast（editResendCancelRace，镜像撤回对已送达形态的处置）；
 *  cancelled:true → 继续「截断后重发」。
 *
 * 场景 Y（card-09 探针 1）：富消息（image 段，含密钥形态哨兵）编辑重发 → RPC 失败（busy /
 *  no-mapping / reject）时，编辑稿回填与 segments 随 RPC 载荷上网（[消息域重构] sidecar
 * 写归 runtime 受理时直写，core 零本地 sidecar 写入口，不再有 RPC 前孤儿 sidecar）。
 *
 * 真 createUseChat + 真 chat store；chatApi 端口替身。
 * 运行（cwd = packages/core）：pnpm exec tsx <abs>/c07-core-pending-cancel.mjs
 */
import { effectScope } from 'vue'
import { pathToFileURL } from 'node:url'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')
const coreSrc = join(repo, 'packages', 'core', 'src')
const { createChatStore } = await import(pathToFileURL(join(coreSrc, 'domain', 'chat', 'store.ts')).href)
const { createUseChat, ensureStreamSubscription, resetChatModuleStateForTest } = await import(pathToFileURL(join(coreSrc, 'domain', 'chat', 'useChat.ts')).href)

const results = []
function check(id, ok, detail) { results.push({ id, ok: !!ok }); process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`) }
let seq = 0
const TARGET = 'u-44444444-4444-4444-8444-444444444444'

function build({ deliveryEntries = [], cancelReply = { cancelled: true, content: 'OLD' }, editImpl } = {}) {
  const sid = `probe-core-${++seq}`
  const scope = effectScope(true)
  const chat = scope.run(() => createChatStore())
  const handlers = new Map()
  const calls = { cancel: [], editAndResend: [], submitDelivery: [], toast: [], drafts: [] }
  const chatApi = {
    cancelDelivery: async (s, c) => { calls.cancel.push({ s, c }); return cancelReply },
    editAndResend: async (...a) => { calls.editAndResend.push(a); return editImpl ? editImpl() : { sessionId: sid, edited: true, submit: { clientUuid: 'u-tree', state: 'queued', lane: 'direct' } } },
    submitDelivery: async (...a) => { calls.submitDelivery.push(a); return { clientUuid: a[2], state: 'queued', lane: 'direct' } },
    getHistory: async () => ({ messages: [], truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }),
    streamSubscribe: (s, h) => { handlers.set(s, h); return () => handlers.delete(s) },
  }
  const deps = {
    chatApi,
    getChatStore: () => chat,
    getSessionStore: () => ({ applySnapshot: () => {}, revive: () => {} }),
    getLiveStateStore: () => ({ applyLiveState: () => {}, liveStateOf: () => undefined, removeLiveState: () => {} }),
    toast: { error: (m) => calls.toast.push(m), warning: () => {}, info: () => {} },
    t: (k) => k,
    restoreDraft: (s, p) => calls.drafts.push({ s, ...p }),
  }
  const useChat = createUseChat(deps)
  chat.appendUser(sid, [{ type: 'text', text: 'OLD-MSG-7c1e 在途旧消息' }], TARGET)
  if (deliveryEntries.length > 0) {
    ensureStreamSubscription(sid, chat, deps.getSessionStore(), { chatApi: { streamSubscribe: chatApi.streamSubscribe, getHistory: chatApi.getHistory }, liveState: deps.getLiveStateStore(), toast: deps.toast, t: deps.t })
    handlers.get(sid)?.({ type: 'session.delivery', payload: { sessionId: sid, entries: deliveryEntries } })
  }
  return { sid, chat, calls, useChat, dispose: () => scope.stop() }
}

// ── X：cancel 竞态落败（cancelled:false）──────────────────────────────────────
for (const [label, reply] of [
  ['already-delivered', { cancelled: false, reason: 'already delivered' }],
  ['not-found', { cancelled: false, reason: 'not found' }],
  ['persist-failed', { cancelled: false, reason: 'persist failed' }],
]) {
  const h = build({ deliveryEntries: [{ clientUuid: TARGET, preview: 'OLD', state: 'queued', lane: 'queued' }], cancelReply: reply })
  const ok = await h.useChat.editAndResend(h.sid, TARGET, [{ type: 'text', text: 'EDITED-MSG-9d2f 编辑稿' }])
  // P-07-1 wave-1 修复：cancelled=false 被消费 → 不截断不重发（零 submit、零树回退 RPC、
  // 零草稿动作）+ 按态 toast（镜像撤回 revokeDeliveredRace 的「竞态落败不静默」处置）
  check(`X-${label}: cancelled=false 被消费 → 不截断不重发 + toast`, ok === false && h.calls.submitDelivery.length === 0 && h.calls.editAndResend.length === 0 && h.calls.toast.length === 1 && h.calls.toast[0].includes('editResendCancelRace') && h.calls.drafts.length === 0, { ok, submit: h.calls.submitDelivery.length, treeRpc: h.calls.editAndResend.length, toast: h.calls.toast, drafts: h.calls.drafts.length })
  h.dispose(); resetChatModuleStateForTest()
}
// 对照（正）：cancelled:true 时正常走 cancel + 普通发送
{
  const h = build({ deliveryEntries: [{ clientUuid: TARGET, preview: 'OLD', state: 'queued', lane: 'queued' }], cancelReply: { cancelled: true, content: 'OLD' } })
  const ok = await h.useChat.editAndResend(h.sid, TARGET, [{ type: 'text', text: 'EDITED-MSG-9d2f 编辑稿' }])
  check('X-CONTROL cancelled:true → cancel + 普通发送', ok === true && h.calls.cancel.length === 1 && h.calls.submitDelivery.length === 1 && h.calls.editAndResend.length === 0, {})
  h.dispose(); resetChatModuleStateForTest()
}
// ── Y：富消息 segments 随 RPC 载荷上网（失败路径编辑稿回填，core 零本地 sidecar 写）────
const SECRET = 'sk-probe-SECRET-9f3a7c21'
const imageSeg = { type: 'image', data: 'data:image/png;base64,AAAA', mimeType: 'image/png' }
const failures = [
  ['busy-reply', () => ({ sessionId: 'x', edited: false, error: 'busy' })],
  ['no-mapping-reply', () => ({ sessionId: 'x', edited: false, error: 'no-mapping' })],
  ['message_blocked-reject', () => { const e = new Error('blocked'); e.code = 'message_blocked'; throw e }],
  ['transport-reject', () => { throw new Error('ws disconnected') }],
]
for (const [label, impl] of failures) {
  const h = build({ editImpl: impl })
  const ok = await h.useChat.editAndResend(h.sid, TARGET, [{ type: 'text', text: `编辑稿含密钥 password=${SECRET}` }, imageSeg])
  const rpcSegments = JSON.stringify(h.calls.editAndResend[0]?.[3] ?? null)
  const draftRestored = h.calls.drafts.length === 1 && String(h.calls.drafts[0]?.text ?? '').includes(SECRET)
  check(`Y-${label}: RPC 失败回填编辑稿 + segments 随 RPC 载荷上网`, ok === false && h.calls.editAndResend.length === 1 && rpcSegments.includes(SECRET) && rpcSegments.includes('image') && draftRestored, { ok, rpcSegments, draftRestored })
  h.dispose(); resetChatModuleStateForTest()
}
// 对照（正）：纯文本编辑失败同样回填编辑稿，RPC 载荷无 image 段
{
  const h = build({ editImpl: () => ({ sessionId: 'x', edited: false, error: 'busy' }) })
  const ok = await h.useChat.editAndResend(h.sid, TARGET, [{ type: 'text', text: `纯文本 password=${SECRET}` }])
  const rpcSegments = JSON.stringify(h.calls.editAndResend[0]?.[3] ?? null)
  check('Y-CONTROL 纯文本失败：编辑稿回填且 RPC 载荷无 image 段', ok === false && h.calls.drafts.length === 1 && rpcSegments.includes(SECRET) && !rpcSegments.includes('image'), { ok, rpcSegments })
  h.dispose(); resetChatModuleStateForTest()
}
const failed = results.filter((r) => !r.ok)
console.log(`SUMMARY ${results.length - failed.length}/${results.length} attack assertions true (c07-core-pending-cancel)`)
process.exit(0)
