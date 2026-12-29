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
 * buildQuotaFetcherRegistry 构建注册表，按 fetcherId 取实现；overlay 各畸形分因告警
 * 一行后回退纯基线；与本次读出的数据段归一化指纹（缺席/降级 = 缺席哨兵值，rr2-3）
 * 恒比对，不一致 = 帧不可执行（退出码 2 不写结果文件，rr-2——凭据按 arm 时刻解析、
 * 注册表按 CLI 时刻读取，两者不是同一版配置时凭据不得按未校验的配置发出；扩展侧分流
 * 「fetcher 配置可能已变化，请重新执行 /quota-wait」，重跑按新配置重新解析凭据）；
 * fetcherId 不在注册表 = 帧不可执行（退出码 2，不写结果文件）。
 *
 * 轮询循环在本进程内（ADR-0190 白名单外的定时器禁令只约束扩展进程；CLI 独立进程的
 * 等待循环是守望语义本体）。恢复信号 = 相对上一轮「额度变多」（pct-drop / used-drop /
 * reset-jump，zcode 参照实现同判据）；到点退出 = 显式截止或缺省窗口重置 + 缓冲。
 *
 * 退出码（api.md）：0 正常（recovered / deadline / terminated）；2 帧不可执行——四种
 * 成因各带机器可辨标记 `[quota-watch] exit2 cause=<cause>`（frame-rejected 带首个未过
 * 字段名 / fetcher-not-in-registry / state-dir-unavailable / fingerprint-mismatch，
 * 不写结果文件，rr-4）；3 首查失败；4 连续查询失败达到上限；5 无 5 小时窗口数据。
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// 构建期 import 能力层包（bundle-extensions.mjs 单文件构建全量 inline；TS 源码
// 形态仅供类型检查，运行形态恒为预构建产物）。跨树消费必须走包名 import（devDependencies
// 声明 @taiji/quota-fetchers workspace 链接解析；eslint 禁生产码相对路径跳出包根同守），
// 禁相对路径指源；能力层包零 runtime 依赖，pi 子树准入纯度由 C-ext-31 产物补扫 + 守望
// 静态扫描 cli-package-import 模式同守。
import { buildQuotaFetcherRegistry, setQuotaEngineWarnSink, type ProviderQuotaFetcher, type QuotaFetcherRegistry } from '@taiji/quota-fetchers'

import {
  CLI_EXIT_BAD_FRAME,
  CLI_EXIT_FIRST_QUERY_FAILED,
  CLI_EXIT_NO_WINDOW,
  CLI_EXIT_POLL_FAILED,
  CLI_MARKER_DEADLINE,
  CLI_MARKER_HOSTLESS,
  CLI_MARKER_RECOVERED,
  CLI_MARKER_SUMMARY,
  FRAME_POLL_INTERVAL_MIN_MS,
  MAX_TIMEOUT_MS,
  type FiveHourSnapshot,
  type WatchFailure,
  type WatchFrame,
  type WatchResultFile,
  describeFsWriteFailure,
  detectRecovery,
  fiveHourSnapshotOf,
  firstRejectedFrameField,
  isFailureFetchReason,
  isNoWindowData,
  isWatchFrame,
  pollBackoffWaitMs,
  resolveDefaultDeadlineMs,
  WATCH_FAILURE_HINT_MAX_CHARS,
  type WatchFetchFailureReason,
} from '../protocol.ts'
import {
  QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES,
  QUOTA_WATCH_POLL_INTERVAL_MS,
  QUOTA_WATCH_RESET_BUFFER_MS,
} from '../quota-watch-constants.ts'
import { SAFE_ECHO_MAX_CHARS, flattenSingleLine } from '../display-text.ts'
import { readOverlaySectionWithFingerprint } from '../watch-registry.ts'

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

/** 不可归类异常 hint 前缀（内部异常与网络/凭证等引擎归因在正文中可辨）。 */
const INTERNAL_HINT_PREFIX = '内部异常：'
/** 内部异常消息截断界：hint 总长留在 result.json guard 界 WATCH_FAILURE_HINT_MAX_CHARS 内。 */
const INTERNAL_HINT_MESSAGE_MAX_CHARS = WATCH_FAILURE_HINT_MAX_CHARS - INTERNAL_HINT_PREFIX.length

