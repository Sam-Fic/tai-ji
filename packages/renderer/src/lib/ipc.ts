/**
 * IPC 桥接 —— 封装 preload 注入的 window.electronAPI。
 *
 * web/mock 环境（无 preload）electronAPI 为 undefined，方法优雅降级。
 * 这是 renderer 对 electronAPI 的唯一适配点（spec §4 R1）：端口发现 +
 * 全屏态监听 + 窗口控制（mac/win/linux traffic light 相关）+ 自动升级。
 *
 * 依赖方向：无下游（读全局 window.electronAPI，类型经 declare global 自动可用）
 */
import type { LatestReleaseInfo, UpdateStage, UpdateSettings, UpdateErrorPayload, ProxyTestResult, LaunchResult, UpdateCheckResult, UpdateInstallResult, CompatibleRestartCapability, PiGuidance, RendererLogPayload, RendererHeapSample, DiagnosticExportBundlePayload, DiagnosticExportBundleResult, SessionJsonlExportPayload, SessionJsonlExportResult, RemoteAccessInfo, ShieldsFacesPayload, OverlayContentKind, BrowserFrameState, LocalFileReadReason, LocalFileReadResult, RuntimeTargetSnapshot, QuotaRefreshCookiePayload, QuotaRefreshCookieResult, ReadFontBytesResult, RemoteLinkStatus, RemoteHostView, RemoteLinkFailureKind, DiscoveredHost, RemoteDiscoverResult } from '@taiji/shared'
import type { ArtifactPreviewCachePutPort, ArtifactPreviewLoopbackUrlPort, ArtifactPreviewReadPort, ImageCacheWritePort, ImageSourceReadPort } from '@taiji/core'
import * as fileApi from '@taiji/core/transport/api/domains/file'

/** preload 注入的 electronAPI（web/mock / node 测试环境为 undefined——后者连
 * window 全局都没有，裸标识符直接 ReferenceError，故按环境检查取值） */
const api = typeof window !== 'undefined' ? window.electronAPI : undefined

/**
 * 拉取当前连接目标快照（connection-datasync-ssot §6.1 单一权威连接目标）：
 * {seq, runtimeId, port, token} 并置读取——启动与重连前的目标判定依据（seq 裁决），
 * port/token 的零散读口已随连接链切快照并置读取删除（M1-2）。无 IPC（web/mock）返回
 * undefined，调用方（连接控制器）进入等待态。
 */
export function getRuntimeTargetSnapshot(): Promise<RuntimeTargetSnapshot | null | undefined> {
  return api?.getRuntimeTargetSnapshot ? api.getRuntimeTargetSnapshot() : Promise.resolve(undefined)
}

/**
 * 监听 runtime 目标快照推送（§6.1：channel 不变、载荷从裸端口号升级为快照对象——
 * spawn 成功 / 重启成功 / 幂等重播时 main 广播），返回取消函数。无 IPC（web/mock）
 * 返回 no-op。
 */
export function onRuntimePort(cb: (snapshot: RuntimeTargetSnapshot) => void): () => void {
  return api?.onRuntimePort(cb) ?? (() => {})
}

/**
 * 监听主进程快捷键事件（before-input-event 拦截后转发）。
 * type 含 'standard' / 'focus'（globalShortcut）/'close'（before-input-event ⌘W）/
 * 'toggle-bottom-drawer'（before-input-event ⌃`，display-containers §7.5）。
 * 返回取消订阅函数。无 IPC（web/mock）返回 no-op。
 */
export function onShortcut(cb: (type: string) => void): () => void {
  return api?.onShortcut(cb) ?? (() => {})
}

export function onRuntimeError(cb: (error: { message: string }) => void): () => void {
  return api?.onRuntimeError(cb) ?? (() => {})
}

/**
 * 读取 main 侧最近一次 runtime 启动失败原因（RD-3#2；null = 无已知失败）。
 * runtime-error 推送可能早于订阅安装（boot 竞态，webContents.send 静默丢失）——
 * 连接编排 init / App 挂载时经此拉取兜底（对齐「时序竞争必须主动拉取」规则）。
 * 无 IPC（web/mock）返回 null。
 */
export function getRuntimeStartError(): Promise<string | null> {
  return api ? api.getRuntimeStartError() : Promise.resolve(null)
}

/** 监听 runtime 崩溃后重启中事件（supervisor 正在拉起新实例），返回取消函数 */
export function onRuntimeRestarting(cb: (payload: { attempt: number }) => void): () => void {
  return api?.onRuntimeRestarting(cb) ?? (() => {})
}

/** 监听 runtime 重启用尽事件（需用户手动重试），返回取消函数 */
export function onRuntimeFailed(cb: (payload: { attempts: number; message: string }) => void): () => void {
  return api?.onRuntimeFailed(cb) ?? (() => {})
}

/** 请求手动重启 runtime（崩溃重启用尽后用户点重试触发）。无 IPC 时 no-op */
export function restartRuntime(): Promise<void> {
  return api?.restartRuntime() ?? Promise.resolve()
}

/** 监听窗口全屏态变化（mac enter/leave-full-screen，main 已发 IPC），返回取消函数 */
export function onFullscreenChanged(cb: (isFullscreen: boolean) => void): () => void {
  return api?.onFullscreenChanged(({ isFullscreen }) => cb(isFullscreen)) ?? (() => {})
}

/**
 * 选择目录（OS 原生目录选择器，#5 步骤 4a 接入 preload handler）。
 * web/mock 环境无 preload → 返回 canceled，让上层落回 popover（AC-5.3）。
 *
 * @param options.defaultPath 候选初始目录（通常是 currentCwd）；主进程 existsSync 检查，
 *                            存在则用，否则自动回退到 ~（homedir）。不传则用 homedir。
 */
