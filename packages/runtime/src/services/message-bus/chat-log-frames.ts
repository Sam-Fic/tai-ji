/**
 * chat-log 帧分类与记录构造（T-b1；从 message-bus.ts 抽取——总线本体保持路由与分发职责，
 * 本模块是「帧 → 日志记录」的单一映射表）。
 *
 * 分类表（docs/chat-log/api.md「协议帧」表 record 列）：
 * - record：事实记录帧——publish 时统一附 seq（沿用 bus seqCounter，不另起计数器）/
 *   epoch / key 并入 SessionLog（services/session-log）。不删既有 TOPIC_TABLE 登记——
 *   过渡期双发：ring 保留生命周期帧与旧回放语义，日志另承 chat 事实记录。
 * - hint（tool_call_update）：运行中工具输出尾窗提示——不进日志（fact-check L01），
 *   进在飞尾窗观测。
 * - transient（delta_batch / legacy delta / thinking 帧族）：不进日志（L01），进在飞块观测。
 * 未登记 = 非 chat-log 面（state / session 生命周期 / terminal / extension 等）照既有
 * topic 分流，不入日志不观测。
 *
 * 行内「生产点随 log-runtime / perf-batch 枝落地」的 record 类帧：分类先行（契约前移），
 * 生产点落地即自动入日志——新增帧类型只需在本表加一行 + protocol.ts 登记 wire 形状。
 */
import type { ServerMessage } from '@taiji/shared'
import { MESSAGE_START_KIND, type LogRecord, type SessionLogRecordKind } from '../session-log/session-log.js'

export type ChatLogFrameClass = 'record' | 'hint' | 'transient'

export const CHAT_LOG_FRAME_CLASSES: Readonly<Record<string, ChatLogFrameClass>> = {
  'message.message_start': 'record',
  'message.message_end': 'record',
  'message.block_end': 'record',
  'message.tool_call_start': 'record',
  'message.tool_call_end': 'record',
  // 以下 record 类生产点随 log-runtime / perf-batch 枝落地（分类先行，生产即入日志）
  // identity-bind 枝已接线 message.bind 的生产点（event-adapter handleAgentEnd → bindFrames）
  'message.bind': 'record',
  'message.epoch': 'record',
  'message.notice': 'record',
  'message.turn_complete': 'record',
  'message.file_changes': 'record',
  'message.changeSetInvalidated': 'record',
  'message.bashStart': 'record',
  'message.bashAborted': 'record',
  'message.tool_call_update': 'hint',
  'message.delta_batch': 'transient',
  'message.text_delta': 'transient',
  'message.thinking_delta': 'transient',
  'message.thinking_start': 'transient',
  'message.thinking_end': 'transient',
}

/** 帧分类查询（未登记 = undefined）。 */
export function chatLogFrameClassOf(type: string): ChatLogFrameClass | undefined {
  return CHAT_LOG_FRAME_CLASSES[type]
}

/** 帧类型 → 记录 kind（record 类全集；changeSetInvalidated 与 file_changes 同 kind 族——同 key status 翻转）。 */
const CHAT_LOG_FRAME_KINDS: Readonly<Record<string, SessionLogRecordKind>> = {
  'message.message_start': MESSAGE_START_KIND,
  'message.message_end': 'message_end',
  'message.block_end': 'block_end',
  'message.tool_call_start': 'tool_call_start',
  'message.tool_call_end': 'tool_call_end',
  'message.bind': 'bind',
  'message.epoch': 'epoch',
  'message.notice': 'notice',
  'message.turn_complete': 'turn_complete',
  'message.file_changes': 'file_changes',
  'message.changeSetInvalidated': 'file_changes',
  'message.bashStart': 'bash_start',
  'message.bashAborted': 'bash_aborted',
}

function readFrameString(payload: unknown, field: string): string | undefined {
  if (payload === undefined || typeof payload !== 'object') return undefined
  const v = (payload as Record<string, unknown>)[field]
  return typeof v === 'string' && v !== '' ? v : undefined
}

function frameEntryMessageField(payload: unknown, field: string): string | undefined {
  const entry = (payload as { entry?: { message?: Record<string, unknown> } } | undefined)?.entry
  const v = entry?.message?.[field]
  return typeof v === 'string' && v !== '' ? v : undefined
}

/**
 * 帧级幂等键提取（design.md 契约要点 6）：assistant = runtime live key `a-<uuid>`
 * （payload.key 优先、messageId 兼容回退——message_start 占位与 message_end 同 key）；
 * user = `u-<clientUuid>`（= host-internals 替换钩子写的 durableKey，runtime 已把它落进
 * payload.key；缺省 = 钩子未接线，core 侧按 warn 处理）；toolResult / tool 帧 = pi toolCallId；
 * `message.bind` = payload.durableKey（api.md 协议帧表该帧的字段名；记录键即 durable key）；
 * 其余 record 帧 = payload.key。`''` = 未绑定。
 */
export function chatLogRecordKey(type: string, payload: unknown): string {
  switch (type) {
    case 'message.message_start':
    case 'message.message_end': {
      const role = frameEntryMessageField(payload, 'role')
      if (role === 'assistant') return readFrameString(payload, 'key') ?? readFrameString(payload, 'messageId') ?? ''
      if (role === 'toolResult') return frameEntryMessageField(payload, 'toolCallId') ?? ''
      return readFrameString(payload, 'key') ?? ''
    }
    case 'message.block_end':
    case 'message.tool_call_start':
    case 'message.tool_call_end':
      return readFrameString(payload, 'key') ?? frameEntryMessageField(payload, 'toolCallId') ?? ''
    case 'message.bind':
      // durableKey 是该帧的权威字段（api.md）；key 回退供「已按记录键补写过」的形态
      return readFrameString(payload, 'durableKey') ?? readFrameString(payload, 'key') ?? ''
    default:
      return readFrameString(payload, 'key') ?? ''
  }
}

/**
 * 记录构造单一降级出口（api.md 非功能表「畸形记录单一降级出口」）：分类/键提取抛错 →
 * warn + 返回 null（该条记录不入日志，帧照常出站），不中断流。
 */
export function buildChatLogRecord(frame: ServerMessage, seq: number, epoch: number): LogRecord | null {
  try {
    const kind = CHAT_LOG_FRAME_KINDS[frame.type]
    if (kind === undefined) return null
    return { seq, epoch, kind, key: chatLogRecordKey(frame.type, frame.payload), payload: frame.payload }
  } catch (e) {
    console.warn(`[message-bus] chat-log record construction failed type=${frame.type} — record dropped, stream continues:`, e)
    return null
  }
}
