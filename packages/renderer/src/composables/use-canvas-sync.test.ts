/**
 * use-canvas-sync 单元测试（problem-solve-canvas §3.1(3) U5 验收：自动唤起边界 +
 * canvas.updated 分流 + 订阅生命周期；session-store-layout-inversion D4：per-session
 * 分流 + 仅归属会话唤起）。
 *
 * 覆盖：
 * - 首拉：消费面挂载即 canvas.list 一次（本会话清单）。
 * - 唤起正向：CanvasCreated + 归属会话匹配 + 未打标 + 无其他 overlay → 桥 openCanvas 被调
 *   （载荷带归属 sessionId）+ 数据/清单照常拉取（refreshFor 写「消息所属会话」分区）。
 * - 会话判定：非归属会话的 CanvasCreated 不唤起本实例（A 建画布不抢 B 的前台）。
 * - 边界①（仅创建触发）：其余 evType 只失效重拉画布与清单，不唤起。
 * - 边界②：关闭标记在案的画布 CanvasCreated 不唤起（数据/清单照常刷新）。
 * - 边界③：其他 overlay（workflow）打开时不唤起（托盘徽标提示 = 清单刷新承载）；
 *   canvas kind 打开时换内容唤起。
 * - 关闭打标 watch：canvas 内容浮层被关闭 → 打标记（落 overlay 归属会话分区）→ 该画布
 *   不再自动唤起。
 * - refCount：多消费者共享单条物理订阅（一次广播只触发一轮拉取）；全部卸载后退订。
 *
 * 驱动方式：dispatchCrossSession（core events 层真实现）喂广播帧（canvas.updated 走
 * crossSession 通道——ROUTE_TABLE 声明条目，生产链路同通道）；command 以 vi.mock 注入
 * 替身；桥注册 mock（openCanvas vi.fn + snapshot 读真 ref，供打标 watch 建立响应依赖）。
 * 运行：cd packages/renderer && npx vitest run src/composables/use-canvas-sync.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nextTick, ref } from 'vue'
import { effectScope } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { dispatchCrossSession } from '@taiji/core/transport/api'
import type { CanvasState, CanvasEventType, ServerMessage } from '@taiji/shared'
import {
  registerCanvasOverlayBridge,
  useCanvasSync,
  closeCanvasTab,
  deriveCanvasOverlaySnapshot,
  _resetCanvasSyncForTest,
} from './use-canvas-sync'
import { _resetCanvasStoreForTest, isCanvasClosedByUser, isCanvasLayerClosedByUser, type CanvasOverlaySnapshot } from '@/stores/canvas'
import {
  _resetOverlayForTest,
  closeOverlay,
  getOverlayControlState,
  getWorkspaceState,
  openBrowser,
  openCanvasTab as openWorkspaceCanvasTab,
  openOverlayWorkspace,
  resetWorkspace,
  switchL2,
  CANVAS_LIST_TAB_KEY,
  canvasTabKey,
  isCanvasDetailTab,
} from '@taiji/core/domain/overlay'
import { openCanvasTab as openRendererCanvasTab } from '@/components/panel/workflow-viz/overlay/workflow-viz-overlay'

vi.mock('@taiji/core/transport/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api')>()
  return { ...actual, command: vi.fn() }
})

// renderer openCanvasTab（补名用例的入口真实源）依赖 session 域 RPC——mock 替身
// （bundle 同款两段 mock：域模块替身 + '@/api' 透传替换 session 键）。
vi.mock('@taiji/core/transport/api/domains/session', () => ({
  getWorkflows: vi.fn(),
  getWorkflowRunEvents: vi.fn(),
  getWorkflowDag: vi.fn(),
}))
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  const session = await import('@taiji/core/transport/api/domains/session')
  return { ...actual, session }
})

const commandMock = vi.mocked(await import('@taiji/core/transport/api').then((m) => m.command))

const SID = 'sid-a'
const SID_B = 'sid-b'

/** 最小合法 CanvasState fixture。 */
function canvasState(id: string, name = `画布 ${id}`, ownerSessionId = SID): CanvasState {
  return {
    canvasId: id,
    ownerSessionId,
    name,
    root: { nodeId: 'n-root', statement: `${name} 根问题`, criterias: ['判据一'], scopeExclusions: [] },
    direction: null,
    nodes: [],
    edges: [],
    comments: [],
    dirtyPaths: [],
    review: null,
    converged: false,
    createdAt: '2026-10-14T00:00:00.000Z',
    updatedAt: '2026-10-14T00:00:00.000Z',
  }
}

