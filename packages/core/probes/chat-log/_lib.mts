/**
 * chat-log 轻量探针共享脚手架（docs/chat-log/acceptance.md 轻量 case C1–C8）。
 *
 * 纪律（acceptance.md「执行约定」）：
 * - 探针以包目录为 cwd 运行（`cd packages/core && node --import tsx probes/chat-log/*.mts`），
 *   只消费生产 API（createChatStore / applySnapshot / applyRecord / configureRouteInbound /
 *   replayEntries …），不 mock 内部实现；唯一的外部边界（subscribe RPC）经
 *   configureRouteInbound 的注入面装配假端口（该端口的设计用途即测试 seam）。
 * - 帧形状与 runtime 生产形态逐字对齐：record 类帧 = envelope.seq + payload.{epoch,key}
 *   （chat-log-record-sink.enrichRecordFrame 的序列化形态，chat-log-frames.ts 键提取）；
 *   hint 类（text_delta / tool_call_update）无 seq（message-bus transient 类不分配 seq，
 *   fact-check L01）；delta 帧载荷 = {delta, contentIndex}（event-adapter deltaUpdateMessage）。
 * - 快照构造复刻 runtime 切快照管线（session-log-service.snapshot）：fold(records ≤ W) 的
 *   entry 体经 core replayEntries（唯一派生实现，fact-check L10）+ 在飞 assistant 按
 *   InflightTracker 累积块物化（fold.ts materializeInflightMessages 的同形镜像——runtime 拥有
 *   生产实装，探针侧只重建快照输入，不走第二套派生）。
 * - 成功路径只打印 acceptance 要求的标记行 + 必要诊断；失败打印 `FAIL:` 行并非 0 退出。
 *   禁打印 acceptance not-contains 词表内的字样（C2 的重复追加形态）。
 */
import { effectScope } from 'vue'
import { readFileSync } from 'node:fs'
import { createChatStore } from '../../src/domain/chat/store'
import type { ChatStoreInstance } from '../../src/domain/chat/store'
import { replayEntries } from '../../src/domain/chat/apply-entry'
import type { Message, PiEntry, PiMessageEntry, PiToolCallEntryForm, ServerMessage } from '@taiji/shared'

// ── store 构造 ────────────────────────────────────────────────────────────

export interface StoreHandle {
  store: ChatStoreInstance
  dispose: () => void
}

/** effectScope 内构造真实 chat store（core 单测同款 makeStore 范式）。 */
export function makeStore(): StoreHandle {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

// ── 断言出口 ──────────────────────────────────────────────────────────────

/** 失败出口：打印 FAIL: 行并非 0 退出（acceptance 判定只读退出码 + stdout 标记行）。 */
export function fail(message: string): never {
  console.log(`FAIL: ${message}`)
  process.exit(1)
}

export function assertTrue(condition: unknown, message: string): void {
  if (!condition) fail(message)
}

export function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) fail(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

/** 成功出口：逐行打印 acceptance 标记后 exit 0。 */
export function markers(...lines: string[]): never {
  for (const line of lines) console.log(line)
  process.exit(0)
}

// ── 帧构造（envelope seq / payload epoch+key，对齐 runtime 序列化形态） ────

/** 通用 ServerMessage 构造（payload 默认带 sessionId；seq 落 envelope）。 */
export function frame(sid: string, type: string, payload: Record<string, unknown>, seq?: number): ServerMessage {
  return {
    type,
    payload: { sessionId: sid, ...payload },
    ...(seq !== undefined ? { seq } : {}),
  } as ServerMessage
}

/** record 类帧：envelope.seq + payload.{epoch,key}（enrichRecordFrame 落位后的 wire 形态）。 */
export function rec(sid: string, type: string, seq: number, epoch: number, payload: Record<string, unknown> = {}): ServerMessage {
  return frame(sid, type, { epoch, ...payload }, seq)
}

/** hint / transient 类帧：无 seq（bus transient 类不分配 seq）。 */
export function hint(sid: string, type: string, payload: Record<string, unknown> = {}): ServerMessage {
  return frame(sid, type, payload)
}

// ── entry 构造（PiMessageEntry / PiToolCallEntryForm 生产形态） ────────────

/** user message entry（content = text parts 数组，落盘形态）。 */
export function userEntry(id: string | undefined, text: string, timestamp = 1_700_000_000_000): PiMessageEntry {
  return {
    type: 'message',
    ...(id !== undefined ? { id } : {}),
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp },
  }
}

export interface AssistantEntryOpts {
  text?: string
  /** 思考块文本（按序 → content parts 的 thinking 段）。 */
  thinking?: string[]
  /** 工具调用（按序 → content parts 的 toolCall 段；id 缺省派生）。 */
  tools?: Array<{ id: string; name?: string; arguments?: Record<string, unknown> }>
  usage?: { input: number; output: number }
  stopReason?: string
  errorMessage?: string
  timestamp?: number
}

/**
 * assistant message entry。content parts 顺序 = thinking* → toolCall* → text（末位 text
 * 闭合过程段——splitProcessSegments 以 text 边界收段，与真实 assistant 产出序一致）。
 */
