/**
 * 消息 outbox 契约（设计锁定，实现期不改）：未送达消息的唯一持久形态与纯函数语义。
 *
 * 持久化两段（唯一权威源）：
 * - 未送达（pending）：taiji 侧 outbox，每 session 一个 JSON 文件
 *   `<ext-sessions>/<sessionId>/outbox.json`（tmp+rename 原子写），形状
 *   `{ pending: OutboxMessage[], lastDelivered: OutboxMessage | null }`。
 * - 已送达：pi 会话文件的 user entry（文本尾含 shared `markerLiteral(messageId)` 标记），taiji 不留副本。
 *
 * 状态推导：outbox 有记录 = 未送达（attempted 区分未投/已交 pi）；outbox 无且 pi 文件有 =
 * delivered；lastDelivered 槽 = 已 delivered 未验证（单槽，随下一次送达替换）。失败只是记录上的
 * lastError（留 pending，可重试同 id）；撤销 = 删 outbox 记录 + 尽力收回 pi 队列。
 *
 * 启动校验：读 outbox.json，对 pending 与 lastDelivered 按 messageId 查 pi entries / 会话文件：
 * 命中 → 删除 / 清槽；缺失 → 重发同 id；查不到定论（pi 存活且忙）→ 推迟到下一个事件边沿再查，
 * 不设时间窗。本文件只定义记录形状与纯函数，磁盘 I/O 由 runtime 侧实现 OutboxStorage。
 *
 * 依赖纪律：本包对 workspace 的唯一运行时依赖 = `@zhushanwen/session-core`（投递四态投影
 * 唯一状态机所在零依赖 facet 包，与子代理 chat 承诺队列共用同一台机）；segments 以不透明
 * 数组透传（展示数据，不参与投递判定）。
 */
import {
  attemptedFacts,
  deliveredFacts,
  failedFacts,
  factsFromOutboxMessage,
} from '@zhushanwen/session-core'

/**
 * 投递意图（outbox 持久字段）：turn 边界抢占 / run 结束后注入。
 *
 * 零 pi 依赖纪律的登记例外（与 types.ts DeliveryIntent 是两套词表，词形取底层
 * streaming-behavior 名）：outbox 记录是磁盘契约，词表已锁定；两套词表的唯一转换点 =
 * runtime `session-delivery-registry.ts` 的 `toStreamingBehavior` / `deliveryIntentOf`
 * （勿在别处再写第三套映射）。
 */
export type OutboxIntent = 'steer' | 'followUp'

/** outbox 记录 = 一条未送达消息的完整持久形态（字段即最小集合，无终局行 / 无 rev / 无状态枚举）。 */
export interface OutboxMessage { // oe-exempt:20261220:framework:outbox 持久契约类型（locked skeleton，接口先立单实现常态）
  messageId: string
  content: string
  /** 图片附件（base64 data + mimeType）；显式契约字段（旧记录 meta.images 只读兼容回落）。 */
  images?: ReadonlyArray<{ data: string; mimeType: string }>
  /** 展示数据（图片 / 文件 / 技能芯片段），runtime 原样透传、不参与送达判定。 */
  segments?: readonly unknown[]
  intent: OutboxIntent
  /** 受理时刻（epoch ms）；启动重发按 createdAt 升序保持原提交序。 */
  createdAt: number
  /** 是否曾交给 pi（持久化布尔位：启动校验据此区分「从未发出」与「可能仍在 pi 内存队列」）。 */
  attempted: boolean
  /** 最近一次明确失败的错误文本（仍是 pending 记录，可重试同 id）。 */
  lastError?: string
  /** 透传元数据（通知债权锚 notifyId / parentSid 等由调用方自解释，本包零读取零加工）。 */
  meta?: Record<string, unknown>
}

/** outbox 文件根形状：只有 pending 与单槽，无终局行 / 索引 / rev。 */
export interface OutboxState { // oe-exempt:20261220:framework:outbox 持久契约类型（locked skeleton，接口先立单实现常态）
  pending: OutboxMessage[]
  lastDelivered: OutboxMessage | null
}

/**
 * 磁盘 I/O 端口（同步形态；唯一实现 = runtime `outbox-store.ts` `createOutboxStore`：
 * 每 session 一个 outbox.json，tmp+rename 原子写）。
 */
export interface OutboxStorage { // oe-exempt:20261220:framework:outbox 持久契约端口（契约包零实现，实现归 runtime outbox-store）
  load(sessionId: string): OutboxState
  save(sessionId: string, state: OutboxState): void
}

/** outbox 文件名（session 存储树内，随会话整树删除）。 */
export const OUTBOX_FILE_NAME = 'outbox.json'

/** 空 outbox 状态。 */
export function createEmptyOutboxState(): OutboxState {
  return { pending: [], lastDelivered: null }
}

/** 写入或覆盖一条 pending 记录（同 messageId 幂等替换；返回新对象，不改入参）。 */
export function upsertPending(state: OutboxState, message: OutboxMessage): OutboxState {
  const index = state.pending.findIndex((m) => m.messageId === message.messageId)
  const pending = index === -1
    ? [...state.pending, message]
    : state.pending.map((m, i) => (i === index ? message : m))
  return { pending, lastDelivered: state.lastDelivered }
}

