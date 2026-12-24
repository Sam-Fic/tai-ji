// @vitest-environment node

/**
 * useMessageEffects 测试（架构审计 §11.4 + remote-use D5 接线）。
 *
 * [remote-use D5] exited/restored/restoreFailed 的 core 最小语义归 core
 * createLifecycleEffects factory 单一归属（factory 自身行为在
 * core/src/domain/chat/__tests__/lifecycle-effects.test.ts 全覆盖）；本文件锁定：
 * - 桌面壳扩展四项接线：① extensionUIStore.clearSession（D6b/M8 清挂起弹窗分区）
 *   ② toast（首行 reason）③ 强杀分流（consumeForcedExit 命中 → 不进恢复窗口不建订阅）
 *   ④ respawn 过渡态及其回收（markRespawnPending / restored·熔断收尾）
 * - factory 原语透传：exited → markSessionDead 序列入参；restored/restoreFailed 回调转发
 * - 恢复窗口订阅经 factory（subscribe RPC 经 setSubscriptionPorts 捕获，壳不直调 subscribeSession）
 * - 非 lifecycle 回调：onMessageComplete → focusedSid + handleCompletion；onSubagents →
 *   applyRecords；onSubagentEntries → applySubagentEntries（E-4 虚拟分区）；onGlobalError /
 *   onSessionError → toast；handleRuntimeUnavailable → finalizeAllStreaming + clearAllPending
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/effects/__tests__/useMessageEffects.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { PiEntry, Subagent } from '@taiji/shared'
import { isSubagentVirtualId, extractMainSessionId } from '@taiji/shared'
import { isVirtualKeyOf, setSubscriptionPorts, resetSubscriptionStates, resetChatModuleStateForTest } from '@taiji/core'

const storeMocks = vi.hoisted(() => ({
  markSessionError: vi.fn(),
  finalizeAllStreaming: vi.fn(),
  applySubagentEntries: vi.fn(),
  // [F9/缺陷 B 懒建门] chat.messages 分区存在性（handleSubagentEntries 门控读）
  messagesHas: vi.fn(),
  // [F9/缺陷 B 懒建门] drawer 查看态豁免集（getViewedVids 替身；未绑定生产装配时 = 空集）
  viewedVids: new Set<string>(),
  markDead: vi.fn(),
  revive: vi.fn(),
  clearAllPending: vi.fn(),
  clearSession: vi.fn(),
  applyRecords: vi.fn(),
  onWorkflowNextFrame: vi.fn(),
  // [T4] respawn 过渡态分区动作（handleSessionExited/Restored/RestoreFailed 消费）
  markRespawnPending: vi.fn(),
  clearRespawnPending: vi.fn(),
  isRespawnPending: vi.fn(),
  appendRespawnNotice: vi.fn(),
  // panel store 最小形状（panels 可整体替换模拟聚焦 session 变化）
  panels: [] as Array<{ id: string; sessionId: string | null }>,
  activePanelId: 'root-panel',
  toastError: vi.fn(),
  clearPlanReviewAnswered: vi.fn(),
  handleCompletion: vi.fn(),
  ensureStreamSubscription: vi.fn(),
  recordProviderCall: vi.fn(),
  recordEngineCall: vi.fn(),
}))

vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({
    markSessionError: storeMocks.markSessionError,
    finalizeAllStreaming: storeMocks.finalizeAllStreaming,
    applySubagentEntries: storeMocks.applySubagentEntries,
    // [F9/缺陷 B] messages = shallowRef(Map<string, ShallowRef>)，pinia 解包后即 Map（门控只读 .has）
    messages: { has: storeMocks.messagesHas },
    markRespawnPending: storeMocks.markRespawnPending,
    clearRespawnPending: storeMocks.clearRespawnPending,
    isRespawnPending: storeMocks.isRespawnPending,
    appendRespawnNotice: storeMocks.appendRespawnNotice,
  }),
}))
// [F9/缺陷 B 懒建门] drawer 查看态豁免源替身：本文件 node 环境无 panel/drawer 装配链，
 // 真实 getViewedVids 恒空集——用替身分别驱动「未查看」与「查看中」两分支（装配体归
 // viewed-vids-linkage / chat store 注入链测）。
vi.mock('@taiji/core/domain/drawer', () => ({
  getViewedVids: () => storeMocks.viewedVids,
}))
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ markDead: storeMocks.markDead, revive: storeMocks.revive }),
}))
vi.mock('@/stores/panel', () => ({
  usePanelStore: () => ({ panels: storeMocks.panels, activePanelId: storeMocks.activePanelId }),
}))
vi.mock('@/stores/extension-ui', () => ({
  useExtensionUIStore: () => ({ clearAllPending: storeMocks.clearAllPending, clearSession: storeMocks.clearSession }),
}))
vi.mock('@/stores/subagent', () => ({
  useSubagentStore: () => ({ applyRecords: storeMocks.applyRecords }),
}))
vi.mock('@/stores/workflow-next', () => ({
  useWorkflowNextStore: () => ({ onWorkflowNextFrame: storeMocks.onWorkflowNextFrame }),
}))
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ error: storeMocks.toastError }),
}))
vi.mock('@/stores/plan-store', () => ({
  usePlanStore: () => ({ clearPlanReviewAnswered: storeMocks.clearPlanReviewAnswered }),
}))
vi.mock('@/composables/effects/useCompletionNotify', () => ({
  handleCompletion: storeMocks.handleCompletion,
}))
// [A5 修复接线] ensureStream（lifecycle factory 恢复窗口全套重建原语）的壳侧绑定 mock：
// 真实实现内部 rendererSubDeps() 走 pinia store（本文件 node 环境无 active pinia）；本层
// 只验证「openRestoreWindow 经 deps.ensureStream 走壳绑定」的接线事实，绑定体行为
// （events handler 重挂 + subscribe RPC）归 session-exited.test.ts 全链路覆盖。
vi.mock('@/composables/features/chat/useChat', () => ({
  ensureStreamSubscription: (...args: unknown[]) => storeMocks.ensureStreamSubscription(...args),
}))

// [quota-call-refresh §G2] monitor 引擎路径计数入口 mock：本文件 node 环境无 active pinia，
// 真实 monitor 内部读 pinia store 会炸——本层只验证「onSubagentEntries 并行调 recordEngineCall」
// 的接线事实（计数/归属/阈值判定归 quota-call-monitor.test.ts）。
vi.mock('@/composables/features/model/quota-call-monitor', () => ({
  recordProviderCall: storeMocks.recordProviderCall,
  recordEngineCall: storeMocks.recordEngineCall,
}))

import { createInboundEffects, handleRuntimeUnavailable } from '../useMessageEffects'
import { markForcedExit, resetForcedExitMarks } from '../forced-exit-marks'

const effects = createInboundEffects()

/** subscribe RPC spy（factory 恢复窗口订阅经 setSubscriptionPorts 捕获——core 真链路，
 *  不 mock @taiji/core：factory 行为归 core 单测，本层只验证「订阅经 factory 建立」接线）。 */
