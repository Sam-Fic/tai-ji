/**
 * session.exited 事件端到端测试 —— 进程退出反馈链路。
 *
 * 锁定 R1（进程退出时前端无 streamSubscription → message.error 静默丢弃）+
 *      R7（退出的 session 仍可点击，触发 restore→再崩溃循环）。
 *
 * 验证链路：transport.onMessage 注册的 routeInbound handler 收到 session.exited →
 *   1. chat store markSessionError（聊天流追加 error 消息 + 重置活跃态）
 *   2. session store markDead（status 置 dead）
 *   3. toast 提示（首行 reason）
 *
 * mock 策略：vi.hoisted 捕获 ws-client.onMessage 注册的 routeInbound handler，
 * 测试向其注入 ServerMessage。mock ipc/ws-client 避免 init() 真实连接。
 *
 * 模块图装载策略：beforeAll 一次性装载全文件共享（respawn-pending 同模式）。原实现
 * 每用例 resetModules + 动态 import 重求值整条 useConnection→stores→@/api 模块图，
 * 5 用例 × ~200ms 重_eval 是本文件耗时主因（1.42s median）——useConnection 模块级
 * dispatcherInstalled/initialised 标志改由 teardown() 复位（init() 重新安装 dispatcher，
 * routeHandler 重新捕获），订阅表 / useChat 模块 Map 由 resetSubscriptionStates /
 * resetChatModuleState 复位，用例隔离语义不变。不能改顶层静态 import——@/api 门面
 * 在模块加载期捕获 isMock，stub 必须先于加载——故 beforeAll 内 stub 后动态 import。
 *
 * 运行：pnpm --filter @taiji/frontend run test -- src/__tests__/session-exited.test.ts
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, ref } from 'vue'
import type { ServerMessage, SessionGroup } from '@taiji/shared'

// vi.hoisted 保证 mock 工厂在模块加载前就绪；resetModules 后重新加载 useConnection 时
// 仍走同一 mock 工厂（mock 在 hoisted 层注册，不受 resetModules 影响）
const mockHolder = vi.hoisted(() => {
  return {
    // 捕获 transport.on（ws-client.onMessage）注册的 routeInbound handler
    routeHandler: null as ((msg: ServerMessage) => void) | null,
    // ws-client.getState 返回的 ref。vi.hoisted 在 import 前执行，不能调 vue 的 ref，
    // 这里放 null，在 beforeEach 中用真正的 ref 替换（见 beforeEach）。
    stateRef: null as ReturnType<typeof ref<string>> | null,
  }
})

// §10.2 D-1 后 useConnection 迁 core：dispatcher 经 core ws-client onMessage 注册。
// u1 实证：shim/桥不转发 mock，必须 mock core ws-client 叶子模块本身（按相对路径
// 直指 core 源文件解析到同一模块 ID）；u4 已删除 renderer lib/ws-client deprecated shim。
vi.mock('../../../core/src/transport/ws-client', () => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  send: vi.fn(),
  // getState 返回 mockHolder.stateRef（beforeEach 中用真正的 vue ref 初始化）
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

// 模块图一次性装载容器（beforeAll 内赋值，全文件用例共享同一模块实例）
let useConnection: typeof import('@/composables/useConnection').useConnection
let useChatStore: typeof import('@/stores/chat').useChatStore
let useSessionStore: typeof import('@/stores/session').useSessionStore
let useToast: typeof import('@/composables/useToast').useToast
let resetChatModuleState: typeof import('@/composables/features/chat/useChat').resetChatModuleState
let ensureStreamSubscription: typeof import('@/composables/features/chat/useChat').ensureStreamSubscription
let events: typeof import('@taiji/core/transport/api')
let getSubscriptionState: typeof import('../../../core/src/coordination/subscription-state').getSubscriptionState
let resetSubscriptionStates: typeof import('../../../core/src/coordination/subscription-state').resetSubscriptionStates
let wsClientSend: typeof import('../../../core/src/transport/ws-client').send

// VITE_MOCK=false stub 必须先于 @/api 求值（门面加载期捕获 isMock）：本文件验证 ws
// 订阅链路（subscribe RPC / events.on），mock 门面（vitest.config 默认 VITE_MOCK=true）
// 会把 sessionApi.subscribe/chatApi.streamSubscribe 换成不发 ws、不挂 events 的 stub，
// 链路断言全部失效。resetModules 仅此一次：全局 setupFiles 静态 import @taiji/core，
// 真实 ws-client 已随之进入模块缓存——清一次后全文件共享绑定到 mock 的模块图。
beforeAll(async () => {
  vi.stubEnv('VITE_MOCK', 'false')
  vi.resetModules()

  const conn = await import('@/composables/useConnection')
  useConnection = conn.useConnection
  useChatStore = (await import('@/stores/chat')).useChatStore
  useSessionStore = (await import('@/stores/session')).useSessionStore
  useToast = (await import('@/composables/useToast')).useToast
  ;({ resetChatModuleState, ensureStreamSubscription } = await import('@/composables/features/chat/useChat'))
  events = await import('@taiji/core/transport/api')
  ;({ getSubscriptionState, resetSubscriptionStates } = await import('../../../core/src/coordination/subscription-state'))
  wsClientSend = (await import('../../../core/src/transport/ws-client')).send
  // 预热 useChat 的重依赖（@/api 门面 / core barrel）——useChat import 链已含，显式
  // await 只是让冷 transform 成本集中在 beforeAll（钩子不计用例 duration）
  await import('@/api')
  await import('@taiji/core')
}, 60_000) // 冷 transform + 重模块预热：worker 负载下超默认 10s 钩子预算（respawn-pending 同模式先例）

// 手动状态重置清单（模块图共享后，用例隔离的全部承担点）：
// - pinia 新实例：chat/session store 分区态归零
// - resetChatModuleState：core useChat 模块级订阅表（streamSubscriptions 等）
// - resetSubscriptionStates：core coordination 订阅状态 Map（⑤ 的 subscribed 状态机断言对象）
// - useConnection().teardown()：core use-connection 模块级单例（dispatcherInstalled /
//   initialised / stateWatch / 各监听器），使本用例 init() 重新安装 dispatcher（routeHandler
//   重新捕获）
// - useToast().toasts 清空：toast 队列是模块级共享态（exited 处理链会入列），不清会
//   跨用例累积
beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mockHolder.routeHandler = null
  // 用真正的 vue ref 初始化（vi.hoisted 时 vue 未加载，只能在此创建）
  mockHolder.stateRef = ref('disconnected')
  resetChatModuleState()
  resetSubscriptionStates()
  useConnection().teardown()
  useToast().toasts.value = []

  // 初始化 session store 含一个 idle session
  const sessionStore = useSessionStore()
  const group: SessionGroup = {
    cwd: '/repo',
    sessions: [
      { id: 's-exit', label: 'test', cwd: '/repo', status: 'idle', lastActiveAt: 100 },
    ],
  }
  sessionStore.applySnapshot({ groups: [group] })
})

async function initAndConnect(): Promise<void> {
  mockHolder.stateRef.value = 'connecting'
  const { init } = useConnection()
  await init()
  mockHolder.stateRef.value = 'connected'
}

describe('session.exited 事件端到端反馈链路', () => {
  it('routeInbound 收到 session.exited → markSessionError + markDead + toast', async () => {
    await initAndConnect()
    expect(mockHolder.routeHandler).not.toBeNull()

    const chatStore = useChatStore()
    const sessionStore = useSessionStore()
    const { toasts } = useToast()

    // 注入 session.exited 消息
    const exitedMsg: ServerMessage = {
      type: 'session.exited',
      payload: { sessionId: 's-exit', code: 1, reason: 'Session process exited (code: 1)\n\nError: extension load failed' },
    }
    mockHolder.routeHandler!(exitedMsg)

    // 1. chat store：追加了 error 消息
    const msgs = chatStore.getMessages('s-exit')
    expect(msgs.length).toBeGreaterThanOrEqual(1)
    expect(msgs.some((m) => m.role === 'assistant' && m.status === 'error')).toBe(true)
    const errMsg = msgs.find((m) => m.status === 'error')!
    expect(errMsg.error).toContain('extension load failed') // [M2] 错误文本只住 msg.error

    // 2. session store：status 置 dead
    expect(sessionStore.list.find((s) => s.id === 's-exit')?.status).toBe('dead')

    // 3. toast：首行 reason
    expect(toasts.value.length).toBeGreaterThanOrEqual(1)
    const lastToast = toasts.value[toasts.value.length - 1]
    expect(lastToast.type).toBe('error')
    expect(lastToast.message).toContain('会话进程已退出')
    expect(lastToast.message).toContain('Session process exited') // 首行
  })

  it('session.exited 含多行 stderr 时 toast 只取首行', async () => {
    await initAndConnect()

    const { toasts } = useToast()
    const multiLineReason = `Session process exited (code: 1)\n\nError: node:sqlite not found\n    at loadExtension\n    at main`

    mockHolder.routeHandler!({
      type: 'session.exited',
      payload: { sessionId: 's-exit', code: 1, reason: multiLineReason },
    })

    const lastToast = toasts.value[toasts.value.length - 1]
    // toast 只含首行，不含 stack trace
    expect(lastToast.message).toContain('Session process exited')
    expect(lastToast.message).not.toContain('node:sqlite')
    expect(lastToast.message).not.toContain('at loadExtension')
  })

  it('session.exited 重置 chat 活跃态（流式中崩溃不复位 → UI 卡死）', async () => {
    await initAndConnect()

    const chatStore = useChatStore()
    // 模拟流式中：创建 streaming entity（取代 setStreaming(true)，isGenerating 从实体派生）
    chatStore.applyMessageEvent('s-exit', { type: 'message.message_start', payload: { sessionId: 's-exit', messageId: 'a-exit' } })
    expect(chatStore.isGenerating('s-exit')).toBe(true)

    mockHolder.routeHandler!({
      type: 'session.exited',
      payload: { sessionId: 's-exit', code: 1, reason: 'crashed' },
    })

    // 关键：isGenerating 复位（规则 #3，markSessionError → finalizeSession 收尾 streaming entity）
    expect(chatStore.isGenerating('s-exit')).toBe(false)
  })

  it('session.exited 对未知 sessionId 仍 toast（兜底，防静默丢弃）', async () => {
    await initAndConnect()

    const { toasts } = useToast()
    const sessionStore = useSessionStore()
    const beforeCount = sessionStore.list.length

    mockHolder.routeHandler!({
      type: 'session.exited',
      payload: { sessionId: 'unknown-ghost', code: 0, reason: 'orphan exit' },
    })

    // markDead 对未知 session 是 no-op（列表不变）
    expect(sessionStore.list.length).toBe(beforeCount)
    // 但 toast 仍触发（不静默丢弃）
    expect(toasts.value.some((t) => t.message.includes('orphan exit'))).toBe(true)
  })

  it('session.exited 失效本地流订阅：旧 events handler 移除 + 恢复窗口/respawn 后重发 subscribe', async () => {
    await initAndConnect()

    const chatStore = useChatStore()
    const sessionStore = useSessionStore()
    /** ws 上 session.subscribe RPC 发出次数（reply 无人回会 reject，不影响计数） */
    const subscribeCalls = () =>
      (wsClientSend as ReturnType<typeof vi.fn>).mock.calls.filter((args) => (args[0] as { type?: string }).type === 'session.subscribe').length
    const dispatchStart = (messageId: string) =>
      events.dispatchSession('s-exit', {
        type: 'message.message_start',
        payload: { sessionId: 's-exit', messageId },
      })
    const flushAsync = () => new Promise((r) => setTimeout(r, 0))

    // 首次订阅（模拟用户首次 send 前的惰性订阅建立）：subscribe RPC 发出 + events handler 挂载
    ensureStreamSubscription('s-exit', chatStore, sessionStore)
    await flushAsync()
    expect(subscribeCalls()).toBe(1)
    dispatchStart('m1')
    await nextTick()
    expect(chatStore.isGenerating('s-exit')).toBe(true)

    // pi 死亡
    mockHolder.routeHandler!({
      type: 'session.exited',
      payload: { sessionId: 's-exit', code: 1, reason: 'crashed' },
    })

    // invalidateStreamSubscription 已执行：旧订阅状态清除 + 旧 events handler 移除。
    // [T4 回流修复] 随后恢复窗口订阅立即重发 subscribe（第 2 次）——成为恢复后新 bus entry
    // 的订阅者，restored live 可达；subscriptionStates 留 subscribed=false 意图条目。
    // （subscribe RPC 发出经 subscribeImpl 的动态 import microtask，先 flush 再断言）
    await flushAsync()
    expect(subscribeCalls()).toBe(2)
    expect(getSubscriptionState('s-exit')).toMatchObject({ subscribed: false })
    // [A5 修复接线] 恢复窗口经 lifecycle factory deps.ensureStream 全套重建：events handler
    // 在 exited 同步链内即重挂（原「旧 handler 缺位、恢复帧落空」窗口结构性消除——恢复后
    // 的 session.delivery 帧不再因无订阅者被静默丢弃）。dispatch m2 点亮 streaming = 新
    // handler 已在位（修复前此处 false = m2 落空）。
    dispatchStart('m2')
    await nextTick()
    expect(chatStore.isGenerating('s-exit')).toBe(true)

    // respawn 后再次 ensure：openRestoreWindow 已在 exited 链内全套重建（handler 在位 +
    // bus 订阅在），streamSubscriptions 幂等检查正确短路——不重发 subscribe（修复前的
    // 「第 3 次」不再需要：重建已提前完成，这正是 A5 修复「恢复帧不再落空」的簿记形态）
    ensureStreamSubscription('s-exit', chatStore, sessionStore)
    await flushAsync()
    expect(subscribeCalls()).toBe(2)

    // 已重挂的 events handler 生效：dispatch message_start 驱动 streaming 态
    dispatchStart('m3')
    await nextTick()
    expect(chatStore.isGenerating('s-exit')).toBe(true)
  })
})
