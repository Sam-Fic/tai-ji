import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventAdapter } from '../event-adapter.js'
import {
  createEventAdapter,
  type EventAdapterOptions,
  type WsSender,
} from '../../../../test/helpers/event-adapter-test-fixture.js'
import type { PiMessage } from '../rpc-client.js'
import type { ServerMessage } from '@taiji/shared'

describe('event-adapter-bundle', () => {
describe('event-adapter', () => {
describe('event-adapter-new-events', () => {
/**
 * Task 2 tests: EventAdapter new event translations (FR-1 through FR-6).
 *
 * Covers new pi → WS event mappings added in Phase 0 of the TUI Bridge:
 *  - FR-1: extension_ui_request additions (editor / set_editor_text / setTitle),
 *          extension_error field rename (extensionName ← extensionPath) + errorEvent
 *  - FR-2: message_start role-based routing (bashExecution / compactionSummary /
 *          branchSummary) and customType passthrough of details/display
 *  - FR-3: new event types (auto_retry_start, auto_retry_end, queue_update,
 *          session_info_changed, thinking_level_changed)
 *  - FR-4: tool_execution_end image extraction, tool_execution_update object detail,
 *          agent_end responseModel + diagnostics
 *  - FR-5: message_update error → message.stream_error
 *  - FR-6: extension_ui_request setTitle
 *
 * Each test sends a flat pi event to the adapter and asserts the resulting
 * ServerMessage via toMatchObject (existing fields like sessionId are preserved).
 */

/** Pi extension events carry extra fields not in PiMessage, so we widen for tests */
type PiTestEvent_m4_m4 = PiMessage & Record<string, unknown>

/** Helper to create event objects that satisfy PiMessage + extra pi fields */
function piEvent_m2_m2(fields: PiTestEvent_m4_m4): PiTestEvent_m4_m4 {
  return fields
}

function createAdapter_m4_m4(options?: EventAdapterOptions): { adapter: EventAdapter; sent: ServerMessage[] } {
  const sent: ServerMessage[] = []
  const send: WsSender = (msg) => { sent.push(msg) }
  const adapter = createEventAdapter('test-session-1', send, options)
  return { adapter, sent }
}

/** Wait for async handleEvent to flush */
const flushAsync_m4_m4 = () => new Promise<void>(r => setTimeout(r, 0))

/** Attach adapter and dispatch a single pi event through the listener */
function dispatchOne_m3_m3(adapter: EventAdapter, event: PiTestEvent_m4_m4): void {
  adapter.attach({
    onEvent: (listener) => {
      listener(piEvent_m2_m2(event))
      return () => {}
    },
  })
}

describe('EventAdapter: new event translations (FR-1~FR-6)', () => {
  let adapter: EventAdapter
  let sent: ServerMessage[]

  beforeEach(() => {
    const result = createAdapter_m4_m4()
    adapter = result.adapter
    sent = result.sent
  })

  // ════════════════════════════════════════════════════════════════════
  // FR-1: extension_ui_request additions + extension_error field rename
  // ════════════════════════════════════════════════════════════════════

  describe('FR-1: extension_ui_request — editor method', () => {
    it('translates editor method to extension.dialog with prefill', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'extension_ui_request',
        method: 'editor',
        id: 'r1',
        title: 'Edit',
        prefill: 'hello',
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension.dialog')
      expect(sent[0].payload).toMatchObject({
        dialogKind: 'editor',
        title: 'Edit',
        prefill: 'hello',
      })
    })
  })

  describe('FR-1: extension_ui_request — set_editor_text', () => {
    it('translates set_editor_text to extension:setEditorText', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'extension_ui_request',
        method: 'set_editor_text',
        text: 'new text',
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension:setEditorText')
      expect(sent[0].payload).toMatchObject({
        text: 'new text',
      })
    })
  })

  describe('FR-1: extension_error — extensionPath field rename + errorEvent', () => {
    it('reads extensionPath (not extensionName) and forwards errorEvent', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'extension_error',
        extensionPath: 'a/b/c.ts',
        error: 'fail',
        event: 'tool_execution',
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension.error')
      expect(sent[0].payload).toMatchObject({
        extensionName: 'a/b/c.ts',
        error: 'fail',
        errorEvent: 'tool_execution',
      })
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // FR-2: message_start role-based routing
  // [M5 删除] role=compactionSummary/branchSummary 的 message_start 分支已删（411608945）：
  // grep 历史 session JSONL 确认 pi 从不 emit 这两种 role（死分支）。压缩/分支摘要由
  // compaction_end 事件 + entry 树重建两条通路覆盖，不经 message_start。
  // ════════════════════════════════════════════════════════════════════

  describe('FR-2: message_start — customType with details/display', () => {
    it('passes through details and display for customType messages', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'message_start',
        message: {
          customType: 'info',
          content: 'hi',
          details: { k: 'v' },
          display: false,
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      // customType 消息用独立 type 'message.customStart'（区别于 assistant turn 的 message_start）
      expect(sent[0].type).toBe('message.customStart')
      expect(sent[0].payload).toMatchObject({
        customType: 'info',
        content: 'hi',
        details: { k: 'v' },
        display: false,
      })
    })
  })

  // [HISTORICAL] pi 0.80.3 agent-loop 在每个 turn 末尾 emit message_start{role:'user'}
  // （agent-loop.ts:112）。若不过滤，前端为 user prompt 再建空气泡（渲染撕裂 +
  // findLastAssistantIndex 错位）。切 upstream 0.80.3（ac83b578）后出现。与 toolResult 同语义。
  describe('FR-2: message_start — user/toolResult roles ignored (pi 0.80.3)', () => {
    it('ignores role=user message_start (no message_start WS sent)', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'message_start',
        message: { role: 'user', content: 'hi' },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(0)
    })

    it('ignores role=toolResult message_start (no message_start WS sent)', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'message_start',
        message: { role: 'toolResult', content: 'result' },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(0)
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // FR-3: new event types
  // ════════════════════════════════════════════════════════════════════

  describe('FR-3: auto_retry_start', () => {
    it('translates auto_retry_start to message.auto_retry_start', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'auto_retry_start',
        attempt: 2,
        maxAttempts: 3,
        delayMs: 1000,
        errorMessage: 'timeout',
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.auto_retry_start')
      expect(sent[0].payload).toMatchObject({
        attempt: 2,
        maxAttempts: 3,
        delayMs: 1000,
        errorMessage: 'timeout',
      })
    })
  })

  describe('FR-3: auto_retry_end', () => {
    it('translates auto_retry_end to message.auto_retry_end', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'auto_retry_end',
        success: true,
        attempt: 3,
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.auto_retry_end')
      expect(sent[0].payload).toMatchObject({
        success: true,
        attempt: 3,
      })
    })
  })

  describe('FR-3: queue_update', () => {
    it('queue_update 已退役（u5a/R1-A5）→ NULL_EVENTS no-op，不出帧也不落 Unhandled warn', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'queue_update',
        steering: ['s1'],
        followUp: ['f1'],
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(0)
    })
  })

  describe('FR-3: session_info_changed', () => {
    it('translates session_info_changed to session.renamed', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'session_info_changed',
        name: 'new-name',
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('session.renamed')
      expect(sent[0].payload).toMatchObject({
        name: 'new-name',
      })
    })

    it('U-session-0：翻译产出中间事件 {kind:"session-renamed", name}（MF-3 ①，interpreter 回写链入口）', async () => {
      // 直接捕获 EventAdapter 的 PiTranslatedEvent[] 产出——钉住 session_info_changed
      // → session-renamed 中间事件翻译（label 回写链的第一段，丢失则 runtime 内存
      // label 过期覆盖前端 rename，即本批修复的核心 bug）
      const translated: Array<Record<string, unknown>> = []
      const rawAdapter = new EventAdapter('test-session-1', (events) => {
        translated.push(...(events as Array<Record<string, unknown>>))
      })
      dispatchOne_m3_m3(rawAdapter, { type: 'session_info_changed', name: 'new-name' })
      await flushAsync_m4_m4()

      expect(translated).toContainEqual({ kind: 'session-renamed', name: 'new-name' })
    })

    it('U-session-1：session_info_changed 触发 onSessionRenamed 回调并广播 session.renamed（MF-3 ②，对齐 thinking-level 模式）', async () => {
      const onSessionRenamed = vi.fn()
      const { adapter, sent } = createAdapter_m4_m4({ onSessionRenamed })
      dispatchOne_m3_m3(adapter, { type: 'session_info_changed', name: 'new-name' })
      await flushAsync_m4_m4()

      // 回调被调用，参数为 (sessionId, 'new-name')——组合根（index.ts）在此回写
      // sessionService.setLabelCache 同步内存态 label
      expect(onSessionRenamed).toHaveBeenCalledTimes(1)
      expect(onSessionRenamed).toHaveBeenCalledWith('test-session-1', 'new-name')
      // 产出 session.renamed 消息（前端侧栏改名）
      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('session.renamed')
      expect(sent[0].payload).toMatchObject({ name: 'new-name' })
    })
  })

  describe('FR-3: thinking_level_changed', () => {
    it('translates thinking_level_changed to session.thinkingLevelSet', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'thinking_level_changed',
        level: 'high',
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('session.thinkingLevelSet')
      expect(sent[0].payload).toMatchObject({
        level: 'high',
      })
    })

    it('U-adapter-1：thinking_level_changed 广播 session.thinkingLevelSet，无旧缓存回写回调（W9）', async () => {
      const { adapter, sent } = createAdapter_m4_m4()
      dispatchOne_m3_m3(adapter, { type: 'thinking_level_changed', level: 'high' })
      await flushAsync_m4_m4()

      // W9：onThinkingLevelChanged 旧缓存回写回调已删（事件只做实例 markDirty，实例解析器
      // 由组合根注入，fixture 不接线）——回归断言帧翻译路径不受回调删除影响。
      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('session.thinkingLevelSet')
      expect(sent[0].payload).toMatchObject({ level: 'high' })
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // FR-4: image extraction + structured partialResult + agent_end extras
  // ════════════════════════════════════════════════════════════════════

  describe('FR-4: tool_execution_end — image extraction', () => {
    it('extracts image blocks alongside text into images array', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'tool_execution_end',
        toolCallId: 'tc1',
        result: {
          content: [
            { type: 'text', text: 'ok' },
            { type: 'image', data: 'base64', mimeType: 'image/png' },
          ],
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.tool_call_end')
      // [w21] payload 换 toolResult message entry 形态：content 是原始 result（含 image 块，
      // 归一化 output/images 提取移到消费侧——adapter 中间事件仍 normalize 供 hook 上下文）。
      // image 块保留在 entry.message.content 中不丢（规则 #9）。
      const payload = sent[0].payload as { entry: { toolCallId?: string; message: { toolCallId?: unknown; content?: unknown } } }
      expect(payload.entry.message.toolCallId).toBe('tc1')
      // [w21] content 已归一为 pi 持久化数组形态（.content 数组透传，image 块保留不丢）
      expect(payload.entry.message.content).toEqual([
        { type: 'text', text: 'ok' },
        { type: 'image', data: 'base64', mimeType: 'image/png' },
      ])
    })
  })

  describe('FR-4: tool_execution_update — structured partialResult', () => {
    it('extracts partialResult.details as detail (S5 fix: aligned with tool_execution_end)', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'tool_execution_update',
        toolCallId: 'tc1',
        partialResult: {
          content: 'running',
          details: { truncated: true },
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.tool_call_update')
      // S5 修复：detail 提取 partialResult.details（与 tool_execution_end 路径对齐），
      // 不再透传整个 partialResult。无 details 时 fallback 用整个对象。
      expect(sent[0].payload).toMatchObject({
        toolCallId: 'tc1',
        detail: { truncated: true },
      })
    })

    it('falls back to whole object when partialResult has no details (subagent progress shape)', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'tool_execution_update',
        toolCallId: 'tc2',
        partialResult: {
          currentTool: 'bash',
          turnCount: 3,
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      // 无 details 字段时，detail fallback 到整个 partialResult（兼容 subagent 扁平 progress 形态）
      expect(sent[0].payload).toMatchObject({
        toolCallId: 'tc2',
        detail: { currentTool: 'bash', turnCount: 3 },
      })
    })
  })

  describe('FR-4: agent_end — responseModel + diagnostics', () => {
    it('forwards responseModel and diagnostics in message.complete', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'agent_end',
        messages: [
          {
            stopReason: 'stop',
            usage: { input: 100, output: 50 },
            responseModel: 'gpt-4o',
            diagnostics: { latency: 1.2 },
          },
        ],
      })
      await flushAsync_m4_m4()

      // [chat-log T-b2] agent_end 双发：message.complete + message.turn_complete 记录帧
      expect(sent).toHaveLength(2)
      expect(sent[1]!.type).toBe('message.turn_complete')
      expect(sent[0].type).toBe('message.complete')
      expect(sent[0].payload).toMatchObject({
        stopReason: 'end_turn',
        responseModel: 'gpt-4o',
        diagnostics: { latency: 1.2 },
      })
      // payload.usage 已随 chat-flow-consistency D3 规则 5 退役：usage 由 message_end(assistant)
      // 逐条载荷唯一承担（event-adapter-turn-usage-sum.test.ts 同口径锁定）。
      expect((sent[0].payload as Record<string, unknown>).usage).toBeUndefined()
    })
  })

  // 复杂度债务重构锚定：handleAgentEnd 的 errorMessage 条件透出与 finalContent 提取
  // 已提取为独立 helper（extractAgentEndFields / extractFinalContent），本套件锚定原分支语义。
  describe('FR-4: agent_end — errorMessage passthrough + finalContent extraction', () => {
    it('stopReason=error exposes errorMessage and joins text content blocks', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'agent_end',
        messages: [
          {
            stopReason: 'error',
            usage: { input: 10, output: 5, totalTokens: 15 },
            errorMessage: 'provider overloaded',
            content: [
              { type: 'text', text: 'part1 ' },
              { type: 'image', source: 'ignored' }, // 非 text block 被过滤
              { type: 'text', text: 'part2' },
            ],
          },
        ],
      })
      await flushAsync_m4_m4()

      // [chat-log T-b2] agent_end 双发：message.complete + message.turn_complete 记录帧
      expect(sent).toHaveLength(2)
      expect(sent[1]!.type).toBe('message.turn_complete')
      expect(sent[0].type).toBe('message.complete')
      expect(sent[0].payload).toMatchObject({
        stopReason: 'error',
        errorMessage: 'provider overloaded',
        content: 'part1 part2',
      })
      // 同上：payload.usage 退役（D3 规则 5），turn-end 顶层 totalTokens 仍 = 末次调用总量。
      expect((sent[0].payload as Record<string, unknown>).usage).toBeUndefined()
    })

    it('stopReason=stop drops errorMessage (field stays absent from payload)', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'agent_end',
        messages: [{ stopReason: 'stop', errorMessage: 'should be dropped' }],
      })
      await flushAsync_m4_m4()

      // [chat-log T-b2] agent_end 双发：message.complete + message.turn_complete 记录帧
      expect(sent).toHaveLength(2)
      expect(sent[1]!.type).toBe('message.turn_complete')
      expect(sent[0].type).toBe('message.complete')
      expect((sent[0].payload as Record<string, unknown>).errorMessage).toBeUndefined()
    })

    it('stopReason=aborted → 追加 notice{turn-stopped} 记录帧（记录序在双发之后）', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'agent_end',
        messages: [{ stopReason: 'aborted' }],
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(3)
      expect(sent[2]!.type).toBe('message.notice')
      expect(sent[2]!.payload).toMatchObject({ kind: 'turn-stopped' })
    })

    it('stopReason=max_tokens → 追加 notice{turn-truncated} 且 details.stopReason 透传', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'agent_end',
        messages: [{ stopReason: 'max_tokens' }],
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(3)
      expect(sent[2]!.type).toBe('message.notice')
      expect(sent[2]!.payload).toMatchObject({ kind: 'turn-truncated', details: { stopReason: 'max_tokens' } })
    })

    // W1 空消息防御（自 handle-agent-end-empty-messages.test.ts 并入）：
    // messages 为空数组/undefined 时旧实现取 messages[len-1] 访问 .stopReason 抛 TypeError，
    // 被整批 try-catch 吞掉 → agent_end 整批事件丢失 → isGenerating 永不复位。
    // 防御语义：降级为 turn-end { stopReason: 'error' }，保证 onTurnFinalize 仍能触发。
    it('AE1: agent_end with empty messages array → no throw, onTurnFinalize still fires', async () => {
      const onTurnFinalize = vi.fn()
      const defensive = createAdapter_m4_m4({ onTurnFinalize })

      expect(() =>
        dispatchOne_m3_m3(defensive.adapter, { type: 'agent_end', messages: [] }),
      ).not.toThrow()
      await flushAsync_m4_m4()

      expect(onTurnFinalize).toHaveBeenCalledTimes(1)
    })

    it('AE2: agent_end with undefined messages → no throw, onTurnFinalize still fires', async () => {
      const onTurnFinalize = vi.fn()
      const defensive = createAdapter_m4_m4({ onTurnFinalize })

      expect(() =>
        dispatchOne_m3_m3(defensive.adapter, { type: 'agent_end', messages: undefined }),
      ).not.toThrow()
      await flushAsync_m4_m4()

      expect(onTurnFinalize).toHaveBeenCalledTimes(1)
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // FR-4b: turn_end — 每 turn 用量更新（不转发 message.complete）
  // pi 0.80.3：1 agent 循环 = N 个 turn，每 turn_end 带 usage。
  // turn_end 经 handleTurnEndPi 提取 usage → turn-usage → onContextUpdate，
  // 不产 message.complete（避免每 turn 触发前端 setStreaming 闪烁）。
  // ════════════════════════════════════════════════════════════════════

  describe('FR-4b: turn_end — 每 turn 用量更新（不发 message.complete）', () => {
    it('turn_end 带 usage → 调 onContextUpdate，不发 message.complete', async () => {
      const onContextUpdate = vi.fn()
      const { adapter, sent } = createAdapter_m4_m4({ onContextUpdate })
      dispatchOne_m3_m3(adapter, {
        type: 'turn_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          usage: { input: 163418, output: 82, totalTokens: 163628 },
        },
        toolResults: [],
      })
      await flushAsync_m4_m4()

      // onContextUpdate 被调，带本 turn 的 context 占用（totalTokens，非单 turn 增量 input）
      expect(onContextUpdate).toHaveBeenCalledTimes(1)
      expect(onContextUpdate).toHaveBeenCalledWith('test-session-1', {
        inputTokens: 163628,
        totalTokens: 163628,
      })
      // 不转发 message.complete（避免每 turn 触发 setStreaming 闪烁）
      expect(sent.find(m => m.type === 'message.complete')).toBeUndefined()
    })

    it('turn_end 无 usage.totalTokens → 不触发 onContextUpdate（检查）', async () => {
      const onContextUpdate = vi.fn()
      const { adapter } = createAdapter_m4_m4({ onContextUpdate })
      dispatchOne_m3_m3(adapter, {
        type: 'turn_end',
        message: { role: 'assistant', stopReason: 'stop' }, // 无 usage
        toolResults: [],
      })
      await flushAsync_m4_m4()

      expect(onContextUpdate).not.toHaveBeenCalled()
    })

    it('多 turn 循环：每 turn_end 独立触发 onContextUpdate（用量逐 turn 更新）', async () => {
      const onContextUpdate = vi.fn()
      const { adapter } = createAdapter_m4_m4({ onContextUpdate })
      // 模拟 3 个 turn 的循环
      for (const input of [1000, 2000, 3000]) {
        adapter.attach({
          onEvent: (listener) => {
            listener(piEvent_m2_m2({
              type: 'turn_end',
              message: { role: 'assistant', usage: { input, output: 10, totalTokens: input + 10 } },
              toolResults: [],
            }))
            return () => {}
          },
        })
      }
      await flushAsync_m4_m4()

      expect(onContextUpdate).toHaveBeenCalledTimes(3)
      // 最后一次带最新用量（inputTokens = totalTokens，context 占用非增量 input）
      expect(onContextUpdate).toHaveBeenLastCalledWith('test-session-1', {
        inputTokens: 3010,
        totalTokens: 3010,
      })
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // FR-5 / RT-2#2: message_update error（pi wire 真实形状）
  // wire 实发 = {type:'error', reason:'aborted'|'error', error:AssistantMessage}
  // （权威源 pi-ai 0.84.4 dist/types.d.ts AssistantMessageEvent error 变体；json-event.js
  // 只剥 partial）。fixture 的 error 子对象只带 adapter 消费的 errorMessage 子集——完整
  // AssistantMessage 另有 role/content/usage 等字段（PiErrorSubEvent 局部形态同款取舍）。
  // reason 分流：error（provider 真错）→ message.stream_error；aborted（用户中止）→ noop
  // （中止由 message_end/agent_end 的 stopReason='aborted' 通路收尾，非 error 终态）。
  // [HISTORICAL] 旧 fixture `{type:'error', content:'...'}` 是 pi 从不发送的形状：生产读
  // sub.content 恒 undefined，测试绿而 provider 真错文本（401/限流/上下文溢出）永不显形。
  // ════════════════════════════════════════════════════════════════════

  describe('FR-5: message_update — error sub-type (real pi wire shape)', () => {
    it('error 分支：error.errorMessage 透传为 content，kind=error（provider 真错）', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'error',
          reason: 'error',
          error: { errorMessage: '401 Unauthorized: invalid api key' },
        },
      })
      await flushAsync_m4_m4()

      // [chat-log T-b2] stream_error 双发：错误气泡 + notice{stream-error} 记录帧
      expect(sent).toHaveLength(2)
      expect(sent[0].type).toBe('message.stream_error')
      // payload 形状与 shared/protocol 契约对齐：kind（分类）+ content（人类可读）
      expect(sent[0].payload).toMatchObject({
        kind: 'error',
        content: '401 Unauthorized: invalid api key',
      })
      expect(sent[1]!.type).toBe('message.notice')
      expect(sent[1]!.payload).toMatchObject({ kind: 'stream-error', text: '401 Unauthorized: invalid api key' })
    })

    it('aborted 分支：降级 noop 不产 stream_error 帧（中止由 agent_end stopReason 通路收尾）', async () => {
      dispatchOne_m3_m3(adapter, {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'error',
          reason: 'aborted',
          error: {},
        },
      })
      await flushAsync_m4_m4()

      // 中止不是流错误：不产帧 = 前端不 finalizeSession('stream_error')（主动中止不翻 error
      // 红条），枚举串 'aborted' 也无从经 content 进用户可见错误文本
      expect(sent).toHaveLength(0)
    })
  })

  // ════════════════════════════════════════════════════════════════════
})
})
})
})