export async function pickDirectory(
  options?: { title?: string; defaultPath?: string },
): Promise<{ canceled: boolean; path: string | null }> {
  if (!api?.pickDirectory) return { canceled: true, path: null }
  return api.pickDirectory(options)
}

/**
 * 选择文件（OS 原生文件选择器，+菜单「附件 / 图片」入口用）。
 * web/mock 环境无 preload → 返回 canceled，让上层（onAddSelect）静默 return。
 *
 * @param options.defaultPath 候选初始目录（主进程 existsSync 检查，失效回退 ~）
 * @param options.filters    文件类型过滤（如 [{name:'Images', extensions:['png','jpg',...]}]）
 */
export async function pickFile(
  options?: {
    title?: string
    defaultPath?: string
    filters?: Array<{ name: string; extensions: string[] }>
  },
): Promise<{ canceled: boolean; path: string | null }> {
  if (!api?.pickFile) return { canceled: true, path: null }
  return api.pickFile(options)
}

/** 读取经 main 校验的字体文件字节；无 preload 时返回明确失败，不构造空字体。 */
export async function readFontBytes(path: string): Promise<ReadFontBytesResult> {
  if (!api?.readFontBytes) return { ok: false, reason: '当前环境不支持字体文件读取' }
  return api.readFontBytes(path)
}

/** 自绘 traffic light 点击：最小化窗口（三平台同一通道，ADR-0200） */
export function windowMinimize(): Promise<void> {
  return api?.windowMinimize() ?? Promise.resolve()
}

/** 自绘 traffic light 点击：切换最大化（win/linux 绿钮语义，ChromeCapabilities.greenButtonAction='maximize'） */
export function windowToggleMaximize(): Promise<void> {
  return api?.windowToggleMaximize() ?? Promise.resolve()
}

/** 查询当前窗口全屏态（启动同步：reload 时窗口可能已全屏，事件不重发） */
export function windowIsFullscreen(): Promise<boolean> {
  return api?.windowIsFullscreen() ?? Promise.resolve(false)
}

/** 终端焦点上报（fire-and-forget）：xterm focus/blur 驱动，main 侧维护窗口级聚焦态
 * 供 ADR-0200 接管清单焦点判定（终端聚焦时 Ctrl+R 等 shell 语义不吞）。 */
export function terminalFocusChanged(focused: boolean): void {
  api?.terminalFocusChanged(focused)
}

/** 自绘 traffic light 点击：切换全屏（mac 绿钮原生语义 = toggleFullScreen；greenButtonAction='fullscreen'） */
export function windowToggleFullscreen(): Promise<void> {
  return api?.windowToggleFullscreen() ?? Promise.resolve()
}

/** 自绘 traffic light 点击：关闭窗口（三平台同一通道，ADR-0200） */
export function windowClose(): Promise<void> {
  return api?.windowClose() ?? Promise.resolve()
}

/** 用系统默认浏览器打开外链（main 侧 isValidExternalUrl 校验只放行 http(s)://）。
 *  Electron file:// 下 <a target=_blank> 不会开系统浏览器，须走此 IPC。
 *  无 IPC（web/mock）静默 no-op。 */
export function openExternal(url: string): Promise<void> {
  return api?.openExternal(url) ?? Promise.resolve()
}

/** 在文件管理器中显示文件（main shell.showItemInFolder；trace MALFORMED 行「打开所在目录」
 *  恢复指引）。main 侧校验绝对路径后才放行。无 IPC（web/mock）静默 no-op。 */
export function revealInFolder(filePath: string): Promise<unknown> {
  return api?.revealInFolder?.(filePath) ?? Promise.resolve()
}

// ── Browser drawer（嵌入式浏览器，WebContentsView 生命周期）─────────────
// Wave 2：renderer → main 五个 IPC 封装（create/navigate/hide/show/destroy）。
// onBrowserState 订阅主进程推送的加载状态（url/isLoading/error），供 BrowserPane 更新地址栏 + 态切换。
// 无 IPC（web/mock）静默 no-op / 返回空 unsubscribe。

/** 创建 WebContentsView 并 attach 到指定窗口（初始隐藏）。无 IPC 时 no-op。 */
export function browserCreate(sessionId: string, windowId: string): Promise<void> {
  return api?.browserCreate(sessionId, windowId) ?? Promise.resolve()
}

/** 导航到指定 URL（loadURL 失败时 reject）。无 IPC 时 no-op。 */
export function browserNavigate(sessionId: string, url: string): Promise<void> {
  return api?.browserNavigate(sessionId, url) ?? Promise.resolve()
}

/** 隐藏 view（keep-alive，不销毁）。无 IPC 时 no-op。 */
export function browserHide(sessionId: string): Promise<void> {
  return api?.browserHide(sessionId) ?? Promise.resolve()
}

/** 显示 view（恢复最近 rect）。无 IPC 时 no-op。 */
export function browserShow(sessionId: string): Promise<void> {
  return api?.browserShow(sessionId) ?? Promise.resolve()
}

/** 切换可见 view 到指定 session（Wave 4 per-session 隔离；§7.4 R3 收尾后语义）。
 *  hide-only 收尾 + 浮层随行豁免：恒只隐藏不显示，显示唯一触发 = browser-view-manager.applyDisplay
 *  统一谓词。切 session 时由 useBrowserFocusSync 调用。
 *  无 IPC（web/mock）静默 no-op。 */
export function browserFocus(sessionId: string): Promise<void> {
  return api?.browserFocus(sessionId) ?? Promise.resolve()
}

/** 后退（webContents.navigationHistory.goBack）。无 IPC 时 no-op。Wave 5 历史导航。 */
export function browserBack(sessionId: string): Promise<void> {
  return api?.browserBack(sessionId) ?? Promise.resolve()
}

