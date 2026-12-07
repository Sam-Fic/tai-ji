/**
 * 守望编排（G1/G2：命令与工具同一处理函数；ARM / CHILD_EXIT / STOP / RECONCILE 四
 * 事件全落本模块——对账边沿接线在 index.ts，决策表与 pid 身份判定单源 reconcile.ts）。
 *
 * 流程（api.md「挂点」表 registerCommand 行）：解析参数与守望对象 → 取凭据与 fetcher
 * 配置 → 构造入参帧 → detached spawn（标准输入管道 + watch.log 落 stdout/stderr）→
 * 写 watch.json running → 回执。退出边沿：读 result.json → 驱动状态机 CHILD_EXIT →
 * 投递 → 写终态。任何解析或启动失败都回执 error，零进程启动（G1）。
 *
 * ADR-0190 边界：本模块零定时器零轮询——等待全部在 CLI 子进程；扩展侧只挂事件边沿
 * （child exit）。子进程启动是扩展运行环境的已知例外（extension-conventions 运行环境
 * 节登记由 B-publish 收口）。
 */

import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname } from 'node:path'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { AGGREGATION_PROVIDER_ID, type AggregationRoute } from '@zhushanwen/extension-protocol/aggregation'
import { getProcessStartTimeSec, isPidAlive } from '@zhushanwen/extension-protocol/background-task'
import {
  getQuotaWatchDir,
  getQuotaWatchLogPath,
} from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'
import { hostKindOf, resolveEngineNodeLaunch } from '@zhushanwen/subagent-engine-sdk'
import { toErrorMessage } from '@zhushanwen/pi-ext-guards'

import type { RouteQuotaSnapshot } from '../router.ts'
import { resolveQuotaWatchCliPath } from './cli-path.ts'
import { resolveWatchCredential, type CredentialLookupDeps } from './credential-chain.ts'
import { buildFetcherConfigView, buildQuotaPresetView } from './fetcher-view.ts'
import { listWatchableProviderIds, readProviderInfoTable, resolveWatchFetcherId } from './fetcher-resolve.ts'
import { readProviderQuotaConfig, readProviderQuotaTable, type ProviderQuotaConfig } from './provider-quota-config.ts'
import { resolveRouteWatchEndpoint } from './route-target.ts'
import {
  QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES,
  QUOTA_WATCH_POLL_INTERVAL_MS,
  QUOTA_WATCH_REQUEST_TIMEOUT_MS,
  QUOTA_WATCH_RESET_BUFFER_MS,
} from './quota-watch-constants.ts'
import {
  FRAME_VERSION,
  type WatchAuthKind,
  type WatchFrame,
  type WatchResultFile,
  type WatchStateFile,
  type WatchStatus,
  type WatchTarget,
} from './protocol.ts'
import { QUOTA_WATCH_FINISHED_CUSTOM_TYPE, buildWatchDetails, buildWatchMessageContent, deliverWatchFinished, watchIdempotencyKey, type WatchMessageSource } from './deliver.ts'
import { classifyWatchPid, planReconcile, type ReconcileMode } from './reconcile.ts'
import { quotaWatchMachine, EMPTY_WATCH_CTX } from './watch-machine.ts'
import { readWatchResult, readWatchState, writeWatchState } from './watch-store.ts'

const logger = getLogger('provider-aggregation')

/** taiji 数据根目录镜像推导（base-tool-enhance resolveTaijiDataDir 同式：env 优先，
 * PI_CODING_AGENT_DIR 剥一层；每调用点现读，不缓存）。 */
function resolveTaijiDataDir(): string {
  if (process.env.TAIJI_AGENT_DATA_DIR) return process.env.TAIJI_AGENT_DATA_DIR
  return dirname(process.env.PI_CODING_AGENT_DIR ?? '')
}

// ── 命令回执（api.md 回执表；rpc/tui 走 notify，json/print 抛错——出口归 command 层） ──

export interface QuotaWatchReceipt { // oe-exempt:20261207:framework:命令回执契约，单实现为设计终态
  level: 'info' | 'error'
  text: string
  /** 成功 / 已在运行时携带：守望对象 provider id（工具 details 用；命令出口忽略）。 */
  providerId?: string
  /** 成功 / 已在运行时携带：显式截止时刻，缺省截止为 null（同上）。 */
  untilMs?: number | null
  /** true = 回执是「守望已在运行」（工具 details.status 取 running 的依据）。 */
  alreadyRunning?: boolean
}

export function receipt(level: 'info' | 'error', text: string): QuotaWatchReceipt {
  return { level, text }
}

