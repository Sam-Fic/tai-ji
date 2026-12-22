// @vitest-environment node
// sessionEntry 端口束装配断言（remote-use D2/U5）+ core toast 通道装配断言（remote-use
// A7/U14）+ [W2] 状态层拉取装配断言（sessionApiPort.getState + createUseSession liveState deps）。
//
// 锁定移动壳切入链装配对齐桌面的三件事（验收口径 = 装配面，非 13 步链本体——链编排在
// core use-session.test.ts 既有覆盖）：
//   1. 三成员（ensureStreamSubscription/touchRecency/evictLru）非 no-op——以行为证明：
//      no-op 调用零可观测效果，真实接线各有确定的可观测派生视图（events 订阅 / LRU recency
//      写入 / 驱逐退订 RPC）
//   2. cancelActiveFlow/preloadFileTree 保持缺省 no-op（headless 形态契约，D2 采用段：
//      移动壳无 new-task flow 活跃取消面与文件树；clearUnread 同批缺省——未读体系属 W4）。
//      可判定形式 = 端口束对象无这些键（use-session 链内 ?? noop 解析缺省）——比「调了没
//      效果」更强，防止空函数注入假装缺省
//   3. evictLru 接 core 驱逐+退订复合入口（evictLruWithUnsubscribe）：超阈值驱逐时被驱逐
//      会话收到 session.unsubscribe RPC，保留区零 RPC
//
// U14（A7）：core toast 通道（coreChannelDeps + subDeps 两处注入）= 错误条通道（error-bar
// 单槽单例），非 console——core 失败情形（revoke/stop/bash/compact 等 RPC 失败）对用户可见。
//
// [W2] 状态层拉取装配：移动壳冷会话模型/思考档标签恒空的根因是**壳侧两个装配缺口**——
// ① sessionApiPort 无 getState 成员；② createUseSession deps 未注入 liveState。二者任一
// 缺失都命中 core use-session.ts refreshLiveState 的首行门控（`if (!liveState || !getState)
// return`），三时机拉取整体跳过，而状态层唯一写入方是 useChat 的 liveState dep（冷会话无
// state_changed 帧，registerReplicatedStates 只在 onSessionRegistered 调）。本文件锁这两
// 处接线：getState 经 command 直发 session.getState（对齐桌面 api/session-api-port.ts），
// 且 selectSession 切入链尾部的拉取能落到 liveStateStore。
//
// mock 策略：仅 transport 出口（streamSubscribe/unsubscribe/switchSession/getHistory/
// command）模块级 vi.mock 隔离 WS，app-runtime 组装与 core 链保持全真实（对齐
// mobile-connection-flow.test.ts「mock 组件层会变成断言 mock 自身」的同款立场）。断言入口 =
// __testing 命名空间（对齐 companion-bridge __testing 先例：生产代码禁止消费，仅测试
// import——不扩大 API 面常驻语义）。
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import {
  _lruSizeForTest,
  _resetLruForTest,
  resetChatModuleStateForTest,
} from '@taiji/core'
// app-runtime 组装在 vi.mock 注册（hoist 先于全部 import 生效）后解析——transport 出口
// 已是替身，组装链其余保持真实
import { __testing, appendActionNotice, chatStore, liveStateStore, resyncDelivery, selectSession, useChatInstance } from '../app-runtime'
import { errorBarMessage, __testing as errorBarTesting } from '../error-bar'
import { i18n } from '../../i18n'

