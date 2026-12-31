/**
 * 守望编排（G1/G2：命令与工具同一处理函数；CHILD_EXIT / STOP / RECONCILE 三事件全落
 * 本模块——对账边沿接线在 index.ts，决策表与 pid 身份判定单源 reconcile.ts）。
 *
 * 流程（api.md「挂点」表 registerCommand 行）：解析参数与守望对象 → 按注册表解析
 * fetcher id 与凭据 → 构造入参帧（fetcherId + dataDir，api.md 入参帧契约）→ detached
 * spawn（标准输入管道 + watch.log 落 stdout/stderr）→ 写 watch.json running → 回执。
 * 退出边沿：读 result.json → 驱动状态机 CHILD_EXIT → 投递 → 写终态。任何解析或启动
 * 失败都回执 error，零进程启动（G1）。
 *
 * ADR-0190 边界：本模块零定时器零轮询——等待全部在 CLI 子进程；扩展侧只挂事件边沿
 * （child exit）。子进程启动是扩展运行环境的已知例外（extension-conventions 运行环境
 * 节登记由 B-publish 收口）。
 */

import { accessSync, closeSync, constants as fsConstants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { AGGREGATION_PROVIDER_ID, type AggregationRoute } from '@zhushanwen/extension-protocol/aggregation'
import { getProcessStartTimeSec, isPidAlive } from '@zhushanwen/extension-protocol/background-task'
import { getProviderExtrasPath, getQuotaWatchDir, getQuotaWatchLogPath, getQuotaWatchStatePath, getRemoteConfigCachePath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-ext-kit/logger'
import { NODE_EXEC_ENV, hostKindOf, resolveEngineNodeLaunch } from '@zhushanwen/pi-ext-kit/node-executor'
import { toErrorMessage } from '@zhushanwen/pi-ext-kit/guards'
import { mapLegacyWorkspaceParams } from '@taiji/shared/quota-types'

import type { RouteQuotaSnapshot } from '../aggregation/router.ts'
import { quotaWatchCliEnvironmentForm, resolveQuotaWatchCliPath } from './cli-path.ts'
import { dedupeDisplayLabels, displayProviderId, redactSecrets, safeEcho, SAFE_ECHO_MAX_CHARS } from './display-text.ts'
import { resolveWatchCredential, type CredentialLookupDeps, type ResolvedWatchCredentialFailure } from './credential-chain.ts'
import { probeReadableFile } from './fs-read-guard.ts'
import { buildQuotaPresetView } from './fetcher-view.ts'
import { listWatchableProviderIds, modelsJsonPath, readProviderInfoTable, resolveWatchFetcherId } from './fetcher-resolve.ts'
import { readOverlaySectionWithFingerprint, type OverlayDegradeKind, type OverlayReadOutcome } from './watch-registry.ts'
import { buildQuotaFetcherRegistry } from '@taiji/quota-fetchers'
import { quotaConfigFileReadFaultText, readProviderQuotaConfig, readProviderQuotaTable, type ProviderQuotaConfig, type QuotaConfigFileReadFault } from './provider-quota-config.ts'
import { resolveRouteWatchEndpoint } from './route-target.ts'
import {
  QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES,
  QUOTA_WATCH_POLL_INTERVAL_MS,
  QUOTA_WATCH_REQUEST_TIMEOUT_MS,
  QUOTA_WATCH_RESET_BUFFER_MS,
} from './quota-watch-constants.ts'
import {
  CLI_EXIT_BAD_FRAME,
  FRAME_MAX_CONSECUTIVE_FAILURES_MAX,
  FRAME_POLL_INTERVAL_MAX_MS,
  FRAME_POLL_INTERVAL_MIN_MS,
  FRAME_REQUEST_TIMEOUT_MAX_MS,
  FRAME_RESET_BUFFER_MAX_MS,
  FRAME_VERSION,
  clampToRange,
  describeFsWriteFailure,
  firstRejectedFrameField,
  isWatchFrame,
  type FsWriteFailureDetail,
  type WatchAuthKind,
  type WatchFrame,
  type WatchResultFile,
  type WatchStateFile,
  type WatchStatus,
  type WatchTarget,
} from './protocol.ts'
import { QUOTA_WATCH_FINISHED_CUSTOM_TYPE, buildWatchDetails, buildWatchMessageContent, deliverWatchFinished, watchIdempotencyKey, type WatchMessageSource } from './deliver.ts'
import { classifyWatchPid, planReconcile, watchResultBelongsTo, type ReconcileMode } from './reconcile.ts'
import { quotaWatchMachine, EMPTY_WATCH_CTX } from './watch-machine.ts'
import {
  acquireArmSlot,
  clearWatchResult,
  probeArmSlotHold,
  openWatchLog,
  readWatchResult,
  readWatchState,
  readWatchStateDetailed,
  releaseArmSlot,
  RecoveryActionError,
  writeWatchState,
} from './watch-store.ts'

const logger = getLogger('provider-aggregation')

/** Writable 句柄的可 unref 能力判定（Socket 有 unref，Writable 声明面没有——能力探测守卫）。 */
function hasUnref(value: unknown): value is { unref: () => void } {
  return typeof (value as Record<string, unknown>)['unref'] === 'function'
}

/** 同一 arm 调用内的告警去重 sink（card-05-4）：同一故障只落一行。overlay 分因告警
 * 的读点已单读化（rr-5），去重面保留给 no-fetcher fallback 清单段与 providers.json
 * enabled 告警等仍可能同 arm 重复产出的通道。 */
function createWarnOnce(sink: (message: string) => void): (message: string) => void {
  const seen = new Set<string>()
  return (message) => {
    if (seen.has(message)) return
    seen.add(message)
    sink(message)
  }
}

/**
 * arm 启动链写面故障的分因组装（card-05-7 / rr-11）：errno 形态走 describeFsWriteFailure
 * 的 errno 表；非 errno 的显式抛错直接透传原话——自带恢复动作的（RecoveryActionError，
 * 如 openWatchLog 的 watch.log 不是常规文件、clearWatchResult 的路径被非常规文件占用）
 * 优先用错误自带的动作（与 arm.lock 占位那一例同句「移走该路径后重试」），其余用通用句。
 */
function describeArmLaunchFsFailure(err: unknown): FsWriteFailureDetail {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && code !== '') return describeFsWriteFailure(err)
  const reason = err instanceof Error ? err.message : String(err)
  const recovery = err instanceof RecoveryActionError
    ? err.recovery
    : '恢复动作：检查数据目录权限、磁盘空间与状态文件路径后重试'
  return { reason, recovery }
}

/** 数据目录不可用的统一回执文案（arm / buildWatchFrame 同一句，card-05-6 / card-08-4）。 */
const DATA_DIR_UNAVAILABLE_RECEIPT = '数据目录不可用：宿主未注入 TAIJI_AGENT_DATA_DIR 或 PI_CODING_AGENT_DIR。恢复动作：在 taiji 内重试；独立运行 pi 时先设置数据目录环境变量再启动'

/** watch.log 尾读字节窗（rr-4 成因标记检索窗：标记行是 CLI 收尾时写下的最后几行，
 * 覆盖任何合理收尾日志）。 */
const WATCH_LOG_TAIL_BYTES = 65536
/** CLI 退出码 2 成因标记行的解析式（rr-4；cause 词表 = cli-main exit2Marker 的实参集）。 */
const EXIT2_CAUSE_PATTERN = /\[quota-watch\] exit2 cause=([a-z-]+)(?: field=([^\s]+))?/g

/** CLI 退出码 2 成因标记（rr-4）：cause = cli-main 写下的机器可辨成因位；field =
 * frame-rejected 归因附带的首个未过字段名。 */
interface Exit2CauseMark { // oe-exempt:20261207:framework:跨进程标记解析面，单实现为设计终态
  cause: string
  field?: string
}

/**
 * 从 watch.log 尾部取退出码 2 的成因标记（rr-4）：CLI 的四种 exit 2 各写一行
 * `[quota-watch] exit2 cause=<cause>`，取尾窗内最后一枚。读前文件类型守卫（FIFO 不进
 * open，fs-read-guard 同助手）；打开/读取失败或无标记 = null——调用方按退出码 2 的
 * 历史语义归因，不发明原因。
 */
function readExit2CauseFromLog(dataDir: string, sessionId: string): Exit2CauseMark | null {
  const path = getQuotaWatchLogPath(dataDir, sessionId)
  const probe = probeReadableFile(path)
  if (probe.kind !== 'regular') return null
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - WATCH_LOG_TAIL_BYTES)
    const buf = Buffer.alloc(Math.min(size, WATCH_LOG_TAIL_BYTES))
    const read = readSync(fd, buf, 0, buf.length, start)
    const matches = [...buf.subarray(0, read).toString('utf8').matchAll(EXIT2_CAUSE_PATTERN)]
    const last = matches.at(-1)
    if (last === undefined) return null
    return { cause: last[1], ...(last[2] !== undefined ? { field: last[2] } : {}) }
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/**
 * taiji 数据根目录镜像推导（env 优先，PI_CODING_AGENT_DIR 剥一层；每调用点现读，
 * 不缓存）。两个 env 都缺、显式 env 是相对路径、或推导出相对目录（`dirname('')` = '.'）
 * 时返回 null：不再把状态树落到进程 CWD（card-05-6 / card-08-4——数据根必须由宿主
 * 注入，fail-closed 口径对显式分支与推导分支一体适用）。
 */
function resolveTaijiDataDir(): string | null {
  const explicit = process.env.TAIJI_AGENT_DATA_DIR?.trim()
  if (explicit !== undefined && explicit !== '') {
    // 显式值同样拒相对路径：相对目录会随进程 CWD 漂移，与「数据根由宿主注入」冲突
    if (!isAbsolute(explicit)) return null
    return explicit
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim()
  if (agentDir === undefined || agentDir === '') return null
  const root = dirname(agentDir)
  if (root === '.' || root === '' || root === '/') return null
  return root
}

/** 执行器可执行性预检（绝对/含分隔符路径才可静态判定；裸命令交给 spawn 的 PATH 解析）。 */
function assertLaunchCommandAvailable(command: string): void {
  if (!command.includes('/') && !command.includes('\\')) return
  accessSync(command, fsConstants.X_OK)
}

// ── 命令回执（api.md 回执表；rpc/tui 走 notify，json/print 抛错——出口归 command 层） ──

export interface QuotaWatchReceipt { // oe-exempt:20261207:framework:命令回执契约，单实现为设计终态
  level: 'info' | 'error'
  text: string
  /** 成功 / 已在运行时携带：守望对象 provider id（工具 details 用；命令出口忽略）。
   * null = 占位窗口（正在启动）暂不可知——工具 details 显式 null，不出 undefined（M3）。 */
  providerId?: string | null
  /** 成功 / 已在运行时携带：显式截止时刻，缺省截止为 null（同上）。 */
  untilMs?: number | null
  /** true = 回执是「守望已在运行」（工具 details.status 取 running 的依据）。 */
  alreadyRunning?: boolean
}

export function receipt(level: 'info' | 'error', text: string): QuotaWatchReceipt {
  return { level, text }
}

/** 本地时刻两位数字段宽（YYYY-MM-DD HH:mm 各字段补零宽度）。 */
const TIME_FIELD_WIDTH = 2

/** 本地时刻展示（回执「等到 <时刻>」；本地时区 YYYY-MM-DD HH:mm）。 */
function formatLocalTime(epochMs: number): string {
  const d = new Date(epochMs)
  const p = (n: number): string => String(n).padStart(TIME_FIELD_WIDTH, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 回执「等到 X」短语（显式截止 vs 缺省窗口翻新的两种文案）。 */
function untilPhrase(untilMs: number | null): string {
  return untilMs !== null ? `等到 ${formatLocalTime(untilMs)}` : '等到 5 小时窗口翻新'
}

/**
 * 启动成功回执（api.md 回执表：explicit/current-model 与路由两级三种文案）。
 * 缺省截止且额度缓存有新鲜快照时追加「预计 <时刻>，以首查为准」（card-07-2：
 * 快照重置时刻只是估计，首查结果才是权威）。
 */
export function buildArmSuccessReceipt(
  target: WatchTarget,
  providerId: string,
  untilMs: number | null,
  expectedResetAtMs: number | null = null,
): QuotaWatchReceipt {
  const until = untilPhrase(untilMs)
  const expected = untilMs === null && expectedResetAtMs !== null
    ? `，预计 ${formatLocalTime(expectedResetAtMs)}，以首查为准`
    : ''
  const providerLabel = redactSecrets(displayProviderId(providerId))
  if (target.kind === 'route-live' && target.routeId !== undefined) {
    return receipt('info', `守望已启动：路由 ${safeEcho(target.routeId)} 此刻在用的 ${providerLabel}，${until}${expected}`)
  }
  if (target.kind === 'route-primary' && target.routeId !== undefined) {
    return receipt('info', `守望已启动：路由 ${safeEcho(target.routeId)} 的首选端点 ${providerLabel}（该端点被额度挡下，等它恢复），${until}${expected}`)
  }
  return receipt('info', `守望已启动：${providerLabel}，${until}${expected}`)
}

/**
 * 损坏拒绝回执（arm / stop 共用；api.md「损坏时的行为」）。恢复动作按损坏类别分流
 * （M4）：quarantined（解析失败 / 标记在场）删标记与备份；非常规文件与不可读不留证，
 * 挡路的是 watch.json 本身——分别给移走文件与修权限，回执动作必须可执行。reason 词表
 * 单源 watch-store.ts（'not a regular file' / 'unreadable' 是不留证两类的全部取值）。
 */
export function buildCorruptStateReceipt(reason: string, quarantined: boolean, statePath: string, impact: string): QuotaWatchReceipt {
  let recovery: string
  if (quarantined) {
    recovery = '确认没有旧守望进程在运行后，删除状态目录下的 watch.json.corrupt-marker 与 .corrupt-* 备份再重试'
  } else if (reason === 'not a regular file') {
    recovery = '确认没有旧守望进程在运行后，移走或删除该文件再重试'
  } else {
    recovery = '确认没有旧守望进程在运行后，修正该文件与所在目录的读取权限再重试'
  }
  return receipt('error', `守望状态文件损坏（${reason}），${impact}。状态文件：${statePath}。恢复动作：${recovery}`)
}

// ── 守望对象解析（design.md「主候选的定义」全四步；B-route 落第 4 步路由两级解析） ──

export type TargetResolution =
  | { ok: true; providerId: string; target: WatchTarget }
  | { ok: false; receipt: QuotaWatchReceipt }

/** 当前模型的 provider/id 段形状（pi 命令上下文 model 字段的结构窄面；聚合路由 id = route.id）。 */
interface CurrentModelView { // oe-exempt:20261207:framework:pi 模型对象结构窄面，单实现为设计终态
  provider: string
  id?: string
  api?: string
}

/**
 * pi「未选模型」占位（isUnknownModel 同判：provider/id/api 三键同为 unknown——
 * ctx.model 可能为 undefined（pi 1.8.0 契约：dist/core/extensions/types.d.ts:252
 * `model: Model<any> | undefined`）或为该占位，resolveWatchTarget 两形态同判）。
 */
function isUnknownModelPlaceholder(current: CurrentModelView): boolean {
  return current.provider === 'unknown' && current.id === 'unknown' && current.api === 'unknown'
}

/** 路由可用性视图（index.ts 注册状态的结构投影；requireActiveRoute 同序判别：
 * 删除态优先、停用态次之、定义殿后）。 */
export type RouteView =
  | { status: 'active'; route: AggregationRoute }
  | { status: 'disabled' }
  | { status: 'deleted' }

/** 守望对象解析的注入面（路由视图 / 新鲜额度快照 / 模型目录解析——纯函数族输入）。 */
export interface WatchTargetDeps { // oe-exempt:20261207:framework:解析注入面契约，单实现为设计终态
  getRouteView(routeId: string): RouteView | undefined
  readFreshQuotaSnapshots(nowMs: number): ReadonlyMap<string, RouteQuotaSnapshot>
  resolveDirectoryModel(providerId: string, modelId: string): unknown
}

/**
 * 守望对象缺省解析（design.md「主候选的定义」）：
 * 1. 显式 provider 优先（fetcher 可用性在 arm 配置段判，缺配置时报错列可守望）；
 * 2. 无模型报错；
 * 3. 物理 provider 模型取该 provider（current-model）；
 * 4. 聚合路由：删除/停用报错；两级解析（route-target.ts）取 route-live / route-primary；
 *    两级都解析不出报错，零进程启动。
 */
export function resolveWatchTarget(explicitProviderId: string | null, model: unknown, deps: WatchTargetDeps, now: Date): TargetResolution {
  if (explicitProviderId !== null) {
    return { ok: true, providerId: explicitProviderId, target: { kind: 'explicit' } }
  }
  const current = (model ?? null) as CurrentModelView | null
  if (current === null || typeof current.provider !== 'string' || isUnknownModelPlaceholder(current)) {
    return { ok: false, receipt: receipt('error', '当前会话没有选模型。用法：/quota-wait <provider-id> [<截止时刻>]') }
  }
  if (current.provider !== AGGREGATION_PROVIDER_ID) {
    return { ok: true, providerId: current.provider, target: { kind: 'current-model' } }
  }
  const routeId = typeof current.id === 'string' && current.id !== '' ? current.id : ''
  if (routeId === '') {
    return { ok: false, receipt: receipt('error', '当前模型路由无法识别。用法：/quota-wait <provider-id> [<截止时刻>]') }
  }
  const view = deps.getRouteView(routeId)
  if (view === undefined || view.status !== 'active') {
    return { ok: false, receipt: receipt('error', `模型路由 ${safeEcho(routeId)} 已删除或已停用。用法：/quota-wait <provider-id> [<截止时刻>]`) }
  }
  const endpoint = resolveRouteWatchEndpoint(view.route, now, deps.readFreshQuotaSnapshots(now.getTime()), deps.resolveDirectoryModel)
  if (!endpoint.ok) {
    return { ok: false, receipt: receipt('error', `模型路由 ${safeEcho(routeId)} 没有可守望端点（全部在时间窗外或不在模型目录）。用法：/quota-wait <provider-id> [<截止时刻>]`) }
  }
  return {
    ok: true,
    providerId: endpoint.providerId,
    target: { kind: endpoint.tier, routeId, memberRef: endpoint.ref },
  }
}

// ── 入参帧装配（api.md 入参帧字段表） ─────────────────────────────────

export interface FrameBuildInput { // oe-exempt:20261207:framework:帧装配输入契约，单实现为设计终态
  sessionId: string
  providerId: string
  startedAtMs: number
  untilMs: number | null
  quota: ProviderQuotaConfig
  /** fetcher 在注册表里的 id（帧只带 id——「怎么查」由 CLI 按注册表解析，对比二选定）。 */
  fetcherId: string
  credential: string
  authKind: WatchAuthKind
  /** arm 时刻 overlay 内容指纹（恒为 16 位小写 hex：健康读 = 归一化数据段指纹，缺席/
   * 畸形/形状被拒 = 缺席哨兵值——rr2-3 帧恒带该字段，CLI 恒比对；card-01-2 / card-05-3 /
   * card-08-1）。 */
  overlayFingerprint: string
}

/**
 * 入参帧装配。dataDir 缺省按 env 现推导；不可用时抛错（fail-fast，不落 CWD——
 * card-05-6 / card-08-4）。arm 调用点传已解析的 dataDir，直跑探针覆盖 fail-fast 形态。
 * 四个数值运行参数经 clampToRange 钳进帧校验窗（rr-3）：env 注入通道值不经过帧 guard
 * 以外的守卫，装配侧钳制保证 arm 产出的帧恒过 guard（env 大值被收进上界，注入语义
 * 与 CLI 消费面地板钳制同口径）。
 * params 经 shared mapLegacyWorkspaceParams 单源映射：providers.json 只带旧版单
 * workspace 字段时折入 params.workspaceUrl（params 在场优先）——与 runtime fetch 侧
 * 同源同语义，同一 providers.json 两侧行为一致（legacy 兼容注释的兑现面）。
 */
export function buildWatchFrame(input: FrameBuildInput, dataDir: string | null = resolveTaijiDataDir()): WatchFrame {
  if (dataDir === null) throw new Error(DATA_DIR_UNAVAILABLE_RECEIPT)
  const stateDir = getQuotaWatchDir(dataDir, input.sessionId)
  return {
    version: FRAME_VERSION,
    sessionId: input.sessionId,
    providerId: input.providerId,
    fetcherId: input.fetcherId,
    dataDir,
    credential: input.credential,
    authKind: input.authKind,
    params: mapLegacyWorkspaceParams(input.quota),
    stateDir,
    startedAtMs: input.startedAtMs,
    ...(input.untilMs !== null ? { untilMs: input.untilMs } : {}),
    overlayFingerprint: input.overlayFingerprint,
    pollIntervalMs: Math.floor(clampToRange(QUOTA_WATCH_POLL_INTERVAL_MS, FRAME_POLL_INTERVAL_MIN_MS, FRAME_POLL_INTERVAL_MAX_MS)),
    resetBufferMs: clampToRange(QUOTA_WATCH_RESET_BUFFER_MS, 0, FRAME_RESET_BUFFER_MAX_MS),
    maxConsecutiveFailures: Math.floor(clampToRange(QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES, 1, FRAME_MAX_CONSECUTIVE_FAILURES_MAX)),
    requestTimeoutMs: clampToRange(QUOTA_WATCH_REQUEST_TIMEOUT_MS, 1, FRAME_REQUEST_TIMEOUT_MAX_MS),
  }
}

// ── 守望服务（每扩展工厂实例一份；闭包持有运行中子进程句柄） ─────────────

/** 运行中守望的进程内存档（stop 直杀句柄用；跨 session 替换由 factory 重跑复位）。 */
interface RunningWatch { // oe-exempt:20261207:framework:进程内存档契约，单实现为设计终态
  sessionId: string
  pid: number
  startedAtMs: number
  child: ReturnType<typeof spawn>
}

/** 守望服务装配面（index.ts 工厂注入：路由视图取注册状态、快照取 QuotaCacheReader）。 */
export interface QuotaWatchServiceDeps { // oe-exempt:20261207:framework:服务装配面契约，单实现为设计终态
  getRouteView(routeId: string): RouteView | undefined
  readFreshQuotaSnapshots(nowMs: number): ReadonlyMap<string, RouteQuotaSnapshot>
}

/** overlay 非缺席降级分因 → 诊断与恢复文案表（与 OverlayDegradeKind 静态穷尽对齐）。 */
const OVERLAY_FAULT_COPY: Record<Exclude<OverlayDegradeKind, 'absent'>, { cause: string; recovery: string }> = {
  irregular: { cause: '路径被非常规文件占用', recovery: '移走该路径后重试' },
  unreadable: { cause: '读取失败', recovery: '修正该文件的读取权限后重试' },
  'invalid-json': { cause: '不是合法 JSON', recovery: '等下一次运行时刷新重写该文件，或移走该文件后重试' },
  shape: { cause: '内容形状被域校验拒绝', recovery: '等下一次运行时刷新重写该文件，或移走该文件后重试' },
}

/** providers.json / models.json 读故障分因 → 恢复动作文案表。 */
const CONFIG_FILE_FAULT_RECOVERY: Record<QuotaConfigFileReadFault['kind'], string> = {
  irregular: '移走该路径后重试',
  unreadable: '修正该文件的读取权限后重试',
  'invalid-json': '修正该文件的 JSON 内容，或在 taiji 设置页为该 provider 重新配置额度查询后重试',
}

export class QuotaWatchService {
  private readonly pi: ExtensionAPI
  private readonly deps: QuotaWatchServiceDeps
  private readonly running = new Map<string, RunningWatch>()

  constructor(pi: ExtensionAPI, deps: QuotaWatchServiceDeps) {
    this.pi = pi
    this.deps = deps
  }

  /** providers.json / modelRegistry 的凭据查找装配（credential-chain 注入面）。 */
  private credentialDeps(ctx: ExtensionContext, dataDir: string): CredentialLookupDeps {
    return {
      getApiKeyForProvider: async (providerId) => {
        const key = await ctx.modelRegistry.getApiKeyForProvider(providerId)
        return typeof key === 'string' && key !== '' ? key : undefined
      },
      readSecretFile: (path) => {
        // 读前文件类型守卫（card-05-2，共享助手 fs-read-guard）：FIFO/socket/目录/设备
        // 不进 open——宿主事件循环不被同步读卡死；缺席放行（ENOENT 归链内缺失语义）。
        // 读盘异常上抛由链捕获分流 credential-unavailable（RT-7#7 同语义）
        const probe = probeReadableFile(path)
        if (probe.kind === 'failed') throw probe.error
        if (probe.kind === 'irregular') throw new Error(`credential file is not a regular file (${probe.description}): ${path}`)
        return readFileSync(path, 'utf8').trim()
      },
      dataDir,
    }
  }

  /**
   * 启动一次守望（命令与工具共用；api.md「起守望工具与命令的关系」）。返回回执，
   * 不抛（解析/启动失败都是 error 回执，零进程启动——json/print 出口的抛错归 command 层）。
   */
  async arm(input: {
    sessionId: string
    explicitProviderId: string | null
    untilMs: number | null
    ctx: ExtensionContext
  }): Promise<QuotaWatchReceipt> {
    const dataDir = resolveTaijiDataDir()
    if (dataDir === null) return receipt('error', DATA_DIR_UNAVAILABLE_RECEIPT)

    // 单名额原子占位（card-03-1 / card-08-2）：占位在任何 await 之前同步完成——
    // 凭据解析 / 执行器解析 / spawn 的整段都在名额内，第二个并发 arm 直接回「已在运行」。
    let acquired
    try {
      acquired = acquireArmSlot(dataDir, input.sessionId)
    } catch (err) {
      const detail = describeArmLaunchFsFailure(err)
      return receipt('error', `守望名额占位失败：${detail.reason}。${detail.recovery}`)
    }
    if (acquired.kind === 'blocked') {
      // card-05-7①：占位路径被 FIFO/目录占用时没有守望在跑，「正在启动」文案误导——
      // blocked 携带真实形态与路径，回执指向移走该路径。
      return receipt('error', `守望名额占位失败：${acquired.reason}。恢复动作：移走该路径后重试`)
    }
    if (acquired.kind === 'busy') {
      // 占位负载只有持有者 pid 与启动时刻（watch-store.acquireArmSlot）：holder 的
      // provider/until 在占位窗口内不可知，显式 null——工具出口的 summary/details
      // 不得出「for undefined」（M3）。
      return {
        ...receipt('info', '守望已在运行（正在启动）：稍后重试即可看到结果。/quota-wait stop 可取消'),
        providerId: null,
        untilMs: null,
        alreadyRunning: true,
      }
    }
    try {
      return await this.armWithSlot(dataDir, input)
    } finally {
      releaseArmSlot(acquired.slot)
    }
  }

  /** 已持有单名额占位的启动主体（所有异常路径都由调用方 finally 释放占位）。 */
  private async armWithSlot(
    dataDir: string,
    input: { sessionId: string; explicitProviderId: string | null; untilMs: number | null; ctx: ExtensionContext },
  ): Promise<QuotaWatchReceipt> {
    // 同一 arm 调用共用去重 sink（card-05-4）：overlay 告警已随唯一读点单行化（rr-5），
    // 去重面保留给 providers.json enabled 告警——目标解析点与 no-fetcher 清单点
    // （rr2-8）可能对同一畸形各产出一行，同文案去重后恰一行。
    const warnOnce = createWarnOnce((message) => logger.warn(message))
    const blocked = this.checkArmSlot(dataDir, input.sessionId)
    if (blocked !== null) return blocked
    const prepared = await this.prepareArmLaunch(dataDir, input, warnOnce)
    if (!prepared.ok) return prepared.receipt
    const spawned = await this.launchWatchProcess(dataDir, input.sessionId, prepared)
    if (!spawned.ok) return spawned.receipt
    return this.recordRunningWatch(dataDir, input, prepared, spawned)
  }

  /** 单名额判定（占位内的第一读）：损坏 = fail-closed（card-05-7），不得按「无守望」起第二个。 */
  private checkArmSlot(dataDir: string, sessionId: string): QuotaWatchReceipt | null {
    const current = readWatchStateDetailed(dataDir, sessionId)
    if (current.kind === 'corrupt') {
      return buildCorruptStateReceipt(current.reason, current.quarantined, getQuotaWatchStatePath(dataDir, sessionId), '无法判定单名额，已拒绝启动以免留下第二个守望')
    }
    if (current.kind === 'ok' && current.state.status === 'running' && this.isRunningWatch(current.state)) {
      return {
        ...receipt('info', `守望已在运行：${untilPhrase(current.state.untilMs)}。/quota-wait stop 可取消`),
        providerId: current.state.providerId,
        untilMs: current.state.untilMs,
        alreadyRunning: true,
      }
    }
    return null
  }

  /** arm 阶段产物（阶段失败 = 回执短路；成功携带下一阶段输入）。 */
  private async prepareArmLaunch(
    dataDir: string,
    input: { sessionId: string; explicitProviderId: string | null; untilMs: number | null; ctx: ExtensionContext },
    warn: (message: string) => void,
  ) {
    const { untilMs, ctx } = input

    // 守望对象解析（主候选全四步：显式 / 无模型 / 物理 provider / 路由两级；
    // 目录解析取本会话 modelRegistry，快照与路由视图由工厂注入）
    const target = resolveWatchTarget(input.explicitProviderId, ctx.model, {
      getRouteView: (routeId) => this.deps.getRouteView(routeId),
      readFreshQuotaSnapshots: (nowMs) => this.deps.readFreshQuotaSnapshots(nowMs),
      resolveDirectoryModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
    }, new Date())
    if (!target.ok) return target
    const providerId = target.providerId

    // provider quota 配置 + fetcher 解析（注册表 = 纯基线 ⊕ 手写 ⊕ overlay；fetcher
    // 未配置按 preset 自动匹配——QuotaService.getFetcherForProvider 同序；解析不出列
    // 可守望 provider。手写 fetcher（opendesign）经同一注册表可守望，G4）
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? ''
    // providers.json 读故障（非常规文件 / EACCES 等 / 坏 JSON）分因短路：配置文件在
    // 场但读不了时坏的是文件——分因回执指向文件与修复动作，不落「无额度查询配置」
    // 把用户引去设置页重配（比照 overlayFaultReceipt 的分因形态）。
    const quotaRead = readProviderQuotaConfig(agentDir, providerId)
    if (quotaRead.fault !== null) {
      return { ok: false as const, receipt: this.configFileFaultReceipt(providerId, getProviderExtrasPath(agentDir), quotaRead.fault) }
    }
    const quota = quotaRead.config
    // quota.enabled 畸形告警经同一去重入口（rr-9）：config 与 table 两个读点读同一
    // 文件，告警文案单源 provider-quota-config，arm 层 warnOnce 保证一次 arm 恰一行。
    if (quota?.enabledWarning !== undefined) warn(quota.enabledWarning)
    if (quota === null || quota.enabled === false) {
      return this.noFetcherStage(providerId, dataDir, agentDir, warn)
    }
    // overlay 单读点（rr-5）：注册表与 presets 视图都从这一次读的产物派生，不再各读
    // 一遍盘；读点带指纹（card-01-2 / card-05-3 / card-08-1）——arm 时刻数据段的
    // 归一化指纹写进入参帧，CLI 读后比对（不一致按帧不可执行退出，rr-2）。
    const overlay = readOverlaySectionWithFingerprint(dataDir, warn)
    const registry = buildQuotaFetcherRegistry(overlay.section)
    // models.json 读故障不在此处分流：手动 fetcher 在册的解析不依赖 providerInfo
    // （fail-safe 空表语义保留，可守望的 provider 不被挡）；自动匹配失败走到
    // noFetcherReceipt 时由该读点分因回执。
    const fetcher = resolveWatchFetcherId({
      quota,
      providerId,
      providerInfo: readProviderInfoTable(agentDir).table[providerId],
      fetcherIds: new Set(registry.ids()),
      presets: buildQuotaPresetView(overlay.section),
    })
    if (!fetcher.ok) {
      return this.noFetcherStage(providerId, dataDir, agentDir, warn, overlay)
    }
    const entry = registry.get(fetcher.fetcherId)
    if (entry === null) {
      // 防御分支：resolveWatchFetcherId 已保证 id 在注册表内，正常控制流不可达
      return this.noFetcherStage(providerId, dataDir, agentDir, warn)
    }

    // 凭据（对比三选定：扩展取凭据经管道下发，CLI 不碰凭据；auth 声明从注册表条目取
    // ——手写与声明式同一来源，帧不再携带配置对象）
    const credential = await resolveWatchCredential(providerId, entry.auth, quota, this.credentialDeps(input.ctx, dataDir))
    if (!credential.ok) {
      return { ok: false as const, receipt: this.credentialFailureReceipt(providerId, credential) }
    }

    // CLI 产物 + 执行器矩阵（B23：pi 宿主打包态走注入执行器，dev 走 PATH node）。
    // 执行器可用性先于 spawn 校验（card-07-5）：坏路径在这里回执 error，零进程启动。
    const cliPath = resolveQuotaWatchCliPath(import.meta.url)
    if (cliPath === null) {
      // 恢复指引按环境分流（npm 独立安装形态仓库根不存在，构建指引不可执行）：
      // repo 形态指构建动作；standalone 形态直陈特性宿主要求，不误导用户找不存在的仓库根。
      const standalone = quotaWatchCliEnvironmentForm(import.meta.url) === 'standalone'
      return {
        ok: false as const,
        receipt: receipt(
          'error',
          standalone
            ? '守望 CLI 未随本包分发：quota-watch 需 taiji 打包版 / 宿主内建环境，standalone npm 安装形态不提供该特性。'
            : '守望 CLI 未构建。恢复动作：在仓库根执行 node scripts/bundle-extensions.mjs 后重试',
        ),
      }
    }
    try {
      const launch = await resolveEngineNodeLaunch({ entryPath: cliPath, hostKind: hostKindOf('pi', process.env) })
      assertLaunchCommandAvailable(launch.command)
      return {
        ok: true as const,
        providerId,
        quota,
        fetcherId: fetcher.fetcherId,
        credential,
        launch,
        target: target.target,
        untilMs,
        // arm 时刻 overlay 指纹（card-01-2 / card-05-3 / card-08-1）：健康读 = 数据段
        // 归一化指纹，缺席/畸形/形状被拒 = 缺席哨兵值（rr2-3 帧恒带该字段，CLI 恒比对）
        overlayFingerprint: overlay.fingerprint,
      }
    } catch (err) {
      return { ok: false as const, receipt: receipt('error', `找不到可用的 node 执行器。恢复动作：宿主内确认 ${NODE_EXEC_ENV} 已注入，独立运行时确认 PATH 上有 node（${toErrorMessage(err)}）`) }
    }
  }

  /** 解析不出可守望 fetcher 的阶段短路（noFetcherReceipt 的阶段出口形态；已读的
   * overlay 单读产物透传，避免同一 arm 第二次读盘——rr-5 单读）。 */
  private noFetcherStage(
    providerId: string,
    dataDir: string,
    agentDir: string,
    warn: (message: string) => void,
    overlay?: OverlayReadOutcome,
  ): { ok: false; receipt: QuotaWatchReceipt } {
    return { ok: false, receipt: this.noFetcherReceipt(providerId, dataDir, agentDir, warn, overlay) }
  }

  /**
   * overlay 读点降级（非缺席形态）的 no-fetcher 回执（rr-5）：provider 配置完好而
   * overlay 文件在场读不了/不合法时，坏的是缓存文件——回执指向 overlay 文件本身，
   * 不再回「无额度查询配置」把用户引去重配 provider。
   */
  private overlayFaultReceipt(kind: Exclude<OverlayDegradeKind, 'absent'>, providerId: string, dataDir: string): QuotaWatchReceipt {
    const label = redactSecrets(displayProviderId(providerId))
    const overlayPath = getRemoteConfigCachePath(dataDir, 'quota-fetchers')
    const { cause, recovery } = OVERLAY_FAULT_COPY[kind]
    return receipt('error', `${label} 的远程额度配置文件无法使用（${cause}）：${overlayPath}。恢复动作：${recovery}`)
  }

  /**
   * providers.json / models.json 读故障分因回执（比照 overlayFaultReceipt 的分因
   * 形态）：配置文件在场但读不了/解析失败时，坏的是文件——回执指向文件本身（带
   * errno / 形态分因词，分因词表单源 provider-quota-config），不再回「无额度查询
   * 配置」把用户引去设置页重配。权限类失败给权限修复动作；坏 JSON 给内容修复动作
   * （重配会经 runtime 重写该文件，是内容损坏的实际恢复通道，与读失败分流转开）。
   */
  private configFileFaultReceipt(providerId: string, path: string, fault: QuotaConfigFileReadFault): QuotaWatchReceipt {
    const label = redactSecrets(displayProviderId(providerId))
    const recovery = CONFIG_FILE_FAULT_RECOVERY[fault.kind]
    return receipt('error', `${label} 的配置文件读取失败（${quotaConfigFileReadFaultText(fault)}）：${path}。恢复动作：${recovery}`)
  }

  /**
   * 凭据失败分笔回执（card-05-5）：读失败（凭据在但读不到）回「凭据读取失败」+ 日志
   * 一行含 errno（恢复动作指向权限/占位，不再与「没有凭据」混一句）；内容畸形回
   * 「凭据格式非法（<分因>）」——分因正文单源 credential-chain（空凭据 / 换行控制
   * 字符 / 请求头不可编码字符，rr2-5 两通道同判同文案），凭据不发请求不冒充网络
   * 失败；缺失保持「无凭据」原文案。detail 过 safeEcho（单行化 + 脱敏 + 截断）再进
   * 回执与日志。
   */
  private credentialFailureReceipt(providerId: string, failure: ResolvedWatchCredentialFailure): QuotaWatchReceipt {
    const label = redactSecrets(displayProviderId(providerId))
    if (failure.reason === 'credential-unavailable') {
      const detail = safeEcho(failure.detail, SAFE_ECHO_MAX_CHARS)
      logger.warn(`quota-watch credential read failed (${detail})`)
      return receipt('error', `${label} 凭据读取失败（${detail}）。恢复动作：修正数据目录 secrets 下该 provider 凭据文件的读取权限或移走占位文件后重试`)
    }
    if (failure.reason === 'credential-invalid-format') {
      const detail = safeEcho(failure.detail, SAFE_ECHO_MAX_CHARS)
      return receipt('error', `${label} 凭据格式非法（${detail}）。恢复动作：在 taiji 设置页为该 provider 重新粘贴额度查询凭据`)
    }
    return receipt('error', `${label} 无额度查询配置或无可用凭据。恢复动作：在 taiji 设置页为该 provider 配置额度查询后重试`)
  }

  /** 进程发射段：入参帧装配与自检（零写盘）→ 旧结果清理 → 日志句柄 → detached spawn
   * → stdin 下发帧。自检先于一切写盘（rr2-5 附带）：帧校验失败只回执，不再先删掉上
   * 一次守望的 result.json、留 0 字节 watch.log。 */
  private async launchWatchProcess(
    dataDir: string,
    sessionId: string,
    prepared: Extract<Awaited<ReturnType<QuotaWatchService['prepareArmLaunch']>>, { ok: true }>,
  ) {
    const startedAtMs = Date.now()
    let frame: WatchFrame
    try {
      frame = buildWatchFrame({
        sessionId,
        providerId: prepared.providerId,
        startedAtMs,
        untilMs: prepared.untilMs,
        quota: prepared.quota,
        fetcherId: prepared.fetcherId,
        credential: prepared.credential.credential,
        authKind: prepared.credential.authKind,
        overlayFingerprint: prepared.overlayFingerprint,
      }, dataDir)
    } catch (err) {
      return { ok: false as const, receipt: receipt('error', toErrorMessage(err)) }
    }
    // arm 自检（rr-4）：spawn 之前用与 CLI 同一帧 guard 验帧——不过 = 直接错误回执
    // （带首个未过字段名）、零进程启动零写盘，不再「回守望已启动、CLI 随后死于 exit 2、
    // 会话误收配置漂移消息」。帧字段越界不是 fetcher 配置问题也不是网络问题。
    if (!isWatchFrame(frame)) {
      const field = firstRejectedFrameField(frame) ?? 'unknown'
      return { ok: false as const, receipt: receipt('error', `守望入参帧校验失败（字段 ${field}）。恢复动作：检查该 provider 的额度查询配置与守望运行参数后重试`) }
    }

    // 旧结果清理（card-03-3 / 08-5 的第二道防线）：新守望不得读到上一次的 result.json
    try {
      clearWatchResult(dataDir, sessionId)
    } catch (err) {
      const detail = describeArmLaunchFsFailure(err)
      return { ok: false as const, receipt: receipt('error', `旧守望结果文件清理失败：${detail.reason}。${detail.recovery}`) }
    }

    let logFd: number
    try {
      logFd = openWatchLog(dataDir, sessionId)
    } catch (err) {
      // card-05-7②：openWatchLog 的显式抛错（「watch.log 不是常规文件：<路径>」）透传
      // 原话——不再被 errno 表丢成「磁盘写入失败」。
      const detail = describeArmLaunchFsFailure(err)
      return { ok: false as const, receipt: receipt('error', `守望日志打开失败：${detail.reason}。${detail.recovery}`) }
    }

    let child: ChildProcess
    try {
      child = spawn(prepared.launch.command, prepared.launch.args, {
        detached: true,
        // 标准输入管道 = 宿主死亡判据（对比四选定）；stdout/stderr 追加 watch.log
        stdio: ['pipe', logFd, logFd],
        env: {
          ...process.env,
          // 传递守望归属（CLI 按帧 stateDir 落文件；env 契约保持宿主同值——I10 风险面）
          TAIJI_AGENT_DATA_DIR: dataDir,
          ...(prepared.launch.electronRunAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        },
      })
    } catch (err) {
      closeSync(logFd)
      return { ok: false as const, receipt: receipt('error', `守望子进程启动失败：${toErrorMessage(err)}。恢复动作：确认执行器可执行后重试`) }
    }

    let spawned: { ok: true } | { ok: false; error: unknown }
    try {
      spawned = await this.awaitSpawn(child)
    } finally {
      closeSync(logFd)
    }
    if (!spawned.ok) {
      return { ok: false as const, receipt: receipt('error', `守望子进程启动失败：${toErrorMessage(spawned.error)}。恢复动作：确认执行器可执行后重试`) }
    }

    // 标准输入写完入参帧后保持管道打开（card-08-1）：宿主存活时 CLI 不得收到 EOF；
    // 宿主退出时内核关闭管道，CLI 才转入无宿主收尾。句柄 unref 让宿主进程可正常退出。
    // 「写完帧是否 end」保留命名决定点：后续改动不得顺手把管道关掉。
    const keepWatchStdinOpen = true
    const stdin = child.stdin
    if (stdin !== null) {
      stdin.on('error', () => {})
      stdin.write(`${JSON.stringify(frame)}\n`)
      if (hasUnref(stdin)) stdin.unref()
      if (!keepWatchStdinOpen) stdin.end()
    }
    child.on('error', () => {})
    child.unref()

    const pid = child.pid
    if (pid === undefined) {
      this.killSpawnedChild(child)
      return { ok: false as const, receipt: receipt('error', '守望子进程启动失败：未取得进程号。恢复动作：确认执行器可执行后重试') }
    }
    return { ok: true as const, child, frame, startedAtMs }
  }

  /** 运行态落盘 + 退出边沿挂接 + 成功回执（spawn 成功后的收尾段）。 */
  private recordRunningWatch(
    dataDir: string,
    input: { sessionId: string; untilMs: number | null },
    prepared: Extract<Awaited<ReturnType<QuotaWatchService['prepareArmLaunch']>>, { ok: true }>,
    spawned: Extract<Awaited<ReturnType<QuotaWatchService['launchWatchProcess']>>, { ok: true }>,
  ): QuotaWatchReceipt {
    const { sessionId, untilMs } = input
    const { child, startedAtMs } = spawned
    const providerId = prepared.providerId
    const pid = child.pid as number

    const pidStartTime = getProcessStartTimeSec(pid)
    const state: WatchStateFile = {
      version: 1,
      sessionId,
      status: 'running',
      providerId,
      target: prepared.target,
      pid,
      ...(pidStartTime !== undefined ? { pidStartTimeSec: pidStartTime } : {}),
      startedAtMs,
      untilMs,
      delivered: false,
      updatedAtMs: Date.now(),
    }
    try {
      writeWatchState(dataDir, sessionId, state)
    } catch (err) {
      // spawn 之后写状态失败：杀子进程 + 释放占位（占位由 arm finally 释放），
      // 不留下「有进程无状态」的孤儿守望（card-07-4）。
      this.killSpawnedChild(child)
      const detail = describeFsWriteFailure(err)
      return receipt('error', `守望状态写入失败：${detail.reason}。${detail.recovery}`)
    }

    // 退出边沿（G4：子进程退出 → 状态机 CHILD_EXIT → 投递唤醒）。catch 兜住链内
    // 异常（投递/写盘/契约断言）：exit 回调 void 化后异常没有接收面，fail-open 成
    // unhandled rejection；记 warn 后状态留 running，交给后续对账收口。
    // 跨 session 存活异步回调登记（C-pi-17）：detached 子进程运行时长小时级，session 替换/关闭后退出边沿仍会开跑；链上投递唯一出口 port.deliver，stale 静默 = retain 留 outbox + session_start/agent_settled/input 三边沿对账补送（幂等键 quota-watch:<sessionId>:<startedAtMs> 判重，无消息丢失）——普查判定与静默语义判例登记 extensions/shared/ext-kit/src/guards/docs/stale-ctx-audit.md §3/§4 provider-aggregation 行
    const onExit = (code: number | null): void => {
      this.running.delete(sessionId)
      this.handleChildExit(sessionId, pid, startedAtMs, code).catch((err) => {
        logger.warn(`quota-watch CHILD_EXIT handling failed: ${toErrorMessage(err)}`)
      })
    }
    this.running.set(sessionId, { sessionId, pid, startedAtMs, child })
    child.on('exit', (code) => onExit(typeof code === 'number' ? code : null))
    // 边沿竞态兜底：子进程可能在写 watch.json 期间已经退出（exit 事件在监听注册前
    // 已发出）——此时 exitCode/signalCode 已落定，补一次收尾（收尾幂等）。
    if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode)

    const expectedResetAtMs = untilMs === null
      ? this.deps.readFreshQuotaSnapshots(Date.now()).get(providerId)?.resetAtMs ?? null
      : null
    return { ...buildArmSuccessReceipt(prepared.target, providerId, untilMs, expectedResetAtMs), providerId, untilMs, alreadyRunning: false }
  }

  /** 等 spawn 结果（'spawn' / 'error' 二选一；事件驱动，无定时器）。 */
  private awaitSpawn(child: ChildProcess): Promise<{ ok: true } | { ok: false; error: unknown }> {
    return new Promise((resolve) => {
      const onSpawn = (): void => {
        cleanup()
        resolve({ ok: true })
      }
      const onError = (err: Error): void => {
        cleanup()
        resolve({ ok: false, error: err })
      }
      const cleanup = (): void => {
        child.off('spawn', onSpawn)
        child.off('error', onError)
      }
      child.once('spawn', onSpawn)
      child.once('error', onError)
    })
  }

  /** 启动失败 / 写状态失败时的子进程收口（detached 子进程按进程组杀，零遗留）。 */
  private killSpawnedChild(child: ChildProcess): void {
    const pid = child.pid
    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch (err) {
          // 进程组杀失败 = 子进程可能已退出：单进程兜底杀再失败只落 debug（收口 best-effort）
          logger.debug(`quota-watch child kill skipped: ${toErrorMessage(err)}`)
        }
      }
    } else {
      try {
        child.kill('SIGKILL')
      } catch (err) {
        // 未成功 spawn 的句柄无进程可杀：落 debug 留痕，不改变启动失败回执
        logger.debug(`quota-watch child kill skipped (not spawned): ${toErrorMessage(err)}`)
      }
    }
    try {
      child.stdin?.destroy()
    } catch (err) {
      // 管道已随进程退出关闭：销毁失败落 debug，不掩盖收口主流程
      logger.debug(`quota-watch stdin destroy skipped: ${toErrorMessage(err)}`)
    }
  }

  /**
   * 「无额度查询配置」回执（api.md 回执表 provider 行 + design.md「主候选的定义」
   * 第 1 步「列出可守望的 provider」）：列出 providers.json 里 quota 配置可解析到
   * 在册 fetcher 的 provider（键序）；列表为空时省略该句。清单显示位防碰撞
   * （card-04-5：折叠/打码撞形的显示值追加 #序号——不同 id 显示可区分，带 # 的
   * 值明确不可直抄）。warn 注入去重 sink（card-05-4）。
   */
  private noFetcherReceipt(
    providerId: string,
    dataDir: string,
    agentDir: string,
    warn: (message: string) => void,
    overlay?: OverlayReadOutcome,
  ): QuotaWatchReceipt {
    // quota 配置在场的失败路径透传单读产物（rr-5 单读）；quota 缺席路径在此首次读
    // （同一 arm 仍只读一次盘）。overlay 在场但读不了/不合法（非缺席形态）时按缓存
    // 文件故障分流回执（rr-5），不再伪装成「provider 无配置」。
    if (overlay !== undefined && overlay.degrade !== null && overlay.degrade !== 'absent') {
      return this.overlayFaultReceipt(overlay.degrade, providerId, dataDir)
    }
    const read = overlay ?? readOverlaySectionWithFingerprint(dataDir, warn)
    // 清单段读故障分因短路（比照 overlayFaultReceipt 分因形态）：providers.json 优先
    // （quota 配置主文件），健康才看 models.json——坏文件回执指向文件本身与修复动作，
    // 不落「无额度查询配置」把用户引去设置页重配。
    const tableRead = readProviderQuotaTable(agentDir)
    if (tableRead.fault !== null) {
      return this.configFileFaultReceipt(providerId, getProviderExtrasPath(agentDir), tableRead.fault)
    }
    const infoRead = readProviderInfoTable(agentDir)
    if (infoRead.fault !== null) {
      return this.configFileFaultReceipt(providerId, modelsJsonPath(agentDir), infoRead.fault)
    }
    const quotaTable = tableRead.table
    // 清单路径同样上浮 enabled 畸形告警（rr2-8）：rr-9 把告警交给 arm 层去重入口时
    // 只接了目标 provider 解析点；这里逐 provider 经同一 warnOnce 发出（目标自身已发
    // 过的同一文案被去重，恰一行），修复前「可守望的 provider」清单丢其他 provider
    // 的告警行的回退。
    for (const config of Object.values(quotaTable)) {
      if (config.enabledWarning !== undefined) warn(config.enabledWarning)
    }
    const watchable = listWatchableProviderIds({
      quotaTable,
      providerInfoTable: infoRead.table,
      fetcherIds: new Set(buildQuotaFetcherRegistry(read.section).ids()),
      presets: buildQuotaPresetView(read.section),
    })
    const listing = watchable.length > 0
      ? `。可守望的 provider：${dedupeDisplayLabels(watchable.map((id) => redactSecrets(displayProviderId(id)))).join('、')}`
      : ''
    return receipt('error', `${redactSecrets(displayProviderId(providerId))} 无额度查询配置或无可用凭据${listing}。恢复动作：在 taiji 设置页为该 provider 配置额度查询后重试`)
  }

  /** pid 身份核验（宁不杀勿误杀：判活 + 启动时刻比对；判定单源 classifyWatchPid）。 */
  private isRunningWatch(state: WatchStateFile): boolean {
    const alive = isPidAlive(state.pid)
    return classifyWatchPid(state, { alive, startSec: alive ? getProcessStartTimeSec(state.pid) : undefined }) === 'alive-matching'
  }

  /**
   * 检测提醒的守望占用判定（design.md「对比五·去重边界」：该 provider 在本会话已有
   * 守望在运行的求值不注入也不消耗提醒机会）。判定与单名额同源：状态文件 running +
   * providerId 匹配 + pid 身份核验（陈旧 running 记录不抑制提醒）。
   */
  isWatchRunningFor(sessionId: string, providerId: string): boolean {
    const dataDir = resolveTaijiDataDir()
    if (dataDir === null) return false
    const read = readWatchStateDetailed(dataDir, sessionId)
    // 损坏 = 可能有一个失管的守望：按占用处理（不注入提醒，避免给「已可起守望」的错觉）
    if (read.kind === 'corrupt') return true
    if (read.kind === 'absent') return false
    return read.state.status === 'running' && read.state.providerId === providerId && this.isRunningWatch(read.state)
  }

  /** CHILD_EXIT 驱动（状态机裁决 + 投递 + 终态落盘；api.md 挂点表「子进程 exit 事件」行）。 */
  private async handleChildExit(
    sessionId: string,
    pid: number,
    startedAtMs: number,
    exitCode: number | null,
  ): Promise<void> {
    const dataDir = resolveTaijiDataDir()
    if (dataDir === null) return
    // 陈旧边沿守卫（L2 stop-then-arm 的正确性前提）：状态文件已不指向本次启动的守望
    // （stop 已写终态 / 重新 arm 换了 startedAtMs / 记录消失）→ 本边沿没有裁决对象，
    // 跳过且不落盘（防旧子进程退出覆盖新守望或终态记录）。
    const current = readWatchState(dataDir, sessionId)
    if (current === null || current.status !== 'running' || current.startedAtMs !== startedAtMs) {
      logger.warn(`quota-watch CHILD_EXIT skipped as stale edge (record=${current?.status ?? 'missing'}, exitCode=${exitCode})`)
      return
    }
    // 结果文件身份比对（card-03-3 / 05-3 / 08-5）：身份不符 = 上一次守望的残留，
    // 按「无结果文件」处理（状态机 failed 分支），不把旧结果投递成本次结果。
    const readResult = readWatchResult(dataDir, sessionId)
    const resultIsCurrent = readResult !== null && watchResultBelongsTo(readResult, current)
    const result = resultIsCurrent ? readResult : null
    if (readResult !== null && result === null) {
      logger.warn('quota-watch CHILD_EXIT result identity mismatch — treated as no result')
    }
    const outcome = quotaWatchMachine.transition('running', { type: 'CHILD_EXIT', exitCode, result }, { exitCode, result, processAlive: false, startMatches: false })
    if (!outcome.ok) {
      logger.warn(`quota-watch machine rejected CHILD_EXIT (${outcome.reason}) — state left as-is`)
      return
    }
    const nextStatus = outcome.state
    if (nextStatus === null || nextStatus === 'running') return
    await this.finalizeTerminal(sessionId, current, nextStatus, outcome.planned.outputs, result, exitCode)
  }

  /**
   * 终态收口共用尾段（CHILD_EXIT 与 RECONCILE 同路）：stopped 不投递——取消语义
   * 已由 /quota-wait stop 命令回执交付，对账补投面对 stopped + terminated 结果同口径
   * 不补投（mark-delivered 落盘收口，决策单源 reconcile.ts）；finished / failed 按
   * deliver-* 计划投递唤醒 / 失败消息（无结果文件按 no-result 语义合成，api.md 失败
   * 消息段；noResultExitCode = CHILD_EXIT 的退出码——exit 2 按 watch.log 尾行成因
   * 标记分流会话消息（rr-4）：registry 面（fetcherId 不在注册表 / 指纹不一致）指向
   * 重新执行 /quota-wait，帧校验失败带字段，状态目录不可用指向数据目录权限/磁盘；
   * card-01-2 / card-05-3 / card-08-1；RECONCILE 路径退出码未知传 null，归因函数
   * 同样读标记按同一张分流表出消息（rr2-6），无标记才落通用句）→ 终态落盘带
   * delivered/deliveryId（幂等键 quota-watch:<sessionId>:<startedAtMs>）。
   */
  private async finalizeTerminal(
    sessionId: string,
    record: WatchStateFile,
    nextStatus: WatchStatus,
    outputs: readonly string[],
    result: WatchResultFile | null,
    noResultExitCode: number | null,
  ): Promise<void> {
    const dataDir = resolveTaijiDataDir()
    if (dataDir === null) return
    // 写回前校验（card-03-4 / 05-4）：记录仍指向本次守望且仍在 running 才收口。
    // stop 已写 stopped / 新 arm 换了 startedAtMs → 本收尾陈旧，不覆盖新记录。
    if (!this.stillOwnsWatch(dataDir, sessionId, record)) {
      logger.warn(`quota-watch finalize skipped as stale (record=${record.status}, startedAtMs=${record.startedAtMs})`)
      return
    }
    let delivered = false
    let deliveryId: string | undefined
    if (outputs.includes('deliver-finished') || outputs.includes('deliver-failed')) {
      const source: WatchMessageSource = result ?? {
        reason: 'no-result',
        providerId: record.providerId,
        untilMs: record.untilMs,
        expectedResetAt: null,
        firstQuery: null,
        lastQuery: null,
        ...this.noResultAttribution(dataDir, sessionId, noResultExitCode),
      }
      const message = {
        customType: QUOTA_WATCH_FINISHED_CUSTOM_TYPE,
        content: buildWatchMessageContent(source),
        display: true,
        details: buildWatchDetails(sessionId, source),
      } as const
      const delivery = await deliverWatchFinished(message, watchIdempotencyKey(sessionId, record.startedAtMs))
      delivered = delivery.delivered
      deliveryId = delivery.delivered ? delivery.deliveryId : undefined
    }
    // await 投递期间可能发生 stop 或新 arm：再次确认记录归属才写回（card-03-4 / 05-4）
    const ownsAfterDelivery = this.stillOwnsWatch(dataDir, sessionId, record)
    if (!ownsAfterDelivery) return this.logStaleFinalize(record)
    try {
      writeWatchState(dataDir, sessionId, {
        ...record,
        status: nextStatus,
        delivered,
        ...(deliveryId !== undefined ? { deliveryId } : {}),
        updatedAtMs: Date.now(),
      })
    } catch (err) {
      // 退出边沿没有回执通道：只记 warn（stop 通道的同类失败会回 error 回执）
      logger.warn(`quota-watch terminal state write failed (${describeFsWriteFailure(err).reason})`)
    }
  }

  /** 陈旧收尾的日志出口（finalize 的单一跳过路径）。 */
  private logStaleFinalize(record: WatchStateFile): void {
    logger.warn(`quota-watch finalize skipped after delivery await — record no longer current (startedAtMs=${record.startedAtMs})`)
  }

  /**
   * 退出码 2 无结果收尾的归因（rr-4；对账复用同一张分流表——rr2-6）：从 watch.log
   * 尾行读 CLI 写下的成因标记分流会话消息——不再一律归因「fetcher 配置可能已变化」。
   * frame-rejected 如实带字段；state-dir-unavailable 指向数据目录权限/磁盘；
   * fetcher-not-in-registry 与 fingerprint-mismatch 同走 registry 面（重跑 /quota-wait
   * 重新解析凭据）。CHILD_EXIT 路径只在退出码 2 时读标记（其余退出码的失败语义已定，
   * 不发明原因）；RECONCILE 路径退出码未知（宿主已退后扩展侧收口）——同样读标记，
   * 有标记按同一张表分流（rr2-6 之前四种成因一律落通用句），无标记（旧产物 / 日志被
   * 清 / 进程面死亡）保持通用句。
   */
  private noResultAttribution(dataDir: string, sessionId: string, exitCode: number | null): Pick<WatchMessageSource, 'noResultCause' | 'noResultDetail'> {
    if (exitCode !== null && exitCode !== CLI_EXIT_BAD_FRAME) return {}
    const cause = readExit2CauseFromLog(dataDir, sessionId)
    if (cause?.cause === 'frame-rejected') {
      return { noResultCause: 'frame', ...(cause.field !== undefined ? { noResultDetail: cause.field } : {}) }
    }
    if (cause?.cause === 'state-dir-unavailable') return { noResultCause: 'state-dir' }
    if (cause !== null) return { noResultCause: 'registry' }
    // 无标记：CHILD_EXIT 的退出码 2 保持 registry 归因（退出码 2 的历史语义）；对账
    // 路径（退出码未知）不发明原因，落通用句
    return exitCode === CLI_EXIT_BAD_FRAME ? { noResultCause: 'registry' } : {}
  }

  /** 当前 watch.json 是否仍指向这次守望（running + startedAtMs 同值）。 */
  private stillOwnsWatch(dataDir: string, sessionId: string, record: WatchStateFile): boolean {
    const latest = readWatchState(dataDir, sessionId)
    return latest !== null && latest.status === 'running' && latest.startedAtMs === record.startedAtMs
  }

  /**
   * 对账（RECONCILE 驱动；api.md 挂点表 session_start / agent_settled / input 三行，
   * 接线在 index.ts）。session-start 模式全量预筛：已送达终态跳过（幂等键守门员，L7）、
   * 未送达终态带身份匹配结果补投一次（B-lifecycle 补送边沿；stopped+terminated 例外
   * → mark-delivered 落盘收口，不注入消息）、在途不动（本进程句柄或异进程活且身份
   * 匹配）、进程不在按结果文件分流补投（可终局 → 补送唤醒 L6；其余 → 失败收口 L8）。
   * settle-edge 模式只做一件事：结果文件在场的补送（在途与未送达终态同判）。决策表
   * 与身份判定单源 reconcile.ts，running 态路径状态机终裁。
   */
  async reconcile(sessionId: string, mode: ReconcileMode): Promise<void> {
    const dataDir = resolveTaijiDataDir()
    if (dataDir === null) return
    const planned = this.planReconcileAction(dataDir, sessionId, mode)
    if (planned === null) return
    if (planned.redeliver) {
      await this.redeliverTerminalResult(dataDir, sessionId, planned.state, planned.result)
      return
    }
    if (planned.markDelivered) {
      this.markStopReceiptDelivered(dataDir, sessionId, planned.state)
      return
    }
    const { state, result } = planned
    const outcome = quotaWatchMachine.transition('running', { type: 'RECONCILE' }, { exitCode: null, result, processAlive: false, startMatches: false })
    if (!outcome.ok || outcome.state === null || outcome.state === 'running') {
      logger.warn(`quota-watch machine rejected RECONCILE (${outcome.ok ? String(outcome.state) : outcome.reason}) — state left as-is`)
      return
    }
    await this.finalizeTerminal(sessionId, state, outcome.state, outcome.planned.outputs, result, null)
  }

  /**
   * 终态未送达记录的补投（deliver.ts「rejected / 端口缺席 → delivered=false 留待对账」
   * 的兑现面）。终态不在状态机转移表（表外转移被拒）——补投不经状态机终裁，按盘上
   * 结果的 reason 分流投递正文（recovered/deadline 唤醒 / 其余失败消息，
   * buildWatchMessageContent 单源）；幂等键与首次投递同值（端口对同键 swallowed 判重，
   * 不会双投）。再被拒 / 端口仍缺席保持 delivered=false 留给下次对账；成功后写回前
   * 二次确认记录未被换（新 arm 起守望会换 startedAtMs 并清结果文件），写回只补
   * delivered/deliveryId，终态 status 不变。
   */
  private async redeliverTerminalResult(
    dataDir: string,
    sessionId: string,
    record: WatchStateFile,
    result: WatchResultFile,
  ): Promise<void> {
    const message = {
      customType: QUOTA_WATCH_FINISHED_CUSTOM_TYPE,
      content: buildWatchMessageContent(result),
      display: true,
      details: buildWatchDetails(sessionId, result),
    } as const
    const delivery = await deliverWatchFinished(message, watchIdempotencyKey(sessionId, record.startedAtMs))
    if (!delivery.delivered) return
    const latest = readWatchState(dataDir, sessionId)
    if (latest === null || latest.startedAtMs !== record.startedAtMs || latest.status !== record.status || latest.delivered) {
      logger.warn(`quota-watch terminal redelivery writeback skipped — record no longer current (startedAtMs=${record.startedAtMs})`)
      return
    }
    try {
      writeWatchState(dataDir, sessionId, {
        ...latest,
        delivered: true,
        deliveryId: delivery.deliveryId,
        updatedAtMs: Date.now(),
      })
    } catch (err) {
      // 补投写盘失败不回滚投递（消息已送达）：warn 后留 delivered=false，下次对账
      // 重试写回（同幂等键经端口 swallowed 判重，不双投）——与投递 await 窗口 crash
      // 的既有取舍同界。
      logger.warn(`quota-watch terminal redelivery state write failed (${describeFsWriteFailure(err).reason})`)
    }
  }

  /**
   * stopped + terminated 的落盘收口（reconcile.ts 决策表 mark-delivered 的执行面）：
   * 取消语义已由 /quota-wait stop 命令回执交付，不补投「等待失败」消息，只把盘上
   * 记录落 delivered=true——下次对账走幂等守门员 skip。写盘失败留 delivered=false
   * 无害：下次对账重进本分支重试（无消息注入，天然幂等）。
   */
  private markStopReceiptDelivered(dataDir: string, sessionId: string, record: WatchStateFile): void {
    try {
      writeWatchState(dataDir, sessionId, { ...record, delivered: true, updatedAtMs: Date.now() })
    } catch (err) {
      logger.warn(`quota-watch stop-receipt delivered write failed (${describeFsWriteFailure(err).reason})`)
    }
  }

  /** 对账前置：读状态 + 身份判 + 活性探测 + plan 裁决（skip / in-flight = null）。 */
  private planReconcileAction(
    dataDir: string,
    sessionId: string,
    mode: ReconcileMode,
  ):
    | { state: WatchStateFile; result: WatchResultFile | null; redeliver: false; markDelivered: false }
    | { state: WatchStateFile; result: WatchResultFile; redeliver: true; markDelivered: false }
    | { state: WatchStateFile; result: null; redeliver: false; markDelivered: true }
    | null {
    const state = readWatchState(dataDir, sessionId)
    const readResult = readWatchResult(dataDir, sessionId)
    // 身份不符 = 上一次守望的残留（card-03-3 / 05-3 / 08-5）：按无结果对账
    const result = state !== null && readResult !== null && watchResultBelongsTo(readResult, state) ? readResult : null
    if (readResult !== null && result === null) {
      logger.warn('quota-watch reconcile result identity mismatch — treated as no result')
    }
    const alive = state !== null && isPidAlive(state.pid)
    const plan = planReconcile(state, {
      hasLiveHandle: this.running.has(sessionId),
      result,
      probe: { alive, startSec: alive && state !== null ? getProcessStartTimeSec(state.pid) : undefined },
    }, mode)
    if (plan.action === 'skip') {
      // ps 不可核验的活守望降级留痕（决策单源 reconcile.ts）：失败收口延后到守望退出
      // 或 ps 恢复后的对账，此处只留诊断——静默跳过会掩盖 ps 系统级故障。
      if (plan.why === 'alive-unverifiable') {
        logger.warn('quota-watch reconcile skipped — watch pid alive but start time unverifiable (ps unavailable); failure collection deferred to a later reconcile')
      }
      return null
    }
    if (plan.action === 'in-flight') return null
    if (state === null) return null // 防御分支：deliver/redeliver/mark 只在记录存在时产生，正常控制流不可达
    if (plan.action === 'redeliver') return { state, result: plan.result, redeliver: true, markDelivered: false }
    if (plan.action === 'mark-delivered') return { state, result: null, redeliver: false, markDelivered: true }
    return { state, result, redeliver: false, markDelivered: false }
  }

  /**
   * /quota-wait stop（G9：终止前核对 pid 身份，防 pid 复用误杀；先写终态再发终止信号）。
   * 身份核验单源 classifyWatchPid：匹配才信号化（本进程句柄优先，句柄不在走跨会话
   * 直杀面）；身份不符（疑似 pid 复用）或进程已退出 → 不发信号按已结束收尾，回执
   * 写明未信号化原因（L4 完整回执）。
   */
  async stop(sessionId: string): Promise<QuotaWatchReceipt> {
    const dataDir = resolveTaijiDataDir()
    if (dataDir === null) return receipt('error', DATA_DIR_UNAVAILABLE_RECEIPT)
    const detailed = readWatchStateDetailed(dataDir, sessionId)
    if (detailed.kind === 'corrupt') {
      return buildCorruptStateReceipt(detailed.reason, detailed.quarantined, getQuotaWatchStatePath(dataDir, sessionId), '无法判定是否有守望在运行')
    }
    const state = detailed.kind === 'ok' ? detailed.state : null
    if (state === null || state.status !== 'running') {
      // 占位探测与 acquireArmSlot 共用同一结论（rr-6）：held = arm 在「检查 → spawn →
      // 写 running」窗口内（card-01-2），不静默回「没有在运行的守望」；blocked = 占位
      // 路径被非常规文件占用——没有守望在启动，「正在启动」会误导重试，如实说明并给
      // 与 arm 占位失败回执同一句恢复动作。
      const slot = probeArmSlotHold(dataDir, sessionId)
      if (slot.kind === 'held') return receipt('info', '守望正在启动，稍后重试 /quota-wait stop')
      if (slot.kind === 'blocked') return receipt('info', `没有在运行的守望。${slot.reason}。恢复动作：移走该路径后重试`)
      return receipt('info', '没有在运行的守望')
    }
    return this.stopRunningWatch(dataDir, sessionId, state)
  }

  /** running 态守望的终止执行段：状态机裁决 → 终态写 → 身份核验信号化 → 回执。 */
  private stopRunningWatch(dataDir: string, sessionId: string, state: WatchStateFile): QuotaWatchReceipt {
    const outcome = quotaWatchMachine.transition('running', { type: 'STOP' }, EMPTY_WATCH_CTX)
    if (!outcome.ok || outcome.state === null) {
      return receipt('error', '守望状态机拒绝 STOP（状态文件与内存态不一致，请重试）')
    }
    const alive = isPidAlive(state.pid)
    const identity = classifyWatchPid(state, { alive, startSec: alive ? getProcessStartTimeSec(state.pid) : undefined })
    let terminalWriteError: unknown = null
    try {
      writeWatchState(dataDir, sessionId, { ...state, status: outcome.state, delivered: false, updatedAtMs: Date.now() })
    } catch (err) {
      // 终态写失败不阻断取消（card-05-2）：信号仍发，回执带原因与恢复动作
      terminalWriteError = err
    }
    if (identity === 'alive-matching') {
      const handle = this.running.get(sessionId)
      try {
        if (handle !== undefined) handle.child.kill('SIGTERM')
        else process.kill(state.pid, 'SIGTERM') // 句柄不在（进程级重启后）：身份已核验直发
      } catch (err) {
        logger.warn(`quota-watch stop kill failed (${toErrorMessage(err)})`)
      }
    }
    this.running.delete(sessionId)
    if (terminalWriteError !== null) {
      const detail = describeFsWriteFailure(terminalWriteError)
      return receipt('error', `守望终态写入失败：${detail.reason}。${detail.recovery}；已向守望进程发送终止信号`)
    }
    if (identity === 'alive-mismatched') {
      return receipt('info', '守望已取消：记录的 pid 身份不符（疑似已被系统复用），未发送终止信号')
    }
    if (identity === 'dead') {
      return receipt('info', '守望已取消：守望进程已退出，按已结束收尾')
    }
    return receipt('info', '守望已取消')
  }
}
