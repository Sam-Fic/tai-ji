/**
 * 守望协议单源（扩展写侧 ↔ CLI 读侧共用；字段与退出码 SSOT = 任务 api.md「守望 CLI
 * 的参数契约」「存储」节，不自造字段）。
 *
 * 零依赖约束：本模块被 CLI 入口（src/quota-watch/cli/，esbuild 单文件产物）与扩展
 * 生产码共同 import——纯类型与纯函数，禁止任何 pi / runtime 运行时依赖。唯一的例外
 * 登记：quota-watch-constants（rr-17 把 1000 毫秒地板并成单源的落点）只含常量与
 * env 注入读，随 esbuild 内联，不引入 pi / runtime 运行时依赖。跨进程
 * 词表类型（QuotaAuthKind / QuotaFetchFailureReason / QuotaWindow）在本地以同字面量
 * 联合声明（SSOT 仍是 shared quota-types.ts；pi 子树禁裸根 import '@taiji/shared'
 * ——C-ext-31 源码级机检，故不 re-export 而是窄面镜像，词表漂移由
 * src/__tests__/quota-watch-protocol-parity.test.ts 与 shared 权威词表的字面量相等
 * parity 测试兜住）。
 */

import { POLL_INTERVAL_FLOOR_MS } from './quota-watch-constants.ts'

// ── shared 词表的跨进程窄面（字面量与 shared quota-types.ts 同表） ─────────

/** fetcher 接受的凭证形态（shared QuotaAuthKind 同表）。 */
export type WatchAuthKind = 'api-key' | 'oauth' | 'cookie'

/** 查询失败原因词表（shared QuotaFetchFailureReason 同表九值）。 */
export type WatchFetchFailureReason =
  | 'unauthorized'
  | 'network'
  | 'no-subscription'
  | 'parse'
  | 'not_configured'
  | 'no-credential'
  | 'credential-unavailable'
  | 'credential-unsupported'
  | 'cookie-invalid-format'

/** 失败原因逐值表（与上方联合同表；词表守卫从这里派生，防两处漂移）。 */
const FETCH_FAILURE_REASONS: readonly WatchFetchFailureReason[] = [
  'unauthorized',
  'network',
  'no-subscription',
  'parse',
  'not_configured',
  'no-credential',
  'credential-unavailable',
  'credential-unsupported',
  'cookie-invalid-format',
]

/** 错误通道携带 reason 串的判别（queryOnce 失败以 Error(reason) 上抛的约定）。 */
export function isFailureFetchReason(message: string): message is WatchFetchFailureReason {
  return (FETCH_FAILURE_REASONS as readonly string[]).includes(message)
}

/** 额度窗口窄面（shared QuotaWindow 字段全集的只读投影；数值形态由引擎 guard 保证）。 */
export interface WatchWindowView { // oe-exempt:20261207:framework:shared QuotaWindow 跨进程窄面，单实现为设计终态
  pct: number | null
  used?: number | null
  limit?: number | null
  unit?: 'requests' | 'tokens' | 'credits' | null
  resetSec: number | null
}

// ── 结构版本 ─────────────────────────────────────────────────────────────

/** 结构版本（watch.json / result.json / 入参帧同一代际；版本不符按「无守望」处理）。
 * 对外出口是三个带代际名的派生常量（FRAME/STATE/RESULT），本名不导出。 */
const WATCH_PROTOCOL_VERSION = 1

/** 入参帧版本（恒 1）。 */
export const FRAME_VERSION = WATCH_PROTOCOL_VERSION

/** watch.json 结构版本。 */
export const WATCH_STATE_VERSION = WATCH_PROTOCOL_VERSION

/** result.json 结构版本。 */
export const WATCH_RESULT_VERSION = WATCH_PROTOCOL_VERSION

/** 守望 CLI 入参帧（api.md「守望 CLI 的入参帧」表；扩展经 stdin 首行 JSON 下发）。
 * fetcherId + dataDir 形态（watch-registry 枝，design.md 对比二选定）：帧只带 id 与
 * 数据根，「怎么查」由 CLI 读盘上同一份 overlay 过域 guard 后按 id 查注册表——
 * 声明式与手写同一条查询路径；旧形态（fetcher 为配置对象）的帧被 guard 拒绝。 */
