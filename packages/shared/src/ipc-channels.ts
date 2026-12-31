/**
 * Electron IPC 通道名 SSOT（preload ↔ main ↔ renderer 三侧，u-foundation）。
 *
 * 全量通道收敛：preload（ipcRenderer.invoke/on）与 main（ipcMain.handle /
 * webContents.send）两侧注册一律 import 此处常量，禁止字面量分叉（renderer 经
 * preload electronAPI 方法面间接消费，不持通道名）。invoke 通道（renderer → main）
 * 与 main → renderer 推送通道（runtime-port / browser:state 等）都在册。
 *
 * 命名惯例（对齐 preload.ts 既有 electronAPI 两式并存）：
 * - 单动作扁平 kebab-case：'renderer-log'（同 'runtime-port' / 'open-external' / 'reveal-in-folder'）
 * - 领域通道族 `domain:action` 冒号式：'image-cache:write'（同 'browser:create' / 'update:check' / 'sound:list'）
 *   领域前缀内层同用 kebab-case（image-cache / debug / diagnostics / artifact）；例外 = `localFile:` 族
 *   （`localFile:read`，设计/ADR 逐字记录值；同族 `localFile:servable` 预检通道已随 html 预览
 *   白名单制退役删除，remote-host-parity F14/E23）
 *   ——该族字面量已由设计 §6.9 D9 / ADR-0118 第 3 条与 renderer 侧 lib/ipc、preload/index.d.ts
 *   注释逐字记录为契约，改 kebab 会与设计/ADR 记录漂移，故保持设计字面量，此处只做 SSOT 收敛。
 *
 * 消费方：u2-renderer-errors（RENDERER_LOG）· u7-memory-governance（IMAGE_CACHE_WRITE）·
 * remote-host-parity（ARTIFACT_CACHE_PUT / ARTIFACT_LOOPBACK_URL 桌面缓存拉取链）·
 * chat-html-support u2-infra（LOCAL_FILE_READ，非 html 消费：DetailPane）。
 */

/**
 * renderer → main 日志上报通道 [D2]。
 *
 * invoke 通道：renderer 错误三件套（app.config.errorHandler / window.onerror /
 * unhandledrejection）捕获后经此上报；payload 含错误栈 + performance.memory 快照 +
 * sessionId；windowId 不入 payload，由 main 从 invoke event.sender 权威读取（不信任
 * renderer 自报），main 落盘 logs/renderer-error-<date>.log 并按 windowId 限流
 * （每窗口每分钟 100 条，超限合并汇总行）。选扁平 kebab-case：与 'runtime-port'
 * 等「单动作上报」通道同型，不属既有冒号领域族。
 */
export const RENDERER_LOG = 'renderer-log' as const

/**
 * toolResult 图片落盘通道 [D6-⑨]。
 *
 * invoke 通道：renderer 无 fs，toolResult 的 base64 图片经此委托 main 异步写盘
 * `<dataDir>/ext-sessions/<sessionId>/image-cache/<sha256(data)>.<ext>`（session 存储
 * 树域 3；ext 按 mimeType 映射 .png/.jpg/.webp/.gif，缺省 .png），main 回填路径引用
 * （纯缓存语义：可随时丢弃、可幂等重建）。'image-cache:*' 通道族首成员，后续
 * 同族新增通道沿用该前缀；清理/删除不设 renderer 入口（session 删除随整树软删、
 * 孤儿扫描、软上限均为 main 侧内部生命周期）。选冒号式：对齐 'browser:*' 领域族惯例。
 */
export const IMAGE_CACHE_WRITE = 'image-cache:write' as const

