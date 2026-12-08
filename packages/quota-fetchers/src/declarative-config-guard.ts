/**
 * 声明式 fetcher 配置形状 guard（2026-12 从 declarative-engine.ts 抽取，该文件行数门 ≤540）。
 *
 * 「过 guard 才进注册表」防线的形状权威（字段级校验；拒绝 = 整体拒用回退基线，不部分
 * 采纳）。抽取边界与 header-froms 同款：配置形状判定在此，执行语义（路径求值 / 窗口
 * 装配）留 declarative-engine；公开入口经 engine 再导出保持既有 import 面不变。
 */

import type { QuotaAuthKind } from '@taiji/shared/quota-types'
import type { DeclarativeFetcherConfig, PctVia, QuotaCredentialMode, QuotaRequestMethod, QuotaSlot, ResetSecMode } from './declarative-engine.js'
import { isFailReason, isPlainRecord, isRecord } from './types.js'
import { isHeaderFromsValid } from './header-froms.js'

const CREDENTIAL_MODES: readonly QuotaCredentialMode[] = ['bearer', 'raw', 'cookie']
const SLOTS: readonly QuotaSlot[] = ['fiveHour', 'week', 'month']
const RESET_MODES: readonly ResetSecMode[] = ['iso', 'epochMs', 'relativeLabel', 'zonelessUtcWallClock', 'epochMsElseRelativeLabel', 'relativeMs', 'epochSecOrMs']
const PCT_VIAS: readonly PctVia[] = ['direct', 'percent01to100', 'usedOverLimit', 'remainingToUsed', 'fractionRemainingToUsed']
const REQUEST_METHODS: readonly QuotaRequestMethod[] = ['GET', 'POST']
const AUTH_KINDS: readonly QuotaAuthKind[] = ['api-key', 'oauth', 'cookie']
/** 单 fetcher 请求条目上界：1 主请求 + 至多 20 辅助请求（card-04-3：请求数无上界时，
 *  一条目挂 150 个辅助请求 = 每轮 151 次带凭据请求的放大幅度；超限 = 配置畸形整体拒用）。 */
const MAX_REQUESTS_PER_FETCHER = 21
/** 请求头名/值禁字符（card-04-1）：CR/LF/NUL——值含 CR LF 会让 fetch 抛错被误归 network，
 *  且构成请求头注入面；guard 在配置入口收口，不留给运行期 fetch 报错。 */
const HEADER_INVALID_CHARS = /[\r\n\0]/

/** 路径字段形态：单路径串或双形态数组（protojson camelCase / snake_case 皆合法，首命中生效）。 */
function isPathValid(v: unknown): boolean {
  if (typeof v === 'string') return v !== ''
  return Array.isArray(v) && v.length > 0 && v.every((p) => typeof p === 'string' && p !== '')
}

// 窗口 guard 按子对象分组（每组只对一组决策依赖字段负责；分组本身 = DeclarativeWindow
// 的可选字段清单，主 guard 逐字段调子 guard）。

function isGateValid(g: unknown): boolean {
  if (!isRecord(g) || typeof g['path'] !== 'string' || g['path'] === '') return false
  return g['missing'] === 'query-fail' || g['missing'] === 'infinite-win'
}

function isGateValueValid(g: unknown): boolean {
  if (!isRecord(g) || !isPathValid(g['path'])) return false
  const hasEquals = typeof g['equals'] === 'number'
  const hasNotEquals = typeof g['notEquals'] === 'number'
  // equals / notEquals 至少一个（且类型为 number）——全缺 = 恒真门控无意义，拒
  return hasEquals || hasNotEquals
}

function isPctValid(p: unknown): boolean {
  if (!isRecord(p)) return false
  // usedOverLimit 的 pct 由 usedLimit 派生，无独立字段路径
  const pathRequired = p['via'] !== 'usedOverLimit'
  if (typeof p['via'] !== 'string' || !(PCT_VIAS as readonly string[]).includes(p['via'])) return false
  return !pathRequired || isPathValid(p['path'])
}