const listReply = (ids: string[]) => ({
  canvases: ids.map((canvasId) => ({ canvasId, ownerSessionId: SID, name: canvasId, statement: 's', converged: false, openMustFix: 0, reviewStatus: null })),
})

/** 桥替身：snapshot 读真 ref（打标 watch 的响应依赖源），openCanvas 记录调用。 */
const overlaySnap = ref<CanvasOverlaySnapshot>({ isOpen: false, kind: null, canvasId: null, sessionId: null })
const openCanvasMock = vi.fn()

function setupBridge(): void {
  registerCanvasOverlayBridge({
    openCanvas: openCanvasMock,
    snapshot: () => overlaySnap.value,
  })
}

/** 构造 canvas.updated 全局广播帧并分发（payload 带归属 sessionId）。 */
function broadcast(canvasId: string, evType: CanvasEventType, sessionId = SID): void {
  dispatchCrossSession({
    type: 'canvas.updated',
    payload: { canvasId, sessionId, evType, eventId: 'ev-1', summary: '' },
  } as ServerMessage<'canvas.updated'>)
}

describe('useCanvasSync（自动唤起边界 + per-session 分流）', () => {
  beforeEach(() => {
    _resetCanvasSyncForTest()
    _resetCanvasStoreForTest()
    commandMock.mockReset()
    openCanvasMock.mockReset()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    setupBridge()
    commandMock.mockImplementation(async (_type, payload) => {
      const p = payload as { canvasId?: string }
      return p?.canvasId ? canvasState(p.canvasId) : listReply(['cvs-1'])
    })
  })

  it('首拉：消费面挂载即 canvas.list 一次（本会话清单，payload 带归属 sessionId）', async () => {
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    expect(commandMock).toHaveBeenCalledTimes(1)
    expect(commandMock).toHaveBeenCalledWith('canvas.list', { sessionId: SID })
    scope.stop()
  })

  it('切换会话重拉：sidRef 变化 → 新会话清单 canvas.list（托盘长活外壳不重挂的切换腿）', async () => {
    const scope = effectScope()
    const sidRef = ref<string | null | undefined>(SID)
    scope.run(() => useCanvasSync(sidRef))
    await flushPromises()
    commandMock.mockClear()
    sidRef.value = SID_B
    await flushPromises()
    expect(commandMock).toHaveBeenCalledWith('canvas.list', { sessionId: SID_B })
    scope.stop()
  })

  it('切换到 null：不发起 canvas.list（无活跃会话跳过）', async () => {
    const scope = effectScope()
    const sidRef = ref<string | null | undefined>(SID)
    scope.run(() => useCanvasSync(sidRef))
    await flushPromises()
    commandMock.mockClear()
    sidRef.value = null
    await flushPromises()
    expect(commandMock).not.toHaveBeenCalled()
    scope.stop()
  })

  it('唤起正向：归属会话 CanvasCreated + 未打标 + overlay 关 → openCanvas 调用（载荷带 sid）+ 画布与清单照常拉取', async () => {
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    commandMock.mockClear()
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).toHaveBeenCalledTimes(1)
    expect(openCanvasMock).toHaveBeenCalledWith('cvs-1', SID)
    expect(commandMock).toHaveBeenCalledWith('canvas.get', { canvasId: 'cvs-1', sessionId: SID })
    expect(commandMock).toHaveBeenCalledWith('canvas.list', { sessionId: SID })
    scope.stop()
  })

  it('会话判定：非归属会话的 CanvasCreated 不唤起本实例（A 建画布不抢 B 前台），数据仍按归属分区拉取', async () => {
    const scopeB = effectScope()
    scopeB.run(() => useCanvasSync(ref(SID_B)))
    await flushPromises()
    commandMock.mockClear()
    broadcast('cvs-1', 'CanvasCreated', SID) // A 会话建画布
    await flushPromises()
    expect(openCanvasMock).not.toHaveBeenCalled()
    // 失效重拉写「消息所属会话」（A）分区——B 实例不发 canvas.get
    expect(commandMock).toHaveBeenCalledWith('canvas.get', { canvasId: 'cvs-1', sessionId: SID })
    expect(commandMock).not.toHaveBeenCalledWith('canvas.get', { canvasId: 'cvs-1', sessionId: SID_B })
    scopeB.stop()
  })

  it('边界①（仅创建触发）：其余 evType 只失效重拉画布与清单，不唤起', async () => {
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    commandMock.mockClear()
    broadcast('cvs-1', 'NodeModified')
    await flushPromises()
    expect(openCanvasMock).not.toHaveBeenCalled()
    expect(commandMock).toHaveBeenCalledWith('canvas.get', { canvasId: 'cvs-1', sessionId: SID })
    expect(commandMock).toHaveBeenCalledWith('canvas.list', { sessionId: SID })
    scope.stop()
  })

  it('边界②：用户关闭标记在案的画布 CanvasCreated 不唤起，数据与清单照常刷新', async () => {
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    // 经桥模拟：canvas overlay 开着（归属 SID 的 cvs-1）→ 关闭 → 打标
    overlaySnap.value = { isOpen: true, kind: 'canvas', canvasId: 'cvs-1', sessionId: SID }
    await nextTick()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    await nextTick()
    commandMock.mockClear()
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).not.toHaveBeenCalled()
    expect(commandMock).toHaveBeenCalledWith('canvas.get', { canvasId: 'cvs-1', sessionId: SID })
    scope.stop()
  })

  it('边界③：其他 overlay（workflow）打开时不唤起，清单仍刷新（托盘徽标提示的数据源）', async () => {
    overlaySnap.value = { isOpen: true, kind: 'workflow', canvasId: null, sessionId: null }
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    commandMock.mockClear()
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).not.toHaveBeenCalled()
    expect(commandMock).toHaveBeenCalledWith('canvas.get', { canvasId: 'cvs-1', sessionId: SID })
    scope.stop()
  })

  it('边界③补：当前 overlay 即 canvas tab（另一画布）→ 换内容唤起', async () => {
    overlaySnap.value = { isOpen: true, kind: 'canvas', canvasId: 'cvs-0', sessionId: SID }
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    commandMock.mockClear()
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).toHaveBeenCalledWith('cvs-1', SID)
    scope.stop()
  })

  it('桥未装配（未注册）→ 唤起通道缺失不抢屏，数据链路不受影响', async () => {
    registerCanvasOverlayBridge(null)
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    commandMock.mockClear()
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).not.toHaveBeenCalled()
    expect(commandMock).toHaveBeenCalledWith('canvas.get', { canvasId: 'cvs-1', sessionId: SID })
    scope.stop()
  })
})

