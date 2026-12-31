/**
 * 自动升级 IPC handler。
 *
 * 对应 slice auto-update-and-install：注册两类 channel：
 *   - 'update:perform'：已删除（批次 3 m17：UI 走两阶段 download/install，一键路径连同
 *     renderer 暴露点一并移除；未来静默升级入口按「只传版本号」新契约另建）
 *   - 'update:install'：拆分后的安装阶段（从 preloaded 读取 release + filePath，委托 installUpdate；
 *     响应含实装 version 字段，D2 交错缓解：renderer 进入 restarting 态前对齐实装版本）
 *   - 'update:getPreloaded'：读取预下载产物（readPreloadedUpdateRaw，供前端判断是否已下载完成；
 *     miss 后尝试认领 manual/ 产物，D1 启动恢复链——app 启动即显示「已下载可安装」态）
 *   - 'update:testProxy'：代理探测（upgradeFetch 双引擎：undici 失败自动换 curl，
 *     单引擎被兜住即成功；D5 探针不参与 enginePreference 置位）
 *   - 'update:openManualDir'：打开手动产物目录（D9 设置页手动通道「打开目录」：
 *     首次点击先幂等建目录再 shell.openPath，用户不必手动建目录）
 *
 * [HISTORICAL] 不变量：
 * - 单 payload 对象规则：invoke payload 恒为单对象，禁止多 arg
 * - install/download 内 onProgress 转发为 'update:progress' 事件（win.isDestroyed 检查）
 * - 错误转发为 'update:error' 事件（区分 UpdateError.stage / UpdateUnsupportedError.errorCode）
 * - orchestrator 是纯逻辑（不调 app.quit）；quit 由本 handler 在 triggerRestart=true 后调
 * - quit 用 setImmediate（ADR-0122：不猜「响应送达」时间窗——原 500ms 延迟已删；
 *   setImmediate 只保证 handler return 落定后退出，renderer 可能来不及显示「重启中」
 *   态，属可接受的显示损失，升级安装流程不受影响）
 *
 * 依赖方向：update-handlers → electron(app/ipcMain) + interfaces + update/types + update/proxy-config
 *   + update/manual-claim + update/upgrade-fetch
 */
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { app, ipcMain, shell } from 'electron'
import type { LatestReleaseInfo, CompatibleRestartCapability, IProxyConfig, UpdateSettings, UpdateCheckResult, ProxyTestResult, UpdateInstallResult, UpdateStage } from '@taiji/shared'
import {
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_PROXY_HINT_TYPE,
  B1_UPDATE_RESULT_TYPE,
  UPDATE_CHECK,
  UPDATE_DOWNLOAD,
  UPDATE_INSTALL,
  UPDATE_GET_PRELOADED,
  UPDATE_GET_PROXY_CONFIG,
  UPDATE_SET_PROXY_CONFIG,
  UPDATE_TEST_PROXY,
  UPDATE_GET_PENDING,
  UPDATE_GET_SETTINGS,
  UPDATE_GET_COMPATIBLE_RESTART_CAPABILITY,
  UPDATE_GET_LAUNCH_RESULT,
  UPDATE_SET_SETTINGS,
  UPDATE_OPEN_MANUAL_DIR,
  UPDATE_PROGRESS,
  UPDATE_ERROR,
  PI_GET_GUIDANCE,
  PI_RETRY_SETUP,
  PI_GUIDANCE_CHANGED,
  PI_VERSION,
  releaseChangesPi,
  isB1UpdateInstallRequest,
  isB1UpdateProgressFrame,
  isB1UpdateResultFrame,
} from '@taiji/shared'
import type { B1UpdateResultFrame } from '@taiji/shared'
import type { IpcHandlerDeps } from '../interfaces.js'
import { UpdateError } from '../update/types.js'
import type { UpdateErrorInfo } from '../update/types.js'
import { readProxyConfig, writeProxyConfig, resolveProxyUrl, stripCredential } from '../update/proxy-config.js'
import { validateRelease } from '../update/validate-release.js'
import { readPendingUpdate } from '../update/pending-update.js'
import { getDataDir } from '@taiji/shared/paths'
import { getUpdateSettings, setUpdateSettings, normalizeUpdateSourcePref } from '../update/update-settings.js'
import type { UpdateProgressCallback } from '../update/orchestrator.js'
import { readPreloadedUpdateRaw, clearPreloadedUpdate } from '../update/preloaded-update.js'
import { getManualAssetDir, tryClaimManualAsset } from '../update/manual-claim.js'
import { upgradeFetch, CurlFetchError, isCurlHttpStatusError } from '../update/upgrade-fetch.js'
import { classifyNetError } from '../update/net-errors.js'
import { appendUpdateError } from '../update/error-log.js'
import { getUpdateResultFile } from '../update/constants.js'
import { toErrorMessage } from '../utils/error-message'
import { onPiGuidance, readPiGuidance, predownloadPi } from '../update/pi-guidance.js'
import { hasInstalledPi, resolveInstalledPiVersion } from '../update/pi-runtime-cache.js'
import { PiPrefetchError, ensurePiVersion, ensureReleasePi, isReportedUpdateFailure, reportPiFailure, reportPiPercent, restartRuntimeOntoCachedPi } from '../update/pi-prefetch.js'
import { executePiUpgradeDisposition, PiRestartError } from '../update/pi-upgrade-disposition.js'
import {
  DEFAULT_COMPATIBLE_RESTART_HANDLER,
  executeCompatRestartDisposition,
  getCompatibleRestartCapability,
  type CompatibleRestartHandler,
} from '../update/compat-restart.js'
import { sendB1FrameToRuntime, onB1Frame, onB1ChannelCleared, onB1RuntimeReady } from '../update/b1-ipc.js'

