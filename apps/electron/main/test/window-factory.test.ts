/**
 * window-factory 单文件测试（growth gate 文件数义务：原 window-factory.test.ts +
 * window-factory-crash-log.test.ts + window-factory-crash-recovery.test.ts 三文件合并，
 * 共同被测对象 = ../window/window-factory.js 的 createWindow 及其崩溃接线）。
 *
 * 节序与来源（用例体逐字保留，仅统一 mock 装配）：
 * 1. D-6 窗口级拓扑配置 / 跨平台窗口装饰 / ready-to-show 焦点策略（原 window-factory.test.ts）
 * 2. render-process-gone / unresponsive 登记清单接线（原 window-factory-crash-log.test.ts）
 * 3. 崩溃详情落盘 / 一次崩溃即显式失败 / 崩溃链纯函数（原 window-factory-crash-recovery.test.ts）
 *
 * 统一 electron mock = 三文件原 fake 的超集（FakeBrowserWindow/FakeWebContents 监听表形态，
 * 叠加原 D-6 mock 的 ctorOptions 捕获、共享 show/showInactive spy、captureOnce、getBounds
 * 结构面）。两点原形态差异的合并适配：
 * - 原 crash-log fake 无 getOSProcessId（crashRow 断言 pid=null）→ 统一 fake 恒带共享桩
 *   webContentsOsPid，该节 beforeEach 置 0（safeGetProcessId 的 pid>0 守卫落 null，等值）；
 *   crash-recovery 节 beforeEach 恢复 4242（F3 断言值）。
 * - window-state.js mock（原仅 D-6 文件声明）现对本文件全局生效：crash 节原本跑真
 *   window-state（fake dataDir 下 load 即 null），mock 后 load 恒 null 语义等值，crash 节
 *   无尺寸/attach 断言。
 * 原 crash 文件的 beforeAll 冷启动预热已删：本文件顶部静态 import createWindow 承担同一
 * 预热职责（模块图在文件装载期加载，不占用例计时；hoisted fake 类已先于 import 求值，
 * 原 TDZ 崩溃条件不复存在）。
 *
 * 运行：cd apps/electron/main && npx vitest run test/window-factory.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// 静态 import：vi.mock 有 hoisting，electron mock 对静态加载同样生效；
// 曾用动态 import('../window/window-factory.ts')——带 .ts 扩展名触发 TS5097
// （tsconfig 未开 allowImportingTsExtensions），静态 import 无需该开关
import { createWindow } from '../window/window-factory.js'

// ── 共享夹具（全部 vi.hoisted：vi.mock 工厂引用的变量必须与工厂同作用域）────────

const {
  showSpy,
  showInactiveSpy,
  // 按事件名捕获：merge 后 window-factory 还有 once('closed')（windows Map 清理钩）
  // 注册在 ready-to-show 之后，单一 cb 槽会被覆盖——S10 必须取
  // ready-to-show 自己的回调，不能拿“最后一个 once”。
  captureOnce,
  // BrowserWindow 构造参数捕获（替代源码字符串对账）
  ctorOptions,
  // window-state 持久化 attach spy（验证仅主窗口挂载）
  attachSpy,
  electronStubs,
  mainLoggerStubs,
  // 登记清单断言范围：捕获 append 调用（接线单测只断言「写了什么行」，不触文件系统）
  crashLogAppend,
  annotationsStubs,
  // webContents 渲染进程 OS pid 共享桩（crash-log 节置 0 → pid=null 等值原形态；
  // crash-recovery 节恢复 4242 = F3 断言值）
  webContentsOsPid,
  FakeWebContents,
  FakeBrowserWindow,
} = vi.hoisted(() => {
  interface FakeListener {
    fn: (...args: unknown[]) => void
    once: boolean
  }

  const showSpy = vi.fn()
  const showInactiveSpy = vi.fn()
  const captureOnce = { cbs: {} as Record<string, () => void> }
  const ctorOptions = { current: null as Record<string, unknown> | null }
  const attachSpy = vi.fn()
  const electronStubs = {
    getAppPath: vi.fn(() => '/fake/app/root'),
    openExternal: vi.fn(() => Promise.resolve()),
  }
  const mainLoggerStubs = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const crashLogAppend = vi.fn()
  const annotationsStubs = {
    describeExitCodeHint: (code: number | null | undefined): string | null => (code === 5 ? 'hint-sigtrap' : null),
    findLatestSystemReport: vi.fn(() => null),
  }
  const webContentsOsPid = vi.fn(() => 4242)

  /** webContents 桩：捕获事件监听，测试经 emit 驱动崩溃事件。 */
  class FakeWebContents {
    listeners = new Map<string, FakeListener[]>()
    /** webContents id（main 侧取证上下文表键；真实 Electron 为稳定数字） */
    readonly id = 7
    openDevTools = vi.fn()
    send = vi.fn()
    setWindowOpenHandler = vi.fn()
    /** 渲染进程 OS pid（F3 崩溃行 webContentsProcessId / .ips 匹配判据取值） */
    getOSProcessId = webContentsOsPid

    on(event: string, fn: (...args: unknown[]) => void): void {
      this.push(event, fn, false)
    }

    once(event: string, fn: (...args: unknown[]) => void): void {
      this.push(event, fn, true)
    }

    off(event: string, fn: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? []
      this.listeners.set(event, list.filter((l) => l.fn !== fn))
    }

    removeListener(event: string, fn: (...args: unknown[]) => void): void {
      this.off(event, fn)
    }

    emit(event: string, ...args: unknown[]): void {
      const list = this.listeners.get(event) ?? []
      for (const l of [...list]) {
        if (l.once) this.listeners.set(event, (this.listeners.get(event) ?? []).filter((x) => x !== l))
        l.fn(...args)
      }
    }

    listenerCount(event: string): number {
      return (this.listeners.get(event) ?? []).length
    }

    private push(event: string, fn: (...args: unknown[]) => void, once: boolean): void {
      const list = this.listeners.get(event) ?? []
      list.push({ fn, once })
      this.listeners.set(event, list)
    }
  }

  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = []
    webContents = new FakeWebContents()
    listeners = new Map<string, FakeListener[]>()
    // loadURL/loadFile 是 BrowserWindow 方法（非 webContents），与 window-factory 调用范围一致
    loadURL = vi.fn((_url: string) => Promise.resolve())
    loadFile = vi.fn((_filePath: string, _options?: { query?: Record<string, string> }) => Promise.resolve())
    isDestroyed = vi.fn(() => false)
    destroy = vi.fn()
    show = showSpy
    showInactive = showInactiveSpy
    maximize = vi.fn()
    // window-state 持久化挂点的结构依赖（三平台统一后都触达）
    getBounds = () => ({ width: 1190, height: 780 })
    isMaximized = () => false
    isFullScreen = () => false
    // darwin-only API：window-factory mac 分支常态隐藏系统窗口按钮（分歧登记 1.3）
    setWindowButtonVisibility = vi.fn()

    constructor(options?: Record<string, unknown>) {
      if (options) ctorOptions.current = options
      FakeBrowserWindow.instances.push(this)
    }

    on(event: string, fn: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? []
      list.push({ fn, once: false })
      this.listeners.set(event, list)
    }

    once(event: string, fn: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? []
      list.push({ fn, once: true })
      this.listeners.set(event, list)
      // D-6 S10 按事件名捕获（与监听表并存：once('closed') 注册不覆盖 ready-to-show 槽）
      captureOnce.cbs[event] = fn
    }

    emit(event: string, ...args: unknown[]): void {
      const list = this.listeners.get(event) ?? []
      for (const l of [...list]) {
        if (l.once) this.listeners.set(event, (this.listeners.get(event) ?? []).filter((x) => x !== l))
        l.fn(...args)
      }
    }
  }

  return {
    showSpy,
    showInactiveSpy,
    captureOnce,
    ctorOptions,
    attachSpy,
    electronStubs,
    mainLoggerStubs,
    crashLogAppend,
    annotationsStubs,
    webContentsOsPid,
    FakeWebContents,
    FakeBrowserWindow,
  }
})