export interface WatchFrame { // oe-exempt:20261207:framework:跨进程帧契约（扩展写侧 ↔ CLI 读侧共用），单实现为设计终态
  version: typeof FRAME_VERSION
  sessionId: string
  providerId: string
  /** fetcher 在注册表里的 id（非空字符串；不在注册表 = 退出码 2 不写结果文件）。 */
  fetcherId: string
  /** taiji 数据根目录：CLI 用它定位 overlay 文件（与 runtime 读同一份）。 */
  dataDir: string
  credential: string
  authKind: WatchAuthKind
  params?: Record<string, string>
  stateDir: string
  /** 守望启动时刻（watch.json 与 result.json 的身份依据同值；直跑缺省取 CLI 启动时刻）。 */
  startedAtMs?: number
  untilMs?: number
  pollIntervalMs?: number
  resetBufferMs?: number
  maxConsecutiveFailures?: number
  requestTimeoutMs?: number
  /** overlay 指纹（恒 16 位小写 hex：arm 时刻健康读 = 数据段归一化指纹，缺席/畸形/
   * 形状被拒 = 缺席哨兵值）。CLI 读 overlay 后恒比对：任何不一致（含缺席 vs 有效、
   * 有效 vs 缺席、字段缺失）按帧不可执行处理（退出码 2 不写结果文件，rr-2——帧里的
   * 凭据按 arm 时刻配置解析，与 CLI 读到的注册表不是同一版时不得照常发出；rr2-3：
   * 单向比对会漏掉 arm 时刻读不到有效 overlay 的转移）。guard 对 undefined 的豁免
   * 仅供旧帧兼容判定，arm 产出的帧恒带该字段。
   * card-01-2 / card-05-3 / card-08-1。 */
  overlayFingerprint?: string
}

/** 非空字符串判定（guard 规格表共用原子）。 */
function isNonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v !== ''
}

// ── 帧字段上界与轮询地板（card-06-5 / card-06-2 / card-06-1） ─────────────

/** 帧字符串字段长度上界（card-06-5）：fetcherId / providerId 与命令文法
 * PROVIDER_ID_MAX_LENGTH（command.ts）同值 128——parity 由 arm 单测锁定；路径字段
 * 1024；sessionId 256；authKind 词表三值（api-key / oauth / cookie，最长 api-key
 * 7 字符）上界取 16 富余。凭据字段不设长度上界（rr-4：card-06-5 只要求 fetcherId
 * 与 dataDir 上界；8193 字符的合法长 Cookie 被拒 = 功能回退，凭据体积由帧经 stdin
 * 单发管道传递本身有界）。 */
export const FRAME_FETCHER_ID_MAX_CHARS = 128
export const FRAME_PROVIDER_ID_MAX_CHARS = 128
export const FRAME_SESSION_ID_MAX_CHARS = 256
export const FRAME_PATH_MAX_CHARS = 1024
export const FRAME_AUTH_KIND_MAX_CHARS = 16
/** 帧 params 上界（rr2-12，取能容纳现网合法用例的最小宽松值）：键数 16（workspaceUrl
 * 与 headerFroms 参数键的现实用量远低于此）、键名 128（与 providerId 同界）、值必须
 * 是字符串且 ≤4096（值经 headerFroms 直进请求头，URL 形态富余量）。 */
export const FRAME_PARAMS_MAX_ENTRIES = 16
export const FRAME_PARAMS_KEY_MAX_CHARS = 128
export const FRAME_PARAMS_VALUE_MAX_CHARS = 4096
/** overlay 指纹长度（sha256 hex 前 16 位）。 */
export const FRAME_OVERLAY_FINGERPRINT_CHARS = 16
/** 轮询间隔地板 ms（card-06-2）：guard 拒非正整数畸形（0/负/小数/字符串不进调度
 * 算术）；正整数亚秒帧由 CLI 消费面按本值钳制——帧值有效，实际轮询间隔不低于地板。
 * 单源 = quota-watch-constants.POLL_INTERVAL_FLOOR_MS（rr-17 三份 1000ms 常量并一）。 */
