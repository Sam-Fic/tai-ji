/**
 * chat-log 配置读取（docs/chat-log/api.md「配置」节；启动读取，TAIJI_ 前缀已过
 * ENV_WHITELIST_PREFIXES 入站准入，不新增前缀）。
 *
 * - TAIJI_CHAT_LOG_ANCHOR_TURNS：冷启动种子读入的最后 N 个 turn（日志驻留窗口锚）；
 *   缺省回落 history-reader 既有 limitTurns 缺省（HISTORY_BUDGET.RECENT_TURNS）。
 * - TAIJI_CHAT_LOG_DELTA_MODE：delta 通道形态（缺省 `batch`，perf-batch 枝起）：
 *   - `batch` = `message.delta_batch`（每 event-loop 拍一帧，携带 `from` 偏移锚）。缺省值。
 *   - `legacy` = 旧逐条 `message.text_delta` / `message.thinking_delta` 帧（迁移对照期
 *     的改造前形态；runtime 仍给逐条帧补 `from`，消费方据此启用偏移门控）。
 *   - `both` = 双发（批 + 逐条，迁移期）。两条通道携带同一串 (from, text)，消费方按
 *     `block.len === from` 门控，同一条 delta 恒只落地一次，无需额外去重状态。
 */
const DELTA_MODES = new Set(['legacy', 'batch', 'both'])

export type ChatLogDeltaMode = 'legacy' | 'batch' | 'both'

/**
 * 解析 TAIJI_CHAT_LOG_DELTA_MODE（非法值回落 batch，warn 一次由调用方定夺——此处静默回落
 * 与 logger parseLevel 同形态）。
 *
 * 缺省 `batch`（perf-batch 枝）：新形态是偏移幂等 + 分块链表 + 一批一次响应式触发的载体，
 * legacy 只作迁移对照。回退到 legacy 的开关留给显式 env，不做「检测到旧消费方就降级」的
 * 自动判别（ADR-0122 不做补偿性猜测）。
 */
export function parseChatLogDeltaMode(env: string | undefined): ChatLogDeltaMode {
  const v = (env ?? '').trim().toLowerCase()
  return DELTA_MODES.has(v) ? (v as ChatLogDeltaMode) : 'batch'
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
