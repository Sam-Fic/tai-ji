/**
 * window-factory 窗口级拓扑配置断言（review MF-5；ADR-0207 全自绘档改版）。
 *
 * D-6 拓扑回填的窗口级配置（BrowserWindow options）零单测，且创建 BrowserWindow
 * 需要 electron 运行时（vitest 无法实例化）。本文件用 electron mock 捕获构造参数，
 * 以「平台 stub × 行为断言」验证（替代改版前的源码字符串对账——字符串对账在
 * 全自绘档把 mac 也改成 frame:false 时会以「字符串消失」的形式假绿，不断言任何
 * 真实平台行为）。
 *
 * 覆盖：
 *  - title：prod 'TaiJi' / dev 'TaiJi dev'（dev 实例区分）
 *  - 窗口装饰平台分流（分歧登记 1.3，fullscreenReveal 实现侧）：darwin = titleBarStyle:'hidden'
 *    + trafficLightPosition {x:8,y:18}（系统按钮实体保留，常态 main 隐藏，全屏菜单栏联动自带灯组）；
 *    win32/linux = frame:false（无系统菜单栏概念，全自绘；全屏走 renderer 自绘横条）
 *  - 三平台均不加深显式配置键（roundedCorners/transparent/backgroundMaterial，ADR-0116）
 *  - 三平台统一尺寸：工作区比例取值（ADR-0117 语义扩展为全平台，mac 恒 1200×800
 *    特例与「仅非 mac 持久化」裁剪已删）
 *  - 持久化挂点仅主窗口（isMainWindow 门），三平台一致
 *
 * 平台 stub：Object.defineProperty(process, 'platform')（先例：
 * packages/extension-protocol background-task-process.test.ts），afterEach 还原。
 *
 * 运行：cd apps/electron/main && npx vitest run test/window-factory.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
// 静态 import：vi.mock 有 hoisting，electron mock 对静态加载同样生效；
// 曾用动态 import('../window/window-factory.ts')——带 .ts 扩展名触发 TS5097
// （tsconfig 未开 allowImportingTsExtensions），静态 import 无需该开关
import { createWindow } from '../window/window-factory.js'

// 源码读取（仅用于纯字面量断言：dev title 变体走 Vite dev server 路径，
// 测试环境无 dev server，行为断言不可达）
const source = readFileSync(new URL('../window/window-factory.ts', import.meta.url), 'utf-8')

// ── showInactive env 矩阵（S10：mock BrowserWindow 运行时行为断言）────────
// 本组用 runtime mock 验证行为：TAIJI_E2E=1 / TAIJI_DEV_BACKGROUND=1 → showInactive
// （不抢前台焦点）；均未置 → show。
const { showSpy, showInactiveSpy, captureOnce, ctorOptions, attachSpy } = vi.hoisted(() => ({
  showSpy: vi.fn(),
  showInactiveSpy: vi.fn(),
  // 按事件名捕获：merge 后 window-factory 还有 once('closed')（windows Map 清理钩）
  // 注册在 ready-to-show 之后，单一 cb 槽会被覆盖——S10 必须取
  // ready-to-show 自己的回调，不能拿“最后一个 once”。
  captureOnce: { cbs: {} as Record<string, () => void> },
  // BrowserWindow 构造参数捕获（替代源码字符串对账）
  ctorOptions: { current: null as Record<string, unknown> | null },
  // window-state 持久化 attach spy（验证仅主窗口挂载）
  attachSpy: vi.fn(),
}))

vi.mock('electron', () => {
  class MockBrowserWindow {
    constructor(options: Record<string, unknown>) {
      ctorOptions.current = options
    }
    show = showSpy
    showInactive = showInactiveSpy
    maximize = vi.fn()
    on = vi.fn()
    once = (event: string, cb: () => void) => { captureOnce.cbs[event] = cb }
    isDestroyed = () => false
    destroy = vi.fn()
    // window-state 持久化挂点的结构依赖（三平台统一后都触达）
    getBounds = () => ({ width: 1190, height: 780 })
    isMaximized = () => false
    isFullScreen = () => false
    loadFile = vi.fn().mockResolvedValue(undefined)
    loadURL = vi.fn()
    setWindowOpenHandler = vi.fn()
    // darwin-only API：window-factory mac 分支常态隐藏系统窗口按钮（分歧登记 1.3）
    setWindowButtonVisibility = vi.fn()
    webContents = { on: vi.fn(), send: vi.fn(), openDevTools: vi.fn(), setWindowOpenHandler: vi.fn() }
  }
  return {
    app: { getAppPath: () => '/mock-app-root' },
    shell: { openExternal: vi.fn() },
    screen: { getPrimaryDisplay: () => ({ workArea: { width: 1920, height: 1040 } }) },
    BrowserWindow: MockBrowserWindow,
  }
})

// window-state 持久化 stub：隔离 IO（load 恒 null → 走默认比例尺寸），attach 计数。
// window-state.ts 自身有完整单测（公式/clamp/防抖），此处只验证 factory 的挂载门。
// 最小窗口尺寸导出取哨兵值（与真实 800×600 不同）：factory 把 BrowserWindow minWidth/minHeight
// 接到 window-state 常量而非字面量，接线断了（写死 800）本文件的行为断言即红；真实值由
// window-state.test.ts 的恢复 clamp 用例锁定。
vi.mock('../window/window-state.js', () => ({
  createMainWindowStatePersistence: () => ({ load: () => null, attach: attachSpy }),
  pickInitialSize: (_workArea: unknown, persisted: unknown) =>
    persisted ? { width: 1000, height: 700 } : { width: 1190, height: 780 },
  WINDOW_MIN_WIDTH: 840,
  WINDOW_MIN_HEIGHT: 640,
}))

/** 平台 stub（保存/还原 descriptor，防跨用例污染）。 */
function stubPlatform(value: string): () => void {
  const own = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value, configurable: true })
  return () => {
    if (own) Object.defineProperty(process, 'platform', own)
    else delete (process as { platform?: string }).platform
  }
}

