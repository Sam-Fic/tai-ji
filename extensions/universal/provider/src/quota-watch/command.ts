/**
 * `/quota-wait` 命令注册与参数解析（api.md「命令」节；G1：处理函数同步完成参数校验、
 * 守望对象解析与子进程启动，全程不经过模型）。
 *
 * 参数文法：`stop` 子命令；`[<provider-id>] [<until>]`；只给一个参数先按 `<until>`
 * 文法匹配、匹配不上按 `<provider-id>` 处理；第三个及以后参数 / 两种文法都对不上 →
 * 用法回执，零进程启动。provider id 字符集 `[A-Za-z0-9][A-Za-z0-9._-]*`。
 *
 * 错误通道（B31 先例）：rpc / tui 只有 ctx.ui.notify；json / print 必须抛错（notify
 * 是 no-op，stderr 是唯一可见通道）。
 */

import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { PROVIDER_ID_PATTERN } from '@zhushanwen/extension-protocol/provider-store-paths'
import { toErrorMessage } from '@zhushanwen/pi-ext-kit/guards'

import { receipt, type QuotaWatchReceipt, type QuotaWatchService } from './arm.ts'
import { SAFE_ECHO_MAX_CHARS, safeEcho } from './display-text.ts'
import { QUOTA_WATCH_MIN_LEAD_MS } from './quota-watch-constants.ts'
import { parseUntil } from './until-parse.ts'

const USAGE_LINE = '用法：/quota-wait [<provider-id>] [+2m 或 18:11]；/quota-wait stop 取消'
/** 起守望位置参数上限（provider-id + until 两 token；超出即用法回执）。 */
const ARM_TOKEN_MAX = 2
/** provider id 长度上限（card-06-1：无上界时 3000 字符也能过文法）；显式边界回执。 */
export const PROVIDER_ID_MAX_LENGTH = 128

/** provider id 合法性（字符集 + 长度上界；命令与工具共用）。 */
export function isValidProviderId(value: string): boolean {
  return value.length <= PROVIDER_ID_MAX_LENGTH && PROVIDER_ID_PATTERN.test(value)
}

/** 用法行（起守望工具与命令共用同一文法——api.md「工具」节：取值与文法同命令位置参数）。 */
export { USAGE_LINE as QUOTA_WAIT_USAGE_LINE }

/**
 * taiji GUI 用户消息尾附的投递身份标记（`<!--taiji:msg:<uuid>-->`，投递通道尾附）。
 * [窄镜像 shared message-identity（MESSAGE_MARKER_PREFIX/SUFFIX + MESSAGE_ID_UUID_SEGMENT），
 * 登记 check-cross-process-literals]——本包独立发布不依赖 @taiji/shared，前缀常量与 uuid
 * 段手抄；漂移防线 = 前缀字面量经 check-cross-process-literals 单向核对单源 +
 * quota-watch-protocol-parity.test.ts 轴③（读双源对拍前后缀与 uuid 段）。锚定全串
 * （tokenize 逐 token 判定）；legacy `u-<uuid>` 前缀形态只读兼容（旧会话文本仍带它），
 * 大小写归一（历史大写 hex 同认）；非 uuid 形态（旧 `m-` 收养）不剥。GUI 形态下 pi 把
 * 用户原文（含标记）原样传给扩展命令 handler，标记对参数文法是纯传输噪声——不剥则
 * 任意 GUI 调用都多出一个参数 token（T1 真机实证）。
 */
const MESSAGE_MARKER_PREFIX = '<!--taiji:msg:'
const MESSAGE_MARKER_SUFFIX = '-->'
const MESSAGE_ID_UUID_SEGMENT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const GUI_DELIVERY_MARKER_TOKEN = new RegExp(
  `^${MESSAGE_MARKER_PREFIX}(?:u-)?${MESSAGE_ID_UUID_SEGMENT}${MESSAGE_MARKER_SUFFIX}$`,
  'i',
)

/** 空白分词（命令参数不含引号语义——provider id 与时刻文法都是无空格 token）；
 * 投递身份标记 token 在此剥离。 */
function tokenize(args: string): string[] {
  return args.trim().split(/\s+/).filter((t) => t !== '' && !GUI_DELIVERY_MARKER_TOKEN.test(t))
}

export type ParsedQuotaWaitArgs = { // oe-exempt:20261207:framework:命令参数解析契约，单实现为设计终态
  kind: 'stop'
  explicitProviderId: null
  untilMs: null
  /** 非空 = 解析失败（回执 error，零动作）。 */
  receipt: QuotaWatchReceipt | null
} | {
  kind: 'arm'
  explicitProviderId: string | null
  untilMs: number | null
  /** 非空 = 解析失败（回执 error，零进程启动）。 */
  receipt: QuotaWatchReceipt | null
}

/**
 * 参数解析（纯函数，单测覆盖）：token 序列 → stop / arm 意图 + 已解析的 provider 与
 * until。解析失败时 receipt 非空、其余位清零。
 */