function isResetSecValid(r: unknown): boolean {
  if (!isRecord(r) || !isPathValid(r['path'])) return false
  if (typeof r['mode'] !== 'string' || !(RESET_MODES as readonly string[]).includes(r['mode'])) return false
  return r['fromRequest'] === undefined || typeof r['fromRequest'] === 'string'
}

function isUsedLimitValid(u: unknown): boolean {
  if (!isRecord(u) || !isPathValid(u['limit'])) return false
  // used 可选：used 直给 ∵ limit−remaining 折算两种派生源至少其一（stepfun 月度 credit 只有
  // total+residual——残值是剩余量，used 由引擎折算，禁止把残值当 used 的倒置映射）
  if (u['used'] !== undefined && !isPathValid(u['used'])) return false
  if (u['remaining'] !== undefined && !isPathValid(u['remaining'])) return false
  const hasUsed = u['used'] !== undefined
  const hasRemaining = u['remaining'] !== undefined
  if (!(hasUsed || hasRemaining)) return false
  return u['unit'] === undefined || typeof u['unit'] === 'string'
}

/** 窗口基础字段（slot + fromRequest）。 */
function isWindowBaseFieldsValid(w: Record<string, unknown>): boolean {
  if (typeof w['slot'] !== 'string' || !(SLOTS as readonly string[]).includes(w['slot'])) return false
  if (w['fromRequest'] !== undefined && typeof w['fromRequest'] !== 'string') return false
  return true
}

/** 可选子对象字段统一形态：未定义合法（缺省跳过），已定义必须过子 guard。 */
function isOptionalSubObjectValid(w: Record<string, unknown>, key: string, guard: (x: unknown) => boolean): boolean {
  return w[key] === undefined || guard(w[key])
}

function isWindowValid(w: unknown): boolean {
  if (!isRecord(w)) return false
  if (!isWindowBaseFieldsValid(w)) return false
  return (
    isOptionalSubObjectValid(w, 'gate', isGateValid) &&
    isOptionalSubObjectValid(w, 'gateValue', isGateValueValid) &&
    isOptionalSubObjectValid(w, 'pct', isPctValid) &&
    isOptionalSubObjectValid(w, 'resetSec', isResetSecValid) &&
    isOptionalSubObjectValid(w, 'usedLimit', isUsedLimitValid)
  )
}

// 顶层 guard 按字段段分组（分组本身 = DeclarativeFetcherConfig 的字段清单：必选标量段 /
// 可选段 / requests 段 / windows 段）。

/** auth 能力声明：非空数组且元素在 QuotaAuthKind 词表内（card-04-1：只查「元素是字符串」
 *  时，空数组条目会把 provider 列进「可守望」清单而 arm 永远取不到凭据——清单与回执
 *  自相矛盾；词表外元素会静默配出无效凭据形态）。 */
function isAuthArrayValid(v: unknown[]): boolean {
  return v.length > 0 && v.every((a) => (AUTH_KINDS as readonly string[]).includes(a as string))
}

function isRequestEntryValid(r: unknown): boolean {
  if (!isRecord(r) || typeof r['name'] !== 'string' || r['name'] === '' || typeof r['url'] !== 'string' || r['url'] === '') return false
  if (r['role'] !== undefined && r['role'] !== 'primary' && r['role'] !== 'auxiliary') return false
  if (r['method'] !== undefined && !(REQUEST_METHODS as readonly string[]).includes(r['method'] as string)) return false
  return r['body'] === undefined || typeof r['body'] === 'string'
}

function isStatusMapValid(m: unknown): boolean {
  return isRecord(m) && Object.values(m).every(isFailReason)
}

/** extraHeaders：plain object（拒数组）+ 值全部 string + 名值不含 CR/LF/NUL（card-04-1：
 *  只查 isRecord 时，非串值会被静默字符串化成 `[object Object]` 照常发出；含 CR LF 的值
 *  让 fetch 抛错、用户看到「网络失败」而网络正常——畸形值在此整体拒用，不留运行期分叉）。 */