// ── electron mock（三节统一单工厂）──────────────────

vi.mock('electron', () => ({
  app: { getAppPath: electronStubs.getAppPath, isPackaged: false },
  BrowserWindow: FakeBrowserWindow,
  shell: { openExternal: electronStubs.openExternal },
  // 非 mac 分支取主屏工作区算默认尺寸（mac 跑测不触达，为 CI linux 跑测补跨平台 mock）
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
}))

// existsSync 桩（错误页文件候选解析）：恒 true = 两个候选路径都可用，让 loadFile 分支
// 在 fake appPath 下确定性行为；其余 fs 透传（D-6 源码读取 / crash.html 内容断言用真实 readFileSync）
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync: vi.fn(() => true) }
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

// ── main-logger mock（u5a writer 的 API 面；断言结构化 meta，不触文件系统）──

vi.mock('../logs/main-logger.js', () => ({ mainLogger: mainLoggerStubs }))

vi.mock('../logs/crash-log.js', () => ({
  crashLog: { append: crashLogAppend },
  initCrashLog: vi.fn(),
  getCrashLogDir: vi.fn(() => '/tmp/taiji-test/crashes'),
}))

// 取证注解 mock（F3）：.ips 查找涉及真实 fs（~/Library/Logs/DiagnosticReports），
// 窗口工厂单测必须密封（hermetic）；exitCodeHint 映射简桩，专测在 annotations 自身单测
vi.mock('../diagnostics/crash-forensics-annotations.js', () => ({
  describeExitCodeHint: annotationsStubs.describeExitCodeHint,
  findLatestSystemReport: annotationsStubs.findLatestSystemReport,
}))

