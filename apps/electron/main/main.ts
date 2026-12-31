/**
 * Main 进程入口（纯编排脚本）。
 *
 * 对应 spec §4.2 M1「应用生命周期编排」。重构后 main.ts 只做两件事：
 *   ① 注册子系统（构造 MainContext + registerIpcHandlers）
 *   ② 串联 Electron 生命周期事件（whenReady / window-all-closed / activate / before-quit）
 *
 * 所有具体能力委托给 M2/M3/M4/M5。全局状态下沉到 MainContext（替代散落的 let）。
 *
 * [HISTORICAL] 不变量（必须在实现中守护）：
 *
 * 1. EPIPE 兜底：concurrently/终端关闭后 pipe 断开，console 写入触发 uncaught exception
 *    → process.stdout/stderr.on('error', EPIPE → destroy())
 *
 * 2. Dev 模式隔离：
 *    - TAIJI_AGENT_DATA_DIR = resolveDevDataDir(...)（受控采信：外部值仅当解析后
 *      位于 ~/.taiji-dev 树内才采信——装配器 per-worktree 实例目录；其余固定
 *      ~/.taiji-dev，2026-09-08 泄漏事故防线语义保留）
 *    - TAIJI_AGENT_PORT_OFFSET ?? DEV_PORT_OFFSET（无泄漏风险，保持兜底语义）
 *    - app.setPath('userData', 隔离目录)  ← 防 Chromium LevelDB LOCK 竞争
 *
 * 3. local-file:// 协议路径白名单 = computeLocalFilePrefixes 纯函数
 *    （app.getAppPath/getDataDir/tmpdir/用户内容子目录 + path.sep 后缀；dev 含 cwd，打包态剔除）
 *    构造单一来源 = gateway/local-file-handlers 的 getAllowedLocalFilePrefixes
 *
 * 4. Runtime 启动时序（D1 决策）：createWindow 先于 spawn runtime
 *    - whenReady: createWindow → register → registerShortcuts → runtime.startAndNotify
 *    - activate: 同上（window-all-closed 在 macOS 不 stop runtime，activate 复用）
 *    - 打包态首启且 pi 未装：registerShortcuts 之后先等 pi 下载完成
 *      （settlePiBeforeRuntime，每进程一次），再拉起 holder 与 runtime
 *
 * 5. before-quit 二段式：event.preventDefault() → stop runtime → app.quit()
 *    （isQuitting flag 防第二次进入死循环）
 *
 * 6. window-all-closed：macOS 不 quit（activate 会复用 runtime），其他平台 stop+quit
 *
 * 7. local-file scheme 特权声明（registerSchemesAsPrivileged）必须保持在 app ready
 *    之前的模块顶层调用（scheme 级全局特权，ready 后注册不生效）；特权集取舍与
 *    standard 陷阱见声明点注释块
 *
 * 生命周期时序：
 * ```
 *   app.whenReady:
 *     1. protocol.handle('local-file', 路径白名单校验)
 *     2. mainWindow = createWindow({windowId:'win-1'})
 *     3. windowManager.register('win-1', mainWindow)
 *     4. shortcutRegistry.registerGlobal(mainWindow)
 *     5. 打包态且 pi 未装：等 pi 下载完成（settlePiBeforeRuntime）
 *     6. if !mock: runtime.startAndNotify(mainWindow)
 *
 *   app.window-all-closed:
 *     - darwin: 保留（不 quit，activate 复用 runtime）
 *     - 其他:   runtime.stop() → shortcuts.unregisterAll() → app.quit()
 *
 *   app.activate (darwin):
 *     - 若无窗口: 重复 whenReady 的 2-6 步
 *
 *   app.before-quit:
 *     - if isQuitting: 放行
 *     - else: preventDefault → runtime.stop().finally(unregisterAll + quit)
 * ```
 *
 * 依赖方向：main.ts → context + interfaces + gateway + window-factory + 三个 Facade 实现
 */
import path from 'node:path'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { app, protocol, net, BrowserWindow, crashReporter, safeStorage } from 'electron'
import { DEV_PORT_OFFSET, BROWSER_STATE, PI_HOLDER_SOCKET_ENV, PI_VERSION, UPDATE_ERROR } from '@taiji/shared'
import type { CrashLogWriter, LaunchResult, UpdateErrorPayload } from '@taiji/shared'
import { RUN_CHECKPOINT_FAILED_PREFIX, RUN_CHECKPOINT_FAILED_RETENTION, getRunStatePaths, getDataDir, DATA_DIR_ROOT_NAMES } from '@taiji/shared/paths'
import { createMainContext } from './context.js'
import type { MainContext } from './interfaces.js'
import { RuntimeSupervisor } from './supervisor/runtime-supervisor.js'
import { WindowManager } from './window/window-manager.js'
import { createWindow } from './window/window-factory.js'
import { ShortcutRegistry } from './shortcuts/shortcut-registry.js'
import { BrowserViewManager } from './browser/browser-view-manager.js'
import { ReleaseChecker } from './release-checker.js'
import { resolveSourceOrder } from './update/source-resolver.js'
import { createStartupErrorQueue } from './update/startup-error-queue.js'
import { HolderSupervisor } from './holder/supervisor.js'
import { setHolderStdinFdProvider } from './update/platform-updater.js'
import { createPiStartupGate, hydratePiFromInstaller, predownloadPi } from './update/pi-guidance.js'
import { hasInstalledPi, removeStalePiStaging } from './update/pi-runtime-cache.js'
import { MockReleaseChecker, DEV_MOCK_UPDATE_ENABLED } from './dev/mock-release-checker.js'
import { updateOrchestrator } from './update/orchestrator.js'
import { maybeRollbackInterruptedUpdate, cleanupCompletedUpdate } from './update/update-self-healer.js'
import { killActiveCurlDownloads } from './update/curl-download.js'
import { registerIpcHandlers } from './gateway/ipc-handlers.js'
import { startArtifactLoopbackServer } from './artifact/loopback-server.js'
import { getAllowedLocalFilePrefixes, getSessionTmpEncodeCwdDirs } from './gateway/local-file-handlers.js'
import {
  buildLocalFileErrorResponse,
  decorateLocalFileResponse,
} from './gateway/local-file-response.js'
import { fixPathEnv } from './supervisor/shell-env.js'
import { flushStderrSink } from './supervisor/process-control.js'
import { initMainLogger, closeMainLogger, mainLogger } from './logs/main-logger.js'
import { initCrashLog, crashLog, getCrashLogDir } from './logs/crash-log.js'
import { backfillMinidumpSummaries } from './diagnostics/minidump-backfill.js'
import { RemoteLinkController } from './remote-link/controller.js'
import { RemoteHostStore } from './remote-link/host-store.js'
import { attachRuntimePortSnapshotDecorator } from './remote-link/send-decorator.js'
import { buildLocalFileFetchUrl, probeLocalFileUrlPathname } from './utils/local-file-prefixes.js'
import { sweepStaleAtomicWriteTmp } from './utils/atomic-write-json.js'
import { resolveDevDataDir } from './utils/dev-data-dir.js'
import { resolvePackagedDataDir } from './utils/packaged-data-dir.js'

