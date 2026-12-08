/**
 * 守望结果投递（唤醒消息 / 失败消息；customType `quota-watch:finished`，登记 =
 * extension-protocol system-notices registry 的 result 行）。
 *
 * 通道（G12）：投递端口确认式送达优先——getDeliveryPort().deliver（steer 档，结果要
 * 触发一个回合）；端口缺席（装配异常窗口）降级 pi.sendMessage 直发并 warn（scheduler
 * backend 同款降级先例）。幂等键 `quota-watch:<sessionId>:<startedAtMs>`：startedAtMs
 * 防 pid 复用把下一次守望的消息按终态条目永久判重吞掉（scheduler backend 同族教训）。
 * rejected（未受理未落账）→ delivered=false 留待对账（B-lifecycle 补送边沿）。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { assertDetails, QuotaWatchFinishedContract } from '@zhushanwen/extension-protocol/contracts'
import { getDeliveryPort } from '@zhushanwen/pi-delivery-port'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { QUOTA_WATCH_KEY_PREFIX } from './quota-watch-constants.ts'
import { PROVIDER_ID_DISPLAY_MAX_CHARS, flattenSingleLine, redactSecrets } from './display-text.ts'
import { EXPECTED_RESET_AT_MAX_CHARS, isWatchFiveHourSnapshotValue, type FiveHourSnapshot, type WatchFailure, type WatchFinishReason } from './protocol.ts'

const logger = getLogger('provider-aggregation')

/** customType 常量（写侧只引用登记表的 customType 值，值漂移由契约检查两向对拍拦）。 */
export const QUOTA_WATCH_FINISHED_CUSTOM_TYPE = 'quota-watch:finished'

/** 失败 hint 进正文的展示截断（guard 界 WATCH_FAILURE_HINT_MAX_CHARS 更宽；正文再收紧）。 */
const HINT_DISPLAY_MAX_CHARS = 500

/** 投递 details（contracts/quota-watch__finished.ts producerSchema 同形）。 */
export interface QuotaWatchFinishedDetails { // oe-exempt:20261207:framework:投递 details 契约（契约面文件同形），单实现为设计终态
  sessionId: string
  providerId: string
  reason: WatchFinishReason
  untilMs: number | null
  expectedResetAt: string | null
  fiveHour: { pct: number | null; used: number | null; resetSec: number | null } | null
}

/** 消息文案与 details 的取值面（WatchResultFile 结构子集 + 无结果收尾的合成形态，
 * reason 词表含投递侧 no-result）。 */
export interface WatchMessageSource { // oe-exempt:20261207:framework:投递取值面契约，单实现为设计终态
  reason: WatchFinishReason
  providerId: string
  untilMs: number | null
  expectedResetAt: string | null
  firstQuery: FiveHourSnapshot | null
  lastQuery: FiveHourSnapshot | null
  failure?: WatchFailure
  /** 仅 reason='no-result' 的分流位（rr-4 机器可辨归因）：CLI 四种退出码 2 成因经
   * watch.log 尾行 `exit2 cause=` 标记分流——'registry' = fetcher 配置面（fetcherId
   * 不在注册表 / overlay 指纹不一致），正文指向「fetcher 配置可能已变化，重新执行
   * /quota-wait」（重跑按新配置重新解析凭据）；'frame' = 入参帧校验失败
   * （noResultDetail 携带首个未过字段名）；'state-dir' = 状态目录不可用（指向数据
   * 目录权限/磁盘）。缺席 = 进程面失败，保持原提示。card-01-2 / card-05-3 / card-08-1。 */
  noResultCause?: 'registry' | 'frame' | 'state-dir'
  /** noResultCause='frame' 的字段名补充（CLI 标记行携带；单行化后进正文）。 */
  noResultDetail?: string
}

/** 失败原因的一句话正文（api.md 失败消息段；hint 随 failure 段拼进正文）。
 * terminated 只经 running 记录的对账失败收口到达（RECONCILE → failed，如 stop 终态
 * 写失败、记录仍 running 的窗口）；stopped 终态不投递不补投——取消语义已由 stop
 * 命令回执交付（reconcile.ts mark-delivered 决策）。 */
const FAILURE_SENTENCES: Record<string, string> = {
  'first-query-failed': '首次额度查询失败',
  'poll-failed': '连续多轮额度查询失败，已放弃等待',
  'no-window': '该套餐没有 5 小时窗口数据',
  'no-result': '守望进程无结果结束（若数据目录只读、磁盘已满或进程被强杀，请检查后重试）',
  'no-result-registry': '守望进程无结果结束（fetcher 配置可能已变化，请重新执行 /quota-wait）',
  'no-result-state-dir': '守望进程无结果结束（守望状态目录不可用：检查数据目录权限与磁盘后重试）',
  'terminated': '守望已取消（收到终止信号后收尾）',
}

/** pi sendMessage 的 msg 鸭子形状（scheduler backend 同款收敛；pi 根入口不导出类型）。 */
interface WatchMessage { // oe-exempt:20261207:framework:pi custom 消息鸭子形状，单实现为设计终态
  content: string
  customType: string
  display: boolean
  details: QuotaWatchFinishedDetails
}

/** 处置说明（api.md：两条按序判定、命中即停）+ 末句固定声明。 */
const DISPOSAL_NOTE = '处置说明：若手头任务已全部完成则收工；若任务曾被额度错误打断，重试被打断的那一步并继续原任务。'
const AUTOMATED_NOTE = '本通知由 provider-aggregation 扩展自动发回，不是用户输入。'

