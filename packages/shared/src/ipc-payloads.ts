/**
 * Electron IPC payload 类型 SSOT（与 ipc-channels.ts 通道名配对，请求与返回两侧）。
 *
 * 现状归属：既有 IPC payload 类型按领域散落（update.ts 的 UpdateErrorPayload、panel.ts
 * 的 WindowState 等）；renderer-log 是跨领域诊断通道，无既有领域文件可归，独立成文件
 * 防止并行单元共改漂移（u-foundation 同型考量）。
 *
 * 信任边界：本类型只约束 renderer 的组装形态；main 侧 handler（renderer-log-handler.ts）
 * 对进站 payload 做运行时再校验（renderer 在崩溃/中毒状态下可能发出畸形 payload），
 * 类型不作为信任依据。
 */

/**
 * performance.memory 快照（Chromium 专属非标准 API）[D6-③]。
 *
 * 字段与 Chrome 官方非标准 memory 形态一致；renderer 侧读取前做运行时 guard，
 * API 不可用时整字段省略（探针 P-mem-api 留 u6/阶段 5 验证，不可用不阻塞上报）。
 */
export interface RendererMemorySnapshot {
  usedJSHeapSize: number
  totalJSHeapSize: number
  jsHeapSizeLimit: number
}

/**
 * 三件套捕获面标识 [D2-①]：
 * - 'vue-error-handler'：app.config.errorHandler（组件 render/setup/生命周期错误）
 * - 'window-onerror'：window 层 error 事件（Vue 体系外的全局 JS 错误）
 * - 'unhandledrejection'：未接住的 Promise rejection
 *
 * 结构化标记（非三件套捕获面）[crash-forensics §3.3 D8 / u10a]：
 * - 'inbound-frame-dropped'：ws-client 入站帧大小检查命中（超界帧丢弃）经本通道上报——
 *   main 侧 handler 识别该标记后额外写崩溃条目清单行（main.jsonl
 *   `layer=renderer, event=inbound-frame-dropped`，D1 写入点矩阵），复用既有通道不新建。
 * - 'runtime-start-failed'：runtime 启动失败真因（code-harden RD-3#2：main supervisor
 *   startAndNotify 失败 → runtime-error 推送 / get-runtime-start-error 拉取兜底到达
 *   renderer，连接屏 failed 分支显示真实 message，并经本通道写入条目清单）。
 */
export type RendererErrorSource =
  | 'vue-error-handler'
  | 'window-onerror'
  | 'unhandledrejection'
  | 'inbound-frame-dropped'
  | 'runtime-start-failed'

/**
 * renderer → main 错误上报 payload（RENDERER_LOG = 'renderer-log' invoke 通道）
 * [D2-② / D6-③]。
 *
 * windowId 有意不在 payload 内：main 侧从 `event.sender.id`（webContents id）权威
 * 读取并用作限流键与落盘字段，不信任 renderer 自报（u2 验收条款）。
 */
export interface RendererLogPayload {
  /** 捕获面（三件套哪一环捕获） */
  source: RendererErrorSource
  /** 错误消息（Error.message / 事件 message / rejection reason 字符串化） */
  message: string
  /** 错误栈（Error.stack；抛出值非 Error 时省略） */
  stack?: string
  /** renderer 捕获时刻毫秒 epoch（跨端排序参考；落盘行的权威时间戳取 main 侧） */
  timestamp: number
  /** 捕获时活跃 session（panel focusedSessionId；pinia 未激活或无活跃 session 时省略） */
  sessionId?: string
  /** performance.memory 快照（Chromium 专属；API 不可用时省略——探针 P-mem-api） */
  memory?: RendererMemorySnapshot
}

// ── renderer 堆采样上报（DIAGNOSTICS_HEAP_SAMPLE = 'diagnostics:heap-sample' invoke 通道）
//    [fix-renderer-crash-recovery F5：事件边界堆可观测，定时器/轮询禁建（ADR-0190）] ──

