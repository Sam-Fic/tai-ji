/**
 * WS 重连后订阅恢复集成测试（M1 / W09 follow-up）。
 *
 * 根因链（四段缺一不可）：
 * 1. runtime：ws onDisconnect → bus.unsubscribeAll(ws) 清空该连接全部订阅
 * 2. core ws-client onopen 只置状态；use-connection 重连路径只重连不重订阅
 * 3. useChat.ensureStreamSubscription 的 streamSubscriptions.has 幂等检查 + 本模块
 *    subscriptionStates.subscribed 标记，重连后全部短路 → subscribe 永不重发
 * 4. 唯一自愈通道（seq-gap 分支 5 reconcile）需要先收到一条带 seq 的跳号消息才触发——
 *    W09 删除 broadcast 兜底路径后无消息到达，自愈通道失效
 *
 * 修复：connected false→true 迁移时 use-connection 调 resubscribeAll()——
 * subscribed 条目重置后带 fromSeq=lastSeenSeq 增量重订（回放断线期间 ring 消息），
 * 新 bus（runtime 重启）基线收缩到新 seq 空间，断线期间失败的订阅意图（subscribed=false）重发。
 *
 * 覆盖：
 * - TC-R1: 重连触发增量重订阅（subscribe(sid, lastSeenSeq)）
 * - TC-R2: 断线期间 stream 消息经 snapshot 增量回放恢复，且无重复 dispatch
 * - TC-R3: state 类经 stateSnapshot 恢复（last-value 语义）
 * - TC-R4: 重连后 transient（无 seq）live 消息正常 dispatch（订阅已重建）
 * - TC-R5: 重连后 stream 递进消息正常 dispatch，旧 seq 仍被 drop（gap 检测恢复）
 * - TC-R6: 断线期间订阅失败的意图条目（subscribed=false）重连后重发（无 fromSeq）
 * - TC-R7: runtime 重启（新 bus，seqCounter 归零）基线收缩——后续 seq=1 消息不被 drop
 * - TC-R8: 无订阅条目时重连 no-op
 *
 * 构造方式（D9 测试 seam 复位）：ws-client 1 处 vi.mock（use-connection 顶层依赖，
 * 不可消）+ dispatcher 1 处注入——pending/events/subscribe 三件套经真实
 * configureRouteInbound 显式传 TransportPorts fake（不再 vi.mock 模块内部），
 * 断言语义与改写前一致。
 *
 * 运行：cd packages/core && npx vitest run src/transport/__tests__/use-connection-reconnect-resubscribe.test.ts
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { ref, nextTick, type Ref } from 'vue'
import type { ServerMessage } from '@taiji/shared'
import type { ConnectionState } from '../ws-client'
import { useConnection, setConnectionPorts, ensureDispatcher, type ConnectionPorts } from '../use-connection'
import { configureRouteInbound, type TransportPorts } from '../../coordination/route-inbound'
import {
  subscribeSession,
  resetSubscriptionStates,
  getSubscriptionState,
} from '../../coordination/subscription-state'
import { resetResyncTrigger } from '../../coordination/resync-trigger'

// ── ws-client mock：捕获 onMessage 注册的 dispatcher + 可控连接状态 ref ──
// mockStateRef 必须是单一 const 实例：use-connection 的 connected 迁移 watch 在 beforeAll
// init() 时捕获 getState() 返回的 ref，重新赋值变量会让 watch 失联（只允许 .value 变更）。
// ws-client 是 use-connection 顶层依赖（D9：mock 不可消也不必消）。
// setRestarting / setFailed 驱动 mockStateRef（生产语义：置态即迁移，watch 同步跟随）——
// T-f F8 的 runtime-failed 归因用例依赖「handler 内 setFailed 的状态迁移先于 reason 补写」
// 这一真实次序。
const mockStateRef = ref<ConnectionState>('disconnected')
let inboundHandler: ((msg: ServerMessage) => void) | null = null
vi.mock('../ws-client', () => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  getState: () => mockStateRef,
  setRestarting: vi.fn(() => { mockStateRef.value = 'restarting' }),
  setFailed: vi.fn(() => { mockStateRef.value = 'failed' }),
  onMessage: (cb: (msg: ServerMessage) => void) => {
    inboundHandler = cb
    return () => {
      inboundHandler = null
    }
  },
  onQueueDrop: vi.fn(() => () => {}),
  // 连接控制器新消费面（connection-datasync-ssot）：本地 init 会注册/调用
  setWaitingRuntime: vi.fn(),
  onAuthAccepted: vi.fn(() => () => {}),
  onAuthRejected: vi.fn(() => () => {}),
  resetAuthRejectionSuppression: vi.fn(),
  isAuthRejectedSuppressed: vi.fn(() => false),
}))

// ── dispatcher 注入（D9）：经真实 configureRouteInbound 显式传 TransportPorts fake ──
// 消 vi.mock 模块内部（原 pending/events/domains-session 三处）：fake 对象直接传参
// （TransportPorts 即 core 内部测试 seam），dispatcher 由真实 configureRouteInbound 构造
// （内部 setSubscriptionPorts 灌入 fake subscribe + replay，重连重订阅链路与生产一致），
// 经 ensureDispatcher(ports, dispatcher) 注入安装。
const pendingFake = {
  resolve: vi.fn(),
  reject: vi.fn(),
  rejectAll: vi.fn(),
  // routeInbound 用 has 判定 msg.id 是否命中 pending；本测试的 live 消息均无 id 命中
  has: vi.fn().mockReturnValue(false),
  resolveEnvelope: vi.fn(),
}

// events fake：捕获 dispatchSession（消息到达断言）
const eventsFake = {
  dispatchSession: vi.fn(),
  dispatchGlobal: vi.fn(),
  dispatchCrossSession: vi.fn(),
}

// subscribe fake：resubscribeAll / subscribeSession 的 RPC 出口
const subscribeFake = vi.fn().mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 0 })

const portsFake: TransportPorts = {
  pending: pendingFake,
  events: eventsFake,
  subscribe: subscribeFake,
}

function makePorts(): ConnectionPorts {
  return {
    ipc: {
      getRuntimeTargetSnapshot: vi.fn().mockResolvedValue(null),
      onRuntimePort: vi.fn().mockReturnValue(() => {}),
      onRuntimeRestarting: vi.fn().mockReturnValue(() => {}),
      // [chat-log T-f F8] 捕获 use-connection 注册的真实 handler 供用例显式触发
      // 「supervisor 上报 runtime 进程退出」广播
      onRuntimeFailed: vi.fn((cb: () => void) => {
        runtimeFailedHandler = cb
        return () => { runtimeFailedHandler = null }
      }),
      // RD-3#2：启动失败真因消费端口（推送置 failed 短路徒劳重连 + init 拉取兜底）
      onRuntimeError: () => () => {},
      getRuntimeStartError: async () => null,
      restartRuntime: vi.fn().mockResolvedValue(undefined),
    },
    visibility: {
      isVisible: () => true,
      onVisibilityChange: () => () => {},
    },
    env: { isMock: false, isDev: false },
    effects: {},
    t: vi.fn((key: string) => `[${key}]`),
    onRuntimeUnavailable: vi.fn(),
  }
}

/** runtime-failed IPC 广播的注册 handler（T-f F8：手动重试形态的 reason 归因写点）。 */
let runtimeFailedHandler: (() => void) | null = null