// ── 源码读取（仅用于纯字面量断言：dev title 变体走 Vite dev server 路径，
// 测试环境无 dev server，行为断言不可达）──
const source = readFileSync(new URL('../window/window-factory.ts', import.meta.url), 'utf-8')

// ── 夹具 ───────────────────────────────────────────────────────────

const FAKE_DATA_DIR = '/tmp/taiji-crash-test-data'
const APP_INDEX_HTML = '/fake/app/root/renderer/dist/index.html'

/**
 * 读真实 crash.html（packages/renderer/public/crash.html，本测试文件相对仓库根的
 * 固定相对位置；只读，非破坏性）。断言页面自身契约（文案 / query 机制 / 协议白名单），
 * 防「页面文件被改坏而 main 侧测试仍绿」的脱钩。
 */
function readCrashPageHtml(): string {
  const testDir = dirname(fileURLToPath(import.meta.url))
  return readFileSync(join(testDir, '../../../../packages/renderer/public/crash.html'), 'utf8')
}

interface FactoryModule {
  createWindow: (
    options: { windowId?: string; sessionId?: string } | undefined,
    deps: { isDev: boolean; generateId: () => string },
  ) => Promise<{ win: FakeBrowserWindow; windowId: string }>
  buildAppQuery: (windowId: string, sessionId?: string) => URLSearchParams
  VITE_DEV_URL: string
}

/** 动态 import 拿当前模块实例（vi.resetModules 后 rendererRecovery 单例为全新状态）。 */
async function loadFactory(): Promise<FactoryModule> {
  return (await import('../window/window-factory.js')) as unknown as FactoryModule
}

async function createProdWindow(factory: FactoryModule, windowId: string): Promise<FakeBrowserWindow> {
  const { win } = await factory.createWindow({ windowId }, { isDev: false, generateId: () => 'gen' })
  return win
}

/** 驱动一次渲染进程崩溃（details 形态对齐 Electron RenderProcessGoneDetails 最小子集）。 */
function crash(win: FakeBrowserWindow, reason = 'oom', exitCode = -1): void {
  win.webContents.emit('render-process-gone', {}, { reason, exitCode })
}

/** 等生产侧延拍的错误页加载回调出队：本 promise 的 setImmediate 排在生产回调之后，
 * resolve 时生产回调必已执行（执行次序边界，非定时等待，ADR-0190 同族语义）。 */
