// apps/electron/preload/preload.ts
import { contextBridge, ipcRenderer } from 'electron'
import type { LatestReleaseInfo, UpdateStage, UpdateSettings, UpdateErrorPayload, ProxyTestResult, LaunchResult, UpdateCheckResult, UpdateInstallResult, CompatibleRestartCapability, PiGuidance, RendererLogPayload, ImageCacheWritePayload, ImageCacheWriteResult, DebugRunLogRetentionResult, DiagnosticExportBundlePayload, DiagnosticExportBundleResult, SessionJsonlExportPayload, SessionJsonlExportResult, RemoteAccessInfo, ShieldsFacesPayload, OverlayContentKind, BrowserFrameState, LocalFileReadResult, ArtifactCachePutPayload, ArtifactCachePutResult, ArtifactLoopbackUrlPayload, ArtifactLoopbackUrlResult, RuntimeTargetSnapshot, QuotaRefreshCookiePayload, QuotaRefreshCookieResult, ReadFontBytesResult, RendererHeapSample, RemoteLinkStatus, RemoteLinkFailureKind, RemoteHostView } from '@taiji/shared'
import { RENDERER_LOG, IMAGE_CACHE_WRITE, DEBUG_RUN_LOG_RETENTION, DIAGNOSTICS_EXPORT_BUNDLE, DIAGNOSTICS_HEAP_SAMPLE, SESSION_EXPORT_JSONL, LOCAL_FILE_READ, ARTIFACT_CACHE_PUT, ARTIFACT_LOOPBACK_URL, QUOTA_REFRESH_COOKIE,
  RUNTIME_PORT, RUNTIME_ERROR, RUNTIME_RESTARTING, RUNTIME_FAILED, GET_RUNTIME_TARGET_SNAPSHOT, GET_RUNTIME_START_ERROR, RUNTIME_RESTART,
  RL_GET_STATUS, RL_STATUS_UPDATED, RL_CONNECT, RL_DISCONNECT, RL_RESTART_RUNTIME, RL_DISCOVER, RL_DISCOVER_RESULT, RL_HOSTS_LIST, RL_HOSTS_SAVE, RL_HOSTS_REMOVE,
  CREATE_WINDOW, GET_WINDOWS, FOCUS_WINDOW, WINDOW_LIST_UPDATED, WINDOW_MINIMIZE, WINDOW_TOGGLE_MAXIMIZE, WINDOW_TOGGLE_FULLSCREEN, WINDOW_IS_FULLSCREEN, WINDOW_CLOSE, FULLSCREEN_CHANGED, TERMINAL_FOCUS_CHANGED,
  PICK_DIRECTORY, PICK_FILE, OPEN_EXTERNAL, REVEAL_IN_FOLDER, GET_DATA_DIR,
  SHORTCUT, SHORTCUT_FORWARD,
  BROWSER_CREATE, BROWSER_NAVIGATE, BROWSER_HIDE, BROWSER_SHOW, BROWSER_FOCUS, BROWSER_SET_RECT, BROWSER_DESTROY, BROWSER_BACK, BROWSER_FORWARD, BROWSER_SET_ZOOM, BROWSER_GET_ZOOM, BROWSER_GET_SELECTION, BROWSER_OVERLAY_STATE, BROWSER_SHIELDS, BROWSER_FORWARD_KEYS, BROWSER_STATE,
  UPDATE_CHECK, UPDATE_DOWNLOAD, UPDATE_INSTALL, UPDATE_GET_PRELOADED, UPDATE_GET_LAUNCH_RESULT, PI_GET_GUIDANCE, PI_RETRY_SETUP, PI_GUIDANCE_CHANGED, UPDATE_GET_PROXY_CONFIG, UPDATE_SET_PROXY_CONFIG, UPDATE_TEST_PROXY, UPDATE_GET_PENDING, UPDATE_GET_SETTINGS, UPDATE_GET_COMPATIBLE_RESTART_CAPABILITY, UPDATE_SET_SETTINGS, UPDATE_OPEN_MANUAL_DIR, UPDATE_PROGRESS, UPDATE_ERROR,
  GET_REMOTE_ACCESS_INFO, ROTATE_REMOTE_ACCESS_TOKEN, SET_REMOTE_ACCESS_ENABLED,
  SOUND_LIST, SOUND_PLAY, READ_FONT_BYTES } from '@taiji/shared'

// local-file 源码读取与 artifact:* 缓存拉取链的 payload 类型（LocalFileReadResult /
// ArtifactCachePut* / ArtifactLoopbackUrl*）定义 SSOT = `packages/shared/src/ipc-payloads.ts`
// （C-comm-22 唯一类型源），本文件只 import 用于 ElectronAPI 方法签名——从前在此处另立
// 一份副本会与 main / renderer 侧静默漂移。

