/**
 * smart-context 扩展通知通道的 custom_message customType 单源（subagent-notify 词表同款跨层契约）。
 *
 * 契约两端（值逐字节依赖，改名 = 跨侧破坏性变更）：
 *   - 写侧：@zhushanwen/pi-smart-context extension（阈值/模型/压缩结果可见通知 +
 *     后台压缩落盘信号，均经 pi.sendMessage 落 custom_message entry 进 session JSONL）；
 *   - 读侧：taiji runtime event-interpreter（落盘信号分诊：customType + details.source
 *     双判据，命中后合成分界行帧）。
 *
 * 历史上 customType 常量只在扩展本地定义（runtime 分诊引入前无跨层消费者），收敛本单源
 * 后两侧 import 同一常量，值漂移结构性不可能（扩展侧 re-export 保持既有 import 路径不变）。
 */

/** smart-context 通知的送达 customType（对话流可见性由 display 字段区分，非 customType）。 */
export const SMART_CONTEXT_NOTICE_CUSTOM_TYPE = 'smart-context' as const

/** 后台压缩落盘信号的 details.source 取值：compaction entry 已 append 进 session 文件。 */
export const COMPACTION_ENTRY_APPENDED_SOURCE = 'compaction-entry-appended' as const

/** 落盘信号的判读结果（compactionId 缺失时 undefined，消费方走尾部兜底取最近 compaction entry）。 */
export interface CompactionPersistSignal { // oe-exempt:20261031:framework:extension-protocol 跨进程契约词表（写侧扩展 / 读侧 runtime 值依赖），协议契约层单实现合法
  compactionId?: string
  /**
   * 压缩后上下文 token 估算（落盘现场按 pi 同款公式计算：Σ estimateTokens over 压缩后
   * buildSessionProjection().messages，即 system 上下文 + 压缩摘要 + 保留消息；pi 锚点
   * agent-session.js:2435/:2724 同式）。runtime 用它在「压缩后无新 turn」窗口（pi
   * get_session_stats.contextUsage.tokens=null）内服务 context.update，替代无值占位帧
   * （否则前端「已用」显示 0）。缺省 = 扩展读不到投影（估算失败），runtime 维持占位帧语义。
   */
  tokensAfter?: number
}

/**
 * 防御性解析后台压缩落盘信号的 details（runtime 分诊判据，parseBgNotifyDetails 同款范式）。
 *
 * 命中 = source 为落盘信号词（customType 判定在消费方先行，本函数只裁 details）。
 * 非对象形态 / source 不符 → null（非目标信号）；compactionId 非串 → undefined（降级尾部兜底）；
 * tokensAfter 非有限数 → undefined（runtime 维持无值占位帧语义，不猜）。
 */
export function parseCompactionPersistSignal(details: unknown): CompactionPersistSignal | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null
  const d = details as Record<string, unknown>
  if (d.source !== COMPACTION_ENTRY_APPENDED_SOURCE) return null
  return {
    compactionId: typeof d.compactionId === 'string' ? d.compactionId : undefined,
    tokensAfter: typeof d.tokensAfter === 'number' && Number.isFinite(d.tokensAfter) ? d.tokensAfter : undefined,
  }
}

// ── 用户可见行的结构化载荷（写侧扩展 / 读侧 ui SystemNotice 共用）────────────────
//
// 为什么载荷要结构化而不是只给一段文本：user 可见行必须是有界短语 + mono meta + 悬停详情
// （DESIGN §6.1 方案 A）。短语与 meta 由 ui 按 i18n 组装，扩展只交付**事实**
// （数字、档位、建议动作），否则同一行会出现「扩展文案 vs ui 文案」两份措辞。
//
// 四类 source（与系统消息登记表 packages/extension-protocol/src/system-notices/registry.ts
// 的 smart-context 行逐条对应）：
//   - threshold-reminder   用户可见的档位提醒（扩展触发时刻的用量快照）
//   - compact-failed       压缩失败（终局事实 + 恢复动作）
//   - compact-busy         后台压缩进行中的幂等回执
//   - compact-start-failed 手动压缩启动失败（含原因）
export type SmartContextUserNoticeSource =
  | "threshold-reminder"
  | "compact-failed"
  | "compact-busy"
  | "compact-start-failed"