describe('useCanvasSync（关闭打标 watch：落 overlay 归属会话分区）', () => {
  beforeEach(() => {
    _resetCanvasSyncForTest()
    _resetCanvasStoreForTest()
    commandMock.mockReset()
    openCanvasMock.mockReset()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    setupBridge()
    commandMock.mockResolvedValue(listReply([]))
  })

  it('canvas 内容浮层被关闭 → 打标记（归属会话分区）；该画布此后 CanvasCreated 不再唤起', async () => {
    overlaySnap.value = { isOpen: true, kind: 'canvas', canvasId: 'cvs-1', sessionId: SID }
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await nextTick()
    // 关闭 overlay（isOpen false 且内容复位——core closeOverlay 复位不变量）
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    await nextTick()
    // 打标后创建广播不再唤起
    commandMock.mockImplementation(async (_type, payload) => {
      const p = payload as { canvasId?: string }
      return p?.canvasId ? canvasState(p.canvasId) : listReply(['cvs-1'])
    })
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).not.toHaveBeenCalled()
    scope.stop()
  })

  it('换内容（canvas → workflow 打开）不打标——设计只认「主动关闭」', async () => {
    overlaySnap.value = { isOpen: true, kind: 'canvas', canvasId: 'cvs-1', sessionId: SID }
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await nextTick()
    overlaySnap.value = { isOpen: true, kind: 'workflow', canvasId: null, sessionId: null }
    await nextTick()
    // 换内容不触发关闭打标（isCanvasClosedByUser 查归属分区——与唤起判定②同源）
    expect(isCanvasClosedByUser(SID, 'cvs-1')).toBe(false)
    scope.stop()
  })

  it('非 canvas 内容的浮层关闭不打标（prev 非 canvas 段）', async () => {
    overlaySnap.value = { isOpen: true, kind: 'workflow', canvasId: null, sessionId: null }
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await nextTick()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    await nextTick()
    commandMock.mockImplementation(async (_type, payload) => {
      const p = payload as { canvasId?: string }
      return p?.canvasId ? canvasState(p.canvasId) : listReply(['cvs-1'])
    })
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).toHaveBeenCalledWith('cvs-1', SID)
    scope.stop()
  })

  it('canvas L1 关整层（激活固定列表 tab，无 canvas 锚）→ 打整层标记；后续新建画布不再唤起', async () => {
    // 激活固定列表 tab：canvasId 为空——per-canvas 标记无锚，靠整层标记承接「关整层后
    // 不再自动唤起」（B15 closedByUser 边界）
    overlaySnap.value = { isOpen: true, kind: 'canvas', canvasId: null, sessionId: SID }
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await nextTick()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    await nextTick()
    expect(isCanvasLayerClosedByUser(SID)).toBe(true)
    commandMock.mockImplementation(async (_type, payload) => {
      const p = payload as { canvasId?: string }
      return p?.canvasId ? canvasState(p.canvasId) : listReply(['cvs-1'])
    })
    broadcast('cvs-new', 'CanvasCreated')
    await flushPromises()
    expect(openCanvasMock).not.toHaveBeenCalled()
    scope.stop()
  })

  it('整层标记跨分区隔离：B 会话画布创建照常唤起（切会话不打标）', async () => {
    overlaySnap.value = { isOpen: true, kind: 'canvas', canvasId: null, sessionId: SID }
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    const scopeB = effectScope()
    scopeB.run(() => useCanvasSync(ref(SID_B)))
    await nextTick()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    await nextTick()
    expect(isCanvasLayerClosedByUser(SID)).toBe(true)
    expect(isCanvasLayerClosedByUser(SID_B)).toBe(false)
    openCanvasMock.mockClear()
    commandMock.mockImplementation(async (_type, payload) => {
      const p = payload as { canvasId?: string }
      return p?.canvasId ? canvasState(p.canvasId) : listReply(['cvs-1'])
    })
    broadcast('cvs-b', 'CanvasCreated', SID_B)
    await flushPromises()
    expect(openCanvasMock).toHaveBeenCalledWith('cvs-b', SID_B)
    scope.stop()
    scopeB.stop()
  })

  it('closeOverlay 后同 tick 同步读标记已置位（P-A3 flush sync：状态变化即打标，同 tick 派发的 CanvasCreated 不再唤起）', async () => {
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    overlaySnap.value = { isOpen: true, kind: 'canvas', canvasId: 'cvs-1', sessionId: SID }
    // 开→关同 tick 同步完成（不经 nextTick/flushPromises——flush sync 契约的锚点：
    // 默认 pre flush 下本断言失败，同 tick 的 CanvasCreated 会被放行误唤起）
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    expect(isCanvasClosedByUser(SID, 'cvs-1')).toBe(true)
    expect(isCanvasLayerClosedByUser(SID)).toBe(true)
    scope.stop()
  })
})