/** 前进（webContents.navigationHistory.goForward）。无 IPC 时 no-op。Wave 5 历史导航。 */
export function browserForward(sessionId: string): Promise<void> {
  return api?.browserForward(sessionId) ?? Promise.resolve()
}

/** 设置缩放因子（1.0=100%）。无 IPC 时 no-op。Wave 5 缩放。 */
export function browserSetZoom(sessionId: string, factor: number): Promise<void> {
  return api?.browserSetZoom(sessionId, factor) ?? Promise.resolve()
}

/** 读取当前缩放因子。无 IPC 时返回 1.0。Wave 5 缩放。 */
export function browserGetZoom(sessionId: string): Promise<number> {
  return api?.browserGetZoom(sessionId) ?? Promise.resolve(1.0)
}

/** 读取嵌入页当前选区 + URL（二期扩展点预留）。无 IPC 时返回空选区。 */
export function browserGetSelection(sessionId: string): Promise<{ text: string; url: string }> {
  return api?.browserGetSelection(sessionId) ?? Promise.resolve({ text: '', url: '' })
}

/**
 * 推送 view 的位置/尺寸（rect 同步 Wave 3）。
 *
 * [HISTORICAL] rect 坐标系：主进程 setBounds 用 DIP，与 CSS px 1:1，**不乘 devicePixelRatio**。
 * 调用方传 getBoundingClientRect() 的值（CSS px）即可（retina dpr=2 误乘会定位屏外+尺寸翻倍）。
 * 无 IPC（web/mock）静默 no-op。
 */
export function browserSetRect(
  sessionId: string,
  rect: { x: number; y: number; width: number; height: number },
): Promise<void> {
  return api?.browserSetRect(sessionId, rect) ?? Promise.resolve()
}

/** 销毁 view（removeChildView + webContents.close）。无 IPC 时 no-op。 */
export function browserDestroy(sessionId: string): Promise<void> {
  return api?.browserDestroy(sessionId) ?? Promise.resolve()
}

/**
 * 浮层开合/内容切换上报（display-containers §7.4 show 统一谓词事实源之一）。
 * 契约：浮层开/换 browser 内容时在 BrowserPane 挂载前上报（谓词事实先于 show 请求）；
 * 浮层关闭/换出 browser 内容时立即上报——主进程联动隐藏 view（keep-alive）。
 * 非法 payload 主进程 reject（error envelope）。无 IPC（web/mock）静默 no-op。
 */
export function browserSetOverlayState(state: {
  open: boolean
  /** 词表单源 = @taiji/shared OverlayContentKind（browser:overlay-state payload 契约） */
  content: OverlayContentKind | null
  sessionId: string | null
}): Promise<void> {
  return api?.browserSetOverlayState(state) ?? Promise.resolve()
}

/**
 * shieldsView 遮蔽面全量上报（display-containers §5.1 规则 6② / §6.7 / §7.4 view 遮蔽联动）。
 *
 * 契约：**全量替换语义**——每次上报 = 当前开着的遮蔽面全集（非增量，调用方
 * useShieldsViewSync 在重算触发面收敛后重报）。fullscreen=true = 全屏阻塞面（主进程无条件
 * 隐藏 view）；fullscreen=false = 非全屏面（横幅/弹出层族），rect = 视口坐标 CSS px
 * （getBoundingClientRect 同空间），与 view 显示矩形的几何相交判定与双阈值滞回都在主进程
 * display-gate（renderer 只报事实不判相交）；rect 缺省时主进程保守按相交处理。
 * 成员开态内 rect 变化（横幅文案随 level 改宽）也须重报——重算触发面归 useShieldsViewSync。
 * 非法 payload 主进程 reject（error envelope）。无 IPC（web/mock）静默 no-op。
 */
export function browserSetShields(payload: ShieldsFacesPayload): Promise<void> {
  return api?.browserSetShields(payload) ?? Promise.resolve()
}

// ── view 转发键清单（display-containers §7.4 [MANDATORY]，renderer 半边）─────────────
// 主进程半边（forward-keys.ts 桥 + registry + before-input-event）已备；本组封装是
// renderer 注册处的上报/派发路径：useGlobalShortcuts 装配处按 keymap+shortcutOverrides
// 派生 mod 前缀清单上报，并订阅 'shortcut:forward' 按 accelerator 派发动作。
// 无 IPC（web/mock）静默 no-op / 返回空回执 / no-op 退订。

/**
 * 转发键清单全量上报（初始化 / renderer 重载/崩溃恢复后启动；settings 重录走增量
 * browserUpdateForwardKeys）。入清单约束（仅 mod 前缀组合，Esc 不入）由主进程 registry
 * 强制，违规项进 rejected 回执。无 IPC 时返回空回执。
 */
export function browserSetForwardKeys(keys: string[]): Promise<{ accepted: string[]; rejected: string[] }> {
  return api?.browserSetForwardKeys(keys) ?? Promise.resolve({ accepted: [], rejected: [] })
}

/** 转发键清单注册/注销增量（settings 重录 = 注销旧 accelerator + 注册新 accelerator）。无 IPC 时返回空回执 */
export function browserUpdateForwardKeys(delta: {
  add?: string[]
  remove?: string[]
}): Promise<{ accepted: string[]; rejected: string[] }> {
  return api?.browserUpdateForwardKeys(delta) ?? Promise.resolve({ accepted: [], rejected: [] })
}

/**
 * 监听 view 转发的 app 快捷键族（主进程 before-input-event 命中清单后转发，页面聚焦态
 * 宿主 window keydown 收不到输入的唯一通路）。按 accelerator 派发各自注册动作；
 * 容器键（⌃`/⌘W）不经此通道（走 onShortcut → useCloseShortcut）。无 IPC 返回 no-op 退订。
 */
export function onBrowserForwardKey(callback: (payload: { accelerator: string }) => void): () => void {
  return api?.onBrowserForwardKey(callback) ?? (() => {})
}