/** 堆采样的触发边界（封闭枚举：全部事件驱动，零定时器）。 */
export type RendererHeapSampleTrigger = 'session-switch' | 'history-loaded' | 'window-focus'

/**
 * renderer 堆采样快照（一拍）。
 *
 * 采样时机 = 事件边界（session 切换完成 / session.history 加载完成 / 窗口重新聚焦），
 * main 侧落 mainLogger + 记入 per-webContents 最近一拍，供 render-process-gone 取证
 * （crashJournal lastHeapSample）回答「崩之前堆水位多少」。字段全部可选——
 * performance.memory 缺失 / pinia 未激活时各自省略（不知道 ≠ 没打点）。
 */
export interface RendererHeapSample {
  /** 采样时刻（ISO 8601 UTC，renderer 侧钟）。 */
  at: string
  /** 触发边界。 */
  trigger: RendererHeapSampleTrigger
  /** V8 已用 JS 堆（bytes）；performance.memory 不可用时省略。 */
  usedJSHeapSize?: number
  /** V8 已分配 JS 堆（bytes）；同上。 */
  totalJSHeapSize?: number
  /** V8 堆上限（bytes，OOM 判线）；同上。 */
  jsHeapSizeLimit?: number
  /** 采样时活跃 session（panel focusedSessionId）；pinia 未激活 / 无活跃 session 省略。 */
  activeSessionId?: string
  /** session 列表条数（session store list）。 */
  sessionCount?: number
  /** 内存中存活的消息分区数（chat store messages Map，≈ LRU 占用）。 */
  partitionCount?: number
  /** 已 hydrate 分区数。 */
  hydratedCount?: number
  /** LRU 保留阈值（core getLruMaxSessions，对照 partitionCount 读占比）。 */
  lruMaxSessions?: number
  /** 各 session 消息条目计数（超过上限时截断，见 RENDERER_HEAP_SAMPLE_COUNT_CAP）。 */
  messageEntryCounts?: Record<string, number>

  // ── 细分计数（frontend-incremental F11/Stage 3 观测补强：支配者定位的读侧维度）──
  // 优先经 core chat getDiagnosticsCounts() 读口取值（W2-G1 提供）；读口缺席/形态
  // 不符时 renderer 降级实算前三字段。字段全可选——读口与降级都拿不到的维度省略
  // （「不知道 ≠ 没打点」）。
  /** 主会话分区数（非 subagent:/agentcall: 前缀的分区，≈ 主 LRU 占用）。 */
  mainPartitionCount?: number
  /** 虚拟分区数（subagent:/agentcall: 前缀，独立 LRU 上限约束）。 */
  virtualPartitionCount?: number
  /** fold 状态存量（core SessionFoldState Map，含未 hydrate 的状态残留观测）。 */
  foldStateCount?: number
  /** entry 状态存量（core entry 派生状态 Map）。 */
  entryStateCount?: number
  /** LRU 簿记跟踪的 sid 数（含虚拟分区，对照 mainPartitionCount/virtualPartitionCount）。 */
  lruTrackedCount?: number
  /** 各分区消息条目总数（全量分区统计；messageEntryCounts 受 CAP=16 截断，
   *  仅当 partitionCount ≤ 16 时两者之和才可比——对账需先核 partitionCount）。 */
  totalMessages?: number
}

// ── toolResult 图片落盘（IMAGE_CACHE_WRITE = 'image-cache:write' invoke 通道）
//    [D6-⑨，u7-memory-governance] ──────────────────────────

/** 待落盘的 toolResult 图片（pi ImageContent 形态：base64 data + mimeType）。 */
export interface ImageCacheWriteImage {
  /** base64 编码图片数据（不带 data: 前缀，对齐 pi ImageContent.data） */
  data: string
  /** MIME 类型（如 image/png；扩展名映射与降级判定用） */
  mimeType: string
}

