#!/usr/bin/env node
/**
 * R1-04 wave-3 翻转探针（复审探针 r1-04-hook-reason-lost 的修复语义版）：core 在重拉前从
 * runtime 已广播的错误气泡捕获 hook 真实拒绝原因，toast {msg} 承载（P-05-04 同通道）——
 * 「重拉抹掉气泡」后 toast 不再只有 envelope 静态串。
 *
 * 场景：
 *   1 真实链路形态：气泡（真实原因）先入流 → envelope（静态串）后到 reject → 重拉前捕获
 *     → 重拉后气泡被基线抹掉，但 toast 原因段含 hook 真实原因（R1-04 翻转点）
 *   2 对照 hook 自身抛错形态（气泡 'Plugin hook error: …'）：同链路，toast 同样捕获
 *   3 对照 reply 失败臂：reason 短句进 toast（既有行为不变）
 *
 * 运行（cwd = packages/core）：
 *   pnpm exec tsx ../../scripts/probes/edit-resend/r1-04-hook-reason-toast.mjs
 */
import { effectScope } from 'vue'
import { pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const coreSrc = join(repoRoot, 'packages', 'core', 'src')
const { createChatStore } = await import(pathToFileURL(join(coreSrc, 'domain', 'chat', 'store.ts')).href)
const { createUseChat, resetChatModuleStateForTest } = await import(
  pathToFileURL(join(coreSrc, 'domain', 'chat', 'useChat.ts')).href
)

const OLD_TEXT = 'OLD-MSG-7c1e 旧消息原文'
const OLD_ASSISTANT_TEXT = '旧消息的回复'
const EDITED_TEXT = 'EDITED-MSG-9d2f 编辑后的文本'
// 插件 hook 给出的真实拒绝原因（dispatcher 原样放进 message.error 载荷）
const HOOK_REASON = '检测到疑似密钥（sk-…），已拦截发送'
// handler envelope 臂的静态串（session-message-handler.ts handleSessionEditAndResend blocked 分支）
const ENVELOPE_STATIC = 'Message blocked by plugin hook'

const results = []
const check = (id, ok, detail) => {
  results.push({ id, ok: !!ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

function buildHarness({ editAndResendImpl }) {
  const sid = `probe-r1-04-${Math.random().toString(16).slice(2)}`
  const scope = effectScope(true)
  const chat = scope.run(() => createChatStore())
  const streamHandlers = new Map()
  const toastCalls = []
  const restoreDraftCalls = []
  const observed = { bubbleAtRefetch: null, historyCalls: 0 }
  const baseline = [
    { id: 'old-u1', role: 'user', content: [{ type: 'text', text: OLD_TEXT }], status: 'complete', timestamp: 1 },
    { id: 'old-a1', role: 'assistant', content: OLD_ASSISTANT_TEXT, status: 'complete', timestamp: 2 },
  ]
  const chatApi = {
    editAndResend: async (...args) => editAndResendImpl({ sid, args, emit: (m) => streamHandlers.get(sid)?.(m) }),
    getHistory: async () => {
      observed.historyCalls += 1
      // 重拉时刻的分区快照：气泡此时是否在流（重拉前事实）
      observed.bubbleAtRefetch = JSON.stringify(chat.getMessages(sid)).includes(HOOK_REASON)
      return { messages: structuredClone(baseline), truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }
    },
    streamSubscribe: (s, h) => { streamHandlers.set(s, h); return () => streamHandlers.delete(s) },
    cancelDelivery: async () => ({ cancelled: true, content: OLD_TEXT }),
    submitDelivery: async () => ({ clientUuid: 'u-x', state: 'queued', lane: 'direct' }),
  }
  const deps = {
    chatApi,
    writeSegments: async () => undefined,
    getChatStore: () => chat,
    getSessionStore: () => ({ applySnapshot: () => {}, revive: () => {} }),
    getLiveStateStore: () => ({ applyLiveState: () => {}, liveStateOf: () => undefined, removeLiveState: () => {} }),
    toast: { error: (m) => toastCalls.push(m), warning: () => {}, info: () => {} },
    t: (k, params) => (params && params.msg !== undefined ? `${k}:${params.msg}` : k),
    restoreDraft: (s, payload) => restoreDraftCalls.push({ sid: s, ...payload }),
  }
  const useChat = createUseChat(deps)
  chat.appendUser(sid, [{ type: 'text', text: OLD_TEXT }], 'old-u1')
  chat.applyMessageEvent(sid, { type: 'message.message_start', payload: { sessionId: sid, messageId: 'old-a1' } })
  chat.applyMessageEvent(sid, { type: 'message.text_delta', payload: { sessionId: sid, delta: OLD_ASSISTANT_TEXT } })
  chat.applyMessageEvent(sid, { type: 'message.complete', payload: { sessionId: sid, stopReason: 'stop' } })
  return {
    sid, chat, toastCalls, restoreDraftCalls, observed,
    submitEdit: () => useChat.editAndResend(sid, 'old-u1', [{ type: 'text', text: EDITED_TEXT }]),
    dispose: () => scope.stop(),
  }
}

// ── 1) 真实链路形态：气泡（真实原因）先入流 → envelope（静态串）后到 reject → 重拉 ────────────
{
  const h = buildHarness({
    // 与运行时事实同构：dispatcher 先广播 message.error（真实原因），handler 再回静态串 envelope
    editAndResendImpl: ({ emit }) => {
      emit({ type: 'message.error', payload: { sessionId: 'x', message: HOOK_REASON } })
      const e = new Error(ENVELOPE_STATIC)
      e.code = 'message_blocked'
      throw e
    },
  })
  const result = await h.submitEdit()
  const partition = JSON.stringify(h.chat.getMessages(h.sid))
  const toastText = h.toastCalls.filter((m) => typeof m === 'string').join(' | ')
  check('前置：重拉时刻错误气泡在流（runtime 广播的真实原因已被 core 收到）', h.observed.bubbleAtRefetch === true, h.observed)
  check('重拉后气泡被基线抹掉（分区不再含真实原因——重拉收敛语义不变）', !partition.includes(HOOK_REASON), partition.slice(0, 200))
  check('翻转点：toast 原因段含 hook 真实拒绝原因（重拉前捕获，R1-04 wave-3）',
    result === false && h.toastCalls.length === 1 && toastText.includes(HOOK_REASON), { toastText })
  check('toast 原因段不再只有 envelope 静态串', !toastText.includes(ENVELOPE_STATIC), { toastText })
  h.dispose()
  resetChatModuleStateForTest()
}

// ── 2) 对照：hook 自身抛错形态（dispatcher 气泡 = 'Plugin hook error: <err>'），同链路同捕获 ───────
{
  const HOOK_ERR = 'Plugin hook error: TypeError: hook boom'
  const h = buildHarness({
    editAndResendImpl: ({ emit }) => {
      emit({ type: 'message.error', payload: { sessionId: 'x', message: HOOK_ERR } })
      const e = new Error(ENVELOPE_STATIC)
      e.code = 'message_blocked'
      throw e
    },
  })
  await h.submitEdit()
  const partition = JSON.stringify(h.chat.getMessages(h.sid))
  const toastText = h.toastCalls.filter((m) => typeof m === 'string').join(' | ')
  check('对照 hook 抛错形态：气泡详情被重拉抹掉但 toast 已捕获（同通道同语义）', !partition.includes(HOOK_ERR) && toastText.includes(HOOK_ERR), { toastText })
  h.dispose()
  resetChatModuleStateForTest()
}

// ── 3) 对照：气泡缺席形态回退 envelope 静态串；树未动的 reply 失败臂 reason 透传不变 ─────────────
{
  const h = buildHarness({
    // 无 message.error 广播（气泡缺席）：捕获回退 envelope message
    editAndResendImpl: () => {
      const e = new Error(ENVELOPE_STATIC)
      e.code = 'message_blocked'
      throw e
    },
  })
  await h.submitEdit()
  const toastText = h.toastCalls.filter((m) => typeof m === 'string').join(' | ')
  check('对照气泡缺席：toast 原因段回退 envelope message（静态串兜底）', toastText.includes(ENVELOPE_STATIC), { toastText })
  h.dispose()
  resetChatModuleStateForTest()
}
{
  const h = buildHarness({ editAndResendImpl: () => ({ sessionId: 'x', edited: false, error: 'busy', reason: 'session busy (occupancy)' }) })
  await h.submitEdit()
  const toastText = h.toastCalls.filter((m) => typeof m === 'string').join(' | ')
  check('对照 reply 失败臂：reason 短句进 toast（既有行为不变）', toastText.includes('session busy (occupancy)'), { toastText })
  h.dispose()
  resetChatModuleStateForTest()
}

const failed = results.filter((r) => !r.ok)
process.stdout.write(`SUMMARY r1-04-hook-reason-toast ${results.length - failed.length}/${results.length}\n`)
process.exit(failed.length > 0 ? 1 : 0)
