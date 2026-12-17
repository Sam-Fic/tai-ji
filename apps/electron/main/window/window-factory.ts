/**
 * 窗口工厂。
 *
 * 对应 spec §4.2 M2/M3：WindowManager 不直接创建 BrowserWindow，
 * 创建职责由此模块承担。含 dev 模式 Vite 就绪单次探测。
 *
 * [HISTORICAL] 不变量：
 * - dev 模式 waitForVite 单次探测（解决 concurrently 下 Electron 比 Vite 先启动白屏——
 *   未就绪即显式报错，[HISTORICAL] 原 30s/300ms 轮询等待已删）
 * - preload 路径：dist/preload/preload.cjs（electron-builder files 白名单对应）
 * - contextIsolation: true / nodeIntegration: false（Electron 安全默认）
 * - windowId 注入到 URL query，renderer 读取后用于注册到 WindowManager
 * - D2b 导航拦截：will-navigate 拒绝非应用自身源 + setWindowOpenHandler 默认 deny
 *   （integrity-hardening §3.2；防 XSS 经整页导航/新窗口接管 electronAPI）
 * - renderer 崩溃显式失败（ADR-0122）：render-process-gone 详情
 *   经 main-logger 落盘 + 崩溃登记清单 + 一次崩溃即静态错误页（重试按钮导航回应用源；
 *   [HISTORICAL] 原 60s 滑窗 ≤3 次自动 reload 熔断已删）
 *
 * 依赖方向：window-factory → electron + input-validators + main/interfaces（type-only）
 *   + logs/main-logger（render-process-gone 详情落盘，u3）+ logs/crash-journal（renderer
 *   事件登记清单，crash-forensics D1）
 *   + logs/renderer-console-handler（console-message 落盘监听，renderer-console-persist U2）
 */
import path from 'node:path'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, screen, shell } from 'electron'
import type { WindowOptions } from '../interfaces.js'
import { isAllowedAppNavigation, isValidExternalUrl } from '../gateway/input-validators.js'
import { mainLogger } from '../logs/main-logger.js'
import { crashJournal } from '../logs/crash-journal.js'
import { handleRendererConsoleMessage, isRendererConsoleDisabled } from '../logs/renderer-console-handler.js'
import { getDataDir } from '@taiji/shared/paths'
import { SHORTCUT } from '@taiji/shared'
import { isTerminalFocused } from './terminal-focus.js'
import {
  noteRendererProcessForWebContents,
  readLastKnownRendererPid,
  readLastRendererHeapSample,
  readLastRendererSessionId,
  readRendererProcUptimeMs,
  forgetWebContents,
} from '../diagnostics/renderer-forensics-registry.js'
import { describeExitCodeHint, findLatestSystemReport } from '../diagnostics/crash-forensics-annotations.js'
import {
  createMainWindowStatePersistence,
  pickInitialSize,
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH,
  type WindowState,
  type WindowStatePersistence,
} from './window-state.js'

/** Dev 模式 Vite URL（TAIJI_VITE_DEV_URL 可覆盖：多 worktree 并行 dev 时错开端口，如 1421）。
 *  注意：本常量同时是 will-navigate 导航白名单的 devOrigin（createWindow 内
 *  isAllowedAppNavigation 调用）——覆盖后导航白名单同步接受覆盖源（行为正确：应用实际
 *  从哪个端口加载就应放行哪个）；prod 下仅 loadFile，该覆盖无生效路径。 */
export const VITE_DEV_URL = process.env.TAIJI_VITE_DEV_URL ?? 'http://localhost:1420'

// ── renderer 崩溃显式失败（ADR-0122）────
// [HISTORICAL] 原 D2-③/u3-renderer-recovery「60s 滑窗 ≤3 次自动 reload + 熔断」已删
// （ADR-0122：自动重试属无效防御）。render-process-gone 现为一次崩溃即加载静态错误页
// （失败显式上报 + 用户手动重试），详情与登记清单照常落盘。

/**
 * 构造应用窗口 URL 的 query（windowId 必带；sessionId 按需）。
 * dev loadURL 与 prod/E2E loadFile 共用同一构造（loadFile 侧经 Object.fromEntries
 * 转 Record 形态），保证两条形态 query 字段一致。
 */
export function buildAppQuery(windowId: string, sessionId?: string): URLSearchParams {
  const params = new URLSearchParams({ windowId })
  if (sessionId) params.set('sessionId', sessionId)
  return params
}

