#!/usr/bin/env node
/**
 * 守望 CLI 入口（G7：并入 taiji 仓，构建期直接 import 能力层包；G4：按入参帧的
 * fetcherId 查注册表取实现——声明式与手写同一条查询路径，代码里没有「只认声明式」
 * 的分支）。
 *
 * 进程形态：由 provider-aggregation 扩展 detached spawn 的独立 node 进程（打包态经
 * 注入执行器 + ELECTRON_RUN_AS_NODE）；唯一消费形态 = bundle-extensions.mjs 预构建的
 * 单文件 JS 产物（staged 包根 quota-watch-cli.js），TS 源码不是运行形态。stdin 首行
 * JSON = 入参帧（api.md「守望 CLI 的入参帧」），读到帧后标准输入保持打开——流结束
 * 即宿主已退出，转入无宿主收尾（G11：守到 min(预计重置点+buffer, until) 退出留结果，
 * 投递责任转交会话对账）。stdout/stderr 由扩展追加到 watch.log。
 *
 * 注册表自建（对比二选定）：启动时经 watch-registry 单源读帧里 dataDir 指向的
 * overlay 文件（与 runtime 同一份、过同一个域 guard），调能力层同一个纯函数
 * buildQuotaFetcherRegistry 构建注册表，按 fetcherId 取实现；overlay 三种畸形回退
 * 纯基线并 stderr 告警，fetcherId 不在注册表 = 帧不可执行（退出码 2，不写结果文件）。
 *
 * 轮询循环在本进程内（ADR-0190 白名单外的定时器禁令只约束扩展进程；CLI 独立进程的
 * 等待循环是守望语义本体）。恢复信号 = 相对上一轮「额度变多」（pct-drop / used-drop /
 * reset-jump，zcode 参照实现同判据）；到点退出 = 显式截止或缺省窗口重置 + 缓冲。
 *
 * 退出码（api.md）：0 正常（recovered / deadline / terminated）；2 入参帧非法或读不到
 * （含 fetcherId 不在注册表；不写结果文件）；3 首查失败；4 连续查询失败达到上限；
 * 5 无 5 小时窗口数据。
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// 构建期 import 能力层包（bundle-extensions.mjs 单文件构建全量 inline；TS 源码
// 形态仅供类型检查，运行形态恒为预构建产物）。跨树消费必须走包名 import（devDependencies
// 声明 @taiji/quota-fetchers workspace 链接解析；eslint 禁生产码相对路径跳出包根同守），
// 禁相对路径指源；能力层包零 runtime 依赖，pi 子树准入纯度由 C-ext-31 产物补扫 + 守望
// 静态扫描 cli-package-import 模式同守。
import { setQuotaEngineWarnSink, type ProviderQuotaFetcher } from '@taiji/quota-fetchers'

import {
  CLI_EXIT_BAD_FRAME,
  CLI_EXIT_FIRST_QUERY_FAILED,
  CLI_EXIT_NO_WINDOW,
  CLI_EXIT_POLL_FAILED,
  CLI_MARKER_DEADLINE,
  CLI_MARKER_HOSTLESS,
  CLI_MARKER_RECOVERED,
  CLI_MARKER_SUMMARY,
  type FiveHourSnapshot,
  type WatchFailure,
  type WatchFrame,
  type WatchResultFile,
  describeFsWriteFailure,
  detectRecovery,
  fiveHourSnapshotOf,
  isFailureFetchReason,
  isNoWindowData,
  isWatchFrame,
  resolveDefaultDeadlineMs,
  type WatchFetchFailureReason,
} from '../protocol.ts'
import {
  QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES,
  QUOTA_WATCH_POLL_INTERVAL_MS,
  QUOTA_WATCH_RESET_BUFFER_MS,
} from '../quota-watch-constants.ts'
import { buildWatchRegistry } from '../watch-registry.ts'

// 引擎内核 warn 出口 → stderr（watch.log 落盘通道；runtime 进程在组合根接 logger）
setQuotaEngineWarnSink((message, details) => {
  process.stderr.write(`[quota-engine] ${message}${details !== undefined ? ` ${JSON.stringify(details)}` : ''}\n`)
})

const FAILURE_HINTS: Record<WatchFetchFailureReason, string> = {
  unauthorized: '凭证无效或过期：去 taiji 设置页刷新该 provider 的 Cookie / 重存 API Key 后重试',
  network: '网络失败：检查网络与代理设置后重试',
  'no-subscription': '该凭证名下无对应套餐订阅：确认 key 属于同一套餐账号',
  parse: '响应解析失败：查询配置可能与平台接口漂移，需同步远程配置',
  not_configured: '缺少查询参数（如 workspace 地址）：去 taiji 设置页补全该 provider 的额度配置',
  'no-credential': '无凭证：去 taiji 设置页配置该 provider 的额度查询凭证',
  'credential-unavailable': '凭证文件读取失败：检查 taiji secrets 目录文件状态',
  'credential-unsupported': '凭证形态不支持：修正 taiji 侧凭据配置',
  'cookie-invalid-format': 'Cookie 格式无效（无 name=value 对）：在 taiji 设置页重新粘贴整串 Cookie',
}

const MS_PER_SEC = 1000

/** result.json 临时文件随机后缀字节数（card-03-2 写者唯一化）。 */
const RESULT_TMP_RANDOM_BYTES = 6
/** result.json 落盘 JSON 缩进（人读可 diff 的产物形态）。 */
const RESULT_JSON_INDENT = 2

