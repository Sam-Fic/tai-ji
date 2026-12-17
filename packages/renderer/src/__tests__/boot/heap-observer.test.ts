/**
 * boot/heap-observer 单测（fix-renderer-crash-recovery F5：事件边界堆可观测）。
 *
 * 覆盖（三视角，非挂载型组件、无 DOM 断言面——观测器不渲染，断言面 = 上报 payload
 * 与触发边界）：
 * - 使用者黑盒：window focus 事件 → reportHeapSample 收到 trigger='window-focus' 的一拍；
 *   session store activeId 边沿 → 'session-switch'；chat store hydrated 边沿 → 'history-loaded'
 * - 构建者白盒：buildHeapSample 组装（memory guard 透传与缺失省略 / store 画像字段 /
 *   messageEntryCounts 截断上限）
 * - 观察者形态：store 读取抛错 / 无 electronAPI 时零抛错、字段省略（不知道 ≠ 没打点）
 *
 * stores 与 lib/ipc 全 mock（registry 范式：boot 模块只测自身接线与组装，不拖真实
 * store 链）。运行：cd packages/renderer && npx vitest run src/__tests__/boot/heap-observer.test.ts
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { ref, nextTick } from 'vue'
import type { RendererHeapSample } from '@taiji/shared'

/** lib/ipc 上报桩（beforeEach 注入 electronAPI 形态；mock '@/lib/ipc' 直拦） */
const reportHeapSampleMock = vi.fn()

// getLruMaxSessions 是被测模块唯一的 @taiji/core 消费点。不 mock 时每次 loadObserver
// （beforeAll 1 次 + 每用例 resetModules 后 1 次）都重_eval core 顶层 barrel（~117 模块
// 闭包），是本文件耗时主因（0.81s median）——观测器单测的断言面（上报 payload / 触发
// 边界）与 barrel 无关，按 registry 范式补形状 mock。stub 值任意（断言不触 lru 阈值）。
vi.mock('@taiji/core', () => ({
  getLruMaxSessions: () => 9,
}))

vi.mock('@/lib/ipc', () => ({
  reportHeapSample: (...args: unknown[]) => reportHeapSampleMock(...args),
}))

/** session store 桩：activeId 是真 ref（驱动 watch 边沿）；list 可注入抛错（观察者形态用例）。 */
const activeId = ref<string | null>(null)
const sessionListThrows = ref(false)
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({
    get activeId() {
      return activeId.value
    },
    get list() {
      if (sessionListThrows.value) throw new Error('pinia not active')
      return []
    },
  }),
}))

/** chat store 桩：hydrated 整体替换式 ref + messages Map + getMessages（getter 模拟 pinia unwrap）。 */
const hydrated = ref<Set<string>>(new Set())
const messagesMap = new Map<string, { value: unknown[] }>()
/** getDiagnosticsCounts 读口注入点（undefined = 旧 stub 形态，降级实算）；beforeEach 复位。 */
let getDiagnosticsCountsImpl: (() => unknown) | undefined
vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({
    get hydrated() {
      return hydrated.value
    },
    get messages() {
      return messagesMap
    },
    getMessages: (sid: string) => messagesMap.get(sid)?.value ?? [],
    ...(getDiagnosticsCountsImpl ? { getDiagnosticsCounts: getDiagnosticsCountsImpl } : {}),
  }),
}))

/** panel store 桩（getter 模拟 pinia unwrap）。 */
const focusedSessionId = ref<string | null>(null)
vi.mock('@/stores/panel', () => ({
  usePanelStore: () => ({
    get focusedSessionId() {
      return focusedSessionId.value
    },
  }),
}))

/** 动态 import（installed 标志是模块级，vi.resetModules 取新实例）。 */
async function loadObserver() {
  return await import('@/boot/heap-observer')
}

// 冷启动预热（慢用例门禁）：首用例内动态 import 承担被测模块链的首次 transform 会把
// 秒级编译记进用例计时（实测 2.4s）。beforeAll 耗时不计入用例 duration，先加载一遍，
// 用例内 resetModules 后重 import 命中热的 transform 缓存；执行缓存仍随 resetModules
// 清空，installed 标志的单例隔离语义不变。
beforeAll(async () => {
  await loadObserver()
})