const DEPS = { isDev: false, generateId: () => 'w-test' }

describe('window-factory: D-6 窗口级拓扑配置', () => {
  it('title：prod 为 TaiJi（行为断言）；dev 变体为纯字面量三元（源码断言）', async () => {
    await createWindow(undefined, DEPS)
    expect(ctorOptions.current?.title).toBe('TaiJi')
    // dev 变体（'TaiJi dev'）触发 Vite dev server 加载路径，测试环境不可达——
    // 纯字面量三元用源码断言覆盖，其余窗口配置全部走上方行为断言
    expect(source).toContain("title: deps.isDev ? 'TaiJi dev' : 'TaiJi'")
  })
})

describe('window-factory: 跨平台窗口装饰（全屏原生/自绘分流，分歧登记 1.3）', () => {
  afterEach(() => {
    ctorOptions.current = null
    attachSpy.mockClear()
  })

  it('darwin：titleBarStyle hidden + trafficLightPosition 同位自绘灯组（全屏菜单栏联动，分歧登记 1.3）', async () => {
    const restore = stubPlatform('darwin')
    try {
      await createWindow(undefined, DEPS)
      const opts = ctorOptions.current!
      // 保留系统按钮实体：常态 window-factory 调 setWindowButtonVisibility(false) 隐藏（自绘接管），
      // enter/leave-full-screen 切换（window-manager）——mac 全屏鼠标到顶系统菜单栏下拉自带灯组
      expect(opts.frame).toBeUndefined()
      expect(opts.titleBarStyle).toBe('hidden')
      // {x:8,y:18} = 按钮区左上角 → 灯心 (15,25) 与自绘灯组（aside left-8 top-14 + 窗口 y4 基准）严格同位
      expect(opts.trafficLightPosition).toEqual({ x: 8, y: 18 })
      // 不加深显式配置键（ADR-0116 防复发——显式 roundedCorners:true 是 no-op；
      // transparent 统一圆角丢贴边吸附与阴影，P0 级风险）
      expect(opts).not.toHaveProperty('roundedCorners')
      expect(opts).not.toHaveProperty('transparent')
      expect(opts).not.toHaveProperty('backgroundMaterial')
    } finally {
      restore()
    }
  })

  it.each(['win32', 'linux'] as const)(
    '%s：frame:false 且无 titleBarStyle/trafficLightPosition（无系统菜单栏概念，全自绘）',
    async (platform) => {
      const restore = stubPlatform(platform)
      try {
        await createWindow(undefined, DEPS)
        const opts = ctorOptions.current!
        expect(opts.frame).toBe(false)
        expect(opts).not.toHaveProperty('titleBarStyle')
        expect(opts).not.toHaveProperty('trafficLightPosition')
        expect(opts).not.toHaveProperty('roundedCorners')
        expect(opts).not.toHaveProperty('transparent')
        expect(opts).not.toHaveProperty('backgroundMaterial')
      } finally {
        restore()
      }
    },
  )

  it.each(['darwin', 'win32', 'linux'] as const)(
    '%s：尺寸走工作区比例取值 1190×780（mac 恒 1200×800 特例已删，ADR-0117 扩展全平台）',
    async (platform) => {
      const restore = stubPlatform(platform)
      try {
        await createWindow(undefined, DEPS)
        const opts = ctorOptions.current!
        // mock workArea 1920×1040：round(1920×0.62)=1190 / round(1040×0.75)=780
        expect(opts.width).toBe(1190)
        expect(opts.height).toBe(780)
        // 最小窗口尺寸 = window-state 导出的哨兵值（见上方 mock 注释），不是 factory 内的字面量
        expect(opts.minWidth).toBe(840)
        expect(opts.minHeight).toBe(640)
      } finally {
        restore()
      }
    },
  )

  it.each(['darwin', 'win32', 'linux'] as const)(
    '%s：持久化仅挂主窗口（isMainWindow 门），迁移窗口不读不挂',
    async (platform) => {
      const restore = stubPlatform(platform)
      try {
        await createWindow({ isMainWindow: true }, DEPS)
        expect(attachSpy).toHaveBeenCalledTimes(1)
        attachSpy.mockClear()
        // 迁移窗口（create-window IPC）：不挂——window-state.json 单写者结构性保证
        await createWindow({ windowId: 'w-migrated' }, DEPS)
        expect(attachSpy).not.toHaveBeenCalled()
      } finally {
        restore()
      }
    },
  )
})