/**
 * renderer → main 图片落盘请求（IMAGE_CACHE_WRITE invoke 通道）。
 *
 * **images 数组序 = 落盘序（新→旧）**：hydrate 批量场景由 core 编排层按消息序反转后
 * 组装（设计 D6-⑨ v8 显式声明「新→旧有序落盘、超帽即停、更旧的图占位」），live 单图
 * 场景数组长度为 1。main 按数组序逐张处理，命中单 session size 帽即停（后续更旧图
 * 返回 quota-full），顺序语义由两侧契约共同保证。
 */
export interface ImageCacheWritePayload {
  sessionId: string
  images: ImageCacheWriteImage[]
}

/** 单图落盘结果（与请求 images 数组按序一一对应）。 */
export interface ImageCacheWriteImageResult {
  /**
   * - written：本次落盘成功
   * - cached：内容 hash 命中已有文件，幂等跳过写（返回已有 path）
   * - quota-full：该 session 目录已达 size 帽，未落盘（渲染占位）
   * - invalid：payload 字段畸形（data/mimeType 非字符串或全空），不落盘
   */
  status: 'written' | 'cached' | 'quota-full' | 'invalid'
  /** 落盘/命中的文件绝对路径（quota-full / invalid 时省略） */
  path?: string
  /** 文件字节数（quota-full / invalid 时省略） */
  bytes?: number
}

/** 图片落盘批量结果。 */
export interface ImageCacheWriteResult {
  /** 与请求 images 按序一一对应 */
  results: ImageCacheWriteImageResult[]
  /** 本批存在因 size 帽未落盘的图（true ⇒ 后续更旧图也必然未写——超帽即停语义） */
  quotaFull: boolean
}

// ── logs 保留期清理手动触发（DEBUG_RUN_LOG_RETENTION = 'debug:run-log-retention'
//    invoke 通道）[A9② 验收调试口] ──────────────────────────

/**
 * 一次 logs/ 清理扫描的统计（DEBUG_RUN_LOG_RETENTION invoke 返回值）。
 *
 * 无请求 payload（空参 invoke）；字段语义对齐 main 侧 log-retention.ts 的
 * LogRetentionResult（该类型住 main 领地不进 shared，此处在通道契约层镜像声明，
 * preload 签名与 main handler 返回共用，防两端漂移）。
 */
export interface DebugRunLogRetentionResult {
  /** 匹配清理前缀且为文件（非目录）的条目数。 */
  scanned: number
  /** 实际删除（mtime 超龄）的文件数。 */
  removed: number
}

// ── 诊断包导出（DIAGNOSTICS_EXPORT_BUNDLE = 'diagnostics:export-bundle' invoke 通道）
//    [crash-forensics-and-watchdog §3.3 D6，u3a] ──────────────────────────────

/**
 * 导出确认对话框知情提示文案 SSOT [D6 隐私判定补偿]。
 *
 * D6 隐私裁决：诊断包**不脱敏**（本机路径与会话标识正是归因线索，脱敏摧毁诊断价值），
 * 补偿 = 导出动作前的知情提示。常量住 shared：u3a main 侧把它写进导出结果 summary
 * （payload 携带）与 summary.md；u3b renderer 确认对话框展示同一常量——两端共用防文案
 * 分叉。修改文案时必须保留「本机路径」「会话标识」两个知情要素（D6 原文锚点）。
 */
export const DIAGNOSTIC_EXPORT_PRIVACY_NOTICE =
  '诊断包将收集应用日志与崩溃条目清单，其中可能包含本机路径与会话标识信息，仅用于问题排查，请勿公开分享。'

/** 诊断包导出请求 payload（renderer → main；字段全部可选，空参 invoke 合法）。 */
export interface DiagnosticExportBundlePayload {
  /** 保存对话框初始目录（如上次导出位置）；省略由 OS 记忆决定 */
  defaultPath?: string
}

