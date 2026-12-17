/**
 * window-factory render-process-gone 崩溃处理单测（ADR-0122：失败显式上报）。
 *
 * [HISTORICAL] 原 u3-renderer-recovery「60s 滑窗 ≤3 次自动 reload + 熔断转静态页」
 * 已删（ADR-0122：自动重试属无效防御）。现行语义：一次崩溃即加载静态错误页，
 * 手动重试是唯一恢复通道。
 *
 * 覆盖（验收：详情落盘 + 崩溃登记清单 + 一次崩溃即静态错误页 + 手动重试日志）：
 * - 详情落盘：main-logger（mock）收到含 windowId/reason/exitCode/detectedAt 的结构化 meta
 * - 显式失败：首次崩溃即 crash.html 静态错误页（logsDir/retryUrl 注入断言）+ 登记清单行
 * - 加载延拍（fix-taiji-crash F3 / Stage 0）：render-process-gone 回调返回当下，取证
 *   （mainLogger.error/warn + 登记清单 crash/error-page-entered）已同步落盘而
 *   loadFile/loadURL 未发起；下一事件循环轮次（setImmediate 出队）才发起加载；
 *   延拍窗口内窗口被销毁则加载安全跳过零抛错（isDestroyed 守卫）
 * - 重试导航回应用源记日志；destroyed 窗口只落盘不加载；clean-exit 不进错误页
 *
 * electron mock 捕获 BrowserWindow 实例（logs/__tests__/renderer-log-handler.test.ts 与
 * test/privileged-handlers.test.ts 同款形态）；main-logger mock 断言结构化行（不触真实
 * 文件系统）。纯逻辑零 fs 写。
 * 运行：cd apps/electron/main && npx vitest run test/window-factory-crash-recovery.test.ts
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

// 冷启动预热（慢用例门禁）：首用例内动态 import 承担 window-factory 全依赖链的首次
// transform 会把秒级编译记进用例计时（实测 2.8-2.9s）。beforeAll（suite 级 hook，耗时
// 不计入用例 duration）先完整 import 一遍，用例内 vi.resetModules() 后的重 import 命中
// 已热的 transform 缓存回到毫秒级；模块执行缓存仍随 resetModules 清空，单例隔离语义
// 不变。放 beforeAll 而非文件顶层：vi.mock 工厂 hoisted 但其引用的 Fake* 类此时未求值，
// 顶层 import 会 TDZ 崩（实测 Cannot access 'FakeBrowserWindow' before initialization）。
beforeAll(async () => {
  await import("../window/window-factory.js")
})
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── electron mock（外层稳定引用）──────────────────

interface FakeListener {
  fn: (...args: unknown[]) => void
  once: boolean
}

/** webContents 桩：捕获事件监听，测试经 emit 驱动崩溃事件。 */
class FakeWebContents {
  listeners = new Map<string, FakeListener[]>()
  /** webContents id（main 侧取证上下文表键；真实 Electron 为稳定数字） */
  id = 7
  openDevTools = vi.fn()
  send = vi.fn()
  setWindowOpenHandler = vi.fn()
  /** 渲染进程 OS pid（F3 崩溃行 webContentsProcessId / .ips 匹配判据取值） */
  getOSProcessId = vi.fn(() => 4242)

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
  show = vi.fn()
  showInactive = vi.fn()
  // darwin-only API：window-factory mac 分支常态隐藏系统窗口按钮（分歧登记 1.3）
  setWindowButtonVisibility = vi.fn()

  constructor() {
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
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event) ?? []
    for (const l of [...list]) {
      if (l.once) this.listeners.set(event, (this.listeners.get(event) ?? []).filter((x) => x !== l))
      l.fn(...args)
    }
  }
}

const electronStubs = {
  getAppPath: vi.fn(() => '/fake/app/root'),
  openExternal: vi.fn(() => Promise.resolve()),
}

vi.mock('electron', () => ({
  app: { getAppPath: electronStubs.getAppPath, isPackaged: false },
  BrowserWindow: FakeBrowserWindow,
  shell: { openExternal: electronStubs.openExternal },
  // 非 mac 分支取主屏工作区算默认尺寸（mac 跑测不触达，为 CI linux 跑测补跨平台 mock）
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
}))

// existsSync 桩（错误页文件候选解析）：恒 true = 两个候选路径都可用，让 loadFile 分支
// 在 fake appPath 下确定性行为；其余 fs 透传（crash.html 内容断言用真实 readFileSync）
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync: vi.fn(() => true) }
})

// ── main-logger mock（u5a writer 的 API 面；断言结构化 meta，不触文件系统）──

const mainLoggerStubs = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

vi.mock('../logs/main-logger.js', () => ({ mainLogger: mainLoggerStubs }))

