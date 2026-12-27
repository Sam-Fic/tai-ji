/**
 * Delivery 四态投影（唯一实现，两写侧共用：主会话 outbox + 子代理 chat 承诺队列）。
 *
 * 四态是投影不是持久枚举（持久事实：outbox 记录 / 子代理 JSONL 记录 + 终局集）：
 * - delivered：存在终局事实（delivered=true / terminal=true）；
 * - failed：lastError 非空（首败可见面）；
 * - delivering：已交通道（attempted=true）且无失败；
 * - queued：未提交 / 重新加载后无 attempted / 无终局。
 *
 * 纯函数零 IO：终局事实由调用方显式取自 DiskDeliveryStore.hasTerminal / loadTerminalIds
 * （投影不自行折叠 settled/ack/ok 行，防第二状态源）。attempted 一旦 true 单调不回退。
 *
 * 适配器入参是结构化最小类型（不反向依赖 session-delivery / subagent-core 的磁盘契约类型）：
 * 唯一状态机落零依赖 facet 包，避免 subagent-core 因依赖闭包红线镜像第二台机。
 */
export type DeliveryProjectionState = 'queued' | 'delivering' | 'delivered' | 'failed'

export interface DeliveryFacts { // oe-exempt:20261227:framework:delivery projection facts contract
  present: boolean
  delivered: boolean
  attempted: boolean
  lastError?: string
}

/** 主会话内核条目最小面（state + attempted/lastError）。 */
export interface DeliveryEntryLike { // oe-exempt:20261227:framework:delivery projection adapter input contract
  state: string
  attempted?: boolean
  lastError?: string
}

/** 主会话 outbox 记录最小面（attempted 持久位 + lastError 可见面）。 */
export interface OutboxMessageLike { // oe-exempt:20261227:framework:delivery projection adapter input contract
  attempted: boolean
  lastError?: string
}

/** 子代理 JSONL 记录最小面（记录本身无持久 attempted/lastError）。 */
export interface DeliveryStoreRecordLike { // oe-exempt:20261227:framework:delivery projection adapter input contract
  id?: string
}

export function initialDeliveryFacts(): DeliveryFacts {
  return { present: false, delivered: false, attempted: false }
}

export function projectDeliveryState(facts: DeliveryFacts): DeliveryProjectionState {
  if (facts.delivered) return 'delivered'
  if (typeof facts.lastError === 'string' && facts.lastError !== '') return 'failed'
  if (facts.attempted) return 'delivering'
  return 'queued'
}

/** dispatchAccepted：置 attempted 并清 lastError（显式传入 lastError 时覆盖写入）。 */
export function attemptedFacts(facts: DeliveryFacts, lastError?: string): DeliveryFacts {
  const next: DeliveryFacts = { ...facts, attempted: true }
  if (lastError !== undefined) next.lastError = lastError
  else delete next.lastError
  return next
}

/** dispatchFailed：只写 lastError，attempted 不变（失败的消息从未交给通道的语义由 attempted 原值承载）。 */
export function failedFacts(facts: DeliveryFacts, lastError: string): DeliveryFacts {
  return { ...facts, lastError }
}

/** deferral：恒等（无锚 / 读取失败 / 无法裁决期间不改任何事实）。 */
export function deferralFacts(facts: DeliveryFacts): DeliveryFacts {
  return facts
}

/** retryAccepted：清 lastError，attempted 不变。 */
export function retryAcceptedFacts(facts: DeliveryFacts): DeliveryFacts {
  const next: DeliveryFacts = { ...facts }
  delete next.lastError
  return next
}

/** resend：不强制回 attempted=false（单调不回退）。 */
export function resendFacts(facts: DeliveryFacts): DeliveryFacts {
  return facts
}

/** recordEntryPresent：transcript 证明到达且落账完成 → delivered（幂等）。 */
export function deliveredFacts(facts: DeliveryFacts): DeliveryFacts {
  const next: DeliveryFacts = { ...facts, delivered: true, attempted: true }
  delete next.lastError
  return next
}

export function factsFromDeliveryEntry(entry: DeliveryEntryLike): DeliveryFacts {
  const facts: DeliveryFacts = {
    present: true,
    delivered: entry.state === 'delivered',
    attempted: entry.attempted === true,
  }
  if (typeof entry.lastError === 'string' && entry.lastError !== '') facts.lastError = entry.lastError
  return facts
}

/** 主 outbox 适配器：outbox 记录 = 未送达持久形态（attempted 持久位 + lastError 可见面）。 */
export function factsFromOutboxMessage(msg: OutboxMessageLike): DeliveryFacts {
  const facts: DeliveryFacts = {
    present: true,
    delivered: false,
    attempted: msg.attempted === true,
  }
  if (typeof msg.lastError === 'string' && msg.lastError !== '') facts.lastError = msg.lastError
  return facts
}

/**
 * 子代理 JSONL 适配器：记录本身无持久 attempted/lastError；终局事实由调用方显式提供
 * （env.terminal 取 hasTerminal / loadTerminalIds）；attempted 仅取调用方内存事实，重载后 false。
 */
export function factsFromDeliveryRecord(
  _record: DeliveryStoreRecordLike,
  env: { terminal: boolean; attempted?: boolean; lastError?: string },
): DeliveryFacts {
  const facts: DeliveryFacts = {
    present: true,
    delivered: env.terminal === true,
    attempted: env.attempted === true,
  }
  if (typeof env.lastError === 'string' && env.lastError !== '') facts.lastError = env.lastError
  return facts
}