describe('useCanvasSync（订阅生命周期 refCount）', () => {
  beforeEach(() => {
    _resetCanvasSyncForTest()
    _resetCanvasStoreForTest()
    commandMock.mockReset()
    openCanvasMock.mockReset()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    setupBridge()
    commandMock.mockResolvedValue(listReply([]))
  })

  it('多消费者共享单条物理订阅：一次广播只触发一轮拉取与一次唤起判定', async () => {
    const scope1 = effectScope()
    scope1.run(() => useCanvasSync(ref(SID)))
    const scope2 = effectScope()
    scope2.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    commandMock.mockClear()
    broadcast('cvs-1', 'CanvasCreated')
    await flushPromises()
    const getCalls = commandMock.mock.calls.filter((c) => c[0] === 'canvas.get')
    expect(getCalls).toHaveLength(1)
    // 两实例都注册唤起判定，但 openCanvas 动作幂等（同画布同会话换内容单例语义）——
    // 广播处理对每实例各判一次，桥被调两次是 listener 分发的预期形态；此处锁定「拉取一轮」。
    expect(openCanvasMock).toHaveBeenCalledWith('cvs-1', SID)
    scope1.stop()
    scope2.stop()
  })

  it('全部消费者卸载后退订：后续广播不再触发拉取', async () => {
    const scope = effectScope()
    scope.run(() => useCanvasSync(ref(SID)))
    await flushPromises()
    scope.stop()
    commandMock.mockClear()
    broadcast('cvs-1', 'NodeModified')
    await flushPromises()
    expect(commandMock).not.toHaveBeenCalled()
  })
})