export function parseQuotaWaitArgs(args: string, nowMs: number, minLeadMs: number = QUOTA_WATCH_MIN_LEAD_MS): ParsedQuotaWaitArgs {
  const tokens = tokenize(args)
  if (tokens.length === 0) {
    // 两参都可省（api.md 命令文法）：无参数 = 按主候选定义解析当前模型，守到窗口翻新
    return { kind: 'arm', explicitProviderId: null, untilMs: null, receipt: null }
  }
  const first = tokens[0]!
  if (first.toLowerCase() === 'stop') {
    if (tokens.length > 1) return { kind: 'stop', explicitProviderId: null, untilMs: null, receipt: receiptUsage(`stop 不接受额外参数：${safeEcho(tokens.slice(1).join(' '))}`) }
    return { kind: 'stop', explicitProviderId: null, untilMs: null, receipt: null }
  }
  if (tokens.length > ARM_TOKEN_MAX) {
    return { kind: 'arm', explicitProviderId: null, untilMs: null, receipt: receiptUsage(`参数过多：${safeEcho(tokens.slice(ARM_TOKEN_MAX).join(' '))}`) }
  }
  if (tokens.length === 1) {
    // 单参数：先按 <until> 文法匹配，匹配不上按 <provider-id> 处理
    const until = parseUntil(first, nowMs, minLeadMs)
    if (until.ok) return { kind: 'arm', explicitProviderId: null, untilMs: until.untilMs, receipt: null }
    if (isValidProviderId(first)) return { kind: 'arm', explicitProviderId: first, untilMs: null, receipt: null }
    if (first.length > PROVIDER_ID_MAX_LENGTH) {
      return {
        kind: 'arm',
        explicitProviderId: null,
        untilMs: null,
        receipt: receiptUsage(`provider id 过长（最多 ${PROVIDER_ID_MAX_LENGTH} 字符）`),
      }
    }
    return {
      kind: 'arm',
      explicitProviderId: null,
      untilMs: null,
      receipt: receipt(`error`, `截止时刻无法识别（${safeEcho(first, SAFE_ECHO_MAX_CHARS)}）：${until.reason}。${USAGE_LINE}`),
    }
  }
  // 双参数：第一个是 provider-id，第二个是 until
  const providerId = first
  if (!isValidProviderId(providerId)) {
    const detail = providerId.length > PROVIDER_ID_MAX_LENGTH
      ? `provider id 过长（最多 ${PROVIDER_ID_MAX_LENGTH} 字符）`
      : `provider id 形态不合法：${safeEcho(providerId)}`
    return { kind: 'arm', explicitProviderId: null, untilMs: null, receipt: receiptUsage(detail) }
  }
  const until = parseUntil(tokens[1]!, nowMs, minLeadMs)
  if (!until.ok) {
    return { kind: 'arm', explicitProviderId: null, untilMs: null, receipt: receipt(`error`, `截止时刻无法识别（${safeEcho(tokens[1]!, SAFE_ECHO_MAX_CHARS)}）：${until.reason}。${USAGE_LINE}`) }
  }
  return { kind: 'arm', explicitProviderId: providerId, untilMs: until.untilMs, receipt: null }
}

function receiptUsage(detail: string): QuotaWatchReceipt {
  return { level: 'error' as const, text: `${detail}。${USAGE_LINE}` }
}

function receiptFromError(err: unknown): QuotaWatchReceipt {
  return { level: 'error' as const, text: safeEcho(toErrorMessage(err)) }
}

/** 回执出口（mode 分流：rpc/tui → notify；json/print → throw）。 */
function emitReceipt(ctx: ExtensionCommandContext, result: QuotaWatchReceipt): void {
  if (result.level === 'error' && (ctx.mode === 'json' || ctx.mode === 'print')) {
    throw new Error(result.text)
  }
  // notify 返回 void（pi ExtensionUIContext 契约）；warning 与 error 同通道透传
  ctx.ui.notify(result.text, result.level)
}

/**
 * 注册 `/quota-wait`（factory 顶层调用；service 经 getter 取——registerCommand 时点
 * session 未装配，与 scheduler 同形态）。
 */
export function registerQuotaWaitCommand(pi: ExtensionAPI, getService: () => QuotaWatchService | null): void {
  pi.registerCommand('quota-wait', {
    description: '启动一次额度守望：独立子进程里等 5 小时窗口翻新（或额度提前恢复 / 到截止时刻）后唤醒本会话',
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      try {
        const service = getService()
        if (service === null) throw new Error('provider-aggregation 守望服务未初始化（扩展加载期异常），请重载会话重试')
        const parsed = parseQuotaWaitArgs(args, Date.now())
        if (parsed.receipt !== null) {
          emitReceipt(ctx, parsed.receipt)
          return
        }
        if (parsed.kind === 'stop') {
          emitReceipt(ctx, await service.stop(ctx.sessionManager.getSessionId()))
          return
        }
        emitReceipt(ctx, await service.arm({
          sessionId: ctx.sessionManager.getSessionId(),
          explicitProviderId: parsed.explicitProviderId,
          untilMs: parsed.untilMs,
          ctx,
        }))
      } catch (err) {
        if (ctx.mode === 'json' || ctx.mode === 'print') throw err
        emitReceipt(ctx, receiptFromError(err))
      }
    },
  })
}