const {
  mockStreamSubscribe,
  mockUnsubscribe,
  mockArchive,
  mockSwitchSession,
  mockGetHistory,
  mockEditAndResend,
  mockSubscribeBody,
  mockCommand,
  mockAppendNotice,
  mockSubmitDelivery,
  mockResyncDelivery,
  mockCreateSession,
} = vi.hoisted(() => ({
  mockStreamSubscribe: vi.fn(() => vi.fn()),
  mockUnsubscribe: vi.fn(() => Promise.resolve()),
  mockArchive: vi.fn(() => Promise.resolve({ sessionId: 'arc-sid' })),
  mockSwitchSession: vi.fn(() => Promise.resolve()),
  mockGetHistory: vi.fn(() =>
    Promise.resolve({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }),
  ),
  mockEditAndResend: vi.fn(() =>
    Promise.resolve({
      sessionId: 'u5-edit-sid',
      edited: true as const,
      submit: { messageId: 'm-mock', state: 'delivering' as const, lane: 'direct' as const },
    }),
  ),
  mockSubscribeBody: vi.fn(() =>
    Promise.resolve({ from: 0 as const, text: 'body', closed: true, type: 'thinking' as const }),
  ),
  mockSubmitDelivery: vi.fn(() =>
    Promise.resolve({ messageId: 'm-submit', state: 'queued' as const, lane: 'queued' as const }),
  ),
  mockResyncDelivery: vi.fn(() => Promise.resolve({ sessionId: 'u5-resync-sid', deduped: [] })),
  mockCreateSession: vi.fn(() => Promise.resolve({ sessionId: 'new-sid' })),
  mockCommand: vi.fn(),
  mockAppendNotice: vi.fn(),
}))

vi.mock('@taiji/core/transport/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api')>()
  return { ...actual, command: mockCommand }
})
vi.mock('@taiji/core/transport/api/domains/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api/domains/chat')>()
  return {
    ...actual,
    streamSubscribe: mockStreamSubscribe,
    getHistory: mockGetHistory,
    editAndResend: mockEditAndResend,
    appendNotice: mockAppendNotice,
    subscribeBody: mockSubscribeBody,
    submitDelivery: mockSubmitDelivery,
    resyncDelivery: mockResyncDelivery,
  }
})
vi.mock('@taiji/core/transport/api/domains/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api/domains/session')>()
  return {
    ...actual,
    unsubscribe: mockUnsubscribe,
    archive: mockArchive,
    switchSession: mockSwitchSession,
    create: mockCreateSession,
  }
})

const sessionEntry = __testing.sessionEntry

/** 构造 count 个分区（hydrate 内部 lruTouch 记 recency），插入序 = recency 旧→新 */
function seedPartitions(count: number): string[] {
  const sids = Array.from({ length: count }, (_, i) => `u5-evt-${i}`)
  for (const sid of sids) chatStore.hydrate(sid, [])
  return sids
}

describe('sessionEntry 端口束装配（D2/U5）', () => {
  beforeEach(() => {
    _resetLruForTest()
    resetChatModuleStateForTest()
    // [缺陷 A 连带] chatStore 是模块级单例，分区跨用例残留；旧 evictIfNeeded 对无 touch
    // 记录的分区 skip（残留被掩盖），缺陷 A 修复后残留分区视为最旧候选参与淘汰，会让
    // 「未超阈值」用例实际候选超阈。逐个 dispose 清干净单例分区（seed 名单 = u5-evt-*）。
    for (let i = 0; i < 12; i++) chatStore.disposeSession(`u5-evt-${i}`)
    mockStreamSubscribe.mockClear()
    mockUnsubscribe.mockClear()
  })

  it('结构：三成员齐备为函数；cancelActiveFlow/preloadFileTree/clearUnread 无键（缺省 no-op 契约）', () => {
    expect(typeof sessionEntry.ensureStreamSubscription).toBe('function')
    expect(typeof sessionEntry.touchRecency).toBe('function')
    expect(typeof sessionEntry.evictLru).toBe('function')
    // headless 形态契约（D2 采用段）：三成员不注入，use-session 链内 ?? noop 解析——
    // 键缺失断言防止空函数注入假装缺省
    expect('cancelActiveFlow' in sessionEntry).toBe(false)
    expect('preloadFileTree' in sessionEntry).toBe(false)
    expect('clearUnread' in sessionEntry).toBe(false)
  })

  it('ensureStreamSubscription 非 no-op：调用即建立 events 订阅（streamSubscribe 出口命中）', () => {
    sessionEntry.ensureStreamSubscription!('u5-sub-sid')
    expect(mockStreamSubscribe).toHaveBeenCalledTimes(1)
    expect(mockStreamSubscribe).toHaveBeenCalledWith('u5-sub-sid', expect.any(Function))
  })

  it('touchRecency 非 no-op：调用即写入 LRU recency（时序表非空）', () => {
    sessionEntry.touchRecency!('u5-touch-sid')
    expect(_lruSizeForTest()).toBeGreaterThanOrEqual(1)
  })

  it('evictLru 非 no-op：超阈值驱逐时被驱逐会话收到 unsubscribe RPC，保留区零 RPC', () => {
    // 9 分区 > LRU_MAX_SESSIONS(8)：插入序最前的 u5-evt-0 被驱逐（同毫秒时间戳稳定排序保留插入序）
    const sids = seedPartitions(9)

    // panelSessionId 透传形态对齐 core 链步 12（null = 无焦点 panel；实现侧执行驱逐本体）
    sessionEntry.evictLru!(null)

    // 复合入口语义（core lru-unsubscribe.test.ts 全量覆盖，此处锁装配接线正确）：
    // 被驱逐会话发 session.unsubscribe；保留区 8 个零 RPC
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1)
    expect(mockUnsubscribe).toHaveBeenCalledWith(sids[0])
    // 驱逐本体生效（分区 + hydrated 同删）
    expect(chatStore.isHydrated(sids[0]!)).toBe(false)
    expect(chatStore.isHydrated(sids[1]!)).toBe(true)
  })

  it('evictLru 未超阈值：零驱逐零 RPC（幂等安全）', () => {
    seedPartitions(8)

    sessionEntry.evictLru!(null)

    expect(mockUnsubscribe).not.toHaveBeenCalled()
  })
})