function timestamp(): string {
  return new Date().toISOString()
}

function log(line: string): void {
  process.stdout.write(`[${timestamp()}] ${line}\n`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/** 读取入参帧（stdin 首行 JSON；流先于帧结束 / 解析失败 / guard 拒绝 = 非法帧）。 */
async function readFrame(): Promise<WatchFrame | null> {
  const chunks: Buffer[] = []
  let line = ''
  const frameReady = new Promise<void>((resolveLine) => {
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('utf8')
      const nl = text.indexOf('\n')
      if (nl >= 0) {
        line = text.slice(0, nl)
        process.stdin.removeListener('data', onData)
        resolveLine()
      }
    }
    process.stdin.on('data', onData)
    process.stdin.on('end', () => resolveLine())
    process.stdin.on('error', () => resolveLine())
  })
  await frameReady
  if (line.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(line)
    return isWatchFrame(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 结果文件原子写（tmp+rename；唯一写方 = 本进程，退出前写完——api.md 存储节）。
 * 临时文件名按写者唯一化（card-03-2）：多个 CLI 并发写同一 stateDir 时不共享 rename
 * 源；0600 权限位（card-09-1）；失败清理自己的 tmp。
 */
function writeResult(stateDir: string, result: WatchResultFile): void {
  const path = join(stateDir, 'result.json')
  const tmp = `${path}.${process.pid}.${randomBytes(RESULT_TMP_RANDOM_BYTES).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(result, null, RESULT_JSON_INDENT)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch (cleanupErr) {
      // tmp 未创建或已随 rename 消失：清理失败如实落 stderr，不掩盖原始写失败（原始 err 向上抛）
      process.stderr.write(`[quota-watch] result tmp cleanup skipped: ${describeFsWriteFailure(cleanupErr).reason}\n`)
    }
    throw err
  }
}

/** 单次额度查询；成功返回 5h 快照与原始数据，失败返回引擎 reason。 */
async function queryOnce(
  frame: WatchFrame,
  entry: ProviderQuotaFetcher,
): Promise<{ ok: true; snapshot: FiveHourSnapshot; wins: readonly unknown[] } | { ok: false; reason: WatchFetchFailureReason }> {
  // 实现来自注册表条目（声明式经引擎封装、手写为原生实现），配置在入表前已各自过闸
  // （基线包加载时校验、overlay 过域 guard）——此处凭据与参数按 fetchQuota 契约直传。
  const outcome = await entry.fetchQuota(frame.credential, frame.authKind, { quotaParams: frame.params })
  if (!outcome.ok) return { ok: false, reason: outcome.reason }
  // QuotaWindow 与 WatchWindowView 结构同形——此处直传即静态校验，结构漂移在 tsc 红
  return { ok: true, snapshot: fiveHourSnapshotOf(outcome.data.wins), wins: outcome.data.wins }
}

/** 结果装配（终态出口共用；exitCode 与 reason 的映射见 api.md 退出码表）。 */
function buildResult(frame: WatchFrame, pid: number, startedAtMs: number, fields: {
  exitCode: number
  reason: WatchResultFile['reason']
  signal?: WatchResultFile['signal']
  expectedResetAt: string | null
  firstQuery: FiveHourSnapshot | null
  lastQuery: FiveHourSnapshot | null
  polledRounds: number
  failure?: WatchFailure
}): WatchResultFile {
  return {
    version: 1,
    sessionId: frame.sessionId,
    providerId: frame.providerId,
    pid,
    startedAtMs,
    finishedAtMs: Date.now(),
    exitCode: fields.exitCode,
    reason: fields.reason,
    ...(fields.signal !== undefined ? { signal: fields.signal } : {}),
    untilMs: frame.untilMs ?? null,
    expectedResetAt: fields.expectedResetAt,
    firstQuery: fields.firstQuery,
    lastQuery: fields.lastQuery,
    polledRounds: fields.polledRounds,
    ...(fields.failure !== undefined ? { failure: fields.failure } : {}),
  }
}

/** 终态出口：写结果文件 + 摘要行 + 退出。结果写失败不冒充正常收尾——stderr 报错
 * 后仍按原退出码退出（无结果文件 = 扩展侧按 failed/no-result 对账，不产生假成功）。 */
function finish(stateDir: string, result: WatchResultFile): never {
  try {
    writeResult(stateDir, result)
  } catch (err) {
    const detail = describeFsWriteFailure(err)
    process.stderr.write(`[quota-watch] result write failed: ${detail.reason}. ${detail.recovery}\n`)
  }
  log(`${CLI_MARKER_SUMMARY} ${JSON.stringify({
    reason: result.reason,
    exitCode: result.exitCode,
    polledRounds: result.polledRounds,
    signal: result.signal ?? null,
    expectedResetAt: result.expectedResetAt,
  })}`)
  process.exit(result.exitCode)
}

/** terminated 终态出口（stop 通道；四个触发位共用一个装配，字段口径一致）。 */
function finishTerminated(
  frame: WatchFrame,
  pid: number,
  startedAtMs: number,
  expectedResetAt: string | null,
  firstQuery: FiveHourSnapshot | null,
  lastQuery: FiveHourSnapshot | null,
  rounds: number,
): never {
  log('quota-watch: terminated by SIGTERM (stop channel)')
  finish(frame.stateDir, buildResult(frame, pid, startedAtMs, {
    exitCode: 0,
    reason: 'terminated',
    expectedResetAt,
    firstQuery,
    lastQuery,
    polledRounds: rounds,
  }))
}

/** 首查失败终态出口（reason 失败 / 抛错两形态共用装配）。 */
function finishFirstQueryFailure(
  frame: WatchFrame,
  pid: number,
  startedAtMs: number,
  reason: WatchFetchFailureReason,
  thrownMessage: string | null,
): never {
  if (thrownMessage !== null) log(`first query threw: ${thrownMessage}`)
  else log(`first query failed (${reason}): ${FAILURE_HINTS[reason]}`)
  finish(frame.stateDir, buildResult(frame, pid, startedAtMs, {
    exitCode: CLI_EXIT_FIRST_QUERY_FAILED,
    reason: 'first-query-failed',
    expectedResetAt: null,
    firstQuery: null,
    lastQuery: null,
    polledRounds: 0,
    failure: { reason, hint: FAILURE_HINTS[reason] },
  }))
}

/** no-window 终态出口（首查无窗口 / 缺省截止无从推导两处共用）。 */
function finishNoWindow(
  frame: WatchFrame,
  pid: number,
  startedAtMs: number,
  snapshot: FiveHourSnapshot,
  message: string,
): never {
  log(message)
  finish(frame.stateDir, buildResult(frame, pid, startedAtMs, {
    exitCode: CLI_EXIT_NO_WINDOW,
    reason: 'no-window',
    expectedResetAt: null,
    firstQuery: snapshot,
    lastQuery: snapshot,
    polledRounds: 0,
  }))
}

/** 到点终态出口（唤醒前后两处共用装配）。 */
function finishDeadline(
  frame: WatchFrame,
  pid: number,
  startedAtMs: number,
  expectedResetAt: string | null,
  firstQuery: FiveHourSnapshot,
  lastQuery: FiveHourSnapshot | null,
  rounds: number,
): never {
  log(`${CLI_MARKER_DEADLINE} deadline reached`)
  finish(frame.stateDir, buildResult(frame, pid, startedAtMs, {
    exitCode: 0,
    reason: 'deadline',
    expectedResetAt,
    firstQuery,
    lastQuery,
    polledRounds: rounds,
  }))
}

/** 首查（终止优先语义 + 两类失败出口都在本段收口；成功返回快照与原始 wins）。 */
async function runFirstQuery(
  frame: WatchFrame,
  entry: ProviderQuotaFetcher,
  pid: number,
  startedAtMs: number,
  isTerminated: () => boolean,
): Promise<{ snapshot: FiveHourSnapshot; wins: readonly unknown[] }> {
  try {
    const outcome = await queryOnce(frame, entry)
    if (!outcome.ok) {
      // 首查在途收到 stop：终止语义优先于失败语义（扩展侧 STOP 已落终态，不再收失败消息）
      if (isTerminated()) finishTerminated(frame, pid, startedAtMs, null, null, null, 0)
      finishFirstQueryFailure(frame, pid, startedAtMs, outcome.reason, null)
    }
    return outcome
  } catch (err) {
    if (isTerminated()) finishTerminated(frame, pid, startedAtMs, null, null, null, 0)
    finishFirstQueryFailure(frame, pid, startedAtMs, 'network', err instanceof Error ? err.message : String(err))
  }
}

/** 轮询唤醒窗与睡眠（sleep 与 SIGTERM 边沿 race：stop 通道即刻唤醒，不盲等剩余 interval）。 */
async function awaitNextWake(
  pollIntervalMs: number,
  deadline: number,
  resetDeadline: number,
  terminatedEdge: Promise<void>,
): Promise<void> {
  const wakeAt = Math.min(Date.now() + pollIntervalMs, deadline, resetDeadline)
  await Promise.race([sleep(wakeAt - Date.now()), terminatedEdge])
}

/** 轮询循环共享的不可变装配（变量态 baseline/lastQuery/failures/rounds 留在 pollLoop 内）。 */
interface PollLoopContext {
  frame: WatchFrame
  entry: ProviderQuotaFetcher
  pid: number
  startedAtMs: number
  expectedResetAt: string | null
  firstSnapshot: FiveHourSnapshot
  defaultDeadlineMs: number
  resetDeadline: number
  pollIntervalMs: number
  maxConsecutiveFailures: number
  hostless: () => boolean
  isTerminated: () => boolean
  terminatedEdge: Promise<void>
}

/** 本轮截止时刻：缺省推导；无宿主收尾再取 min(预计重置点 + 缓冲, until)（G11——宿主
 * 退出后显式长 until 不再有效，守到窗口翻新即留结果转对账补送）。 */
function pollDeadline(ctx: PollLoopContext): number {
  if (ctx.hostless() && ctx.frame.untilMs !== undefined) return Math.min(ctx.resetDeadline, ctx.frame.untilMs)
  return ctx.defaultDeadlineMs
}

/** 轮询查询段：查询成功走恢复判定（recovered 出口），失败累计并按上限收口。 */
async function runPollStep(
  ctx: PollLoopContext,
  baseline: FiveHourSnapshot,
  lastQuery: FiveHourSnapshot | null,
  rounds: number,
  failures: number,
): Promise<{ baseline: FiveHourSnapshot; lastQuery: FiveHourSnapshot; failures: number }> {
  const finishTerminatedNow = (snapshot: FiveHourSnapshot): never =>
    finishTerminated(ctx.frame, ctx.pid, ctx.startedAtMs, ctx.expectedResetAt, ctx.firstSnapshot, snapshot, rounds)
  try {
    const outcome = await queryOnce(ctx.frame, ctx.entry)
    if (!outcome.ok) throw new Error(outcome.reason)
    const cur = outcome.snapshot
    // SIGTERM 落在查询在途（card-01-1）：响应返回后先复查终止标志，不再执行
    // 恢复判定与 recovered 写盘——终止语义优先于恢复语义。
    if (ctx.isTerminated()) finishTerminatedNow(cur)
    const signal = detectRecovery(baseline, cur)
    if (signal !== null) {
      log(`${CLI_MARKER_RECOVERED} signal=${signal}, 5h used ${cur.pct ?? '--'}%`)
      finish(ctx.frame.stateDir, buildResult(ctx.frame, ctx.pid, ctx.startedAtMs, {
        exitCode: 0,
        reason: 'recovered',
        signal,
        expectedResetAt: ctx.expectedResetAt,
        firstQuery: ctx.firstSnapshot,
        lastQuery: cur,
        polledRounds: rounds,
      }))
    }
    log(`round ${rounds}: 5h used ${cur.pct ?? '--'}%, reset in ${cur.resetSec ?? '--'}s — keep waiting`)
    return { baseline: cur, lastQuery: cur, failures: 0 }
  } catch (err) {
    const reason: WatchFetchFailureReason = err instanceof Error && isFailureFetchReason(err.message) ? err.message : 'network'
    const nextFailures = failures + 1
    log(`round ${rounds} query failed (${reason}), consecutive ${nextFailures}/${ctx.maxConsecutiveFailures}`)
    if (nextFailures >= ctx.maxConsecutiveFailures) {
      // SIGTERM 落在本轮失败查询在途（card-01-1 同款）：达到放弃阈值也不得改判
      // poll-failed——终止语义先于失败语义，与其余终态出口同一复查。
      if (ctx.isTerminated()) finishTerminatedNow(lastQuery ?? ctx.firstSnapshot)
      log(`consecutive ${ctx.maxConsecutiveFailures} failures — giving up (exit 4)`)
      finish(ctx.frame.stateDir, buildResult(ctx.frame, ctx.pid, ctx.startedAtMs, {
        exitCode: CLI_EXIT_POLL_FAILED,
        reason: 'poll-failed',
        expectedResetAt: ctx.expectedResetAt,
        firstQuery: ctx.firstSnapshot,
        lastQuery,
        polledRounds: rounds,
        failure: { reason, hint: FAILURE_HINTS[reason] },
      }))
    }
    return { baseline, lastQuery: lastQuery ?? ctx.firstSnapshot, failures: nextFailures }
  }
}

/** 轮询主循环（恢复信号 / 到点 / 终止 / 放弃四出口全在本段，恒以终态退出不返回）。 */
async function pollLoop(ctx: PollLoopContext): Promise<never> {
  let baseline = ctx.firstSnapshot
  let lastQuery: FiveHourSnapshot | null = ctx.firstSnapshot
  let failures = 0
  let rounds = 0
  for (;;) {
    if (ctx.isTerminated()) finishTerminated(ctx.frame, ctx.pid, ctx.startedAtMs, ctx.expectedResetAt, ctx.firstSnapshot, lastQuery, rounds)
    const deadline = pollDeadline(ctx)
    if (Date.now() >= deadline) finishDeadline(ctx.frame, ctx.pid, ctx.startedAtMs, ctx.expectedResetAt, ctx.firstSnapshot, lastQuery, rounds)
    await awaitNextWake(ctx.pollIntervalMs, deadline, ctx.resetDeadline, ctx.terminatedEdge)
    // stop 唤醒即刻收尾，不为凑整轮次多发一次查询
    if (ctx.isTerminated()) continue
    if (Date.now() >= deadline) finishDeadline(ctx.frame, ctx.pid, ctx.startedAtMs, ctx.expectedResetAt, ctx.firstSnapshot, lastQuery, rounds)
    rounds += 1
    const step = await runPollStep(ctx, baseline, lastQuery, rounds, failures)
    baseline = step.baseline
    lastQuery = step.lastQuery
    failures = step.failures
  }
}

async function main(): Promise<void> {
  const frame = await readFrame()
  if (frame === null) {
    process.stderr.write('[quota-watch] invalid or unreadable frame (exit 2)\n')
    process.exit(CLI_EXIT_BAD_FRAME)
  }
  // 注册表自建（对比二选定）：读帧里 dataDir 的 overlay（与 runtime 同一份文件、
  // 过同一个域 guard），调能力层同一个纯函数构建；overlay 畸形回退纯基线并 stderr
  // 告警（watch-registry 读侧出口注入）。fetcherId 不在注册表 = 帧不可执行：退出码 2
  // 且不写结果文件，stderr 写明 id（api.md 启动序列「取实现」行）。
  const registry = buildWatchRegistry(frame.dataDir, (message) => {
    process.stderr.write(`[quota-watch] ${message}\n`)
  })
  const entry = registry.get(frame.fetcherId)
  if (entry === null) {
    process.stderr.write(`[quota-watch] fetcherId not in registry: ${frame.fetcherId} (exit 2)\n`)
    process.exit(CLI_EXIT_BAD_FRAME)
  }
  // 启动时刻身份字段（card-07-6）：由扩展 arm 下发，结果文件与 watch.json 同值；
  // 直跑（探针/无帧字段）回落 CLI 启动时刻。
  const startedAtMs = typeof frame.startedAtMs === 'number' ? frame.startedAtMs : Date.now()
  // stateDir 兜底建目录：扩展装配面已建（arm.ts mkdirSync recursive），此处自防直跑
  // 场景缺失目录时首个终态出口 ENOENT 崩进意外失败分支；0700 权限位（card-09-1）。
  // 已存在目录不 chmod：只读目录必须让结果写失败走可操作错误回执（card-05-2）。
  mkdirSync(frame.stateDir, { recursive: true, mode: 0o700 })
  const pid = process.pid
  // 缺省值单源 quota-watch-constants（env 注入通道对直跑/无帧字段形态同样生效——
  // acceptance 公共约定「经入参帧或环境变量把轮询间隔与重置缓冲调到百毫秒级」）
  const pollIntervalMs = frame.pollIntervalMs ?? QUOTA_WATCH_POLL_INTERVAL_MS
  const resetBufferMs = frame.resetBufferMs ?? QUOTA_WATCH_RESET_BUFFER_MS
  const maxConsecutiveFailures = frame.maxConsecutiveFailures ?? QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES

  // 宿主死亡判据 = 标准输入流结束（对比四选定；不移植 zcode 心跳文件——扩展开周期
  // 定时器违反 ADR-0190）。读到帧后 stdin 保持打开；'end' 边沿转无宿主收尾。
  let hostless = false
  process.stdin.on('end', () => {
    if (hostless) return
    hostless = true
    log(`${CLI_MARKER_HOSTLESS} host pi process gone — continuing until min(expected reset + buffer, until)`)
  })

  // SIGTERM：扩展 stop 通道的终止信号 → 写结果（reason=terminated）以 0 退出（C6）。
  // 终止等待走事件边沿（race 唤醒轮询 sleep），不引入额外定时器。
  let terminated = false
  let notifyTerminated: (() => void) | null = null
  const terminatedEdge = new Promise<void>((resolve) => { notifyTerminated = resolve })
  process.on('SIGTERM', () => {
    terminated = true
    notifyTerminated?.()
  })
  const isTerminated = () => terminated

  // 首查
  const first = await runFirstQuery(frame, entry, pid, startedAtMs, isTerminated)

  // 首查在途收到 stop：终止优先于 no-window / 到点判定（此时 lastQuery 尚未产生）
  if (terminated) finishTerminated(frame, pid, startedAtMs, null, first.snapshot, null, 0)

  if (isNoWindowData(first.snapshot)) {
    finishNoWindow(frame, pid, startedAtMs, first.snapshot, 'no 5h window data for this plan (exit 5)')
  }

  // 预计重置点（首查得出的窗口重置时刻；缺省截止 = 重置点 + 缓冲，G2）
  const expectedResetAtMs = first.snapshot.resetSec !== null
    ? Date.now() + first.snapshot.resetSec * MS_PER_SEC
    : null
  const expectedResetAt = expectedResetAtMs !== null ? new Date(expectedResetAtMs).toISOString() : null
  log(`first query: 5h used ${first.snapshot.pct ?? '--'}%, reset in ${first.snapshot.resetSec ?? '--'}s${expectedResetAt !== null ? ` (at ${expectedResetAt})` : ''}`)
  // 重置窗口缺省截止（null = 无重置点：Number.POSITIVE_INFINITY 不约束唤醒窗）
  const resetDeadline = expectedResetAtMs !== null ? expectedResetAtMs + resetBufferMs : Number.POSITIVE_INFINITY

  // 缺省截止一次推导（显式 until 优先 / 重置点 + 缓冲；null = 无重置点且未给 until，
  // 无从守起 → 按 no-window 收尾，不允许无界等待——design.md 显式不做表）
  const defaultDeadlineMs = resolveDefaultDeadlineMs(frame.untilMs, expectedResetAtMs, resetBufferMs)
  if (defaultDeadlineMs === null) {
    finishNoWindow(frame, pid, startedAtMs, first.snapshot, 'no window reset time and no explicit deadline — nothing to wait for (exit 5)')
  }

  await pollLoop({
    frame,
    entry,
    pid,
    startedAtMs,
    expectedResetAt,
    firstSnapshot: first.snapshot,
    defaultDeadlineMs,
    resetDeadline,
    pollIntervalMs,
    maxConsecutiveFailures,
    hostless: () => hostless,
    isTerminated,
    terminatedEdge,
  })
}

main().catch((err) => {
  process.stderr.write(`[quota-watch] unexpected failure: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(CLI_EXIT_FIRST_QUERY_FAILED)
})