// ── PATH 修复（GUI 启动时补全用户级 bin 目录）──────────────────────
// macOS LaunchServices 给 GUI 进程的 PATH 是最小值（/usr/bin:/bin:...），
// 缺 ~/.local/bin、~/.cargo/bin、/opt/homebrew/bin 等。此处从登录 shell 读取
// 完整 PATH 补全，后续 buildSafeEnv 自然传递到 pi，pi 的 bash 工具才能找到 uv 等用户 CLI。
// 必须在 buildSafeEnv / spawn 之前执行。
fixPathEnv()

// ── local-file scheme 特权声明（ai-voice-tts 设计 §7.7 改动 2）─────────────
// registerSchemesAsPrivileged 是 scheme 级全局特权，必须在 app ready 之前调用（模块顶层）。
// 声明 { secure, stream }：stream 让 Chromium media 栈直接以流方式加载 local-file 音频
// （TTS 朗读缓存 WAV 播放的前提——未声明特权时 media 栈对自定义 scheme 直接
// MEDIA_ERR_SRC_NOT_SUPPORTED（errCode 4），与 CSP 无关的第二层拦截，设计前提 8 实测）；
// secure 仅作安全声明（local-file handler 有白名单校验）。
// 不可带 standard: true（实测陷阱，§7.7）：standard scheme 的 URL 解析会把路径首段吞成
// host（local-file:///Users/x 被规范化为 local-file://users/x，handler 拿到的 pathname
// 缺首段、白名单必 403），现役 markdown 图片拼法（encodeURIComponent 整段路径）依赖
// opaque 解析形态，standard 会连带破坏全部既有 local-file 消费方。
// supportFetchAPI / corsEnabled 不预声明（M0 特权面最小化——仅 fetch→blob 降级路径需要，
// 启用须与 CSP connect-src local-file: / media-src blob: 一次补齐三处，设计 §7.7）。
protocol.registerSchemesAsPrivileged([
  { scheme: 'local-file', privileges: { secure: true, stream: true } },
])

// ── EPIPE 兜底 ───────────────────────────────────────────────────
// concurrently/终端关闭后 pipe 断开，console 写入触发 uncaught exception
process.stdout?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.stdout.destroy()
})
process.stderr?.on?.('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.stderr.destroy()
})

// ── 进程级兜底（unhandledRejection / uncaughtException）────────
// [HISTORICAL] E1/W2：main 进程绝不能因一个未捕获异常退出。
// 选择「log + 不 exit」而非 process.exit：
//   - exit 会让 supervisor 启动的 runtime 子进程成孤儿（PPID 变 1），
//     runtime 失去监管继续运行但无人能 stop，资源泄漏更危险
//   - 仅记录日志，状态可能不一致，但靠 exit 事件上报兜底（runtime 意外退出广播
//     runtime-failed）；日志已落盘供事后诊断。
// 注意：uncaughtException 后 Node 默认行为已改为不退出（Node 15+），
//       此处显式注册仅为统一日志格式、避免 stderr 被默认 handler 抢占。
process.on('unhandledRejection', (reason) => {
  console.error('[main] Unhandled rejection:', reason)
})
process.on('uncaughtException', (err) => {
  console.error('[main] Uncaught exception:', err)
  // dev 模式（!app.isPackaged）直接 exit(1) 暴露问题——dev 下没有 exit 事件上报兜底，
  // 静默吞会让开发者在不知不觉中带病继续开发。prod 保持「不 exit，靠 exit 事件上报兜底」
  // （exit 会让 runtime 子进程成孤儿，资源泄漏更危险）。
  if (!app.isPackaged) process.exit(1)
})

// SIGTERM（dev-instance Ctrl+C/SIGHUP 转译、系统 shutdown/logout）→ app.quit()：
// 走既有 before-quit 优雅链（runtime stop → destroyAll pi → pi 自身 handler 清
// tracked shell），而非默认暴死——暴死会让 runtime/pi/shell 整树成孤儿（孤儿 shell
// 加固②的 main 侧承接点；prod 同样受益：系统关机也给应用发 SIGTERM）。
// 重复信号安全：before-quit 首行 isQuitting 幂等卫兵。
process.on('SIGTERM', () => {
  app.quit()
})

// ── 路径 & 模式 ──────────────────────────────────────────────────
const isDev = !app.isPackaged

// getDataDir（shared SSOT）：读 TAIJI_AGENT_DATA_DIR，缺省 ~/.taiji-dev（缺省反转，
// fail-safe default——见 shared/paths.ts [HISTORICAL]）。两形态经下方受控采信解析：
// dev → resolveDevDataDir（~/.taiji-dev 树），打包 → resolvePackagedDataDir（~/.taiji 树）。

// Dev 模式：自动隔离数据目录和端口，防止与 prod 实例冲突。
// TAIJI_AGENT_DATA_DIR 受控采信（R-13 修复）：外部值仅当解析后位于 ~/.taiji-dev
// 目录树内才采信（装配器 dev-instance.mjs 注入的 instances/<worktree> per-worktree
// 实例目录——多 worktree 并行 dev 的数据隔离权威来源）；其余（未设 / 泄漏值如
// ~/.taiji / 任意树外路径）一律固定回 ~/.taiji-dev，防宿主环境泄漏使 dev 读到
// prod 数据。解析序（e2e 豁免 → 树内采信 → 固定）与 [HISTORICAL] 事故背景见
// utils/dev-data-dir.ts。
// PORT_OFFSET 无数据泄漏风险，刻意保留 `??` 外部覆盖语义（不动）。
if (isDev) {
  process.env.TAIJI_AGENT_DATA_DIR = resolveDevDataDir(process.env, homedir())
  process.env.TAIJI_AGENT_PORT_OFFSET = process.env.TAIJI_AGENT_PORT_OFFSET ?? String(DEV_PORT_OFFSET)
  // 隔离 Electron userData，防止与 prod 实例共享 Chromium 存储（LevelDB LOCK 竞争）。
  // 从 TAIJI_AGENT_DATA_DIR 派生（而非硬编码 .taiji-dev）：多 worktree 并行 dev 时
  // 各实例用独立数据目录，userData 隔离随之成立——否则单实例锁互斥导致第二个 dev
  // 实例静默退出（subagent-drawer-blank 设计 §8.2 验收场景实测发现）。
  app.setPath('userData', path.join(process.env.TAIJI_AGENT_DATA_DIR ?? path.join(homedir(), DATA_DIR_ROOT_NAMES.dev), 'electron'))
} else {
  // 打包态：数据目录固定 ~/.taiji（外部注入值仅当 resolve 后位于 ~/.taiji 树内才
  // 采信——与 dev 侧 resolveDevDataDir 树检查镜像对称，防宿主 shell 残留的 dev 值
  // 使打包版写 dev 目录）。缺省反转（getDataDir 缺省已改 ~/.taiji-dev）后，这里是
  // prod 数据目录的唯一权威固定点；本赋值早于下方 initMainLogger / initCrashLog
  // 等一切 getDataDir() 消费者，并经 process-control spawn 显式透传给 runtime
  // （TAIJI_AGENT_PACKAGED 与 TAIJI_AGENT_DATA_DIR 成对注入，runtime 入口有交叉断言）。
  process.env.TAIJI_AGENT_DATA_DIR = resolvePackagedDataDir(process.env, homedir())
  // 自置位 PACKAGED=1：getDataDir 的 prod 值准入检查（C-proc-26）要求持有 ~/.taiji
  // 树值的进程声明 prod 形态——打包 main 自身后续的 getDataDir() 消费也走这条链。
  // 出站侧不受影响：spawn 子进程经 buildSafeEnv/buildOutboundChildEnv 按需注入或剥除。
  process.env.TAIJI_AGENT_PACKAGED = '1'
}