describe('SessionApiPort 归档 RPC 透传（[u-renderer-entry]）', () => {
  beforeEach(() => {
    mockArchive.mockClear()
  })

  it('archive 成员透传 session.archive（移动壳无归档 UI 入口，端口形状对齐桌面）', async () => {
    await expect(__testing.sessionApiPort.archive!('arc-sid')).resolves.toEqual({ sessionId: 'arc-sid' })
    expect(mockArchive).toHaveBeenCalledWith('arc-sid')
  })
})

describe('ChatApiPort 正文按需拉取透传（perf-batch P4）', () => {
  beforeEach(() => {
    mockSubscribeBody.mockClear()
  })

  it('subscribeBody 成员透传 body.subscribe（useChat 点开思考链的壳侧装配源）', async () => {
    await useChatInstance.subscribeBody('sid-body', 'key-1', 2)
    expect(mockSubscribeBody).toHaveBeenCalledWith('sid-body', 'key-1', 2)
  })
})

describe('序号缺口历史整体刷新编排（[chat-log filelog F05]）', () => {
  beforeEach(() => {
    resetChatModuleStateForTest()
    mockGetHistory.mockClear()
  })

  it('成功路径：getHistory(reason=reconnect) 后经 chatStore.reconcileHistory 整体替换窗口', async () => {
    const reconcileSpy = vi.spyOn(chatStore, 'reconcileHistory')
    __testing.refreshHistoryAfterGap('gap-ok')
    await vi.waitFor(() => expect(reconcileSpy).toHaveBeenCalled())
    expect(mockGetHistory).toHaveBeenCalledWith('gap-ok', { reason: 'reconnect' })
    expect(reconcileSpy).toHaveBeenCalledWith(
      'gap-ok',
      [],
      expect.objectContaining({ truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }),
      expect.objectContaining({}),
    )
    reconcileSpy.mockRestore()
  })

  it('失败路径：getHistory reject 时 warn 留痕且不向上抛（fire-and-forget）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockGetHistory.mockRejectedValueOnce(new Error('net down'))
    expect(() => __testing.refreshHistoryAfterGap('gap-fail')).not.toThrow()
    await vi.waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('history refresh after ordinal gap failed for gap-fail'),
        expect.any(Error),
      ),
    )
    warnSpy.mockRestore()
  })
})