let pushInbound: (msg: ServerMessage) => void

beforeAll(async () => {
  const ports = makePorts()
  setConnectionPorts(ports)
  // D9：注入经真实 configureRouteInbound(portsFake) 构造的 dispatcher——init() 内
  // ensureDispatcher(ports) 因 dispatcherInstalled 幂等跳过构造路径
  ensureDispatcher(ports, configureRouteInbound(portsFake))
  const { init } = useConnection()
  await init()
  expect(inboundHandler).not.toBeNull()
  pushInbound = (msg: ServerMessage) => inboundHandler!(msg)
})

beforeEach(() => {
  resetSubscriptionStates()
  // [chat-log T-c] 重同步 reason 的模块级单值复位（跨用例不泄漏上一次掉线原因）
  resetResyncTrigger()
  vi.clearAllMocks()
  mockStateRef.value = 'connected'
  subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 0 })
})

/** 模拟断开 → 重连（触发 use-connection 的 connected 迁移 watch → resubscribeAll） */
async function simulateReconnect(): Promise<void> {
  mockStateRef.value = 'disconnected'
  await nextTick()
  mockStateRef.value = 'connected'
  await nextTick()
}

/** 等 fire-and-forget 的 subscribeSession 完成（RPC mock resolve + snapshot 回放微任务） */
async function flushAsync(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
}

/** 构造带 seq 的 server-push 消息（无 id，live 通道） */
function liveMsg(seq: number, type = 'message.status', sid = 's1'): ServerMessage {
  return { type, seq, payload: { sessionId: sid } } as ServerMessage
}