/** 删除一条 pending 记录（撤销 / 已确认送达后清理）。 */
export function removePending(state: OutboxState, messageId: string): OutboxState {
  const pending = state.pending.filter((m) => m.messageId !== messageId)
  if (pending.length === state.pending.length) return state
  return { pending, lastDelivered: state.lastDelivered }
}

/** 标记一条 pending 记录已交给 pi（attempted=true）；重投受理成功时清除 lastError。 */
export function markAttempted(state: OutboxState, messageId: string, lastError?: string): OutboxState {
  let changed = false
  const pending = state.pending.map((m) => {
    if (m.messageId !== messageId) return m
    changed = true
    // 唯一状态机的 attempted 转移（置 true 兼清/写 lastError）
    const facts = attemptedFacts(factsFromOutboxMessage(m), lastError)
    const next: OutboxMessage = { ...m, attempted: facts.attempted }
    if (facts.lastError !== undefined) next.lastError = facts.lastError
    else delete next.lastError
    return next
  })
  if (!changed) return state
  return { pending, lastDelivered: state.lastDelivered }
}

/**
 * 记录一次明确失败（消息被 pi 拒绝、未进入通道）：只写 lastError，不改 attempted
 * ——失败的消息从未交给 pi，attempted 保持原值（false），撤销/编辑/重试仍可走未入队分支。
 */
export function markLastError(state: OutboxState, messageId: string, lastError: string): OutboxState {
  let changed = false
  const pending = state.pending.map((m) => {
    if (m.messageId !== messageId) return m
    changed = true
    const facts = failedFacts(factsFromOutboxMessage(m), lastError)
    return { ...m, attempted: facts.attempted, lastError: facts.lastError }
  })
  if (!changed) return state
  return { pending, lastDelivered: state.lastDelivered }
}

/**
 * 送达确认（message_end(user) 即 delivered）：把 pending 记录移入单槽 lastDelivered。
 * 槽随下一次送达替换；记录不在 pending 时状态不变。
 */
export function markDeliveredSlot(state: OutboxState, messageId: string): OutboxState {
  const target = state.pending.find((m) => m.messageId === messageId)
  if (!target) return state
  const facts = deliveredFacts(factsFromOutboxMessage(target))
  const delivered: OutboxMessage = { ...target, attempted: facts.attempted }
  delete delivered.lastError
  return {
    pending: state.pending.filter((m) => m.messageId !== messageId),
    lastDelivered: delivered,
  }
}

/** 清空单槽（启动校验确认槽内 messageId 已落盘后调用）。 */
export function clearDeliveredSlot(state: OutboxState): OutboxState {
  if (state.lastDelivered === null) return state
  return { pending: state.pending, lastDelivered: null }
}

/** 启动校验时单个 messageId 在 pi 侧的存在性判定结果。 */
export type OutboxPresence = 'present' | 'absent' | 'unknown'

/** 存在性探测端口（runtime 按 pi entries / 会话文件查；查不到定论时返回 'unknown'）。 */
export type OutboxPresenceProbe = (messageId: string) => OutboxPresence

/** 启动校验计划：nextState 是应用判定后的新 outbox，resend 按 createdAt 升序待重发同 id。 */
export interface StartupPlan { // oe-exempt:20261220:framework:outbox 持久契约类型（locked skeleton，接口先立单实现常态）
  nextState: OutboxState
  resend: OutboxMessage[]
  verified: string[]
  deferred: string[]
}

/**
 * 启动单槽校验的纯函数核心：按 probe 结果收敛 outbox 并产出重发计划。
 *
 * - present：已落盘 → pending 记录删除 / 单槽清空，记入 verified。
 * - absent：未落盘 → 留在 pending（单槽记录移回 pending，attempted 置真）并进入 resend，同 id 重发。
 * - unknown：无法定论（pi 存活且忙）→ 原样保留（pending 留 pending / 单槽留单槽）并记入 deferred，
 *   由调用方等下一个事件边沿再查，不做时间窗推测。
 */
export function takeStartupPlan(state: OutboxState, probe: OutboxPresenceProbe): StartupPlan {
  const verified: string[] = []
  const deferred: string[] = []
  const resend: OutboxMessage[] = []
  const remaining: OutboxMessage[] = []

  for (const message of state.pending) {
    const presence = probe(message.messageId)
    if (presence === 'present') {
      verified.push(message.messageId)
      continue
    }
    remaining.push(message)
    if (presence === 'unknown') deferred.push(message.messageId)
    else resend.push(message)
  }

  let lastDelivered = state.lastDelivered
  if (lastDelivered !== null) {
    const presence = probe(lastDelivered.messageId)
    if (presence === 'present') {
      verified.push(lastDelivered.messageId)
      lastDelivered = null
    } else if (presence === 'unknown') {
      deferred.push(lastDelivered.messageId)
    } else {
      // 槽记录复活重发：与「已交 pi」事实一致（attempted 置真 + 清 lastError），不回退 attempted
      const facts = attemptedFacts(factsFromOutboxMessage(lastDelivered))
      const revived: OutboxMessage = { ...lastDelivered, attempted: facts.attempted }
      delete revived.lastError
      remaining.push(revived)
      resend.push(revived)
      lastDelivered = null
    }
  }

  resend.sort((a, b) => a.createdAt - b.createdAt)
  return { nextState: { pending: remaining, lastDelivered }, resend, verified, deferred }
}