/** 用户行载荷（缺字段即降级：ui 只渲染拿得到的部分，不猜）。 */
export interface SmartContextNoticeDetails {
  /** 用途判别（决定 ui 走哪条短语分支）。 */
  source: SmartContextUserNoticeSource | string
  /** 触发时刻的上下文用量（token 数；压缩刚完成时可能缺失）。 */
  tokens?: number
  /** 模型窗口（token 数）。 */
  contextWindow?: number
  /** 用量百分比（0~100，一位小数由写侧 round）。 */
  percent?: number
  /** 本次越过的档位（token 绝对值数组，配置常量不是用量）。 */
  crossedTiers?: number[]
  /**
   * 越过的档位**在配置表里的绝对序号**（1-based，与 crossedTiers 同序）。
   *
   * 必须由写侧给出：ui 只知道「越过了哪几个值」，不知道这些值在用户配置里排第几——
   * 单独越过 600K 时它是第 3 档而不是第 1 档（用列表下标推断曾在提示条里输出
   * 「600K（第 1 档）」）。查不到序号（配置刚改过）时该项缺省，ui 只显示数值。
   */
  crossedTierOrdinals?: number[]
  /** 配置档位总数（用于「已越过 N / 共 M 档」）。 */
  tierCount?: number
  /** 触发时刻（epoch ms，用户行详情里显示，便于用户识别「这是刚才那一刻」）。 */
  firedAt?: number
  /** 建议动作（自然语言；进悬停详情，不进主体）。 */
  advice?: string
  /** 失败原因 / 启动失败原因（进悬停详情）。 */
  reason?: string
  /** 是否已触发自动压缩熔断（失败行 meta 用）。 */
  circuitBreakerOpen?: boolean
}

/** details 收窄为 Record（防御解析单点，与 parseBgNotifyDetails 同款）。 */
function asRecord(details: unknown): Record<string, unknown> | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null
  return details as Record<string, unknown>
}

/**
 * 防御性解析用户行载荷：非对象 / source 缺失或非串 → null（消费方走普通文本兜底，
 * 不静默丢消息）。其余字段逐个校验，畸形字段该项降级为 undefined（不整条丢弃——
 * 一个坏字段不该让整行消失）。
 */
export function parseSmartContextNoticeDetails(details: unknown): SmartContextNoticeDetails | null {
  const d = asRecord(details)
  if (!d || typeof d.source !== "string") return null
  const num = (key: string): number | undefined => (typeof d[key] === "number" && Number.isFinite(d[key] as number) ? (d[key] as number) : undefined)
  const str = (key: string): string | undefined => (typeof d[key] === "string" && d[key] !== "" ? (d[key] as string) : undefined)
  const crossed = Array.isArray(d.crossedTiers)
    ? (d.crossedTiers as unknown[]).filter((t): t is number => typeof t === "number" && Number.isFinite(t))
    : undefined
  const ordinals = Array.isArray(d.crossedTierOrdinals)
    ? (d.crossedTierOrdinals as unknown[]).filter(
      (t): t is number => typeof t === "number" && Number.isInteger(t) && t > 0,
    )
    : undefined
  return {
    source: d.source,
    tokens: num("tokens"),
    contextWindow: num("contextWindow"),
    percent: num("percent"),
    ...(crossed && crossed.length > 0 && { crossedTiers: crossed }),
    ...(ordinals && ordinals.length > 0 && { crossedTierOrdinals: ordinals }),
    tierCount: num("tierCount"),
    firedAt: num("firedAt"),
    advice: str("advice"),
    reason: str("reason"),
    ...(typeof d.circuitBreakerOpen === "boolean" && { circuitBreakerOpen: d.circuitBreakerOpen }),
  }
}
