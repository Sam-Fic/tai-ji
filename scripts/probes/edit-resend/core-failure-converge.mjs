#!/usr/bin/env node
/**
 * B10 探针：core editAndResend 失败收敛表（edit-resend acceptance B10 行）。
 *
 * 轻量形态：脚本化 `chatApi` 端口替身驱动真实 `createUseChat` 与真实 chat store
 *（createChatStore，vue effectScope 装配）。错误气泡经真实流式订阅回调
 *（store.applyMessageEvent → effects registry terminalErrorEffect）注入——「runtime 已广播
 * 错误气泡」的真实 core 侧事实。
 *
 * 哨兵（acceptance 断言清单 B10 行为准；c2 outbox 先行重排 wave-2.5 同步——message_blocked /
 * delivery_unsupported 发生在受理阶段（树未动族）：重拉 + 回填 + toast 承载原因）：
 *   SUCCESS_PATH_TRUNCATE_THEN_ACCEPT  端口替身被调用时目标及其后消息已不在分区；reply 后
 *                                      新 user 气泡在分区尾部、inflight = 1
 *   TREE_UNCHANGED_REFETCHED           edited:false 六码逐一 + 传输级 reject → getHistory
 *                                      各恰好一次且分区经 reconcileHistory 恢复
 *   BLOCKED_REFETCHED_REASON_TOASTED   message_blocked 拒绝（受理阶段、树未动）→ getHistory
 *                                      恰一次、分区恢复、sendFailed toast 承载原因、气泡不保留
 *   UNSUPPORTED_REFETCHED              delivery_unsupported → getHistory 恰一次 + sendFailed
 *                                      toast + 回填（warn 留装配线索）
 *   DRAFT_RESTORED_ON_EVERY_FAILURE    每种失败 restoreDraft 恰一次且 text = 编辑稿全文
 *
 * 运行（acceptance case 表命令，cwd = packages/core）：
 *   pnpm --filter @taiji/core exec tsx ../../scripts/probes/edit-resend/core-failure-converge.mjs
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
const { createUseChat, resetChatModuleStateForTest } = await import(
  pathToFileURL(join(coreSrc, 'domain', 'chat', 'useChat.ts')).href
)

const OLD_TEXT = 'OLD-MSG-7c1e 旧消息原文'
const OLD_ASSISTANT_TEXT = '旧消息的回复'
const EDITED_TEXT = 'EDITED-MSG-9d2f 编辑后的文本'
const SIX_CODES = ['busy', 'no-mapping', 'extension-missing', 'nav-failed', 'pi-reclaimed', 'workflow-running']
const EDIT_TOAST_KEY_BY_CODE = {
  busy: 'composable.editResendBusy',
  'no-mapping': 'composable.editResendNoMapping',
  'extension-missing': 'composable.editResendExtensionMissing',
  'nav-failed': 'composable.editResendNavFailed',
  'pi-reclaimed': 'composable.editResendPiReclaimed',
  'workflow-running': 'composable.editResendWorkflowRunning',
}

const results = []
function check(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function info(id, detail) {
  process.stdout.write(`INFO ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

let sidSeq = 0

/**
 * 每 check 独立 harness：新 effectScope + 真实 store/useChat + 端口替身（调用记录外露）。
 * opts.editAndResendImpl(err) → 端口替身实现；getHistory impl 返回可恢复基线。
 */