/** 导出包摘要元数据（渲染侧展示 + 归因首屏；知情文案随包携带）。 */
export interface DiagnosticExportSummary {
  /** 导出时刻（ISO 8601 UTC，main 侧权威） */
  exportedAt: string
  appVersion: string
  /** pi 版本（从条目清单事件提取最近值；无记录为 'unknown'） */
  piVersion: string
  platform: string
  /** GPU 加速状态拼串（app.getGPUFeatureStatus()；unknown = 获取失败）——排查 GPU 被禁致渲染断崖 */
  gpuFeatureStatus: string
  /** 本次评估越线的触发条件 id（D2 状态表；空数组 = 常态无越线） */
  trippedConditionIds: number[]
  /** 状态表总条数（20，附录 A SSOT） */
  evaluatedConditionCount: number
  /** zip 内条目数（含 summary.md） */
  entryCount: number
  /** 降级跳过的清单项（「archivePath（原因）」人读串——缺失显式非静默） */
  missingEntries: string[]
  /** 知情提示文案（DIAGNOSTIC_EXPORT_PRIVACY_NOTICE，随包携带供消费方直接展示） */
  privacyNotice: string
}

/** 打包失败明细（具体 errno，不吞成布尔——磁盘满/权限可判定可重试）。 */
export interface DiagnosticExportError {
  /** fs errno（如 ENOSPC / EACCES / ENOENT）；非 fs 错误归一为 EUNKNOWN */
  code: string
  message: string
}

/**
 * 诊断包导出结果（DIAGNOSTICS_EXPORT_BUNDLE invoke 返回值）。
 *
 * **零 rejection 面**（对齐 DEBUG_RUN_LOG_RETENTION 先例）：用户取消保存对话框返回
 * canceled；打包/写盘失败返回 error（含具体 errno）——handler 全路径不向 renderer 抛
 * invoke rejection，调用方按 status 三态分支。
 */
export type DiagnosticExportBundleResult =
  | {
    status: 'exported'
    /** 产物 zip 绝对路径（用户自选保存位置） */
    path: string
    /** zip 字节数 */
    bytes: number
    entryCount: number
    /** zip 内条目名清单（与清单收集顺序一致） */
    entryNames: string[]
    summary: DiagnosticExportSummary
  }
  | { status: 'canceled' }
  | { status: 'error'; error: DiagnosticExportError }

// ── 会话 JSONL 导出（SESSION_EXPORT_JSONL = 'session:export-jsonl' invoke 通道）
//    [2026-10-12 立项] ─────────────────────

/**
 * 会话 JSONL 导出请求 payload（renderer → main）。
 *
 * sessionFile 来自 renderer 持有的 SessionSummary.sessionFile（活跃 session 来自 pi
 * get_state，持久化 session 来自磁盘扫描），是**半可信输入**——main 侧复制前必须校验
 * 其位于会话文件三棵树 `<piAgentDir>/sessions|subagents|btw` 之内，越界拒绝不 fallback。
 * 缺失 = pi 延迟写入窗口（首条消息前文件未落盘，规则 #6），renderer 菜单项禁用；
 * main 侧仍按畸形 payload 防御（报错可消费，不静默）。
 */
export interface SessionJsonlExportPayload {
  /** 目标会话 id（日志归因 + suggestedName 缺省回退，不参与源路径推导） */
  sessionId: string
  /** 会话 JSONL 绝对路径（SessionSummary.sessionFile；main 侧三树校验的校验对象） */
  sessionFile?: string
  /** 保存对话框默认文件名（renderer 侧建议值 = 会话 label；main 侧清洗后使用，不盲信） */
  suggestedName?: string
}

/** 导出失败明细（对齐 DiagnosticExportError 形态：具体 errno，不吞成布尔）。 */
export interface SessionJsonlExportError {
  /** 错误码：EPATH（源路径越界三树）/ EINVALID（payload 畸形缺 sessionFile）/
   *  EDIALOG（保存对话框失败）/ fs errno（如 ENOENT / EACCES）；其余归一 EUNKNOWN */
  code: string
  message: string
}

/**
 * 会话 JSONL 导出结果（SESSION_EXPORT_JSONL invoke 返回值）。
 *
 * **零 rejection 面**（对齐 DiagnosticExportBundleResult 先例）：用户取消保存对话框返回
 * canceled；校验拒绝/复制失败返回 error（含具体错误码）——handler 全路径不向 renderer 抛
 * invoke rejection，调用方按 status 三态分支。
 */