describe('core toast 通道装配（A7/U14）', () => {
  beforeEach(() => {
    errorBarTesting.resetErrorBarForTest()
  })

  it('toast 注入 = 错误条通道（非 console）：error 调用即写入错误条单槽', () => {
    // core 失败情形形态实调（useChat 侧 deps.toast.error(deps.t(...)) 的翻译后文案直入）
    __testing.errorBarToast.error('composable.revokeFailed 文案')

    expect(errorBarMessage.value).toBe('composable.revokeFailed 文案')
  })

  it('warning 同入错误条单槽（移动壳无分级 toast 组件，error/warning 同一出口）', () => {
    __testing.errorBarToast.warning('需用户处置的信号')

    expect(errorBarMessage.value).toBe('需用户处置的信号')
  })

  it('单槽覆盖式（core 通道与错误条既有形态一致）：后到覆盖前条', () => {
    __testing.errorBarToast.error('first')
    __testing.errorBarToast.error('second')

    expect(errorBarMessage.value).toBe('second')
  })
})

describe('mobile 动作通知记录化（B5）', () => {
  beforeEach(() => {
    resetChatModuleStateForTest()
    errorBarTesting.resetErrorBarForTest()
    mockAppendNotice.mockReset()
  })

  it('RPC 在途不乐观直插；成功回执后才投影 system 行', async () => {
    let resolveReceipt!: (value: { sessionId: string; seq: number; epoch: number; key: string }) => void
    mockAppendNotice.mockReturnValue(new Promise((resolve) => { resolveReceipt = resolve }))

    const pending = appendActionNotice('b5-sid', '已停止子代理')
    expect(mockAppendNotice).toHaveBeenCalledWith('b5-sid', '已停止子代理')
    expect(chatStore.getMessages('b5-sid')).toHaveLength(0)

    resolveReceipt({ sessionId: 'b5-sid', seq: 1, epoch: 1, key: 'n-b5' })
    await pending
    expect(chatStore.getMessages('b5-sid')).toEqual([
      expect.objectContaining({ id: 'n-b5', role: 'system', content: '已停止子代理' }),
    ])
  })

  it('RPC 失败不投影，并经既有错误条通道显式上报', async () => {
    mockAppendNotice.mockRejectedValue(new Error('rpc lost'))
    await appendActionNotice('b5-failed', '已停止子代理')
    expect(chatStore.getMessages('b5-failed')).toHaveLength(0)
    expect(errorBarMessage.value).toBe((i18n.global.t as (key: string) => string)('mobile.notices.appendFailed'))
  })
})

describe('[W2] 状态层拉取装配（sessionApiPort.getState + liveState deps）', () => {
  beforeEach(() => {
    _resetLruForTest()
    resetChatModuleStateForTest()
    mockStreamSubscribe.mockClear()
    mockUnsubscribe.mockClear()
    mockSwitchSession.mockClear()
    mockSwitchSession.mockResolvedValue(undefined)
    mockGetHistory.mockClear()
    mockGetHistory.mockResolvedValue({
      messages: [],
      truncated: false,
      loadedTurns: 0,
      totalTurnsEstimate: 0,
    })
    mockCommand.mockReset()
  })

  afterEach(() => {
    liveStateStore.removeLiveState('w2-port-sid')
    liveStateStore.removeLiveState('w2-pull-sid')
  })

  it('端口形状：sessionApiPort.getState 存在且经 command 直发 session.getState（对齐桌面 api/session-api-port.ts:51-54）', async () => {
    mockCommand.mockResolvedValue({ sessionId: 'w2-port-sid', modelId: 'prov-a/model-a' })

    await expect(__testing.sessionApiPort.getState!('w2-port-sid')).resolves.toEqual({
      sessionId: 'w2-port-sid',
      modelId: 'prov-a/model-a',
    })

    expect(mockCommand).toHaveBeenCalledWith(
      'session.getState',
      { sessionId: 'w2-port-sid' },
    )
  })

  it('deps 注入 liveState：selectSession 切入链尾部拉取状态层（缓存缺失门控放行，reply 落 liveStateStore）', async () => {
    mockCommand.mockResolvedValue({
      sessionId: 'w2-pull-sid',
      modelId: 'prov-w2/model-w2',
      thinkingLevel: 'high',
    })

    await selectSession('w2-pull-sid')
    // 拉取是切入链步 13 的 fire-and-forget；微任务清空等其落库
    for (let i = 0; i < 6; i++) await Promise.resolve()

    expect(mockCommand).toHaveBeenCalledWith(
      'session.getState',
      { sessionId: 'w2-pull-sid' },
    )
    expect(liveStateStore.liveStateOf('w2-pull-sid')).toEqual({
      modelId: 'prov-w2/model-w2',
      thinkingLevel: 'high',
    })
  })
})