export const FRAME_POLL_INTERVAL_MIN_MS = POLL_INTERVAL_FLOOR_MS
/** 轮询间隔上界 ms（rr-3）：合法正整数可以大到 1e12——等待毫秒超 setTimeout 32 位
 * 上限时 Node 立即按 1ms 触发（实证 714 次/s 带凭据请求风暴），帧值一并钳进有效窗。 */
export const FRAME_POLL_INTERVAL_MAX_MS = 3_600_000
/** 重置缓冲上界 ms（rr-3）：畸形值（"abc"/{}）此前不在帧校验表，resetDeadline 变
 * NaN 直达 setTimeout（Node 按 1ms 触发——每秒 700+ 次带凭据请求）。 */
export const FRAME_RESET_BUFFER_MAX_MS = 3_600_000
/** 连续失败放弃阈值上界（rr-3）：正整数形态校验（非整数/字符串不进放弃判定）。 */
export const FRAME_MAX_CONSECUTIVE_FAILURES_MAX = 100
/** 单请求超时上界 ms（rr-3）：有限正数形态校验。 */
export const FRAME_REQUEST_TIMEOUT_MAX_MS = 300_000
/** Node setTimeout 32 位上限（ORDER_MAX 同值先例：packages/core content-slot-registry）：
 * 等待毫秒超过该值被立即按 1ms 触发（忙轮询风暴的第二入口——rr-3 C3 用例；等待计算
 * 产出钳到该值以下）。 */
export const MAX_TIMEOUT_MS = 2147483647

/** 上界非空字符串判定工厂（guard 规格表共用；typeof 内联收窄——isNonEmptyString 不做类型谓词）。 */
function isBoundedNonEmptyString(maxChars: number): (v: unknown) => boolean {
  return (v: unknown) => typeof v === 'string' && v !== '' && v.length <= maxChars
}

/** overlay 指纹规格：16 位小写 hex（sha256 前缀；undefined 豁免——可选字段不破必填面）。 */
function isOverlayFingerprintValue(v: unknown): boolean {
  return v === undefined
    || (typeof v === 'string' && v.length === FRAME_OVERLAY_FINGERPRINT_CHARS && /^[0-9a-f]{16}$/.test(v))
}

/**
 * params 规格（rr2-12 入表）：缺省豁免；否则须为普通对象（数组/null/标量拒绝），
 * 键数与键名长度有界、值全为有界字符串——值经声明式 headerFroms 直进请求头，非
 * 字符串值此前被串成 '[object Object]'/'a,b' 发出（手改配置的漂移伪装成远端行为，
 * opendesign 的 params.workspaceUrl=123 则伪装成「响应解析失败」）。
 */
function isFrameParamsValue(v: unknown): boolean {
  if (v === undefined) return true
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const entries = Object.entries(v as Record<string, unknown>)
  if (entries.length > FRAME_PARAMS_MAX_ENTRIES) return false
  return entries.every(([key, value]) =>
    key.length <= FRAME_PARAMS_KEY_MAX_CHARS
    && typeof value === 'string'
    && value.length <= FRAME_PARAMS_VALUE_MAX_CHARS)
}

/**
 * 下次唤醒等待毫秒（纯函数；CLI awaitNextWake 单点消费，card-06-1；等待时长计算的
 * 唯一出口——rr-3 收敛点）。基线 = min(interval, 到 deadline 余量, 到 resetDeadline
 * 余量)；基线非正（重置点已过）时抬到地板——每圈查询间隔不低于 1s；deadline 余量
 * 不足地板时按余量睡（到点判定不漂移）。
 *
 * 输出不变量（rr-3）：任何路径产出的值都是有限正整数，≥ 地板（轮询驱动）、≤ 到
 * deadline 的剩余量、≤ MAX_TIMEOUT_MS（setTimeout 32 位上限——超出被 Node 立即按
 * 1ms 触发的忙轮询第二入口）。输入防御：非有限 deadline/resetDeadline 按「不约束」
 * 收敛（畸形帧字段残留的 NaN 不进算术）；非有限/非正的产出防御回落地板，非正数
 * 不进 setTimeout。
 */
