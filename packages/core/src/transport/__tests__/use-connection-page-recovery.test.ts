/**
 * use-connection 页面事件恢复入口测试（F 连接失败恢复）。
 *
 * 锁定：bfcache 恢复（pageshow persisted）与网络恢复（online）两个事件驱动重连入口，
 * 与既有 visibilitychange 切前台入口共用同一前台恢复检查链（attemptForegroundReconnect）：
 * visible / 非 connected / 连过 / 非 auth 抑制 / 离线守卫（onLine === false 不发起）。
 *
 * 场景根因（F）：移动壳回前台的那一次 visibility 重连失败（WiFi 未恢复 / 已切蜂窝）
 * → failed 页永久停留。补 pageshow（用户从系统浏览器返回 bfcache 恢复）与 online
 * （网络恢复事件）两个入口后，恢复机会随事件到达，不再依赖单次切前台。
 *
 * mock 形态：ws-client 模块整体替换（connect/disconnect/getState 可控），页面事件入口
 * 经可控 handler 捕获（同步派发，零定时器零真网络）；onLine 走端口注入假值。
 *
 * 运行：cd packages/core && npx vitest run src/transport/__tests__/use-connection-page-recovery.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { ref, type Ref } from 'vue'
import type { ConnectionState } from '../ws-client'
import { useConnection, setConnectionPorts, type ConnectionPorts } from '../use-connection'

// ── ws-client mock：捕获 connect 调用 + 可控 state ref ──
const mockConnect = vi.fn()
const mockDisconnect = vi.fn()
let mockStateRef: Ref<ConnectionState> = ref('disconnected')
/** auth 拒绝抑制位（可控）——三入口检查链第 4 关的输入 */
let mockSuppressed = false

vi.mock('../ws-client', () => ({
  connect: (...args: unknown[]) => mockConnect(...args),
  disconnect: (...args: unknown[]) => mockDisconnect(...args),
  getState: () => mockStateRef,
  setRestarting: vi.fn(),
  setFailed: vi.fn(),
  onMessage: vi.fn(() => () => {}),
  onQueueDrop: vi.fn(() => () => {}),
  onAuthRejected: vi.fn(() => () => {}),
  isAuthRejectedSuppressed: () => mockSuppressed,
  setWaitingRuntime: vi.fn(),
  onAuthAccepted: vi.fn(() => () => {}),
  resetAuthRejectionSuppression: vi.fn(),
}))

// 三件套模块 mock（D3 后 dispatcher 直连 transport/api 真实模块，须拦模块本身）
vi.mock('../api/pending', () => ({
  rejectAll: vi.fn(),
  resolve: vi.fn(),
  reject: vi.fn(),
  has: vi.fn().mockReturnValue(true),
  resolveEnvelope: vi.fn(),
}))
vi.mock('../api/events', () => ({
  dispatchSession: vi.fn(),
  dispatchGlobal: vi.fn(),
  dispatchCrossSession: vi.fn(),
}))
vi.mock('../api/domains/session', () => ({
  subscribe: vi.fn().mockResolvedValue({ snapshot: [], stateSnapshot: [], lastSeq: 0 }),
}))

// ── 页面事件端口可控变量 ─────────────────────────────────────
let pageOnline = true
let pageShowHandler: (() => void) | null = null
let onlineHandler: (() => void) | null = null

function makeRemotePorts(pageEvents: ConnectionPorts['pageEvents']): ConnectionPorts {
  return {
    // 远程形态：无 ipc；connectionProfile 供 init 首连（同时喂 lastConnectedUrl/lastCredentials 簿记）
    connectionProfile: {
      resolve: vi.fn().mockResolvedValue({ url: 'ws://host.example:8787', token: 'tok-1' }),
    },
    visibility: {
      isVisible: () => true,
      onVisibilityChange: vi.fn((h: () => void) => () => {}),
    },
    pageEvents,
    env: { isMock: false, isDev: false },
    effects: {
      onSessionExited: vi.fn(),
      onMessageComplete: vi.fn(),
      onSubagents: vi.fn(),
      onWorkflowNextFrame: vi.fn(),
      onGlobalError: vi.fn(),
    },
    t: (key: string) => `[${key}]`,
    onRuntimeUnavailable: vi.fn(),
  }
}

/** 捕获型页面事件端口（isOnline 可控；pageshow/online handler 捕获后由测试同步派发） */
function capturingPageEvents(): NonNullable<ConnectionPorts['pageEvents']> {
  return {
    isOnline: () => pageOnline,
    onPersistedPageShow: (h: () => void) => {
      pageShowHandler = h
      return () => {
        pageShowHandler = null
      }
    },
    onOnline: (h: () => void) => {
      onlineHandler = h
      return () => {
        onlineHandler = null
      }
    },
  }
}