/**
 * 静态错误页（crash.html）路径与 query（fix-renderer-crash-recovery F1）。
 *
 * [HISTORICAL] 原 buildStaticErrorPageHtml 内联 HTML + data: URL 加载已退役：data: URL
 * 是 opaque origin，页面 JS `location.href = file://…` 的重试导航被 Blink 发起方源检查
 * 拦截（Chromium「Not allowed to load local resource」，Electron 层收不到任何事件，
 * will-navigate 放行无效）——prod 崩溃后重试按钮全部失效、界面死锁。现行形态：
 * crash.html 是 packages/renderer/public/ 下的静态文件（vite 拷入 renderer/dist，
 * electron-builder files 已含该目录，零打包白名单改动），各形态均经 loadFile 从
 * file: 静态文件加载（候选解析见 pickExistingCrashPageFile：prod/E2E 用产物、dev 用
 * 源文件）——dev 不走 vite http 伺服，因向 http URL 发起 loadURL 会撞 Chromium 内部
 * CHECK（SIGTRAP 杀 main，2026-11-30 真机实测）；且崩溃同拍发起 file: 加载同样撞
 * CHECK（Electron Framework + 0x20b9b14 三次同址，见 showStaticErrorPage 延拍说明），
 * 错误页加载一律延拍一拍。
 * 页面与重试目标同属应用源，同源导航放行，重试链路成立。
 * logsDir / retryUrl 经 query 传入，页面 JS 从 location.search 读取（见 crash.html）。
 */
/** 错误页在构建产物内的相对路径（packages/renderer/public/crash.html → renderer/dist/crash.html）。 */
const CRASH_PAGE_RELATIVE_PATH = path.join('renderer', 'dist', 'crash.html')

/** 错误页 query：logsDir（诊断日志目录，展示用）+ retryUrl（重试目标）。 */
function buildErrorPageQuery(logsDir: string, retryUrl: string): Record<string, string> {
  return { logsDir, retryUrl }
}

/** 错误页自身 URL 的识别片段（did-navigate 监听区分「错误页自身加载」与「重试导航」）。 */
const CRASH_PAGE_URL_MARK = '/crash.html'

/**
 * 极端兑底错误页（两候选文件全缺失）：纯文本 data: 提示，静态常量无插值（无注入面）。
 * 兑底场景无重试按钮（指引重启）；data: 同拍加载安全（见 showStaticErrorPage 注）。
 */