describe('deriveCanvasOverlaySnapshot（main 桥快照映射：workspace 口径）', () => {
  beforeEach(() => {
    _resetOverlayForTest()
  })

  it('workspace + L1=canvas 激活画布 tab → isOpen=true / kind=canvas / canvasId=激活 tab / sessionId=workspace 归属', () => {
    openOverlayWorkspace(SID, { kind: 'canvas', canvasId: 'cvs-1' })
    expect(deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState())).toEqual({
      isOpen: true,
      kind: 'canvas',
      canvasId: 'cvs-1',
      sessionId: SID,
    })
  })

  it('workspace L1=workflow → kind=workflow、canvasId=null（不误报画布在场——边界③其它 L1 不抢焦点的数据）', () => {
    openOverlayWorkspace(SID, { kind: 'workflow', runId: 'run-1' })
    expect(deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState())).toEqual({
      isOpen: true,
      kind: 'workflow',
      canvasId: null,
      sessionId: SID,
    })
  })

  it('workspace L1=canvas 激活固定列表 tab → canvasId=null（关层打标 watch 据此跳过——无激活画布不打标）', () => {
    openOverlayWorkspace(SID, { kind: 'canvas', canvasId: 'cvs-1' })
    switchL2(CANVAS_LIST_TAB_KEY)
    expect(deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState())).toEqual({
      isOpen: true,
      kind: 'canvas',
      canvasId: null,
      sessionId: SID,
    })
  })

  it('browser 内容打开 → isOpen=true / kind=browser / sessionId=null（非 workspace 保持 current.kind；边界③不抢焦点）', () => {
    openBrowser('http://localhost:9', SID)
    expect(deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState())).toEqual({
      isOpen: true,
      kind: 'browser',
      canvasId: null,
      sessionId: null,
    })
  })

  it('关闭态 → isOpen=false + 全 null（closeOverlay 复位不变量；打标 watch 的 closed 转移判据）', () => {
    openOverlayWorkspace(SID, { kind: 'canvas', canvasId: 'cvs-1' })
    closeOverlay()
    expect(deriveCanvasOverlaySnapshot(getOverlayControlState(), getWorkspaceState())).toEqual({
      isOpen: false,
      kind: null,
      canvasId: null,
      sessionId: null,
    })
  })
})

describe('closeCanvasTab（关单画布 tab 的 renderer 包装：core 转移 + 用户关闭打标）', () => {
  beforeEach(() => {
    _resetCanvasStoreForTest()
    _resetOverlayForTest()
  })

  it('tab 真实存在 → workspace canvas tab 关闭 + 落 workspace 归属会话分区的关闭标记', () => {
    resetWorkspace(SID)
    openWorkspaceCanvasTab('cvs-1', '画布一')
    closeCanvasTab('cvs-1')
    // tab 关闭：段内只剩固定列表 tab（关闭回退规则归 core 转移）
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(1)
    expect(getWorkspaceState().l2.canvas.tabs[0]?.key).toBe(CANVAS_LIST_TAB_KEY)
    // 用户关闭打标：落 workspace 归属会话分区（唤起边界②同分区）
    expect(isCanvasClosedByUser(SID, 'cvs-1')).toBe(true)
  })

  it('tab 不存在（幂等 no-op 路径）→ 不误打标', () => {
    resetWorkspace(SID)
    openWorkspaceCanvasTab('cvs-1')
    closeCanvasTab('cvs-9')
    expect(isCanvasClosedByUser(SID, 'cvs-9')).toBe(false)
    expect(isCanvasClosedByUser(SID, 'cvs-1')).toBe(false)
  })

  it('workspace 清空态（sessionId 为空）→ 不落标（打标目标分区无从谈起）', () => {
    resetWorkspace('')
    closeCanvasTab('cvs-1')
    expect(isCanvasClosedByUser(SID, 'cvs-1')).toBe(false)
  })
})