/** 注 performance.memory（happy-dom 无此 API；每次用例自管，afterEach 清）。 */
function stubMemory(mem: unknown): void {
  Object.defineProperty(performance, 'memory', { configurable: true, value: mem })
}

describe('heap-observer', () => {
  /** 当前实例的卸载函数（afterEach 统一卸，防 focus 监听跨用例残留） */
  let uninstall: (() => void) | undefined

  beforeEach(() => {
    vi.resetModules()
    reportHeapSampleMock.mockClear()
    activeId.value = null
    hydrated.value = new Set()
    focusedSessionId.value = null
    sessionListThrows.value = false
    messagesMap.clear()
    messagesMap.set('sid-1', { value: new Array(12) })
    messagesMap.set('sid-2', { value: new Array(3) })
    getDiagnosticsCountsImpl = undefined
  })

  afterEach(() => {
    uninstall?.()
    uninstall = undefined
    stubMemory(undefined)
  })

  it('window focus 事件边界：采一拍上报，trigger=window-focus，memory + 画像字段齐', async () => {
    stubMemory({ usedJSHeapSize: 111, totalJSHeapSize: 222, jsHeapSizeLimit: 4096 })
    focusedSessionId.value = 'sid-1'
    const { installHeapObserver } = await loadObserver()
    uninstall = installHeapObserver()
    window.dispatchEvent(new Event('focus'))
    expect(reportHeapSampleMock).toHaveBeenCalledTimes(1)
    const payload = reportHeapSampleMock.mock.calls[0][0] as RendererHeapSample
    expect(payload.trigger).toBe('window-focus')
    expect(() => new Date(payload.at).toISOString()).not.toThrow()
    expect(payload.usedJSHeapSize).toBe(111)
    expect(payload.totalJSHeapSize).toBe(222)
    expect(payload.jsHeapSizeLimit).toBe(4096)
    expect(payload.activeSessionId).toBe('sid-1')
    expect(payload.sessionCount).toBe(0) // session store 桩无 list → 长度 0
    expect(payload.partitionCount).toBe(2)
    expect(payload.hydratedCount).toBe(0)
    expect(payload.messageEntryCounts).toEqual({ 'sid-1': 12, 'sid-2': 3 })
  })

  it('session 切换完成（activeId 边沿）与 history 加载完成（hydrated 边沿）各采一拍', async () => {
    const { installHeapObserver } = await loadObserver()
    uninstall = installHeapObserver()
    activeId.value = 'sid-1'
    await nextTick()
    expect(reportHeapSampleMock).toHaveBeenCalledTimes(1)
    expect((reportHeapSampleMock.mock.calls[0][0] as RendererHeapSample).trigger).toBe('session-switch')
    hydrated.value = new Set(['sid-1'])
    await nextTick()
    expect(reportHeapSampleMock).toHaveBeenCalledTimes(2)
    expect((reportHeapSampleMock.mock.calls[1][0] as RendererHeapSample).trigger).toBe('history-loaded')
    // activeId 置 null（会话关闭回退）不采样（只认「切到某会话」的边沿）
    activeId.value = null
    await nextTick()
    expect(reportHeapSampleMock).toHaveBeenCalledTimes(2)
  })

  it('performance.memory 缺失：memory 字段省略、其余画像照常（不知道 ≠ 没打点）', async () => {
    stubMemory(undefined)
    const { buildHeapSample } = await loadObserver()
    const payload = buildHeapSample('window-focus')
    expect(payload.usedJSHeapSize).toBeUndefined()
    expect(payload.totalJSHeapSize).toBeUndefined()
    expect(payload.jsHeapSizeLimit).toBeUndefined()
    expect(payload.partitionCount).toBe(2)
  })

  it('store 读取抛错（pinia 未激活形态）：buildHeapSample 零抛错、画像整段省略、memory 照常', async () => {
    stubMemory({ usedJSHeapSize: 1, totalJSHeapSize: 2, jsHeapSizeLimit: 3 })
    sessionListThrows.value = true
    const { buildHeapSample } = await loadObserver()
    let payload: RendererHeapSample | undefined
    expect(() => {
      payload = buildHeapSample('history-loaded')
    }).not.toThrow()
    expect(payload?.trigger).toBe('history-loaded')
    expect(payload?.usedJSHeapSize).toBe(1)
    // 画像整段省略（session.store 抛错即中断画像组装——字段原则：不知道省略）
    expect(payload?.sessionCount).toBeUndefined()
    expect(payload?.partitionCount).toBeUndefined()
  })

  it('细分计数降级实算（旧 stub 无 getDiagnosticsCounts）：主/虚拟分区与消息总数，其余省略', async () => {
    messagesMap.set('subagent:abc', { value: new Array(5) })
    messagesMap.set('agentcall:def', { value: new Array(2) })
    const { buildHeapSample } = await loadObserver()
    const payload = buildHeapSample('window-focus')
    expect(payload.mainPartitionCount).toBe(2) // sid-1 / sid-2
    expect(payload.virtualPartitionCount).toBe(2) // subagent: / agentcall: 前缀
    expect(payload.totalMessages).toBe(22) // 12 + 3 + 5 + 2
    expect(payload.foldStateCount).toBeUndefined()
    expect(payload.entryStateCount).toBeUndefined()
    expect(payload.lruTrackedCount).toBeUndefined()
  })

  it('细分计数主路径（getDiagnosticsCounts 返回合法形态）：6 字段全透传，不走降级实算', async () => {
    messagesMap.set('subagent:abc', { value: new Array(5) }) // 若走降级 totalMessages 会含这 5 条
    getDiagnosticsCountsImpl = () => ({
      mainPartitionCount: 1,
      virtualPartitionCount: 0,
      foldStateCount: 4,
      entryStateCount: 7,
      lruTrackedCount: 9,
      totalMessages: 15,
    })
    const { buildHeapSample } = await loadObserver()
    const payload = buildHeapSample('session-switch')
    expect(payload.mainPartitionCount).toBe(1)
    expect(payload.virtualPartitionCount).toBe(0)
    expect(payload.foldStateCount).toBe(4)
    expect(payload.entryStateCount).toBe(7)
    expect(payload.lruTrackedCount).toBe(9)
    expect(payload.totalMessages).toBe(15) // 读口值优先，不与降级实算混算
  })

  it('细分计数畸形形态（字段缺失 / 非有限数 / 读口抛错）：零抛错降级实算', async () => {
    const { buildHeapSample } = await loadObserver()
    // 字段缺失（部分字段不齐 = 形态不符）
    getDiagnosticsCountsImpl = () => ({ mainPartitionCount: 5 })
    let payload = buildHeapSample('window-focus')
    expect(payload.mainPartitionCount).toBe(2) // 降级实算值，非透传 5
    expect(payload.totalMessages).toBe(15)
    // 非有限数（NaN/Infinity 均拒收）
    getDiagnosticsCountsImpl = () => ({
      mainPartitionCount: 1,
      virtualPartitionCount: 2,
      foldStateCount: 3,
      entryStateCount: 4,
      lruTrackedCount: 5,
      totalMessages: Number.NaN,
    })
    payload = buildHeapSample('window-focus')
    expect(payload.mainPartitionCount).toBe(2)
    expect(payload.totalMessages).toBe(15)
    // 读口抛错
    getDiagnosticsCountsImpl = () => {
      throw new Error('diagnostics boom')
    }
    expect(() => {
      payload = buildHeapSample('window-focus')
    }).not.toThrow()
    expect(payload?.mainPartitionCount).toBe(2)
    expect(payload?.totalMessages).toBe(15)
  })

  it('installHeapObserver 幂等：重复安装不重复挂 focus 监听', async () => {
    const { installHeapObserver } = await loadObserver()
    const uninstallA = installHeapObserver()
    // 重复安装幂等：第二次拿到的卸载函数是 no-op，监听不叠加
    const uninstallB = installHeapObserver()
    uninstallB()
    window.dispatchEvent(new Event('focus'))
    expect(reportHeapSampleMock).toHaveBeenCalledTimes(1)
    uninstallA()
  })
})