// ── crashReporter（fix-renderer-crash-recovery F4：取证深度）────────────
// 启用本地崩溃转储：Blink 的 V8 OOM handler 在 IMMEDIATE_CRASH 前已写好
// v8-oom-location / v8-oom-detail 两个 crash key，只有 crashReporter 开启才随 minidump
// 落盘——未启用时 renderer 崩溃只剩 render-process-gone 一行（reason/exitCode），
// 堆 OOM 的具体崩点不可归因。纯诊断落盘，零自动恢复（ADR-0122 不冲突）。
// crashDumps 属运行时目录不进 electron-builder files；路径从 getDataDir() 动态推导，
// dev 多实例按各自 dataDir 天然隔离（C-proc-26）。uploadToServer: false = 本地留档、
// 无任何网络上报（submitURL 因此可省，Electron d.ts 契约）；目录先建（setPath 要求存在）。
try {
  mkdirSync(path.join(getDataDir(), 'crash-dumps'), { recursive: true })
  app.setPath('crashDumps', path.join(getDataDir(), 'crash-dumps'))
  crashReporter.start({ uploadToServer: false })
  console.log(`[main] crashReporter enabled, dumps at ${path.join(getDataDir(), 'crash-dumps')}`)
} catch (err) {
  // 取证基建缺席（极端：磁盘满/权限）不得阻断启动——崩溃退化为 render-process-gone 一行
  console.error('[main] crashReporter start failed:', err)
}

// ── main 日志落盘（D6-①）────────────────────────
// initMainLogger：建 <dataDir>/logs/ + 启动保留期清理（一次 + 每日复扫定时器）。
// 必须晚于上面 isDev 块的 TAIJI_AGENT_DATA_DIR 隔离
// （getDataDir() 动态推导，dev 实例日志须落 ~/.taiji-dev 而非 prod 目录）；
// 早于一切业务初始化（render-process-gone / 启动期异常的落盘通道先于消费者就绪）。
// writer 未 init 时 no-op，这里失败（磁盘满/权限）不阻断 app 启动。
initMainLogger({ isPackaged: app.isPackaged })

// ── 崩溃登记清单 writer init（crash-forensics §3.3 D1）────────────────
// main 写 <dataDir>/logs/crashes/main.jsonl（main 自身 + renderer 事件；runtime 侧
// 事件也经本文件写入——main 侧事件接线单元 u1f 的挂点在 supervisor/window-factory）。
// initMainLogger 之后（同读 getDataDir() 动态推导）+ 早于一切业务挂接；纯惰性 IO
// 零副作用，未 init 时各挂点 append 为 no-op（writer 契约）。
initCrashLog()

// ── 单实例锁（integrity-hardening §3.2 D2d）───────────────────────
// 双开 = 两个实例并发 spawn runtime、并发读写同一数据目录，会命中「pi session 文件
// EEXIST 永久卡死」历史事故区（AGENTS.md 规则 6）。锁必须晚于上面 isDev 块的
// app.setPath('userData')：Electron 单实例锁按 userData 路径区分，dev 隔离目录
// 让 dev 实例与 prod 实例互不误伤。第二实例 app.quit() 后模块级代码仍会同步执行
// （quit 流程触发 before-quit，其清理链对未启动状态幂等），whenReady guard
// 阻止其创建窗口 / spawn runtime。
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
  // 第二实例必须立即退出。app.quit() 是异步的——不截断的话后续启动块照常 spawn
  // runtime，随 quit 完成被 supervisor 清理（runtime 静默死亡 + 孤儿资源；e2e 双段
  // 构造必撞）。第二实例此刻无窗口无子进程，exit(0) 无资源需要走 quit 钩子清理
  process.exit(0)
}

// ── run 目录运行态：marker + checkpoint 常量（D1 marker 行 / D3）──────────────
// 常量必须在下方启动块求值之前初始化（模块级 const 无提升）；落点 `<dataDir>/run/`，
// run 目录文件名族 SSOT = @taiji/shared/paths RUN_* 常量族（【oe-audit C8】：原
// 此处与 runtime-checkpoint.ts / export-diagnostic-bundle.ts 三处手抄字面量收敛为单点，
// 「双胞胎显式对齐」的漂移风险构造性消失）。
/** 本进程是否已为陈旧 checkpoint 记过 reattach-skipped（D3：重复失败不重复记事件）。 */
let staleCheckpointReported = false