/**
 * 监听主进程推送的 browser 状态变化（url/isLoading/error）。
 * 主进程 did-navigate / did-fail-load / did-start-loading 等事件触发时推送，
 * BrowserPane 据此更新地址栏真实 URL（防钓鱼）+ loading/error 态。
 * 载荷形态 SSOT = @taiji/shared BrowserFrameState（browser:state 通道契约，C-comm-22）。
 * 返回取消订阅函数。无 IPC 时返回 no-op。
 */
export function onBrowserState(callback: (state: BrowserFrameState) => void): () => void {
  // onBrowserState 在 preload 暴露（Wave 2 加）；类型经 declare global ElectronAPI 对齐。
  // 用可选链兜底旧 preload 未暴露的场景（mock/测试环境）。
  return (api as { onBrowserState?: (cb: typeof callback) => () => void })?.onBrowserState?.(callback) ?? (() => {})
}

// ── 自动升级（w4 update-frontend）───────────────────────────────────────
// Wave 2/3 + 批次 3：renderer → main IPC 封装（check/download/progress/error/fallback）。
// checkForUpdate 返回 UpdateCheckResult（RM2.3：info=null 时经 rateLimited 区分
// 「确认无新版」与「限额退避中」）。updateDownload 传意图（version 字符串），
// release 数据由 main 权威解析（RC1）。
// onUpdateProgress/onUpdateError 订阅主进程推送，返回取消订阅函数。
// 无 IPC（web/mock）静默 no-op / 返回空 unsubscribe / {info:null} / {downloaded:false}。

/**
 * 检测最新可用版本。
 * @param opts.force 强制刷新缓存（默认走 1h 缓存）
 * @returns UpdateCheckResult：info 为新版信息（无新版/失败/未注入为 null）；
 *   rateLimited=true 表示限额退避中（非「无新版」，不应回退已有提醒态）
 */
export function checkForUpdate(opts?: { force?: boolean }): Promise<UpdateCheckResult> {
  return api?.checkForUpdate(opts) ?? Promise.resolve({ info: null, rateLimited: false })
}

/**
 * 触发下载阶段（版本解析 → 下载 → 校验，止于 downloaded 态，不替换/重启）。
 * @param version 请求的目标版本号（renderer 只传意图，release 由 main 权威解析）
 */
export function updateDownload(version: string): Promise<{ downloaded: boolean }> {
  return api?.updateDownload(version) ?? Promise.resolve({ downloaded: false })
}

/**
 * 触发安装阶段（替换 + 重启）。依赖已下载产物（updateDownload 成功后调用）。
 * @returns UpdateInstallResult：triggerRestart=true 表示替换完成、app 即将退出重启；
 *   version 为实装版本（install 权威源是预下载产物，手动认领与后台预下载并发覆写时
 *   可能与 UI 确认版本不一致，调用方据此对齐展示——update-network-resilience D2）
 */
export function updateInstall(): Promise<UpdateInstallResult> {
  return api?.updateInstall() ?? Promise.resolve({ triggerRestart: false })
}

/** 读取兼容重启能力；无 IPC 时按会中断处理，不显示保活承诺。 */
export function getCompatibleRestartCapability(): Promise<CompatibleRestartCapability> {
  return api?.getCompatibleRestartCapability?.() ?? Promise.resolve({ keepsPiAlive: false })
}

/**
 * 读取 main 侧预下载产物（app 启动时恢复 downloaded 态用）。
 * @returns 有有效预下载产物返回 { release, filePath }，无则 null
 */
export function getPreloaded(): Promise<{ release: LatestReleaseInfo; filePath: string } | null> {
  return api?.getPreloaded() ?? Promise.resolve(null)
}

/** 监听升级进度事件（stage + percent 0-100），返回取消订阅函数。无 IPC 返回 no-op */
export function onUpdateProgress(cb: (p: { stage: UpdateStage; percent: number }) => void): () => void {
  return api?.onUpdateProgress(cb) ?? (() => {})
}

/** 监听升级错误事件（stage + message + errorCode + suggestion），返回取消订阅函数。无 IPC 返回 no-op */
export function onUpdateError(cb: (e: UpdateErrorPayload) => void): () => void {
  return api?.onUpdateError(cb) ?? (() => {})
}

/** 读取启动结果（升级成功/失败/回滚通知）。首次调用返回结果，后续返回 null。无 IPC 返回 null */
export function getLaunchResult(): Promise<LaunchResult | null> {
  return api?.getLaunchResult() ?? Promise.resolve(null)
}

export function getPiGuidance(): Promise<PiGuidance | null> {
  return api?.getPiGuidance?.() ?? Promise.resolve(null)
}
export function retryPiSetup(): Promise<PiGuidance | null> {
  return api?.retryPiSetup?.() ?? Promise.resolve(null)
}
export function onPiGuidance(callback: (guidance: PiGuidance | null) => void): () => void {
  return api?.onPiGuidanceChanged?.(callback) ?? (() => {})
}

/**
 * 打开手动升级产物目录（D9 设置页手动通道「打开目录」按钮）。
 * main 侧幂等建目录后在系统文件管理器打开；打开失败 reject（Error.message 含
 * openPath 错误字符串），调用方自行提示。无 IPC（web/mock）时 no-op 返回 success。
 *
 * RD-3#9：无 IPC 分支保留 `{ success: true }` 语义（禁整体翻转 success:false——与 :298-302
 * 等「无 IPC 优雅降级」注释及既有测试口径冲突），仅增设可选 `noIpc: true` 标记，让需区分
 * 「未执行 / 已执行」的调用方可按标记分流。
 */
export function openUpdateManualDir(): Promise<{ success: boolean; noIpc?: boolean }> {
  return api?.openUpdateManualDir() ?? Promise.resolve({ success: true, noIpc: true })
}