export function assistantEntry(id: string | undefined, opts: AssistantEntryOpts): PiMessageEntry {
  const parts: Array<Record<string, unknown>> = []
  for (const thinking of opts.thinking ?? []) parts.push({ type: 'thinking', thinking })
  for (const [i, tool] of (opts.tools ?? []).entries()) {
    parts.push({ type: 'toolCall', id: tool.id, name: tool.name ?? 'read', arguments: tool.arguments ?? { path: `f${i}.ts` } })
  }
  if (opts.text !== undefined) parts.push({ type: 'text', text: opts.text })
  const ts = opts.timestamp ?? 1_700_000_001_000
  return {
    type: 'message',
    ...(id !== undefined ? { id } : {}),
    parentId: null,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: 'assistant',
      content: parts,
      timestamp: ts,
      ...(opts.usage !== undefined ? { usage: { input: opts.usage.input, output: opts.usage.output } } : {}),
      ...(opts.stopReason !== undefined ? { stopReason: opts.stopReason } : {}),
      ...(opts.errorMessage !== undefined ? { errorMessage: opts.errorMessage } : {}),
    },
  }
}

/** toolCall 帧形态（message.tool_call_start 的 entry 载荷；messageId = interpreter 捕获的归属锚）。 */
export function toolCallForm(callId: string, toolName: string, hostKey: string, args: Record<string, unknown> = { path: 'a.ts' }): PiToolCallEntryForm {
  return { type: 'toolCall', toolCallId: callId, toolName, arguments: args, messageId: hostKey }
}

/** toolResult message entry（message.tool_call_end 的 entry 载荷）。 */
export function toolResultEntry(id: string, callId: string, output: string, isError = false): PiMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(1_700_000_002_000).toISOString(),
    message: { role: 'toolResult', content: [{ type: 'text', text: output }], toolCallId: callId, isError, timestamp: 1_700_000_002_000 },
  }
}

// ── 快照构造（复刻 runtime 切快照管线：fold + 在飞物化） ──────────────────

/** 在飞块（W 时刻 InflightTracker 累积体；api.md「命令」节 InflightBlock）。 */
export interface ProbeInflightBlock {
  key: string
  contentIndex: number
  type: 'text' | 'thinking'
  text: string
}

/**
 * 快照 messages = fold(entries) ⊕ 物化在飞 assistant（镜像 session-log-service.snapshot：
 * foldLogRecords(records ≤ W) + materializeInflightMessages(openStartOrder)）。在飞消息
 * id = live key、status streaming（消费方同 id 幂等锚）。
 *
 * [chat-log perf-batch] 物化块带分块链表（`textChunks` / `ThinkingBlock.chunks`，单 chunk =
 * W 时刻全量体）——与 runtime fold.ts 的物化逐字同构，快照替换后到达的 delta 才能按
 * `from` 偏移续写（链表缺省 → block.len 归零 → 后续 delta 全被偏移门丢弃）。
 * F-2026-11-30-2：零块在飞消息也物化成流式占位（content:'' / status:'streaming'）。
 */
export function foldSnapshotMessages(entries: readonly PiEntry[], inflight: readonly ProbeInflightBlock[]): Message[] {
  const base = replayEntries([...entries]).messages
  if (inflight.length === 0) return base
  const byKey = new Map<string, ProbeInflightBlock[]>()
  for (const block of inflight) {
    const list = byKey.get(block.key) ?? []
    list.push(block)
    byKey.set(block.key, list)
  }
  const next = [...base]
  for (const [key, blocks] of byKey) {
    if (next.some((m) => m.id === key)) continue
    const sorted = [...blocks].sort((a, b) => a.contentIndex - b.contentIndex)
    const text = sorted.filter((b) => b.type === 'text').map((b) => b.text).join('')
    const thinking = sorted
      .filter((b) => b.type === 'thinking')
      .map((b) => ({
        id: `th-${key}-${b.contentIndex}`,
        content: b.text,
        collapsed: false,
        startTime: 1_700_000_003_000,
        contentIndex: b.contentIndex,
        ...(b.text === '' ? {} : { chunks: { chunks: [b.text], len: b.text.length } }),
      }))
    const contentBlocks = sorted.map((b) =>
      b.type === 'text'
        ? { type: 'text' as const, refId: 'text', contentIndex: b.contentIndex }
        : { type: 'thinking' as const, refId: `th-${key}-${b.contentIndex}`, contentIndex: b.contentIndex },
    )
    next.push({
      id: key,
      role: 'assistant',
      content: text,
      status: 'streaming',
      timestamp: 1_700_000_003_000,
      ...(text === '' ? {} : { textChunks: { chunks: [text], len: text.length } }),
      ...(thinking.length > 0 ? { thinking } : {}),
      ...(contentBlocks.length > 0 ? { contentBlocks } : {}),
    })
  }
  return next
}

// ── fixture 读取（e2e/fixtures/chat-log/，脱敏：只留 role/usage/块长度/事件序） ──

export function readFixture<T>(relativePath: string): T {
  const url = new URL(`../../../../e2e/fixtures/chat-log/${relativePath}`, import.meta.url)
  return JSON.parse(readFileSync(url, 'utf8')) as T
}

// ── 投影归一（live ≡ reload 对账：id 按设计异构（live key vs entry 派生 id，
//    design.md 显式不做「跨重启 live key 稳定」），对账只看持久投影字段） ─────

export interface NormalizedMessage {
  role: string
  content: string
  status: string
  outputTokens: number
  error: string
  thinking: string[]
  tools: Array<{ id: string; status: string }>
}

export function normalizeProjection(messages: readonly Message[]): NormalizedMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    status: m.status,
    outputTokens: m.usage?.outputTokens ?? 0,
    error: m.error ?? '',
    thinking: (m.thinking ?? []).map((t) => t.content),
    tools: (m.toolCalls ?? []).map((t) => ({ id: t.id, status: t.status })),
  }))
}

/** 微任务排空（替代 setTimeout 的异步收敛等待：subscribeSession 的 fire-and-forget 链）。 */
export async function drainMicrotasks(rounds = 64): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}