/**
 * logs 保留期清理手动触发通道 [A9② 验收调试口]。
 *
 * invoke 通道：renderer（dev 控制台 / 调试脚本）经此触发 main 侧 `runLogRetentionNow()`
 * 立即执行一次 logs/ 超龄清理扫描（main-logger init 与每日定时器走同一函数），返回
 * 清理统计 {scanned, removed}——验证「清理不只启动时跑」（配 TAIJI_LOG_KEEP_DAYS 小保留期
 * + 手动触发，断言超龄 runtime-* / pi-* 文件被清、固定名 stderr 文件不误删）。
 *
 * **验收调试入口，无鉴权面（本地 app 内），不进任何产品 UI**——仅 dev 调试用途，
 * renderer 产品代码不得调用。选冒号式 `debug:*`：对齐 'image-cache:write' 领域族惯例，
 * debug 前缀标识其非产品语义。
 */
export const DEBUG_RUN_LOG_RETENTION = 'debug:run-log-retention' as const

/**
 * 诊断包导出通道 [crash-forensics-and-watchdog §3.3 D6，实施计划 u3a]。
 *
 * invoke 通道：renderer（u3b 设置页 系统 分区 / 死态静态错误页入口）经此委托 main 打包
 * 诊断 zip——双条目清单现档 + 各层日志尾部 + 水位摘录 + 触发条件状态表 + summary.md（清单
 * 以 export-diagnostic-bundle.ts 头注释为准）。main 侧先弹保存对话框（用户自选保存位置，
 * D6），取消返回 { status: 'canceled' }；打包失败零抛错归一进 result.error（含具体
 * errno），invoke 无 rejection 面。选冒号式 `diagnostics:*`：对齐 'image-cache:*' /
 * 'debug:*' 领域族惯例，后续同族诊断通道沿用该前缀。
 */
export const DIAGNOSTICS_EXPORT_BUNDLE = 'diagnostics:export-bundle' as const

/**
 * renderer 堆采样上报通道 [fix-renderer-crash-recovery F5：事件边界堆可观测]。
 *
 * invoke 通道：renderer boot 层 heap-observer 在事件边界（session 切换完成 /
 * session.history 加载完成 / 窗口重新聚焦）采一拍 V8 堆水位 + 状态画像上报，main 侧
 * 落 mainLogger + 记入 per-webContents 最近一拍（render-process-gone 取证消费：
 * crashLog lastHeapSample 回答「崩之前堆水位多少」）。零定时器零轮询（ADR-0190）。
 *
 * **禁止复用 RENDERER_LOG 通道**——renderer-log 是错误取证通道（handler 头注释），
 * 堆采样是周期性诊断数据，混入会污染错误通道的限流语义与 source 枚举。
 * 选冒号式 `diagnostics:*`：对齐 DIAGNOSTICS_EXPORT_BUNDLE 领域族惯例。
 */
export const DIAGNOSTICS_HEAP_SAMPLE = 'diagnostics:heap-sample' as const

/**
 * 会话 JSONL 导出通道（2026-10-12 立项）。
 *
 * invoke 通道：renderer（SessionItemContextMenu 右键菜单「导出 JSONL」）经此委托 main 把
 * 该会话的 pi session JSONL 文件复制到用户自选位置——main 先弹保存对话框（用户确认落点，
 * 对齐 DIAGNOSTICS_EXPORT_BUNDLE 先例），取消返回 { status: 'canceled' }；源路径为
 * renderer 半可信输入，main 侧必须先校验位于会话文件三棵树
 * `<piAgentDir>/sessions|subagents|btw` 之内（SessionJsonlExportResult 三态契约见
 * ipc-payloads.ts；校验失败拒绝并报错，不 fallback）。选冒号式 `session:*`：对齐
 * 'diagnostics:*' / 'image-cache:*' 领域族惯例，后续同族会话通道沿用该前缀。
 */
export const SESSION_EXPORT_JSONL = 'session:export-jsonl' as const