function flushErrorPageDeferredLoad(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

/** 静态错误页的 loadFile 调用（path + query；fix-renderer-crash-recovery F1 形态）。 */
interface CrashPageCall {
  filePath: string
  query: Record<string, string>
}

function crashPageCalls(win: FakeBrowserWindow): CrashPageCall[] {
  return (win.loadFile.mock.calls as Array<[string, { query?: Record<string, string> }?]>)
    .filter(([filePath]) => filePath.includes('/crash.html'))
    .map(([filePath, options]) => ({ filePath, query: options?.query ?? {} }))
}

/** 错误页文件预期绝对路径（fake appPath 拼接，与 window-factory 同一推导）。 */
const CRASH_PAGE_PATH = `${APP_INDEX_HTML.replace('/index.html', '/crash.html')}`

/** 登记清单 append 的全部事件行（断言辅助） */
function runLogEvents(): Array<Record<string, unknown>> {
  return crashLogAppend.mock.calls.map((c) => c[0] as Record<string, unknown>)
}

/** crash 行全字段（fix-renderer-crash-recovery F3：FakeWebContents 无 getOSProcessId → pid null，注册表无登记 → 其余 null） */
function crashRow(reason: string): Record<string, unknown> {
  return {
    layer: 'renderer',
    event: 'crash',
    sessionId: null,
    reason,
    exitCode: -1,
    webContentsProcessId: null,
    rendererProcUptimeMs: null,
    exitCodeHint: null,
    systemReport: null,
    lastHeapSample: null,
  }
}

/** 错误页进入行（fix-renderer-crash-recovery F2：崩溃一次即静态错误页） */
const errorPageRow: Record<string, unknown> = {
  layer: 'renderer',
  event: 'error-page-entered',
  sessionId: null,
  reason: null,
}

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

// ═══ 节 1（原 window-factory.test.ts）：D-6 窗口级拓扑 ═══════════════════════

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

// ═══ 节 2（原 window-factory-crash-log.test.ts）：登记清单接线 ═══════════════

describe('render-process-gone 登记清单接线（crash-forensics D1 renderer 行）', () => {
  beforeEach(() => {
    vi.resetModules()
    FakeBrowserWindow.instances.length = 0
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    crashLogAppend.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
    // 合并适配：本节原 fake 无 getOSProcessId（crashRow 断言 pid=null）——统一 fake 恒带
    // 共享桩，回 0 让 safeGetProcessId 的 pid>0 守卫落 null（与原形态等值）
    webContentsOsPid.mockReturnValue(0)
  })

  it('首崩 reason=oom → crash 行（renderer OOM 与普通崩溃在登记清单可区分，评估器 #9/#10 数据源）+ error-page-entered 行', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-oom')
    crash(win, 'oom')
    expect(runLogEvents()).toEqual([crashRow('oom'), errorPageRow])
  })

  it('首崩 reason=crashed → crash 行 reason=crashed（与 oom 行 reason 可区分）', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-crashed')
    crash(win, 'crashed')
    expect(runLogEvents()).toEqual([crashRow('crashed'), errorPageRow])
    expect(runLogEvents()[0].reason).not.toBe('oom')
  })

  it('再次崩溃 → 逐次 crash 行（每次崩溃独立显式上报，无熔断状态）', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-breaker')
    crash(win, 'oom')
    crash(win, 'oom')
    const events = runLogEvents()
    expect(events).toEqual([crashRow('oom'), errorPageRow, crashRow('oom'), errorPageRow])
  })

  it('sessionId 三行同源：registry 命中的活跃 session 贯穿 crash + error-page-entered 行（非窗口初始 session 缺省）', async () => {
    const factory = await loadFactory()
    const { noteRendererSessionId } = await import('../diagnostics/renderer-forensics-registry.js')
    const win = await createProdWindow(factory, 'win-sid')
    noteRendererSessionId(win.webContents.id, 'sid-active')
    crash(win, 'oom')
    const events = runLogEvents()
    expect(events[0]).toEqual({ ...crashRow('oom'), sessionId: 'sid-active' })
    expect(events[1]).toEqual({ ...errorPageRow, sessionId: 'sid-active' })
  })

  it('destroyed 窗口 → 无登记清单行（恢复链与登记清单同在 isDestroyed 检查之后）', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-dead')
    win.isDestroyed.mockReturnValue(true)
    crash(win)
    expect(crashLogAppend).not.toHaveBeenCalled()
  })
})