// ── 代理配置 ────────────────────────────────────────────────────────

/**
 * 读取数据目录（~ 缩写展示路径，如 ~/.taiji-dev）。
 * Settings 强制目录展示动态化用。无 IPC（web/mock）返回 undefined，调用方需 fallback。
 */
export function getDataDir(): Promise<string | undefined> {
  return api ? api.getDataDir() : Promise.resolve(undefined)
}

/**
 * 薄包装 preload chooseDirectory（其复用 pick-directory handler），取 path 字段（canceled→null），
 * 对齐 ui 层 ChooseDirectoryFn 契约。web/mock 环境无 preload → 返回 null，LoadPaths 守 null 静默 return。
 */
export async function chooseDirectory(): Promise<string | null> {
  if (!api?.chooseDirectory) return null
  return api.chooseDirectory()
}

// ── 远程访问（设置面板连接信息：配置读取 / token 轮换 / 开关切换）─────────
// 类型经 shared SSOT（RemoteAccessInfo）——契约权威在 main bridge-handlers 的 handler
// 返回形态，类型声明三端共同 import。开关 IPC 返回同形（M2 E27：restarted 信封已删，
// 换绑成败以 ack 为准，失败时 main 按四分派处置（恢复点击前值或回查 /health 落盘）后 reject）。

/** web/mock 降级空态：关态 + 空 token + 无候选地址（面板按关态渲染，无说明行，不产死链接） */
const REMOTE_ACCESS_FALLBACK: RemoteAccessInfo = {
  enabled: false, token: '', createdAt: '', urls: [], mobileDistReady: false,
}

/**
 * 读取远程访问配置 + LAN 地址候选。读操作无 IPC（web/mock）返回关态空态——
 * 读降级是合法显形空态（面板按关态渲染，不产死链接）；写操作的降级是假成功，
 * 一律拒绝（见下方 rotate/set）。
 */
export function getRemoteAccessInfo(): Promise<RemoteAccessInfo> {
  return api?.getRemoteAccessInfo ? api.getRemoteAccessInfo() : Promise.resolve(REMOTE_ACCESS_FALLBACK)
}

/**
 * 写操作（轮换 token / 切开关）在无 IPC（web/mock）或旧 preload 缺方法时的统一拒绝：
 * 写操作假成功会让用户以为已生效（红线②），读降级不适用此逻辑。
 */
const REMOTE_ACCESS_WRITE_UNAVAILABLE = '远程访问设置仅在桌面应用中可用'

/** 轮换 remote token（main 重写文件即生效不重启），返回最新连接信息。无 IPC 拒绝（写操作不假成功） */
export function rotateRemoteAccessToken(): Promise<RemoteAccessInfo> {
  return api?.rotateRemoteAccessToken
    ? api.rotateRemoteAccessToken()
    : Promise.reject(new Error(REMOTE_ACCESS_WRITE_UNAVAILABLE))
}

/**
 * 切换远程访问开关（M2 免重启：main 写文件后经回环控制连接发换绑帧等 ack；ack 失败
 * 或帧不可达时 main 按失败四分派处置——in-flight/reverted-to 恢复点击前开关值，其余
 * 回查 /health 绑定面再落盘——并 reject，面板跟事实走）。
 * 无 IPC（web/mock）拒绝——写操作不假成功；调用方（面板）catch 后 toast 显形。
 */
export function setRemoteAccessEnabled(enabled: boolean): Promise<RemoteAccessInfo> {
  return api?.setRemoteAccessEnabled
    ? api.setRemoteAccessEnabled(enabled)
    : Promise.reject(new Error(REMOTE_ACCESS_WRITE_UNAVAILABLE))
}

/** 获取当前代理配置。无 IPC 时返回默认配置 */
export function getProxyConfig(): Promise<import('@taiji/shared').IProxyConfig> {
  return api?.getProxyConfig() ?? Promise.resolve({ mode: 'system' })
}

/** 保存代理配置。无 IPC 时 no-op */
export function setProxyConfig(config: import('@taiji/shared').IProxyConfig): Promise<void> {
  return api?.setProxyConfig(config) ?? Promise.resolve()
}

/** 测试代理连接。无 IPC 时返回成功（跳过测试）+ noIpc 标记（RD-3#9，调用方按标记分流） */
export function testProxy(config: import('@taiji/shared').IProxyConfig): Promise<ProxyTestResult & { noIpc?: boolean }> {
  return api?.testProxy(config) ?? Promise.resolve({ success: true, message: 'No IPC available', noIpc: true })
}

// ── 升级提醒持久化标志 + 升级设置（功能 1 常驻提醒 + 功能 2 预下载开关）─────────
// getPendingUpdate：app 启动时调，读持久化标志恢复「可升级」提醒（离线也能常驻）。
// getUpdateSettings/setUpdateSettings：读/写升级设置（预下载开关），设置页用。
// 无 IPC（web/mock）时 getPendingUpdate 返回 null，getUpdateSettings 返回默认值，setUpdateSettings no-op。

/** 读取升级提醒持久化标志。无 IPC 时返回 null（无持久化提醒可恢复） */
export function getPendingUpdate(): Promise<LatestReleaseInfo | null> {
  return api?.getPendingUpdate() ?? Promise.resolve(null)
}

/** 读取升级设置。无 IPC 时返回默认值（预下载关闭） */
export function getUpdateSettings(): Promise<UpdateSettings> {
  return api?.getUpdateSettings() ?? Promise.resolve({ preDownload: false })
}

/** 保存升级设置。无 IPC 时 no-op 返回 success + noIpc 标记（RD-3#9） */
export function setUpdateSettings(settings: Partial<UpdateSettings>): Promise<{ success: boolean; noIpc?: boolean }> {
  return api?.setUpdateSettings(settings) ?? Promise.resolve({ success: true, noIpc: true })
}