/**
 * local-file 源码内容读取通道 [chat-html-support §8.2 S3；remote-host-parity F14 后仅非
 * html 消费]。
 *
 * invoke 通道：DetailPane 变更集/文件树产物源码读取（useDetailPane loadPreviewContent）传
 * 绝对路径，main 侧返回 `{ ok: true, content, truncated }` 或 `{ ok: false, reason }`
 * （reason ∈ servable 三原因 + `read_failed`）——谓词与 `protocol.handle('local-file')` 复用
 * 同一白名单模块（准入前缀成员资格先行短路 → 存在性 → 目录性；越界不触 fs）；通道准入
 * 前缀 = 产物子树 `<dataDir>/ext-sessions/<sid>/artifacts/**`（按现存会话枚举）+ 会话项目
 * `.tmp/` 子树（读通道收窄面，非协议 handler 全量白名单——`<dataDir>` 整前缀含 pi agent
 * 目录凭据，文本读取面限定在实际消费域）。
 * [remote-host-parity F14/E24] html 预览源码态的消费接线已退役（改票据通道 readBinary），
 * 本通道本体保留：唯一剩余消费者 = DetailPane（非 html 预览）。
 * 通道名沿用 `localFile:` 族前缀（设计/ADR 逐字记录值，见文件头命名惯例注）。
 */
export const LOCAL_FILE_READ = 'localFile:read' as const

// ── artifact:* 族（html 预览桌面缓存拉取链，remote-host-parity E9/E10/F11）────────

/**
 * 客户端 html 预览缓存写入通道（remote-host-parity E9/F11/F20）。
 *
 * invoke 通道：renderer 经 WS `file.readBinary` 拉到产物字节（base64）后，委托 main 原子
 * 落盘 `<client dataDir>/ext-sessions/<sid>/html-cache/<artifacts-rel-path>`（session 存储
 * 树 html-cache 域，路径推导 SSOT = `getSessionHtmlCacheDir`；同目录 tmp 文件 + rename
 * 原子替换，写中断/并发写无半文件可见）。relPath 必须归属该会话 html-cache 树内（main
 * 侧 canonical resolve + containment 校验，越界拒）。纯缓存语义：可随时丢弃、可幂等重建；
 * 删会话随整树回收。选冒号式 `artifact:*`：对齐 'image-cache:*' 领域族惯例。
 */
export const ARTIFACT_CACHE_PUT = 'artifact:cache-put' as const

/**
 * 客户端 loopback 预览 URL 签发通道（remote-host-parity E10/F11）。
 *
 * invoke 通道：renderer 缓存落盘后经此取带本地票据的 loopback URL（`http://127.0.0.1:<port>/
 * artifact/<sid>/<loopback-ticket>/<rel>?r=<revision>`），sandbox iframe 以它加载缓存副本。
 * 票据由 main 进程内存签发（应用生命周期，绑定 sessionId；不落盘不进日志，main 重启即失效
 * 由 renderer 重取）。loopback 端点本体 = main 进程 127.0.0.1 临时端口 HTTP server，仅回环。
 */
export const ARTIFACT_LOOPBACK_URL = 'artifact:loopback-url' as const

// ── font:* 族（用户导入字体文件字节读取）────────────────────────────────────

/**
 * 自定义字体文件字节读取通道 [font-system §3.3 D10]。
 *
 * invoke 通道：renderer（`FileFontSource` 导入动作与启动重放两条路径）持**绝对路径**
 * 经此委托 main 读字体文件字节，返回 `Uint8Array` 供 `new FontFace(family, buffer)` +
 * `document.fonts.add()` 注册。renderer 是无 Node 的浏览器沙箱（nodeIntegration=false /
 * contextIsolation=true）没有 fs；且不复用 `localFile:read`——该通道准入前缀被刻意收窄
 * 为会话产物子树，用户任意选中的字体文件不在其内。
 *
 * **准入模型 = 无状态内容校验，不做「本次选择」白名单**：白名单会与 D11 的启动重放
 * （按 `fontLibrary[].path` 重读，无「本次选择」概念）在状态模型上互斥。三关校验
 * （扩展名 ∈ {ttf,otf,woff,woff2} / ≤20MB / magic bytes 匹配）+ 凭据目录禁区
 * （`~/.ssh` / `~/.aws` / `~/Library/Keychains` / `<dataDir>/agent/**` 解析真实路径后拒绝）
 * 均在 main handler 侧执行；系统字体目录不禁（`~/Library/Fonts` 是合法来源）。
 * 选冒号式 `font:*`：对齐 'image-cache:*' / 'quota:*' 领域族惯例。
 */