describe('useConnection 页面事件恢复入口（F：pageshow / online）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStateRef = ref('disconnected')
    mockSuppressed = false
    pageOnline = true
    pageShowHandler = null
    onlineHandler = null
  })

  it('init 安装 pageshow / online 监听；persisted pageshow（未连接）→ 用上次目标重连', async () => {
    setConnectionPorts(makeRemotePorts(capturingPageEvents()))
    const { init, teardown } = useConnection()
    await init()
    // 首连已经发起（remote profile）→ 簿记就位；清场后只观测恢复入口的 connect
    expect(pageShowHandler).not.toBeNull()
    expect(onlineHandler).not.toBeNull()

    mockStateRef.value = 'disconnected'
    mockConnect.mockClear()
    pageShowHandler!()

    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockConnect).toHaveBeenCalledWith('ws://host.example:8787', { auth: 'token', token: 'tok-1' })
    teardown()
  })

  it('online（网络恢复）入口 → 同一检查链发起重连', async () => {
    setConnectionPorts(makeRemotePorts(capturingPageEvents()))
    const { init, teardown } = useConnection()
    await init()

    mockStateRef.value = 'failed'
    mockConnect.mockClear()
    onlineHandler!()

    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockConnect).toHaveBeenCalledWith('ws://host.example:8787', { auth: 'token', token: 'tok-1' })
    teardown()
  })

  it('离线守卫：onLine === false 时三入口（visibility/pageshow/online）均不发起', async () => {
    const visHandler = vi.fn()
    const ports = makeRemotePorts(capturingPageEvents())
    ports.visibility.onVisibilityChange = (h: () => void) => {
      visHandler.mockImplementation(h)
      return () => {}
    }
    setConnectionPorts(ports)
    const { init, teardown } = useConnection()
    await init()

    mockStateRef.value = 'failed'
    pageOnline = false
    mockConnect.mockClear()
    visHandler()
    pageShowHandler!()
    onlineHandler!()

    expect(mockConnect).not.toHaveBeenCalled()
    teardown()
  })

  it('auth 拒绝抑制位仍拦住三入口（D8：重连责任移交凭据处置路径，不入自动重连）', async () => {
    const visHandler = vi.fn()
    const ports = makeRemotePorts(capturingPageEvents())
    ports.visibility.onVisibilityChange = (h: () => void) => {
      visHandler.mockImplementation(h)
      return () => {}
    }
    setConnectionPorts(ports)
    const { init, teardown } = useConnection()
    await init()

    mockStateRef.value = 'failed'
    mockSuppressed = true
    mockConnect.mockClear()
    visHandler()
    pageShowHandler!()
    onlineHandler!()

    expect(mockConnect).not.toHaveBeenCalled()
    teardown()
  })

  it('检查链前置条件不变：已 connected 不重连；后台（非 visible）不重连', async () => {
    const visHandler = vi.fn()
    const ports = makeRemotePorts(capturingPageEvents())
    ports.visibility.onVisibilityChange = (h: () => void) => {
      visHandler.mockImplementation(h)
      return () => {}
    }
    setConnectionPorts(ports)
    const { init, teardown } = useConnection()
    await init()

    mockConnect.mockClear()

    mockStateRef.value = 'connected'
    pageShowHandler!()
    onlineHandler!()
    expect(mockConnect).not.toHaveBeenCalled()

    ports.visibility.isVisible = () => false
    mockStateRef.value = 'disconnected'
    pageShowHandler!()
    expect(mockConnect).not.toHaveBeenCalled()
    teardown()
  })

  it('本地模式不受影响：pageEvents 未注入 → 不装两入口，init 与 visibility 前台链照常（快照目标）', async () => {
    const snapshot = { seq: 1, runtimeId: 'rt-1', port: 4321, token: 'local-tok' }
    const visHandler = vi.fn()
    const ports: ConnectionPorts = {
      ipc: {
        getRuntimeTargetSnapshot: vi.fn().mockResolvedValue(snapshot),
        onRuntimePort: vi.fn().mockReturnValue(() => {}),
        onRuntimeRestarting: vi.fn().mockReturnValue(() => {}),
        onRuntimeFailed: vi.fn().mockReturnValue(() => {}),
        onRuntimeError: vi.fn().mockReturnValue(() => {}),
        getRuntimeStartError: async () => null,
        restartRuntime: vi.fn().mockResolvedValue(undefined),
      },
      visibility: {
        isVisible: () => true,
        onVisibilityChange: (h: () => void) => {
          visHandler.mockImplementation(h)
          return () => {}
        },
      },
      env: { isMock: false, isDev: false },
      effects: {
        onSessionExited: vi.fn(),
        onMessageComplete: vi.fn(),
        onSubagents: vi.fn(),
        onWorkflowNextFrame: vi.fn(),
        onGlobalError: vi.fn(),
      },
      t: (key: string) => `[${key}]`,
      onRuntimeUnavailable: vi.fn(),
    }
    setConnectionPorts(ports)
    const { init, teardown } = useConnection()
    await init()

    // 首连照常：快照拉取 → applyTargetSnapshot → 本地 URL
    expect(mockConnect).toHaveBeenCalledWith('ws://localhost:4321', { auth: 'token', token: 'local-tok' })

    // visibility 前台链照常（期望快照目标）；pageEvents 无端口 = pageshow/online 无从触发
    mockStateRef.value = 'disconnected'
    mockConnect.mockClear()
    visHandler()
    expect(mockConnect).toHaveBeenCalledTimes(1)
    expect(mockConnect).toHaveBeenCalledWith('ws://localhost:4321', { auth: 'token', token: 'local-tok' })
    teardown()
  })
})