const subscribeRpc = vi.fn().mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 0 })

/** exited 后等恢复窗口订阅（fire-and-forget async）的同步段执行到 RPC 发出。 */
const flushSubscribes = async (): Promise<void> => {
  for (const r of subscribeRpc.mock.results) {
    await Promise.race([Promise.resolve(r.value).catch(() => {}), Promise.resolve()])
  }
  await Promise.resolve()
}

describe('createInboundEffects（§11.4 InboundEffects 接线）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeMocks.panels = []
    storeMocks.activePanelId = 'root-panel'
    storeMocks.isRespawnPending.mockReturnValue(false)
    // [F9/缺陷 B 懒建门] 缺省：分区不存在 + 无查看豁免（「未查看」分支为默认态）
    storeMocks.messagesHas.mockReturnValue(false)
    storeMocks.viewedVids = new Set()
    resetChatModuleStateForTest()
    resetSubscriptionStates()
    resetForcedExitMarks()
    setSubscriptionPorts({ subscribe: subscribeRpc, replay: vi.fn() })
  })

  afterEach(() => {
    resetChatModuleStateForTest()
    resetSubscriptionStates()
    resetForcedExitMarks()
  })

  it('onSessionExited → markSessionError + markDead + clearSession（D6b 清挂起弹窗分区） + toast（reason 只取首行）', () => {
    effects.onSessionExited!('s1', { code: 1, reason: 'Session process exited (code: 1)\n\nError: ext load failed' })

    expect(storeMocks.markSessionError).toHaveBeenCalledWith('s1', 'Session process exited (code: 1)\n\nError: ext load failed')
    expect(storeMocks.markDead).toHaveBeenCalledWith('s1')
    // D6b：pi 死后清该 session 的 ask-user / dialog pending 分区（对齐 deleteSession 路径）
    expect(storeMocks.clearSession).toHaveBeenCalledWith('s1')
    expect(storeMocks.toastError).toHaveBeenCalledTimes(1)
    const msg = storeMocks.toastError.mock.calls[0]![0] as string
    // toast 含首行 reason + i18n 文案（zh-CN 默认 locale）
    expect(msg).toContain('Session process exited')
    expect(msg).not.toContain('ext load failed')
  })

  it('[D5 接线] 意外退出 → 经 factory 建立恢复窗口订阅（ensureStream 壳绑定被调，壳不直调 subscribeSession）', async () => {
    effects.onSessionExited!('s1', { code: 1, reason: 'crashed' })

    // [A5 修复接线] 恢复窗口走 deps.ensureStream（events handler 重挂 + bus 订阅全套），
    // 绑定体真实行为（含内部 subscribe RPC）归 session-exited.test.ts 全链路覆盖。
    expect(storeMocks.ensureStreamSubscription).toHaveBeenCalledTimes(1)
    expect(storeMocks.ensureStreamSubscription.mock.calls[0]?.[0]).toBe('s1')
    await flushSubscribes()
  })

  it('[D5 接线] 强杀分流（壳扩展③）：consumeForcedExit 命中 → 不进过渡态、不建恢复窗口订阅', async () => {
    markForcedExit('s1')

    effects.onSessionExited!('s1', { code: 1, reason: 'force quit' })

    expect(storeMocks.markRespawnPending).not.toHaveBeenCalled()
    expect(storeMocks.ensureStreamSubscription).not.toHaveBeenCalled()
    // 终态防御路径：清掉可能残留的过渡态
    expect(storeMocks.clearRespawnPending).toHaveBeenCalledWith('s1')
    // markSessionDead 序列与壳扩展①② 照常（core 序列在分流之前）
    expect(storeMocks.markSessionError).toHaveBeenCalledWith('s1', 'force quit')
    expect(storeMocks.clearSession).toHaveBeenCalledWith('s1')
    expect(storeMocks.toastError).toHaveBeenCalledTimes(1)
  })

  // [chat-log T-b2] restored 横幅的本地 liveOnly 直插已删除：runtime 在恢复成功出口同发
  // session.restored 帧与 message.notice{kind:'pi-respawn'} 记录帧，投影归 core
  // notice-record handler（壳只传 notices 文案给 restoreFailed 形态，该形态无 runtime 生产点）。
  it('onSessionRestored → 收尾过渡态（clearRespawnPending）+ core 序列经 factory（revive + 重订阅）', async () => {
    effects.onSessionRestored!('s1', { attempts: 2 })

    // 壳扩展④回收
    expect(storeMocks.clearRespawnPending).toHaveBeenCalledWith('s1')
    // core 序列透传（revive）
    expect(storeMocks.revive).toHaveBeenCalledWith('s1')
    expect(storeMocks.appendRespawnNotice).not.toHaveBeenCalled()
    // 重订阅（恢复 live 订阅 + 完整回放）
    expect(subscribeRpc).toHaveBeenCalledTimes(1)
    await flushSubscribes()
  })

  it('onSessionRestoreFailed → willRetry=true 中间失败：不收尾过渡态、无提示条', () => {
    effects.onSessionRestoreFailed!('s1', { attempts: 1, willRetry: true, reason: 'attach failed' })

    expect(storeMocks.clearRespawnPending).not.toHaveBeenCalled()
    expect(storeMocks.appendRespawnNotice).not.toHaveBeenCalled()
  })

  it('onSessionRestoreFailed → willRetry=false 熔断：恢复失败提示条（restoreFailed 形态）+ 收尾过渡态', () => {
    effects.onSessionRestoreFailed!('s1', { attempts: 2, willRetry: false, reason: 'attach hard-fail' })

    expect(storeMocks.appendRespawnNotice).toHaveBeenCalledWith('s1', 'restoreFailed', expect.any(String))
    expect(storeMocks.clearRespawnPending).toHaveBeenCalledWith('s1')
  })

  it('onMessageComplete → 从 panel store 算 focusedSid 传给 handleCompletion（stop 直传）', () => {
    storeMocks.panels = [{ id: 'root-panel', sessionId: 's-focus' }]

    effects.onMessageComplete!('s-bg', { stopReason: 'stop' })

    // [retry-sound] 第 4 参 willRetry 透传（payload 缺省 → undefined）
    expect(storeMocks.handleCompletion).toHaveBeenCalledWith('s-bg', 'stop', 's-focus', undefined)
  })

  it('onMessageComplete → stopReason 缺省按 "stop"（兼容无 stopReason 的 complete）', () => {
    storeMocks.panels = [{ id: 'root-panel', sessionId: 's-focus' }]

    effects.onMessageComplete!('s-bg', {})

    expect(storeMocks.handleCompletion).toHaveBeenCalledWith('s-bg', 'stop', 's-focus', undefined)
  })

  it('onMessageComplete → 面板无匹配 session 时 focusedSid 为 null（未知面板结构兜底）', () => {
    storeMocks.panels = [{ id: 'other-panel', sessionId: 's-x' }]

    effects.onMessageComplete!('s-bg', { stopReason: 'error', willRetry: true })

    // [retry-sound] willRetry 透传第 4 参（中间失败静音判据）
    expect(storeMocks.handleCompletion).toHaveBeenCalledWith('s-bg', 'error', null, true)
  })

  it('onSubagents → applyRecords(sid, list)', () => {
    const records: Subagent[] = [{ id: 'sa-1', status: 'done' }] as Subagent[]

    effects.onSubagents!('s1', records)

    expect(storeMocks.applyRecords).toHaveBeenCalledWith('s1', records)
  })

  it('onSubagentEntries → chatStore.applySubagentEntries(virtualId, entries)（E-4：虚拟 id 经 shared 工厂三段式构造；分区已存在路径）', () => {
    const entries: PiEntry[] = [
      {
        type: 'message',
        parentId: null,
        timestamp: '2026-08-25T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '分析这个仓库' }], timestamp: 1000 },
      },
    ]

    // [F9/缺陷 B 懒建门] 分区已存在（查看中关闭后再到达的帧继续灌流）→ 照常写入
    storeMocks.messagesHas.mockReturnValue(true)
    effects.onSubagentEntries!('s-main', 'rec-9', entries)

    expect(storeMocks.applySubagentEntries).toHaveBeenCalledWith('subagent:s-main:rec-9', entries)
  })

  it('[F9/缺陷 B 懒建门] 未查看且分区不存在 → 不建分区（applySubagentEntries 0 调）', () => {
    const entries: PiEntry[] = [
      {
        type: 'message',
        parentId: null,
        timestamp: '2026-08-25T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '后台跑' }], timestamp: 1000 },
      },
    ]

    // 缺省态：messages.has=false + getViewedVids 空集（beforeEach）
    effects.onSubagentEntries!('s-main', 'rec-9', entries)

    expect(storeMocks.applySubagentEntries).not.toHaveBeenCalled()
  })

  it('[F9/缺陷 B 懒建门] drawer 查看中（getViewedVids 命中 vid）→ 分区不存在也照常写入', () => {
    const entries: PiEntry[] = [
      {
        type: 'message',
        parentId: null,
        timestamp: '2026-08-25T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '正在查看' }], timestamp: 1000 },
      },
    ]

    storeMocks.viewedVids = new Set(['subagent:s-main:rec-9'])
    effects.onSubagentEntries!('s-main', 'rec-9', entries)

    expect(storeMocks.applySubagentEntries).toHaveBeenCalledWith('subagent:s-main:rec-9', entries)
  })

  it('onSubagentEntries → 并行调 monitor.recordEngineCall(sid, subagentId, model, entries)（quota-call-refresh §G2 引擎路径；懒建门不影响计数）', () => {
    const entries: PiEntry[] = [
      {
        type: 'message',
        parentId: null,
        timestamp: '2026-11-25T00:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 1 },
      },
    ]

    // 带 model 的帧（孙进程自报生效模型）→ 第 3 参透传（分区不存在也不影响计数）
    effects.onSubagentEntries!('s-main', 'rec-9', entries, 'mockllm/mock-sub-a')
    expect(storeMocks.recordEngineCall).toHaveBeenCalledWith('s-main', 'rec-9', 'mockllm/mock-sub-a', entries)

    // 旧形态帧（无 model）→ 第 3 参 undefined（additive 兼容）
    storeMocks.recordEngineCall.mockClear()
    effects.onSubagentEntries!('s-main', 'rec-9', entries)
    expect(storeMocks.recordEngineCall).toHaveBeenCalledWith('s-main', 'rec-9', undefined, entries)
  })

  it('onWorkflowNextFrame → 新 store onWorkflowNextFrame 窄型帧（sessionId/runId/seq，event 不进 store）', () => {
    effects.onWorkflowNextFrame!('s1', {
      sessionId: 's1',
      runId: 'wf-1',
      seq: 3,
      event: { seq: 3, ts: 1, type: 'run.resumed', owner: { pid: 1 } },
    })
    expect(storeMocks.onWorkflowNextFrame).toHaveBeenCalledWith({
      sessionId: 's1',
      runId: 'wf-1',
      seq: 3,
    })

    // payload.sessionId 缺失时回退 dispatcher 传入的 sid（防御坏形状）
    storeMocks.onWorkflowNextFrame.mockClear()
    effects.onWorkflowNextFrame!('s1', {
      sessionId: '',
      runId: 'wf-2',
      seq: 1,
      event: { seq: 1, ts: 2, type: 'run.interrupted', reason: 'user_stop' },
    })
    expect(storeMocks.onWorkflowNextFrame).toHaveBeenCalledWith({
      sessionId: 's1',
      runId: 'wf-2',
      seq: 1,
    })
  })

  it('onGlobalError → toast.error(message)', () => {
    effects.onGlobalError!('config load failed')

    expect(storeMocks.toastError).toHaveBeenCalledWith('config load failed')
  })

  it('onSessionError → markSessionError（i18n 前缀 + runtime message）+ toast（D6b：残留弹窗作答失败可见）', () => {
    effects.onSessionError!('s1', { code: 'handler_error', message: 'No active session for extension response: s1' })

    // zh-CN 默认 locale：i18n 前缀 + 透传 runtime message
    expect(storeMocks.markSessionError).toHaveBeenCalledWith('s1', '会话请求失败：No active session for extension response: s1')
    expect(storeMocks.toastError).toHaveBeenCalledWith('会话请求失败：No active session for extension response: s1')
    // 非拒绝词表错误码：不触发乐观态回滚
    expect(storeMocks.clearPlanReviewAnswered).not.toHaveBeenCalled()
  })

  it('onSessionError 带应答拒绝错误码（无活跃 client 分支重归类为 extension_response_send_failed）→ 回滚乐观态 clearPlanReviewAnswered', () => {
    effects.onSessionError!('s1', { code: 'extension_response_send_failed', message: 'No active session for extension response: s1' })

    expect(storeMocks.clearPlanReviewAnswered).toHaveBeenCalledWith('s1')
    expect(storeMocks.markSessionError).toHaveBeenCalledWith('s1', '会话请求失败：No active session for extension response: s1')
  })
})