/**
 * 测试代理连接。
 *
 * [C2] 必须真正走代理（proxyUrl 传给 upgradeFetch，undici 引擎经 ProxyAgent dispatcher /
 * curl 引擎经 -x，均强制走代理），否则即便代理不可用也会因直连成功而误报——给用户虚假
 * 的成功反馈。返回类型 = shared ProxyTestResult SSOT（update-handlers 内 errorPayload
 * 同型手写处的形状权威，防漂移）。
 *
 * [D8] 双引擎准绳：单引擎失败被另一引擎兜住 → success:true（用户测代理的目的是
 * 「升级能不能走」，curl 能走 = 能升级）；双引擎均失败才报错，且分类取 undici 侧
 * （CurlFetchError.undiciError 携带 errno 语境，curl exit 7 无 errno 级区分）。
 * 「任何 HTTP 响应算代理可用」准绳在两引擎下等价：undici 引擎任何 resolve（含
 * ok:false）即成功；curl 引擎 -f 把 HTTP ≥400 以携带 httpStatusCode 的
 * CurlFetchError 上抛——该形态同样视为「代理可达、服务器返回了 HTTP 状态」→
 * success:true（不落盘、不报错）。
 * [D5] 试错探针不参与 enginePreference 读写：设置页一次失败不该永久改变进程引擎选择。
 */
async function testProxyConnection(config: IProxyConfig): Promise<ProxyTestResult> {
  if (config.mode === 'disabled') {
    return { success: false, message: 'Proxy disabled, skipping test' }
  }

  // manual 模式：先校验代理 URL 格式（避免构造 ProxyAgent 时抛不友好错误）
  if (config.mode === 'manual') {
    const proxyUrl = config.httpsProxy ?? config.httpProxy
    if (!proxyUrl) {
      return { success: false, message: 'No proxy URL configured' }
    }
    try {
      new URL(proxyUrl)
    } catch {
      return { success: false, message: 'Invalid proxy URL format' }
    }
  }

  const proxyUrl = resolveProxyUrl(config)
  if (!proxyUrl) {
    return { success: false, message: 'No proxy resolved (check configuration or env vars)' }
  }

  try {
    // 与旧实现语义对齐：任何完成的 HTTP 响应（无论状态码）都证明代理链路可用，
    // 故只关心是否 resolve，不检查 result.ok（HTTP 状态是 GitHub 侧的事，不是代理的）。
    // 10000ms = 10s 代理探测超时（代理探测应快速失败，避免 UI 长时间等待）
    await upgradeFetch('https://github.com', {
      method: 'HEAD',
      proxyUrl,
      timeoutMs: 10000,
      disableFlagPersistence: true,
    })
    return { success: true }
  } catch (err) {
    // D8 curl 引擎 HTTP 状态交互规则：-f 使 HTTP ≥400 以携带 httpStatusCode 的
    // CurlFetchError 上抛——服务器已返回 HTTP 状态本身就证明代理链路可达（与 undici
    // 引擎「任何完成的 HTTP 响应算成功」准绳两引擎等价），不落盘、不报错
    if (isCurlHttpStatusError(err)) {
      return { success: true }
    }
    // D8: 双引擎均失败，报 undici 错误的分类（curl 降级时 CurlFetchError 携带触发降级的
    // undiciError；未降级（不可降级类）则原样上抛的即 undici 错误）。使用分类函数统一
    // 提取 cause + 判定错误码。
    const undiciErr = err instanceof CurlFetchError && err.undiciError !== undefined ? err.undiciError : err
    const classified = classifyNetError(undiciErr, 'downloading', proxyUrl)
    // timeout 成因分流（F1）：testProxy 探测超时（'timeout (aborted)' 泛化形态）给中性
    // 超时话术——无下载语境，下载文案的「断点续传」指引在本场景是误导
    let info = resolveTimeoutUserCopy(classified.toUserFriendly(), classified.message)
    // D2（v3 修订）testProxy 统一准绳：公网 EHOSTUNREACH 也给代理语境话术。
    // 用户此刻在测代理，通用网络失败话术（非代理语境）会误导排查方向；
    // 不加映射表变体是因为该话术仅 testProxy 场景有意义，入枚举会污染
    // download/install 共用的错误码空间，handler 内覆写侵入最小。
    // suggestion 不提本地网络权限（A4 反向验证）；落盘 code 维持原分类，
    // 保证 D7 日志归因与下载路径一致。
    if (info.code === 'UPDATE_NETWORK_FAILED' && classified.message.includes('EHOSTUNREACH')) {
      info = {
        ...info,
        message: '无法连接代理 (EHOSTUNREACH)',
        suggestion: '请检查代理地址与端口是否正确、代理服务是否正在运行，以及当前网络能否连通代理',
      }
    }
    // D7: 落盘。engine 从错误形态推导（D8 诊断字段）：CurlFetchError = curl 侧失败
    // 形态（undici 已降级、curl 亦失败）；原样上抛的非降级类错误 = 仅 undici 失败
    appendUpdateError({
      at: new Date().toISOString(),
      source: 'test-proxy',
      stage: info.stage,
      errorCode: info.code,
      rawCause: classified.rawCause,
      proxyUrl: stripProxyUrlForLog(proxyUrl),
      engine: err instanceof CurlFetchError ? 'curl' : 'undici',
    })
    return { success: false, code: info.code, message: info.message, suggestion: info.suggestion }
  }
}