// ── 系统提示音（跨平台：mac afplay / linux paplay / win 返 wav base64）─────────
// main 侧 sound-handlers.ts 处理平台分发。win 返 wav base64 由 renderer 用 new Audio() 播。
// 无 IPC（web/mock）时 listSystemSounds 返回空清单，playSystemSound 静默 no-op。

/** 当前平台可用系统提示音（main existsSync 过滤后的精选清单）。无 IPC 返回空 sounds。 */
export async function listSystemSounds(): Promise<{
  platform: string
  sounds: Array<{ id: string; name: string }>
}> {
  return api?.listSystemSounds?.() ?? { platform: '', sounds: [] }
}

/**
 * 按名字播放系统提示音。mac/linux 由 main spawn 播；win 返 wav base64 由调用方播。
 * name 为空或未知时：若提供 kind，main 回落到平台默认（W3）；否则静默 resolve。
 * 失败静默（提示音失败不阻塞对话流）。
 *
 * @param name 声音 id
 * @param kind 逻辑分类（成功/失败），跨平台失效时回落到对应平台默认；试听可不传
 */
export async function playSystemSound(
  name: string,
  kind?: 'success' | 'error',
): Promise<{ audioData?: string; mimeType?: string }> {
  return api?.playSystemSound?.(name, kind) ?? {}
}

// ── renderer 错误上报（D2 / u2）────────────────
// 三件套（boot/error-reporter）捕获后经此上报，main 落盘 renderer-error-<date>.log
// （windowId 限流在 main 侧）。fire-and-forget：invoke reject / 无 IPC（web/mock）/
// 旧 preload 未暴露时全部静默——日志通道故障不得再炸 renderer（D2 降级契约）。

/**
 * 上报一条 renderer 全局错误记录。
 *
 * RD-3#8：返回 Promise<boolean> 交付信号——true = 已交付 main（invoke resolve）；
 * false = 通道不可用（无 IPC / 旧 preload 未暴露 / 同步抛错 / invoke reject）。调用方
 * （boot/error-reporter）据此把记录留在环形缓冲，通道恢复后回放（修复「无 electronAPI 时
 * 通道整体消失、错误可整体蒸发」）。自身零抛错（同步抛错已捕获转 false），调用方无需再包 try/catch。
 */
export function reportRendererLog(payload: RendererLogPayload): Promise<boolean> {
  if (!api?.reportRendererLog) return Promise.resolve(false)
  try {
    return api.reportRendererLog(payload).then(
      () => true,
      () => false,
    )
  } catch {
    // 发送同步抛错（极端：preload 桥异常）——交付失败转 false，不放大为 renderer 崩溃
    return Promise.resolve(false)
  }
}

/**
 * 上报一拍 renderer 堆采样（diagnostics:heap-sample 通道，fix-renderer-crash-recovery F5）。
 *
 * fire-and-forget：无交付信号无回放（堆采样是离散快照，旧一拍过期即弃，与错误记录的
 * 「不可丢」语义不同域，无需环形缓冲）。自身零抛错，无 IPC（web/mock / 旧 preload）
 * 静默丢弃。**禁止复用 reportRendererLog**（错误取证通道，见该函数与 heap-observer 注释）。
 */
export function reportHeapSample(payload: RendererHeapSample): void {
  try {
    void api?.reportHeapSample?.(payload)?.catch(() => {
      // invoke reject（极端）：采样是可丢弃诊断快照，静默降级
    })
  // eslint-disable-next-line taste/no-silent-catch -- 同步抛错（极端：preload 桥异常）——采样是可丢弃诊断快照，不放大为 renderer 崩溃
  } catch {
    // no-op
  }
}

// ── 诊断包导出（crash-forensics §3.3 D6 / u3b）────────────────────────

/**
 * 导出诊断包（main 先弹保存对话框，用户自选保存位置，打包双登记清单 + 日志尾部 +
 * 触发状态表 + summary.md 为 zip）。三态永不 reject（main 侧零 rejection 契约，
 * 见 shared DiagnosticExportBundleResult）：exported（含产物路径与摘要）/
 * canceled（用户取消保存对话框）/ error（含具体 errno，磁盘满/权限可判定可重试）。
 * 无 IPC（web/mock 无 preload，含旧 preload 未暴露该方法的降级面）返回 canceled——
 * 没有保存对话框可弹 = 导出未发生，调用方（DiagnosticsExportAction）对 canceled 静默。
 */
export function exportDiagnosticBundle(
  payload?: DiagnosticExportBundlePayload,
): Promise<DiagnosticExportBundleResult> {
  return api?.exportDiagnosticBundle?.(payload) ?? Promise.resolve({ status: 'canceled' })
}

// ── 会话 JSONL 导出 ──────────────

/**
 * 导出会话 JSONL（main 校验源路径位于会话文件三棵树后弹保存对话框，copyFile 直复制）。
 * 三态永不 reject（main 侧零 rejection 契约，见 shared SessionJsonlExportResult）：
 * exported（含产物路径与字节数）/ canceled（用户取消保存对话框）/ error（含具体错误码）。
 * 无 IPC（web/mock 无 preload，含旧 preload 未暴露该方法的降级面）返回 canceled——
 * 没有保存对话框可弹 = 导出未发生，调用方（useSidebarSessionActions）对 canceled 静默。
 */
export function exportSessionJsonl(
  payload: SessionJsonlExportPayload,
): Promise<SessionJsonlExportResult> {
  return api?.exportSessionJsonl?.(payload) ?? Promise.resolve({ status: 'canceled' })
}

// ── 图片缓存写 port（D6-⑨，MF-7 装配点）────────