const CRASH_FALLBACK_DATA_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(
  'TaiJi 界面进程已崩溃，请重启应用。（错误页静态文件缺失，请完整重装或反馈维护者）',
)}`

/**
 * 静态错误页文件候选解析：首个真实存在的 file: 路径。
 *
 * - prod / E2E：构建产物 renderer/dist/crash.html（打包内必在，loadFile 走 asar）。
 * - dev：优先 monorepo 源文件 packages/renderer/public/crash.html（始终最新、随检出存在），
 *   已构建产物兜底；dev 不再从 vite dev server 伺服（崩溃同拍 http loadURL 的上游
 *   竞态见 showStaticErrorPage 注释），除非两处都不存在（极端兑底分支）。
 *
 * 全部缺失返回 null（调用方走 vite 兑底分支）。纯 fs 存在性检查（一次 existsSync/候选），
 * 非轮询非时间窗（ADR-0190）。
 */
function pickExistingCrashPageFile(isE2E: boolean, isDev: boolean): string | null {
  const distPage = path.join(app.getAppPath(), CRASH_PAGE_RELATIVE_PATH)
  const candidates = isE2E || !isDev
    ? [distPage]
    // dev：appPath = apps/electron，monorepo 根 = appPath/../..（相对推导，禁硬编码绝对路径）
    : [path.resolve(app.getAppPath(), '..', '..', 'packages', 'renderer', 'public', 'crash.html'), distPage]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

/**
 * Vite dev server 就绪单次探测（dev 白屏防护失败显式化保留）。
 * 解决 concurrently 下 Electron 比 Vite 先启动导致白屏——未就绪即显式报错，
 * 不做轮询等待（时间机制删除裁决）；幽灵窗口清理由调用方 catch 承接。
 *
 * @param url Vite 地址
 * @throws Vite 不可达或非 2xx 响应时抛 Error
 */
export async function waitForVite(url: string): Promise<void> {
  let res: Response
  try {
    res = await fetch(url)
  } catch (e) {
    throw new Error(
      `Vite dev server at ${url} is not reachable: ${e instanceof Error ? e.message : String(e)}; start vite first`,
    )
  }
  if (!res.ok) {
    throw new Error(`Vite dev server at ${url} responded HTTP ${res.status}`)
  }
}

/**
 * 按运行形态加载窗口内容（E2E / dev / prod 三分支），任一步失败时 destroy 已创建的窗口。
 *
 * E2E 是一类部署形态（已构建产物 + mock 注入），架构正确归位是独立分支而非 hack isDev：
 *   - 跳过 Vite dev server 探测（E2E 不起 dev server，否则 waitForVite 显式报错）
 *   - 加载构建产物 index.html（与 prod 同源，验证真实渲染链路）
 *   - mock 数据由 renderer 侧 import.meta.env.VITE_E2E 注入（main 不参与）
 */
async function loadWindowContent(
  win: BrowserWindow,
  windowId: string,
  options: WindowOptions | undefined,
  deps: { isDev: boolean },
): Promise<void> {
  const isE2E = process.env.TAIJI_E2E === '1'
  try {
    if (!isE2E && deps.isDev) {
      // W7 幽灵窗口清理：BrowserWindow 已在 show:false 状态下创建，若 Vite dev server
      // 未就绪（waitForVite 抛错），必须 destroy 已创建的窗口，否则泄漏一个隐藏窗口。
      await waitForVite(VITE_DEV_URL)
      win.loadURL(`${VITE_DEV_URL}?${buildAppQuery(windowId, options?.sessionId).toString()}`)
      // DevTools 默认关闭：需要时显式 TAIJI_DEVTOOLS=1 npm run dev 打开
      if (process.env.TAIJI_DEVTOOLS === '1') {
        win.webContents.openDevTools()
      }
    } else {
      // E2E 与 prod 共用：加载构建产物（E2E 仅跳过 dev server 轮询，见函数 docstring）
      win.loadFile(path.join(app.getAppPath(), 'renderer/dist/index.html'), {
        query: Object.fromEntries(buildAppQuery(windowId, options?.sessionId)),
      })
    }
  } catch (err) {
    // W7 E3 幽灵窗口清理：waitForVite 失败或加载阶段抛错时，destroy 已创建的 BrowserWindow，
    // 避免泄漏隐藏窗口（show:false 的窗口用户感知不到，资源却已占用）。
    if (!win.isDestroyed()) {
      win.destroy()
    }
    throw err
  }
}

/**
 * 展示静态错误页（ADR-0122：渲染进程崩溃一次即显式失败）+ 挂手动重试导航监听。
 *
 * 错误页 = crash.html 静态文件，各形态均走 loadFile（file: 源，选型与 data: URL 退役
 * 理由见 CRASH_PAGE_RELATIVE_PATH 注释块）：logsDir 从 getDataDir() 动态推导（与
 * main-logger 的 logs 目录同一推导，禁止硬编码）。文件候选按运行形态分流
 * （pickExistingCrashPageFile）：prod/E2E 用构建产物；dev 用 monorepo 源文件（产物兜底）。
 * 重试导航：prod/E2E file: → file:（构建产物 index.html）同源放行；dev file: → Vite
 * http（用户点击时刻距崩溃已定性，无崩溃同拍竞态），均过 will-navigate 白名单。
 * did-navigate 监听确认导航成功后记日志 + 登记清单 recovered 行（用户手动重试是唯一
 * 恢复通道，无自动重试）。
 *
 * 加载延拍（fix-taiji-crash F3 / Stage 0）：本函数在 render-process-gone 同拍被调，
 * 同拍向刚崩溃的 webContents 发起同源 file: 加载会撞 Electron 42.3.3 Chromium 内部
 * CHECK（Electron Framework + 0x20b9b14，12-03/10/12 三次同址，main 连带崩溃应用全灭）。
 * 因此取证（日志 + 登记清单 + 窗口按钮恢复）同步完成后，导航延拍至下一事件循环轮次
 * （setImmediate——执行次序边界非定时器，ADR-0190）发起；延拍窗口内窗口被销毁则
 * isDestroyed 守卫跳过，零外抛。
 */
// 错误页态窗口集：renderer 已死、自绘 chrome 不可用——mac 恢复系统窗口按钮兜底
// （branch-review must-fix：setWindowButtonVisibility(false) 后错误页失去全部窗口控制），
// ⌘W 等按键放行默认菜单行为（role:close 关窗）而非转发给已死 renderer。
const errorPageWindows = new WeakSet<BrowserWindow>()

function showStaticErrorPage(
  win: BrowserWindow,
  windowId: string,
  sessionId: string | null,
  isDev: boolean,
): void {
  // sessionId 语义 = 崩溃行确认的活跃 session（registry 命中优先、窗口初始 session 兑底），
  // 与 crash 行同源——三行链（crash → error-page-entered → recovered）按 sessionId 关联，
  // 双源（此处取窗口初始 session）会把切过 session 的窗口链条拆成两段
  const logsDir = path.join(getDataDir(), 'logs')
  const retryUrl = buildRetryUrl(windowId, sessionId, isDev)
  mainLogger.warn('[window] renderer crashed, showing static error page (manual retry required)', {
    windowId,
    logsDir,
  })
  errorPageWindows.add(win)
  if (process.platform === 'darwin') win.setWindowButtonVisibility(true)

  // 崩溃登记：错误页进入（事件链「crash → error-page-entered → (用户点重试) recovered」
  // 在 main.jsonl 单文件内回答「崩了 / 停了多久 / 怎么恢复」，fix-renderer-crash-recovery F2）
  crashJournal.append({ layer: 'renderer', event: 'error-page-entered', sessionId, reason: null })

  const isE2E = process.env.TAIJI_E2E === '1'
  const query = buildErrorPageQuery(logsDir, retryUrl)
  const crashPageFile = pickExistingCrashPageFile(isE2E, isDev)
  // 延拍窗口（setImmediate 回调）：只含导航发起这一件事。取证已在上文同步完成；
  // isDestroyed 守卫覆盖「回调返回后、延拍执行前窗口被销毁」的竞态，安全跳过零外抛。
  if (crashPageFile) {
    // 静态文件形态（file: 源；与重试目标同属应用源，重试导航同源放行）。
    // dev 也走 file: 非 vite http——向 http URL 发起 loadURL 会撞 Chromium 内部 CHECK
    // （SIGTRAP 杀 main，2026-11-30 真机实测）。
    setImmediate(() => {
      if (win.isDestroyed()) return
      void win
        .loadFile(crashPageFile, { query })
        .catch((err: unknown) => {
          mainLogger.warn('[window] failed to load static error page file', {
            windowId,
            error: err instanceof Error ? err.message : String(err),
          })
        })
    })
  } else {
    // 极端兑底（两个候选文件全缺失——常规检出不可达，prod 形态即产物损坏）：
    // **不向 http URL 加载**——向刚崩溃的窗口发起 http loadURL 会撞 Chromium 内部
    // CHECK（SIGTRAP 杀 main，见上注），错误页链自身把 main 杀掉比白屏严重得多。
    // 退化为一页纯文本 data: 提示（同样延拍；兑底场景无重试按钮，指引重启）。
    // 失败只 warn 留痕，无任何自动重试（ADR-0122）。
    setImmediate(() => {
      if (win.isDestroyed()) return
      void win
        .loadURL(CRASH_FALLBACK_DATA_URL)
        .catch((err: unknown) => {
          mainLogger.warn('[window] failed to load fallback data-url error page', {
            windowId,
            error: err instanceof Error ? err.message : String(err),
          })
        })
    })
  }

  const onDidNavigate = (_e: unknown, url: string): void => {
    // 错误页自身的程序化加载（file: 静态页含 /crash.html 标记；兑底 data: 页以 data: 前缀
    // 识别——main 侧唯一 data: 加载点）非重试导航
    if (url.includes(CRASH_PAGE_URL_MARK) || url.startsWith('data:')) return
    // 重试导航 = renderer 恢复，回自绘 chrome 接管（mac 系统按钮重新隐藏）
    errorPageWindows.delete(win)
    if (process.platform === 'darwin') win.setWindowButtonVisibility(false)
    crashJournal.append({
      layer: 'renderer',
      event: 'recovered',
      sessionId,
      reason: 'manual-retry',
    })
    mainLogger.info('[window] renderer recovery manual retry accepted', { windowId, url })
    win.webContents.removeListener('did-navigate', onDidNavigate)
  }
  // 单次语义假设：监听在重试导航成功后移除；若错误页自身进程再崩（静态 crash.html 无
  // 内存增长点，近乎不可达），旧监听未移除会致 recovered 行重复——评估器计数 +1 可接受，
  // 不为不可达路径加防护（ADR-0122 不加防御性复杂度）
  win.webContents.on('did-navigate', onDidNavigate)
}

/**
 * 渲染进程崩溃取证行组装（fix-renderer-crash-recovery F3 字段补全；从 render-process-gone
 * 回调拆出的命名函数——回调节本身只剩分派，复杂度门禁可读）。
 *
 * windowId/reason/exitCode/detectedAt 既有四字段之外补——崩溃时活跃 session（renderer-log /
 * heap-sample 两条入站通道登记的最近上报，进程死后 main 侧唯一的在场事实；registry 未命中
 * 才兑底窗口初始 options.sessionId）、渲染进程 OS pid 与存活时长、退出码语义提示（提示非
 * 诊断）、macOS .ips 指针（单次查找）、崩溃前最近一拍堆采样。
 */
function buildRendererCrashForensics(
  windowId: string,
  webContentsId: number,
  win: BrowserWindow,
  options: WindowOptions | undefined,
  details: Electron.RenderProcessGoneDetails | undefined,
) {
  // OS pid：崩溃后 getOSProcessId() 返 0，优先回查加载完成时登记的在场 pid
  const webContentsProcessId = readLastKnownRendererPid(webContentsId) ?? safeGetProcessId(win.webContents)
  return {
    windowId,
    sessionId: readLastRendererSessionId(webContentsId) ?? options?.sessionId ?? null,
    reason: details?.reason ?? null,
    exitCode: details?.exitCode ?? null,
    webContentsProcessId,
    rendererProcUptimeMs: readRendererProcUptimeMs(webContentsId),
    exitCodeHint: describeExitCodeHint(details?.exitCode),
    systemReport: findLatestSystemReport(webContentsProcessId),
    lastHeapSample: readLastRendererHeapSample(webContentsId),
    detectedAt: new Date().toISOString(),
  }
}

/**
 * webContents 渲染进程的 **OS pid**（崩溃行 webContentsProcessId / .ips 查找判据用；
 * 注意 getProcessId() 返回的是 Chromium 内部 child-process id，非 OS pid，不可用于
 * DiagnosticReports 匹配）。进程已死 / webContents 销毁竞态下访问可抛，败者 null
 * （「不知道 ≠ 没打点」）。
 */
function safeGetProcessId(wc: Electron.WebContents): number | null {
  try {
    const pid = wc.getOSProcessId()
    // pid > 0 与 registry 同判据：崩溃后 getOSProcessId() 返 0，0 是哨兵值不是事实——
    // 写进取证行会把「不知道」伪装成「pid=0」污染归因（「不知道 → null」）
    return typeof pid === 'number' && Number.isFinite(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** 重试目标的 URL（dev: Vite 源；prod/E2E: file:// 构建产物），均过 isAllowedAppNavigation 白名单。 */
/** ⌘W / Ctrl+W 关窗（窗口级，非 globalShortcut 系统级） */
const isCloseShortcut = (key: string, mod: boolean): boolean => key === 'w' && mod
/** ⌃` 底抽屉开关：Control+Backquote 严格匹配（无 shift/alt/meta 附加，跨平台一致） */
const isBottomDrawerShortcut = (input: Electron.Input): boolean =>
  input.key === '`' && input.control && !input.meta && !input.alt && !input.shift