// ── main 存活 marker + checkpoint 冷启动判定（crash-forensics D1 marker 行 / D3）──
// marker 语义 = 「main 存活」：启动写（本块）、正常退出清（will-quit）、下次启动发现残留
// 即上次 unclean（补记 layer=main/event=crash/reason=unclean-exit）。同一份设施两个消费者：
// ① main 自身崩溃自记（D1 防漏设计②）；② checkpoint 冷启动可信度判定（D3：unclean 才可信）。
// 三步顺序不可换：消费上次残留（读旧 marker）→ 判 checkpoint 可信度 → 写本实例 marker
// （先写后消费会把本实例的 marker 当残留消费掉）。
// 只在获锁实例执行：第二实例（未获锁）随后经 will-quit 清 marker——若它也写，会抹掉正在
// 运行的主实例的存活标记（marker 语义 = 主实例存活，不是「某个 main 进程启动过」）。
const runStatePaths = resolveRunStatePaths()
if (gotSingleInstanceLock) {
  // ① 上次残留一次性消费：unclean = 上次 main 未走完退出链（kill -9 / 崩溃 / 断电）
  const unclean = consumeResidualRunMarker(runStatePaths, crashLog)
  // ② checkpoint 可信度判定（D3 真值表）：clean exit 但 checkpoint 残留（删除被 killed
  //    短路跳过 / 删除失败）→ 忽略 + 隔离残留（重命名进失败现场家族）+ 记 reattach-skipped，
  //    冷启动维持 lazy（不 eager spawn，A3b 反向验收语义）。unclean → 可信，留给随后启动的
  //    runtime 的 reattach 编排（u5）消费，本块零动作。
  if (resolveColdStartTrust({
    unclean,
    checkpointExists: existsSync(runStatePaths.checkpointPath),
  }) === 'stale-residual') {
    isolateStaleCheckpoint(runStatePaths, crashLog)
  }
  // ③ 写本实例存活 marker（覆盖式：本实例是唯一主实例，旧残留已在 ① 消费）
  writeRunningMarker(runStatePaths)
  // ④ minidump 自动归因回填（frontend-incremental F11/Stage 3）：上次运行崩溃留下的
  //    .dmp 解析 Crashpad 注解回填 crashes/main.jsonl（幂等：已回填文件名从崩溃日志
  //    读集合跳过）。单次启动扫描，零重试零定时器（ADR-0190）；回填是崩溃取证旁路，
  //    任何失败只 warn 不阻断启动。目录从 getDataDir() 动态推导（dev 多实例天然隔离）。
  try {
    const crashLogPath = path.join(getCrashLogDir(), 'main.jsonl')
    const backfill = backfillMinidumpSummaries({
      pendingDir: path.join(getDataDir(), 'crash-dumps', 'pending'),
      crashLogPath,
      crashLog: crashLog,
      logger: mainLogger,
    })
    if (backfill.failed > 0) {
      // 回读校验未命中 = append 静默吞错（崩溃日志不可写 / crashes 目录被同名文件占位 /
      // 磁盘故障）。回执必须与落盘事实一致：现象（N 条未落盘）→ 原因 → 下一步（查权限重启）。
      console.error(
        `[main] minidump backfill: ${backfill.failed} crash entries NOT persisted `
          + `(${crashLogPath} not writable or disk error); `
          + 'check the crashes directory permissions and restart',
      )
    }
    if (backfill.appended > 0) console.log(`[main] minidump backfill: ${backfill.appended} crash entries appended`)
  } catch (err) {
    // 启动期取证旁路：回填失败不阻断启动链（对齐 crashReporter 块同款容错），
    // 只经 console 落 stderr（main-logger 已 init 但旁路故障不反灌主日志流）
    console.error('[main] minidump backfill failed:', err)
  }
}

// ── 全局状态容器 ─────────────────────────────────────────────────
// 构造三个 Facade + MainContext（替代旧代码散落的 let mainWindow / let settingsWindow）
const runtime = new RuntimeSupervisor()
/** 把一条升级错误推给主窗口（renderer 未订阅时这次推送丢失，由 startupErrorQueue 补投）。 */
function pushUpdateError(payload: UpdateErrorPayload): void {
  const win = ctx.mainWindow
  if (win && !win.isDestroyed()) win.webContents.send(UPDATE_ERROR, payload)
}
/**
 * 启动相位升级错误补投队列（dmg-r1-1）。
 *
 * holder 版本门 / 渡口拒绝发生在 bootstrapMainWindow 内，此刻 renderer 尚未挂载
 * （AppShell 仅在 WS 连接后渲染，Sidebar setup 才注册 onUpdateError 监听），
 * webContents.send 无缓冲必丢。载荷入队，由 renderer 的启动拉取（update:getLaunchResult）
 * 排空补投：推送是即时提示（已订阅时立刻可见），队列是事实通道（ADR-0097 拉为主、推补充）。
 */
const startupErrorQueue = createStartupErrorQueue(pushUpdateError)
// holder 已死事件（E9，G3「两者有联动」）：死亡后摘 TAIJI_PI_HOLDER_SOCKET——env 是
// runtime holder 模式唯一判据（safe-env spawn 时读 process.env），残留会让用户点重试
// 的 runtime 走已死 socket → holderFatal → 复死；摘除后重试即直连。
const holder = new HolderSupervisor({
  notifyRejected: reason => {
    // UI 文案不进 main（design.md 双语承诺 + 分层职责）：reason 经 errorCode 结构化传输，
    // renderer 按 COMPAT_FERRY_REJECTED 前缀映射 i18n 文案（use-app-update-errors.resolveErrorMessage）
    startupErrorQueue.enqueue({
      stage: 'replacing',
      message: '', errorCode: `COMPAT_FERRY_REJECTED:${reason}`,
    })
  },
  onHolderLost: () => { delete process.env[PI_HOLDER_SOCKET_ENV] },
})
setHolderStdinFdProvider(() => holder.stdinFd)
const windows = new WindowManager()
const shortcuts = new ShortcutRegistry()
const ctx: MainContext = createMainContext({ runtime, windows, shortcuts, isDev })
/**
 * 启动结果缓存（D5 决策）：cleanupCompletedUpdate 返回的终态上下文，
 * renderer 启动时通过 update:getLaunchResult 一次性读取后清空（consumed 语义）。
 * 生命周期 = 进程内一次性（app 不重启则不再重复 toast）。
 */
let launchResultCache: LaunchResult | null = null
// Browser drawer 的 WebContentsView 管理器（依赖 windows Facade 取窗口引用）。
// W2：注入 onStateChange 回调，webContents 事件触发时把 state 推给主窗口 renderer（BrowserPane），
// 用于地址栏回填真实 URL（防钓鱼）+ loading/error 态切换。win 在 ctx.mainWindow 设置后才有值，
// 故此处读 ctx.mainWindow（bootstrap 后非 null）。
const browserViewManager = new BrowserViewManager(windows, (sid, state) => {
  const win = ctx.mainWindow
  if (win && !win.isDestroyed()) {
    win.webContents.send(BROWSER_STATE, { sessionId: sid, ...state })
  }
})

// ── 远程互连 RuntimeLink（desktop-remote-connect M1，方案 B main 统一网关）────
// 组装：存档（safeStorage 加密 remote-hosts.json）+ 控制器（上游 WS + 本地代理 +
// 状态机）。local 未连远程时零持有物（无 socket/timer）、快照原样透传——现有
// supervisor 快照链路行为零变化；remote 活跃期快照装饰（port=代理端口等三字段）
// 经 snapshotDecorator 注入两路：get-runtime-target-snapshot 读口（gateway）与
// RUNTIME_PORT 推送（send 装饰器，下方 createWindowFn 建窗时安装）。
const remoteHostStore = new RemoteHostStore({ safeStorage })
const remoteLink = new RemoteLinkController({
  hosts: remoteHostStore,
  getLocalSnapshot: () => ctx.runtime.targetSnapshot,
  restartLocalRuntime: () => ctx.runtime.restartRuntime(),
  broadcast: (channel, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, payload)
      }
    }
  },
  // 目标迁移（local↔remote 代理端口切换）以重载承载：core 快照仲裁以 supervisor seq
  // 为幂等基准，同 seq 迁移广播会被跳过；重载后首拉快照天然拿到装饰后的目标端口。
  onTargetMigration: () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isLoading()) {
        win.webContents.reload()
      }
    }
  },
})