export function pollBackoffWaitMs(pollIntervalMs: number, deadline: number, resetDeadline: number, now: number): number {
  const interval = Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? pollIntervalMs : FRAME_POLL_INTERVAL_MIN_MS
  const unconstrainedIfNotFinite = (v: number): number => (Number.isFinite(v) ? v : Number.POSITIVE_INFINITY)
  const toDeadline = unconstrainedIfNotFinite(deadline) - now
  const baseline = Math.min(interval, toDeadline, unconstrainedIfNotFinite(resetDeadline) - now)
  const wait = Math.max(baseline, FRAME_POLL_INTERVAL_MIN_MS)
  const capped = Math.min(
    wait,
    Number.isFinite(toDeadline) && toDeadline > 0 ? toDeadline : MAX_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  )
  return Number.isFinite(capped) && capped > 0 ? Math.ceil(capped) : FRAME_POLL_INTERVAL_MIN_MS
}

/** 字段规格表判定（key → check 逐项过；guard 主循环单点）。 */
function fieldsPass(obj: Record<string, unknown>, checks: ReadonlyArray<readonly [string, (v: unknown) => boolean]>): boolean {
  return checks.every(([key, check]) => check(obj[key]))
}

/** 顶层字段规格（frame guard；optional 字段的 undefined 豁免折进 check 闭包）。
 * fetcherId / dataDir 必为非空字符串——缺任一、或仍是旧形态（fetcher 配置对象）的帧
 * 一律拒绝（退出码 2，不写结果文件；W11 锁定）。card-06-2：untilMs 须正有限数（拒
 * 字符串/负数/Infinity）；pollIntervalMs 须正整数（拒 0/负/小数/字符串）。card-06-5：
 * 字符串字段带上界。rr-3：四个数值字段全数入表——resetBufferMs 有限数且 ≥0 ≤ 上界、
 * maxConsecutiveFailures 正整数 ≤ 上界、requestTimeoutMs 有限正数 ≤ 上界、
 * pollIntervalMs 加上界（NaN/越界值不进等待时长计算与放弃判定）。rr2-12：params
 * 入表（普通对象、键数/键长有界、值全为有界字符串）。 */
const FRAME_FIELD_CHECKS: ReadonlyArray<readonly [string, (v: unknown) => boolean]> = [
  ['sessionId', isBoundedNonEmptyString(FRAME_SESSION_ID_MAX_CHARS)],
  ['providerId', isBoundedNonEmptyString(FRAME_PROVIDER_ID_MAX_CHARS)],
  ['fetcherId', isBoundedNonEmptyString(FRAME_FETCHER_ID_MAX_CHARS)],
  ['dataDir', isBoundedNonEmptyString(FRAME_PATH_MAX_CHARS)],
  ['stateDir', isBoundedNonEmptyString(FRAME_PATH_MAX_CHARS)],
  ['credential', isNonEmptyString],
  ['authKind', (v) => typeof v === 'string' && v.length <= FRAME_AUTH_KIND_MAX_CHARS],
  ['params', isFrameParamsValue],
  ['startedAtMs', (v) => v === undefined || isFiniteNumber(v)],
  ['untilMs', (v: unknown) => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v > 0)],
  ['pollIntervalMs', (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) > 0 && (v as number) <= FRAME_POLL_INTERVAL_MAX_MS)],
  ['resetBufferMs', (v: unknown) => v === undefined || (isFiniteNumber(v) && (v as number) >= 0 && (v as number) <= FRAME_RESET_BUFFER_MAX_MS)],
  ['maxConsecutiveFailures', (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) > 0 && (v as number) <= FRAME_MAX_CONSECUTIVE_FAILURES_MAX)],
  ['requestTimeoutMs', (v: unknown) => v === undefined || (isFiniteNumber(v) && (v as number) > 0 && (v as number) <= FRAME_REQUEST_TIMEOUT_MAX_MS)],
  ['overlayFingerprint', isOverlayFingerprintValue],
]

