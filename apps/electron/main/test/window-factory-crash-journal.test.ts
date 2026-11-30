/**
 * window-factory render-process-gone 崩溃登记清单接线单测（crash-forensics-and-watchdog
 * §3.3 D1 renderer 行，实施计划 u1f）。
 *
 * 覆盖（验收：render-process-gone oom 与普通 crash reason 可区分）：
 * - 崩溃 → crash 行，reason 透传 Electron 枚举（'oom' 与 'crashed' 在登记清单可区分）
 *   [ADR-0122] 原 reload/熔断(circuit-breaker) 事件随自动 reload 熔断链删除
 * - destroyed 窗口 → 无登记清单行（错误页链在 isDestroyed 检查后，登记清单挂同检查之后）
 * - webContents 'unresponsive' → unresponsive/renderer-unresponsive 行（D1 renderer 行
 *   第三事件）：同一次持续卡死防重复记行，responsive 恢复复位后卡死↔恢复循环各记一行
 *
 * electron mock / FakeBrowserWindow 形态复刻 test/window-factory-crash-recovery.test.ts；
 * crash-journal mock 捕获 append 调用（真实现 fs 面由 logs/__tests__/crash-journal.test.ts
 * 覆盖）。纯逻辑零 fs 写。
 * 运行：cd apps/electron/main && npx vitest run test/window-factory-crash-journal.test.ts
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

// ── electron mock（形态复刻 window-factory-crash-recovery.test.ts）────────────

interface FakeListener {
  fn: (...args: unknown[]) => void
  once: boolean
}

class FakeWebContents {
  /** window-factory 创建作用域捕获 webContents.id（closed 后不可回访），fake 对齐真实形态 */
  readonly id = 7
  listeners = new Map<string, FakeListener[]>()
  openDevTools = vi.fn()
  send = vi.fn()
  setWindowOpenHandler = vi.fn()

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
  loadURL = vi.fn((_url: string) => Promise.resolve())
  loadFile = vi.fn(() => Promise.resolve())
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

vi.mock('electron', () => ({
  app: { getAppPath: vi.fn(() => '/fake/app/root'), isPackaged: false },
  BrowserWindow: FakeBrowserWindow,
  shell: { openExternal: vi.fn(() => Promise.resolve()) },
  // 非 mac 分支取主屏工作区算默认尺寸（mac 跑测不触达，为 CI linux 跑测补跨平台 mock）
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) },
}))

const mainLoggerStubs = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}
vi.mock('../logs/main-logger.js', () => ({ mainLogger: mainLoggerStubs }))

// 登记清单断言范围：捕获 append 调用（接线单测只断言「写了什么行」，不触文件系统）
const crashJournalAppend = vi.hoisted(() => vi.fn())
vi.mock('../logs/crash-journal.js', () => ({
  crashJournal: { append: crashJournalAppend },
  initCrashJournal: vi.fn(),
  getCrashJournalDir: vi.fn(() => '/tmp/taiji-test/crashes'),
}))

// ── 夹具 ───────────────────────────────────────────────────────────

const FAKE_DATA_DIR = '/tmp/taiji-crash-journal-test-data'

interface FactoryModule {
  createWindow: (
    options: { windowId?: string; sessionId?: string } | undefined,
    deps: { isDev: boolean; generateId: () => string },
  ) => Promise<{ win: FakeBrowserWindow; windowId: string }>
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

/** 登记清单 append 的全部事件行（断言辅助） */
function journalEvents(): Array<Record<string, unknown>> {
  return crashJournalAppend.mock.calls.map((c) => c[0] as Record<string, unknown>)
}

/** crash 行全字段（fix-renderer-crash-recovery F3：FakeWebContents 无 getProcessId → pid null，注册表无登记 → 其余 null） */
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

describe('render-process-gone 登记清单接线（crash-forensics D1 renderer 行）', () => {
  beforeEach(() => {
    vi.resetModules()
    FakeBrowserWindow.instances.length = 0
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    crashJournalAppend.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
  })

  it('首崩 reason=oom → crash 行（renderer OOM 与普通崩溃在登记清单可区分，评估器 #9/#10 数据源）+ error-page-entered 行', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-oom')
    crash(win, 'oom')
    expect(journalEvents()).toEqual([crashRow('oom'), errorPageRow])
  })

  it('首崩 reason=crashed → crash 行 reason=crashed（与 oom 行 reason 可区分）', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-crashed')
    crash(win, 'crashed')
    expect(journalEvents()).toEqual([crashRow('crashed'), errorPageRow])
    expect(journalEvents()[0].reason).not.toBe('oom')
  })

  it('再次崩溃 → 逐次 crash 行（每次崩溃独立显式上报，无熔断状态）', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-breaker')
    crash(win, 'oom')
    crash(win, 'oom')
    const events = journalEvents()
    expect(events).toEqual([crashRow('oom'), errorPageRow, crashRow('oom'), errorPageRow])
  })

  it('sessionId 三行同源：registry 命中的活跃 session 贯穿 crash + error-page-entered 行（非窗口初始 session 缺省）', async () => {
    const factory = await loadFactory()
    const { noteRendererSessionId } = await import('../diagnostics/renderer-forensics-registry.js')
    const win = await createProdWindow(factory, 'win-sid')
    noteRendererSessionId(win.webContents.id, 'sid-active')
    crash(win, 'oom')
    const events = journalEvents()
    expect(events[0]).toEqual({ ...crashRow('oom'), sessionId: 'sid-active' })
    expect(events[1]).toEqual({ ...errorPageRow, sessionId: 'sid-active' })
  })

  it('destroyed 窗口 → 无登记清单行（恢复链与登记清单同在 isDestroyed 检查之后）', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-dead')
    win.isDestroyed.mockReturnValue(true)
    crash(win)
    expect(crashJournalAppend).not.toHaveBeenCalled()
  })
})

describe('webContents unresponsive 登记清单接线（crash-forensics D1 renderer 行第三事件）', () => {
  beforeEach(() => {
    vi.resetModules()
    FakeBrowserWindow.instances.length = 0
    for (const fn of Object.values(mainLoggerStubs)) fn.mockClear()
    crashJournalAppend.mockClear()
    process.env.TAIJI_AGENT_DATA_DIR = FAKE_DATA_DIR
    delete process.env.TAIJI_E2E
  })

  it('unresponsive 触发 → unresponsive/renderer-unresponsive 行；同一次持续卡死重复触发不重复记行', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-hang')
    win.webContents.emit('unresponsive')
    win.webContents.emit('unresponsive') // 同一次卡死期内再次触发（无 responsive 复位）
    expect(journalEvents()).toEqual([
      { layer: 'renderer', event: 'unresponsive', reason: 'renderer-unresponsive' },
    ])
  })

  it('responsive（恢复）复位标记：卡死↔恢复循环每次各记一行', async () => {
    const factory = await loadFactory()
    const win = await createProdWindow(factory, 'win-cycle')
    win.webContents.emit('unresponsive')
    win.webContents.emit('responsive')
    win.webContents.emit('unresponsive')
    expect(journalEvents()).toEqual([
      { layer: 'renderer', event: 'unresponsive', reason: 'renderer-unresponsive' },
      { layer: 'renderer', event: 'unresponsive', reason: 'renderer-unresponsive' },
    ])
  })
})