function isExtraHeadersValid(v: unknown): boolean {
  if (!isPlainRecord(v)) return false
  return Object.entries(v).every(([name, value]) => typeof value === 'string' && !HEADER_INVALID_CHARS.test(name) && !HEADER_INVALID_CHARS.test(value))
}

/** bodyCode.map 值域（card-04-2）：值必须全在失败原因词表内——词表外值会随查询产出词表外
 *  failure（result.json 被读侧 guard 拒收，回执把人引向磁盘排查）。fail-visible 落点在域
 *  guard：畸形 map = 整体拒用，条目根本不进注册表。 */
function isBodyCodeMapValid(m: unknown): boolean {
  return isPlainRecord(m) && Object.values(m).every(isFailReason)
}

/** bodyCode.success 词表元素合法性（protojson 枚举可为名称串或数值——双形态兼容）。 */
function isBodyCodeSuccessElementValid(s: unknown): boolean {
  return typeof s === 'string' || typeof s === 'number' || typeof s === 'boolean'
}

/** bodyCode.success 合法性：标量或非空数组（protojson 枚举双形态）。 */
function isBodyCodeSuccessValid(success: unknown): boolean {
  if (Array.isArray(success)) return success.length > 0 && success.every(isBodyCodeSuccessElementValid)
  return isBodyCodeSuccessElementValid(success)
}

function isBodyCodeValid(b: unknown): boolean {
  if (!isRecord(b) || !isPathValid(b['path'])) return false
  if (!isBodyCodeSuccessValid(b['success'])) return false
  if (b['map'] !== undefined && !isBodyCodeMapValid(b['map'])) return false
  if (b['else'] !== undefined && !isFailReason(b['else'])) return false
  if (b['missing'] !== undefined && b['missing'] !== 'else' && b['missing'] !== 'parse') return false
  return b['successRequires'] === undefined || isPathValid(b['successRequires'])
}

function isRequiredScalarFieldsValid(v: Record<string, unknown>): boolean {
  if (typeof v['label'] !== 'string' || v['label'] === '') return false
  if (!Array.isArray(v['auth']) || !isAuthArrayValid(v['auth'])) return false
  if (typeof v['credential'] !== 'string' || !(CREDENTIAL_MODES as readonly string[]).includes(v['credential'])) return false
  return true
}

function isOptionalFieldsValid(v: Record<string, unknown>): boolean {
  if (v['strictNumbers'] !== undefined && typeof v['strictNumbers'] !== 'boolean') return false
  if (v['extraHeaders'] !== undefined && !isExtraHeadersValid(v['extraHeaders'])) return false
  if (v['headerFroms'] !== undefined && !isHeaderFromsValid(v['headerFroms'])) return false
  if (v['statusMap'] !== undefined && !isStatusMapValid(v['statusMap'])) return false
  if (v['bodyCode'] !== undefined && !isBodyCodeValid(v['bodyCode'])) return false
  if (v['requires'] !== undefined && !Array.isArray(v['requires'])) return false
  return true
}

function isRequestsSectionValid(v: Record<string, unknown>): boolean {
  if (!Array.isArray(v['requests']) || (v['requests'] as unknown[]).length === 0) return false
  if ((v['requests'] as unknown[]).length > MAX_REQUESTS_PER_FETCHER) return false
  return (v['requests'] as unknown[]).every(isRequestEntryValid)
}

function isWindowsSectionValid(v: Record<string, unknown>): boolean {
  if (!Array.isArray(v['windows']) || (v['windows'] as unknown[]).length === 0) return false
  return (v['windows'] as unknown[]).every(isWindowValid)
}

/** 声明式配置形状 guard（决策依赖字段全字段级校验；拒绝 = 整体拒用）。 */
export function isDeclarativeFetcherConfig(v: unknown): v is DeclarativeFetcherConfig {
  if (!isRecord(v)) return false
  return (
    isRequiredScalarFieldsValid(v) &&
    isOptionalFieldsValid(v) &&
    isRequestsSectionValid(v) &&
    isWindowsSectionValid(v)
  )
}