/** 逐字段入参帧 guard（畸形帧 = 退出码 2，不写结果文件）。 */
export function isWatchFrame(v: unknown): v is WatchFrame {
  if (typeof v !== 'object' || v === null) return false
  const f = v as Record<string, unknown>
  if (f['version'] !== FRAME_VERSION) return false
  return fieldsPass(f, FRAME_FIELD_CHECKS)
}

/** 首个未通过帧校验的字段名（rr-4 诊断输出：退出码 2 的 frame-rejected 归因带上
 * 字段名——重跑必然同样失败，用户需要知道哪个字段越界）。整帧不可解析 / 版本不符
 * 返回 'frame' / 'version'；guard 全过返回 null。与 isWatchFrame 共用同一规格表。 */
export function firstRejectedFrameField(v: unknown): string | null {
  if (typeof v !== 'object' || v === null) return 'frame'
  const f = v as Record<string, unknown>
  if (f['version'] !== FRAME_VERSION) return 'version'
  const failed = FRAME_FIELD_CHECKS.find(([key, check]) => !check(f[key]))
  return failed === undefined ? null : failed[0]
}

/** 数值入窗钳制（rr-3 帧装配侧）：env 注入值与缺省值一律钳进帧校验窗——非有限值
 * 回落窗下界，保证 arm 产出的帧恒过 guard（与 CLI 消费面的地板钳制同口径）。 */
export function clampToRange(v: number, min: number, max: number): number {
  const finite = Number.isFinite(v) ? v : min
  return Math.min(Math.max(finite, min), max)
}

// ── 结果文件（result.json；唯一写方 = CLI） ──────────────────────────────

/** 结束原因词表（api.md result.json reason 字段 + 投递侧 no-result）。 */
export type WatchFinishReason =
  | 'recovered'
  | 'deadline'
  | 'terminated'
  | 'first-query-failed'
  | 'poll-failed'
  | 'no-window'
  /** 投递侧合成：进程无结果结束（状态机 failed 分支，非 CLI 产物）。 */
  | 'no-result'

/** CLI 产物会出现的结束原因（no-result 只由扩展侧合成，不在 CLI 词表）。 */
export function isCliFinishReason(v: unknown): v is Exclude<WatchFinishReason, 'no-result'> {
  return (
    v === 'recovered' || v === 'deadline' || v === 'terminated'
    || v === 'first-query-failed' || v === 'poll-failed' || v === 'no-window'
  )
}

/** 提前恢复命中的信号词表（与轮询判定三信号一一对应）。 */
export type RecoverySignal = 'pct-drop' | 'used-drop' | 'reset-jump'

/** 窗口判定快照（fiveHour 投影；判定与结果文件共用形态）。 */
export interface FiveHourSnapshot { // oe-exempt:20261207:framework:结果文件字段契约，单实现为设计终态
  pct: number | null
  used: number | null
  resetSec: number | null
}

/** 失败段（result.json failure 字段；reason 取额度引擎失败原因词表）。 */
export interface WatchFailure { // oe-exempt:20261207:framework:结果文件字段契约，单实现为设计终态
  reason: WatchFetchFailureReason
  hint: string
}

/** result.json（api.md「存储」节字段表，逐字段）。 */
export interface WatchResultFile { // oe-exempt:20261207:framework:结果文件契约（CLI 写侧 ↔ 扩展读侧），单实现为设计终态
  version: typeof WATCH_RESULT_VERSION
  sessionId: string
  providerId: string
  pid: number
  startedAtMs: number
  finishedAtMs: number
  exitCode: number
  reason: Exclude<WatchFinishReason, 'no-result'>
  signal?: RecoverySignal
  untilMs: number | null
  expectedResetAt: string | null
  firstQuery: FiveHourSnapshot | null
  lastQuery: FiveHourSnapshot | null
  polledRounds: number
  failure?: WatchFailure
}

/** 有限数值判定（JSON 里的 NaN/Infinity 都是非法盘上形态）。 */
function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** 有限整数判定（Number.isInteger 天然拒绝 NaN/Infinity/非 number）。 */
function isFiniteInteger(v: unknown): boolean {
  return Number.isInteger(v)
}