describe('画布 tab 补名通道（P-04-1：清单到达 → core syncCanvasTabTitles）', () => {
  beforeEach(() => {
    _resetCanvasSyncForTest()
    _resetCanvasStoreForTest()
    _resetOverlayForTest()
    commandMock.mockReset()
    openCanvasMock.mockReset()
    overlaySnap.value = { isOpen: false, kind: null, canvasId: null, sessionId: null }
    setupBridge()
    commandMock.mockResolvedValue(listReply([]))
  })

  it('renderer openCanvasTab 三参透传：打开带 title 落实名 tab（列表行点击路径）', () => {
    openRendererCanvasTab('cvs-1', SID, '画布甲')
    const tab = getWorkspaceState().l2.canvas.tabs[1]
    expect(tab && isCanvasDetailTab(tab) ? tab.title : '').toBe('画布甲')
  })

  it('列表到达补名：自动唤起占位 tab（两参无 name → 短 id 占位）由清单回补实名，L1/activeKey 不动', async () => {
    const scope = effectScope()
    let store!: Awaited<ReturnType<typeof useCanvasSync>>
    scope.run(() => {
      store = useCanvasSync(ref(SID))
    })
    await flushPromises()
    openRendererCanvasTab('cvs-abcdef-xyz', SID) // 自动唤起路径：桥 openCanvas 两参（无 name）
    const detailTabs = () => getWorkspaceState().l2.canvas.tabs.filter((t) => isCanvasDetailTab(t))
    expect(detailTabs()[0]?.title).toBe('cvs-abcd')
    // 清单到达（实名）→ 占位 tab 补名；激活与 tab 集不变（补名不抢焦点）
    commandMock.mockResolvedValue({
      canvases: [
        { canvasId: 'cvs-abcdef-xyz', ownerSessionId: SID, name: '需求论证画布', statement: 's', converged: false, openMustFix: 0, reviewStatus: null },
      ],
    })
    await store.listCanvases()
    await flushPromises()
    expect(detailTabs()[0]?.title).toBe('需求论证画布')
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(2)
    expect(getWorkspaceState().l2.canvas.activeKey).toBe(canvasTabKey('cvs-abcdef-xyz'))
    scope.stop()
  })

  it('空清单 / 别会话清单：占位 tab 不被误改（syncCanvasTabTitles 只命中已存在 tab）', async () => {
    const scope = effectScope()
    let store!: Awaited<ReturnType<typeof useCanvasSync>>
    scope.run(() => {
      store = useCanvasSync(ref(SID))
    })
    await flushPromises()
    openRendererCanvasTab('cvs-1', SID)
    // 空清单到达 → 占位保留
    await store.listCanvases()
    await flushPromises()
    const detailTabs = () => getWorkspaceState().l2.canvas.tabs.filter((t) => isCanvasDetailTab(t))
    expect(detailTabs()[0]?.title).toBe('cvs-1')
    // 别会话清单到达（canvasId 不重叠）→ 不新建不误改
    commandMock.mockResolvedValue({
      canvases: [
        { canvasId: 'cvs-other', ownerSessionId: SID_B, name: '别会话画布', statement: 's', converged: false, openMustFix: 0, reviewStatus: null },
      ],
    })
    await store.listCanvases()
    await flushPromises()
    expect(getWorkspaceState().l2.canvas.tabs).toHaveLength(2)
    expect(detailTabs()[0]?.title).toBe('cvs-1')
    scope.stop()
  })
})
