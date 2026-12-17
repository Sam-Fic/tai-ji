/**
 * CW wave `session-active-ssot` T5：runtime 重连清理 ask-user pending
 * （自 renderer __tests__/useConnection-clear-pending.test.ts 迁入 core）。
 *
 * 锁定改动：onRuntimeRestarting / onRuntimeFailed 分支除原有 pending.rejectAll 外，
 * 额外经 onRuntimeUnavailable 端口触发对话流清理（renderer 实现：
 * chatStore.finalizeAllStreaming + extensionUIStore.clearAllPending）。原因：pi 进程死了
 * 之后 ask-user 的 extension.ui_request Promise 永远不会被 resolve（runtime 重启是全新
 * 实例），必须清空 pending，否则 UI 卡 waiting 态 + Promise 永挂。
 *
 * 注意：幂等快照重播（§6.3 裁决表第一行，seq 相同不动作）不清 pending、不触发清理。
 *
 * 迁移改造（§10.2 D-1）：store 调用已迁 renderer useMessageEffects（该层由
 * useMessageEffects.test.ts 覆盖），本测试断言 core 侧端口行为：
 * onRuntimeUnavailable(reason) 调用 + pending.rejectAll。
 *
 * 构造方式（D9 测试 seam 复位）：ws-client 1 处 vi.mock（use-connection 顶层依赖，
 * 不可消）+ dispatcher 1 处注入（no-op，本测试不处理入站消息）；pending 走真实模块
 * + spyOn 观察 rejectAll 调用（不再 vi.mock 模块内部），断言语义与改写前一致。
 *
 * 运行：cd packages/core && npx vitest run src/transport/__tests__/use-connection-clear-pending.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick, ref, type Ref } from 'vue'
import type { ConnectionState } from '../ws-client'
import { useConnection, setConnectionPorts, ensureDispatcher, type ConnectionPorts } from '../use-connection'
import * as pendingApi from '../api/pending'

// ── ws-client mock：最小占位（init 需要）──────────────────────────────
const mockConnect = vi.fn()
const mockDisconnect = vi.fn()
let mockStateRef: Ref<ConnectionState> = ref('disconnected')
vi.mock('../ws-client', () => ({
  connect: (...args: unknown[]) => mockConnect(...args),
  disconnect: (...args: unknown[]) => mockDisconnect(...args),
  getState: () => mockStateRef,
  // [汇合点改造] setRestarting/setFailed 置态（与真实实现对齐）——IPC 崩溃监听器只置态，
  // pending 清理 + onRuntimeUnavailable 经 stateWatch 的 state 迁移汇合触发。
  setRestarting: () => {
    mockStateRef.value = 'restarting'
  },
  setFailed: () => {
    mockStateRef.value = 'failed'
  },
  onMessage: vi.fn(() => () => {}),
  onQueueDrop: vi.fn(() => () => {}),
  setWaitingRuntime: vi.fn(),
  onAuthAccepted: vi.fn(() => () => {}),
  onAuthRejected: vi.fn(() => () => {}),
  resetAuthRejectionSuppression: vi.fn(),
  isAuthRejectedSuppressed: vi.fn(() => false),
}))

// ── pending 真实模块 + spyOn（D9 消 vi.mock 模块内部）─────────────────
// use-connection 的 rejectAll 直连 transport/api/pending（D3），与 dispatcher 构造无关
// ——用 spyOn 真实模块观察调用（透传原实现，空 pendingMap 时 no-op），断言语义不变；
// route-inbound defaultPorts 不参与（dispatcher 经下方 ensureDispatcher 注入 no-op，
// 本测试不处理入站消息）。
const rejectAllSpy = vi.spyOn(pendingApi, 'rejectAll')

// ── 端口 mock：捕获 onRuntimeRestarting/onRuntimeFailed/onRuntimePort 注册的回调 ──
// 每个 onRuntime* 返回一个 unregister，同时把传入的 cb 暴露给测试触发。
let restartingCb: (() => void) | null = null
let failedCb: (() => void) | null = null
let portCb: ((snapshot: import('@taiji/shared').RuntimeTargetSnapshot) => void) | null = null
let errorCb: ((error: { message: string }) => void) | null = null
const mockRuntimeCleanup = vi.fn()
const mockT = vi.fn((key: string) => `[${key}]`)

function makePorts(): ConnectionPorts {
  return {
    ipc: {
      getRuntimeTargetSnapshot: vi.fn().mockResolvedValue(null),
      onRuntimePort: (cb: (snapshot: import('@taiji/shared').RuntimeTargetSnapshot) => void) => {
        portCb = cb
        return () => {
          portCb = null
        }
      },
      onRuntimeRestarting: (cb: () => void) => {
        restartingCb = cb
        return () => {
          restartingCb = null
        }
      },
      onRuntimeFailed: (cb: () => void) => {
        failedCb = cb
        return () => {
          failedCb = null
        }
      },
      // RD-3#2：启动失败真因消费端口（推送置 failed 短路徒劳重连 + init 拉取兜底）
      onRuntimeError: (cb: (error: { message: string }) => void) => {
        errorCb = cb
        return () => {
          errorCb = null
        }
      },
      getRuntimeStartError: async () => null,
      restartRuntime: vi.fn().mockResolvedValue(undefined),
    },
    visibility: {
      isVisible: () => true,
      onVisibilityChange: () => () => {},
    },
    // 非 mock 路径：init 才注册 onRuntimePort/onRuntimeRestarting/onRuntimeFailed 监听
    env: { isMock: false, isDev: false },
    effects: {},
    t: mockT,
    onRuntimeUnavailable: mockRuntimeCleanup,
  }
}

describe('T5: runtime 重连清理 ask-user pending（clearAllPending）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStateRef = ref('disconnected')
    restartingCb = null
    failedCb = null
    portCb = null
    errorCb = null
    const ports = makePorts()
    setConnectionPorts(ports)
    // D9：注入 no-op dispatcher——init() 内 ensureDispatcher(ports) 幂等跳过，
    // route-inbound defaultPorts 不参与（本测试只观察 pending 清理端口行为）
    ensureDispatcher(ports, () => {})
  })

  it('onRuntimeRestarting → onRuntimeUnavailable("restart") + rejectAll（pi 死了 ask-user Promise 永挂，必须清）', async () => {
    const { init, teardown } = useConnection()
    await init()
    expect(restartingCb).not.toBeNull()

    // 先连上（汇合点按 connected→restarting 迁移触发清理；未连上场景由 restarting 分支无条件覆盖）
    mockStateRef.value = 'connected'
    await nextTick()
    restartingCb!()
    // setRestarting 置态 → stateWatch flush（微任务）触发汇合清理
    await nextTick()
    expect(mockRuntimeCleanup).toHaveBeenCalledTimes(1)
    expect(mockRuntimeCleanup).toHaveBeenCalledWith('restart')
    expect(rejectAllSpy).toHaveBeenCalledTimes(1)
    teardown()
  })

  it('onRuntimeFailed → onRuntimeUnavailable("disconnect") + rejectAll（runtime 重启用尽，pending 同样永挂）', async () => {
    const { init, teardown } = useConnection()
    await init()
    expect(failedCb).not.toBeNull()

    mockStateRef.value = 'connected'
    await nextTick()
    failedCb!()
    await nextTick()
    expect(mockRuntimeCleanup).toHaveBeenCalledTimes(1)
    expect(mockRuntimeCleanup).toHaveBeenCalledWith('disconnect')
    expect(rejectAllSpy).toHaveBeenCalledTimes(1)
    teardown()
  })

  it('未连上时 runtime 崩溃（disconnected → restarting）→ 仍触发清理（对齐原 IPC 监听器无条件语义）', async () => {
    const { init, teardown } = useConnection()
    await init()
    expect(restartingCb).not.toBeNull()

    // 从未进入 connected，IPC 崩溃仍收尾（restarting 分支不要求 oldState=connected）
    restartingCb!()
    await nextTick()
    expect(mockRuntimeCleanup).toHaveBeenCalledTimes(1)
    expect(mockRuntimeCleanup).toHaveBeenCalledWith('restart')
    teardown()
  })

  it('幂等快照重播（seq 相同）→ 不动作：不断连、不清 pending（§6.3 裁决表第一行）', async () => {
    const { init, teardown } = useConnection()
    await init()
    expect(portCb).not.toBeNull()

    // 先推一个快照建立期望（seq 1），再模拟幂等重播（同 seq 1——4 广播点重复发送形态）
    mockStateRef.value = 'connected'
    await nextTick()
    portCb!({ seq: 1, runtimeId: 'rt-a', port: 4000, token: 'tok-a' })
    mockDisconnect.mockClear()
    portCb!({ seq: 1, runtimeId: 'rt-a', port: 4000, token: 'tok-a' })
    // 关键断言：重复快照不拆连（不 disconnect）→ 不触发任何清理路径
    expect(mockDisconnect).not.toHaveBeenCalled()
    expect(mockRuntimeCleanup).not.toHaveBeenCalled()
    expect(rejectAllSpy).not.toHaveBeenCalled()
    teardown()
  })
})

// ======== 来源：use-connection-runtime-start-error.test.ts（RD-3#2 runtime 启动失败真因消费） ========
// 并入理由：同 mock 面（../ws-client 单处 vi.mock，构造方式同款）+ 同 no-op dispatcher 注入；
// 真因 message 的显示与落登记在壳层 App.vue（renderer 测试承载），本段只锁 core 状态转移。
// it 层名与断言语义零改动。
describe('RD-3#2：runtime 启动失败真因消费（状态转移）', () => {
  let pullResult: string | null = null
  /** 快照桩返回值（null = runtime 未启动 → 等待态；有值 → 连接） */
  let snapshotResult: import('@taiji/shared').RuntimeTargetSnapshot | null = null

  function makeRuntimeStartPorts(): ConnectionPorts {
    return {
      ipc: {
        getRuntimeTargetSnapshot: vi.fn(async () => snapshotResult),
        onRuntimePort: vi.fn(() => () => {}),
        onRuntimeRestarting: vi.fn(() => () => {}),
        onRuntimeFailed: vi.fn(() => () => {}),
        onRuntimeError: (cb: (error: { message: string }) => void) => {
          errorCb = cb
          return () => {
            errorCb = null
          }
        },
        getRuntimeStartError: async () => pullResult,
        restartRuntime: vi.fn().mockResolvedValue(undefined),
      },
      visibility: {
        isVisible: () => true,
        onVisibilityChange: () => () => {},
      },
      env: { isMock: false, isDev: false },
      effects: {},
      t: (key: string) => `[${key}]`,
      onRuntimeUnavailable: vi.fn(),
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockStateRef = ref('disconnected')
    errorCb = null
    pullResult = null
    snapshotResult = null
    const ports = makeRuntimeStartPorts()
    setConnectionPorts(ports)
    // dispatcher 预装 no-op（对齐 clear-pending：route-inbound defaultPorts 不参与）
    ensureDispatcher(ports, () => {})
  })

  it('推送到达（disconnected）→ setFailed 短路徒劳自动重连', async () => {
    const { init, teardown } = useConnection()
    await init()
    expect(errorCb).not.toBeNull()

    errorCb!({ message: 'Runtime binary not found' })
    expect(mockStateRef.value).toBe('failed')
    teardown()
  })

  it('推送到达但已 connected → 不置态（waitForHealth 超时但 runtime 存活的误伤防护）', async () => {
    const { init, teardown } = useConnection()
    await init()
    expect(errorCb).not.toBeNull()

    mockStateRef.value = 'connected'
    errorCb!({ message: 'waitForHealth timeout' })
    expect(mockStateRef.value).toBe('connected')
    teardown()
  })

  it('init 拉取有失败记录（boot 竞态丢推送）→ setFailed 短路且不发起连接', async () => {
    pullResult = 'EADDRINUSE: port 3310 already occupied'
    const { init, teardown } = useConnection()
    await init()

    expect(mockStateRef.value).toBe('failed')
    // 短路 = 不再对 fallback 端口发起徒劳 WS 连接（main 不会自动重试，重连必不可能成功）
    expect(mockConnect).not.toHaveBeenCalled()
    teardown()
  })

  it('init 拉取无记录 → 正常快照拉取 + 连接（不短路）', async () => {
    snapshotResult = { seq: 1, runtimeId: 'rt-1', port: 4000, token: 'tok-1' }
    const { init, teardown } = useConnection()
    await init()

    expect(mockStateRef.value).not.toBe('failed')
    expect(mockConnect).toHaveBeenCalledWith('ws://localhost:4000', { auth: 'token', token: 'tok-1' })
    teardown()
  })

  it('teardown 卸载 onRuntimeError 监听（与安装配对，重挂可再次安装）', async () => {
    const { init, teardown } = useConnection()
    await init()
    expect(errorCb).not.toBeNull()

    teardown()
    expect(errorCb).toBeNull()
  })
});