/** 非负有限整数判定（pid / polledRounds 共用）。 */
function isFiniteIntNonNegative(v: unknown): boolean {
  return Number.isInteger(v) && (v as number) >= 0
}

/** 控制字符判定（hint / expectedResetAt 的单行文本校验共用字符类）。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/** expectedResetAt 最大字符数（ISO 时刻串富余量；投递展示位截断与 guard 同界）。 */
export const EXPECTED_RESET_AT_MAX_CHARS = 64
/** 失败 hint 最大字符数（CLI 装配侧即受此界；投递展示位另按更紧值截断）。 */
export const WATCH_FAILURE_HINT_MAX_CHARS = 1000

/** expectedResetAt 规格：null 豁免；字符串 ≤EXPECTED_RESET_AT_MAX_CHARS 且无控制字符。 */
function isExpectedResetAt(v: unknown): boolean {
  if (v === null) return true
  return typeof v === 'string' && v.length <= EXPECTED_RESET_AT_MAX_CHARS && !CONTROL_CHARS.test(v)
}

/** 五小时窗口快照 guard（result.json 内层字段逐字段校验——card-04-2）。 */
export function isWatchFiveHourSnapshotValue(v: unknown): v is FiveHourSnapshot {
  if (typeof v !== 'object' || v === null) return false
  const s = v as Record<string, unknown>
  for (const key of ['pct', 'used', 'resetSec'] as const) {
    if (s[key] !== null && !isFiniteNumber(s[key])) return false
  }
  return true
}

/** 失败段 guard（reason 取引擎词表；hint 必须是单行文本）。 */
function isWatchFailureValue(v: unknown): v is WatchFailure {
  if (typeof v !== 'object' || v === null) return false
  const f = v as Record<string, unknown>
  if (typeof f['reason'] !== 'string' || !isFailureFetchReason(f['reason'])) return false
  if (typeof f['hint'] !== 'string' || f['hint'].length === 0 || f['hint'].length > WATCH_FAILURE_HINT_MAX_CHARS) return false
  return !CONTROL_CHARS.test(f['hint'])
}

/** 恢复信号 guard。 */
function isRecoverySignalValue(v: unknown): v is RecoverySignal {
  return v === 'pct-drop' || v === 'used-drop' || v === 'reset-jump'
}

/** result.json 顶层字段规格（optional 字段的 undefined 豁免、nullable 字段的 null
 * 豁免折进各自 check 闭包——表项自包含，guard 主循环无逐字段分支）。 */
const RESULT_FIELD_CHECKS: ReadonlyArray<readonly [string, (v: unknown) => boolean]> = [
  ['sessionId', isNonEmptyString],
  ['providerId', isNonEmptyString],
  ['pid', isFiniteIntNonNegative],
  ['startedAtMs', isFiniteNumber],
  ['finishedAtMs', isFiniteNumber],
  ['exitCode', isFiniteInteger],
  ['reason', isCliFinishReason],
  ['signal', (v) => v === undefined || isRecoverySignalValue(v)],
  ['untilMs', (v) => v === null || isFiniteNumber(v)],
  ['expectedResetAt', isExpectedResetAt],
  ['polledRounds', isFiniteIntNonNegative],
  ['firstQuery', (v) => v === null || isWatchFiveHourSnapshotValue(v)],
  ['lastQuery', (v) => v === null || isWatchFiveHourSnapshotValue(v)],
  ['failure', (v) => v === undefined || isWatchFailureValue(v)],
]

/**
 * result.json guard（对账读侧防恶意/损坏盘上形态）：顶层类型之外逐字段校验内层
 * 结构（card-04-2）——lastQuery / firstQuery / failure / expectedResetAt 任一畸形
 * 即整份结果按「无结果文件」处理，畸形文本没有机会进入消息正文。
 */
export function isWatchResultFile(v: unknown): v is WatchResultFile {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Record<string, unknown>
  if (r['version'] !== WATCH_RESULT_VERSION) return false
  return fieldsPass(r, RESULT_FIELD_CHECKS)
}

// ── 状态文件（watch.json；唯一写方 = 扩展） ─────────────────────────────

