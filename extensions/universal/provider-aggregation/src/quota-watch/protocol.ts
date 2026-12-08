/**
 * 守望协议单源（扩展写侧 ↔ CLI 读侧共用；字段与退出码 SSOT = 任务 api.md「守望 CLI
 * 的参数契约」「存储」节，不自造字段）。
 *
 * 零依赖约束：本模块被 CLI 入口（src/quota-watch/cli/，esbuild 单文件产物）与扩展
 * 生产码共同 import——纯类型与纯函数，禁止任何 pi / runtime 运行时依赖。跨进程
 * 词表类型（QuotaAuthKind / QuotaFetchFailureReason / QuotaWindow）在本地以同字面量
 * 联合声明（SSOT 仍是 shared quota-types.ts；pi 子树禁裸根 import '@taiji/shared'
 * ——C-ext-31 源码级机检，故不 re-export 而是窄面镜像，词表漂移由
 * src/__tests__/quota-watch-protocol-parity.test.ts 与 shared 权威词表的字面量相等
 * parity 测试兜住）。
 */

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

// ── 声明式 fetcher 配置形状（CLI 只消费形状，guard 引擎侧单源；此处按需窄面） ──

/** 入参帧携带的声明式 fetcher 配置（DeclarativeFetcherConfig 的结构窄面——CLI 原样
 * 交给引擎 runDeclarativeFetcher，本模块不校验其内部字段）。 */
export interface FrameFetcherConfig { // oe-exempt:20261207:framework:taiji 远程配置域内形状跨进程窄面，单实现为设计终态
  label: string
  auth: readonly WatchAuthKind[]
  credential: 'bearer' | 'raw' | 'cookie'
  [key: string]: unknown
}

/** 守望 CLI 入参帧（api.md「守望 CLI 的参数契约」表；扩展经 stdin 首行 JSON 下发）。 */
export interface WatchFrame { // oe-exempt:20261207:framework:跨进程帧契约（扩展写侧 ↔ CLI 读侧共用），单实现为设计终态
  version: typeof FRAME_VERSION
  sessionId: string
  providerId: string
  fetcher: FrameFetcherConfig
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
}

/** 非空字符串判定（guard 规格表共用原子）。 */
function isNonEmptyString(v: unknown): boolean {
  return typeof v === 'string' && v !== ''
}

/** 字段规格表判定（key → check 逐项过；guard 主循环单点）。 */
function fieldsPass(obj: Record<string, unknown>, checks: ReadonlyArray<readonly [string, (v: unknown) => boolean]>): boolean {
  return checks.every(([key, check]) => check(obj[key]))
}

/** 顶层字段规格（frame guard；optional 字段的 undefined 豁免折进 check 闭包）。 */
const FRAME_FIELD_CHECKS: ReadonlyArray<readonly [string, (v: unknown) => boolean]> = [
  ['sessionId', isNonEmptyString],
  ['providerId', isNonEmptyString],
  ['stateDir', isNonEmptyString],
  ['credential', isNonEmptyString],
  ['authKind', (v) => typeof v === 'string'],
  ['startedAtMs', (v) => v === undefined || isFiniteNumber(v)],
]

/** fetcher 内层字段规格（frame guard）。 */
const FRAME_FETCHER_FIELD_CHECKS: ReadonlyArray<readonly [string, (v: unknown) => boolean]> = [
  ['label', (v) => typeof v === 'string'],
  ['auth', Array.isArray],
  ['credential', (v) => typeof v === 'string'],
]

/** 逐字段入参帧 guard（畸形帧 = 退出码 2，不写结果文件）。 */
export function isWatchFrame(v: unknown): v is WatchFrame {
  if (typeof v !== 'object' || v === null) return false
  const f = v as Record<string, unknown>
  if (f['version'] !== FRAME_VERSION) return false
  if (!fieldsPass(f, FRAME_FIELD_CHECKS)) return false
  if (typeof f['fetcher'] !== 'object' || f['fetcher'] === null) return false
  return fieldsPass(f['fetcher'] as Record<string, unknown>, FRAME_FETCHER_FIELD_CHECKS)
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
 * no-window（退出码 5）收尾，不允许无界等待。
 */
export function resolveDefaultDeadlineMs(
  untilMs: number | undefined,
  expectedResetAtMs: number | null,
  resetBufferMs: number,
): number | null {
  if (untilMs !== undefined) return untilMs
  if (expectedResetAtMs === null) return null
  return expectedResetAtMs + resetBufferMs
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