describe('M1: WS 重连后订阅恢复', () => {
  it('TC-R1: 重连对 subscribed 条目发增量重订阅 subscribe(sid, lastSeenSeq)', async () => {
    // 断线前已订阅：基线 5
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await subscribeSession('s1')
    expect(getSubscriptionState('s1')).toEqual({ lastSeenSeq: 5, subscribed: true, ackedWatermark: 5 })
    vi.clearAllMocks()

    await simulateReconnect()
    await flushAsync()

    // 重连 → 增量重订阅（fromSeq=5：回放断线期间 seq>5 的消息）
    // [chat-log T-c] reason=reconnect（同进程 WS 断连，连接状态机记的原因透传进请求体）
    expect(subscribeFake).toHaveBeenCalledWith('s1', 5, 'reconnect')
  })

  it('TC-R2: 断线期间 stream 消息经 snapshot 增量回放恢复，无重复 dispatch', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await subscribeSession('s1')
    vi.clearAllMocks()

    // 断线期间 runtime publish 了 seq 6/7（ring 内，live 推送不可达）
    subscribeFake.mockResolvedValue({
      snapshot: [liveMsg(6), liveMsg(7)],
      stateSnapshot: [],
      lastSeq: 7,
    })
    await simulateReconnect()
    await flushAsync()

    // seq 6/7 各 dispatch 恰好一次（fromSeq=5 增量过滤，无重复）
    const seqs = eventsFake.dispatchSession.mock.calls
      .filter(([sid]) => sid === 's1')
      .map(([, msg]) => (msg as ServerMessage).seq)
    expect(seqs).toEqual([6, 7])
    // 基线收敛到 7（同一 bus，max 不回退）
    expect(getSubscriptionState('s1')).toEqual({ lastSeenSeq: 7, subscribed: true, ackedWatermark: 7 })
  })

  it('TC-R3: state 类经 stateSnapshot 恢复（last-value，不受 fromSeq 过滤）', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await subscribeSession('s1')
    vi.clearAllMocks()

    const contextUpdate = {
      type: 'context.update',
      seq: 4,
      payload: { sessionId: 's1', usedPercent: 60 },
    } as ServerMessage
    subscribeFake.mockResolvedValue({
      snapshot: [],
      stateSnapshot: [contextUpdate],
      lastSeq: 5,
    })
    await simulateReconnect()
    await flushAsync()

    expect(eventsFake.dispatchSession).toHaveBeenCalledWith('s1', contextUpdate)
  })

  it('TC-R4: 重连后 transient（无 seq）live 消息正常 dispatch（订阅已重建）', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await subscribeSession('s1')

    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await simulateReconnect()
    await flushAsync()
    vi.clearAllMocks()

    // 重连后的 transient live 推送（text_delta 不占 seq）——恢复的关键验收点：
    // transient 不入 ring 不可回放，只有订阅重建后才能收到
    const delta = {
      type: 'message.text_delta',
      payload: { sessionId: 's1', delta: 'hi' },
    } as ServerMessage
    pushInbound(delta)

    expect(eventsFake.dispatchSession).toHaveBeenCalledTimes(1)
    expect(eventsFake.dispatchSession).toHaveBeenCalledWith('s1', delta)
  })

  it('TC-R5: 重连恢复后 stream 递进消息正常 dispatch，旧 seq 仍被 drop', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await subscribeSession('s1')

    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await simulateReconnect()
    await flushAsync()
    vi.clearAllMocks()

    // 递进 seq=6 → dispatch + 基线推进
    pushInbound(liveMsg(6))
    expect(eventsFake.dispatchSession).toHaveBeenCalledTimes(1)
    expect(getSubscriptionState('s1')!.lastSeenSeq).toBe(6)

    // 旧 seq=5（重放/乱序）→ drop（gap 检测随订阅恢复而恢复）
    pushInbound(liveMsg(5))
    expect(eventsFake.dispatchSession).toHaveBeenCalledTimes(1)
  })

  it('TC-R6: 断线期间订阅失败的意图条目重连后重发（无 fromSeq）', async () => {
    // 断线期间 subscribeSession 被调（如 useSessionStreamSync 对新增 session）→ RPC 失败
    // → intent 条目留存 subscribed=false（修复前条目不存在，重连恢复遍历不到）
    subscribeFake.mockRejectedValue(new Error('ws closed'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await subscribeSession('s-new')
    expect(getSubscriptionState('s-new')).toEqual({ lastSeenSeq: 0, subscribed: false })
    vi.clearAllMocks()

    // 重连 → 意图重发（fromSeq=undefined 走正常订阅路径；subscribeImpl 显式透传 undefined）
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 0 })
    await simulateReconnect()
    await flushAsync()

    expect(subscribeFake).toHaveBeenCalledWith('s-new', undefined, 'reconnect')
    expect(getSubscriptionState('s-new')).toEqual({ lastSeenSeq: 0, subscribed: true })
  })

  it('TC-R7: runtime 重启（新 bus seqCounter 归零）基线收缩，后续 seq=1 不被 drop', async () => {
    // 断线前基线 500（旧 bus）
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 500 })
    await subscribeSession('s1')
    expect(getSubscriptionState('s1')!.lastSeenSeq).toBe(500)

    // runtime 重启 → 重连后 subscribe 到新 bus：空 ring，lastSeq=0
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 0 })
    await simulateReconnect()
    await flushAsync()

    // 基线收缩到新 seq 空间原点（若保持 500，新消息 seq(1..) 会被 evalSeqGap 永久 drop）
    expect(getSubscriptionState('s1')).toEqual({ lastSeenSeq: 0, subscribed: true })

    // 新 bus 的首条消息 seq=1 → 正常递进 dispatch
    pushInbound(liveMsg(1))
    expect(eventsFake.dispatchSession).toHaveBeenCalledTimes(1)
    expect(eventsFake.dispatchSession).toHaveBeenCalledWith('s1', liveMsg(1))
    expect(getSubscriptionState('s1')!.lastSeenSeq).toBe(1)
  })

  it('TC-R8: 无订阅条目时重连 no-op（首次连接场景）', async () => {
    resetSubscriptionStates()

    await simulateReconnect()
    await flushAsync()

    expect(subscribeFake).not.toHaveBeenCalled()
  })

  it('TC-R9: runtime 重启（restarting→connecting→connected）重订阅带 reason=runtime-restart', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 500 })
    await subscribeSession('s1')
    vi.clearAllMocks()

    // runtime 换代：restarting（主进程拉起新实例）→ connecting → connected
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 0 })
    mockStateRef.value = 'restarting'
    await nextTick()
    mockStateRef.value = 'connecting'
    await nextTick()
    mockStateRef.value = 'connected'
    await nextTick()
    await flushAsync()

    // [chat-log T-c] reason=runtime-restart（区别于同进程 WS 重连的 reconnect）——诊断日志
    // 据此区分「新 epoch 快照整体替换」与「增量回放」两条触发路径
    expect(subscribeFake).toHaveBeenCalledWith('s1', 500, 'runtime-restart')
  })

  it('TC-R10: 重启后首轮重订阅的 reason 由 restarting 迁移记录（非上一次同进程重连的 reconnect）', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 5 })
    await subscribeSession('s1')
    vi.clearAllMocks()

    // 先经历一次同进程重连（reason 会被记成 reconnect）
    mockStateRef.value = 'disconnected'
    await nextTick()
    mockStateRef.value = 'connected'
    await nextTick()
    await flushAsync()
    vi.clearAllMocks()

    // 再经历 runtime 重启：重启迁移覆盖原因记录
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 1 })
    mockStateRef.value = 'restarting'
    await nextTick()
    mockStateRef.value = 'connecting'
    await nextTick()
    mockStateRef.value = 'connected'
    await nextTick()
    await flushAsync()

    expect(subscribeFake).toHaveBeenCalledWith('s1', 5, 'runtime-restart')
  })
})