/** 恢复原因的首句（api.md 唤醒消息段两种原因文案）。 */
function recoveredHeadline(result: WatchMessageSource): string {
  if (result.reason === 'recovered') {
    const pct = result.lastQuery?.pct
    // 内层字段防御（card-04-2）：只有有限数值才进正文，其余按未知显示 '--'
    const pctText = typeof pct === 'number' && Number.isFinite(pct) ? pct : '--'
    return `额度已恢复（提前检测到窗口翻新），当前 5 小时窗口已用 ${pctText}%`
  }
  return '额度已恢复：5 小时窗口已翻新（等到截止时刻才退出）'
}

/** 组装唤醒 / 失败消息正文（首句状态声明 + 处置段 + 末句固定声明）。 */
export function buildWatchMessageContent(result: WatchMessageSource): string {
  if (result.reason === 'recovered' || result.reason === 'deadline') {
    return `[quota-watch 等待结束] ${recoveredHeadline(result)}\n${DISPOSAL_NOTE}\n${AUTOMATED_NOTE}`
  }
  // no-result 分流（card-01-2 / card-05-3 / card-08-1）：CLI 退出码 2 的四种成因经
  // watch.log 尾行标记分流（rr-4）——registry 面（含指纹不一致）指向重新执行
  // /quota-wait；帧校验失败如实说明字段；状态目录不可用指向数据目录权限/磁盘；
  // 无标记的退出码 2 与其余进程面失败保持原提示。
  const sentence = result.reason === 'no-result' && result.noResultCause === 'frame'
    ? `守望进程无结果结束（守望入参校验失败${result.noResultDetail ? `，字段 ${redactSecrets(flattenSingleLine(result.noResultDetail))}` : ''}；请检查后重新执行 /quota-wait）`
    : FAILURE_SENTENCES[result.reason === 'no-result'
      ? (result.noResultCause === 'registry' ? 'no-result-registry' : result.noResultCause === 'state-dir' ? 'no-result-state-dir' : 'no-result')
      : result.reason] ?? '守望异常结束'
  // hint 来自外部进程输出：单行化 + 截断 + 脱敏后才进正文（card-04-2 / 09-2）
  const rawHint = result.failure?.hint
  const hint = typeof rawHint === 'string' && rawHint !== ''
    ? `（${redactSecrets(flattenSingleLine(rawHint, HINT_DISPLAY_MAX_CHARS))}）`
    : ''
  return `[quota-watch 等待失败] ${sentence}${hint}\n把上述原因与恢复指引汇报给用户；不要反复重试，等待用户下一步指示。\n${AUTOMATED_NOTE}`
}

/** 投递 details 组装（结果文件字段校验后直投；畸形字段按 null 处理）。 */
export function buildWatchDetails(sessionId: string, result: WatchMessageSource): QuotaWatchFinishedDetails {
  const last = result.lastQuery ?? result.firstQuery
  return {
    sessionId,
    providerId: redactSecrets(flattenSingleLine(result.providerId, PROVIDER_ID_DISPLAY_MAX_CHARS)),
    reason: result.reason,
    untilMs: typeof result.untilMs === 'number' && Number.isFinite(result.untilMs) ? result.untilMs : null,
    expectedResetAt: typeof result.expectedResetAt === 'string' ? flattenSingleLine(result.expectedResetAt, EXPECTED_RESET_AT_MAX_CHARS) : null,
    fiveHour: isWatchFiveHourSnapshotValue(last) ? last : null,
  }
}

/** 幂等键（design.md：quota-watch:<sessionId>:<startedAtMs>）。 */
export function watchIdempotencyKey(sessionId: string, startedAtMs: number): string {
  return `${QUOTA_WATCH_KEY_PREFIX}:${sessionId}:${startedAtMs}`
}

/** 投递出口（端口 deliver 或直发兜底）；rejected 由调用方落 delivered=false 留待对账。 */
export async function deliverWatchFinished(
  pi: ExtensionAPI,
  msg: WatchMessage,
  idempotencyKey: string,
): Promise<{ delivered: true; deliveryId: string } | { delivered: false }> {
  const port = getDeliveryPort()
  if (port !== undefined) {
    const receipt = port.deliver(
      {
        id: idempotencyKey,
        timing: 'steer',
        payload: { kind: 'custom', customType: msg.customType, content: msg.content, display: msg.display, details: msg.details },
      },
      { onFailure: 'retain' },
    )
    if (receipt.kind === 'rejected') {
      logger.warn(`quota-watch delivery rejected by port (${receipt.reason}; key=${idempotencyKey}) — left for reconcile redelivery`)
      return { delivered: false }
    }
    if (receipt.kind !== 'accepted') {
      // swallowed = 同幂等键已在系统内（重复边沿），按已送达收口
      return { delivered: true, deliveryId: idempotencyKey }
    }
    return { delivered: true, deliveryId: receipt.id }
  }
  // 端口缺席（base-tool-enhance session_start 装配异常 / 版本混装窗口）：直发兜底
  // （steer 档同参形态，与主路径注入语义一致），warn 即修复信号。写侧契约断言
  // （C-ext-33 写侧兑现）：兜底路径同样过 producerSchema，违例 fail-fast 上抛——
  // 终态不落盘，记录留 running 由后续对账收口。
  logger.warn('delivery port not bound - quota-watch finished message falls back to direct send (no dedupe / no durability)', { idempotencyKey })
  assertDetails(QuotaWatchFinishedContract.producerSchema, QuotaWatchFinishedContract.customType, msg.details)
  await pi.sendMessage(
    { customType: msg.customType, content: msg.content, display: msg.display, details: msg.details },
    { deliverAs: 'steer', triggerTurn: true },
  )
  return { delivered: true, deliveryId: `direct:${idempotencyKey}` }
}