describe('webContents unresponsive 登记清单接线（crash-forensics D1 renderer 行第三事件）', () => {
  beforeEach(() => {
    vi.resetModules()
    FakeBrowserWindow.instances.length = 0
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    crashLogAppend.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
    // 合并适配：同上，pid 桩回 0（本节断言行无 pid 字段，保持原 fake 无 getOSProcessId 形态）
    webContentsOsPid.mockReturnValue(0)
  })

  it('unresponsive 触发 → unresponsive/renderer-unresponsive 行；同一次持续卡死重复触发不重复记行', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-hang')
    win.webContents.emit('unresponsive')
    win.webContents.emit('unresponsive') // 同一次卡死期内再次触发（无 responsive 复位）
    expect(runLogEvents()).toEqual([
      { layer: 'renderer', event: 'unresponsive', reason: 'renderer-unresponsive' },
    ])
  })

  it('responsive（恢复）复位标记：卡死↔恢复循环每次各记一行', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-cycle')
    win.webContents.emit('unresponsive')
    win.webContents.emit('responsive')
    win.webContents.emit('unresponsive')
    expect(runLogEvents()).toEqual([
      { layer: 'renderer', event: 'unresponsive', reason: 'renderer-unresponsive' },
      { layer: 'renderer', event: 'unresponsive', reason: 'renderer-unresponsive' },
    ])
  })
})

// ═══ 节 3（原 window-factory-crash-recovery.test.ts）：崩溃详情 / 显式失败 ════