/** ADR-0200 接管清单：reload / zoom / 全系 accelerator 统一吞掉（防误触毁会话状态） */
const isReloadZoomTakeover = (key: string, mod: boolean): boolean =>
  mod && ['r', '=', '+', '-', '0'].includes(key)
/** ⌘/Ctrl+Shift+I devtools 仅 dev 经菜单显式开启，渲染层快捷键不接管 */
const isDevtoolsShortcut = (key: string, mod: boolean, shift: boolean): boolean => mod && shift && key === 'i'

function buildRetryUrl(windowId: string, sessionId: string | null | undefined, isDev: boolean): string {
  const query = buildAppQuery(windowId, sessionId ?? undefined)
  const isE2E = process.env.TAIJI_E2E === '1'
  if (!isE2E && isDev) {
    return `${VITE_DEV_URL}?${query.toString()}`
  }
  return `${pathToFileURL(path.join(app.getAppPath(), 'renderer/dist/index.html')).href}?${query.toString()}`
}

/**
 * 创建 BrowserWindow 并加载内容（dev: Vite URL / prod: index.html）。
 *
 * @param options.windowId 指定窗口 id（不传由调用方生成）
 * @param options.sessionId 可选，携带 session 迁移
 * @param deps.isDev 是否开发模式
 * @param deps.generateId windowManager 引用（用于分配 id）
 */