/**
 * UPDATE_NETWORK_TIMEOUT 的用户可见文案按成因分流（design-code-sync F1）：该码有
 * 多个真实来源，下载场景文案若覆盖 connect 成因会把用户引向「查传输/续传」而真实
 * 问题是网络/代理不可达。判别依据 = 诊断 message（英文串是落盘诊断通道的原始记录，
 * 见 net-errors NOTE）：
 * - connect 形态（mapCurlExitToError connect 档 'curl connection timeout (...)'，
 *   curl --connect-timeout 10s 连接未建立）→ 连接超时话术
 * - stalled 诊断形态（'... stalled ...'，curl --speed-time 传输停滞档）→ 映射表
 *   下载超时 + 断点续传文案（不覆写）
 * - 泛化形态（'timeout (aborted)'，testProxy 探测超时等；无下载语境，「断点续传」
 *   指引不适用）→ 中性超时话术
 * 对齐本文件 testProxy 的 EHOSTUNREACH handler 内覆写先例（场景特化话术不入共享映射表，
 * 避免 download/install 共用的错误码空间被单场景污染）。
 */
function resolveTimeoutUserCopy(info: UpdateErrorInfo, diagnosticMessage: string): UpdateErrorInfo {
  if (info.code !== 'UPDATE_NETWORK_TIMEOUT') return info
  if (/connection timeout/i.test(diagnosticMessage)) {
    return {
      ...info,
      message: '连接超时（10 秒未建立连接）',
      suggestion: '请检查网络连接或代理设置后重试',
    }
  }
  if (/stalled/i.test(diagnosticMessage)) return info
  return {
    ...info,
    message: '连接或响应超时',
    suggestion: '请检查网络连接是否稳定，或尝试配置代理服务器',
  }
}

/** update:progress 事件推送（win.isDestroyed 检查）：下载与安装阶段的进度回调共用。 */
function pushProgress(deps: IpcHandlerDeps, stage: UpdateStage, percent: number): void {
  const win = deps.getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send(UPDATE_PROGRESS, { stage, percent })
  }
}

/**
 * 尝试认领 manual/ 手动产物，异常不阻断升级主链。
 *
 * 认领短路（D1）是优化路径：tryClaimManualAsset 的契约 miss 返回 null，但并发窗口下的
 * fs 竞态（如候选文件在校验中途被移走）会抛错——此时继续走原链（网络下载仍可能成功），
 * 不能让逃生通道的意外故障反过来杀死正常升级路径。
 */
async function tryClaimManualAssetSafe(release: LatestReleaseInfo): Promise<string | null> {
  try {
    return await tryClaimManualAsset(release)
  } catch (err) {
    console.warn('[update] manual asset claim failed, falling back to normal flow:', err)
    return null
  }
}

function pushUpdateErrorEvent(deps: IpcHandlerDeps, payload: { stage: UpdateStage; message: string; errorCode?: string; suggestion?: string }): void {
  const win = deps.getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send(UPDATE_ERROR, payload)
  }
}

function logDelegateError(source: 'download' | 'install' | 'check', stage: UpdateStage, err: unknown): void {
  appendUpdateError({
    at: new Date().toISOString(),
    source,
    stage,
    rawCause: toErrorMessage(err),
    proxyUrl: stripProxyUrlForLog(resolveProxyUrl(readProxyConfig())),
  })
}

/**
 * update:download 失败收尾：构造 errorPayload（UpdateError 用户友好形态 / 通用形态）、
 * D7 落盘、推 update:error 事件后 throw 可序列化对象（与 install catch 一致）。
 * 恒 throw。
 */
function reportUpdateDownloadError(deps: IpcHandlerDeps, err: unknown): never {
  const info = (typeof err === 'object' && err !== null && typeof (err as { message?: unknown }).message === 'string')
    ? err as { message: string; errorCode?: unknown; suggestion?: unknown }
    : null
  const errorPayload = {
    stage: 'downloading' as const,
    message: info ? info.message : toErrorMessage(err),
    errorCode: info && typeof info.errorCode === 'string' ? info.errorCode : undefined,
    suggestion: info && typeof info.suggestion === 'string' ? info.suggestion : '请重试或联系技术支持',
  }
  logDelegateError('download', 'downloading', errorPayload.message)
  pushUpdateErrorEvent(deps, errorPayload)
  throw { message: errorPayload.message, stage: errorPayload.stage, errorCode: errorPayload.errorCode, suggestion: errorPayload.suggestion }
}