/** createWindow 适配器：把 ctx.windows.generateId 注入 window-factory */
const createWindowFn = (options?: { windowId?: string; sessionId?: string; isMainWindow?: boolean }) =>
  createWindow(options, { isDev, generateId: () => ctx.windows.generateId() })
    .then(({ win }) => {
      // RUNTIME_PORT 推送装饰挂点（每窗口一次；local 态装饰器为 null 直通，零行为差）
      attachRuntimePortSnapshotDecorator(win.webContents, () => remoteLink.snapshotDecorator())
      return win
    })

// ── 注册 IPC ─────────────────────────────────────────────────────
// Release 检测器（自动升级检测后端）：多源逐源检查（update-multi-source §4.2①-⑥）
// dev mock 注入（TAIJI_DEV_MOCK_UPDATE=1）：P2 半 E2E 验证用。
// 返回伪造 LatestReleaseInfo，让前端 UpdateButton 显示「可升级」态供 Playwright 截图。
// isDev && 双重保护：prod 构建即使环境变量被误设也永不实例化 mock（MockReleaseChecker 永不实例化）。
const releaseChecker = isDev && DEV_MOCK_UPDATE_ENABLED
  ? new MockReleaseChecker()
  : new ReleaseChecker({ resolveSourceOrder })
registerIpcHandlers({
  getMainWindow: () => ctx.mainWindow,
  runtime: ctx.runtime,
  isDev,
  createWindow: createWindowFn,
  windowManager: ctx.windows,
  browserViewManager,
  releaseChecker,
  updateOrchestrator,
  remoteLink,
  holder,
  getLaunchResult: async () => {
    const result = launchResultCache
    launchResultCache = null // consumed 一次性
    // 启动相位入队的升级错误（holder 版本门 / 渡口拒绝）在此补投：本拉取由 useAppUpdate
    // 控制器在 onUpdateError 订阅之后发起（Sidebar setup: useAppUpdate().initAutoCheck()），
    // renderer 此刻已在监听——补投与即时推送共用同一 payload 与 onUpdateError 通道。
    startupErrorQueue.drain()
    return result
  },
})

// ── App 生命周期编排 ─────────────────────────────────────────────

// D2d：主实例收到 second-instance（Windows/Linux 双击图标再次启动；macOS `open -n`）
// 时聚焦既有主窗口——用户意图是「把 app 带到前台」而非开新实例。
if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    const win = ctx.mainWindow
    if (win && !win.isDestroyed()) {
      // 最小化（Windows 常见）先还原再聚焦，Electron 官方 second-instance 模板语义
      if (win.isMinimized()) win.restore()
      win.focus()
      return
    }
    // macOS 窗口全关但 app 存活的边角（open -n 触发）：重建主窗口，对齐 activate 行为
    if (BrowserWindow.getAllWindows().length === 0) {
      void bootstrapMainWindow()
    }
  })
}

/**
 * 打包态首启的 pi 就绪等待（原因与放行规则见 createPiStartupGate）。dev 与 mock 模式的 pi
 * 不走 runtime-cache，直接放行。
 */
const settlePiBeforeRuntime = isDev || process.env.TAIJI_MOCK
  ? async (): Promise<void> => {}
  : createPiStartupGate({
    isReady: () => hasInstalledPi(getDataDir(), app.getVersion()),
    download: () => predownloadPi(getDataDir(), PI_VERSION, undefined, app.getVersion()),
  })

/**
 * 初始化主窗口 + 快捷键 + runtime（mock 模式跳过 runtime）。
 * whenReady 和 activate 共用此逻辑（消除重复）。
 */
async function bootstrapMainWindow(): Promise<void> {
  // bootstrap 也走 generateId() 并用返回值注册，避免与后续 renderer 调 create-window IPC
  // 时 generateId() 首返值 'win-1' 冲突导致 Map 覆盖、跟踪条目丢失。
  // isMainWindow: true（u-window-state §6.4）：仅 bootstrap 主窗口挂尺寸持久化 + 恢复。
  const windowId = ctx.windows.generateId()
  const win = await createWindowFn({ windowId, isMainWindow: true })
  win.on('closed', () => { ctx.mainWindow = null })
  ctx.mainWindow = win
  ctx.windows.register(windowId, win)

  // 注册全局快捷键
  shortcuts.registerGlobal(win)

  await settlePiBeforeRuntime()

  // 启动 runtime（mock 模式跳过）
  if (!isDev || holder.enabled) {
    // attach 链硬失败（socket 中途断连 / 身份门失败 / holder spawn 失败）不再让 bootstrap
    // 链 unhandled rejection 挂死：跳过 holder（显式删 env → runtime holderMode() 直连模式，
    // pi 由 runtime 持有），应用可用性优先，失败细节留 main 日志。env 是 runtime holder
    // 模式唯一判据（写一处〔attach 成功〕+ 删两处〔本块 attach 链硬失败 + 构造 holder 时
    // 的 onHolderLost holder 已死事件〕）：删是必须动作而非「不设」——bootstrap 可重入
    // （activate / second-instance），上一轮 attach 成功的残留 env 必须摘除。
    try {
      await holder.attachIfNeeded()
      // 存活事实守卫（P1，card-01/2「摘除后迟到写入」；P7 定向复审修正：attach 接管形态
      // child 恒 null，spawned 专属谓词 isSpawnedRunning 恒 false，守卫必须用跨形态存活谓词
      // isAlive）：attach 链内死亡事实已被处理（onHolderLost 摘 env / waitForHolderReady
      // reject 路径）时不得把 env 写回——env 终态构造性 = holder 活着才有 env。
      if (holder.isAlive) process.env[PI_HOLDER_SOCKET_ENV] = holder.socketPath
    } catch (error) {
      delete process.env[PI_HOLDER_SOCKET_ENV]
      console.error(`[main] holder attach failed, continuing without holder: ${errorText(error)}`)
    }
  }
  if (!process.env.TAIJI_MOCK) await ctx.runtime.startAndNotify(win)
}

/** 时间换算单位（按龄清理窗口用：命名常量避免魔法数字）。 */
const MS_PER_SECOND = 1_000
const SECONDS_PER_DAY = 86_400
const DAYS_PER_WEEK = 7

/**
 * 原子写孤儿 tmp 的保留龄（C2-F3：`dataDir` 根下 `<file>.<pid>-<seq>.tmp` 的按龄清理）。
 *
 * 7 天：覆盖跨时区与长假期的排查窗口（用户报告异常后回看现场时，残留 tmp 仍有诊断价值）；
 * 这只影响磁盘占用。按龄清理属 ADR-0190 白名单③的存量维护，**不参与任何判死/判活决策**，
 * 也只在启动时一次性扫描（禁定时器）。
 */
const ATOMIC_WRITE_TMP_MAX_AGE_MS = DAYS_PER_WEEK * SECONDS_PER_DAY * MS_PER_SECOND