export async function createWindow(
  options: WindowOptions | undefined,
  deps: { isDev: boolean; generateId: () => string },
): Promise<{ win: BrowserWindow; windowId: string }> {
  const windowId = options?.windowId ?? deps.generateId()

  // ── u-window-state §6.4（ADR-0200 全自绘档后三平台统一，原「仅非 mac」裁剪撤销）──
  // 默认尺寸按主屏工作区比例取值（62%/75%，cap 1440×960，纯函数见 window-state.ts）+
  // window-state.json 持久化恢复。全自绘档前 mac 恒 1200×800 且零持久化（重启丢尺寸
  // 是被统一掉的真实不一致，ADR-0117 语义扩展为全平台）。
  // 持久化/恢复仅主窗口（options.isMainWindow 门）：create-window IPC 迁移窗口不读
  // 不挂——window-state.json 全局单写者，last-writer-wins 互踩被结构性消除。
  const isMainWindow = options?.isMainWindow === true
  let restoredWindowState: WindowState | null = null
  let windowStatePersistence: WindowStatePersistence | null = null
  const workArea = screen.getPrimaryDisplay().workArea
  if (isMainWindow) {
    windowStatePersistence = createMainWindowStatePersistence()
    restoredWindowState = windowStatePersistence.load()
  }
  const initialSize = pickInitialSize(workArea, restoredWindowState)

  const win = new BrowserWindow({
    // 三平台统一：比例取值或 clamp 后的持久化尺寸，恢复尺寸低于最小窗口时由 minWidth/minHeight 兜底
    // （首启默认宽度下限 1000 高于此处的 minWidth 800，两个数分归 window-state.ts 注释）
    width: initialSize.width,
    height: initialSize.height,
    minWidth: WINDOW_MIN_WIDTH,
    minHeight: WINDOW_MIN_HEIGHT,
    show: false,
    title: deps.isDev ? 'TaiJi dev' : 'TaiJi',
    // 跨平台窗口装饰（ADR-0200；mac 全屏原生 reveal 用户裁决 2026-11-29，分歧登记 1.3）：
    // 窗口 chrome 常态全部由应用自理——
    //   - 红黄绿：renderer TrafficLight.vue 自绘（14px / 中心距 22px / 左缘 x8 /
    //     中心 y25 与 chrome 行严格共线；hover 显 × − ⤢ 符号；点击走窗口控制 IPC）
    //   - 拖拽条带：AsideRegion 顶部 44px drag 区，三平台渲染（替代 mac 原系统拖拽）
    //   - 圆角：接受 OS 能力——Win11 无边框窗系统默认圆角；mac titleBarStyle:'hidden'
    //     恢复系统圆角（用户批准，推翻原 frame:false 方角判定）；Linux 方角。
    //     应用内不渲染根圆角（卡片自带 12px 圆角不受影响）
    //   - 显式 roundedCorners / transparent / backgroundMaterial 配置键不加
    //     （ADR-0116 防复发：显式 true 是 no-op；transparent 统一圆角丢贴边吸附与阴影、
    //     部分 Linux 合成器失效，P0 级窗口行为风险）
    //   - 阴影：mac 系统阴影保留；win/linux Chromium 默认绘制
    // 平台分流（能力位 fullscreenReveal 的实现侧，deriveChromeCapabilities 为 renderer 契约）：
    //   mac 用 titleBarStyle:'hidden' + trafficLightPosition（保留系统窗口按钮实体，常态经
    //   setWindowButtonVisibility(false) 隐藏由自绘接管；进入全屏时切换可见——macOS 全屏鼠标
    //   到顶时系统菜单栏 + titlebar 条下拉**自带灯组**（OS 级行为，层级高于一切窗口内容，
    //   窗口内自绘必然被覆盖；frame:false 下系统按钮不存在，下拉条无灯组可显示——这是
    //   原全自绘档在 mac 全屏态的不可逾越边界）。trafficLightPosition {x:8,y:18} = 按钮区
    //   左上角，灯心 (15,25) 与自绘灯组严格同位（aside 常态位）；双击顶部 drag 区 = 系统
    //   zoom（差异登记接受）。win/linux 无系统菜单栏概念，frame:false 全自绘不变，
    //   全屏态灯组重现走 renderer 自绘触发条 + 横条下拉（fullscreenReveal='custom'）
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 8, y: 18 } }
      : { frame: false as const }),
    webPreferences: {
      preload: path.join(app.getAppPath(), 'dist/preload/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // [HISTORICAL] W16 UC-2：renderer 后台化时 chromium background timer throttling
      // 把 setTimeout 拉到 ~1s（50ms→980-1000ms 实测），mock 流式（70ms×N setTimeout 链）
      // 被拖到 20s+，采样窗口内看不到完成。agent 工作台用户发消息后切窗口是核心场景，
      // renderer 不应被节流（WS onmessage 事件驱动不受影响，但 setTimeout 基础设施会）。
      // 与 VSCode/Cursor 一致：禁用 backgroundThrottling。
      backgroundThrottling: false,
    },
  })

  // ── D2b 导航拦截（integrity-hardening §3.2）───────────────────────
  // will-navigate 拒绝非应用自身源：renderer 被注入（XSS）后 `window.location = 远程页`
  // 会让 preload 对新页面重新注入 electronAPI（拿 runtime token/port），一次性注入
  // 升级为持久接管，必须在 main 层掐断。放行集合 = vite dev server（dev）或
  // file://<appPath>（prod/E2E loadFile 自源）；in-page/hash 导航不触发本事件。
  win.webContents.on('will-navigate', (event) => {
    if (!isAllowedAppNavigation(event.url, { devOrigin: VITE_DEV_URL, fileRoot: app.getAppPath() })) {
      event.preventDefault()
      console.warn(`[window] blocked navigation to non-app origin: ${event.url}`)
    }
  })
  // window.open / target=_blank / shift+click 一律不建新窗口（默认 deny）；
  // http(s) 链接经 isValidExternalUrl（与 open-external IPC 同一道校验）转系统浏览器。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isValidExternalUrl(url)) {
      void shell.openExternal(url).catch((err) => {
        console.error('[window] openExternal for window.open failed:', err)
      })
    }
    return { action: 'deny' }
  })

  // mac 常态隐藏系统窗口按钮（分歧登记 1.3）：titleBarStyle:'hidden' 保留按钮实体，
  // 常态由自绘灯组接管（像素级视觉 + 窗口控制 IPC）；visibility 在 enter/leave-full-screen
  // 时切换（window-manager.register）——全屏鼠标到顶时系统菜单栏 + titlebar 条下拉自带灯组。
  // darwin-only API，与窗口装饰的平台分流同守卫。
  if (process.platform === 'darwin') {
    win.setWindowButtonVisibility(false)
  }

  win.once('ready-to-show', () => {
    // 不抢前台焦点的两类场景都走 showInactive（窗口渲染但不激活，macOS 下 Playwright
    // Electron 不支持 headless，showInactive 是不抢焦点的唯一干净方案——见
    // browser-automation skill 对策 2）：
    //   - TAIJI_E2E=1：E2E 构建产物形态
    //   - TAIJI_DEV_BACKGROUND=1：AI agent 真机验收的 dev 实例（C-dev-01，多 agent 并行
    //     dev 时不得打断用户前台工作）
    if (process.env.TAIJI_E2E === '1' || process.env.TAIJI_DEV_BACKGROUND === '1') {
      win.showInactive()
    } else {
      win.show()
    }
    // u-window-state §6.4：持久化态 isMaximized:true → show 后恢复最大化（位置不
    // 持久化，Electron 默认居中 show）。迁移窗口 restoredWindowState 恒 null → no-op。
    if (restoredWindowState?.isMaximized) {
      win.maximize()
    }
  })

  // u-window-state §6.4：尺寸持久化仅挂主窗口（isMainWindow 门已过滤迁移窗口）。
  // resize/move 防抖写、最大化/全屏跳过、close 同步 flush 语义见 window-state.ts。
  if (windowStatePersistence) {
    windowStatePersistence.attach(win)
  }

  // W7 加载失败 / 渲染进程崩溃监听（webContents 创建后立即挂，覆盖 loadFile/loadURL 全过程）：
  //   - did-fail-load：loadURL/loadFile 失败（如 Vite 重启中、构建产物损坏）。打 error 日志。
  //   - render-process-gone：渲染进程崩溃（OOM / 崩溃）。详情经 main-logger 落盘
  //     （G5：reason/exitCode/窗口标识/时间戳）+ 崩溃登记清单（crash-forensics D1），
  //     一次崩溃即加载静态错误页（ADR-0122：失败显式上报，手动重试是唯一恢复通道；
  //     [HISTORICAL] 原 60s 滑窗 ≤3 次自动 reload 熔断已删）。此处不持有 windowManager
  //     引用，windows Map 的清理仍由 win 'closed' 事件（window-manager.register 已绑定）兜底。
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL) => {
    console.error(
      `[window] did-fail-load: windowId=${windowId} url=${validatedURL} ` +
        `code=${errorCode} desc=${errorDescription}`,
    )
  })
  // 渲染进程首现登记（fix-renderer-crash-recovery F3）：加载完成时记 OS pid→首现时刻，
  // 崩溃行 rendererProcUptimeMs 据此推算（同 pid reload 幂等不覆盖）。窗口关闭时清
  // 该 webContents 的取证上下文表（防 Map 无界增长）。
  // webContentsId 在创建作用域先捕获：closed 事件触发时窗口已销毁，回调内访问
  // win.webContents 会抛 "Object has been destroyed"（Electron 42.3.3 真机探针实证）——
  // 不仅清理失效，还会进 uncaughtException 兜底（dev 下 process.exit(1) 杀 main）。
  const webContentsId = win.webContents.id
  win.webContents.on('did-finish-load', () => {
    noteRendererProcessForWebContents(webContentsId, win.webContents.getOSProcessId())
  })
  win.once('closed', () => {
    forgetWebContents(webContentsId)
  })
  win.webContents.on('render-process-gone', (_e, details) => {
    // clean-exit = 正常退出路径（非崩溃，如 window.close 流程）：不写登记清单、不进错误页
    // ——否则污染评估器条件 #9（崩溃计数）且与关窗流程存在竞态窗口
    if (details?.reason === 'clean-exit') return
    const crashMeta = buildRendererCrashForensics(windowId, webContentsId, win, options, details)
    // 详情落盘（u5a main-logger writer；E3 取证缺口修复：崩溃详情不再只有 dev console 一行）
    mainLogger.error('[window] render-process-gone', crashMeta)
    if (win.isDestroyed()) return
    // 崩溃登记清单（crash-forensics D1 renderer 行）：reason 透传 Electron
    // RenderProcessGoneDetails 枚举（'oom' 真实存在——renderer OOM 可与普通崩溃
    // 'crashed' 在登记清单区分；评估器 #9 数 crash、#10 按 reason 分类）。
    // 字段显式挑选（不 spread crashMeta——windowId/detectedAt 只属 mainLogger 行，
    // journal 行字段集以 shared schema 登记为准）。扩展字段在 shared
    // crash-journal-schema 扩展字段登记区登记。
    crashJournal.append({
      layer: 'renderer',
      event: 'crash',
      sessionId: crashMeta.sessionId,
      reason: crashMeta.reason,
      exitCode: crashMeta.exitCode,
      webContentsProcessId: crashMeta.webContentsProcessId,
      rendererProcUptimeMs: crashMeta.rendererProcUptimeMs,
      exitCodeHint: crashMeta.exitCodeHint,
      systemReport: crashMeta.systemReport,
      lastHeapSample: crashMeta.lastHeapSample,
    })
    showStaticErrorPage(win, windowId, crashMeta.sessionId, deps.isDev)
  })

  // renderer console 落盘监听（renderer-console-persist 设计 D1/U2）：被动收集逻辑挂
  // webContents 事件族同段。旋钮判定在挂载时一次——TAIJI_RENDERER_CONSOLE_OFF 是
  // 模块加载读一次的语义（设计 D3④：app 启动后设 env 不生效，重启粒度），不在
  // 回调内逐条判。Electron 42 事件对象上字段直接平铺（Event<Params> 交集形态），
  // 此处只取四个标量构造 params 交 handler 自取消费——D1 禁整体透传 params
  // （frame 是 WebFrameMain 结构对象）；level 字符串枚举过滤在 handler 内（D2）。
  if (!isRendererConsoleDisabled()) {
    win.webContents.on('console-message', (e) => {
      handleRendererConsoleMessage(win.webContents.id, {
        level: e.level,
        message: e.message,
        lineNumber: e.lineNumber,
        sourceId: e.sourceId,
      })
    })
  }

  // renderer 假死登记清单（crash-forensics D1 renderer 行第三事件：unresponsive）。
  // 卡死是持续状态：记行后置位标记，'responsive'（恢复）复位——同一次持续卡死不
  // 重复记行，卡死↔恢复循环每次各记一行；窗口销毁后监听器与闭包标记随 webContents
  // 一起回收，无需清理。main 侧此前无 webContents unresponsive 处理器（C-proc-12
  // 只覆盖 render-process-gone 崩溃恢复链），本挂点为纯新增，不改变既有行为。
  let unresponsiveJournaled = false
  win.webContents.on('unresponsive', () => {
    if (unresponsiveJournaled) return
    unresponsiveJournaled = true
    crashJournal.append({ layer: 'renderer', event: 'unresponsive', reason: 'renderer-unresponsive' })
  })
  win.webContents.on('responsive', () => {
    unresponsiveJournaled = false
  })

  // 容器快捷键窗口级拦截（display-containers §7.5 + ADR-0200 默认菜单 accelerator 接管清单）：
  // before-input-event 在 Electron 默认菜单 accelerator（role:'close' 等）之前触发，
  // event.preventDefault() 可阻止默认行为；before-input-event 是同步的、无法等
  // renderer 异步回传，故此处统一 preventDefault，由 renderer 编排器（key-orchestrator）决定：
  //   - ⌘W（type='close'）→ 沿层级序逐层关容器（浮层 → 底抽屉 → 右抽屉），全关后
  //     renderer 调 windowClose() IPC 主动关窗口（yields⌘W 模态开着则无动作）
  //   - ⌃`（type='toggle-bottom-drawer'）→ 底抽屉开关
  // ⌘W 判定 = CommandOrControl+W 手动判断（event.input.modifiers 含 'control' 或 'meta'）：
  // mac=metaKey(w)，win/linux=controlKey(w)。
  // ⌃` 判定 = Control+Backquote 严格匹配（跨平台一致、无 shift/alt/meta 附加）：窗口级拦截
  // 不经 shortcut-registry（那是 globalShortcut 系统级注册表，会从 VS Code 等其它应用抢键）；
  // taiji 失焦时 before-input-event 不触发 = 无动作。
  //
  // ADR-0200 接管清单（默认菜单三系都在跑且零接管，reload/zoom/devtools 三系 accelerator
  // 与 renderer 自绘快捷键三层重叠——误触即毁会话状态）：
  //   - ⌘/Ctrl+R（reload）、⌘/Ctrl+Plus/Minus/0（zoom）、⌘/Ctrl+Shift+I（devtools）
  //   统一 preventDefault 且不转发（taiji 无对应意图：reload 由连接层自管、缩放由设置页
  //   字号档接管、devtools 仅 dev 经菜单显式开启）。
  //   - ⌘/Ctrl+Q（quit）/ ⌘N（new window）不在清单：默认菜单行为即期望行为，保持 OS 原生。
  win.webContents.on('before-input-event', (event, input) => {
    if (win.isDestroyed()) return
    // 错误页态全放行：renderer 已死，转发无意义（⌘W 落默认菜单 role:close 关窗），
    // mac 系统按钮已恢复（showStaticErrorPage），此处不再劫持任何键
    if (errorPageWindows.has(win)) return
    const key = input.key.toLowerCase()
    const mod = input.control || input.meta
    if (isCloseShortcut(key, mod)) {
      event.preventDefault()
      win.webContents.send(SHORTCUT, 'close')
      return
    }
    if (isBottomDrawerShortcut(input)) {
      event.preventDefault()
      win.webContents.send(SHORTCUT, 'toggle-bottom-drawer')
      return
    }
    // ADR-0200 接管清单：防误触毁状态（三系同一判定，不分平台）。
    // 焦点判定：终端聚焦时 Ctrl+R 等是 shell 内建语义（反向历史搜索等），不吞——
    // 焦点态由 renderer xterm focus/blur 经 TERMINAL_FOCUS_CHANGED 上报（terminal-focus.ts）
    if (!isTerminalFocused(win) && (isReloadZoomTakeover(key, mod) || isDevtoolsShortcut(key, mod, input.shift))) {
      event.preventDefault()
    }
  })

  await loadWindowContent(win, windowId, options, deps)

  return { win, windowId }
}