/**
 * 不可归类异常的失败 hint：真实异常消息单行化后并入 hint，落 result.json 随失败消息
 * 直达会话（deliver 读侧对 hint 再统一单行化 + 截断 + 脱敏后才进正文），引擎内部异常
 * 不再穿 FAILURE_HINTS.network 的网络排障指引误导排障。reason 位仍取九值词表（跨进程
 * 契约不扩值），'network' 在此仅表示「非引擎可归类」。
 */
function internalExceptionHint(thrownMessage: string): string {
  return `${INTERNAL_HINT_PREFIX}${flattenSingleLine(thrownMessage, INTERNAL_HINT_MESSAGE_MAX_CHARS)}`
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

/**
 * 等待出口（rr-3 定时器边界防御）：非有限/非正不进 setTimeout（不等待，即刻返回——
 * 忙度由等待计算单源 pollBackoffWaitMs 的地板与帧校验表收口）；上限钳到
 * MAX_TIMEOUT_MS——Node 对超上限定时器立即按 1ms 触发（忙轮询风暴的第二入口）。
 */
function sleep(ms: number): Promise<void> {
  const wait = Number.isFinite(ms) && ms > 0 ? Math.min(Math.ceil(ms), MAX_TIMEOUT_MS) : 0
  return new Promise((resolve) => setTimeout(resolve, wait))
}

/** 读取入参帧结论：frame = 过 guard 的帧（null = 非法）；rawLine = 原始首行
 * （流先于帧结束/空行 = null——诊断输出区分「读不到」与「解析/guard 拒绝」，rr-4）。 */
interface FrameReadOutcome {
  frame: WatchFrame | null
  rawLine: string | null
}

/** 读取入参帧（stdin 首行 JSON；流先于帧结束 / 解析失败 / guard 拒绝 = 非法帧）。 */
async function readFrame(): Promise<FrameReadOutcome> {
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
  if (line.trim() === '') return { frame: null, rawLine: null }
  try {
    const parsed: unknown = JSON.parse(line)
    return { frame: isWatchFrame(parsed) ? parsed : null, rawLine: line }
  } catch {
    return { frame: null, rawLine: line }
  }
}

/**
 * 退出码 2 的归因标记行（rr-4）：四种成因各带机器可辨的 `cause=` 位（frame-rejected
 * 附首个未过字段名；fingerprint-mismatch 见指纹比对段；fetcher-not-in-registry 见
 * 注册表段；state-dir-unavailable 见状态目录段）——扩展侧收口读 watch.log 尾行按
 * 标记分流会话消息，不再一律归因「fetcher 配置可能已变化」。
 */
function exit2Marker(cause: string, detail?: string): string {
  return `[quota-watch] exit2 cause=${cause}${detail !== undefined && detail !== '' ? ` field=${detail}` : ''}`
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
      // ENOENT = tmp 未创建（writeFileSync open 失败）或已随 rename 消失——清理的常态
      // 结果，静默（card-05-7：必然 ENOENT 不是新故障）；其余清理失败如实落 stderr，
      // 不掩盖原始写失败（原始 err 向上抛）
      if ((cleanupErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        process.stderr.write(`[quota-watch] result tmp cleanup skipped: ${describeFsWriteFailure(cleanupErr).reason}\n`)
      }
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

/** 首查失败终态出口（reason 失败 / 抛错两形态共用装配）。抛错形态 = 不可归类异常：
 * 真实消息并入 failure.hint（internalExceptionHint），不再套用词表排障指引。 */
function finishFirstQueryFailure(
  frame: WatchFrame,
  pid: number,
  startedAtMs: number,
  reason: WatchFetchFailureReason,
  thrownMessage: string | null,
): never {
  if (thrownMessage !== null) log(`first query threw: ${flattenSingleLine(thrownMessage)}`)
  else log(`first query failed (${reason}): ${FAILURE_HINTS[reason]}`)
  finish(frame.stateDir, buildResult(frame, pid, startedAtMs, {
    exitCode: CLI_EXIT_FIRST_QUERY_FAILED,
    reason: 'first-query-failed',
    expectedResetAt: null,
    firstQuery: null,
    lastQuery: null,
    polledRounds: 0,
    failure: { reason, hint: thrownMessage !== null ? internalExceptionHint(thrownMessage) : FAILURE_HINTS[reason] },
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
    // 抛错归因与轮询段同判据（isFailureFetchReason）：消息命中词表走对应 hint；否则按
    // 'network' 位收口，真实消息并入 hint（internalExceptionHint），不再给网络排障指引
    const message = err instanceof Error ? err.message : String(err)
    if (isFailureFetchReason(message)) {
      finishFirstQueryFailure(frame, pid, startedAtMs, message, null)
    } else {
      finishFirstQueryFailure(frame, pid, startedAtMs, 'network', message)
    }
  }
}

/** 轮询唤醒窗与睡眠（sleep 与 SIGTERM 边沿 race：stop 通道即刻唤醒，不盲等剩余 interval）。
 * 等待时长单源 pollBackoffWaitMs（card-06-1：重置点已过的非正等待抬到退避地板，忙轮询
 * 风暴不再复现；deadline 余量不足地板时按余量睡）。 */
async function awaitNextWake(
  pollIntervalMs: number,
  deadline: number,
  resetDeadline: number,
  terminatedEdge: Promise<void>,
): Promise<void> {
  const waitMs = pollBackoffWaitMs(pollIntervalMs, deadline, resetDeadline, Date.now())
  await Promise.race([sleep(waitMs), terminatedEdge])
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

/** 轮询查询失败段：失败归类（不可归类归 network）、连续失败累计；达上限按终止复查
 * 与 poll-failed 收口（finish 恒不返回）。返回沿用 baseline、lastQuery 回退与累计 failures。 */
function handlePollStepFailure(
  ctx: PollLoopContext,
  baseline: FiveHourSnapshot,
  lastQuery: FiveHourSnapshot | null,
  rounds: number,
  failures: number,
  err: unknown,
): { baseline: FiveHourSnapshot; lastQuery: FiveHourSnapshot; failures: number } {
  const finishTerminatedNow = (snapshot: FiveHourSnapshot): never =>
    finishTerminated(ctx.frame, ctx.pid, ctx.startedAtMs, ctx.expectedResetAt, ctx.firstSnapshot, snapshot, rounds)
  const message = err instanceof Error ? err.message : String(err)
  const classified = isFailureFetchReason(message)
  const reason: WatchFetchFailureReason = classified ? message : 'network'
  const nextFailures = failures + 1
  log(`round ${rounds} query failed (${reason}), consecutive ${nextFailures}/${ctx.maxConsecutiveFailures}`)
  // 不可归类异常的原始消息落 watch.log 一行，并在放弃时并入 failure.hint——
  // 引擎内部异常不穿 FAILURE_HINTS.network 的网络排障指引误导排障
  if (!classified) log(`round ${rounds} threw: ${flattenSingleLine(message)}`)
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
      failure: { reason, hint: classified ? FAILURE_HINTS[reason] : internalExceptionHint(message) },
    }))
  }
  return { baseline, lastQuery: lastQuery ?? ctx.firstSnapshot, failures: nextFailures }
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
    return handlePollStepFailure(ctx, baseline, lastQuery, rounds, failures, err)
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

/** frame 拒收归因（rr-4）：流先于帧结束/空行 = 'stream'；JSON 解析失败 = 'json'；
 * guard 拒绝 = 规格表首个未过字段。 */
function resolveFrameRejectionField(rawLine: string | null): string {
  if (rawLine === null) return 'stream'
  try {
    return firstRejectedFrameField(JSON.parse(rawLine)) ?? 'unknown'
  } catch {
    return 'json'
  }
}

/**
 * 帧可执行校验（不可执行 = stderr 分因一行 + exit 2，不写结果文件）：
 * - 指纹不一致（rr-2 / card-01-2 / card-05-3 / card-08-1）：overlay 在 arm 之后被改写
 *   （runtime 热刷新窗口）或此刻损坏——帧里的凭据按 arm 时刻的配置解析，与本次读出的
 *   注册表不是同一版，不得照常发出。扩展侧按退出码 2 分流「fetcher 配置可能已变化，
 *   请重新执行 /quota-wait」。比对恒执行（rr2-3）：arm 时刻缺席/畸形的帧带缺席哨兵值，
 *   与 CLI 时刻任何不同读结论（含缺席 vs 有效、有效 vs 缺席、缺字段）都判不一致——
 *   缺口只堵一半时凭据仍会按未经 arm 校验的配置外发。
 * - fetcherId 不在注册表：stderr 写明 id（单行化——回显字段不破 watch.log 行结构，
 *   card-04-4）。
 */
function requireRegistryEntry(frame: WatchFrame, registry: QuotaFetcherRegistry, fingerprint: string): ProviderQuotaFetcher {
  if (frame.overlayFingerprint !== fingerprint) {
    process.stderr.write(`${exit2Marker('fingerprint-mismatch')} overlay changed between arm and CLI start — re-run /quota-wait (exit 2)\n`)
    process.exit(CLI_EXIT_BAD_FRAME)
  }
  const entry = registry.get(frame.fetcherId)
  if (entry === null) {
    process.stderr.write(`${exit2Marker('fetcher-not-in-registry')} fetcherId not in registry: ${flattenSingleLine(frame.fetcherId, SAFE_ECHO_MAX_CHARS)} (exit 2)\n`)
    process.exit(CLI_EXIT_BAD_FRAME)
  }
  return entry
}

/**
 * stateDir 兜底建目录：扩展装配面已建（arm.ts mkdirSync recursive），此处自防直跑
 * 场景缺失目录时首个终态出口 ENOENT 崩进意外失败分支；0700 权限位（card-09-1）。
 * 已存在目录不 chmod：只读目录必须让结果写失败走可操作错误回执（card-05-2）。
 * 路径被非常规文件占用 = 状态目录不可用：干净分因一行（card-05-7，不再裸栈）+ 按
 * 帧不可执行退出（2，不写结果文件——stateDir 来自帧，帧所指目录建不了 = 不可执行）。
 */
function ensureStateDir(stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  } catch (err) {
    const detail = describeFsWriteFailure(err)
    process.stderr.write(`${exit2Marker('state-dir-unavailable')} watch state dir unavailable (${detail.reason}): ${flattenSingleLine(stateDir, SAFE_ECHO_MAX_CHARS)} — ${detail.recovery}\n`)
    process.exit(CLI_EXIT_BAD_FRAME)
  }
}

/** 运行参数推导（缺省值单源 quota-watch-constants；env 注入通道对直跑/无帧字段形态
 * 同样生效——acceptance 公共约定「真机探针经入参帧或环境变量注入运行参数」。轮询
 * 间隔有 1000 毫秒地板，card-06-2 / rr-3：帧值/env 缺省都按 FRAME_POLL_INTERVAL_MIN_MS
 * 地板钳制——0/亚秒小数间隔不再进调度算术，实际轮询间隔不低于 1s）。 */
function resolvePollParams(frame: WatchFrame): { pollIntervalMs: number; resetBufferMs: number; maxConsecutiveFailures: number } {
  return {
    pollIntervalMs: Math.max(FRAME_POLL_INTERVAL_MIN_MS, frame.pollIntervalMs ?? QUOTA_WATCH_POLL_INTERVAL_MS),
    resetBufferMs: frame.resetBufferMs ?? QUOTA_WATCH_RESET_BUFFER_MS,
    maxConsecutiveFailures: frame.maxConsecutiveFailures ?? QUOTA_WATCH_MAX_CONSECUTIVE_FAILURES,
  }
}

/**
 * 宿主死亡判据 = 标准输入流结束（对比四选定；不移植 zcode 心跳文件——扩展开周期
 * 定时器违反 ADR-0190）。读到帧后 stdin 保持打开；'end' 边沿转无宿主收尾。
 * SIGTERM：扩展 stop 通道的终止信号 → 写结果（reason=terminated）以 0 退出（C6）。
 * 终止等待走事件边沿（race 唤醒轮询 sleep），不引入额外定时器。
 */
function setupHostTermEdges(): { hostless: () => boolean; isTerminated: () => boolean; terminatedEdge: Promise<void> } {
  let hostless = false
  process.stdin.on('end', () => {
    if (hostless) return
    hostless = true
    log(`${CLI_MARKER_HOSTLESS} host pi process gone — continuing until min(expected reset + buffer, until)`)
  })
  let terminated = false
  let notifyTerminated: (() => void) | null = null
  const terminatedEdge = new Promise<void>((resolve) => { notifyTerminated = resolve })
  process.on('SIGTERM', () => {
    terminated = true
    notifyTerminated?.()
  })
  return { hostless: () => hostless, isTerminated: () => terminated, terminatedEdge }
}

/** 重置窗口投影（首查得出的窗口重置时刻；G2 缺省截止 = 重置点 + 缓冲；
 * null = 无重置点：Number.POSITIVE_INFINITY 不约束唤醒窗）。 */
function computeResetExpectations(snapshot: FiveHourSnapshot, resetBufferMs: number): { expectedResetAtMs: number | null; expectedResetAt: string | null; resetDeadline: number } {
  const expectedResetAtMs = snapshot.resetSec !== null
    ? Date.now() + snapshot.resetSec * MS_PER_SEC
    : null
  const expectedResetAt = expectedResetAtMs !== null ? new Date(expectedResetAtMs).toISOString() : null
  const resetDeadline = expectedResetAtMs !== null ? expectedResetAtMs + resetBufferMs : Number.POSITIVE_INFINITY
  return { expectedResetAtMs, expectedResetAt, resetDeadline }
}

async function main(): Promise<void> {
  const { frame, rawLine } = await readFrame()
  if (frame === null) {
    // frame-rejected 归因带首个未过字段名（rr-4）。回显经单行化防日志行结构破坏（card-04-4）。
    const field = resolveFrameRejectionField(rawLine)
    process.stderr.write(`${exit2Marker('frame-rejected', field)} invalid or unreadable frame (exit 2)\n`)
    process.exit(CLI_EXIT_BAD_FRAME)
  }
  // 注册表自建（对比二选定）：读帧里 dataDir 的 overlay（与 runtime 同一份文件、
  // 过同一个域 guard），调能力层同一个纯函数构建；overlay 畸形按分因告警一行并回退
  // 纯基线（watch-registry 读侧出口注入）。
  const registryWarn = (message: string): void => {
    process.stderr.write(`[quota-watch] ${message}\n`)
  }
  const { section, fingerprint } = readOverlaySectionWithFingerprint(frame.dataDir, registryWarn)
  const registry = buildQuotaFetcherRegistry(section)
  const entry = requireRegistryEntry(frame, registry, fingerprint)
  // 启动时刻身份字段（card-07-6）：由扩展 arm 下发，结果文件与 watch.json 同值；
  // 直跑（探针/无帧字段）回落 CLI 启动时刻。
  const startedAtMs = typeof frame.startedAtMs === 'number' ? frame.startedAtMs : Date.now()
  ensureStateDir(frame.stateDir)
  const pid = process.pid
  const { pollIntervalMs, resetBufferMs, maxConsecutiveFailures } = resolvePollParams(frame)
  const { hostless, isTerminated, terminatedEdge } = setupHostTermEdges()

  // 首查
  const first = await runFirstQuery(frame, entry, pid, startedAtMs, isTerminated)

  // 首查在途收到 stop：终止优先于 no-window / 到点判定（此时 lastQuery 尚未产生）
  if (isTerminated()) finishTerminated(frame, pid, startedAtMs, null, first.snapshot, null, 0)

  if (isNoWindowData(first.snapshot)) {
    finishNoWindow(frame, pid, startedAtMs, first.snapshot, 'no 5h window data for this plan (exit 5)')
  }

  const { expectedResetAtMs, expectedResetAt, resetDeadline } = computeResetExpectations(first.snapshot, resetBufferMs)
  log(`first query: 5h used ${first.snapshot.pct ?? '--'}%, reset in ${first.snapshot.resetSec ?? '--'}s${expectedResetAt !== null ? ` (at ${expectedResetAt})` : ''}`)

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
    hostless,
    isTerminated,
    terminatedEdge,
  })
}

main().catch((err) => {
  process.stderr.write(`[quota-watch] unexpected failure: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(CLI_EXIT_FIRST_QUERY_FAILED)
})