export const READ_FONT_BYTES = 'font:read-bytes' as const

// ── runtime 域（端口 / token / 启动失败 / 重启）──────────────────────────────
// 生产点：main gateway/bridge-handlers（invoke 族）+ supervisor（推送族）；
// 消费点：preload electronAPI + renderer 连接编排（use-connection / transport）。

/** runtime 就绪端口推送（main → renderer；supervisor 启动成功/重启成功广播）。 */
export const RUNTIME_PORT = 'runtime-port' as const
/** runtime 启动失败推送（main → renderer；payload { message }）。 */
export const RUNTIME_ERROR = 'runtime-error' as const
/** runtime 崩溃后自动重启中推送（main → renderer；payload { attempt }）。 */
export const RUNTIME_RESTARTING = 'runtime-restarting' as const
/** runtime 自动重启用尽推送（main → renderer；payload { attempts, message }）。 */
export const RUNTIME_FAILED = 'runtime-failed' as const
/** 读取 runtime 目标快照（invoke；payload = RuntimeTargetSnapshot {seq, runtimeId, port, token}，
 *  connection-datasync-ssot §6.1：连接目标单一权威读口——supervisor 每次 spawn 更新快照，
 *  renderer 启动与重连前经此拉取 {seq, runtimeId, port, token} 并置目标）。 */
export const GET_RUNTIME_TARGET_SNAPSHOT = 'get-runtime-target-snapshot' as const
/** 读取最近一次启动失败真因（invoke；RD-3#2 boot 竞态拉取兜底）。 */
export const GET_RUNTIME_START_ERROR = 'get-runtime-start-error' as const
/** 请求手动重启 runtime（invoke；崩溃重启用尽后用户点重试触发）。 */
export const RUNTIME_RESTART = 'runtime-restart' as const

// ── 窗口 / 对话框 / 系统集成族（扁平 kebab）──────────────────────────────────

/** 创建新窗口（invoke；可选携带 sessionId 迁移）。 */
export const CREATE_WINDOW = 'create-window' as const
/** 读取窗口状态列表（invoke）。 */
export const GET_WINDOWS = 'get-windows' as const
/** 聚焦指定窗口（invoke）。 */
export const FOCUS_WINDOW = 'focus-window' as const
/** 窗口列表变化推送（main → renderer；创建/关闭/更新）。 */
export const WINDOW_LIST_UPDATED = 'window-list-updated' as const
/** 最小化当前窗口（invoke；三平台自绘红黄绿点击，ADR-0200）。 */
export const WINDOW_MINIMIZE = 'window-minimize' as const
/** 最大化/还原切换（invoke）。 */
export const WINDOW_TOGGLE_MAXIMIZE = 'window-toggle-maximize' as const
/** 全屏/还原切换（invoke；mac 绿钮语义 = 原生 toggleFullScreen；由 ChromeCapabilities.greenButtonAction 分流）。 */
export const WINDOW_TOGGLE_FULLSCREEN = 'window-toggle-fullscreen' as const
/** 查询当前窗口全屏态（invoke → boolean；renderer 启动时同步真实态——reload 时窗口可能已全屏，FULLSCREEN_CHANGED 不会重发）。 */
export const WINDOW_IS_FULLSCREEN = 'window-is-fullscreen' as const
/** 终端焦点上报（renderer → main fire-and-forget）：xterm focus/blur 驱动，main 侧维护窗口级终端聚焦态——ADR-0200 快捷键接管清单的焦点判定依据（终端聚焦时 Ctrl+R 等属 shell 语义，不吞）。 */
export const TERMINAL_FOCUS_CHANGED = 'terminal-focus-changed' as const
/** 关闭当前窗口（invoke）。 */
export const WINDOW_CLOSE = 'window-close' as const
/** 全屏状态变化推送（main → renderer；payload { isFullscreen }；三系均触发：macOS 系统全屏 / Windows F11 / Linux WM 全屏）。 */
export const FULLSCREEN_CHANGED = 'fullscreen-changed' as const
/** 打开目录选择对话框（invoke）。 */
export const PICK_DIRECTORY = 'pick-directory' as const
/** 打开文件选择对话框（invoke）。 */
export const PICK_FILE = 'pick-file' as const
/** 用系统默认浏览器打开外链（invoke；main 校验 http/https）。 */
export const OPEN_EXTERNAL = 'open-external' as const
/** 在文件管理器中显示文件（invoke；main 校验绝对路径）。 */
export const REVEAL_IN_FOLDER = 'reveal-in-folder' as const
/** 读取数据目录展示路径（invoke；~ 缩写形式）。 */
export const GET_DATA_DIR = 'get-data-dir' as const