describe('window-factory render-process-gone：详情落盘', () => {
  beforeEach(() => {
    vi.resetModules()
    FakeBrowserWindow.instances.length = 0
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    for (const fn of Object.values(electronStubs)) fn.mockClear()
    crashLogAppend.mockClear()
    annotationsStubs.findLatestSystemReport.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
    // 合并适配：本节 F3 断言 pid=4242，恢复共享桩默认值
    webContentsOsPid.mockReturnValue(4242)
  })

  it('main-logger.error 收到含 windowId/reason/exitCode/时间戳的结构化 meta', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-log')
    crash(win, 'oom', -1)
    expect(mainLoggerStubs.error).toHaveBeenCalledTimes(1)
    const [message, meta] = mainLoggerStubs.error.mock.calls[0] as [string, Record<string, unknown>]
    expect(message).toBe('[window] render-process-gone')
    expect(meta.windowId).toBe('win-log')
    expect(meta.reason).toBe('oom')
    expect(meta.exitCode).toBe(-1)
    expect(typeof meta.detectedAt).toBe('string')
    expect(() => new Date(meta.detectedAt as string).toISOString()).not.toThrow()
  })

  it('destroyed 窗口：详情仍落盘，但不触发错误页加载', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-dead')
    win.isDestroyed.mockReturnValue(true)
    crash(win)
    // 延拍出队后仍无加载（destroyed 早退连 setImmediate 都未排程；防回归到同步加载形态）
    await flushErrorPageDeferredLoad()
    expect(mainLoggerStubs.error).toHaveBeenCalledTimes(1)
    // 初始加载（createWindow 时）之外不得有加载；错误页 loadFile 也未发生
    expect(win.loadFile).toHaveBeenCalledTimes(1)
    expect(win.loadURL).not.toHaveBeenCalled()
  })

  it('F3 取证字段补全：sessionId 兼底 options / 进程 pid / 存活毫秒 / 退出码提示 / .ips 指针 / 最近堆采样', async () => {
    // registry 是模块级 Map 单例；vi.resetModules 后 window-factory 持全新实例，
    // 供数必须取同一动态实例（静态 import 会拿到旧实例写不进工厂读的那张表）
    const { noteRendererHeapSample } = await import('../diagnostics/renderer-forensics-registry.js')
    const factory = (await loadFactory()) as unknown as FactoryModule
    // sessionId 兼底链：registry（两条入站通道登记）→ options.sessionId
    // registry 未命中时回退 createWindow 的 options.sessionId
    const { win } = await factory.createWindow(
      { windowId: 'win-f3', sessionId: 'sid-f3' },
      { isDev: false, generateId: () => 'gen' },
    )
    // 加载完成 → 进程首现登记（did-finish-load → noteRendererProcessFirstSeen）
    win.webContents.emit('did-finish-load')
    // 最近一拍堆采样（heap-sample IPC handler 的同款登记调用，F5→F3 供数链）
    const sample = {
      at: '2026-11-30T00:00:00Z',
      trigger: 'window-focus' as const,
      usedJSHeapSize: 111,
      jsHeapSizeLimit: 2222,
    }
    noteRendererHeapSample(win.webContents.id, sample)
    // .ips 查找以渲染进程 pid 为判据调用（mock 返回命中对象；Once 防泄漏进后续用例）
    const ips = { path: '/tmp/fake.ips', incident: 'ABC-123' }
    annotationsStubs.findLatestSystemReport.mockReturnValueOnce(ips)

    crash(win, 'crashed', 5)
    const [, meta] = mainLoggerStubs.error.mock.calls[0] as [string, Record<string, unknown>]
    expect(meta.sessionId).toBe('sid-f3')
    expect(meta.webContentsProcessId).toBe(4242)
    expect(typeof meta.rendererProcUptimeMs).toBe('number')
    expect(meta.rendererProcUptimeMs as number).toBeGreaterThanOrEqual(0)
    expect(meta.exitCodeHint).toBe('hint-sigtrap')
    expect(meta.systemReport).toEqual(ips)
    expect(meta.lastHeapSample).toEqual(sample)
    expect(annotationsStubs.findLatestSystemReport).toHaveBeenCalledWith(4242)
    // 登记清单 crash 行同字段（mainLogger meta 与崩溃日志行字段同步）
    expect(crashLogAppend).toHaveBeenNthCalledWith(1, {
      layer: 'renderer',
      event: 'crash',
      sessionId: 'sid-f3',
      reason: 'crashed',
      exitCode: 5,
      webContentsProcessId: 4242,
      rendererProcUptimeMs: meta.rendererProcUptimeMs,
      exitCodeHint: 'hint-sigtrap',
      systemReport: ips,
      lastHeapSample: sample,
    })
  })

  it('dev 形态：错误页也走 loadFile（monorepo 源文件候选优先，非 vite http——崩溃同拍 http loadURL 的上游竞态）', async () => {
    // dev 形态 createWindow 会过 waitForVite 探测：stub fetch（探测通过即可，不触真实 dev server）
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 } as Response)))
    const factory = (await loadFactory()) as unknown as FactoryModule
    const { win } = await factory.createWindow(
      { windowId: 'win-dev' },
      { isDev: true, generateId: () => 'gen' },
    )
    vi.unstubAllGlobals()
    crash(win, 'crashed', 11)
    await flushErrorPageDeferredLoad()
    // dev 候选首选 = monorepo 源文件（appPath 相对推导：/fake/app/root → /fake/packages/…）
    const pages = crashPageCalls(win)
    expect(pages).toHaveLength(1)
    expect(pages[0].filePath).toBe('/fake/packages/renderer/public/crash.html')
    expect(pages[0].query.logsDir).toBe(`${FAKE_DATA_DIR}/logs`)
    // dev 重试目标仍是 Vite URL（经 query 传入；点击时刻距崩溃已定性，无同拍竞态）
    expect(pages[0].query.retryUrl).toBe(`${factory.VITE_DEV_URL}?windowId=win-dev`)
  })
})

