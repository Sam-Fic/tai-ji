/**
 * respawn 过渡态端到端测试（T4 回流修复，Gate B 实测缺陷回归）。
 *
 * Gate B 实测：pi kill -9 后 runtime 3/3 自动恢复成功，但 renderer 0/3 出现 T4 提示条——
 * UI 立即进终态错误页（composer 卸载），session.restored 两条通路（live 定向推送 /
 * ring 回放）都不可达。修复后行为（本文件锁定）：
 * - 意外退出（非强制）→ respawnPending 过渡态（panel 派生保持 conversation 形态，
 *   composer 可用——恢复窗口发消息经 runtime join 送达的 UI 半边）+ 恢复窗口订阅
 *   （立即重发 subscribe，成为恢复后新 bus entry 的订阅者 → restored live 可达）；
 * - session.restored 到达 → 过渡态收尾 + dead 复位 + 对话流插 T4 恢复提示条；
 * - session.restoreFailed：willRetry=true 保持过渡态；willRetry=false（熔断）→ 收尾回
 *   终态 dead 页 + 失败提示条；
 * - 无超时兜底（时间机制删除裁决）：恢复无响应时过渡态持续（用户操作收尾——重试/发消息/
 *   删除会话）；
 * - 用户强制退出 → 直接终态（过渡态不出现，A7 反向验收）。
 *
 * mock 策略：与 session-exited.test.ts 同款（vi.hoisted 捕获 routeInbound handler 注入
 * ServerMessage；VITE_MOCK=false 强制真实 api domains；ws-client mock 捕获 send）。
 *
 * 模块图装载策略：beforeAll 一次性装载全文件共享（每用例 resetModules 重求值整条
 * useConnection→useMessageEffects→stores→@/api 模块图是慢用例主因）。不能改顶层静态
 * import——@/api 门面在模块加载期捕获 isMock，stub 必须先于加载——故 beforeAll 内
 * stub 后动态 import 一次。用例隔离改由手动状态重置承担（见 beforeEach 注释）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/respawn-pending.test.ts
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ref, nextTick } from 'vue'
import type { ServerMessage, SessionGroup } from '@taiji/shared'
import type { PanelViewInput } from '@taiji/core'

const mockHolder = vi.hoisted(() => {
  return {
    routeHandler: null as ((msg: ServerMessage) => void) | null,
    stateRef: null as ReturnType<typeof ref<string>> | null,
  }
})

vi.mock('../../../core/src/transport/ws-client', () => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  send: vi.fn(),
  getState: () => mockHolder.stateRef!,
  setRestarting: vi.fn(),
  setFailed: vi.fn(),
  onMessage: vi.fn((cb: (msg: ServerMessage) => void) => {
    mockHolder.routeHandler = cb
    return () => { mockHolder.routeHandler = null }
  }),
  onQueueDrop: vi.fn(() => () => {}),
  // u3（connection-datasync-ssot）起 core use-connection init 链路新增的 ws-client 依赖，
  // mock 工厂须补形状：auth 应答/拒绝单槽信号（返回取消函数）+ 抑制位读口/复位 + 等待态/探活
  onAuthAccepted: vi.fn(() => () => {}),
  onAuthRejected: vi.fn(() => () => {}),
  isAuthRejectedSuppressed: vi.fn(() => false),
  resetAuthRejectionSuppression: vi.fn(),
  setWaitingRuntime: vi.fn(),
}))

vi.mock('@/lib/ipc', () => ({
  // 连接控制器快照读口桩（connection-datasync-ssot §6.2：null = 不发起连接）
  getRuntimeTargetSnapshot: vi.fn(async () => null),
  onRuntimePort: vi.fn(() => () => {}),
  onRuntimeRestarting: vi.fn(() => () => {}),
  onRuntimeFailed: vi.fn(() => () => {}),
  // RD-3#2：启动失败真因消费端口（core use-connection init 会调用，mock 须补形状）
  onRuntimeError: vi.fn(() => () => {}),
  getRuntimeStartError: vi.fn(async () => null),
  restartRuntime: vi.fn(async () => {}),
}))

let useConnection: typeof import('@/composables/useConnection').useConnection
let useChatStore: typeof import('@/stores/chat').useChatStore
let useSessionStore: typeof import('@/stores/session').useSessionStore
let resetChatModuleState: typeof import('@/composables/features/chat/useChat').resetChatModuleState
let forcedExitMarks: typeof import('@/composables/effects/forced-exit-marks')
let useToast: typeof import('@/composables/useToast').useToast

// 模块图一次性装载：VITE_MOCK stub 必须先于 @/api 求值（门面加载期捕获 isMock），
// 故在此 stub 后动态 import；用例内的 await import 全部命中模块缓存（零重求值）。
// resetModules 仅此一次：全局 setupFiles 静态 import @taiji/core，真实 ws-client 已随
// 之进入模块缓存——不清缓存则 core use-connection 绑定的是真实 ws-client（本文件的
// ws-client mock 只对重载后的图生效）；清一次后全文件共享绑定到 mock 的模块图，
// mock 注册本身不随 resetModules 撤销。
beforeAll(async () => {
  vi.stubEnv('VITE_MOCK', 'false')
  vi.resetModules()
  const conn = await import('@/composables/useConnection')
  useConnection = conn.useConnection
  useChatStore = (await import('@/stores/chat')).useChatStore
  useSessionStore = (await import('@/stores/session')).useSessionStore
  ;({ resetChatModuleState } = await import('@/composables/features/chat/useChat'))
  forcedExitMarks = await import('@/composables/effects/forced-exit-marks')
  ;({ useToast } = await import('@/composables/useToast'))
  // 预热用例内动态 import 的其余重模块（useSidebar / core / api 门面 / events）
  await Promise.all([
    import('@/api'),
    import('@/composables/features/sidebar/useSidebar'),
    import('@taiji/core'),
    import('@taiji/core/transport/api'),
  ])

}, 60_000) // 冷 transform + 重模块预热：5 worker 负载下超默认 10s 钩子预算（2026-11-24 全量跑实测超时，显式预算兜底）

// 手动状态重置清单（模块图共享后，用例隔离的全部承担点）：
// - pinia 新实例：chat/session store 分区态（respawnPending 是 store 内 ref，随新 store 归零）
// - resetChatModuleState：core useChat 模块级订阅表 / 观测计数（streamSubscriptions 等）
// - useConnection().teardown()：core use-connection 模块级单例（dispatcherInstalled /
//   initialised / stateWatch / 各监听器），使本用例 init() 重新安装 dispatcher（routeHandler
//   重新捕获）
// - resetForcedExitMarks：强制退出意图标记 Set
// - useToast().toasts 清空：toast 队列是模块级共享态（exited 处理链会入列），不清会
//   跨用例累积触 in-flight 上限丢弃
beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mockHolder.routeHandler = null
  mockHolder.stateRef = ref('disconnected')
  resetChatModuleState()
  useConnection().teardown()
  forcedExitMarks.resetForcedExitMarks()
  useToast().toasts.value = []

  const sessionStore = useSessionStore()
  const group: SessionGroup = {
    cwd: '/repo',
    sessions: [
      { id: 's-respawn', label: 'test', cwd: '/repo', status: 'idle', lastActiveAt: 100 },
    ],
  }
  sessionStore.applySnapshot({ groups: [group] })
})

// 用例间过渡态清理：对仍开启的恢复窗口注入 restored 帧走真实收尾路径（清 respawnPending
// 分区）。残留分区会让下一用例的断言被本用例遗留态污染；收尾写入落在本用例已废弃的
// store 上，随下一用例新 pinia 丢弃。
afterEach(() => {
  mockHolder.routeHandler?.({
    type: 'session.restored',
    payload: { sessionId: 's-respawn', attempts: 1 },
  })
})

async function initAndConnect(): Promise<void> {
  mockHolder.stateRef.value = 'connecting'
  const { init } = useConnection()
  await init()
  mockHolder.stateRef.value = 'connected'
}

/** Panel 派生事实包（三个用例的单源入参；hasMessages/isTraceView/hasFormOverlay/isFlowActive 本文件恒定）。 */
function panelFacts(): PanelViewInput {
  const chatStore = useChatStore()
  const sessionStore = useSessionStore()
  return {
    sessionId: 's-respawn',
    hasMessages: true,
    isSessionDead: sessionStore.list.find((s) => s.id === 's-respawn')?.status === 'dead',
    isSessionRespawning: chatStore.isRespawnPending('s-respawn'),
    isTraceView: false,
    hasFormOverlay: false,
    isFlowActive: false,
  }
}

