import { beforeEach, describe, expect, it } from 'vitest'
import { EventAdapter } from '../event-adapter.js'
import {
  createEventAdapter,
  type EventAdapterOptions,
  type WsSender,
} from '../../../../test/helpers/event-adapter-test-fixture.js'
import type { PiMessage } from '../rpc-client.js'
import type { ServerMessage, ServerMessageUnion } from '@taiji/shared'

describe('event-adapter-bundle', () => {
describe('event-adapter', () => {
describe('event-adapter-extension', () => {
/**
 * Task 2 tests: EventAdapter extension event translation.
 *
 * Verifies that:
 * 1. extension_ui_request dialog 族（confirm/select/input/editor）→ extension.dialog 帧
 *    （pi1-disposition-chat-flow D6：载荷判别字段 dialogKind，taiji 词表）
 * 2. extension_ui_request with setStatus/setWidget → 各自独立帧（不进 dialog 族）
 * 3. extension_error → extension.error ServerMessage
 * 4. tool_execution_update → message.tool_call_update ServerMessage
 * 5. Original mapping of confirm/select to a tool-call-pending message is REMOVED
 *    (asserted positively: confirm/select produce ONLY extension.dialog, no other types)
 * 6. All ServerMessages include sessionId
 */

/** Pi extension events carry extra fields not in PiMessage, so we widen for tests */
type PiTestEvent_m4_m4 = PiMessage & Record<string, unknown>

/** Helper to create event objects that satisfy PiMessage + extra pi fields */
function piEvent_m2_m2(fields: PiTestEvent_m4_m4): PiTestEvent_m4_m4 {
  return fields
}

function createAdapter_m4_m4(): { adapter: EventAdapter; sent: ServerMessage[] } {
  const sent: ServerMessage[] = []
  const send: WsSender = (msg) => { sent.push(msg) }
  const adapter = createEventAdapter('test-session-1', send)
  return { adapter, sent }
}

/** Wait for async handleEvent to flush */
const flushAsync_m4_m4 = () => new Promise<void>(r => setTimeout(r, 0))

describe('EventAdapter: extension event translation', () => {
  let adapter: EventAdapter
  let sent: ServerMessage[]

  beforeEach(() => {
    const result = createAdapter_m4_m4()
    adapter = result.adapter
    sent = result.sent
  })

  // ── extension_ui_request → extension.dialog ──────────────

  describe('extension_ui_request (dialog family)', () => {
    it('translates confirm method to extension.dialog (dialogKind=confirm)', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'confirm',
            id: 'req-1',
            title: 'Allow file access?',
            message: 'Extension wants to read /tmp/test.txt',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension.dialog')
      expect(sent[0].payload).toMatchObject({
        sessionId: 'test-session-1',
        requestId: 'req-1',
        dialogKind: 'confirm',
        title: 'Allow file access?',
        message: 'Extension wants to read /tmp/test.txt',
      })
    })

    it('translates select method to extension.dialog (dialogKind=select)', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'select',
            id: 'req-2',
            title: 'Pick an option',
            // pi select 严格传 string[]（types.ts select 签名 + rpc-mode.js 原样透传）
            options: ['A', 'B'],
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension.dialog')
      const payload = sent[0].payload as Record<string, unknown>
      expect(payload.dialogKind).toBe('select')
      // options 透传 string[]（.map(String)，不再 .map(o=>o.label) 拍扁）
      expect(payload.options).toEqual(['A', 'B'])
    })

    it('translates input method to extension.dialog (dialogKind=input)', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'input',
            id: 'req-3',
            title: 'Enter a value',
            default: 'placeholder text',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension.dialog')
      expect(sent[0].payload).toMatchObject({
        sessionId: 'test-session-1',
        requestId: 'req-3',
        dialogKind: 'input',
        title: 'Enter a value',
        default: 'placeholder text',
      })
    })

    it('translates notify method to extension:notify (fire-and-forget, separate family)', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'notify',
            id: 'req-4',
            message: 'Operation completed',
            notifyType: 'warning',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      // notify 是 fire-and-forget（pi 不等回复），走独立 extension:notify WS 帧
      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension:notify')
      expect(sent[0].payload).toMatchObject({
        sessionId: 'test-session-1',
        message: 'Operation completed',
        level: 'warn',
      })
    })

    it('produces ONLY extension.dialog for confirm (no tool-call-pending mapping)', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'confirm',
            id: 'req-5',
            title: 'Allow?',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      // 正向断言：confirm 只产出 extension.dialog，不调染 tool-call 状态（旧 pending 映射已移除）
      expect(sent.map((m) => m.type)).toEqual(['extension.dialog'])
    })

    it('produces ONLY extension.dialog for select (no tool-call-pending mapping)', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'select',
            id: 'req-6',
            options: [{ label: 'X', value: 'x' }],
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent.map((m) => m.type)).toEqual(['extension.dialog'])
    })
  })

  // ── extension_ui_request (fire-and-forget methods) ─────────────────────

  describe('extension_ui_request (fire-and-forget methods)', () => {
    it('ignores setStatus (status bar retired, silent noop, no WS frame)', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'setStatus',
            id: 'req-d1',
            statusKey: 'status-key',
            statusText: 'some status',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(0)
    })

    it('bridges setWidget to extension.widget WS event', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_ui_request',
            method: 'setWidget',
            id: 'req-d2',
            widgetKey: 'widget-key',
            widgetLines: ['line1', 'line2'],
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension:widget')
      const widgetPayload = sent[0].payload as { widgetKey: string; lines: string[] }
      expect(widgetPayload.widgetKey).toBe('widget-key')
      expect(widgetPayload.lines).toEqual(['line1', 'line2'])
    })
  })

  // ── extension_error → extension.error ─────────────────────────

  describe('extension_error', () => {
    it('translates extension_error to extension.error', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_error',
            extensionPath: 'my-extension',
            error: 'Extension crashed unexpectedly',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('extension.error')
      expect(sent[0].payload).toEqual({
        sessionId: 'test-session-1',
        extensionName: 'my-extension',
        error: 'Extension crashed unexpectedly',
      })
    })

    it('handles extension_error without sessionId in raw event', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'extension_error',
            extensionPath: 'ext-2',
            error: 'some error',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].payload).toMatchObject({
        sessionId: 'test-session-1',
        extensionName: 'ext-2',
      })
    })
  })

  // ── tool_execution_update → message.tool_call_update ──────────

  describe('tool_execution_update', () => {
    it('translates tool_execution_update to message.tool_call_update', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'tool_execution_update',
            toolCallId: 'tc-1',
            toolName: 'read_file',
            partialResult: 'partial content here',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.tool_call_update')
      expect(sent[0].payload).toEqual({
        sessionId: 'test-session-1',
        toolCallId: 'tc-1',
        detail: 'partial content here',
      })
    })

    it('handles tool_execution_update without partialResult', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'tool_execution_update',
            toolCallId: 'tc-2',
            toolName: 'search',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.tool_call_update')
      expect(sent[0].payload).toMatchObject({
        sessionId: 'test-session-1',
        toolCallId: 'tc-2',
      })
    })
  })

  // ── SessionId injection ────────────────────────────────────────

  describe('sessionId injection', () => {
    it('injects constructor sessionId into all extension messages', async () => {
      const localSent: ServerMessage[] = []
      const localSend: WsSender = (msg) => { localSent.push(msg) }
      const localAdapter = createEventAdapter('custom-session-42', localSend)

      localAdapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({ type: 'extension_error', extensionPath: 'e', error: 'err' }))
          listener(piEvent_m2_m2({ type: 'extension_ui_request', method: 'confirm', id: 'r1' }))
          listener(piEvent_m2_m2({ type: 'tool_execution_update', toolCallId: 'tc1', toolName: 't' }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      for (const msg of localSent) {
        expect((msg.payload as Record<string, unknown>).sessionId).toBe('custom-session-42')
      }
    })
  })

  // ── Non-extension events unchanged ─────────────────────────────

  describe('non-extension events (regression)', () => {
    it('still translates tool_execution_start correctly', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'tool_execution_start',
            toolCallId: 'tc-reg',
            toolName: 'write_file',
            args: { path: '/tmp/x' },
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.tool_call_start')
      // [w21] payload 换 toolCall entry 形态（event-adapter 翻译时重构）
      expect(sent[0].payload).toMatchObject({
        sessionId: 'test-session-1',
        entry: {
          type: 'toolCall',
          toolCallId: 'tc-reg',
          toolName: 'write_file',
        },
      })
    })

    it('still translates status events correctly', async () => {
      adapter.attach({
        onEvent: (listener) => {
          listener(piEvent_m2_m2({
            type: 'status',
            status: 'thinking',
            detail: 'processing',
          }))
          return () => {}
        },
      })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.status')
    })
  })
})
})
describe('event-adapter-message-stream', () => {
/**
 * EventAdapter message_update / message_start / message_end 定向测试（CRAP 检查清单：
 * handleMessageUpdate / handleMessageStart / handleMessageEnd）。
 *
 * 已有覆盖：FR-5 error sub-type、FR-2 customType 透传、toolResult/user role 忽略、
 * toolcall_end 锚点（equivalence/tool-call-index）。本文件补齐 sub-type 翻译矩阵的
 * 其余分支与 message_start 的畸形字段检查（type-safety review：来源是 extension 第三方
 * 代码，畸形值不得以谎报类型进 wire 帧）：
 * - text_delta / thinking_delta：delta 缺省空串 + contentIndex 锚点透传（D-2 合帧依据）
 * - thinking_start / thinking_end：载荷形态（含 contentIndexAnchor 缺省不产字段）
 * - toolcall_start / toolcall_delta / text_start / text_end：noop（噪声抑制）
 * - 未知 sub-type：warn + noop（不崩）
 * - customStart 畸形检查：customType 非字符串不误入 custom 分支、details 数组/原始值 →
 *   undefined、content 非字符串 → undefined、display 非布尔 → undefined
 * - message_end role 白名单（R3 business-logic INFO）：allowed role 通过（user/assistant/
 *   toolResult 全量下发）、未建模 role（bashExecution 等）warn + 跳过（双计防线）、
 *   customType 判定优先于白名单（对齐 handleMessageStart）、畸形 message warn + 降级丢弃
 *
 * 运行：cd packages/runtime && npx vitest run test/event-adapter-message-stream.test.ts
 */
// 帧收窄：sent 元素是宽联合 ServerMessage（payload 全联合），按 type 断言到判别联合
// 成员后 payload 形状取自 protocol SSOT（ServerMessageMap），不手写字段形状。
type CustomStartFrame = Extract<ServerMessageUnion, { type: 'message.customStart' }>
type MessageStartFrame = Extract<ServerMessageUnion, { type: 'message.message_start' }>

type PiTestEvent_m4_m4 = PiMessage & Record<string, unknown>

function createAdapter_m4_m4(options?: EventAdapterOptions): { adapter: EventAdapter; sent: ServerMessage[] } {
  const sent: ServerMessage[] = []
  const send: WsSender = (msg) => { sent.push(msg) }
  const adapter = createEventAdapter('test-session-1', send, options)
  return { adapter, sent }
}

const flushAsync_m4_m4 = () => new Promise<void>(r => setTimeout(r, 0))

function dispatchOne_m3_m3(adapter: EventAdapter, event: PiTestEvent_m4_m4): void {
  adapter.attach({
    onEvent: (listener) => {
      listener(event)
      return () => {}
    },
  })
}

function messageUpdate(sub: Record<string, unknown>): PiTestEvent_m4_m4 {
  return { type: 'message_update', assistantMessageEvent: sub }
}

const SID_m2 = 'test-session-1'

describe('message_update sub-type 翻译矩阵（handleMessageUpdate）', () => {
  let adapter: EventAdapter
  let sent: ServerMessage[]

  beforeEach(() => {
    const r = createAdapter_m4_m4()
    adapter = r.adapter
    sent = r.sent
  })

  it('text_delta：delta 透传 + contentIndex 锚点透传（有序插入锚点）', async () => {
    dispatchOne_m3_m3(adapter, messageUpdate({ type: 'text_delta', delta: 'hel', contentIndex: 2 }))
    await flushAsync_m4_m4()
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('message.text_delta')
    expect(sent[0].payload).toEqual({ sessionId: SID_m2, delta: 'hel', contentIndex: 2 })
  })

  it('text_delta：delta 缺省空串 + 无 contentIndex 不产锚点字段（payload 形态稳定）', async () => {
    dispatchOne_m3_m3(adapter, messageUpdate({ type: 'text_delta' }))
    await flushAsync_m4_m4()
    expect(sent[0].payload).toEqual({ sessionId: SID_m2, delta: '' })
  })

  it('thinking_delta：delta + contentIndex 同构透传（W07 微项 1：与 text_delta 对齐）+ 词表内出站盖章', async () => {
    dispatchOne_m3_m3(adapter, messageUpdate({ type: 'thinking_delta', delta: 'reason', contentIndex: 0 }))
    await flushAsync_m4_m4()
    expect(sent[0].type).toBe('message.thinking_delta')
    // [thinking-time-fix E4] thinking_delta 在出站盖章词表内：经 interpreter.send 写
    // payload.timestamp（runtime 单一盖章点）；text_delta 不在词表 → 对应用例 toEqual 锁无戳形态
    expect(sent[0].payload).toMatchObject({ sessionId: SID_m2, delta: 'reason', contentIndex: 0 })
    expect(typeof (sent[0].payload as { timestamp?: unknown }).timestamp).toBe('number')
  })

  it('thinking_start：contentIndex 有则透传、无则不产字段；thinking_end：无锚点字段（三帧均在盖章词表，出站带 timestamp）', async () => {
    dispatchOne_m3_m3(adapter, messageUpdate({ type: 'thinking_start', contentIndex: 1 }))
    await flushAsync_m4_m4()
    expect(sent[0].type).toBe('message.thinking_start')
    expect(sent[0].payload).toMatchObject({ sessionId: SID_m2, contentIndex: 1 })
    expect(typeof (sent[0].payload as { timestamp?: unknown }).timestamp).toBe('number')

    const r2 = createAdapter_m4_m4()
    dispatchOne_m3_m3(r2.adapter, messageUpdate({ type: 'thinking_start' }))
    await flushAsync_m4_m4()
    expect(r2.sent[0].payload).toMatchObject({ sessionId: SID_m2 })
    expect(typeof (r2.sent[0].payload as { timestamp?: unknown }).timestamp).toBe('number')

    const r3 = createAdapter_m4_m4()
    dispatchOne_m3_m3(r3.adapter, messageUpdate({ type: 'thinking_end' }))
    await flushAsync_m4_m4()
    expect(r3.sent[0].type).toBe('message.thinking_end')
    expect(r3.sent[0].payload).toMatchObject({ sessionId: SID_m2 })
    expect(typeof (r3.sent[0].payload as { timestamp?: unknown }).timestamp).toBe('number')
  })

  it('噪声 sub-type（toolcall_start/delta、text_start/end）→ noop：零 WS 帧产出', async () => {
    for (const type of ['toolcall_start', 'toolcall_delta', 'text_start', 'text_end']) {
      dispatchOne_m3_m3(adapter, messageUpdate({ type }))
    }
    await flushAsync_m4_m4()
    expect(sent).toEqual([])
  })

  it('未知 sub-type → warn + noop（不崩、不断流）', async () => {
    expect(() => dispatchOne_m3_m3(adapter, messageUpdate({ type: 'future_subtype' }))).not.toThrow()
    await flushAsync_m4_m4()
    expect(sent).toEqual([])
  })

  it('assistantMessageEvent 缺失 → noop（防御：异常帧不产 WS 消息）', async () => {
    dispatchOne_m3_m3(adapter, { type: 'message_update' })
    await flushAsync_m4_m4()
    expect(sent).toEqual([])
  })
})
})
})
})
