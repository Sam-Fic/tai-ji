/**
 * 起守望工具 quota_wait_arm（G6 / B-detect；api.md「工具」节全定义）。
 *
 * 与 /quota-wait 命令是同一个动作的两个入口：execute 把 provider / until 交给与命令
 * 共用的 QuotaWatchService.arm 处理函数（design.md 非功能表「起守望工具与命令共用
 * 同一处理函数」行——单名额判定与主候选解析只有一份，不漂移）。差别只在出口：命令把
 * 回执交给界面提示，工具把回执作为工具结果交还模型；解析或启动失败直接 throw（错误
 * 消息与命令的 error 回执逐字相同，B61 throw 范式）。
 *
 * exposure 不写取缺省 direct（design.md「对比六」选定行：注册即激活，每轮请求声明给
 * 模型——工具必须在提醒被读到的那次请求里就可调用；例外登记见 docs/CONTEXT.md
 * deferred 分级名单）。取消与状态查询不提供（只经 /quota-wait stop，api.md）。
 */

import { Static, Type } from 'typebox'
import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'

import { isValidProviderId, PROVIDER_ID_MAX_LENGTH, QUOTA_WAIT_USAGE_LINE } from './command.ts'
import type { QuotaWatchService } from './arm.ts'
import { QUOTA_WATCH_TOOL_NAME } from './hint.ts'
import { QUOTA_WATCH_MIN_LEAD_MS } from './quota-watch-constants.ts'
import { SAFE_ECHO_MAX_CHARS, displayProviderId, flattenSingleLine, redactSecrets, safeEcho } from './display-text.ts'
import { parseUntil } from './until-parse.ts'

/** 参数 schema（api.md「工具」节：Type.Object 顶层，provider / until 均可选，禁多余键）。 */
export const QuotaWaitArmParams = Type.Object({
  provider: Type.Optional(Type.String({ description: 'Taiji provider id to watch (e.g. "glm"). Omit to watch the current model, resolving the route primary candidate for aggregated routes.' })),
  until: Type.Optional(Type.String({ description: 'Deadline: relative duration ("+2m", "+1h"), clock time ("18:11"), or absolute ("2026-12-08T09:00"). Omit to wait until the 5-hour window resets.' })),
}, { additionalProperties: false })

export type QuotaWaitArmParamsT = Static<typeof QuotaWaitArmParams>

/** 工具参数解析结果（解析失败 errorText 与命令的 error 回执逐字相同）。 */
export type ParsedQuotaWaitToolParams =
  | { ok: true; explicitProviderId: string | null; untilMs: number | null }
  | { ok: false; errorText: string }

/**
 * 工具参数解析（纯函数，单测覆盖）：provider 文法 = 命令的 <provider-id>；until 文法 =
 * 命令的 <until>（同一 parseUntil 单源）。两参数都可省略（缺省语义同命令）。
 */
export function parseQuotaWaitToolParams(
  params: { provider?: string; until?: string },
  nowMs: number,
  minLeadMs: number = QUOTA_WATCH_MIN_LEAD_MS,
): ParsedQuotaWaitToolParams {
  const providerId = params.provider
  if (providerId !== undefined && !isValidProviderId(providerId)) {
    const detail = providerId.length > PROVIDER_ID_MAX_LENGTH
      ? `provider id 过长（最多 ${PROVIDER_ID_MAX_LENGTH} 字符）`
      : `provider id 形态不合法：${safeEcho(providerId)}`
    return { ok: false, errorText: `${detail}。${QUOTA_WAIT_USAGE_LINE}` }
  }
  let untilMs: number | null = null
  if (params.until !== undefined) {
    const until = parseUntil(params.until, nowMs, minLeadMs)
    if (!until.ok) {
      return { ok: false, errorText: `截止时刻无法识别（${safeEcho(params.until, SAFE_ECHO_MAX_CHARS)}）：${until.reason}。${QUOTA_WAIT_USAGE_LINE}` }
    }
    untilMs = until.untilMs
  }
  return { ok: true, explicitProviderId: providerId ?? null, untilMs }
}