/** 意外退出注入（code: 1 = 崩溃形态；强制退出走 forced-exit-marks 标记区分，帧形状相同） */
function injectExited(sessionId = 's-respawn'): void {
  mockHolder.routeHandler!({
    type: 'session.exited',
    payload: { sessionId, code: 1, reason: 'Session process exited (code: 1)' },
  })
}

function injectRestored(sessionId = 's-respawn', attempts = 1): void {
  mockHolder.routeHandler!({
    type: 'session.restored',
    payload: { sessionId, attempts },
  })
  // [chat-log T-b2] 恢复横幅记录化：runtime 在恢复成功出口同发 session.restored 帧与
  // message.notice{kind:'pi-respawn', variant:'restored'} 记录帧——投影归 core
  // notice-record handler（本处模拟 runtime 的双发，与生产同构）
  mockHolder.routeHandler!({
    type: 'message.notice',
    payload: { sessionId, key: 'n-respawn-test', kind: 'pi-respawn', variant: 'restored' },
  })
}

function injectRestoreFailed(sessionId: string, willRetry: boolean): void {
  mockHolder.routeHandler!({
    type: 'session.restoreFailed',
    payload: { sessionId, attempts: 1, willRetry, reason: 'spawn failed' },
  })
}

describe('respawn 过渡态（T4 回流修复）', () => {
  it('① 意外退出 → 进过渡态（不进终态派生：composer 判据保持 conversation）', async () => {
    await initAndConnect()
    const chatStore = useChatStore()
    const sessionStore = useSessionStore()
    const { derivePanelView } = await import('@taiji/core')

    injectExited()

    // 过渡态分区置位（侧栏 status 仍 dead——置灰准确；panel 派生被 isSessionRespawning 抑制）
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)
    expect(sessionStore.list.find((s) => s.id === 's-respawn')?.status).toBe('dead')
    const view = derivePanelView(panelFacts())
    // conversation 形态 = Panel.vue Composer 渲染判据（dead 才卸载 composer）
    expect(view.kind).toBe('conversation')
  })

  it('② session.restored 到达 → 过渡态收尾 + dead 复位 + T4 恢复提示条入流', async () => {
    await initAndConnect()
    const chatStore = useChatStore()
    const sessionStore = useSessionStore()

    injectExited()
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)

    injectRestored()
    expect(chatStore.isRespawnPending('s-respawn')).toBe(false)
    // dead 复位（revive：dead → idle）
    expect(sessionStore.list.find((s) => s.id === 's-respawn')?.status).toBe('idle')
    // T4 提示条（respawnRestored 文案经 appendRespawnNotice 入对话流）
    const msgs = chatStore.getMessages('s-respawn')
    const notice = msgs.find((m) => m.role === 'system' && (m.details as { variant?: string } | undefined)?.variant === 'restored')
    expect(notice).toBeDefined()
    expect(notice!.content.length).toBeGreaterThan(0)
  })

  it('③ restoreFailed：willRetry=true 保持过渡态；willRetry=false（熔断）收尾回终态 + 失败提示条', async () => {
    await initAndConnect()
    const chatStore = useChatStore()
    const sessionStore = useSessionStore()

    injectExited()
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)

    // 第一次失败：runtime 自动续排，过渡态保持（防提示条闪烁）
    injectRestoreFailed('s-respawn', true)
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)
    expect(sessionStore.list.find((s) => s.id === 's-respawn')?.status).toBe('dead')

    // 第二次失败：熔断（willRetry=false）→ 收尾过渡态，终态 dead 页保留「重新打开」
    injectRestoreFailed('s-respawn', false)
    expect(chatStore.isRespawnPending('s-respawn')).toBe(false)
    expect(sessionStore.list.find((s) => s.id === 's-respawn')?.status).toBe('dead')
    const msgs = chatStore.getMessages('s-respawn')
    const notice = msgs.find((m) => (m.details as { variant?: string } | undefined)?.variant === 'restoreFailed')
    expect(notice).toBeDefined()
  })

  it('④ 恢复窗口发消息不报错：composer 可用（①）+ delivery.submit RPC 经 ws 发出（runtime join 半边见 runtime 单测）', async () => {
    await initAndConnect()
    const wsSend = vi.mocked((await import('../../../core/src/transport/ws-client')).send)
    const chatStore = useChatStore()

    injectExited()
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)

    // 过渡态（pending）下发送：UI 半边 = 无本地 dead 拦截，消息走既有发送编排链路发出
    //（runtime 侧 ensureActive join 等恢复完成后送达——该半边已有 runtime 单测）
    // [u3c/D1] 发送链已收敛统一提交：RPC 类型为 delivery.submit（旧 message.send 保留至 u5 协议退役）
    const { useChat } = await import('@/composables/features/chat/useChat')
    // [R2-A5] send 契约 Promise<boolean>：不 throw（失败 toast 消化 + 乐观回滚），
    // false = RPC 失败。本环境 ws-client mock 的 send 返回 falsy（= 未送上 wire），
    // request 层 fast-fail → false——用例锁定「恢复窗口发送不被 dead 拦截、提交链照常
    // 出站 delivery.submit」，RPC 回复半边归 runtime 单测。
    await expect(useChat().send('s-respawn', [{ type: 'text', text: 'hello during recovery' }])).resolves.toBe(false)
    const sentTypes = wsSend.mock.calls.map((args) => (args[0] as { type?: string }).type)
    expect(sentTypes).toContain('delivery.submit')
  })

  it('⑤ 用户强制退出 → 直接终态（过渡态不出现，A7 反向验收）', async () => {
    await initAndConnect()
    const chatStore = useChatStore()
    const sessionStore = useSessionStore()

    // forceQuit RPC 发出前的意图标记（onForceQuitSession 同款时序）
    forcedExitMarks.markForcedExit('s-respawn')
    injectExited()

    expect(chatStore.isRespawnPending('s-respawn')).toBe(false)
    expect(sessionStore.list.find((s) => s.id === 's-respawn')?.status).toBe('dead')
    // 标记读后即清（一次意图只消费一次）
    expect(forcedExitMarks.consumeForcedExit('s-respawn')).toBe(false)
  })

  it('⑥ 无超时兜底：恢复无响应时过渡态持续（时间机制删除裁决，收尾权归帧与用户操作）', async () => {
    vi.useFakeTimers()
    try {
      await initAndConnect()
      const chatStore = useChatStore()

      injectExited()
      expect(chatStore.isRespawnPending('s-respawn')).toBe(true)

      // 30s（原超时阈值）后仍 pending——不做超时判死回落；收尾出口 = restored/restoreFailed
      // 帧、恢复窗口发消息（用例⑧）、重试/删除等用户操作
      await vi.advanceTimersByTimeAsync(30_000)
      expect(chatStore.isRespawnPending('s-respawn')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('⑦ 手动重开（useSidebar.restoreSession）：本地清零已删（D3），过渡态收尾改由 restored 帧驱动；revive-on-RPC-reply 保留即时复位 dead', async () => {
    await initAndConnect()
    const chatStore = useChatStore()
    const sessionStore = useSessionStore()
    const sessionApiMod = await import('@/api')

    injectExited()
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)

    // spy restore RPC；后续 core 13 步切入链在本测试环境无 transport 会失败——壳侧
    // catch 降级（toast + warn，不重抛），revive 不被切入失败阻断照常执行
    vi.spyOn(sessionApiMod.session, 'restoreSession').mockResolvedValue({ id: 's-respawn', label: 'test', cwd: '/repo' })
    const { useSidebar } = await import('@/composables/features/sidebar/useSidebar')
    const sidebar = useSidebar()
    await expect(sidebar.restoreSession('s-respawn')).resolves.toBeUndefined()

    // revive-on-RPC-reply（D3 保留件）：RPC 成功即复位 dead → idle（切入失败不阻断）；
    // runtime 重启后无 restored 帧的场景靠它收尾
    expect(sessionStore.list.find((s) => s.id === 's-respawn')?.status).toBe('idle')
    // [D3] 本地 clearRespawnPending 已删：RPC 成功本身不再清过渡态（清零权归 runtime
    // facade 尾部出口的 restored 帧——手动恢复于 respawn 编排上下文命中时发布）
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)

    // runtime 尾部出口发布 restored（手动路径信号③/①命中）→ 经恢复窗口订阅收尾
    injectRestored()
    expect(chatStore.isRespawnPending('s-respawn')).toBe(false)
  })

  it('⑧ 恢复窗口发消息 → message_start 到达（join 路径无 restored 帧）→ 收尾 + dead 复位 + T4 条（Gate B A7 缺陷回归）', async () => {
    // 缺陷复现链：kill → 1s 内发消息 → runtime 惰性恢复 join 先于 D7 timer 完成 →
    // timer fire「already active/restoring — skip auto respawn」→ session.restored 帧永不
    // 发布 → 过渡态无收尾信号，30s 超时后回落 dead 终态页（用户被迫手动「重新打开」）。
    // 修复：恢复窗口内 message.start（新 pi 已在处理用户消息）经 useChat 收尾 gate 收尾。
    await initAndConnect()
    const chatStore = useChatStore()
    const sessionStore = useSessionStore()
    const events = await import('@taiji/core/transport/api')
    const { derivePanelView } = await import('@taiji/core')

    injectExited()
    expect(chatStore.isRespawnPending('s-respawn')).toBe(true)

    // 恢复窗口内发消息（send 建立订阅；runtime join 半边见用例④）
    const { useChat } = await import('@/composables/features/chat/useChat')
    await useChat().send('s-respawn', [{ type: 'text', text: 'hello during recovery' }])

    // 恢复完成（无 session.restored 帧）后新 pi 开始处理：message_start 经恢复窗口订阅到达。
    // [chat-log T-b2] 恢复横幅由 runtime notice 记录承载——join 路径下 runtime 同样在恢复
    // 成功出口双发（session.restored 可能不入 ring，notice 记录帧照发），此处按生产同构补发。
    events.dispatchSession('s-respawn', {
      type: 'message.message_start',
      payload: { sessionId: 's-respawn', messageId: 'm-join' },
    })
    events.dispatchSession('s-respawn', {
      type: 'message.notice',
      payload: { sessionId: 's-respawn', key: 'n-join-respawn', kind: 'pi-respawn', variant: 'restored' },
    })
    await nextTick()

    // 过渡态收尾 + dead 复位（用户不再见 dead 终态屏，无需手动「重新打开」）
    expect(chatStore.isRespawnPending('s-respawn')).toBe(false)
    expect(sessionStore.list.find((s) => s.id === 's-respawn')?.status).toBe('idle')
    // T4 恢复提示条入流（notice{pi-respawn} 记录投影，与 restored 帧路径同文案）
    const msgs = chatStore.getMessages('s-respawn')
    const notice = msgs.find((m) => m.role === 'system' && (m.details as { variant?: string } | undefined)?.variant === 'restored')
    expect(notice).toBeDefined()
    // 派生保持 conversation 形态（Panel.vue Composer 渲染判据，dead 占位不出现）
    const view = derivePanelView(panelFacts())
    expect(view.kind).toBe('conversation')
  })
})
