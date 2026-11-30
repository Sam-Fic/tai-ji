/**
 * identity-bind —— 消息唯一 durable 身份的写入侧（chat-log identity-bind 枝）。
 *
 * 契约（docs/chat-log/design.md 契约要点 6 / api.md「消息体字段」节）：
 * - `taijiMsgId`（durable key）由 pi 官方 `message_end` **替换钩子**写入消息体：
 *   handler 返回 `{ message: {...msg, taijiMsgId} }` → pi `_replaceMessageInPlace` 原位
 *   替换（对象身份不变）→ public `message_end` 帧与 `appendMessage` 落盘的 entry 都带该字段。
 *   user = msg-id-mapper `input` 钩子提取的 clientUuid（`u-<36hex>`，与乐观气泡 key 同值）；
 *   无标记的工具直发 / 外来直发 = `m-<uuid>`。assistant = `a-<uuid>`（与 runtime live key
 *   的 `a-<uuid>` 不同源——durable key 以帧内 `taijiMsgId` 为准）。
 * - `taijiEntryId`（pi entry id）由 `agent_end` 钩子按**对象身份**补齐：`event.messages` 与
 *   `ctx.sessionManager.getBranch()` 的 message entry 持有同一消息对象引用（pi
 *   appendMessage 存引用、_replaceMessageInPlace 保身份），Map 查找即得 entry id。零命中
 *   → 字段缺省，runtime 不产 bind 记录并 warn（不按 timestamp / responseId / 正文猜）。
 *   **不持久化**（entry 已落盘），只随 public `agent_end` 帧序列化给 runtime。
 *
 * 零 custom entry：不再经 `pi.appendEntry` 写 `taiji.client-msg-id`——旧读法会让 custom
 * entry 成为 leaf、改变后续消息的 parentId（design.md 事实 L43），且与 live 帧无对应物。
 *
 * 降级：handler 抛错 → pi emitError、原消息照常落盘（durableKey 缺省，消费方 warn 一次）；
 * 已含 `taijiMsgId` 的消息不覆盖（幂等，防重试路径产出第二个 durable key）。
 */

import type { ExtensionAPI, ExtensionContext, AgentEndEvent, MessageEndEvent, SessionEntry } from '@earendil-works/pi-coding-agent'
import { randomUUID } from 'node:crypto'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { takePendingClientUuid } from './msg-id-mapper.js'

const logger = getLogger('taiji-identity-bind')

/** 无 clientUuid 标记的 user 消息 durable key 前缀（agent 工具直发 / 外来直发）。 */
const UNMARKED_USER_PREFIX = 'm-'
/** assistant 消息 durable key 前缀（扩展生成，与 runtime live key 不同源）。 */
const ASSISTANT_PREFIX = 'a-'

/** 读消息体上已有的 durable key（非空字符串才算已绑定）。 */
function existingMsgId(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const v = (message as Record<string, unknown>)['taijiMsgId']
  return typeof v === 'string' && v !== '' ? v : undefined
}

/**
 * `message_end` 替换钩子：给 user / assistant 消息写 `taijiMsgId`。
 *
 * 只返回 replacement、不原地改 event.message：pi 的 `_replaceMessageInPlace` 会把
 * replacement 的键整体覆写到目标对象上（先 delete 全部键再 assign），返回新对象即达到
 * 「对象身份不变 + 新字段在场」的效果，且不依赖 pi 的内部实现细节。
 */
function messageEndReplacement(event: MessageEndEvent): { message: unknown } | undefined {
  const message = event.message
  if (message.role !== 'user' && message.role !== 'assistant') return undefined
  if (existingMsgId(message) !== undefined) return undefined // 幂等：已绑定不覆盖
  const taijiMsgId =
    message.role === 'user'
      ? takePendingClientUuid() ?? `${UNMARKED_USER_PREFIX}${randomUUID()}`
      : `${ASSISTANT_PREFIX}${randomUUID()}`
  return { message: { ...message, taijiMsgId } }
}

/**
 * `agent_end` 钩子：按对象身份给 `event.messages` 里的消息补齐 `taijiEntryId`。
 *
 * 索引源 = `ctx.sessionManager.getBranch()` 的 message entry（`entry.message` 与
 * `event.messages` 元素同一对象引用）。branch 长度 = 活跃路径全长，每 agent_end 一次
 * 线性扫（turn 粒度，非每消息）。
 */
/**
 * 在消息对象上写 pi entry id（对象身份查找的落点）。
 *
 * 经 Object.defineProperty 而非属性赋值：`taijiEntryId` 是 taiji 自有字段、不在 pi 的
 * AgentMessage 联合类型里，直接赋值要结构性断言到全可选形态（taste/no-unsafe-cast：
 * 任何对象都能通过 = 无校验）。可枚举 = 随 public `agent_end` 帧 JSON 序列化到达 runtime。
 */
function writeEntryId(message: AgentEndEvent['messages'][number], entryId: string): void {
  Object.defineProperty(message, 'taijiEntryId', {
    value: entryId,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function agentEndEntryIds(event: AgentEndEvent, ctx: ExtensionContext): void {
  let branch: readonly SessionEntry[]
  try {
    branch = ctx.sessionManager.getBranch()
  } catch (err) {
    logger.error('agent_end getBranch failed — taijiEntryId 缺省（不产 bind）', { detail: String(err) })
    return
  }
  const entryIdByMessage = new Map<unknown, string>()
  for (const entry of branch) {
    if (entry.type !== 'message') continue
    if (entry.message === undefined || entry.message === null) continue
    entryIdByMessage.set(entry.message, entry.id)
  }
  for (const message of event.messages) {
    const entryId = entryIdByMessage.get(message)
    // 零命中 = 该消息无对应 entry（未落盘 / 已不在活跃路径）：不写、不猜，runtime 侧
    // 见 taijiMsgId 存在而 taijiEntryId 缺省即不产 bind 并 warn。
    if (entryId === undefined) continue
    writeEntryId(message, entryId)
  }
}

export function registerIdentityBind(pi: ExtensionAPI): void {
  pi.on('message_end', (event: MessageEndEvent) => {
    try {
      return messageEndReplacement(event) as { message?: never } | undefined
    } catch (err) {
      // best-effort：本钩子失败只丢该条 durable key（durableKey 缺省，消费方 warn 一次），
      // 消息流与落盘不受影响（pi 对无返回的 handler 照常用原消息）。
      logger.error('message_end hook error', { detail: String(err) })
      return undefined
    }
  })

  pi.on('agent_end', (event: AgentEndEvent, ctx: ExtensionContext) => {
    try {
      agentEndEntryIds(event, ctx)
    } catch (err) {
      logger.error('agent_end hook error', { detail: String(err) })
    }
  })
}
