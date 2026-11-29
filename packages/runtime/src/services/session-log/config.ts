/**
 * chat-log 配置读取（docs/chat-log/api.md「配置」节；启动读取，TAIJI_ 前缀已过
 * ENV_WHITELIST_PREFIXES 入站准入，不新增前缀）。
 *
 * - TAIJI_CHAT_LOG_ANCHOR_TURNS：冷启动种子读入的最后 N 个 turn（日志驻留窗口锚）；
 *   缺省回落 history-reader 既有 limitTurns 缺省（HISTORY_BUDGET.RECENT_TURNS）。
 * - TAIJI_CHAT_LOG_DELTA_MODE：`legacy`（旧逐条 delta 帧，本段默认）/ `batch`
 *   （message.delta_batch 新帧，perf-batch 枝实装）/ `both`（双发迁移期）。
 *   T-b1 段只读取登记（批帧发射器随 perf-batch 枝落地），发射行为不随本值变化。
 */
const DELTA_MODES = new Set(['legacy', 'batch', 'both'])

export type ChatLogDeltaMode = 'legacy' | 'batch' | 'both'

/** 解析 TAIJI_CHAT_LOG_DELTA_MODE（非法值回落 legacy，warn 一次由调用方定夺——此处静默回落与 logger parseLevel 同形态）。 */
export function parseChatLogDeltaMode(env: string | undefined): ChatLogDeltaMode {
  const v = (env ?? '').trim().toLowerCase()
  return DELTA_MODES.has(v) ? (v as ChatLogDeltaMode) : 'legacy'
}

/** 解析 TAIJI_CHAT_LOG_ANCHOR_TURNS（非正整数回落 undefined = 交给 history-reader 缺省窗口）。 */
export function parseChatLogAnchorTurns(env: string | undefined): number | undefined {
  const raw = Number(env)
  return Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/** 启动读取一次的配置快照（模块级惰性缓存——同一进程内 env 不热变，与 logger 同形态）。 */
let cached: { anchorTurns: number | undefined; deltaMode: ChatLogDeltaMode } | undefined

export function chatLogConfig(): { anchorTurns: number | undefined; deltaMode: ChatLogDeltaMode } {
  cached ??= {
    anchorTurns: parseChatLogAnchorTurns(process.env['TAIJI_CHAT_LOG_ANCHOR_TURNS']),
    deltaMode: parseChatLogDeltaMode(process.env['TAIJI_CHAT_LOG_DELTA_MODE']),
  }
  return cached
}
