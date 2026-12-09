/**
 * Quota provider 类型 — 能力层（quota-fetchers）实现层。
 *
 * re-export shared 类型 + 引擎内核共用常量。
 * 设计文档：docs/architecture/v3-specs/coding-plan-quota/design.md
 */

import type { QuotaWindow, QuotaWins, NormalizedQuotaRow, ProviderQuotaFetcher, QuotaAuthKind, QuotaFetchFailureReason, QuotaFetchOutcome, QuotaFetcherConfig } from '@taiji/shared/quota-types'

/**
 * 引擎内核的日志出口（注入式 sink）——替换原对 runtime logger 的静态 import。
 *
 * 为什么必须拆（quota-watch 收编，G7）：守望 CLI 在构建期直接 import 本内核打成
 * 独立单文件产物，而 runtime logger 依赖 `@taiji/shared/paths` 的数据目录准入检查
 * （C-proc-26）与落盘流初始化——进入 CLI 产物即触发 staged bundle 准入门禁
 * （C-ext-31 同款禁入物），且独立进程内 logger 未初始化。内核侧改为模块级可注入
 * sink，缺省静默（CLI 在装配时注入自己的 stderr 出口 → watch.log）；runtime 组合
 * 根（quota-providers/index.ts）装配时接回 logger.warn，生产行为不变。
 */
export type QuotaEngineWarnSink = (message: string, details?: Record<string, unknown>) => void

let engineWarnSink: QuotaEngineWarnSink = () => {}

/** 装配引擎内核的 warn 出口（进程级单点；runtime 组合根接 logger，CLI 接 stderr）。 */
export function setQuotaEngineWarnSink(sink: QuotaEngineWarnSink): void {
  engineWarnSink = sink
}

/** 引擎内核内部统一取用（fetchQuotaJson 网络异常归 network 前落盘，禁止静默 catch）。 */
function warn(message: string, details?: Record<string, unknown>): void {
  engineWarnSink(message, details)
}

/** 无限窗口（未订阅/不支持）。pct=null 前端整行隐藏。 */
export const INFINITE_WIN: QuotaWindow = { pct: null, resetSec: null }

export type { QuotaWindow, QuotaWins, NormalizedQuotaRow, ProviderQuotaFetcher, QuotaAuthKind, QuotaFetchFailureReason, QuotaFetchOutcome, QuotaFetcherConfig }

/** HTTP 401/403：凭证无效/过期（unauthorized 判定）。 */
const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
/** HTTP 3xx 区间（redirect:'manual' 下可见的会话过期重定向段，上界排他）。 */
const HTTP_REDIRECT_MIN = 300
const HTTP_REDIRECT_MAX = 400

/**
 * HTTP 状态 → 失败 reason 的统一映射（A2-1 错误通道）。
 * - 401/403 → unauthorized（凭证无效/过期，D6 恢复指引场景）
 * - 3xx（仅 redirect:'manual' 下可见）→ unauthorized：会话过期时平台把 API 请求
 *   302 到登录流（CodexBar MiMo 实测同判据），自动跟随会落到登录 HTML → parse 误报
 * - 其余非 2xx（5xx/404/429 等）→ network（基础设施层失败，与 fetch 异常同归——
 *   二者对用户的恢复动作相同：检查网络/稍后重试，不涉及凭证操作）
 */
export function statusToReason(status: number): QuotaFetchFailureReason {
  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) return 'unauthorized'
  if (status >= HTTP_REDIRECT_MIN && status < HTTP_REDIRECT_MAX) return 'unauthorized'
  return 'network'
}

/** failReason 封闭词表（declarative-engine 与 header-froms 两处 guard 共用的单一来源）。 */
export const FAIL_REASONS: readonly string[] = ['unauthorized', 'network', 'no-subscription', 'parse', 'not_configured', 'no-credential', 'credential-unavailable', 'credential-unsupported', 'cookie-invalid-format']

/** failReason 词表 guard（两处 guard 共用，防词表漂移）。 */
export function isFailReason(v: unknown): v is QuotaFetchFailureReason {
  return typeof v === 'string' && (FAIL_REASONS as readonly string[]).includes(v)
}

/** shape guard 公共前置：v 是非 null 对象（各平台 guard 首行统一用）。 */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

/** shape guard 公共前置：v 是 plain object（非 null 且非数组）。「id→条目」映射段专用——
 *  isRecord 对数组也放行，映射段若收数组，Object.entries 会以数组下标（"0"、"1"）为 id
 *  把条目静默送进下游（card-04-1：fetchers 段为数组整体放行的漏口）。 */
export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

const MS_PER_SEC = 1000

/** ISO 时间戳 → 距今剩余秒（已过期 → 0）。kimi/opencode 的 resetsAt/resetTime 共用。 */
export function isoResetRemaining(iso: string): number {
  const ms = new Date(iso).getTime() - Date.now()
  return Math.max(0, Math.floor(ms / MS_PER_SEC))
}

