/**
 * chat-log 配置读取（docs/chat-log/api.md「配置」节；启动读取，TAIJI_ 前缀已过
 * ENV_WHITELIST_PREFIXES 入站准入，不新增前缀）。
 *
 * - TAIJI_CHAT_LOG_ANCHOR_TURNS：冷启动种子读入的最后 N 个 turn（日志驻留窗口锚）；
 *   缺省回落 history-reader 既有 limitTurns 缺省（HISTORY_BUDGET.RECENT_TURNS）。
 *
 * delta 通道无配置项：迁移对照期（legacy 逐条帧 / both 双发）已按 design.md U9 结束，
 * `message.delta_batch` 是唯一形态。
 */

/** 解析 TAIJI_CHAT_LOG_ANCHOR_TURNS（非正整数回落 undefined = 交给 history-reader 缺省窗口）。 */
export function parseChatLogAnchorTurns(env: string | undefined): number | undefined {
  const raw = Number(env)
  return Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/** 启动读取一次的配置快照（模块级惰性缓存——同一进程内 env 不热变，与 logger 同形态）。 */
let cached: { anchorTurns: number | undefined } | undefined

export function chatLogConfig(): { anchorTurns: number | undefined } {
  cached ??= {
    anchorTurns: parseChatLogAnchorTurns(process.env['TAIJI_CHAT_LOG_ANCHOR_TURNS']),
  }
  return cached
}