/**
 * toolResult 图片落盘 write port：core image-cache 编排层的 main 侧调用路径。
 * electronAPI 消费收敛本文件（C-build-05 单点）；main.ts bootstrap 经
 * setImageCacheWritePort(getImageCacheWritePort()) 显式注入（core 平台无关内核
 * 不懒探测 preload 全局）。web/mock（无 preload 或旧 preload 未暴露该方法）返回
 * undefined → core 缺省 no-op，渲染组件走降级形态。三态永不 reject 由 main 侧
 * imageCacheWrite handler 保证（错误回执 quota-full/invalid 形态）。
 */
export function getImageCacheWritePort(): ImageCacheWritePort | undefined {
  const invoke = api?.imageCacheWrite
  return invoke ? (sessionId, images) => invoke({ sessionId, images }) : undefined
}

// ── 图片源解析读 port（remote-host-parity E15/F18）────────

/**
 * 图片源读通道：core 图片源解析器（image-source-resolver）经 file.readBinary /
 * readBinaryIfChanged RPC 拉取远程图片字节。通道本体是 core transport command（WS），
 * 不依赖 electronAPI——web/mock 同样可用（mock domain 提供同接口实现）。knownSha256
 * 缺省 = 全量读；传入 = IfChanged 短路读（内容未变无字节）。失败 reject 由解析器 catch
 * 降级（undefined → 消费方回退形态）。
 */
export function getImageSourceReadPort(): ImageSourceReadPort {
  return async (sessionId, path, knownSha256) => {
    if (knownSha256 !== undefined) {
      const reply = await fileApi.readBinaryIfChanged(sessionId, path, knownSha256)
      return reply.unchanged
        ? { unchanged: true, sha256: reply.sha256 }
        : { unchanged: false, sha256: reply.sha256, base64: reply.base64, size: reply.size }
    }
    const reply = await fileApi.readBinary(sessionId, path)
    return { unchanged: false, sha256: reply.sha256, base64: reply.base64, size: reply.size }
  }
}

// ── 产物可服务性预检（chat-html-support §6.9 D9，u3-detailpane）────────

// local-file 源码读取通道的 payload 类型不在此另立副本：定义 SSOT = `@taiji/shared`
// （packages/shared/src/ipc-payloads.ts，C-comm-22 唯一类型源）；re-export 保持渲染域既有
// 消费方（useDetailPane 自 `@/lib/ipc` 取用）。同族 localFileServable 已随 html 预览
// 白名单制退役删除（remote-host-parity F14/E23）。
export type {
  LocalFileReadReason,
  LocalFileReadResult,

}

/**
 * 读白名单内文件内容（DetailPane 「源码」态；remote-host-parity F14/E24 后仅非 html 消费）。
 *
 * 产物目录 `<dataDir>/ext-sessions/<sessionId>/artifacts/` 在 session cwd 外，runtime
 * `file.read` 的 cwd 守门不可达——源码内容经本白名单谓词的主进程通道读取。无 IPC（web/mock /
 * 旧 preload 未暴露该通道）→ reject：调用方（DetailPane）回落既有 `file.read` cwd 通道
 * （不静默空白）。
 */
export function localFileRead(absPath: string): Promise<LocalFileReadResult> {
  if (!api?.localFileRead) return Promise.reject(new Error('localFileRead unavailable'))
  return api.localFileRead(absPath)
}

// ── html 预览桌面缓存拉取链 port（remote-host-parity E9/E10/F11，MF-7 装配点）────────

/**
 * 产物全量字节读通道（core artifact-preview 编排层消费）：file.readBinary 全量读形态
 * （无 IfChanged 短路——产物预览每次刷新重拉，revision 驱动；与图片族 read port 的
 * IfChanged 双形态分开注入，避免短路语义误用）。失败 reject（Error.code ∈
 * FileBinaryErrorCode，core 编排层 catch 提取转结构化 reason）。
 */
export function getArtifactPreviewReadPort(): ArtifactPreviewReadPort {
  return async (sessionId, path) => {
    const reply = await fileApi.readBinary(sessionId, path)
    return { ok: true, base64: reply.base64, sha256: reply.sha256, size: reply.size }
  }
}

/**
 * 产物字节原子写通道（core artifact-preview 编排层的 main 侧调用路径）：electronAPI 消费
 * 收敛本文件（C-build-05 单点）。web/mock（无 preload 或旧 preload 未暴露该方法）返回
 * undefined → core 缺省 unavailable，容器显式不可预览错误态（不静默空白）。
 */
export function getArtifactCachePutPort(): ArtifactPreviewCachePutPort | undefined {
  const invoke = api?.artifactCachePut
  return invoke ? (payload) => invoke(payload) : undefined
}

/**
 * loopback 预览 URL 签发通道（core artifact-preview 编排层消费）：electronAPI 消费收敛
 * 本文件。web/mock 同上返回 undefined。
 */
export function getArtifactLoopbackUrlPort(): ArtifactPreviewLoopbackUrlPort | undefined {
  const invoke = api?.artifactLoopbackUrl
  return invoke ? (payload) => invoke(payload) : undefined
}

// ── quota cookie 登录态刷新（quota:refresh-cookie invoke 通道）────────

/**
 * 触发 main 隐藏窗口刷新器续期 cookie 登录态（导出新 cookie 串经返回值回本进程——
 * main 不落盘，调用方走 quota.configure 保存链由 runtime 单点写 secrets 文件）。
 * main 侧 handler 保证业务失败也 resolve ok:false + error（见
 * apps/electron/main/quota/quota-cookie-ipc.ts 错误契约），本封装不 reject。
 * 无 IPC（web/mock）→ ok:false：自动触发链静默保留原失败展示，手动入口显示失败文案。
 */
export function refreshQuotaCookie(payload: QuotaRefreshCookiePayload): Promise<QuotaRefreshCookieResult> {
  return api?.refreshQuotaCookie(payload)
    ?? Promise.resolve({ ok: false, error: 'refreshQuotaCookie unavailable' })
}