app.whenReady().then(async () => {
  // D2d 第二实例退出路径：app.quit() 已在模块加载期触发，不再初始化任何子系统
  if (!gotSingleInstanceLock) return
  // dev 模式 Dock 图标：未打包的 Electron 运行时用内置默认图标（蓝色 Electron logo），
  // 不读 electron-builder 的 build/icon.*（那只在打包产物生效）。macOS dock 图标跟随
  // app bundle——dev 无 bundle，必须显式 setIcon 才有新 LOGO（双鱼太极）。
  // 打包版无需此调用：bundle 的 Info.plist + Contents/Resources/icon.icns 自动生效。
  //
  // 跳过条件：dev-electron.mjs 已用自制 Taiji.app bundle（改了 Info.plist 的
  // CFBundleIconFile）启动，dock 启动即显示太极图标，无需再 setIcon（且避免重设闪烁）。
  // 此时 main 进程会收到 TAIJI_DEV_BUNDLE_ICON=1 环境变量。fallback 到默认 electron 时
  // 无此变量，走 setIcon 兜底（会闪但至少有图标）。
  if (isDev && process.platform === 'darwin' && !process.env.TAIJI_DEV_BUNDLE_ICON) {
    const dockIcon = path.join(app.getAppPath(), 'build', 'icon-1024.png')
    if (existsSync(dockIcon)) {
      app.dock?.setIcon(dockIcon)
    }
  }
  // dev 实例 Dock 角标：与 prod 并存时一眼可辨（app.dock 非 mac 为 undefined）
  if (isDev) app.dock?.setBadge('dev')
  // [remote-host-parity E10/F11] html 预览 loopback 端点：127.0.0.1 临时端口 HTTP server，
  // 服务客户端 html-cache 缓存副本给 sandbox iframe（本地+远程统一到达路径）。端口与本地
  // 票据仅存 main 进程内存（应用生命周期，不落盘不进日志）；启动失败不阻断应用启动
  // （artifact:loopback-url handler 回 unavailable，容器显式失败态）。
  try {
    await startArtifactLoopbackServer()
  } catch (err) {
    mainLogger.warn(`[main] artifact loopback server start failed: ${errorText(err)}`)
  }
  // 注册 local-file:// 协议，用于渲染进程加载本地文件（图片 / TTS 音频等非 html 消费；
  // [remote-host-parity F14] html 预览链已退出本协议——改走 artifact loopback 端点）。
  //
  // 准入谓词复用 utils/local-file-prefixes 的 probeLocalFileUrlPathname（chat-html-support
  // §6.4 D4「同一谓词」）——边缘路径（.. 穿越 / // 冗余斜杠 / %2e2e / 含 % # 空格的文件名）
  // 上与 read IPC 平行实现必然分叉。白名单前缀构造单一来源 = gateway/local-file-handlers 的
  // getAllowedLocalFilePrefixes（D2a 打包态剔除 cwd 的检查在该处，单测
  // main/test/local-file-prefixes.test.ts 守护）。
  // 响应头（全部响应 no-store）见 gateway/local-file-response（html 预览链已退出本协议，
  // 内容级 CSP 装饰随 [.html] 分支退役——remote-host-parity F14/E22）。
  protocol.handle('local-file', async (request) => {
    const allowedPrefixes = getAllowedLocalFilePrefixes(isDev)
    // 渲染进程无法安全展开 ~，主进程统一处理（URL 可能含 ~/ + 百分号编码路径段）
    const probe = probeLocalFileUrlPathname(new URL(request.url).pathname, allowedPrefixes, {
      // 非 ENOENT 真异常（EACCES/EIO）就地映射仍是 not_found（三值 reason 枚举不扩），
      // 真因由 main 日志承载（§6.4 D4 子决策③「诊断细分由 main 日志承载」）
      onError: (err, filePath) =>
        mainLogger.warn(`[main] local-file stat failed (${filePath}): ${errorText(err)}`),
    }, getSessionTmpEncodeCwdDirs())
    if (!probe.servable) {
      // 可读错误文档（§11 检查点 3）：父页面 opaque origin 读不到状态码，错误文档是
      // 用户在 iframe 内唯一的可见信号；消息不回显路径（无反射注入风险）
      return buildLocalFileErrorResponse(probe.reason ?? 'not_found')
    }
    try {
      // pathToFileURL 而非裸拼：resolvedPath 是解码后的明文，含 `#`/`?`/`%` 时裸拼会被
      // URL 解析吞成 fragment/query 或错解码到另一路径（§6.4 D4 编码规格 / §11 检查点 4）
      const response = await net.fetch(buildLocalFileFetchUrl(probe.resolvedPath))
      return decorateLocalFileResponse(response)
    } catch (err) {
      // 预检后文件被删 / 读取失败的残余窗口：降级为可读 404 文档。错误文档本身不回显路径
      // （无反射注入风险），诊断细分（errno + 路径）由 main 日志承载（§6.4 D4 子决策③）
      mainLogger.warn(`[main] local-file fetch failed (${probe.resolvedPath}): ${errorText(err)}`)
      return buildLocalFileErrorResponse('not_found')
    }
  })

  // W3：启动自愈——检测上次中断的升级并回滚，必须在 bootstrapMainWindow 之前
  // （确保 .app bundle 已恢复到可用态再创建窗口，避免加载半截 app 崩溃）
  await maybeRollbackInterruptedUpdate()

  // 打包态首启：先消费安装包 payload（预下载形态的构建做包内原子水合）；安装包不带 pi 时
  // （用户裁决：pi 严格不进安装包）由 bootstrapMainWindow 在拉起 runtime 前下载，
  // 见 settlePiBeforeRuntime。dev 保持 resources/pi 查找链，不消费安装器 payload。
  if (!isDev) {
    hydratePiFromInstaller(getDataDir(), process.resourcesPath, app.getVersion())
    // 上个进程中断留下的下载 / 水合暂存目录：此刻没有进行中的安装
    removeStalePiStaging(getDataDir())
  }

  // 清理已完成/失败的升级产物（done/failed/rolled-back/no-op 终态）：删除残留的 170MB zip、
  // preloaded/pending 元信息、updater 脚本日志等，避免磁盘占用与下次启动误恢复「已下载」态。
  // 必须在 maybeRollbackInterruptedUpdate 之后（replacing 回滚完成转入终态后再清理）。
  // 返回值缓存供 renderer 启动时通过 update:getLaunchResult 一次性读取（D5 决策：
  // invoke 有构造性送达保证，consumed 标志由 main 单点保证去重）。
  launchResultCache = await cleanupCompletedUpdate()

  // C2-F3：原子写（atomicWriteJsonFile）中途被杀留下的孤儿 tmp（`<file>.<pid>-<seq>.tmp`）
  // 落在 dataDir 根（window-state.json / remote-access.json 等写方），不扫就只增不减。
  // 失败静默返回 0（目录不存 / 单个条目不可删不阻断启动）；返回值只用于归因，
  // 不参与任何启动流程判定。
  sweepStaleAtomicWriteTmp(getDataDir(), ATOMIC_WRITE_TMP_MAX_AGE_MS)

  await bootstrapMainWindow()
})