// ── shortcut 族（键转发推送）────────────────────────────────────────────────
// 生产点：main shortcut-registry / window-factory / browser/gateway/forward-keys。

/** app 快捷键事件推送（main → renderer；payload = type 字符串）。 */
export const SHORTCUT = 'shortcut' as const
/** view 转发键推送（main → renderer；payload { accelerator }，display-containers §7.4）。 */
export const SHORTCUT_FORWARD = 'shortcut:forward' as const

// ── browser:* 族（嵌入式浏览器 WebContentsView 生命周期，display-containers）──

/** 创建 WebContentsView 并 attach 到指定窗口（invoke）。 */
export const BROWSER_CREATE = 'browser:create' as const
/** 导航到指定 URL（invoke）。 */
export const BROWSER_NAVIGATE = 'browser:navigate' as const
/** 隐藏 view（invoke；keep-alive 不销毁）。 */
export const BROWSER_HIDE = 'browser:hide' as const
/** 显示请求（invoke；恢复最近 rect）。 */
export const BROWSER_SHOW = 'browser:show' as const
/** 切换可见 view 到指定 session（invoke）。 */
export const BROWSER_FOCUS = 'browser:focus' as const
/** 设置 view 位置/尺寸（invoke；CSS px = DIP）。 */
export const BROWSER_SET_RECT = 'browser:set-rect' as const
/** 销毁 view（invoke；removeChildView + webContents.destroy）。 */
export const BROWSER_DESTROY = 'browser:destroy' as const
/** 历史后退（invoke；Wave 5）。 */
export const BROWSER_BACK = 'browser:back' as const
/** 历史前进（invoke；Wave 5）。 */
export const BROWSER_FORWARD = 'browser:forward' as const
/** 设置缩放因子（invoke；Wave 5）。 */
export const BROWSER_SET_ZOOM = 'browser:set-zoom' as const
/** 读取缩放因子（invoke；Wave 5）。 */
export const BROWSER_GET_ZOOM = 'browser:get-zoom' as const
/** 读取 view 内当前选区 + URL（invoke；Wave 6 预留）。 */
export const BROWSER_GET_SELECTION = 'browser:get-selection' as const
/** 浮层开合/内容切换上报（invoke；payload 见 shared OverlayContentKind 通道契约）。 */
export const BROWSER_OVERLAY_STATE = 'browser:overlay-state' as const
/** shieldsView 遮蔽面全量上报（invoke；payload 见 shared ShieldsFacesPayload）。 */
export const BROWSER_SHIELDS = 'browser:shields' as const
/** 转发键清单上报（invoke；全量 set / 增量 add+remove 两形态共用）。 */
export const BROWSER_FORWARD_KEYS = 'browser:forward-keys' as const
/** view 状态变化推送（main → renderer；payload = BrowserFrameState，ipc-payloads.ts）。 */
export const BROWSER_STATE = 'browser:state' as const