describe('window-factory render-process-gone：一次崩溃即显式失败（ADR-0122）', () => {
  beforeEach(() => {
    vi.resetModules()
    FakeBrowserWindow.instances.length = 0
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    for (const fn of Object.values(electronStubs)) fn.mockClear()
    crashLogAppend.mockClear()
    annotationsStubs.findLatestSystemReport.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
    // 合并适配：pid 桩恢复 4242（本节 crash 行断言 webContentsProcessId=4242）
    webContentsOsPid.mockReturnValue(4242)
  })

  it('首崩即加载静态错误页 crash.html（loadFile + query，无自动 reload）+ 登记清单 crash/error-page-entered 行 + warn 显式上报', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-fail')
    crash(win, 'oom')
    await flushErrorPageDeferredLoad()
    // 错误页 = 构建产物内静态文件 crash.html（prod 候选），logsDir/retryUrl 经 query 传入
    const pages = crashPageCalls(win)
    expect(pages).toHaveLength(1)
    expect(pages[0].filePath).toBe(CRASH_PAGE_PATH)
    expect(pages[0].query.logsDir).toBe(`${FAKE_DATA_DIR}/logs`)
    expect(pages[0].query.retryUrl).toBe(`file://${APP_INDEX_HTML}?windowId=win-fail`)
    // prod 形态全程无 loadURL（data: URL 与 vite http 形态均已退役）
    expect(win.loadURL).not.toHaveBeenCalled()
    // 登记清单：crash 事件（F3 取证字段全量）+ 错误页进入事件（无 reload 事件、无 circuit-breaker 合成 reason）
    expect(crashLogAppend).toHaveBeenCalledTimes(2)
    expect(crashLogAppend).toHaveBeenNthCalledWith(1, {
      layer: 'renderer',
      event: 'crash',
      sessionId: null,
      reason: 'oom',
      exitCode: -1,
      webContentsProcessId: 4242,
      rendererProcUptimeMs: null,
      exitCodeHint: null,
      systemReport: null,
      lastHeapSample: null,
    })
    expect(crashLogAppend).toHaveBeenNthCalledWith(2, {
      layer: 'renderer',
      event: 'error-page-entered',
      sessionId: null,
      reason: null,
    })
    // 显式上报 warn（取证：静态错误页出现的原因）
    expect(mainLoggerStubs.warn).toHaveBeenCalled()
  })

  it('延拍契约：回调返回当下取证已同步落盘而 loadFile/loadURL 未发起；setImmediate 出队后 loadFile 才发起', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-defer')
    crash(win, 'oom')
    // ── 同拍（render-process-gone 回调返回当下，未 flush）──
    // 取证同步落盘：详情 error + 错误页进入 warn
    expect(mainLoggerStubs.error).toHaveBeenCalledTimes(1)
    expect(mainLoggerStubs.warn).toHaveBeenCalledTimes(1)
    // 登记清单两行同步：crash + error-page-entered
    expect(crashLogAppend).toHaveBeenCalledTimes(2)
    expect(crashLogAppend).toHaveBeenNthCalledWith(2, {
      layer: 'renderer',
      event: 'error-page-entered',
      sessionId: null,
      reason: null,
    })
    // 加载尚未发起：loadFile 仅 createWindow 初始加载一次（crash.html 加载为 0），loadURL 零调用
    expect(win.loadFile).toHaveBeenCalledTimes(1)
    expect(crashPageCalls(win)).toHaveLength(0)
    expect(win.loadURL).not.toHaveBeenCalled()
    // ── 下一事件循环轮次（setImmediate 出队后）──
    await flushErrorPageDeferredLoad()
    const pages = crashPageCalls(win)
    expect(pages).toHaveLength(1)
    expect(pages[0].filePath).toBe(CRASH_PAGE_PATH)
    expect(pages[0].query.logsDir).toBe(`${FAKE_DATA_DIR}/logs`)
    expect(pages[0].query.retryUrl).toBe(`file://${APP_INDEX_HTML}?windowId=win-defer`)
    expect(win.loadURL).not.toHaveBeenCalled()
  })

  it('延拍窗口内窗口被销毁：loadFile/loadURL 安全跳过零抛错（取证行已同步落盘）', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-defer-dead')
    crash(win, 'oom')
    // 同拍取证已落盘（销毁发生在延拍执行前，不回退取证义务）
    expect(crashLogAppend).toHaveBeenCalledTimes(2)
    expect(mainLoggerStubs.warn).toHaveBeenCalledTimes(1)
    expect(win.loadFile).toHaveBeenCalledTimes(1) // 仅 createWindow 初始加载
    // 窗口在 render-process-gone 之后、setImmediate 执行之前被销毁
    win.isDestroyed.mockReturnValue(true)
    await flushErrorPageDeferredLoad()
    // 加载被 isDestroyed 守卫安全跳过；无未处理拒绝（用例零抛错完成即证明）
    expect(crashPageCalls(win)).toHaveLength(0)
    expect(win.loadURL).not.toHaveBeenCalled()
    expect(win.loadFile).toHaveBeenCalledTimes(1)
  })

  it('再次崩溃仍直接展示错误页（每次崩溃独立显式上报，无熔断状态）', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-again')
    crash(win)
    crash(win)
    await flushErrorPageDeferredLoad()
    expect(crashPageCalls(win)).toHaveLength(2)
  })

  it("clean-exit（正常退出路径）：不写登记清单、不进错误页", async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-clean')
    crash(win, 'clean-exit', 0)
    // 早退：无详情落盘、无登记清单行、无错误页（prod 形态全程无 loadURL；延拍出队亦无加载）
    await flushErrorPageDeferredLoad()
    expect(mainLoggerStubs.error).not.toHaveBeenCalled()
    expect(crashLogAppend).not.toHaveBeenCalled()
    expect(win.loadURL).not.toHaveBeenCalled()
    expect(crashPageCalls(win)).toHaveLength(0)
  })

  it('手动重试导航回应用源：记 info 日志 + 登记清单 recovered 行；错误页自身加载不记', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-retry')
    crash(win)
    await flushErrorPageDeferredLoad()
    expect(crashPageCalls(win)).toHaveLength(1)
    const baselineCrashLogCalls = crashLogAppend.mock.calls.length
    // 错误页自身的程序化加载（file: 形态 crash.html）不是重试导航，不记 recovered
    win.webContents.emit('did-navigate', {}, `${CRASH_PAGE_PATH}?logsDir=x&retryUrl=y`)
    expect(mainLoggerStubs.info).not.toHaveBeenCalled()
    expect(crashLogAppend.mock.calls.length).toBe(baselineCrashLogCalls)
    // 用户点重试：页面发起导航回 file:// 构建产物（过 will-navigate 白名单的同一 URL 形态）
    win.webContents.emit('did-navigate', {}, `file://${APP_INDEX_HTML}?windowId=win-retry`)
    expect(mainLoggerStubs.info).toHaveBeenCalled()
    expect(crashLogAppend).toHaveBeenNthCalledWith(baselineCrashLogCalls + 1, {
      layer: 'renderer',
      event: 'recovered',
      sessionId: null,
      reason: 'manual-retry',
    })
    // 重试导航监听一次性：再次导航不再重复记
    mainLoggerStubs.info.mockClear()
    win.webContents.emit('did-navigate', {}, `file://${APP_INDEX_HTML}?windowId=win-retry`)
    expect(mainLoggerStubs.info).not.toHaveBeenCalled()
    expect(crashLogAppend.mock.calls.length).toBe(baselineCrashLogCalls + 1)
  })
})