describe('runtime-failed IPC 的 reason 归因（chat-log T-f F8：手动重试形态 = runtime-restart）', () => {
  it('TC-R11: IPC runtime-failed（ws 未先关闭）→ failed → 手动重试重连后 subscribe 带 reason=runtime-restart', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 500 })
    await subscribeSession('s1')
    vi.clearAllMocks()

    // supervisor 上报 runtime 进程意外退出（ADR-0190 后无自动重启）：IPC 到达即置 failed
    // （handler 内 setFailed 的状态迁移先于 reason 补写，与生产次序一致）。
    runtimeFailedHandler?.()
    await nextTick()
    expect(mockStateRef.value).toBe('failed')
    // 用户点连接屏重试 → supervisor spawn 新 runtime → runtime-port → 重连
    mockStateRef.value = 'connecting'
    await nextTick()
    mockStateRef.value = 'connected'
    await nextTick()
    await flushAsync()

    // runtime 换代形态：诊断 reason=runtime-restart（新 epoch 快照整体替换的触发路径）
    expect(subscribeFake).toHaveBeenCalledWith('s1', 500, 'runtime-restart')
  })

  it('TC-R12: ws onclose 先记 reconnect、IPC runtime-failed 后到 → 权威覆盖仍收敛 runtime-restart', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 500 })
    await subscribeSession('s1')
    vi.clearAllMocks()

    // ws 先关闭（链路断开归因）→ IPC 后到（进程退出的权威归因，覆盖之）
    mockStateRef.value = 'failed'
    await nextTick()
    runtimeFailedHandler?.()
    await nextTick()
    mockStateRef.value = 'connecting'
    await nextTick()
    mockStateRef.value = 'connected'
    await nextTick()
    await flushAsync()

    expect(subscribeFake).toHaveBeenCalledWith('s1', 500, 'runtime-restart')
  })

  it('TC-R13: 同进程链路闪断（无 runtime-failed IPC）→ reason 保持 reconnect（两种形态可区分）', async () => {
    subscribeFake.mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 500 })
    await subscribeSession('s1')
    vi.clearAllMocks()

    await simulateReconnect()
    await flushAsync()

    expect(subscribeFake).toHaveBeenCalledWith('s1', 500, 'reconnect')
  })
})