/** 守望状态词表（design.md「守望状态机」；后三个是终态）。 */
export type WatchStatus = 'running' | 'finished' | 'stopped' | 'failed'

/** 守望对象来源词表（watch.json target.kind；路由两态带 routeId 与 memberRef）。 */
export type WatchTargetKind = 'explicit' | 'current-model' | 'route-live' | 'route-primary'

/** 守望对象来源（路由来源带 routeId 与 memberRef）。 */
export interface WatchTarget { // oe-exempt:20261207:framework:状态文件字段契约，单实现为设计终态
  kind: WatchTargetKind
  routeId?: string
  memberRef?: string
}

/** watch.json（api.md「存储」节字段表，逐字段）。 */
export interface WatchStateFile { // oe-exempt:20261207:framework:状态文件契约（扩展唯一写方），单实现为设计终态
  version: typeof WATCH_STATE_VERSION
  sessionId: string
  status: WatchStatus
  providerId: string
  target: WatchTarget
  pid: number
  pidStartTimeSec?: number
  startedAtMs: number
  untilMs: number | null
  delivered: boolean
  deliveryId?: string
  updatedAtMs: number
}

/** watch.json guard（损坏或版本不符按「无守望」处理——读侧先过本 guard）。 */
export function isWatchStateFile(v: unknown): v is WatchStateFile {
  if (typeof v !== 'object' || v === null) return false
  const w = v as Record<string, unknown>
  if (w['version'] !== WATCH_STATE_VERSION) return false
  if (typeof w['sessionId'] !== 'string') return false
  if (!isWatchStatus(w['status'])) return false
  if (typeof w['providerId'] !== 'string') return false
  if (typeof w['target'] !== 'object' || w['target'] === null) return false
  if (typeof w['pid'] !== 'number') return false
  if (typeof w['startedAtMs'] !== 'number') return false
  if (typeof w['untilMs'] !== 'number' && w['untilMs'] !== null) return false
  if (typeof w['delivered'] !== 'boolean') return false
  return true
}

/** 状态词表 guard。 */
export function isWatchStatus(v: unknown): v is WatchStatus {
  return v === 'running' || v === 'finished' || v === 'stopped' || v === 'failed'
}

// ── 退出码（api.md 退出码表；CLI 与探针共用同一字面量） ─────────────────

/** 入参帧非法或读不到（不写结果文件）。 */
export const CLI_EXIT_BAD_FRAME = 2
/** 首查失败。 */
export const CLI_EXIT_FIRST_QUERY_FAILED = 3
/** 连续查询失败达到上限。 */
export const CLI_EXIT_POLL_FAILED = 4
/** 该套餐没有 5 小时窗口数据。 */
export const CLI_EXIT_NO_WINDOW = 5

// ── 轮询判定（zcode 参照实现语义平移：相对上一轮「额度变多」= 窗口已重置） ──

/** pct 两位小数舍入余量：下降超过 0.1 才算真下降。 */
const PCT_DROP_THRESHOLD = 0.1
/** used 绝对量下降阈值（次数/token 数），同 pct 余量语义。 */
const USED_DROP_THRESHOLD = 0.1
/** resetSec 是服务端与本地时钟的差值，有秒级抖动；上升超过 60 秒才算新窗口。 */
const RESET_RISE_THRESHOLD = 60

/**
 * 相对上一轮是否出现「额度变多」（窗口重置信号）。pct 下降 / used 下降 / resetSec
 * 上升，任一命中即恢复；返回首个命中的信号名或 null。
 */
export function detectRecovery(prev: FiveHourSnapshot, cur: FiveHourSnapshot): RecoverySignal | null {
  if (prev.pct !== null && cur.pct !== null && prev.pct - cur.pct > PCT_DROP_THRESHOLD) return 'pct-drop'
  if (prev.used !== null && cur.used !== null && prev.used - cur.used > USED_DROP_THRESHOLD) return 'used-drop'
  if (prev.resetSec !== null && cur.resetSec !== null && cur.resetSec - prev.resetSec > RESET_RISE_THRESHOLD) return 'reset-jump'
  return null
}