// ── update:* 族（自动升级检测 / 执行 / 设置 / 代理）──────────────────────────

/** 检测最新版本（invoke）。 */
export const UPDATE_CHECK = 'update:check' as const
/** 拆分升级的下载阶段（invoke；版本号化契约）。 */
export const UPDATE_DOWNLOAD = 'update:download' as const
/** 拆分升级的安装阶段（invoke；权威源 = 预下载产物）。 */
export const UPDATE_INSTALL = 'update:install' as const
/** 读取预下载产物（invoke）。 */
export const UPDATE_GET_PRELOADED = 'update:getPreloaded' as const
/** 读取启动结果（invoke；consumed 一次性）。 */
export const UPDATE_GET_LAUNCH_RESULT = 'update:getLaunchResult' as const
export const PI_GET_GUIDANCE = 'pi:getGuidance' as const
export const PI_RETRY_SETUP = 'pi:retrySetup' as const
export const PI_GUIDANCE_CHANGED = 'pi:guidanceChanged' as const
/** 读取代理配置（invoke）。 */
export const UPDATE_GET_PROXY_CONFIG = 'update:getProxyConfig' as const
/** 保存代理配置（invoke）。 */
export const UPDATE_SET_PROXY_CONFIG = 'update:setProxyConfig' as const
/** 测试代理连接（invoke；双引擎准绳 D8）。 */
export const UPDATE_TEST_PROXY = 'update:testProxy' as const
/** 读取升级提醒持久化标志（invoke）。 */
export const UPDATE_GET_PENDING = 'update:getPending' as const
/** 读取升级设置（invoke）。 */
export const UPDATE_GET_SETTINGS = 'update:getSettings' as const
/** 读取兼容重启能力（invoke；只读，不触发重启）。 */
export const UPDATE_GET_COMPATIBLE_RESTART_CAPABILITY = 'update:getCompatibleRestartCapability' as const
/** 保存升级设置（invoke；局部更新）。 */
export const UPDATE_SET_SETTINGS = 'update:setSettings' as const
/** 打开手动升级产物目录（invoke；D9）。 */
export const UPDATE_OPEN_MANUAL_DIR = 'update:openManualDir' as const
/** 升级进度推送（main → renderer；payload { stage, percent }）。 */
export const UPDATE_PROGRESS = 'update:progress' as const
/** 升级错误推送（main → renderer；payload UpdateErrorPayload）。 */
export const UPDATE_ERROR = 'update:error' as const

export const UPDATE_CHANNEL_SEMANTICS = {
  wsDomain: 'WS update 域（update.status/check/download/install 四 RPC + update.progress/update.error 广播）= 升级所连 app：移动端→服务端、桌面直连→本机、桌面 remote→服务端',
  ipcPlane: 'update:* IPC 通道族 = remote 态本机升级：renderer → 本机 main（check/download 经 B1 委托 runtime、install 走本地执行器）',
  b1Channel: 'B1 Node IPC 通道（runtime-ready 同通道扩展）= main ↔ runtime 升级消息族（check/download 委托、install 请求/受理凭据/终态回执/进度事件），契约 SSOT = shared/update-b1-ipc.ts',
} as const

// ── remote-access 族（设置面板连接信息）──────────────────────────────────────

/** 读取远程访问配置 + LAN 地址候选（invoke）。 */
export const GET_REMOTE_ACCESS_INFO = 'get-remote-access-info' as const
/** 轮换 remote token（invoke）。 */
export const ROTATE_REMOTE_ACCESS_TOKEN = 'rotate-remote-access-token' as const
/** 切换远程访问开关（invoke；开关变化且 runtime 在跑时触发重启）。 */
export const SET_REMOTE_ACCESS_ENABLED = 'set-remote-access-enabled' as const