describe('handleRuntimeUnavailable（T5 runtime 崩溃清理接线）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("reason='restart' → finalizeAllStreaming('restart') + clearAllPending", () => {
    handleRuntimeUnavailable('restart')

    expect(storeMocks.finalizeAllStreaming).toHaveBeenCalledWith('restart')
    expect(storeMocks.clearAllPending).toHaveBeenCalledTimes(1)
  })

  it("reason='disconnect' → finalizeAllStreaming('disconnect') + clearAllPending", () => {
    handleRuntimeUnavailable('disconnect')

    expect(storeMocks.finalizeAllStreaming).toHaveBeenCalledWith('disconnect')
    expect(storeMocks.clearAllPending).toHaveBeenCalledTimes(1)
  })
})

describe('[B1 / btw-question D9③] 生产半边：onSubagentEntries 的键中段（W4a 后线 id 即 pi 真实 id，无翻译层）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // [F9/缺陷 B 懒建门] 本节锁键形态：分区已存在路径照常写入（门控行为归上方主 describe）
    storeMocks.messagesHas.mockReturnValue(true)
    storeMocks.viewedVids = new Set()
  })

  const entries: PiEntry[] = [
    {
      type: 'message',
      parentId: null,
      timestamp: '2026-09-22T00:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'line derived' }], timestamp: 1 },
    },
  ]

  it('① 线 session id 输入 → subagent:<线id>:<s> 三段键（不 throw）+ ② 命中 M4-a 清理前缀谓词（闭环）', () => {
    const lineId = 'line-fx-b1' // W4a：帧 sessionId 对 btw 线就是 pi 真实 id（无前缀翻译层）
    expect(() => effects.onSubagentEntries!(lineId, 'rec-b1', entries)).not.toThrow()

    const key = 'subagent:line-fx-b1:rec-b1'
    expect(storeMocks.applySubagentEntries).toHaveBeenCalledWith(key, entries)
    expect(isSubagentVirtualId(key)).toBe(true)
    expect(extractMainSessionId(key)).toBe('line-fx-b1') // 中段 = 线 session id（M1-a 约定）
    // ② 清理闭环：该键命中 disposeBtwLinePartitions 使用的同一前缀谓词
    //（isVirtualKeyOf(key, owner) —— owner = 线 session id 本身）
    expect(isVirtualKeyOf(key, lineId)).toBe(true)
  })

  it('③ 非 btw 输入零变化回归（直译不翻译）', () => {
    effects.onSubagentEntries!('s-plain', 'rec-9', entries)
    expect(storeMocks.applySubagentEntries).toHaveBeenCalledWith('subagent:s-plain:rec-9', entries)
  })
})