export type SessionJsonlExportResult =
  | {
    status: 'exported'
    /** 产物 JSONL 绝对路径（用户自选保存位置） */
    path: string
    /** 复制字节数（源文件大小） */
    bytes: number
  }
  | { status: 'canceled' }
  | { status: 'error'; error: SessionJsonlExportError }

// ── shieldsView 遮蔽面上报（browser:shields invoke 通道，display-containers §6.7）──

/** 几何矩形（视口坐标 CSS px，getBoundingClientRect 同空间；view rect 链同一坐标系） */
export interface ShieldRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * shieldsView 遮蔽面单项（模态表面聚合 §6.7 的 view 遮蔽族成员，renderer 聚合侧上报；
 * 主进程消费方语义：无条件隐藏 / 几何相交隐藏双档，见 display-gate.ts）。
 * - fullscreen=true：全屏阻塞面（遮罩盖满视口）→ 无条件隐藏 view
 * - fullscreen=false：非全屏面（横幅/弹出层族）→ 与 view 矩形几何相交才隐藏；rect 缺失
 *   按相交保守处理（宁可隐藏 view 也不让阻塞交互被盖住——fail-safe 方向）。
 */
export interface ShieldFace {
  id: string
  fullscreen: boolean
  rect?: ShieldRect
}

/**
 * renderer → main 遮蔽面**全量**上报 payload（browser:shields invoke 通道，替换语义）。
 * preload ElectronAPI 签名 / renderer ipc 封装与聚合上报 / main handler 校验（runtime
 * 再校验，类型不作信任依据）三方共用同一形态声明，防漂移。
 */
export interface ShieldsFacesPayload {
  faces: ShieldFace[]
}

// ── browser:overlay-state 浮层开合/内容上报（display-containers §7.4）──

/**
 * 浮层内容种类词表（browser 网页 / workspace 会话工作区——overlay 重构后承载 workflow/
 * scheduler/canvas 三类视角的两层 tab 壳；legacy workflow/scheduler/canvas 字面量保留
 * 为只读兼容：入口不再写入，段派生与既有判据仍依赖其字面量 / plugin 插件声明内容——容器
 * 扩展点统一 §6.8 插件内容载体），`browser:overlay-state` IPC payload 契约的词表单源：
 * core overlay 域（OverlayKind 派生别名）、main display-gate 校验解析、preload
 * ElectronAPI 签名、renderer ipc 封装四方共用同一形态声明，防漂移——renderer 侧收窄
 * 为子集时 TS 结构可赋值性会使手抄词表漂移静默通过，main 侧只剩运行时 throw 兜底。
 */
export type OverlayContentKind = 'browser' | 'workspace' | 'workflow' | 'scheduler' | 'canvas' | 'plugin' | 'artifact'

// ── browser:state view 状态推送（display-containers W2）──

/**
 * `browser:state` 推送载荷（main → renderer；BROWSER_STATE 通道）。
 *
 * main BrowserViewManager 托管状态（七字段）+ sessionId 组装的完整推送形态：
 * preload ElectronAPI 签名 / renderer ipc 封装（BrowserPane 地址栏回填 + loading/
 * error 态）/ main 侧组装点三方共用同一形态声明，防漂移。main 内部托管态类型 =
 * `Omit<BrowserFrameState, 'sessionId'>`（browser-view-manager BrowserViewState 派生）。
 */