// ── 远程互连（rl:* 族，desktop-remote-connect M1 renderer 流）─────────────
// 契约类型 SSOT = @taiji/shared remote-link.ts（RemoteLinkStatus / RemoteLinkFailureKind /
// RemoteHostView，main / renderer 共同 import，禁本地重抄形状）。electronAPI 方法面的
// 签名在本文件本地声明（下方 RemoteLinkBridge）——preload 由 main 开发流实现，集成期
// 以本接口对账；api 访问走可选链窄化（onBrowserState 同款），旧 preload 未暴露时降级。
// 降级口径对齐远程访问段：读降级是合法空态（idle / 空清单），写降级一律拒绝（写操作
// 假成功会让用户以为已连接/已保存，红线②）。

/** rl:connect 入参（subagentId 或 host/port/token 二选一；save/name 请求 main 落存档） */
export interface RemoteLinkConnectPayload {
  subagentId?: string
  host?: string
  port?: number
  token?: string
  name?: string
  save?: boolean
}

/** rl:connect 回执：ok:false 时 failure 是 RemoteLinkFailureKind 闭集归因键 */
export type RemoteLinkConnectResult = { ok: true } | { ok: false; failure: RemoteLinkFailureKind; detail: string }

/** rl:hosts:save 入参（id 缺省 = 新建；token 缺省 = 保留原值） */
export interface RemoteHostSavePayload {
  id?: string
  name: string
  host: string
  port: number
  token?: string
}

/** rl:* 族 electronAPI 方法面（main 流按此暴露；集成期对账锚点） */
interface RemoteLinkBridge {
  rlGetStatus(): Promise<RemoteLinkStatus>
  rlOnStatusUpdated(cb: (s: RemoteLinkStatus) => void): () => void
  rlConnect(payload: RemoteLinkConnectPayload): Promise<RemoteLinkConnectResult>
  rlDisconnect(): Promise<void>
  rlRestartRuntime(): Promise<{ ok: true } | { ok: false; detail: string }>
  rlDiscover(): Promise<RemoteDiscoverResult>
  rlOnDiscoverResult(cb: (h: DiscoveredHost) => void): () => void
  rlHostsList(): Promise<RemoteHostView[]>
  rlHostsSave(payload: RemoteHostSavePayload): Promise<RemoteHostView>
  rlHostsRemove(payload: { id: string }): Promise<void>
}

/** api 到 rl 桥的窄化视图（旧 preload 缺方法 → undefined，各封装据此降级） */
const rl = api as (RemoteLinkBridge & NonNullable<typeof api>) | undefined

/** 读降级空态：无连接（面板/侧栏按 idle 渲染，不产假状态） */
const RL_STATUS_FALLBACK: RemoteLinkStatus = { phase: 'idle' }

/** 读取远程连接状态快照。无 IPC（web/mock / 旧 preload）返回 idle 空态 */
export function rlGetStatus(): Promise<RemoteLinkStatus> {
  return rl?.rlGetStatus() ?? Promise.resolve(RL_STATUS_FALLBACK)
}

/** 订阅远程连接状态推送，返回取消订阅函数。无 IPC 返回 no-op */
export function rlOnStatusUpdated(cb: (s: RemoteLinkStatus) => void): () => void {
  return rl?.rlOnStatusUpdated(cb) ?? (() => {})
}

/** 写降级统一拒绝文案（写操作不假成功，语义对齐 REMOTE_ACCESS_WRITE_UNAVAILABLE） */
const RL_WRITE_UNAVAILABLE = '远程连接仅在桌面应用中可用'

/** 发起远程连接。无 IPC 拒绝 */
export function rlConnect(payload: RemoteLinkConnectPayload): Promise<RemoteLinkConnectResult> {
  return rl?.rlConnect(payload) ?? Promise.reject(new Error(RL_WRITE_UNAVAILABLE))
}

/** 断开远程连接。无 IPC 时 no-op（断开目标本就不存在） */
export function rlDisconnect(): Promise<void> {
  return rl?.rlDisconnect() ?? Promise.resolve()
}

/** 请求远端 runtime 受控重启。无 IPC 拒绝 */
export function rlRestartRuntime(): Promise<{ ok: true } | { ok: false; detail: string }> {
  return rl?.rlRestartRuntime() ?? Promise.reject(new Error(RL_WRITE_UNAVAILABLE))
}

/** 局域网扫描（用户触发一次性）。无 IPC 拒绝 */
export function rlDiscover(): Promise<RemoteDiscoverResult> {
  return rl?.rlDiscover() ?? Promise.reject(new Error(RL_WRITE_UNAVAILABLE))
}

/** 订阅扫描发现主机推送（渐进渲染提示）。无 IPC 返回 no-op */
export function rlOnDiscoverResult(cb: (h: DiscoveredHost) => void): () => void {
  return rl?.rlOnDiscoverResult(cb) ?? (() => {})
}

/** 读取已保存的远程主机清单（token 已剥离的 RemoteHostView）。无 IPC 返回空清单 */
export function rlHostsList(): Promise<RemoteHostView[]> {
  return rl?.rlHostsList() ?? Promise.resolve([])
}

/** 保存远程主机记录。无 IPC 拒绝 */
export function rlHostsSave(payload: RemoteHostSavePayload): Promise<RemoteHostView> {
  return rl?.rlHostsSave(payload) ?? Promise.reject(new Error(RL_WRITE_UNAVAILABLE))
}

/** 移除远程主机记录（主机存档与 keychain 凭据一并清除）。无 IPC 拒绝 */
export function rlHostsRemove(payload: { id: string }): Promise<void> {
  return rl?.rlHostsRemove(payload) ?? Promise.reject(new Error(RL_WRITE_UNAVAILABLE))
}