// ── rl:* 族（远程互连 RuntimeLink，main 统一网关）───────────────────────────
// 生产点：main RuntimeLink 组件（连接持有方与状态单点，设计文档 §2 方案 B）；
// 消费点：preload electronAPI + renderer 远程连接 UI 三屏。renderer 不发起出站
// WS、不接触裸 token（hostInfo/token 面经 RemoteHostView 收窄），CSP 零改动。

/** 读取远程连接状态快照（invoke；payload = RemoteLinkStatus，拉为主对齐 ADR-0097）。 */
export const RL_GET_STATUS = 'rl:get-status' as const
/** 远程连接状态变化推送（main → renderer；payload = RemoteLinkStatus，与 get-status 同形）。 */
export const RL_STATUS_UPDATED = 'rl:status-updated' as const
/** 发起远程连接（invoke；入参 = 主机记录 id 或已验证的连接部件，main 持 token）。 */
export const RL_CONNECT = 'rl:connect' as const
/** 断开远程连接（invoke；本端主动断开不产生 failed 态）。 */
export const RL_DISCONNECT = 'rl:disconnect' as const
/** 请求重启远程 runtime（invoke；wire 侧 = runtime.restart 帧，见 remote-link.ts）。 */
export const RL_RESTART_RUNTIME = 'rl:restart-runtime' as const
/**
 * 局域网扫描（invoke；desktop-remote-connect M2 B 期，用户触发一次性）：main 侧探针
 * /health 端口窗口，完成返回全量结果 + 耗时；进行中重复触发被拒（reason in-flight，
 * 无并发第二扫描）。结果行渐进渲染经 RL_DISCOVER_RESULT 推送（拉为主对账 ADR-0097）。
 */
export const RL_DISCOVER = 'rl:discover' as const
/** 扫描发现的单台主机推送（main → renderer；payload = DiscoveredHost，渐进渲染提示）。 */
export const RL_DISCOVER_RESULT = 'rl:discover-result' as const
/** 列出已保存主机（invoke；返回 RemoteHostView[]，token 不离开 main 进程）。 */
export const RL_HOSTS_LIST = 'rl:hosts:list' as const
/** 保存主机记录（invoke；新建/编辑共用，入参含 token，返回 RemoteHostView）。 */
export const RL_HOSTS_SAVE = 'rl:hosts:save' as const
/** 删除主机记录（invoke；按 id）。 */
export const RL_HOSTS_REMOVE = 'rl:hosts:remove' as const

// ── sound:* 族（系统提示音跨平台播放）────────────────────────────────────────

/** 列出当前平台可用系统提示音（invoke）。 */
export const SOUND_LIST = 'sound:list' as const
/** 播放系统提示音（invoke；win 返 wav base64）。 */
export const SOUND_PLAY = 'sound:play' as const

// ── quota:* 族（额度查询登录态刷新）──────────────────────────────────────────

/**
 * cookie 登录态刷新通道。
 *
 * invoke 通道：renderer（额度设置页「刷新登录态」入口）经此委托 main 打开隐藏
 * BrowserWindow（独立 persist partition `persist:quota-<providerId>`）加载平台页，
 * 轮询额度 API 直到 HTTP 200，导出该 session 的 cookie 以 0600 写回
 * `<dataDir>/secrets/<providerId>-cookie.txt`（与 runtime quota-service 同一文件，
 * cookie 查询每次直读无缓存，写盘即生效）。登录态失效时窗口转可见让用户完成登录
 * （超时放宽），完成后回到隐藏轮询。选冒号式 `quota:*`：对齐 'browser:*' /
 * 'image-cache:*' 领域族惯例。
 */
export const QUOTA_REFRESH_COOKIE = 'quota:refresh-cookie' as const