export interface BrowserFrameState {
  sessionId: string
  /** 当前 URL（did-navigate / did-navigate-in-page 更新） */
  currentUrl: string
  /** 是否加载中 */
  isLoading: boolean
  /** 最近一次加载错误（did-fail-load 记录；成功导航后清空） */
  error: { errorCode: number; errorDescription: string; validatedURL: string } | null
  /** render-process-gone 后非 null（进程崩溃原因；成功导航后清空）——
   *  renderer 落「创建失败」占位族（§5.3 两类占位区分），重试 = create + show + navigate */
  processGone: { reason: string } | null
  /** 是否可后退（did-navigate 后同步 navigationHistory） */
  canGoBack: boolean
  /** 是否可前进（did-navigate 后同步 navigationHistory） */
  canGoForward: boolean
  /** 当前缩放因子（setZoomFactor 后回推，useBrowserZoom 基准一致） */
  zoomFactor: number
}
// ── local-file 源码读取（LOCAL_FILE_READ invoke 通道；同族 servable 预检已随白名单
//    制退役，remote-host-parity F14/E23）[chat-html-support §6.9 D9 / §8.2 S3] ─────

/**
 * `localFile:read` 源码内容读取失败原因：白名单谓词三原因 + 读取本身失败
 * （权限 / 解码等）。[remote-host-parity F14] 预检通道已退役，本枚举仅服务
 * `LOCAL_FILE_READ`（DetailPane 等非 html 消费）。
 */
export type LocalFileReadReason = 'not_found' | 'is_dir' | 'out_of_whitelist' | 'read_failed'

/**
 * `localFile:read` 源码内容读取结果（DetailPane 产物源码读取）。
 *
 * 谓词与 local-file 协议 handler 同一白名单模块（越界不触 fs）；通道准入前缀 = 产物子树
 * `<dataDir>/ext-sessions/<sid>/artifacts/**`（读通道收窄面）+ 会话项目 `.tmp/` 子树：
 * - `ok: true`  → `content` + `truncated`（超 1 MiB 截断，与 runtime `file.read` 同语义）
 * - `ok: false` → `reason` 指明失败原因
 */
export type LocalFileReadResult =
  | { ok: true; content: string; truncated: boolean }
  | { ok: false; reason: LocalFileReadReason }

// ── artifact:* 族（html 预览桌面缓存拉取链，remote-host-parity E9/E10/F11）──────────

/**
 * `artifact:cache-put` 请求 payload：WS `file.readBinary` 拉回的产物字节（base64）落盘
 * 客户端会话树 html-cache 域。relPath = 产物相对会话 artifacts 树的相对路径
 * （`artifactsRelPathOf` 推导，SSOT 同源），落盘路径 = `html-cache/<relPath>`。
 */
export interface ArtifactCachePutPayload {
  /** 会话 id（html-cache 域分区；非法 id main 侧拒绝） */
  sessionId: string
  /** 产物相对 artifacts 树的相对路径（拒绝绝对形态 / `..` 段 / NUL） */
  relPath: string
  /** 产物字节（base64；解码后超过 FILE_READ_BINARY_MAX_BYTES 拒绝） */
  base64: string
}

/** `artifact:cache-put` 失败原因。 */
export type ArtifactCachePutFailureReason =
  | 'invalid_session'
  | 'invalid_path'
  | 'too_large'
  | 'write_failed'

/** `artifact:cache-put` 结果（原子写失败不抛错，回结构化原因）。 */
export type ArtifactCachePutResult =
  | { ok: true; path: string }
  | { ok: false; reason: ArtifactCachePutFailureReason }

/**
 * `artifact:loopback-url` 请求 payload：取该会话产物的带票据 loopback URL。relPath 语义
 * 同 `ArtifactCachePutPayload.relPath`；revision 仅拼进 `?r=` 作 iframe 重导航 cache-buster，
 * 不参与鉴权与路径归属。
 */
export interface ArtifactLoopbackUrlPayload {
  sessionId: string
  relPath: string
  revision: number
}

/** `artifact:loopback-url` 结果；url 含 `<sid>/<loopback-ticket>/<rel>` 与 `?r=<revision>`。 */
export type ArtifactLoopbackUrlResult =
  | { ok: true; url: string }
  | { ok: false; reason: ArtifactCachePutFailureReason | 'unavailable' }