export interface ElectronAPI { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  /**
   * 监听 runtime 目标快照推送（connection-datasync-ssot §6.1：channel 不变、载荷从
   * 裸端口号升级为 RuntimeTargetSnapshot——supervisor spawn 成功/重启成功/幂等重播时广播，
   * renderer 连接控制器按 seq 裁决是否切换连接目标）。
   */
  onRuntimePort(callback: (snapshot: RuntimeTargetSnapshot) => void): () => void
  /** 监听 runtime 启动失败事件 */
  onRuntimeError(callback: (error: { message: string }) => void): () => void
  /**
   * 获取最近一次 runtime 启动失败原因（RD-3#2；null = 无已知失败，成功启动后清除）。
   * onRuntimeError 推送可能早于 renderer 订阅安装（boot 竞态，webContents.send 静默丢失），
   * 连接编排 init 时经此拉取兜底——对齐「时序竞争必须主动拉取」既有规则。
   */
  getRuntimeStartError(): Promise<string | null>
  /** 监听 runtime 崩溃后重启中事件（supervisor 正在拉起新实例） */
  onRuntimeRestarting(callback: (payload: { attempt: number }) => void): () => void
  /** 监听 runtime 重启用尽事件（需用户手动重试） */
  onRuntimeFailed(callback: (payload: { attempts: number; message: string }) => void): () => void
  /** 请求手动重启 runtime（用户从「runtime 不可用」状态条点重试触发） */
  restartRuntime(): Promise<void>
  /** 监听快捷键事件（替代 @tauri-apps/api/event 的 listen('shortcut')） */
  onShortcut(callback: (type: string) => void): () => void
  /**
   * 拉取当前连接目标快照（connection-datasync-ssot §6.1 单一权威连接目标）：
   * {seq, runtimeId, port, token} 并置读取，未启动（无 runtime / mock）为 null。
   * renderer 启动与重连前经此拉取；runtime-port 广播载荷同形态。
   */
  getRuntimeTargetSnapshot(): Promise<RuntimeTargetSnapshot | null>
  // ── 窗口管理 ──────────────────────────────────────────────────
  /** 创建新窗口，可选携带 sessionId 迁移 */
  createWindow(sessionId?: string): Promise<{ windowId: string }>
  /** 获取所有窗口状态列表 */
  getWindows(): Promise<import('@taiji/shared').WindowState[]>
  /** 聚焦指定窗口 */
  focusWindow(windowId: string): Promise<void>
  /** 监听窗口列表变化事件（创建/关闭/更新） */
  onWindowListUpdated(callback: () => void): () => void
  /** 打开目录选择对话框（defaultPath 失效时主进程自动回退到 ~） */
  pickDirectory(options?: { title?: string; defaultPath?: string }): Promise<{
    canceled: boolean
    path: string | null
  }>
  /** 打开文件选择对话框（filters 控制文件类型过滤，defaultPath 失效时主进程自动回退到 ~） */
  pickFile(options?: {
    title?: string
    defaultPath?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }): Promise<{
    canceled: boolean
    path: string | null
  }>
  /** 经 main 三关内容校验与凭据目录禁区检查后读取字体字节（导入/启动重放共用） */
  readFontBytes(path: string): Promise<ReadFontBytesResult>
  /** 在默认浏览器中打开外部链接 */
  openExternal(url: string): Promise<void>
  /** 在文件管理器中显示文件（trace MALFORMED 行「打开所在目录」；main 校验绝对路径后
   *  shell.showItemInFolder，返回是否放行） */
  revealInFolder(filePath: string): Promise<boolean>
  /**
   * 读产物子树内文件内容（chat-html-support §8.2 S3）：DetailPane 变更集/文件树产物源码
   * 读取（useDetailPane `loadPreviewContent`）——产物目录在 session cwd 外，runtime
   * file.read 的 cwd 守门不可达。[remote-host-parity F14/E24] html 预览源码态的消费已
   * 退役（改走票据通道 readBinary），本通道本体保留给非 html 消费。谓词与 local-file
   * 协议 handler 同一模块函数，准入前缀同为产物子树
   * `<dataDir>/ext-sessions/<sid>/artifacts/**`（收窄范围），越界返回 `out_of_whitelist`
   * （不触 fs），消费方回落既有 cwd 通道。
   */
  localFileRead(absPath: string): Promise<LocalFileReadResult>
  /**
   * [remote-host-parity E9/F11] 产物字节原子写入客户端会话树 html-cache 域：renderer 经
   * WS `file.readBinary` 拉到产物字节后委托 main 落盘
   * `<dataDir>/ext-sessions/<sid>/html-cache/<artifacts-rel-path>`（tmp+rename 原子替换，
   * relPath 归属校验越界拒）。写入失败回结构化 reason，不抛错。
   */
  artifactCachePut(payload: ArtifactCachePutPayload): Promise<ArtifactCachePutResult>
  /**
   * [remote-host-parity E10/F11] 取带本地票据的 loopback 预览 URL：sandbox iframe 以它
   * 加载 html-cache 缓存副本。票据由 main 进程内存签发（应用生命周期，绑定 sessionId，
   * 不落盘不进日志）；loopback 端点未就绪回 `unavailable`。
   */
  artifactLoopbackUrl(payload: ArtifactLoopbackUrlPayload): Promise<ArtifactLoopbackUrlResult>
  /** 监听 macOS 全屏状态变化 */
  onFullscreenChanged(callback: (payload: { isFullscreen: boolean }) => void): () => void
  // ── 窗口控制（三平台自绘红黄绿点击，ADR-0200）─────────────────
  /** 最小化当前窗口 */
  windowMinimize(): Promise<void>
  /** 最大化/还原切换 */
  windowToggleMaximize(): Promise<void>
  /** 全屏/还原切换（mac 绿钮语义；ChromeCapabilities.greenButtonAction='fullscreen' 时绿钮走此通道） */
  windowToggleFullscreen(): Promise<void>
  /** 查询当前窗口全屏态 */
  windowIsFullscreen(): Promise<boolean>
  terminalFocusChanged(focused: boolean): void
  /** 关闭当前窗口 */
  windowClose(): Promise<void>
  // ── Browser drawer（嵌入式浏览器）─────────────────────────────
  /** 创建 WebContentsView 并 attach 到指定窗口（初始隐藏）。
   *  失败 reject（display-containers §7.4 错误通道）：window 失联/已销毁等创建失败时
   *  Promise reject 带原因，caller catch 落错误占位（重试 = create + show + navigate） */
  browserCreate(sessionId: string, windowId: string): Promise<void>
  /** 导航到指定 URL */
  browserNavigate(sessionId: string, url: string): Promise<void>
  /** 隐藏 view（keep-alive，不销毁） */
  browserHide(sessionId: string): Promise<void>
  /** 显示请求（恢复最近 rect）。收敛到显示收敛谓词（§7.4 show 统一谓词）：
   *  show 当且仅当「浮层开 ∧ 内容 browser ∧ 无错误态 ∧ 无相交 shieldsView 面」，
   *  谓词为假时保持/进入隐藏（非失败） */
  browserShow(sessionId: string): Promise<void>
  /** 切换可见 view 到指定 session。浮层随行豁免（§5.1 规则 5）：浮层开 ∧ 内容 browser 时
   *  换显整体豁免（view 保持发起会话的）；非显示收敛谓词态只隐藏不显示（防残影复活） */
  browserFocus(sessionId: string): Promise<void>
  /** 设置 view 位置/尺寸（CSS px = DIP，不乘 dpr；renderer 经 getBoundingClientRect 推送） */
  browserSetRect(sessionId: string, rect: { x: number; y: number; width: number; height: number }): Promise<void>
  /** 销毁 view（removeChildView + webContents.destroy）。会话删除级联：浮层当前内容是该会话时
   *  主进程侧浮层态同步复位；其它会话的 view/浮层不动 */
  browserDestroy(sessionId: string): Promise<void>
  /** 后退（Wave 5 历史；sessionId 不存在或无法后退时无操作） */
  browserBack(sessionId: string): Promise<void>
  /** 前进（Wave 5 历史；sessionId 不存在或无法前进时无操作） */
  browserForward(sessionId: string): Promise<void>
  /** 设置缩放因子（1.0=100%；Wave 5） */
  browserSetZoom(sessionId: string, factor: number): Promise<void>
  /** 读取当前缩放因子（Wave 5；sessionId 不存在返回 1.0） */
  browserGetZoom(sessionId: string): Promise<number>
  /** 读取 WebContentsView 内当前选区文本 + URL（二期扩展点，Wave 6 预留） */
  browserGetSelection(sessionId: string): Promise<{ text: string; url: string }>
  /** 显示收敛事实源之一（display-containers §7.4）：浮层开合/内容切换上报。
   *  契约：BrowserPane 挂载/重开前先上报（谓词事实先于 show 请求）；浮层关闭/换出 browser
   *  内容时立即上报——主进程侧联动隐藏 view（keep-alive）。非法 payload reject（error envelope） */
  browserSetOverlayState(state: {
    open: boolean
    /** 词表单源 = @taiji/shared OverlayContentKind（browser:overlay-state payload 契约） */
    content: OverlayContentKind | null
    sessionId: string | null
  }): Promise<void>
  /** 显示收敛事实源之一（§5.1 规则 6② / §6.7）：shieldsView 遮蔽视图**全量**上报（替换语义）。
   *  fullscreen=true 无条件隐藏 view；非全屏遮罩与 view 矩形几何相交才隐藏（双阈值空间滞回），
   *  成员开态内 rect 变化（横幅改宽）也须重报。非法 payload reject（error envelope） */
  browserSetShields(payload: ShieldsFacesPayload): Promise<void>
  /** 转发键清单全量上报（§7.4 [MANDATORY]）：初始化 / settings 重录快捷键 / renderer 重载时调。
   *  入清单约束：仅 mod 前缀组合（mod=meta||ctrl，可带 shift）；裸键/shift-only/alt 组合/Esc
   *  一律拒绝入清单（rejected 返回）。页面聚焦态命中清单的键由主进程转发回本窗处理链 */
  browserSetForwardKeys(keys: string[]): Promise<{ accepted: string[]; rejected: string[] }>
  /** 转发键清单增量（注册/注销）；op 语义同上，违规项进 rejected */
  browserUpdateForwardKeys(delta: {
    add?: string[]
    remove?: string[]
  }): Promise<{ accepted: string[]; rejected: string[] }>
  /** 监听 view 转发的 app 快捷键族（主进程 before-input-event 命中清单后转发）。
   *  renderer 注册处按 accelerator 派发各自注册动作；容器键（⌃`/⌘W）不经此通道（走 onShortcut） */
  onBrowserForwardKey(callback: (payload: { accelerator: string }) => void): () => void
  /** 监听 browser 状态变化（url/isLoading/error/processGone/canGoBack/canGoForward/zoomFactor，
   *  主进程 did-navigate 等事件推送），返回取消订阅函数。
   *  载荷形态 SSOT = @taiji/shared BrowserFrameState（browser:state 通道契约，C-comm-22）。
   *  两类错误占位区分（§5.3）：processGone 非 null → 「创建失败/进程崩溃」占位（重试 = create + show +
   *  navigate）；error 非 null → 「页面加载失败」占位。两者非 null 时 view 已被主进程联动隐藏 */
  onBrowserState(callback: (state: BrowserFrameState) => void): () => void
  // ── 自动升级检测 ──────────────────────────────────────────────
  /**
   * 检测最新可用版本。
   * @param opts.force 强制刷新缓存（默认走 1h 缓存）
   * @returns UpdateCheckResult：info 为新版信息（无新版/失败/未注入为 null）；
   *   rateLimited=true 表示限额退避中（RM2.3 信号透传，renderer 显示非侵入提示）
   */
  checkForUpdate(opts?: { force?: boolean }): Promise<UpdateCheckResult>
  // ── 自动升级执行（w3）──────────────────────────────────────────
  /**
   * 拆分升级流程的下载阶段：版本解析（main 权威）+ 下载 + 校验 + 写入预下载产物元信息。
   * 下载成功后状态进入 'downloaded'，前端可调 updateInstall 触发安装。
   * @param version 请求的目标版本号（renderer 只传意图，release 数据由 main 权威解析）
   * @returns downloaded=true 表示下载完成
   */
  updateDownload(version: string): Promise<{ downloaded: boolean }>
  /**
   * 拆分升级流程的安装阶段：从预下载产物读取 release + filePath，执行替换 + 触发重启。
   * install 权威源是预下载产物（不信任前端传入的 release，堵装错版本漏洞）。
   * @returns UpdateInstallResult：triggerRestart=true 表示升级已触发、app 即将退出重启；
   *   version 为实装版本（手动认领与后台预下载并发覆写时可能与 UI 确认版本不一致，
   *   renderer 进入 restarting 态前据此对齐 state.latestRelease——update-network-resilience D2）
   */
  updateInstall(): Promise<UpdateInstallResult>
  /** 读取兼容重启能力；只读通道，不触发重启。 */
  getCompatibleRestartCapability(): Promise<CompatibleRestartCapability>
  /**
   * 读取预下载产物信息（供前端判断是否已下载完成）。
   * @returns 有效的 { release, filePath }，无预下载产物/损坏返回 null
   */
  getPreloaded(): Promise<{ release: LatestReleaseInfo; filePath: string } | null>
  /**
   * 读取启动结果（升级成功/失败/回滚通知）。
   * main 侧一次性缓存：首次调用返回结果并清空，后续调用返回 null。
   */
  getLaunchResult(): Promise<LaunchResult | null>
  getPiGuidance(): Promise<PiGuidance | null>
  retryPiSetup(): Promise<PiGuidance | null>
  onPiGuidanceChanged(callback: (guidance: PiGuidance | null) => void): () => void
  /** 监听升级进度事件（stage + percent 0-100），返回取消订阅函数 */
  onUpdateProgress(callback: (payload: { stage: UpdateStage; percent: number }) => void): () => void
  /** 监听升级错误事件（stage + message + errorCode + suggestion），返回取消订阅函数 */
  onUpdateError(callback: (payload: UpdateErrorPayload) => void): () => void
  /**
   * 打开手动升级产物目录（update-network-resilience D9 设置页手动通道）。
   * main 侧先幂等建目录（用户无需手动创建）再 shell.openPath 打开；打开失败时 reject
   * （Error.message 含 openPath 返回的错误字符串）。
   */
  openUpdateManualDir(): Promise<{ success: boolean }>
  // ── 代理配置 ────────────────────────────────────────────────────
  /** 获取当前代理配置 */
  /**
   * 获取数据目录（~ 缩写展示路径）。dev=~/.taiji-dev，prod=~/.taiji。
   * Settings 强制目录展示动态化用（避免硬编码 ~/.taiji 误导 dev 排查）。
   */
  getDataDir(): Promise<string>
  /**
   * 目录选择 dialog（v2 §3 LoadPaths 注入用）：返回选中目录路径，取消/无聚焦窗口返回 null。
   * 复用 pick-directory handler（dialog.showOpenDialog openDirectory），封装为 string|null 形态
   * 对齐 ui 层 ChooseDirectoryFn 契约（LoadPaths onChooseDirectory 消费）。
   */
  chooseDirectory(): Promise<string | null>
  // ── remote-access（设置面板连接信息：配置读取 / token 轮换 / 开关切换）──
  /** 读取远程访问配置 + LAN 地址候选（urls 不含 token，面板自行拼接 `?token=`） */
  getRemoteAccessInfo(): Promise<RemoteAccessInfo>
  /** 轮换 remote token（main 重写文件即生效，不触发重启），返回最新连接信息 */
  rotateRemoteAccessToken(): Promise<RemoteAccessInfo>
  /** 切换远程访问开关（免重启换绑，M2：ack 失败时 main 按四分派处置后 reject——in-flight/reverted-to 恢复点击前值，其余回查 /health 绑定面再落盘），返回最新连接信息 */
  setRemoteAccessEnabled(enabled: boolean): Promise<RemoteAccessInfo>
  // ── 远程互连 RuntimeLink（desktop-remote-connect M1，rl:* 通道族）──
  // renderer 不发起出站 WS、不接触裸 token（hostInfo/token 面经 RemoteHostView 收窄；
  // connect 直连部件里的 token 是「上行交给 main」方向，不回传）。
  /** 读取远程连接状态快照（RemoteLinkStatus；拉为主对齐 ADR-0097）。 */
  rlGetStatus(): Promise<RemoteLinkStatus>
  /** 订阅远程连接状态推送（与 rlGetStatus 同形载荷；相位变化即时推，纯 RTT 节流 ~5s）。 */
  rlOnStatusUpdated(callback: (status: RemoteLinkStatus) => void): () => void
  /**
   * 发起远程连接（带 recordId = 按存档连；带 host/port/token = 直连，save=true 落存档）。
   * 两种都先清当前远程态再发起；Promise 在首连终态（connected/failed 分类）resolve。
   */
  rlConnect(payload: { recordId?: string; host?: string; port?: number; token?: string; name?: string; save?: boolean }): Promise<{ ok: true } | { ok: false; failure: RemoteLinkFailureKind; detail: string }>
  /** 断开远程连接（本端主动，不产生 failed 态）。 */
  rlDisconnect(): Promise<void>
  /** 请求重启 runtime（remote 态 = runtime.restart 帧远端执行；local 态 = 委托本机重启）。 */
  rlRestartRuntime(): Promise<{ ok: true } | { ok: false; detail: string }>
  /**
   * 局域网扫描（用户触发一次性；desktop-remote-connect M2 B 期）：完成返回全量结果
   * + 耗时；进行中重复触发被拒（reason in-flight，无并发第二扫描）。
   */
  rlDiscover(): Promise<import('@taiji/shared').RemoteDiscoverResult>
  /** 订阅扫描发现的单台主机推送（渐进渲染提示；终态以 rlDiscover 快照对账）。 */
  rlOnDiscoverResult(callback: (host: import('@taiji/shared').DiscoveredHost) => void): () => void
  /** 列出已保存主机（RemoteHostView[]，token 不离开 main 进程）。 */
  rlHostsList(): Promise<RemoteHostView[]>
  /** 保存主机记录（新建/编辑共用；编辑态 token 缺省 = 保留原值）。 */
  rlHostsSave(payload: { id?: string; name: string; host: string; port: number; token?: string }): Promise<RemoteHostView>
  /** 删除主机记录（按 id；目标态语义，重复删除幂等）。 */
  rlHostsRemove(payload: { id: string }): Promise<void>
  getProxyConfig(): Promise<import('@taiji/shared').IProxyConfig>
  /** 保存代理配置 */
  setProxyConfig(config: import('@taiji/shared').IProxyConfig): Promise<void>
  /** 测试代理连接 */
  testProxy(config: import('@taiji/shared').IProxyConfig): Promise<ProxyTestResult>
  // ── 升级提醒持久化标志（功能 1：常驻提醒）──────────────────────────
  /**
   * 读取升级提醒持久化标志（app 启动时调用以恢复「可升级」提醒）。
   * @returns 仍有效的 pending release（有新版待升级），无新版/已升级/失败返回 null
   */
  getPendingUpdate(): Promise<LatestReleaseInfo | null>
  // ── 升级设置（功能 2：预下载开关）──────────────────────────────
  /** 读取升级设置（预下载开关等） */
  getUpdateSettings(): Promise<UpdateSettings>
  /** 保存升级设置（局部更新：只传要修改的字段） */
  setUpdateSettings(settings: Partial<UpdateSettings>): Promise<{ success: boolean }>
  // ── 系统提示音（跨平台：mac afplay / linux paplay / win 返 wav base64）──
  /** 列出当前平台可用的系统提示音（existsSync 过滤后的精选清单） */
  listSystemSounds(): Promise<{ platform: string; sounds: Array<{ id: string; name: string }> }>
  /**
   * 播放系统提示音。mac/linux 由 main spawn 命令播放；win 返回 wav base64
   * 由 renderer 用 new Audio() 播（wav 是 Chromium 原生格式）。
   * 失败静默 resolve（提示音失败不阻塞对话流）。
   *
   * @param name 声音 id；不在当前平台精选清单内时，若提供 kind 则回落到平台默认（W3 跨平台失效兜底）
   * @param kind 逻辑分类（成功/失败），用于跨平台失效时回落到对应默认；试听已知声音可不传
   */
  playSystemSound(name: string, kind?: 'success' | 'error'): Promise<{ audioData?: string; mimeType?: string }>
  // ── renderer 错误上报（D2）─────────────────
  /**
   * 上报 renderer 全局错误（三件套：app.config.errorHandler / window error /
   * unhandledrejection 捕获后经此落盘 main 侧 renderer-error-<date>.log）。
   * main 按 windowId 限流（每窗口每分钟 100 条）；windowId 由 main 从 event 权威读取，
   * 不在 payload 内（不信任 renderer 自报）。失败时 invoke reject——调用方（error-reporter）
   * 必须静默消化，日志通道故障不得再炸 renderer。
   */
  reportRendererLog(payload: RendererLogPayload): Promise<void>
  // ── renderer 堆采样上报（fix-renderer-crash-recovery F5）─────────────────
  /**
   * 上报一拍 renderer 堆采样（diagnostics:heap-sample；事件边界采样，boot heap-observer
   * 调用）。main 侧 mainLogger 落盘 + 记 per-webContents 最近一拍（render-process-gone
   * 崩溃行 lastHeapSample 取证）。失败时不 reject（main handler 零抛错）；
   * **禁止复用 reportRendererLog 通道**（错误取证通道，不混诊断数据）。
   */
  reportHeapSample(payload: RendererHeapSample): Promise<void>
  // ── toolResult 图片落盘（D6-⑨ / u7）─────────────────
  /**
   * 委托 main 落盘 toolResult base64 图片（renderer 无 fs）。images 数组序 = 落盘序
   * （hydrate 批量为新→旧，live 单图为单元素）；main 幂等（sha256 命中跳过写）+ 单
   * session 64MB size 帽（超帽即停，quota-full 由 core 编排层记账渲染占位）。
   * 失败/畸形 payload 不 reject（main handler 零抛错，返回逐图 invalid/quota-full 结果）。
   */
  imageCacheWrite(payload: ImageCacheWritePayload): Promise<ImageCacheWriteResult>
  // ── 验收调试口（A9②；无鉴权，不进产品 UI）─────────────────
  /**
   * 手动触发 main 侧 logs/ 保留期清理扫描一次（runLogRetentionNow，与 main-logger init
   * / 每日定时器同一函数）。**验收调试入口，仅 dev 调试用途，renderer 产品代码不得调用**。
   * 返回本次扫描统计 {scanned, removed}；永不 reject（清理扫描自身零抛错语义）。
   */
  debugRunLogRetention(): Promise<DebugRunLogRetentionResult>
  // ── 诊断包导出（crash-forensics §3.3 D6 / u3a）─────────────────
  /**
   * 导出诊断包：main 先弹保存对话框（用户自选保存位置；payload.defaultPath 为初始目录），
   * 打包双登记清单 + 日志尾部 + 水位摘录 + 触发状态表 + summary.md 为 zip。永不 reject——
   * 返回三态（exported 携带产物路径与摘要含知情文案 privacyNotice / canceled 用户取消
   * / error 携带具体 errno），调用方（u3b）按 status 分支展示。
   */
  exportDiagnosticBundle(payload?: DiagnosticExportBundlePayload): Promise<DiagnosticExportBundleResult>
  // ── 会话 JSONL 导出 ───────────
  /**
   * 导出会话 JSONL：main 校验源路径位于会话文件三棵树（`<piAgentDir>/sessions|subagents|btw`）
   * 后弹保存对话框（用户确认落点），fs.promises.copyFile 直复制。永不 reject——返回三态
   * （exported 携带产物路径与字节数 / canceled 用户取消 / error 携带具体错误码），调用方按
   * status 分支展示。
   */
  exportSessionJsonl(payload: SessionJsonlExportPayload): Promise<SessionJsonlExportResult>
  // ── cookie 登录态刷新（quota:refresh-cookie）──
  /**
   * 刷新 cookie 类 provider 的登录态：main 创建隐藏窗口（独立 persist partition）加载
   * 平台页，轮询额度 API 直到 HTTP 200 后导出该 session 的 cookie 以 0600 写回
   * `<dataDir>/secrets/<providerId>-cookie.txt`（runtime 查询直读该文件，写盘即生效）。
   * 登录态失效时窗口转可见等用户完成登录（120s 超时）。执行失败 resolve ok:false +
   * error 文案（永不 reject）；非法 payload（fetcherId 不在刷新目标注册表）reject。
   */
  refreshQuotaCookie(payload: QuotaRefreshCookiePayload): Promise<QuotaRefreshCookieResult>
}