function buildHarness(opts = {}) {
  const sid = `probe-b10-${++sidSeq}`
  const scope = effectScope(true)
  const chat = scope.run(() => createChatStore())
  const streamHandlers = new Map()
  let historyCalls = 0
  const calls = { editAndResend: 0, partitionAtCall: null, argsAtCall: null }
  const restoreDraftCalls = []
  const toastCalls = []

  const baseline = [
    { id: 'old-u1', role: 'user', content: [{ type: 'text', text: OLD_TEXT }], status: 'complete', timestamp: 1 },
    { id: 'old-a1', role: 'assistant', content: OLD_ASSISTANT_TEXT, status: 'complete', timestamp: 2 },
  ]
  const chatApi = {
    editAndResend: async (...args) => {
      calls.editAndResend += 1
      calls.argsAtCall = args
      // 调用时刻分区快照（乐观截断断言输入——目标及其后消息应已不在分区）
      calls.partitionAtCall = JSON.stringify(chat.getMessages(sid))
      return opts.editAndResendImpl
        ? opts.editAndResendImpl({ sid, emit: (m) => streamHandlers.get(sid)?.(m) })
        : { sessionId: sid, edited: true, submit: { clientUuid: 'u-new', state: 'in-flight', lane: 'direct' } }
    },
    getHistory: async () => {
      historyCalls += 1
      return { messages: structuredClone(baseline), truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }
    },
    streamSubscribe: (s, h) => {
      streamHandlers.set(s, h)
      return () => streamHandlers.delete(s)
    },
    cancelDelivery: async () => ({ cancelled: true, content: OLD_TEXT }),
    submitDelivery: async () => ({ clientUuid: 'u-x', state: 'in-flight', lane: 'direct' }),
  }
  const deps = {
    chatApi,
    writeSegments: async () => undefined,
    getChatStore: () => chat,
    getSessionStore: () => ({ applySnapshot: () => {}, revive: () => {} }),
    getLiveStateStore: () => ({
      applyLiveState: () => {},
      liveStateOf: () => undefined,
      removeLiveState: () => {},
    }),
    toast: {
      error: (m) => toastCalls.push(m),
      warning: () => {},
      info: () => {},
    },
    // 最小插值（{msg} 段回填）——toast 原因段承载断言的数据面（真实 i18n 语义的键级近似）
    t: (k, params) => (params && params.msg !== undefined ? `${k}:${params.msg}` : k),
    restoreDraft: (s, payload) => restoreDraftCalls.push({ sid: s, ...payload }),
  }
  const useChat = createUseChat(deps)

  /** 种子分区：旧 user 气泡（live 形态 appendUser）+ 旧 assistant（真实流帧 message_start→text_delta→complete）。 */
  function seed() {
    chat.appendUser(sid, [{ type: 'text', text: OLD_TEXT }], 'old-u1')
    chat.applyMessageEvent(sid, { type: 'message.message_start', payload: { sessionId: sid, messageId: 'old-a1' } })
    chat.applyMessageEvent(sid, { type: 'message.text_delta', payload: { sessionId: sid, delta: OLD_ASSISTANT_TEXT } })
    chat.applyMessageEvent(sid, { type: 'message.complete', payload: { sessionId: sid, stopReason: 'stop' } })
  }

  const submitEdit = () => useChat.editAndResend(sid, 'old-u1', [{ type: 'text', text: EDITED_TEXT }])
  const dispose = () => scope.stop()
  return {
    sid, chat, calls, toastCalls, restoreDraftCalls, seed, submitEdit, dispose,
    historyCount: () => historyCalls,
    partitionText: () => JSON.stringify(chat.getMessages(sid)),
    inflight: () => chat.getInflight(sid),
  }
}

function draftCallsFor(h) {
  return h.restoreDraftCalls.filter((c) => c.text === EDITED_TEXT)
}

// ── 1) SUCCESS_PATH_TRUNCATE_THEN_ACCEPT ─────────────────────────────────────
{
  const h = buildHarness()
  h.seed()
  const ok = await h.submitEdit()
  const atCall = h.calls.partitionAtCall ?? ''
  const truncatedBeforeRpc = h.calls.editAndResend === 1 && !atCall.includes('OLD-MSG-7c1e')
  const msgs = h.chat.getMessages(h.sid)
  const tail = msgs[msgs.length - 1]
  const tailText = JSON.stringify(tail?.content ?? '')
  const tailIsEditedUser = tail?.role === 'user' && tailText.includes('EDITED-MSG-9d2f')
  check('SUCCESS_PATH_TRUNCATE_THEN_ACCEPT', ok === true && truncatedBeforeRpc && tailIsEditedUser && h.inflight() === 1,
    `ok=${ok} truncated=${truncatedBeforeRpc} tail=${tail?.role}:${tailText} inflight=${h.inflight()}`)
  h.dispose()
  resetChatModuleStateForTest()
}

// ── 2) TREE_UNCHANGED_REFETCHED：六码逐一 + 传输级，各恰好重拉一次且分区恢复 ──
{
  const failures = [
    ...SIX_CODES.map((code) => ({
      label: `code:${code}`,
      impl: () => ({ sessionId: 'x', edited: false, error: code }),
      expectToast: EDIT_TOAST_KEY_BY_CODE[code],
    })),
    {
      label: 'transport',
      impl: () => { throw new Error('ws disconnected') }, // 无 code = 传输级
      expectToast: 'composable.sendFailed',
    },
  ]
  const perFailure = []
  for (const f of failures) {
    const h = buildHarness({ editAndResendImpl: f.impl })
    h.seed()
    const before = h.historyCount()
    const result = await h.submitEdit()
    const refetchedOnce = h.historyCount() === before + 1
    const restored = h.partitionText().includes('OLD-MSG-7c1e') && h.partitionText().includes(OLD_ASSISTANT_TEXT)
    const toasted = h.toastCalls.some((m) => typeof m === 'string' && m.startsWith(f.expectToast))
    const drafted = draftCallsFor(h).length === 1
    perFailure.push({ label: f.label, result: result === false, refetchedOnce, restored, toasted, drafted })
    h.dispose()
    resetChatModuleStateForTest()
  }
  const allOk = perFailure.every((p) => p.result && p.refetchedOnce && p.restored && p.toasted && p.drafted)
  check('TREE_UNCHANGED_REFETCHED', allOk, perFailure)
  // DRAFT_RESTORED_ON_EVERY_FAILURE 的本组证据（七种失败各回填一次）
  check('DRAFT_RESTORED_ON_EVERY_FAILURE_UNCHANGED_FAMILY', allOk && perFailure.every((p) => p.drafted),
    perFailure.map((p) => `${p.label}:draft=${p.drafted}`).join(' '))
}

