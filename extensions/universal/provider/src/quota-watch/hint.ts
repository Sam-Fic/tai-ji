/**
 * 可守望提醒检测纯函数族（G6 / B-detect；api.md「可守望提醒」节）。
 *
 * 触发源 = route 求值带出的逐端点求值明细（router.ts MemberEvaluation——design.md
 * 「对比五·检测点的数据来源」：不多求值一次）；本模块零 IO、零时钟（AX3 同族），
 * 去重状态由调用方（index.ts AggregationState 闭包内存）持有，边沿判定纯函数输入输出。
 *
 * 去重边界（design.md「对比五·去重边界」选定点）：以（会话、路由 id、provider id）为
 * 键——调用方的 Map 键 = `${sessionId}\0${routeId}`（card-08-3），本模块按 provider id
 * 记「上一轮被额度挡下」集；端点从「未被挡下」变「被挡下」的第一次求值
 * 提醒一次，持续被挡不再提醒，恢复后再挡再提醒。被守望占用（该 provider 本会话已有
 * 守望在运行）的端点在进边沿判定前被调用方剔除——不注入也不消耗提醒机会。
 */

import type { AggregationRoute } from '@zhushanwen/extension-protocol/aggregation'

import type { MemberEvaluation } from '../aggregation/router.ts'
import { displayProviderId, flattenSingleLine, redactSecrets, safeEcho } from './display-text.ts'

/** customType 常量（登记表 SYSTEM_NOTICES 的 quota-watch:hint 行；写侧不持裸字面量）。 */
export const QUOTA_WATCH_HINT_CUSTOM_TYPE = 'quota-watch:hint'

/** 起守望工具名（正文引用；pi 工具名下划线词表，AGENTS.md:122）。 */
export const QUOTA_WATCH_TOOL_NAME = 'quota_wait_arm'

/** 提醒去重状态键：会话 × 路由（provider 维度是 Set 内容；card-08-3）。 */
export function quotaWatchHintStateKey(sessionId: string, routeId: string): string {
  return `${sessionId}\u0000${routeId}`
}

/** 会话前缀（session_start 只清本会话的键）。 */
export function quotaWatchSessionHintPrefix(sessionId: string): string {
  return `${sessionId}\u0000`
}

/** 单个被额度条件挡下的端点身份（providerId 进正文与工具参数；memberRef 进 details）。 */
export interface HintEndpoint { // oe-exempt:20261207:framework:提醒端点身份契约，单实现为设计终态
  providerId: string
  memberRef: string
}

/** 路由 id 与被挡端点集（注入消息 details 形态，api.md：{ routeId, providerIds, memberRefs }）。 */
export interface QuotaWatchHintDetails { // oe-exempt:20261207:framework:提醒 details 契约（契约面文件同形），单实现为设计终态
  routeId: string
  providerIds: string[]
  memberRefs: string[]
}

/**
 * 从逐端点求值明细里取「落选原因含额度」的端点（MemberBlockReason 词表对照：
 * quota-below-threshold——时间窗落选不提醒）。顺序 = 配置顺序。
 */
export function quotaBlockedEndpoints(route: AggregationRoute, members: readonly MemberEvaluation[]): HintEndpoint[] {
  const endpoints: HintEndpoint[] = []
  for (const evaluation of members) {
    if (evaluation.available) continue
    if (!evaluation.reasons.includes('quota-below-threshold')) continue
    const providerId = route.members[evaluation.memberIndex]?.providerId ?? providerIdOfMemberRef(evaluation.memberRef)
    endpoints.push({ providerId, memberRef: evaluation.memberRef })
  }
  return endpoints
}

/**
 * 边沿判定（纯函数）：previous = 该路由闭包里的「仍被额度挡下」providerId 集；blocked =
 * 本轮剔除守望占用后仍被挡下的端点；blockedAllProviderIds = 剔除前的全部被挡集（占用
 * 端点也在内——它们只是本轮不注入，不等于已恢复）。
 *
 * - hint：blocked 里首次被挡的端点（previous 不含）。
 * - next：previous 与本轮全部被挡集的交集（持续被挡——含被占用的——保持已提醒态）
 *   并上 blocked 全集（本轮提醒或此前已提醒的都落状态）。被占用的首次被挡端点不进
 *   next：本轮不注入也不消耗提醒机会（design.md「对比五」），守望解除后下一次求值
 *   仍按首次被挡提醒。
 *
 * 无候选求值（outcome=no-candidate）不调用本函数——不注入也不消耗提醒机会（调用方
 * 侧保证，状态原样保留）。
 */
export function planHintEdge(
  previous: ReadonlySet<string>,
  blocked: readonly HintEndpoint[],
  blockedAllProviderIds: ReadonlySet<string>,
): { hint: readonly HintEndpoint[], next: ReadonlySet<string> } {
  const hint = blocked.filter((endpoint) => !previous.has(endpoint.providerId))
  const next = new Set<string>()
  for (const providerId of previous) {
    if (blockedAllProviderIds.has(providerId)) next.add(providerId)
  }
  for (const endpoint of blocked) next.add(endpoint.providerId)
  return { hint, next }
}

/**
 * 提醒正文（api.md「可守望提醒」节模板）：单端点逐字对照模板；多端点合成一条、
 * provider id 逐个列出。端点位按 api.md 用 provider id（不是 providerId/modelId
 * 复合串）。所有配置可写字段先单行化/字符集限制/脱敏（card-04-1 / 07-7 / 09-2）。
 * 只陈述已发生的路由判定，不写用量数字（agent 受众既有要求）。
 */
export function buildQuotaWatchHintContent(routeId: string, endpoints: readonly HintEndpoint[]): string {
  const providers = endpoints.map((endpoint) => redactSecrets(displayProviderId(endpoint.providerId)))
  const routeLabel = safeEcho(routeId)
  const endpointPhrase = providers.length === 1 ? `端点 ${providers[0]}` : `端点 ${providers.join('、')}`
  const providerPhrase = providers.length === 1
    ? `provider=${providers[0]}`
    : `对应 provider（${providers.map((id) => `provider=${id}`).join('、')} 中取需要等待的那个）`
  return `[quota-watch] 路由 ${routeLabel} 的${endpointPhrase} 本次被额度条件挡下，请求已改走其他端点。任务需要等它恢复时，调用 ${QUOTA_WATCH_TOOL_NAME} 工具并传 ${providerPhrase}；恢复后本会话会收到通知。`
}

/** details 组装（providerIds 与 memberRefs 按下标一一对应——api.md 字段表）。 */
export function buildQuotaWatchHintDetails(routeId: string, endpoints: readonly HintEndpoint[]): QuotaWatchHintDetails {
  return {
    routeId: safeEcho(routeId),
    providerIds: endpoints.map((endpoint) => safeEcho(endpoint.providerId)),
    memberRefs: endpoints.map((endpoint) => redactSecrets(flattenSingleLine(endpoint.memberRef))),
  }
}

/** memberRef → providerId 段（明细缺 route 成员时的兜底投影；provider id 词表不含 /，取首段）。 */
function providerIdOfMemberRef(ref: string): string {
  return ref.split('/')[0] ?? ref
}
