/**
 * editAndResend wave-1 修复的 core 侧单测（攻击探针 c07-core-pending-cancel / a4-core-concurrent
 * -second-edit / a8-post-rewind-throw 同形态的正反两面升格）：
 * - P-07-1 / P-08-1：双态路由未送达分支消费 delivery.cancel reply——cancelled:false → 不截断
 *   不重发 + toast（editResendCancelRace），仅 cancelled:true 继续「截断后重发」；
 * - A-01-05：envelope edit_resend_failed（编排抛错兜底，含树已回退形态）从「抑制 toast」族
 *   移出 → 重拉 history + toast（nav-failed 同文案）+ 编辑稿回填；
 * - A-01-03：reply 成功后一次 reconcileHistory（getHistory 触发 + 基线合并 + 陈旧基线出清）；
 * - P-04-01：reply content-blocked（载荷形态守卫码）→ 按码 toast + 重拉 + 回填。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../store'
import { createUseChat, ensureStreamSubscription, resetChatModuleStateForTest } from '../useChat'
import { resetDeliveryProjectionForTest } from '../effects/user-delivery'

const SID = 's-edit-resend'
const TARGET = 'u-44444444-4444-4444-8444-444444444444'

interface Harness { // oe-exempt:20261201:test:测试 harness 参数包（单文件局部，非架构契约）
  chat: ReturnType<typeof createChatStore>
  calls: {
    editAndResend: unknown[][]
    submitDelivery: unknown[][]
    getHistory: string[]
    toast: string[]
    drafts: string[]
  }
  useChat: ReturnType<typeof createUseChat>
  feedDeliveryFrame: (entries: Array<{ clientUuid: string; preview?: string; state: string; lane: string }>) => void
  dispose: () => void
}

function build(opts: {
  cancelReply?: { cancelled: boolean; reason?: string; content?: string }
  cancelThrows?: boolean
  editAndResendImpl?: () => Promise<unknown>
  historyMessages?: unknown[]
} = {}): Harness {
  const scope = effectScope(true)
  const chat = scope.run(() => createChatStore())!
  const streamHandlers = new Map<string, (m: unknown) => void>()
  const calls = {
    editAndResend: [] as unknown[][],
    submitDelivery: [] as unknown[][],
    getHistory: [] as string[],
    toast: [] as string[],
    drafts: [] as string[],
  }
  const chatApi = {
    cancelDelivery: async (_s: string, _c: string) => {
      if (opts.cancelThrows) throw new Error('ws disconnected')
      return opts.cancelReply ?? { cancelled: true, content: 'OLD' }
    },
    editAndResend: async (...a: unknown[]) => {
      calls.editAndResend.push(a)
      if (opts.editAndResendImpl) return await opts.editAndResendImpl()
      return { sessionId: SID, edited: true, submit: { clientUuid: 'u-new', state: 'queued', lane: 'direct' } }
    },
    submitDelivery: async (...a: unknown[]) => {
      calls.submitDelivery.push(a)
      return { clientUuid: a[2], state: 'queued', lane: 'direct' }
    },
    getHistory: async (s: string) => {
      calls.getHistory.push(s)
      return { messages: opts.historyMessages ?? [], truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }
    },
    streamSubscribe: (s: string, h: (m: unknown) => void) => {
      streamHandlers.set(s, h)
      return () => streamHandlers.delete(s)
    },
  }
  const liveState = { applyLiveState: () => {}, liveStateOf: () => undefined, removeLiveState: () => {} }
  const toast = { error: (m: string) => calls.toast.push(m), warning: () => {}, info: () => {} }
  const deps = {
    chatApi,
    writeSegments: async () => {},
    getChatStore: () => chat,
    getSessionStore: () => ({ applySnapshot: () => {}, revive: () => {} }),
    getLiveStateStore: () => liveState,
    toast,
    // R1-15 wave-3：t 替身透传 {msg} 参数（原 (k) => k 丢弃 params，P-05-04 原因段无任何
    // 行为断言——摘掉 {msg} 实参的变异体会存活）。渲染形态 `key:msg`，断言可查原因段原文。
    t: (k: string, params?: { msg?: string }) => (params && params.msg !== undefined ? `${k}:${params.msg}` : k),
    restoreDraft: (_s: string, p: { text: string }) => calls.drafts.push(p.text),
  }
  const useChat = createUseChat(deps as never)
  return {
    chat,
    calls,
    useChat,
    feedDeliveryFrame: (entries) => {
      ensureStreamSubscription(SID, chat, { applySnapshot: () => {}, revive: () => {} } as never, {
        chatApi: { streamSubscribe: chatApi.streamSubscribe, getHistory: chatApi.getHistory },
        liveState,
        toast,
        t: (k: string, params?: { msg?: string }) => (params && params.msg !== undefined ? `${k}:${params.msg}` : k),
      } as never)
      const handler = streamHandlers.get(SID)
      handler?.({ type: 'session.delivery', payload: { sessionId: SID, entries } })
    },
    dispose: () => scope.stop(),
  }
}

afterEach(() => {
  resetChatModuleStateForTest()
  resetDeliveryProjectionForTest()
})

describe('P-07-1/P-08-1：未送达分支消费 delivery.cancel reply', () => {
  it('cancelled:false（already delivered 竞态落败）→ 不截断不重发 + toast，返回 false', async () => {
    const h = build({ cancelReply: { cancelled: false, reason: 'already delivered' } })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    h.feedDeliveryFrame([{ clientUuid: TARGET, preview: 'OLD', state: 'queued', lane: 'queued' }])
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: 'EDITED' }])
    expect(ok).toBe(false)
    expect(h.calls.submitDelivery).toHaveLength(0) // 不重发
    expect(h.calls.editAndResend).toHaveLength(0) // 不走树回退
    expect(h.calls.toast).toEqual(['composable.editResendCancelRace:already delivered']) // 原因段 = cancel reply reason（P-05-04 同通道）
    expect(h.calls.drafts).toHaveLength(0) // 镜像撤回处置：无草稿动作
    h.dispose()
  })

  it('cancelled:true → 继续「截断后重发」（submitDelivery 一次，零 toast）', async () => {
    const h = build({ cancelReply: { cancelled: true, content: 'OLD' } })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    h.feedDeliveryFrame([{ clientUuid: TARGET, preview: 'OLD', state: 'queued', lane: 'queued' }])
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: 'EDITED' }])
    expect(ok).toBe(true)
    expect(h.calls.submitDelivery).toHaveLength(1)
    expect(h.calls.toast).toEqual([])
    h.dispose()
  })

  it('cancelDelivery RPC 本身失败（回执未达）→ 维持既有「不阻断」语义继续重发', async () => {
    const h = build({ cancelThrows: true })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    h.feedDeliveryFrame([{ clientUuid: TARGET, preview: 'OLD', state: 'queued', lane: 'queued' }])
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: 'EDITED' }])
    expect(ok).toBe(true)
    expect(h.calls.submitDelivery).toHaveLength(1)
    h.dispose()
  })
})

describe('A-01-05：edit_resend_failed envelope 移出「抑制 toast」族', () => {
  it('编排抛错兜底码 → 重拉 history + toast（nav-failed 同文案）+ 编辑稿回填，返回 false', async () => {
    const boom = new Error('probe: orchestrator threw after rewind')
    ;(boom as unknown as { code: string }).code = 'edit_resend_failed'
    const h = build({ editAndResendImpl: async () => { throw boom } })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: 'EDITED-MSG' }])
    expect(ok).toBe(false)
    expect(h.calls.getHistory).toEqual([SID]) // 树可能已回退 → 重拉收敛
    expect(h.calls.toast).toEqual(['composable.editResendNavFailed:probe: orchestrator threw after rewind']) // 不再静默 + 原因段透传
    expect(h.calls.drafts).toEqual(['EDITED-MSG'])
    h.dispose()
  })

  it('对照：edit_resend_unsupported（真「树未变」装配族）维持抑制 toast（仅 warn）', async () => {
    const boom = new Error('orchestrator not available')
    ;(boom as unknown as { code: string }).code = 'edit_resend_unsupported'
    const h = build({ editAndResendImpl: async () => { throw boom } })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: 'EDITED-MSG' }])
    expect(ok).toBe(false)
    expect(h.calls.getHistory).toEqual([SID])
    expect(h.calls.toast).toEqual([])
    expect(h.calls.drafts).toEqual(['EDITED-MSG'])
    h.dispose()
  })
})

describe('A-01-03：reply 成功后一次 reconcileHistory（数据驱动收敛）', () => {
  it('成功臂触发一次 getHistory；基线合并入分区、陈旧基线旧消息出清、编辑稿气泡保留', async () => {
    // 基线 = 回退后服务端事实（旧 U1/A1 形态；编辑稿此时仍未落 pi——内核出站在释放边沿）
    const h = build({
      historyMessages: [
        { id: 'baseline-u1', role: 'user', content: [{ type: 'text', text: 'U1-BASE' }] },
        { id: 'baseline-a1', role: 'assistant', content: [{ type: 'text', text: 'A1-BASE' }] },
      ],
    })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: 'EDITED-MSG' }])
    expect(ok).toBe(true)
    expect(h.calls.getHistory).toEqual([SID]) // 恰一次（原成功路径零收敛点）
    const dump = JSON.stringify(h.chat.getMessages(SID))
    expect(dump).toContain('U1-BASE') // 基线已合并（reconcile 消费了拉取结果）
    expect(dump).toContain('EDITED-MSG') // 未确认 user 编辑稿气泡在尾窗保护域内
    expect(dump).not.toContain('OLD-MSG') // 陈旧基线旧消息经基线权威出清（A-01-03 症状收敛）
    h.dispose()
  })
})

describe('P-05-04：失败 toast 原因段（R1-15 wave-3 行为断言——变异锚所在行的行为面）', () => {
  it('reply 失败臂 reason 短句进 toast {msg}（删透传行即红，非仅「toast 调用存在」）', async () => {
    const h = build({ editAndResendImpl: async () => ({ sessionId: SID, edited: false, error: 'busy', reason: 'session turned busy after accept (pre-signal recheck)' }) })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: 'EDITED-MSG' }])
    expect(ok).toBe(false)
    expect(h.calls.toast).toEqual(['composable.editResendBusy:session turned busy after accept (pre-signal recheck)'])
    h.dispose()
  })
})

describe('P-04-01：reply content-blocked（载荷守卫码）按码收敛', () => {
  it('edited:false content-blocked → 按码 toast + 重拉 + 编辑稿原文回填，返回 false', async () => {
    const h = build({ editAndResendImpl: async () => ({ sessionId: SID, edited: false, error: 'content-blocked' }) })
    h.chat.appendUser(SID, [{ type: 'text', text: 'OLD-MSG' }], TARGET)
    const ok = await h.useChat.editAndResend(SID, TARGET, [{ type: 'text', text: '/__taiji_nav__ e1 taiji:revoked' }])
    expect(ok).toBe(false)
    expect(h.calls.getHistory).toEqual([SID])
    expect(h.calls.toast).toEqual(['composable.editResendContentBlocked:content-blocked']) // reason 缺席回退码名
    expect(h.calls.drafts).toEqual(['/__taiji_nav__ e1 taiji:revoked']) // 原文回填，不改写用户内容
    h.dispose()
  })
})