// ── 3) BLOCKED_REFETCHED_REASON_TOASTED：message_blocked（c2：受理阶段、树未动族）──────
{
  // message_blocked：错误气泡先经真实流帧入流（runtime 已广播形态），RPC 后到 reject——
  // c2 收敛 = 重拉 + 回填 + toast 承载原因（重拉抹掉气泡，toast 是唯一可见面）
  const h = buildHarness({
    editAndResendImpl: ({ emit }) => {
      emit({ type: 'message.error', payload: { sessionId: 'x', message: '被插件拦截' } })
      const e = new Error('Message blocked by plugin hook')
      e.code = 'message_blocked'
      throw e
    },
  })
  h.seed()
  const before = h.historyCount()
  const result = await h.submitEdit()
  // 重拉恰一次、旧消息回流（树未动基线恢复）、sendFailed toast 承载 hook 拒绝原因
  //（R1-04 wave-3：原因 = 重拉前从错误气泡捕获的 hook 真实拒绝原因，不再静态串——
  // 修复前本断言固化「toast 只含 envelope 静态串」的有损形态，随修复翻转）
  const refetched = h.historyCount() === before + 1
  const baselineRestored = h.partitionText().includes('OLD-MSG-7c1e') && h.partitionText().includes(OLD_ASSISTANT_TEXT)
  const reasonToasted = h.toastCalls.some((m) => typeof m === 'string' && m.includes('被插件拦截'))
    && !h.toastCalls.some((m) => typeof m === 'string' && m.includes('Message blocked by plugin hook'))
  const blockedOk = result === false && refetched && baselineRestored && reasonToasted
    && draftCallsFor(h).length === 1
  info('blocked-partition', h.partitionText())
  check('BLOCKED_REFETCHED_REASON_TOASTED', blockedOk,
    `result=${result} refetchDelta=${h.historyCount() - before} toasts=${JSON.stringify(h.toastCalls)} drafts=${draftCallsFor(h).length}`)

  // delivery_unsupported（内核未接线，同受理阶段树未动族）：重拉 + 回填 + toast + warn
  const h2 = buildHarness({
    editAndResendImpl: ({ emit }) => {
      emit({ type: 'message.error', payload: { sessionId: 'x', message: '消息未发送：registry not wired' } })
      const e = new Error('delivery registry not available')
      e.code = 'delivery_unsupported'
      throw e
    },
  })
  h2.seed()
  const before2 = h2.historyCount()
  const result2 = await h2.submitEdit()
  const unsupportedOk = result2 === false && h2.historyCount() === before2 + 1
    && h2.partitionText().includes('OLD-MSG-7c1e')
    && h2.toastCalls.some((m) => typeof m === 'string' && m.includes('delivery registry not available'))
    && draftCallsFor(h2).length === 1
  check('UNSUPPORTED_REFETCHED', unsupportedOk,
    `result=${result2} refetchDelta=${h2.historyCount() - before2} toasts=${JSON.stringify(h2.toastCalls)} drafts=${draftCallsFor(h2).length}`)
  h.dispose()
  h2.dispose()
  resetChatModuleStateForTest()
}

// ── 4) DRAFT_RESTORED_ON_EVERY_FAILURE 汇总：全失败族各回填一次编辑稿全文 ──────
{
  // 上面两组已逐失败断言 drafts=1（unchanged 族 7 形态 + rewound 族 2 形态）；
  // 此处补 vid 门与已分类 envelope 两个失败臂的回填，构成「每种失败」闭集。
  const vidCases = [
    {
      label: 'vid-gate',
      make: () => {
        const e = new Error('session vid rejected')
        e.code = 'session_vid_rejected'
        throw e
      },
    },
    {
      label: 'classified:edit_resend_failed',
      make: () => {
        const e = new Error('orchestrator threw')
        e.code = 'edit_resend_failed'
        throw e
      },
    },
  ]
  const perCase = []
  for (const c of vidCases) {
    const h = buildHarness({ editAndResendImpl: c.make })
    h.seed()
    const before = h.historyCount()
    const result = await h.submitEdit()
    perCase.push({
      label: c.label,
      result: result === false,
      refetched: h.historyCount() === before + 1,
      drafted: draftCallsFor(h).length === 1,
    })
    h.dispose()
    resetChatModuleStateForTest()
  }
  const allOk = perCase.every((p) => p.result && p.refetched && p.drafted)
  check('DRAFT_RESTORED_ON_EVERY_FAILURE', allOk, perCase)
}

const failed = results.filter((r) => !r.ok)
process.stdout.write(`SUMMARY ${results.length - failed.length}/${results.length} sentinels pass (core-failure-converge)\n`)
process.exit(failed.length > 0 ? 1 : 0)