describe('window-factory: ready-to-show 焦点策略 env 矩阵（S10）', () => {
  beforeEach(() => {
    showSpy.mockClear()
    showInactiveSpy.mockClear()
    captureOnce.cbs = {}
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  async function createAndFireReadyToShow() {
    const { win } = await createWindow(undefined, DEPS)
    const readyToShow = captureOnce.cbs['ready-to-show']
    expect(readyToShow).toBeTypeOf('function')
    readyToShow!()
    return win
  }

  it('TAIJI_E2E=1 → showInactive（E2E 构建产物形态，不抢焦点）', async () => {
    vi.stubEnv('TAIJI_E2E', '1')
    await createAndFireReadyToShow()
    expect(showInactiveSpy).toHaveBeenCalledTimes(1)
    expect(showSpy).not.toHaveBeenCalled()
  })

  it('TAIJI_DEV_BACKGROUND=1 → showInactive（dev 实例 AI 验收，不抢焦点）', async () => {
    vi.stubEnv('TAIJI_DEV_BACKGROUND', '1')
    await createAndFireReadyToShow()
    expect(showInactiveSpy).toHaveBeenCalledTimes(1)
    expect(showSpy).not.toHaveBeenCalled()
  })

  it('两 env 均未置 → show（前台正常形态）', async () => {
    vi.stubEnv('TAIJI_E2E', '')
    vi.stubEnv('TAIJI_DEV_BACKGROUND', '')
    await createAndFireReadyToShow()
    expect(showSpy).toHaveBeenCalledTimes(1)
    expect(showInactiveSpy).not.toHaveBeenCalled()
  })
})