/** 本地时刻展示（回执「等到 <时刻>」；本地时区 YYYY-MM-DD HH:mm）。 */
function formatLocalTime(epochMs: number): string {
  const d = new Date(epochMs)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 回执「等到 X」短语（显式截止 vs 缺省窗口翻新的两种文案）。 */
function untilPhrase(untilMs: number | null): string {
  return untilMs !== null ? `等到 ${formatLocalTime(untilMs)}` : '等到 5 小时窗口翻新'
}

/** 启动成功回执（api.md 回执表：explicit/current-model 与路由两级三种文案）。 */
function armSuccessReceipt(target: WatchTarget, providerId: string, untilMs: number | null): QuotaWatchReceipt {
  const until = untilPhrase(untilMs)
  if (target.kind === 'route-live' && target.routeId !== undefined) {
    return receipt('info', `守望已启动：路由 ${target.routeId} 此刻在用的 ${providerId}，${until}`)
  }
  if (target.kind === 'route-primary' && target.routeId !== undefined) {
    return receipt('info', `守望已启动：路由 ${target.routeId} 的首选端点 ${providerId}（全部端点被额度挡下，等它恢复），${until}`)
  }
  return receipt('info', `守望已启动：${providerId}，${until}`)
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
 * 无可用模型时 ctx.model 不是 undefined 而是该占位）。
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
    return { ok: false, receipt: receipt('error', `模型路由 ${routeId} 已删除或已停用。用法：/quota-wait <provider-id> [<截止时刻>]`) }
  }
  const endpoint = resolveRouteWatchEndpoint(view.route, now, deps.readFreshQuotaSnapshots(now.getTime()), deps.resolveDirectoryModel)
  if (!endpoint.ok) {
    return { ok: false, receipt: receipt('error', `模型路由 ${routeId} 没有可守望端点（全部在时间窗外或不在模型目录）。用法：/quota-wait <provider-id> [<截止时刻>]`) }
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
  untilMs: number | null
  quota: ProviderQuotaConfig
  fetcherConfig: Record<string, unknown>
  credential: string
  authKind: WatchAuthKind
}

export function buildWatchFrame(input: FrameBuildInput): WatchFrame {
  const stateDir = getQuotaWatchDir(resolveTaijiDataDir(), input.sessionId)
  return {
    version: FRAME_VERSION,
    sessionId: input.sessionId,
    providerId: input.providerId,
    fetcher: input.fetcherConfig as WatchFrame['fetcher'],
    credential: input.credential,
    authKind: input.authKind,
    params: input.quota.params,
    stateDir,
    ...(input.untilMs !== null ? { untilMs: input.untilMs } : {}),
    pollIntervalMs: QUOTA_WATCH_POLL_INTERVAL_MS,
    resetBufferMs: QUOTA_WATCH_RESET_BUFFER_MS,
    maxConsecutiveFailures: QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES,
    requestTimeoutMs: QUOTA_WATCH_REQUEST_TIMEOUT_MS,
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

export class QuotaWatchService {
  private readonly pi: ExtensionAPI
  private readonly deps: QuotaWatchServiceDeps
  private readonly running = new Map<string, RunningWatch>()

  constructor(pi: ExtensionAPI, deps: QuotaWatchServiceDeps) {
    this.pi = pi
    this.deps = deps
  }

  /** providers.json / modelRegistry 的凭据查找装配（credential-chain 注入面）。 */
  private credentialDeps(ctx: ExtensionContext): CredentialLookupDeps {
    return {
      getApiKeyForProvider: async (providerId) => {
        const key = await ctx.modelRegistry.getApiKeyForProvider(providerId)
        return typeof key === 'string' && key !== '' ? key : undefined
      },
      readSecretFile: (path) => {
        // 读盘异常上抛由链捕获分流 credential-unavailable（RT-7#7 同语义）
        return readFileSync(path, 'utf8').trim()
      },
      dataDir: resolveTaijiDataDir(),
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
    const { sessionId, untilMs, ctx } = input

    // 单名额判定：同会话运行中（含 pid 身份核验的活性）→ 已在运行回执
    const existing = readWatchState(resolveTaijiDataDir(), sessionId)
    if (existing !== null && existing.status === 'running' && this.isRunningWatch(existing)) {
      return {
        ...receipt('info', `守望已在运行：${untilPhrase(existing.untilMs)}。/quota-wait stop 可取消`),
        providerId: existing.providerId,
        untilMs: existing.untilMs,
        alreadyRunning: true,
      }
    }

    // 守望对象解析（主候选全四步：显式 / 无模型 / 物理 provider / 路由两级；
    // 目录解析取本会话 modelRegistry，快照与路由视图由工厂注入）
    const target = resolveWatchTarget(input.explicitProviderId, ctx.model, {
      getRouteView: (routeId) => this.deps.getRouteView(routeId),
      readFreshQuotaSnapshots: (nowMs) => this.deps.readFreshQuotaSnapshots(nowMs),
      resolveDirectoryModel: (providerId, modelId) => ctx.modelRegistry.find(providerId, modelId),
    }, new Date())
    if (!target.ok) return target.receipt
    const providerId = target.providerId

    // provider quota 配置 + fetcher 解析（基线 ⊕ 远程覆盖；fetcher 未配置按 preset
    // 自动匹配——QuotaService.getFetcherForProvider 同序；解析不出列可守望 provider）
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? ''
    const dataDir = resolveTaijiDataDir()
    const quota = readProviderQuotaConfig(agentDir, providerId)
    if (quota === null || quota.enabled === false) {
      return this.noFetcherReceipt(providerId, dataDir, agentDir)
    }
    const fetcherView = buildFetcherConfigView(dataDir)
    const fetcher = resolveWatchFetcherId({
      quota,
      providerId,
      providerInfo: readProviderInfoTable(agentDir)[providerId],
      fetcherIds: new Set(fetcherView.keys()),
      presets: buildQuotaPresetView(dataDir),
    })
    if (!fetcher.ok) {
      return this.noFetcherReceipt(providerId, dataDir, agentDir)
    }
    const fetcherConfig = fetcherView.get(fetcher.fetcherId)
    if (fetcherConfig === undefined) {
      // 防御分支：resolveWatchFetcherId 已保证 id 在视图内，正常控制流不可达
      return this.noFetcherReceipt(providerId, dataDir, agentDir)
    }

    // 凭据（对比三选定：扩展取凭据经管道下发，CLI 不碰凭据）
    const auth = Array.isArray(fetcherConfig['auth']) ? (fetcherConfig['auth'] as WatchAuthKind[]) : []
    const credential = await resolveWatchCredential(providerId, auth, quota, this.credentialDeps(ctx))
    if (!credential.ok) {
      return receipt('error', `${providerId} 无额度查询配置或无可用凭据。恢复动作：在 taiji 设置页为该 provider 配置额度查询后重试`)
    }

    // CLI 产物 + 执行器矩阵（B23：pi 宿主打包态走注入执行器，dev 走 PATH node）
    const cliPath = resolveQuotaWatchCliPath(import.meta.url)
    if (cliPath === null) {
      return receipt('error', '守望 CLI 未构建。恢复动作：在仓库根执行 node scripts/bundle-extensions.mjs 后重试')
    }
    let launch
    try {
      launch = await resolveEngineNodeLaunch({ entryPath: cliPath, hostKind: hostKindOf('pi', process.env) })
    } catch (err) {
      return receipt('error', `找不到可用的 node 执行器。恢复动作：确认 PATH 上有 node，或使用 taiji 打包版（${toErrorMessage(err)}）`)
    }

    const logPath = getQuotaWatchLogPath(dataDir, sessionId)
    mkdirSync(getQuotaWatchDir(dataDir, sessionId), { recursive: true })
    const logFd = openSync(logPath, 'a')
    const startedAtMs = Date.now()
    let child
    try {
      child = spawn(launch.command, launch.args, {
        detached: true,
        // 标准输入管道 = 宿主死亡判据（对比四选定）；stdout/stderr 追加 watch.log
        stdio: ['pipe', logFd, logFd],
        env: {
          ...process.env,
          // 传递守望归属（CLI 按帧 stateDir 落文件；env 契约保持宿主同值——I10 风险面）
          TAIJI_AGENT_DATA_DIR: dataDir,
          ...(launch.electronRunAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        },
      })
    } catch (err) {
      closeSync(logFd)
      return receipt('error', `守望子进程启动失败：${toErrorMessage(err)}`)
    }
    child.on('error', () => {})
    child.unref()
    // 标准输入句柄 unref（对比四：宿主进程退得干净；句柄引用保留 = 管道保持打开，
    // 宿主退出时内核关闭管道，CLI 收到流结束转入无宿主收尾——I2 风险面由 C5/L5 探针核实）
    if (child.stdin !== null && typeof (child.stdin as unknown as { unref?: unknown }).unref === 'function') {
      // 标准输入句柄 unref（对比四：宿主进程退得干净；句柄引用保留 = 管道保持打开，
      // 宿主退出时内核关闭管道，CLI 收到流结束转入无宿主收尾——I2 风险面由 C5/L5 探针核实）
      ;(child.stdin as unknown as { unref(): void }).unref()
    }
    if (child.stdin !== null && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(buildWatchFrame({
        sessionId,
        providerId,
        untilMs,
        quota,
        fetcherConfig,
        credential: credential.credential,
        authKind: credential.authKind,
      }))}\n`)
      child.stdin.end()
    } else if (child.stdin !== null) {
      child.stdin.end()
    }
    closeSync(logFd)

    const pidStartTime = getProcessStartTimeSec(child.pid ?? -1)
    const state: WatchStateFile = {
      version: 1,
      sessionId,
      status: 'running',
      providerId,
      target: target.target,
      pid: child.pid ?? -1,
      ...(pidStartTime !== undefined ? { pidStartTimeSec: pidStartTime } : {}),
      startedAtMs,
      untilMs,
      delivered: false,
      updatedAtMs: Date.now(),
    }
    writeWatchState(dataDir, sessionId, state)

    // 退出边沿（G4：子进程退出 → 状态机 CHILD_EXIT → 投递唤醒）
    if (child.pid !== undefined) {
      const pid = child.pid
      this.running.set(sessionId, { sessionId, pid, startedAtMs, child })
      child.on('exit', (code) => {
        this.running.delete(sessionId)
        void this.handleChildExit(sessionId, state, pid, startedAtMs, typeof code === 'number' ? code : null)
      })
    }

    return { ...armSuccessReceipt(target.target, providerId, untilMs), providerId, untilMs, alreadyRunning: false }
  }

  /**
   * 「无额度查询配置」回执（api.md 回执表 provider 行 + design.md「主候选的定义」
   * 第 1 步「列出可守望的 provider」）：列出 providers.json 里 quota 配置可解析到
   * 在册 fetcher 的 provider（键序）；列表为空时省略该句。
   */
  private noFetcherReceipt(providerId: string, dataDir: string, agentDir: string): QuotaWatchReceipt {
    const watchable = listWatchableProviderIds({
      quotaTable: readProviderQuotaTable(agentDir),
      providerInfoTable: readProviderInfoTable(agentDir),
      fetcherIds: new Set(buildFetcherConfigView(dataDir).keys()),
      presets: buildQuotaPresetView(dataDir),
    })
    const listing = watchable.length > 0 ? `。可守望的 provider：${watchable.join('、')}` : ''
    return receipt('error', `${providerId} 无额度查询配置或无可用凭据${listing}。恢复动作：在 taiji 设置页为该 provider 配置额度查询后重试`)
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
    const state = readWatchState(resolveTaijiDataDir(), sessionId)
    return state !== null && state.status === 'running' && state.providerId === providerId && this.isRunningWatch(state)
  }

  /** CHILD_EXIT 驱动（状态机裁决 + 投递 + 终态落盘；api.md 挂点表「子进程 exit 事件」行）。 */
  private async handleChildExit(
    sessionId: string,
    armState: WatchStateFile,
    pid: number,
    startedAtMs: number,
    exitCode: number | null,
  ): Promise<void> {
    const dataDir = resolveTaijiDataDir()
    // 陈旧边沿守卫（L2 stop-then-arm 的正确性前提）：状态文件已不指向本次启动的守望
    // （stop 已写终态 / 重新 arm 换了 startedAtMs / 记录消失）→ 本边沿没有裁决对象，
    // 跳过且不落盘（防旧子进程退出覆盖新守望或终态记录）。
    const current = readWatchState(dataDir, sessionId)
    if (current === null || current.status !== 'running' || current.startedAtMs !== startedAtMs) {
      logger.warn(`quota-watch CHILD_EXIT skipped as stale edge (record=${current?.status ?? 'missing'}, exitCode=${exitCode})`)
      return
    }
    const result = readWatchResult(dataDir, sessionId)
    const outcome = quotaWatchMachine.transition('running', { type: 'CHILD_EXIT', exitCode, result }, { exitCode, result, processAlive: false, startMatches: false })
    if (!outcome.ok) {
      logger.warn(`quota-watch machine rejected CHILD_EXIT (${outcome.reason}) — state left as-is`)
      return
    }
    const nextStatus = outcome.state
    if (nextStatus === null || nextStatus === 'running') return
    await this.finalizeTerminal(sessionId, current, nextStatus, outcome.planned.outputs, result)
  }

  /**
   * 终态收口共用尾段（CHILD_EXIT 与 RECONCILE 同路）：stopped（CLI 收尾
   * reason=terminated）不投递；finished / failed 按 deliver-* 计划投递唤醒 / 失败
   * 消息（无结果文件按 no-result 语义合成，api.md 失败消息段）→ 终态落盘带
   * delivered/deliveryId（幂等键 quota-watch:<sessionId>:<startedAtMs>）。
   */
  private async finalizeTerminal(
    sessionId: string,
    record: WatchStateFile,
    nextStatus: WatchStatus,
    outputs: readonly string[],
    result: WatchResultFile | null,
  ): Promise<void> {
    const dataDir = resolveTaijiDataDir()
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
      }
      const message = {
        customType: QUOTA_WATCH_FINISHED_CUSTOM_TYPE,
        content: buildWatchMessageContent(source),
        display: true,
        details: buildWatchDetails(sessionId, source),
      } as const
      const delivery = await deliverWatchFinished(this.pi, message, watchIdempotencyKey(sessionId, record.startedAtMs))
      delivered = delivery.delivered
      deliveryId = delivery.delivered ? delivery.deliveryId : undefined
    }
    writeWatchState(dataDir, sessionId, {
      ...record,
      status: nextStatus,
      delivered,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      updatedAtMs: Date.now(),
    })
  }

  /**
   * 对账（RECONCILE 驱动；api.md 挂点表 session_start / agent_settled / input 三行，
   * 接线在 index.ts）。session-start 模式全量预筛：终态跳过（幂等键守门员，L7）、
   * 在途不动（本进程句柄或异进程活且身份匹配）、进程不在按结果文件分流补投
   * （可终局 → 补送唤醒 L6；其余 → 失败收口 L8）。settle-edge 模式只做一件事：
   * 在途守望已有结果文件时补送。决策表与身份判定单源 reconcile.ts，状态机终裁。
   */
  async reconcile(sessionId: string, mode: ReconcileMode): Promise<void> {
    const dataDir = resolveTaijiDataDir()
    const state = readWatchState(dataDir, sessionId)
    const result = readWatchResult(dataDir, sessionId)
    const alive = state !== null && isPidAlive(state.pid)
    const plan = planReconcile(state, {
      hasLiveHandle: this.running.has(sessionId),
      result,
      probe: { alive, startSec: alive && state !== null ? getProcessStartTimeSec(state.pid) : undefined },
    }, mode)
    if (plan.action === 'skip' || plan.action === 'in-flight') return
    if (state === null) return // 防御分支：deliver 两态只在记录存在时产生，正常控制流不可达
    const outcome = quotaWatchMachine.transition('running', { type: 'RECONCILE' }, { exitCode: null, result, processAlive: false, startMatches: false })
    if (!outcome.ok || outcome.state === null || outcome.state === 'running') {
      logger.warn(`quota-watch machine rejected RECONCILE (${outcome.ok ? String(outcome.state) : outcome.reason}) — state left as-is`)
      return
    }
    await this.finalizeTerminal(sessionId, state, outcome.state, outcome.planned.outputs, result)
  }

  /**
   * /quota-wait stop（G9：终止前核对 pid 身份，防 pid 复用误杀；先写终态再发终止信号）。
   * 身份核验单源 classifyWatchPid：匹配才信号化（本进程句柄优先，句柄不在走跨会话
   * 直杀面）；身份不符（疑似 pid 复用）或进程已退出 → 不发信号按已结束收尾，回执
   * 写明未信号化原因（L4 完整回执）。
   */
  async stop(sessionId: string): Promise<QuotaWatchReceipt> {
    const dataDir = resolveTaijiDataDir()
    const state = readWatchState(dataDir, sessionId)
    if (state === null || state.status !== 'running') {
      return receipt('info', '没有在运行的守望')
    }
    const outcome = quotaWatchMachine.transition('running', { type: 'STOP' }, EMPTY_WATCH_CTX)
    if (!outcome.ok || outcome.state === null) {
      return receipt('error', '守望状态机拒绝 STOP（状态文件与内存态不一致，请重试）')
    }
    writeWatchState(dataDir, sessionId, { ...state, status: outcome.state, delivered: false, updatedAtMs: Date.now() })
    const alive = isPidAlive(state.pid)
    const identity = classifyWatchPid(state, { alive, startSec: alive ? getProcessStartTimeSec(state.pid) : undefined })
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
    if (identity === 'alive-mismatched') {
      return receipt('info', '守望已取消：记录的 pid 身份不符（疑似已被系统复用），未发送终止信号')
    }
    if (identity === 'dead') {
      return receipt('info', '守望已取消：守望进程已退出，按已结束收尾')
    }
    return receipt('info', '守望已取消')
  }
}