function delegateProxyUrl(): string | undefined {
  return resolveProxyUrl(readProxyConfig())
}

function stripProxyUrlForLog(proxyUrl: string | undefined): string | undefined {
  return proxyUrl === undefined ? undefined : stripCredential(proxyUrl).safeUrl
}

interface PendingCheckResolver {
  resolve: (result: UpdateCheckResult) => void
  reject: (err: unknown) => void
}

interface PendingDownloadSettler {
  resolve: (result: { downloaded: boolean }) => void
  reject: (err: unknown) => void
}

const pendingCheckResolvers = new Map<string, PendingCheckResolver>()
const pendingDownloadSettlers = new Map<string, PendingDownloadSettler>()

function rejectAllPending(reason: string): void {
  for (const entry of pendingCheckResolvers.values()) entry.reject(new Error(reason))
  pendingCheckResolvers.clear()
  for (const entry of pendingDownloadSettlers.values()) entry.reject(new Error(reason))
  pendingDownloadSettlers.clear()
}

function sendProxyHintToRuntime(): void {
  const proxyUrl = delegateProxyUrl()
  sendB1FrameToRuntime({
    type: B1_UPDATE_PROXY_HINT_TYPE,
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
  })
}

function delegateUpdateCheck(force?: boolean): Promise<UpdateCheckResult> {
  const proxyUrl = delegateProxyUrl()
  return new Promise<UpdateCheckResult>((resolve, reject) => {
    const requestId = randomUUID()
    const entry: PendingCheckResolver = { resolve, reject }
    pendingCheckResolvers.set(requestId, entry)
    const sent = sendB1FrameToRuntime({
      type: B1_UPDATE_CHECK_REQUEST_TYPE,
      requestId,
      ...(force !== undefined ? { force } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    })
    if (!sent) {
      pendingCheckResolvers.delete(requestId)
      reject(new Error('runtime B1 channel unavailable'))
    }
  })
}

function delegateUpdateDownload(version: string): Promise<{ downloaded: boolean }> {
  const proxyUrl = delegateProxyUrl()
  return new Promise<{ downloaded: boolean }>((resolve, reject) => {
    const requestId = randomUUID()
    const entry: PendingDownloadSettler = { resolve, reject }
    pendingDownloadSettlers.set(requestId, entry)
    const sent = sendB1FrameToRuntime({
      type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
      version,
      requestId,
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    })
    if (!sent) {
      pendingDownloadSettlers.delete(requestId)
      reject(new Error('runtime B1 channel unavailable'))
    }
  })
}

interface InstallCoreOutcome {
  response: UpdateInstallResult
  filePath: string
  releaseVersion: string
}

async function executeInstallCore(deps: IpcHandlerDeps, compatibleRestartHandler: CompatibleRestartHandler): Promise<InstallCoreOutcome> {
  if (!deps.updateOrchestrator) {
    throw new Error('updateOrchestrator not configured')
  }
  try {
    const preloaded = await readPreloadedUpdateRaw(app.getVersion())
    if (!preloaded) {
      throw new Error('No preloaded update available')
    }
    const { release, filePath } = preloaded

    // [SECURITY · m11] 防御纵深：install 权威源虽是 preloaded（不信任前端传入），
    // 但 preloaded 文件本身是磁盘写入侧，可能被篡改——污染的 version 会拼进下载
    // 路径与 bash 脚本单引号上下文，未校验可触发任意代码执行。与 download 路径
    // 同源白名单校验，堵「绕过 download 直改 preloaded 文件」的旁路。
    validateRelease(release)
    const currentVersion = app.getVersion()
    const onProgress: UpdateProgressCallback = (stage, percent) => pushProgress(deps, stage, percent)

    // 应用版本有变化：替换应用前把目标 pi 备齐，新版首次启动即可在 runtime-cache 找到
    // 它锚定的 pi。pi 下载失败就中止安装——没有对应 pi 的新版不可用，留在旧版仍可用。
    // 这里可能真的下载（后台预下载时应用包成功、pi 失败），照常推进度，否则安装态会
    // 无反馈地停满一次 pi 包下载的时长。
    if (release.version !== currentVersion) await ensureReleasePi(release, reportPiPercent((percent) => onProgress('downloading', percent)))

    // pi 独立升级支（B-PD9 / P17）：只在应用版本不变的 release 上触发；目标 manifest 的
    // piVersion 与本地已装不同且契约判定 compatible → 只换 pi，taiji 本体不动。判定用与
    // 渡口同一份 compat 结构（缺条目 / 损坏 → 不进本支），不在这里二次推断兼容性。
    // 分流基准 = runtime-cache 本地实装版本（P17），不是编译期 PI_VERSION 常量：
    // 目标版本已装进 runtime-cache 后常量仍判「未装」，会让同一 release 重复点击重杀全部 pi。
    const disposition = await executePiUpgradeDisposition({
      manifest: release.compat,
      currentAppVersion: currentVersion,
      releaseVersion: release.version,
      installedPiVersion: resolveInstalledPiVersion(getDataDir(), release.compat?.piVersion),
      downloadPi: async (version) => { await ensurePiVersion(version, undefined, release.version) },
      restartPi: async () => { await restartRuntimeOntoCachedPi(deps) },
      // app 升级支的退出调度由下方 install 流程统一编排；此处不重复调用。
      restartApp: async () => {},
    })
    if (disposition === 'pi-only') {
      return { response: { triggerRestart: false, version: release.version, piOnly: true }, filePath, releaseVersion: release.version }
    }

    // 安装阶段 onProgress → update:progress 事件（stage='replacing'）
    const result = await deps.updateOrchestrator.installUpdate(release, filePath, onProgress)
    // [D2 交错缓解] 响应携带实装版本：手动认领与后台预下载存在 preloaded 覆写窗口，
    // 实装版本可能与 UI 确认版本不一致——renderer 进入 restarting 态前以本字段对齐
    // state.latestRelease，UI 与实装归一（类型 SSOT = shared UpdateInstallResult）。
    const response: UpdateInstallResult = { ...result, version: release.version }
    if (response.triggerRestart) {
      await executeCompatRestartDisposition({
        compat: release.compat,
        currentVersion: currentVersion,
        toVersion: release.version,
        handler: compatibleRestartHandler,
        // 渡口以新旧 pi 二进制相同为前提；本次升级换了 pi 就直接全量重启。前提的机器态
        // 半边由缓存在位把守：运行中 pi 只有来自 runtime-cache（find-packaged 链首选）
        // 才与渡口身份锚（currentPiBinarySha256，keyed 编译期 PI_VERSION 缓存目录）字节
        // 一致；PATH 回落机器（首启下载失败被 gate 放行）上 expected sha 是空串哨兵，
        // attach 恒 sha-mismatch——与其进注定失败的渡口再回落，不如直接全量重启并留痕，
        // 与能力查询（keepsPiAlive 同口径降级）一致，UI 不许下做不到的保活承诺。
        ferryBlockedReason: releaseChangesPi(release.compat)
          ? 'pi-version-changes'
          : (hasInstalledPi(getDataDir(), app.getVersion()) ? undefined : 'pi-binary-not-cached'),
        scheduleQuit: () => setImmediate(() => app.quit()),
      })
    }
    return { response, filePath, releaseVersion: release.version }
  } catch (err) {
    // No preloaded update available，且 pi-only 支因「目标已装」不再触发，同版本应用被迫
    // 全量重下；保留 preloaded 后重试走应用支从本地产物完成恢复（零下载）。
    if (err instanceof PiPrefetchError) {
      reportPiFailure(deps, 'install', 'UPDATE_PI_DOWNLOAD_FAILED', err)
      throw err
    }
    if (err instanceof PiRestartError) {
      reportPiFailure(deps, 'install', 'UPDATE_PI_RESTART_FAILED', err)
      throw err
    }
    // install 失败清 preloaded：避免重试反复命中同一产物（spawn 失败/权限错误等非完整性失败），
    // 下次重试强制走完整重下 + 重新校验，杜绝死循环。
    clearPreloadedUpdate()
    throw err
  }
}

function reportInstallError(deps: IpcHandlerDeps, err: unknown): { stage: UpdateStage; message: string; errorCode?: string; suggestion?: string } {
  if (isReportedUpdateFailure(err)) {
    return { stage: err.stage, message: err.message, errorCode: err.errorCode, suggestion: err.suggestion }
  }
  let errorPayload
  if (err instanceof UpdateError) {
    const f = err.toUserFriendly()
    errorPayload = { stage: f.stage, message: f.message, errorCode: f.code, suggestion: f.suggestion }
    appendUpdateError({
      at: new Date().toISOString(),
      source: 'install',
      stage: f.stage,
      errorCode: f.code,
      rawCause: err.rawCause,
      proxyUrl: stripProxyUrlForLog(resolveProxyUrl(readProxyConfig())),
    })
  } else {
    errorPayload = {
      stage: 'replacing' as const,
      message: toErrorMessage(err),
      errorCode: undefined,
      suggestion: '请重试或联系技术支持',
    }
    appendUpdateError({
      at: new Date().toISOString(),
      source: 'install',
      stage: 'replacing',
      rawCause: toErrorMessage(err),
      proxyUrl: stripProxyUrlForLog(resolveProxyUrl(readProxyConfig())),
    })
  }
  pushUpdateErrorEvent(deps, errorPayload)
  return errorPayload
}

async function runInstallForRuntime(deps: IpcHandlerDeps, compatibleRestartHandler: CompatibleRestartHandler): Promise<void> {
  try {
    const { response, filePath } = await executeInstallCore(deps, compatibleRestartHandler)
    const piOnly = response.piOnly === true
    sendB1FrameToRuntime({
      type: B1_UPDATE_INSTALL_ACCEPTED_TYPE,
      accepted: true as const,
      version: response.version,
      piOnly,
    })
    sendB1FrameToRuntime({
      type: B1_UPDATE_RESULT_TYPE,
      action: 'install' as const,
      outcome: 'success' as const,
      checkResult: null,
      resultRef: piOnly ? { kind: 'preloaded-json' as const, path: filePath } : { kind: 'update-result-json' as const, path: getUpdateResultFile() },
      error: null,
      piOnly,
    })
  } catch (err) {
    const payload = reportInstallError(deps, err)
    sendB1FrameToRuntime({
      type: B1_UPDATE_RESULT_TYPE,
      action: 'install' as const,
      outcome: 'failure' as const,
      checkResult: null,
      resultRef: null,
      error: {
        message: payload.message,
        ...(payload.errorCode !== undefined ? { errorCode: payload.errorCode } : {}),
        ...(payload.suggestion !== undefined ? { suggestion: payload.suggestion } : {}),
      },
    })
  }
}

let b1ListenerUnsubscribe: (() => void) | null = null
let channelClearedUnsubscribe: (() => void) | null = null
let runtimeReadyUnsubscribe: (() => void) | null = null

/** requestId 抽取（非 string → 空串 = 无效）。 */
function b1RequestIdOf(frame: { requestId?: unknown }): string {
  return typeof frame.requestId === 'string' ? frame.requestId : ''
}

/** check 结果帧收尾：无在途请求登记丢弃；success 回值 / failure 重建 errorCode/suggestion 后拒绝。 */
function settleCheckResult(frame: B1UpdateResultFrame & { action: 'check' }): void {
  const requestId = b1RequestIdOf(frame)
  const pending = requestId !== '' ? pendingCheckResolvers.get(requestId) : undefined
  if (!pending) {
    console.warn(`[update:check] result frame without matching pending request (requestId=${requestId || '-'}, outcome=${frame.outcome}) — dropped`)
    return
  }
  pendingCheckResolvers.delete(requestId)
  if (frame.outcome === 'success') {
    pending.resolve(frame.checkResult)
    return
  }
  const err = new Error(frame.error.message)
  if (frame.error.errorCode !== undefined) (err as Error & { errorCode?: string }).errorCode = frame.error.errorCode
  if (frame.error.suggestion !== undefined) (err as Error & { suggestion?: string }).suggestion = frame.error.suggestion
  pending.reject(err)
}

/** download 结果帧收尾：无在途请求登记丢弃；success 回 downloaded / failure 原样回传 error。 */
function settleDownloadResult(frame: B1UpdateResultFrame & { action: 'download' }): void {
  const requestId = b1RequestIdOf(frame)
  const pending = requestId !== '' ? pendingDownloadSettlers.get(requestId) : undefined
  if (!pending) {
    console.warn(`[update:download] result frame without matching pending request (requestId=${requestId || '-'}, outcome=${frame.outcome}) — dropped`)
    return
  }
  pendingDownloadSettlers.delete(requestId)
  if (frame.outcome === 'success') {
    pending.resolve({ downloaded: true })
    return
  }
  pending.reject(frame.error)
}

/** B1 update 帧分派（install / progress / check·download 结果帧；未知帧静默）。 */
function dispatchB1UpdateFrame(frame: unknown, deps: IpcHandlerDeps, compatibleRestartHandler: CompatibleRestartHandler): void {
  if (isB1UpdateInstallRequest(frame)) {
    void runInstallForRuntime(deps, compatibleRestartHandler)
    return
  }
  if (isB1UpdateProgressFrame(frame)) {
    pushProgress(deps, frame.phase, frame.progress.percent)
    return
  }
  if (isB1UpdateResultFrame(frame) && frame.action === 'check') return settleCheckResult(frame)
  if (isB1UpdateResultFrame(frame) && frame.action === 'download') return settleDownloadResult(frame)
}

function registerB1FrameListener(deps: IpcHandlerDeps, compatibleRestartHandler: CompatibleRestartHandler): void {
  b1ListenerUnsubscribe?.()
  b1ListenerUnsubscribe = onB1Frame((frame) => {
    dispatchB1UpdateFrame(frame, deps, compatibleRestartHandler)
  })
}

/**
 * 注册自动升级 IPC handler（update:check + update:download/install + getPending + getSettings/setSettings）。
 *
 * @param deps 注入依赖（releaseChecker / updateOrchestrator / getMainWindow）
 */
export function registerUpdateHandlers(deps: IpcHandlerDeps): void {
  pendingCheckResolvers.clear()
  pendingDownloadSettlers.clear()
  channelClearedUnsubscribe?.()
  runtimeReadyUnsubscribe?.()
  channelClearedUnsubscribe = onB1ChannelCleared(() => rejectAllPending('runtime update channel lost'))
  runtimeReadyUnsubscribe = onB1RuntimeReady(() => sendProxyHintToRuntime())
  const sendPiGuidance = (guidance: import('@taiji/shared').PiGuidance | null): void => {
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) win.webContents.send(PI_GUIDANCE_CHANGED, guidance)
  }
  onPiGuidance(sendPiGuidance)
  // readPiGuidance 的 null = pi 已装或无 marker（正常态），必须原样透传：
  // renderer 对 null 不渲染引导条；兜底成 pending 会把正常态误报成「pi 未安装」假失败。
  ipcMain.handle(PI_GET_GUIDANCE, async () => readPiGuidance(getDataDir(), app.getVersion()))
  ipcMain.handle(PI_RETRY_SETUP, async () => {
    const result = await predownloadPi(getDataDir(), PI_VERSION, undefined, app.getVersion())
    // 下载成功后让 runtime 接上新装的 pi。不接的话 runtime 要么停在启动失败、要么在用
    // PATH 上的 pi 并记住了路径，用户得重启整个应用才换得过来；点「重试」要的就是这一步。
    if (result.ready) {
      try {
        await restartRuntimeOntoCachedPi(deps)
      } catch (error) {
        // best-effort：pi 已装好，接不上只留痕；失败屏的重试会再次拉起 runtime。
        console.error(`[pi-install] runtime restart after pi install failed: ${toErrorMessage(error)}`)
      }
    }
    return readPiGuidance(getDataDir(), app.getVersion())
  })
  const compatibleRestartHandler: CompatibleRestartHandler = deps.compatibleRestartHandler ?? (deps.holder ? {
    onCompatibleRestart: async context => {
      const outcome = await deps.holder!.enterFerry({ toVersion: context.toVersion })
      // 渡口降级信号（attach 接管态 / stdin 不可命令 / 写失败，dmg-r2-3）不是执行层
      // 断裂：显式回落全量重启支，正常返回让 compat-restart 的 scheduleQuit 照常执行
      // —— throw 会跳过退出调度，升级安装被永久阻断（连续第二次升级必报错的根因）。
      // pi 不保活的实情经 warn 留痕；能力查询侧 keepsPiAlive 已按 holder 实时形态降级。
      if (!outcome.ok) console.warn(`[update] COMPAT_FERRY_UNAVAILABLE:${outcome.reason}; fallback=full-restart`)
    },
  } : DEFAULT_COMPATIBLE_RESTART_HANDLER)
  registerB1FrameListener(deps, compatibleRestartHandler)
  const compatibleRestartCapability: CompatibleRestartCapability = getCompatibleRestartCapability(
    compatibleRestartHandler,
    deps.compatibleRestartCapabilities,
  )
  // 能力按 holder 实时形态回报（dmg-r2-3）：绑定实现是 holder 时，渡口可行走以 stdin
  // 命令形态实时判定——attach 接管态（child 恒 null）不可渡，keepsPiAlive 如实降为
  // false。renderer 已按 capability 动态渲染，能力如实后 UI 自动跟随。
  // PATH 回落降级态（runtime-cache 无本版本 pi，运行中的是 PATH pi）同口径降级：渡口
  // 身份锚（currentPiBinarySha256，keyed 编译期 PI_VERSION 缓存目录）取到的是空串哨兵，
  // 升级必在 attach 身份门 sha-mismatch 回落全量重启——不承诺做不到的保活，renderer 的
  // 「升级不中断 pi」标签随本查询取值，承诺层失真在此一并消除。
  const holderBoundRestart = deps.compatibleRestartHandler === undefined && deps.holder !== undefined
  const liveCompatibleRestartCapability = (): CompatibleRestartCapability => {
    if (holderBoundRestart && compatibleRestartCapability.keepsPiAlive
      && (!deps.holder!.stdinCommandable || !hasInstalledPi(getDataDir(), app.getVersion()))) {
      return { keepsPiAlive: false }
    }
    return compatibleRestartCapability
  }

  // ── update:check（w2：检测最新版）──────────────────────────────
  // 返回 UpdateCheckResult（RM2.3 信号透传）：info=null 时经 rateLimited 区分
  // 「确认无新版」与「限额退避中」——renderer 据此显示非侵入提示而非假阴性。
  ipcMain.handle(UPDATE_CHECK, async (_event, payload?: { force?: boolean }): Promise<UpdateCheckResult> => {
    try {
      return await delegateUpdateCheck(typeof payload?.force === 'boolean' ? payload.force : undefined)
    } catch (err) {
      console.error('[update:check] delegate failed:', err)
      logDelegateError('check', 'downloading', err)
      throw err
    }
  })

  // ── update:download（拆分后的下载阶段）───────────────────────
  ipcMain.handle(UPDATE_DOWNLOAD, async (_event, payload: { version: string }) => {
    try {
      return await delegateUpdateDownload(payload.version)
    } catch (err) {
      reportUpdateDownloadError(deps, err)
    }
  })

  // ── update:install（拆分后的安装阶段）─────────────────────────
  ipcMain.handle(UPDATE_INSTALL, async (): Promise<UpdateInstallResult> => {
    try {
      const { response } = await executeInstallCore(deps, compatibleRestartHandler)
      return response
    } catch (err) {
      const payload = reportInstallError(deps, err)
      throw { message: payload.message, stage: payload.stage, errorCode: payload.errorCode, suggestion: payload.suggestion }
    }
  })

  // ── update:getPreloaded（读取预下载产物）──────────────────────
  // 供前端判断是否已下载完成（决定显示「下载中」还是「安装」按钮）。
  ipcMain.handle(UPDATE_GET_PRELOADED, async () => {
    const preloaded = await readPreloadedUpdateRaw(app.getVersion())
    if (preloaded) {
      return preloaded
    }
    // [D1 启动恢复链] miss 后尝试认领（全本地零网络；基准直接用 pending，无请求版本
    // 可比）——断网 + 用户已手动投放 zip 时，app 启动即显示「已下载可安装」态。
    // 认领 miss（常态：无手动产物）静默返回 null；认领异常同样不阻断（探针语义）。
    const pending = readPendingUpdate(app.getVersion())
    if (pending) {
      const claimedPath = await tryClaimManualAssetSafe(pending)
      if (claimedPath) {
        console.log(`[update:getPreloaded] claimed manual asset v${pending.version} at ${claimedPath}`)
        // 认领已写 preloaded 登记，重读返回标准 { release, filePath } 形状
        return readPreloadedUpdateRaw(app.getVersion())
      }
    }
    return null
  })

  // ── update:getProxyConfig（读取代理配置）──────────────────────
  ipcMain.handle(UPDATE_GET_PROXY_CONFIG, async () => {
    return readProxyConfig()
  })

  // ── update:setProxyConfig（保存代理配置）──────────────────────
  ipcMain.handle(UPDATE_SET_PROXY_CONFIG, async (_event, config: IProxyConfig) => {
    // 基本校验
    if (!['system', 'manual', 'disabled'].includes(config.mode)) {
      throw new Error('Invalid proxy mode')
    }
    if (config.mode === 'manual') {
      if (!config.httpProxy) {
        throw new Error('HTTP proxy is required in manual mode')
      }
      // 验证 URL 格式
      try {
        new URL(config.httpProxy)
        if (config.httpsProxy) new URL(config.httpsProxy)
      } catch {
        throw new Error('Invalid proxy URL format')
      }
    }
    writeProxyConfig(config)
    sendProxyHintToRuntime()
    return { success: true }
  })

  // ── update:testProxy（测试代理连接）────────────────────────────
  ipcMain.handle(UPDATE_TEST_PROXY, async (_event, config: IProxyConfig) => {
    return testProxyConnection(config)
  })

  // ── update:getPending（读取升级提醒持久化标志）──────────────────
  // 功能 1：启动时 renderer 调此 handler 恢复「可升级」提醒（离线也能常驻）。
  // readPendingUpdate 内部做版本比较：currentVersion >= pending.version → 清除 + 返回 null。
  ipcMain.handle(UPDATE_GET_PENDING, async () => {
    return readPendingUpdate(app.getVersion())
  })

  // ── update:getCompatibleRestartCapability（只读能力查询）──────────
  ipcMain.handle(UPDATE_GET_COMPATIBLE_RESTART_CAPABILITY, async (): Promise<CompatibleRestartCapability> => {
    return liveCompatibleRestartCapability()
  })

  // ── update:getSettings（读取升级设置）──────────────────────────
  ipcMain.handle(UPDATE_GET_SETTINGS, async () => {
    return getUpdateSettings()
  })

  // ── update:getLaunchResult（读取启动结果，consumed 一次性）──────
  // renderer 启动时调用一次，读取 cleanupCompletedUpdate 的返回值（done/failed/rolled-back），
  // 用于显示升级成功/失败/回滚 toast。main.ts 侧缓存 + consumed 标志保证一次性语义。
  ipcMain.handle(UPDATE_GET_LAUNCH_RESULT, async () => {
    return deps.getLaunchResult?.() ?? null
  })

  // ── update:setSettings（保存升级设置，局部更新：只传要修改的字段）──
  ipcMain.handle(UPDATE_SET_SETTINGS, async (_event, settings: Partial<UpdateSettings>) => {
    // 逐字段类型校验：传了的字段必须是 boolean（缺失 = 不更新该字段）
    if (settings.preDownload !== undefined && typeof settings.preDownload !== 'boolean') {
      throw new Error('Invalid settings: preDownload must be boolean')
    }
    if (settings.autoUpdate !== undefined && typeof settings.autoUpdate !== 'boolean') {
      throw new Error('Invalid settings: autoUpdate must be boolean')
    }
    // updateSource 归一 + 枚举校验（多源 D3）：传了（非 undefined）先归一——三值原样、
    // 旧落盘值经 normalizeUpdateSourcePref 映射新标识符（v0.10.0 旧落盘值兼容），非法值抛错
    // ——handler 边界 fail-fast（对齐上方 boolean 校验先例），存储读取侧另有
    // normalizeUpdateSourcePref 逐字段兜底（非法值回退默认 'auto'），两处共用同一检查
    if (settings.updateSource !== undefined) {
      const normalizedSource = normalizeUpdateSourcePref(settings.updateSource)
      if (normalizedSource === undefined) {
        throw new Error('Invalid settings: updateSource must be "auto", "github" or "gitcode"')
      }
      settings.updateSource = normalizedSource
    }
    setUpdateSettings(settings)
    return { success: true }
  })

  // ── update:openManualDir（D9 设置页手动通道「打开目录」）─────────
  // 首次点击先幂等建目录（recursive：已存在不报错），再 shell.openPath 在系统文件
  // 管理器打开——用户不必先手动建目录。openPath 失败时返回非空错误字符串（成功为 ''），
  // 抛 Error 携带该字符串对齐本文件既有 handler 错误风格（错误信息可操作）。
  ipcMain.handle(UPDATE_OPEN_MANUAL_DIR, async () => {
    mkdirSync(getManualAssetDir(), { recursive: true })
    const openError = await shell.openPath(getManualAssetDir())
    if (openError) {
      throw new Error(`Failed to open manual asset directory: ${openError}`)
    }
    return { success: true }
  })
}