/** shape guard 共享谓词：可选字段缺失（undefined）合法放行，存在则必须匹配 kind
 * （RT-7#5 字段级 guard 语义——防 `"500"` 等字符串数值被静默接受产错数据）。
 * 仅用于 wire 形态已实测稳定的字段；数值字段用 isOptionalNumericField（见下）。 */
export function isOptionalField(v: unknown, kind: 'number' | 'string' | 'boolean'): boolean {
  return v === undefined || typeof v === kind
}

/**
 * wire 数值取值归一：number 或数值串 → 有限 number；其余 → undefined。
 *
 * RT-7#5 语义修正（2026-09-24 实测）：「字符串数值 = 类型漂移」的假想与真实 wire 不符——
 * api.kimi.com/coding/v1/usages 的 limit/used/remaining 以字符串数值下发（`"100"`），
 * bigmodel.cn quota/limit 的 nextResetTime 以 number epoch-ms 下发。按纯 number 收紧的
 * guard 会拒真响应归 parse（额度查询恒「获取失败」）。真正的漂移是**无法解析为数值**
 * （`"abc"` / true / 对象）——由本函数返回 undefined 时 guard 拒收（归 parse）承担。
 */
export function numericField(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

/** shape guard 谓词：可选 wire 数值字段——缺失合法放行（该窗口不可知），存在则必须可解析
 * 为有限数值（number / 数值串），否则归 parse（类型漂移）。 */
export function isOptionalNumericField(v: unknown): boolean {
  return v === undefined || numericField(v) !== undefined
}

/** 读取响应全部 Set-Cookie 行（undici/Node 18.14+ 的 getSetCookie 逐条返回）。
 *  无 Set-Cookie 时返回 undefined（不带空数组——outcome 不得物化 setCookies 空键）。
 *  fetchQuotaJson 骨架与 declarative-fetch 引擎共用（单一来源，禁止复制）。 */
export function readSetCookies(resp: Response): string[] | undefined {
  const lines = resp.headers.getSetCookie().filter((line) => line !== '')
  return lines.length > 0 ? lines : undefined
}

/** outcome 挂载 Set-Cookie 的唯一入口（与 readSetCookies 配对持有「不得物化空键」契约）：
 *  有 cookie 才追加 setCookies 键，无则原样返回 outcome——各出口分支不再手抄
 *  `...(setCookies && { setCookies })` 惯用语（fetchQuotaJson / fetchPrimary 共用）。 */
export function withSetCookies<C extends object>(setCookies: string[] | undefined, outcome: C): C & { setCookies?: string[] } {
  return setCookies ? { ...outcome, setCookies } : outcome
}

/**
 * JSON fetcher 共用骨架：凭证检查 → HTTP 状态归类 → JSON 解析 + shape guard →
 * 网络异常归类（logger.debug 落盘，禁止静默 catch）。doFetch 返回的 Response 由
 * 骨架消费 json()；guard 失败 / 解析失败归 parse。AbortSignal.timeout 由各
 * fetcher 在 doFetch 闭包内自带。
 *
 * 拿到响应即捕获 Set-Cookie 挂到 setCookies（成功/非 2xx/parse 分支均可能携带——
 * 服务端滑动续期常伴随 3xx/401 出现；有才挂，无则不物化空键）。网络异常分支无
 * Response 可读，不挂。回写 cookie 文件归 quota-service 按凭证形态裁决，骨架只透传。
 */
export async function fetchQuotaJson<T>(
  logTag: string,
  doFetch: () => Promise<Response>,
  guard: (v: unknown) => v is T,
): Promise<{ ok: true; data: T; setCookies?: string[] } | { ok: false; reason: QuotaFetchFailureReason; setCookies?: string[] }> {
  try {
    const resp = await doFetch()
    const setCookies = readSetCookies(resp)
    if (!resp.ok) {
      // [u10/G4] 非 2xx 提前 return 不读 body——未消费的 body 会钉住连接（无法回连接池
      // 复用 + 缓冲驻留），显式 cancel 释放（body 可为 null，如 204/304，optional chain 兜底）。
      void resp.body?.cancel()
      return withSetCookies(setCookies, { ok: false, reason: statusToReason(resp.status) })
    }

    let data: T
    try {
      data = (await resp.json()) as T
    } catch {
      return withSetCookies(setCookies, { ok: false, reason: 'parse' })
    }
    if (!guard(data)) return withSetCookies(setCookies, { ok: false, reason: 'parse' })
    return withSetCookies(setCookies, { ok: true, data })
  } catch (err) {
    // fetch 网络异常 / 超时 → network（架构约定 #4 落盘，禁止静默 catch）。
    // RT-7#6：debug → warn——打包态日志级别 info 会过滤 debug，网络失败成因生产不可见。
    const msg = err instanceof Error ? err.message : String(err)
    warn(`[${logTag}] fetch failed`, { error: msg })
    return { ok: false, reason: 'network' }
  }
}