/**
 * 本实例是否已在 before-quit **之外**发起过 runtime 终止（非 darwin window-all-closed 路径）。
 *
 * 用途 = checkpoint 删除属主的「成功段」判据之一（D3 删除实现语义固定）：window-all-closed
 * 先调 stop() 使 child.killed 置位，随后 before-quit 的第二次 stop() 在 `child.killed`
 * 检查处**立即 resolve 而不等真退出**（killed 短路）——此时删 checkpoint 是在 runtime 可能
 * 仍在写盘的窗口里动手，必须跳过（残留交下次启动「clean exit 但残留」分支隔离兜底）。
 */
let runtimeStopInitiatedOutsideAppExit = false

app.on('window-all-closed', () => {
  // macOS 保留 runtime：activate 会复用它，避免不必要的重启
  if (process.platform !== 'darwin') {
    runtimeStopInitiatedOutsideAppExit = true
    void ctx.runtime.stop()
    shortcuts.unregisterAll()
    app.quit()
  }
})

// macOS: 点击 dock 图标时重建窗口
app.on('activate', async () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    await bootstrapMainWindow()
  }
})

let isQuitting = false
// 应用退出前清理：确保 runtime 子进程完全退出再 quit。
// async handler：Electron 支持 event.preventDefault() + 异步操作 + 延迟 app.quit()。
// flushStderrSink 现为 end+destroy 即返回（流关闭等待删除），不再等 'finish' 落盘。
app.on('before-quit', (event) => {
  if (isQuitting) return // 第二次进入（app.quit() 触发），放行
  isQuitting = true
  // 崩溃登记清单 before-quit 上下文（crash-forensics D1 shutdown 行）：app 级正常退出
  // 的 shutdown 行在此写，runtime 随后的 exit 落 supervisor stopping 早退分支零写入
  // （stopping 被 stop() 全部调用方置位，按 stopping 写行会把正常退出记假事件——
  // 判别式详见 classifyRuntimeExit）。markAppQuitting 无条件（退出上下文是事实）；
  // shutdown 行仅在 runtime 子进程在场时写——mock 模式 / 已崩溃 / 第二实例等形态
  // runtime 并未发生「关闭」，写行即假事件。
  runtime.markAppQuitting()
  if (runtime.isRunning) {
    crashLog.append({ layer: 'runtime', event: 'shutdown', reason: 'planned' })
  }
  // checkpoint 删除属主（D3 契约 1「删除属主双轨」的 main 侧）：**必须挂在本 handler 的
  // 专属 await 链成功段**，不得挂 stop() 内部——stop() 是共享清理入口（window-all-closed
  // / 配置变更重启都走它，那里删会把该保留的恢复依据删掉）。成功段判据 = 本 handler 是
  // runtime 终止的唯一发起者
  // （runtimeStopInitiatedOutsideAppExit 为假，排除 window-all-closed 的 killed 短路）
  // 且 child 在场（isRunning，mock 模式 / 已崩死 / 第二实例形态无「关闭」可确认）。
  const ownsRuntimeShutdown = runtime.isRunning && !runtimeStopInitiatedOutsideAppExit
  // D6：curl 子进程非 detached，退出前同步清杀防孤儿进程继续占用带宽
  // （无活跃下载时 no-op；半下载产物由 .downloading 后缀 + sha256 校验兜底）
  killActiveCurlDownloads()
  event.preventDefault()
  // 远程互连清场（desktop-remote-connect M1）：断上游 + 停本地代理 + 清退避/心跳定时器。
  // best-effort 不阻塞退出链（socket 随进程消亡；dispose 置 idle 不广播——退出上下文无消费方）
  void remoteLink.dispose()
  // W-Proc2 + W2：runtime stop 已 end() stderrSink；此处 flush 关闭残留写流（destroy
  // 即返回）。stop() 路径未触发（runtime 自然退出）时此 flush 是流关闭的唯一保障。
  void ctx.runtime.stop()
    .then(() => {
      // 成功段第一步：stop() resolve（runtime child 已确认退出）后删 checkpoint——app 级
      // 正常退出不留恢复依据（A3b：clean shutdown 冷启动零 eager spawn + checkpoint 不存在）。
      // stop() reject / killed 短路（ownsRuntimeShutdown 为假）→ 跳过，残留交下次启动
      // 「clean exit 但残留」分支隔离（不冒险在 runtime 可能仍写盘的窗口里删文件）。
      if (!ownsRuntimeShutdown) return
      removeRuntimeCheckpoint(runStatePaths)
    })
    .then(() => holder.ferry ? undefined : holder.close())
    .then(() => flushStderrSink())
    .then(() => closeMainLogger()) // flush main 日志写流（writer 缓冲尾部落盘后再 quit）
    .finally(() => {
      shortcuts.unregisterAll()
      app.quit()
    })
})

// marker 清除与 checkpoint 删除**解耦**（D3 / marker 生命周期契约）：marker 语义 = 「main
// 存活」，清除挂 will-quit 且与 stop() 成败无关——否则非 darwin 的 killed 短路会同时跳过
// marker 清除与 checkpoint 删除，下次启动「marker 残留」误判 unclean 走 eager 恢复
// （违反 A3b）。清除属主 = 获锁的主实例（第二实例不写不清，防抹掉主实例标记）。
app.on('will-quit', () => {
  if (gotSingleInstanceLock) clearRunningMarker(runStatePaths)
})

// ─────────────────────────────────────────────────────────────────────────────
// run 目录运行态设施：main 存活 marker + runtime checkpoint 属主（D1 marker 行 / D3）
// ─────────────────────────────────────────────────────────────────────────────
// 常量与状态在文件上半部（启动块求值前初始化——模块级 const/let 无提升）；
// 此处为类型与函数（函数声明有提升，位置无关）。

/** run 目录三个权威路径（注入 dataDir 供测试指定 tmp 目录）。 */
export interface RunStatePaths {
  runDir: string
  markerPath: string
  checkpointPath: string
}

/** 解析 run 目录路径组（缺省 getDataDir() 动态推导）。【oe-audit C8】委托 shared getRunStatePaths 单点。 */
export function resolveRunStatePaths(dataDir: string = getDataDir()): RunStatePaths {
  return getRunStatePaths(dataDir)
}

/**
 * 写本实例的「main 存活」marker（启动序列：单实例锁判定后、旧残留消费之后）。
 * 内容 = pid + 时刻（纯诊断辅助，判定只看存在性）。写失败 best-effort（marker 是旁路
 * 取证设施，磁盘满/权限不得阻断 app 启动）。
 */