// ── cookie 登录态刷新（QUOTA_REFRESH_COOKIE = 'quota:refresh-cookie' invoke 通道）
//    [quota cookie 刷新器] ──────────────────────────────────────────────────

/**
 * quota:refresh-cookie 请求 payload。fetcherId 必须在 QUOTA_REFRESH_TARGETS 在册
 * （main handler 校验，不在册 reject）；providerId 决定 persist partition 与 secrets
 * 文件名（`<providerId>-cookie.txt`）。
 */
export interface QuotaRefreshCookiePayload {
  fetcherId: string
  providerId: string
}

/**
 * quota:refresh-cookie 返回。ok=false 时 error 携带可展示原因（超时 / 页面加载失败 /
 * 未知 fetcher）；ok=true 时 cookie 携带导出的目标域 cookie 串（`name=value; name2=value2`
 * 手贴格式）。main 刷新器不落盘——secrets 文件的唯一写方进程 = runtime QuotaService，
 * 导出串经 IPC 回 renderer 后由续期链走 quota.configure 保存链单点落盘
 * （跨进程单写方裁决，data-source-registry #66）。
 */
export interface QuotaRefreshCookieResult {
  ok: boolean
  cookie?: string
  error?: string
}

// ── 自定义字体文件字节读取（READ_FONT_BYTES = 'font:read-bytes' invoke 通道）
//    [font-system §3.3 D10，u-foundation] ───────────────────────

/**
 * `font:read-bytes` 请求 payload（renderer → main）。
 *
 * `path` 是**半可信输入**（来自 `pickFile` 返回值或 `fontLibrary[].path` 重放值）：main 侧
 * 必须先做凭据目录禁区判定（符号链接解析后的真实路径）+ 内容三关校验（扩展名 / 字节数 /
 * magic bytes），校验通过才读字节——校验拒绝与读盘失败包成 `ok: false` 的 reason 返回，
 * 不向 renderer 抛 invoke rejection。
 */
export interface ReadFontBytesPayload {
  /** 字体文件绝对路径 */
  path: string
}

/**
 * 重放失效的两类已知 reason 字面量（main REASON_* 的单点定义）。
 *
 * main（gateway/font-handlers）与 UI（SettingsFontsSection statusFor）双侧 import 本常量——
 * 字面量改写只发生在这里，不存在「UI 侧自备同文文案」的静默漂移通道。
 */
export const FONT_READ_REASON_NOT_FOUND = '源文件已不存在'
export const FONT_READ_REASON_UNREADABLE = '无法读取字体文件，可能已损坏'

/**
 * `font:read-bytes` 返回（renderer → main → renderer）。
 *
 * - `ok: true`  → `bytes` 携带字体文件字节，renderer 直接 `new FontFace(family, bytes)`
 * - `ok: false` → `reason` 是一句**人可读的失败原因**（如「不是受支持的字体文件」/
 *   「文件过大」/「无法读取，可能已损坏」），**不是错误码枚举**——出现本地化需求时才
 *   引入错误码枚举 + locale 映射，v1 不做（正是本契约明示规避的复杂度）。
 *
 * `reason` 的消费形态（双通道，font-system 终态同步登记）：
 * - **导入失败提示**：直接显示 reason 原文——`importFont` 把 reason 包进 Error 抛出，
 *   调用方 toast 展示，不经映射。
 * - **重放失效标注**：`SettingsFontsSection.statusFor` 对两类已知 reason（上方导出的
 *   `FONT_READ_REASON_*` 常量，双侧 import）做 locale 映射；未命中的 reason 经
 *   `restoreFailed('{reason}')` 透传原文。**main 新增 reason 时须同步扩展该映射**，
 *   否则 en-US locale 用户会看到中文原文（zh 用户无感知、检查全绿的静默退化）。
 *
 * v1 的 reason 为**非本地化中文**（与设计 §3.1 失败路径表文案形态一致，IPC 两侧同源 zh
 * 字面量；renderer 侧 preload 缺失时的降级文案同理），不维护码 → 文案映射表。
 */
export type ReadFontBytesResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: string }