/**
 * 工具 execute 返回 details（api.md「工具」节回执结构）：与同特性 QuotaWatchHintDetails
 * （hint.ts）/ QuotaWatchFinishedDetails（deliver.ts）同一套具名 details 约定
 * （extension-conventions.md「命名约定」：工具详情 = XxxDetails）——经 execute 返回值
 * 挂 ToolDefinition 泛型 TDetails（types.d.ts execute(): Promise<AgentToolResult<TDetails>>）。
 */
export interface QuotaWaitArmDetails {
  /** 模型可见单行摘要：provider 位经 displayProviderId + redactSecrets，整句再 flattenSingleLine 压平。 */
  summary: string
  /** armed = 本次启动成功；running = 单名额已被占（回执为运行中回执，未新起守望）。 */
  status: 'armed' | 'running'
  /** 脱敏后的 provider 显示 id；占位窗口的 busy 回执 provider/until 暂不可知，显式 null（M3）。 */
  providerId: string | null
  /** 守望截止时刻（epoch ms）；未显式给 until 的 5 小时窗口重置守望 = null。 */
  untilMs: number | null
}

/**
 * 注册 quota_wait_arm（factory 顶层调用；service 经 getter 取——registerTool 时点
 * session 未装配，与 scheduler 同形态）。
 */
export function registerQuotaWaitArmTool(pi: ExtensionAPI, getService: () => QuotaWatchService | null): void {
  pi.registerTool({
    name: QUOTA_WATCH_TOOL_NAME,
    label: 'Quota Watch',
    description:
      'Arm a quota watch: a background process waits until the provider quota recovers (5-hour window resets) ' +
      'or an explicit deadline passes, then this session receives a notification and can continue. ' +
      'Call it when a quota-watch hint reports an endpoint blocked by quota and the task needs to wait for it, ' +
      'or when the user asks to wait for a provider quota reset. ' +
      'Only one watch can run per session: if one is already running, the running receipt is returned instead of starting a second. ' +
      'Both parameters are optional with the same semantics as the /quota-wait command. ' +
      'Do not call this to poll current quota status — read the quota-watch hint or ask the user instead. ' +
      'If a running receipt is returned, do not retry arming — wait for the notification, or use /quota-wait stop to cancel the watch.',
    parameters: QuotaWaitArmParams,
    // executionMode sequential（api.md「工具」节）：守望启动要占名额并写状态文件，
    // 不与其他工具调用并行执行。
    executionMode: 'sequential',
    async execute(_toolCallId: string, params: QuotaWaitArmParamsT, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx: ExtensionToolContext) {
      const service = getService()
      if (service === null) throw new Error('provider-aggregation 守望服务未初始化（扩展加载期异常），请重载会话重试')
      const parsed = parseQuotaWaitToolParams(params, Date.now())
      if (!parsed.ok) throw new Error(parsed.errorText)
      // 与命令同一处理函数（单名额判定、主候选解析、取凭据、启动子进程、写 running）
      const result = await service.arm({
        sessionId: ctx.sessionManager.getSessionId(),
        explicitProviderId: parsed.explicitProviderId,
        untilMs: parsed.untilMs,
        ctx,
      })
      if (result.level === 'error') throw new Error(result.text)
      // details 是模型可见文本：provider 位与回执 content 同一套处理（card-04-1 工具
      // 出口补齐，M2）——单行化 + 字符集收窄 + 脱敏，summary 整体再压平兜底。占位窗口
      // 的 busy 回执 provider/until 暂不可知，显式 null，summary 不带「for …」（M3）。
      const armed = result.alreadyRunning !== true
      const displayId = result.providerId === undefined || result.providerId === null
        ? null
        : redactSecrets(displayProviderId(result.providerId))
      const summary = flattenSingleLine(displayId !== null
        ? armed ? `Armed quota watch for ${displayId}` : `Quota watch already running for ${displayId}`
        : armed ? 'Quota watch armed' : 'Quota watch already running')
      const details: QuotaWaitArmDetails = {
        summary,
        status: armed ? 'armed' : 'running',
        providerId: displayId,
        untilMs: result.untilMs ?? null,
      }
      return {
        content: [{ type: 'text', text: result.text }],
        details,
      }
    },
  })
}