export function writeRunningMarker(paths: RunStatePaths): void {
  try {
    mkdirSync(paths.runDir, { recursive: true })
    writeFileSync(paths.markerPath, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8')
  } catch (e: unknown) {
    mainLogger.warn(`[main] running marker write failed (${paths.markerPath}): ${errorText(e)}`)
  }
}

/** 清「main 存活」marker（will-quit 调用）。best-effort：残留由下次启动按 unclean 消费。 */
export function clearRunningMarker(paths: RunStatePaths): void {
  try {
    rmSync(paths.markerPath, { force: true })
  // eslint-disable-next-line taste/no-silent-catch -- ENOENT（force 已覆盖）之外的删除失败不阻断退出链；残留由下次启动消费
  } catch {
    // no-op
  }
}

/**
 * 一次性消费上次运行的 marker 残留（启动序列最早处调用，写本实例 marker 之前）。
 *
 * 残留 ⟺ 上次 main 未走完退出链（will-quit 未执行）：kill -9 / 崩溃 / 断电。命中即补记
 * `layer=main, event=crash, reason=unclean-exit`（unclean-exit 是 reason 值不是 event 值，
 * D1 v8 枚举裁决）并清除残留。
 *
 * 顺序 = 先记后删：记完崩掉最多产生重复 crash 行（可数偏多，可人工归因），删完崩掉则
 * 该次崩溃永久无登记清单（归因不可恢复）——宁可多记不可丢失（D1「不知道 ≠ 没打点」同向）。
 *
 * @returns true = 上次 unclean（checkpoint 因此可信，D3 冷启动判定输入）
 */
export function consumeResidualRunMarker(paths: RunStatePaths, crashLog: CrashLogWriter): boolean {
  if (!existsSync(paths.markerPath)) return false
  crashLog.append({ layer: 'main', event: 'crash', reason: 'unclean-exit' })
  clearRunningMarker(paths)
  return true
}

/** 冷启动可信度（D3 真值表；消费方 = 本文件启动块的 stale-residual 分支）。 */
export type ColdStartTrust =
  /** 无 checkpoint 残留：无需判定（clean exit 已删 / 首次启动）。 */
  | 'no-checkpoint'
  /** marker 残留（上次 unclean）→ checkpoint 可信，留给新 runtime 的 reattach 编排消费。 */
  | 'trusted-unclean'
  /** clean exit 但 checkpoint 残留 → 忽略 + 隔离 + 记 reattach-skipped（冷启动维持 lazy）。 */
  | 'stale-residual'

/**
 * checkpoint 冷启动可信度纯函数（D3）：**只有 unclean 才可信**——clean exit 之后仍有
 * checkpoint 残留说明删除被短路跳过或失败，其清单可能与用户已删除的 session 误配对，
 * 必须忽略并隔离（文件存在就可能被后续真 unclean 误配对复活旧 session，D3 隔离裁决）。
 */
export function resolveColdStartTrust(input: { unclean: boolean; checkpointExists: boolean }): ColdStartTrust {
  if (!input.checkpointExists) return 'no-checkpoint'
  return input.unclean ? 'trusted-unclean' : 'stale-residual'
}

/** 残留隔离结果（与 runtime 侧同名语义：ENOENT = 已隔离；EACCES 等 = 原地残留静默）。 */
export type CheckpointIsolationOutcome = 'isolated' | 'already-absent' | 'residual'

/**
 * 隔离陈旧 checkpoint（D3 clean-exit 残留分支）：重命名进失败现场家族（保留最近 N 份）
 * + 记一条 `reattach-skipped`（语义 = 「本次冷启动忽略了这份残留、不恢复」——与 rename
 * 成败无关：rename 失败原地残留同样不恢复、同样要留痕）。
 *
 * rename 幂等（同域失败声明）：ENOENT = 并发删除路径已处理（视为已隔离，仍补记事件
 * 除非本进程已记过）；EACCES 等 = rename 与 unlink 同域失败，接受**原地残留**，静默
 * 不重试不升级——收敛双通道 = 下次启动重试隔离 + 后续真 unclean 崩溃的覆写接管。
 */
export function isolateStaleCheckpoint(
  paths: RunStatePaths,
  crashLog: CrashLogWriter,
  now: number = Date.now(),
): CheckpointIsolationOutcome {
  const target = path.join(paths.runDir, `${RUN_CHECKPOINT_FAILED_PREFIX}${formatRunTimestamp(now)}.json`)
  let outcome: CheckpointIsolationOutcome
  try {
    renameSync(paths.checkpointPath, target)
    outcome = 'isolated'
  } catch (e: unknown) {
    outcome = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'already-absent' : 'residual'
  }
  if (outcome === 'isolated') pruneFailedCheckpoints(paths.runDir)
  if (!staleCheckpointReported) {
    staleCheckpointReported = true
    crashLog.append({
      layer: 'main',
      event: 'reattach-skipped',
      reason: 'stale-checkpoint-after-clean-exit',
      detailDigest: `previous run exited cleanly but left a checkpoint; ignored (isolation=${outcome})`,
      detailPath: paths.checkpointPath,
    })
  }
  return outcome
}

/**
 * 删除 checkpoint 主文件（D3 契约 1 的 main 侧属主入口）。
 *
 * **只在 before-quit 专属 await 链成功段调用**（stop() resolve 且 runtime child 已确认退出）。
 * runtime 自身任何退出路径都不删（SIGINT/SIGTERM/uncaughtException 三源共用 shutdown 序、
 * app 级退出与配置变更重启共用 supervisor 同一停止链 → 「app 级识别信号」不存在）。
 *
 * @returns true = 确实删除；false = 文件不存在或删除失败（残留交下次启动隔离兜底）
 */
export function removeRuntimeCheckpoint(paths: RunStatePaths): boolean {
  try {
    unlinkSync(paths.checkpointPath)
    return true
  } catch {
    return false
  }
}

/** 失败现场裁剪：保留最近 N 份（文件名 ts 定宽 ISO，字典序 = 时间序，从头删多余份数）。 */
function pruneFailedCheckpoints(runDir: string): void {
  let names: string[]
  try {
    names = readdirSync(runDir).filter((n) => n.startsWith(RUN_CHECKPOINT_FAILED_PREFIX))
  } catch {
    return // 目录不可读（权限）→ 不裁剪（隔离自身已 best-effort）
  }
  names.sort()
  for (let i = 0; i < names.length - RUN_CHECKPOINT_FAILED_RETENTION; i++) {
    try {
      rmSync(path.join(runDir, names[i]!), { force: true })
    // eslint-disable-next-line taste/no-silent-catch -- 裁剪是卫生动作，单份删除失败不改变隔离主结果
    } catch {
      // no-op
    }
  }
}

/** 文件名安全的时间戳（固定宽度 ISO，跨平台无 `:`/`.`；与 runtime 侧 formatTimestamp 同形）。 */
function formatRunTimestamp(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/[:.]/g, '-')
}

/** 错误文本归一（日志用；非 Error 抛出物不吞）。 */
function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