contextBridge.exposeInMainWorld('electronAPI', {
  onRuntimePort: (callback: (snapshot: RuntimeTargetSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: RuntimeTargetSnapshot) => callback(snapshot)
    ipcRenderer.on(RUNTIME_PORT, handler)
    return () => ipcRenderer.removeListener(RUNTIME_PORT, handler)
  },
  onRuntimeError: (callback: (error: { message: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, error: { message: string }) => callback(error)
    ipcRenderer.on(RUNTIME_ERROR, handler)
    return () => ipcRenderer.removeListener(RUNTIME_ERROR, handler)
  },
  // RD-3#2：启动失败真因拉取（boot 竞态兜底，main 侧 get-runtime-start-error 只读 handler）
  getRuntimeStartError: () => ipcRenderer.invoke(GET_RUNTIME_START_ERROR),
  onRuntimeRestarting: (callback: (payload: { attempt: number }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { attempt: number }) => callback(payload)
    ipcRenderer.on(RUNTIME_RESTARTING, handler)
    return () => ipcRenderer.removeListener(RUNTIME_RESTARTING, handler)
  },
  onRuntimeFailed: (callback: (payload: { attempts: number; message: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { attempts: number; message: string }) => callback(payload)
    ipcRenderer.on(RUNTIME_FAILED, handler)
    return () => ipcRenderer.removeListener(RUNTIME_FAILED, handler)
  },
  restartRuntime: () => ipcRenderer.invoke(RUNTIME_RESTART),
  onShortcut: (callback: (type: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, type: string) => callback(type)
    ipcRenderer.on(SHORTCUT, handler)
    return () => ipcRenderer.removeListener(SHORTCUT, handler)
  },
  getRuntimeTargetSnapshot: () => ipcRenderer.invoke(GET_RUNTIME_TARGET_SNAPSHOT),

  // ── 窗口管理 ──────────────────────────────────────────────────
  createWindow: (sessionId?: string) => ipcRenderer.invoke(CREATE_WINDOW, { sessionId }),
  getWindows: () => ipcRenderer.invoke(GET_WINDOWS),
  focusWindow: (windowId: string) => ipcRenderer.invoke(FOCUS_WINDOW, windowId),
  onWindowListUpdated: (callback: () => void) => {
    const handler = () => callback()
    ipcRenderer.on(WINDOW_LIST_UPDATED, handler)
    return () => ipcRenderer.removeListener(WINDOW_LIST_UPDATED, handler)
  },
  pickDirectory: (options?: { title?: string; defaultPath?: string }) =>
    ipcRenderer.invoke(PICK_DIRECTORY, options),
  pickFile: (options?: {
    title?: string
    defaultPath?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }) => ipcRenderer.invoke(PICK_FILE, options),
  readFontBytes: (path: string) => ipcRenderer.invoke(READ_FONT_BYTES, { path }),
  openExternal: (url: string) => ipcRenderer.invoke(OPEN_EXTERNAL, url),
  revealInFolder: (filePath: string) => ipcRenderer.invoke(REVEAL_IN_FOLDER, filePath),
  // 通道名 SSOT = @taiji/shared 的 LOCAL_FILE_READ / ARTIFACT_CACHE_PUT / ARTIFACT_LOOPBACK_URL
  // （packages/shared/src/ipc-channels.ts）；main 侧 gateway/local-file-handlers 与
  // artifact/html-cache-ipc 同 import——两侧禁止字面量分叉。同族 localFileServable 已随
  // html 预览白名单制退役删除（remote-host-parity F14/E23）。
  localFileRead: (absPath: string) => ipcRenderer.invoke(LOCAL_FILE_READ, absPath),
  artifactCachePut: (payload: ArtifactCachePutPayload) => ipcRenderer.invoke(ARTIFACT_CACHE_PUT, payload),
  artifactLoopbackUrl: (payload: ArtifactLoopbackUrlPayload) => ipcRenderer.invoke(ARTIFACT_LOOPBACK_URL, payload),
  onFullscreenChanged: (callback: (payload: { isFullscreen: boolean }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { isFullscreen: boolean }) => callback(payload)
    ipcRenderer.on(FULLSCREEN_CHANGED, handler)
    return () => ipcRenderer.removeListener(FULLSCREEN_CHANGED, handler)
  },
  // ── 窗口控制（三平台自绘红黄绿点击，ADR-0200）─────────────────
  windowMinimize: () => ipcRenderer.invoke(WINDOW_MINIMIZE),
  windowToggleMaximize: () => ipcRenderer.invoke(WINDOW_TOGGLE_MAXIMIZE),
  /** 全屏切换（mac 绿钮语义；ChromeCapabilities.greenButtonAction='fullscreen' 时绿钮走此通道） */
  windowToggleFullscreen: () => ipcRenderer.invoke(WINDOW_TOGGLE_FULLSCREEN),
  /** 查询当前窗口全屏态（启动同步用） */
  windowIsFullscreen: () => ipcRenderer.invoke(WINDOW_IS_FULLSCREEN),
  terminalFocusChanged: (focused: boolean) => { void ipcRenderer.invoke(TERMINAL_FOCUS_CHANGED, { focused }).catch(() => {}) },
  windowClose: () => ipcRenderer.invoke(WINDOW_CLOSE),
  // ── Browser drawer（嵌入式浏览器）─────────────────────────────
  browserCreate: (sessionId: string, windowId: string) => ipcRenderer.invoke(BROWSER_CREATE, { sessionId, windowId }),
  browserNavigate: (sessionId: string, url: string) => ipcRenderer.invoke(BROWSER_NAVIGATE, { sessionId, url }),
  browserHide: (sessionId: string) => ipcRenderer.invoke(BROWSER_HIDE, sessionId),
  browserShow: (sessionId: string) => ipcRenderer.invoke(BROWSER_SHOW, sessionId),
  browserFocus: (sessionId: string) => ipcRenderer.invoke(BROWSER_FOCUS, sessionId),
  browserSetRect: (sessionId: string, rect: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke(BROWSER_SET_RECT, { sessionId, rect }),
  browserDestroy: (sessionId: string) => ipcRenderer.invoke(BROWSER_DESTROY, sessionId),
  browserBack: (sessionId: string) => ipcRenderer.invoke(BROWSER_BACK, sessionId),
  browserForward: (sessionId: string) => ipcRenderer.invoke(BROWSER_FORWARD, sessionId),
  browserSetZoom: (sessionId: string, factor: number) => ipcRenderer.invoke(BROWSER_SET_ZOOM, { sessionId, factor }),
  browserGetZoom: (sessionId: string) => ipcRenderer.invoke(BROWSER_GET_ZOOM, sessionId),
  browserGetSelection: (sessionId: string) => ipcRenderer.invoke(BROWSER_GET_SELECTION, sessionId),
  browserSetOverlayState: (state: {
    open: boolean
    content: OverlayContentKind | null
    sessionId: string | null
  }) => ipcRenderer.invoke(BROWSER_OVERLAY_STATE, state),
  browserSetShields: (payload: ShieldsFacesPayload) => ipcRenderer.invoke(BROWSER_SHIELDS, payload),
  browserSetForwardKeys: (keys: string[]) => ipcRenderer.invoke(BROWSER_FORWARD_KEYS, { set: keys }),
  browserUpdateForwardKeys: (delta: { add?: string[]; remove?: string[] }) =>
    ipcRenderer.invoke(BROWSER_FORWARD_KEYS, { add: delta.add, remove: delta.remove }),
  onBrowserForwardKey: (callback: (payload: { accelerator: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { accelerator: string }) => callback(payload)
    ipcRenderer.on(SHORTCUT_FORWARD, handler)
    return () => ipcRenderer.removeListener(SHORTCUT_FORWARD, handler)
  },
  onBrowserState: (callback: (state: BrowserFrameState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: BrowserFrameState) => callback(state)
    ipcRenderer.on(BROWSER_STATE, handler)
    return () => ipcRenderer.removeListener(BROWSER_STATE, handler)
  },
  // ── 自动升级检测 ──────────────────────────────────────────────
  checkForUpdate: (opts?: { force?: boolean }) =>
    ipcRenderer.invoke(UPDATE_CHECK, { force: opts?.force }),
  // ── 自动升级执行（w3）──────────────────────────────────────
  updateDownload: (version: string) =>
    ipcRenderer.invoke(UPDATE_DOWNLOAD, { version }),
  // ── 自动升级拆分流程（download → install）──────────────────────
  updateInstall: () => ipcRenderer.invoke(UPDATE_INSTALL),
  getCompatibleRestartCapability: () => ipcRenderer.invoke(UPDATE_GET_COMPATIBLE_RESTART_CAPABILITY),
  getPreloaded: () => ipcRenderer.invoke(UPDATE_GET_PRELOADED),
  getLaunchResult: () => ipcRenderer.invoke(UPDATE_GET_LAUNCH_RESULT),
  getPiGuidance: () => ipcRenderer.invoke(PI_GET_GUIDANCE),
  retryPiSetup: () => ipcRenderer.invoke(PI_RETRY_SETUP),
  onPiGuidanceChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, guidance: PiGuidance | null) => callback(guidance)
    ipcRenderer.on(PI_GUIDANCE_CHANGED, listener)
    return () => ipcRenderer.removeListener(PI_GUIDANCE_CHANGED, listener)
  },
  onUpdateProgress: (callback: (payload: { stage: UpdateStage; percent: number }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { stage: UpdateStage; percent: number }) => callback(payload)
    ipcRenderer.on(UPDATE_PROGRESS, handler)
    return () => ipcRenderer.removeListener(UPDATE_PROGRESS, handler)
  },
  onUpdateError: (callback: (payload: UpdateErrorPayload) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: UpdateErrorPayload) => callback(payload)
    ipcRenderer.on(UPDATE_ERROR, handler)
    return () => ipcRenderer.removeListener(UPDATE_ERROR, handler)
  },
  openUpdateManualDir: () => ipcRenderer.invoke(UPDATE_OPEN_MANUAL_DIR),
  // ── 代理配置 ────────────────────────────────────────────────────
  getDataDir: () => ipcRenderer.invoke(GET_DATA_DIR),
  // v2 §3：chooseDirectory 薄包装 pick-directory handler，返回 path（canceled→null），对齐 ui ChooseDirectoryFn 契约
  chooseDirectory: () =>
    ipcRenderer.invoke(PICK_DIRECTORY).then((r: { canceled: boolean; path: string | null }) => r.path),
  // ── remote-access（设置面板连接信息）────────────────────────
  getRemoteAccessInfo: () => ipcRenderer.invoke(GET_REMOTE_ACCESS_INFO),
  rotateRemoteAccessToken: () => ipcRenderer.invoke(ROTATE_REMOTE_ACCESS_TOKEN),
  setRemoteAccessEnabled: (enabled: boolean) => ipcRenderer.invoke(SET_REMOTE_ACCESS_ENABLED, enabled),
  // ── 远程互连（通道名 SSOT = @taiji/shared 的 rl:* 常量，禁字面量分叉）──
  rlGetStatus: () => ipcRenderer.invoke(RL_GET_STATUS),
  rlOnStatusUpdated: (callback: (status: RemoteLinkStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: RemoteLinkStatus) => callback(status)
    ipcRenderer.on(RL_STATUS_UPDATED, handler)
    return () => ipcRenderer.removeListener(RL_STATUS_UPDATED, handler)
  },
  rlConnect: (payload: { recordId?: string; host?: string; port?: number; token?: string; name?: string; save?: boolean }) =>
    ipcRenderer.invoke(RL_CONNECT, payload),
  rlDisconnect: () => ipcRenderer.invoke(RL_DISCONNECT),
  rlRestartRuntime: () => ipcRenderer.invoke(RL_RESTART_RUNTIME),
  rlDiscover: () => ipcRenderer.invoke(RL_DISCOVER),
  rlOnDiscoverResult: (callback: (host: import('@taiji/shared').DiscoveredHost) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, host: import('@taiji/shared').DiscoveredHost) => callback(host)
    ipcRenderer.on(RL_DISCOVER_RESULT, handler)
    return () => ipcRenderer.removeListener(RL_DISCOVER_RESULT, handler)
  },
  rlHostsList: () => ipcRenderer.invoke(RL_HOSTS_LIST),
  rlHostsSave: (payload: { id?: string; name: string; host: string; port: number; token?: string }) =>
    ipcRenderer.invoke(RL_HOSTS_SAVE, payload),
  rlHostsRemove: (payload: { id: string }) => ipcRenderer.invoke(RL_HOSTS_REMOVE, payload),
  getProxyConfig: () => ipcRenderer.invoke(UPDATE_GET_PROXY_CONFIG),
  setProxyConfig: (config) => ipcRenderer.invoke(UPDATE_SET_PROXY_CONFIG, config),
  testProxy: (config) => ipcRenderer.invoke(UPDATE_TEST_PROXY, config),
  // ── 升级提醒持久化标志 + 升级设置 ────────────────────────────────
  getPendingUpdate: () => ipcRenderer.invoke(UPDATE_GET_PENDING),
  getUpdateSettings: () => ipcRenderer.invoke(UPDATE_GET_SETTINGS),
  setUpdateSettings: (settings: Partial<UpdateSettings>) => ipcRenderer.invoke(UPDATE_SET_SETTINGS, settings),
  // ── 系统提示音 ──────────────────────────────────────────────
  listSystemSounds: () => ipcRenderer.invoke(SOUND_LIST),
  playSystemSound: (name: string, kind?: 'success' | 'error') => ipcRenderer.invoke(SOUND_PLAY, name, kind),
  // ── renderer 错误上报（D2；通道名经 shared SSOT 常量，禁字面量分叉）──
  reportRendererLog: (payload: RendererLogPayload) => ipcRenderer.invoke(RENDERER_LOG, payload),
  // ── renderer 堆采样上报（fix-renderer-crash-recovery F5；通道名经 shared SSOT 常量）──
  reportHeapSample: (payload: RendererHeapSample) => ipcRenderer.invoke(DIAGNOSTICS_HEAP_SAMPLE, payload),
  // ── toolResult 图片落盘（D6-⑨；通道名经 shared SSOT 常量）──
  imageCacheWrite: (payload: ImageCacheWritePayload) => ipcRenderer.invoke(IMAGE_CACHE_WRITE, payload),
  // ── 验收调试口（A9②；通道名经 shared SSOT 常量，不进产品 UI）──
  debugRunLogRetention: () => ipcRenderer.invoke(DEBUG_RUN_LOG_RETENTION),
  // ── 诊断包导出（crash-forensics §3.3 D6；通道名经 shared SSOT 常量）──
  exportDiagnosticBundle: (payload?: DiagnosticExportBundlePayload) =>
    ipcRenderer.invoke(DIAGNOSTICS_EXPORT_BUNDLE, payload),
  // ── 会话 JSONL 导出（通道名经 shared SSOT 常量）──
  exportSessionJsonl: (payload: SessionJsonlExportPayload) =>
    ipcRenderer.invoke(SESSION_EXPORT_JSONL, payload),
  // ── cookie 登录态刷新（通道名经 shared SSOT 常量）──
  refreshQuotaCookie: (payload: QuotaRefreshCookiePayload) =>
    ipcRenderer.invoke(QUOTA_REFRESH_COOKIE, payload),
} satisfies ElectronAPI)