// [edit-resend] ChatApiPort 树回退 RPC 装配断言（session.editAndResend 透传，桌面
// chatApiPort 同款装配——use-composables-bundle SS2/SS3 锁的是桌面侧，本节锁移动壳端口面）
describe('chatApiPort 装配：editAndResend 树回退 RPC 透传', () => {
  beforeEach(() => {
    mockEditAndResend.mockClear()
  })

  it('editAndResend 四参原样透传 chat 域（session.editAndResend，实现与桌面 chatApiPort 同构；消息域收敛：新消息 id 由 runtime 签发）', async () => {
    const segments = [{ type: 'text' as const, text: 'edited' }]

    await expect(
      __testing.chatApiPort.editAndResend('u5-edit-sid', 'm-1', 'edited', segments),
    ).resolves.toMatchObject({ edited: true })

    expect(mockEditAndResend).toHaveBeenCalledTimes(1)
    expect(mockEditAndResend).toHaveBeenCalledWith('u5-edit-sid', 'm-1', 'edited', segments)
  })
})

// [消息域收敛] 端口成员与壳侧出口透传锁：submitDelivery 五参形态（intent 透传，messageId
// 由 runtime 签发回执返回）/ sessionApiPort.create 第 7 参幂等键改名透传 / resyncDelivery
// 壳侧 RPC 面保留（QueueSheet 重试改走 cancel+submit 后本出口无生产消费方，透传面仍在册）
describe('消息域收敛：submitDelivery / create / resyncDelivery 透传面', () => {
  beforeEach(() => {
    mockSubmitDelivery.mockClear()
    mockResyncDelivery.mockClear()
    mockCreateSession.mockClear()
  })

  it('chatApiPort.submitDelivery 五参原样透传 chat 域（lane 判定在 runtime 内核，壳只提交不判定）', async () => {
    const segments = [{ type: 'text' as const, text: 'hello' }]
    const images = [{ data: 'Zm9v', mimeType: 'image/png' }]

    await expect(
      __testing.chatApiPort.submitDelivery('u5-submit-sid', 'hello', images, segments, 'after-run'),
    ).resolves.toMatchObject({ messageId: 'm-submit' })

    expect(mockSubmitDelivery).toHaveBeenCalledTimes(1)
    expect(mockSubmitDelivery).toHaveBeenCalledWith('u5-submit-sid', 'hello', images, segments, 'after-run')
  })

  it('sessionApiPort.create 第 7 参 createIdempotencyKey 原样透传（remote-use A17/U18 幂等键，per-open 黏滞槽）', async () => {
    await expect(
      __testing.sessionApiPort.create('/tmp/cwd', 'label', undefined, 'proj-1', undefined, undefined, 'idem-key-1'),
    ).resolves.toEqual({ sessionId: 'new-sid' })

    expect(mockCreateSession).toHaveBeenCalledTimes(1)
    expect(mockCreateSession).toHaveBeenCalledWith('/tmp/cwd', 'label', undefined, 'proj-1', undefined, undefined, 'idem-key-1')
  })

  it('resyncDelivery 出口透传 chat 域（reply = 当前仍 pending 投影，壳不再承担对账判重语义）', async () => {
    await expect(resyncDelivery('u5-resync-sid', ['m-1', 'm-2'])).resolves.toEqual({
      sessionId: 'u5-resync-sid',
      deduped: [],
    })

    expect(mockResyncDelivery).toHaveBeenCalledTimes(1)
    expect(mockResyncDelivery).toHaveBeenCalledWith('u5-resync-sid', ['m-1', 'm-2'])
  })
})