/** 引擎输出 wins[0]（5h 滚动窗）→ 判定快照（结构入参，不依赖 shared 类型引用）。 */
export function fiveHourSnapshotOf(wins: readonly WatchWindowView[] | undefined): FiveHourSnapshot {
  const w = wins?.[0]
  return {
    pct: typeof w?.pct === 'number' ? w.pct : null,
    used: typeof w?.used === 'number' ? w.used : null,
    resetSec: typeof w?.resetSec === 'number' ? w.resetSec : null,
  }
}

// ── 缺省截止推导（CLI 到点退出判定核；扩展回执的「预计 <时刻>」取缓存 resetAtMs，不走本函数） ──

/**
 * 缺省截止时刻（ms）：显式 until 优先；未给 until = 首查重置点 + 缓冲。两者皆缺时
 * 无从守起（6 小时缺省兜底不移植——design.md 显式不做表）→ 返回 null，调用方按
 * no-window（退出码 5）收尾，不允许无界等待。输入防御（rr-3）：非有限 until 或
 * 产出（畸形帧字段残留的 NaN）按「无从守起」收敛——宿主退出判定不吃 NaN
 * （NaN 截止此前会让 `Date.now() >= deadline` 恒假，进程不自行退出）。
 */
export function resolveDefaultDeadlineMs(
  untilMs: number | undefined,
  expectedResetAtMs: number | null,
  resetBufferMs: number,
): number | null {
  if (untilMs !== undefined) return Number.isFinite(untilMs) && untilMs > 0 ? untilMs : null
  if (expectedResetAtMs === null || !Number.isFinite(expectedResetAtMs)) return null
  const deadline = expectedResetAtMs + resetBufferMs
  return Number.isFinite(deadline) ? deadline : null
}

/** 无窗口数据判定：pct 与 resetSec 双缺 = 该套餐无 5 小时窗口（退出码 5）。 */
export function isNoWindowData(s: FiveHourSnapshot): boolean {
  return s.pct === null && s.resetSec === null
}

// ── 磁盘写失败回执口径（扩展 arm 与 CLI 结果写共用；card-05-2 / card-07-4） ──

/** 写失败的原因分类与恢复动作（面向用户，命令回执与 CLI stderr 同词表）。 */
export interface FsWriteFailureDetail { // oe-exempt:20261207:framework:回执文案契约，单实现为设计终态
  reason: string
  recovery: string
}

/** errno → 可操作原因与恢复动作（不暴露裸 errno 作为唯一信息）。 */
export function describeFsWriteFailure(err: unknown): FsWriteFailureDetail {
  const code = (err as NodeJS.ErrnoException | null)?.code
  const reason = (() => {
    switch (code) {
      case 'EACCES':
      case 'EPERM':
        return '数据目录不可写（权限不足）'
      case 'EISDIR':
      case 'ENOTDIR':
        return '状态文件路径被目录或非常规文件占用'
      case 'EEXIST':
        return '目标路径已被其他文件占用'
      case 'ENOSPC':
        return '磁盘空间不足'
      case 'EROFS':
        return '数据目录所在文件系统只读'
      default:
        return code !== undefined ? `磁盘写入失败（${code}）` : '磁盘写入失败'
    }
  })()
  return { reason, recovery: '恢复动作：检查数据目录权限、磁盘空间与状态文件路径后重试' }
}

// ── CLI stdout 标记行（探针断言锚；watch.log 落盘内容的人读形态） ─────────

/** 恢复退出标记行前缀（探针按标记行断言，不解析整份日志）。 */
export const CLI_MARKER_RECOVERED = 'quota-watch: recovered'
/** 到点退出标记行前缀。 */
export const CLI_MARKER_DEADLINE = 'quota-watch: deadline'
/** 无宿主收尾（标准输入流结束后的继续守望）标记行前缀。 */
export const CLI_MARKER_HOSTLESS = 'quota-watch: hostless-finish'
/** 结果摘要 JSON 行（末行；含 polledRounds 字段供探针断言）。 */
export const CLI_MARKER_SUMMARY = 'quota-watch: summary'