describe('window-factory 崩溃链纯函数', () => {
  beforeEach(() => {
    vi.resetModules()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
  })

  it('buildAppQuery：windowId 必带、sessionId 按需合并（初始加载共用构造）', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    expect(factory.buildAppQuery('w1').get('windowId')).toBe('w1')
    const withSession = factory.buildAppQuery('w1', 's1')
    expect(withSession.get('sessionId')).toBe('s1')
    const noSession = factory.buildAppQuery('w1')
    expect(noSession.has('sessionId')).toBe(false)
  })

  it('crash.html（真实文件）：显式失败文案 + query 驱动的 logsDir/retryUrl 读取 + 重试按钮', async () => {
    const html = readCrashPageHtml()
    expect(html).toContain('应用界面发生崩溃，点击重试恢复；若反复出现，请重启应用。')
    expect(html).toContain('诊断日志位于')
    expect(html).toContain('>重试</button>')
    // query 机制：retryUrl/logsDir 从 location.search 读取（模板替换机制已退役）
    expect(html).toContain("params.get('retryUrl')")
    expect(html).toContain("params.get('logsDir')")
    expect(html).toContain('window.location.href = retryUrl')
    // 无任何模板替换点残留（{{...}} 形态已退役）
    expect(html).not.toContain('{{LOGS_DIR}}')
    expect(html).not.toContain('{{RETRY_URL}}')
    // 无 innerHTML（logsDir 注入只走 textContent，天然免标记注入）
    expect(html).not.toContain('innerHTML')
    // 重试目标协议白名单（防御纵深：javascript:/data: 等不构成合法重试目标）
    expect(html).toContain('/^(https?|file):/i')
  })
})