// 登记清单断言范围：捕获 append 调用；未 init 的真实单例 append 本就是 no-op，
// mock 形态与 window-factory-crash-journal.test.ts 同款，不改变既有用例行为
const crashJournalAppend = vi.hoisted(() => vi.fn())
vi.mock('../logs/crash-journal.js', () => ({
  crashJournal: { append: crashJournalAppend },
  initCrashJournal: vi.fn(),
  getCrashJournalDir: vi.fn(() => '/tmp/taiji-test/crashes'),
}))

// 取证注解 mock（F3）：.ips 查找涉及真实 fs（~/Library/Logs/DiagnosticReports），
// 窗口工厂单测必须密封（hermetic）；exitCodeHint 映射简桩，专测在 annotations 自身单测
const annotationsStubs = vi.hoisted(() => ({
  describeExitCodeHint: (code: number | null | undefined): string | null => (code === 5 ? 'hint-sigtrap' : null),
  findLatestSystemReport: vi.fn(() => null),
}))
vi.mock('../diagnostics/crash-forensics-annotations.js', () => ({
  describeExitCodeHint: annotationsStubs.describeExitCodeHint,
  findLatestSystemReport: annotationsStubs.findLatestSystemReport,
}))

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

/** 动态 import 拿当前模块实例。 */
async function loadFactory() {
  return await import('../window/window-factory.js')
}

interface FactoryModule {
  createWindow: (
    options: { windowId?: string; sessionId?: string } | undefined,
    deps: { isDev: boolean; generateId: () => string },
  ) => Promise<{ win: FakeBrowserWindow; windowId: string }>
  buildAppQuery: (windowId: string, sessionId?: string) => URLSearchParams
  VITE_DEV_URL: string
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

describe('window-factory render-process-gone：详情落盘', () => {
  beforeEach(() => {
    vi.resetModules()
    FakeBrowserWindow.instances.length = 0
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    for (const fn of Object.values(electronStubs)) fn.mockClear()
    crashJournalAppend.mockClear()
    annotationsStubs.findLatestSystemReport.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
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
    // 登记清单 crash 行同字段（mainLogger meta 与 journal 行字段同步）
    expect(crashJournalAppend).toHaveBeenNthCalledWith(1, {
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
    crashJournalAppend.mockClear()
    annotationsStubs.findLatestSystemReport.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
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
    expect(crashJournalAppend).toHaveBeenCalledTimes(2)
    expect(crashJournalAppend).toHaveBeenNthCalledWith(1, {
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
    expect(crashJournalAppend).toHaveBeenNthCalledWith(2, {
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
    expect(crashJournalAppend).toHaveBeenCalledTimes(2)
    expect(crashJournalAppend).toHaveBeenNthCalledWith(2, {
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
    expect(crashJournalAppend).toHaveBeenCalledTimes(2)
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
    expect(crashJournalAppend).not.toHaveBeenCalled()
    expect(win.loadURL).not.toHaveBeenCalled()
    expect(crashPageCalls(win)).toHaveLength(0)
  })

  it('手动重试导航回应用源：记 info 日志 + 登记清单 recovered 行；错误页自身加载不记', async () => {
    const factory = (await loadFactory()) as unknown as FactoryModule
    const win = await createProdWindow(factory, 'win-retry')
    crash(win)
    await flushErrorPageDeferredLoad()
    expect(crashPageCalls(win)).toHaveLength(1)
    const baselineJournalCalls = crashJournalAppend.mock.calls.length
    // 错误页自身的程序化加载（file: 形态 crash.html）不是重试导航，不记 recovered
    win.webContents.emit('did-navigate', {}, `${CRASH_PAGE_PATH}?logsDir=x&retryUrl=y`)
    expect(mainLoggerStubs.info).not.toHaveBeenCalled()
    expect(crashJournalAppend.mock.calls.length).toBe(baselineJournalCalls)
    // 用户点重试：页面发起导航回 file:// 构建产物（过 will-navigate 白名单的同一 URL 形态）
    win.webContents.emit('did-navigate', {}, `file://${APP_INDEX_HTML}?windowId=win-retry`)
    expect(mainLoggerStubs.info).toHaveBeenCalled()
    expect(crashJournalAppend).toHaveBeenNthCalledWith(baselineJournalCalls + 1, {
      layer: 'renderer',
      event: 'recovered',
      sessionId: null,
      reason: 'manual-retry',
    })
    // 重试导航监听一次性：再次导航不再重复记
    mainLoggerStubs.info.mockClear()
    win.webContents.emit('did-navigate', {}, `file://${APP_INDEX_HTML}?windowId=win-retry`)
    expect(mainLoggerStubs.info).not.toHaveBeenCalled()
    expect(crashJournalAppend.mock.calls.length).toBe(baselineJournalCalls + 1)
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
