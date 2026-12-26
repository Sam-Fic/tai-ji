import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
describe('message_start 畸形字段检查（handleMessageStart custom 分支）', () => {
  it('customType 非字符串（number / null）→ 不走 custom 分支，按 assistant turn 产 message_start', async () => {
    const { adapter, sent } = createAdapter_m4_m4()
    dispatchOne_m3_m3(adapter, { type: 'message_start', message: { customType: 123, content: 'x' } })
    await flushAsync_m4_m4()
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('message.message_start') // fallback 分支（非 customStart）
    const start = sent[0] as MessageStartFrame
    expect(start.payload.messageId).toMatch(/^a-/) // 生成 messageId 供 file_changes 挂载
  })

  it('details 畸形（数组 / 原始值）→ customStart 帧 details 缺省（不透传谎报类型）', async () => {
    for (const bad of [[1, 2], 'string-details', 42]) {
      const { adapter, sent } = createAdapter_m4_m4()
      dispatchOne_m3_m3(adapter, { type: 'message_start', message: { customType: 'subagent-bg-notify', details: bad } })
      await flushAsync_m4_m4()
      expect(sent[0].type).toBe('message.customStart')
      const custom = sent[0] as CustomStartFrame
      expect(custom.payload.details).toBeUndefined()
    }
  })

  it('content 非字符串 / display 非布尔 → 对应字段缺省（customType 合法仍走 custom 分支）', async () => {
    const { adapter, sent } = createAdapter_m4_m4()
    dispatchOne_m3_m3(adapter, {
      type: 'message_start',
      message: { customType: 'workflow-result', content: 99, display: 'yes' },
    })
    await flushAsync_m4_m4()
    expect(sent[0].type).toBe('message.customStart')
    const custom = sent[0] as CustomStartFrame
    expect(custom.payload.customType).toBe('workflow-result')
    expect(custom.payload.content).toBeUndefined()
    expect(custom.payload.display).toBeUndefined()
  })

  it('msg 有但无 role 且无 customType（assistant turn 变体）→ fallback messageId 路径', async () => {
    const { adapter, sent } = createAdapter_m4_m4()
    dispatchOne_m3_m3(adapter, { type: 'message_start', message: { summary: 'partial' } })
    await flushAsync_m4_m4()
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('message.message_start')
    const start = sent[0] as MessageStartFrame
    expect(start.payload.messageId).toMatch(/^a-/)
  })
})

// ── message_end role 白名单（R3 business-logic INFO：S2 双计防线直接断言）──
// pi 0.84.1 实证未建模 role（bashExecution/compactionSummary/branchSummary）不经 message_end，
// 但该假设此前只存在于注释——白名单把它升级为结构防线：若未来 pi 行为漂移补发这些 role，
// 未列 role 必须被跳过（否则 registry applyEntry 与 bashResultEffect 等既有 effect 双计）。

describe('message_end role 白名单（handleMessageEnd）', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('allowed role（user/assistant/toolResult）→ message.message_end 帧（entry 实时 feed 载体）', async () => {
    for (const role of ['user', 'assistant', 'toolResult']) {
      const { adapter, sent } = createAdapter_m4_m4()
      const ts = 1_755_000_000_000
      const message = { role, content: 'hello', timestamp: ts }
      dispatchOne_m3_m3(adapter, { type: 'message_end', message })
      await flushAsync_m4_m4()

      expect(sent).toHaveLength(1)
      expect(sent[0].type).toBe('message.message_end')
      // entry 形状：type message / parentId null / message 原样透传（reducer 输入 = 持久化
      // entry 同构）。timestamp = 到达时刻（live ≡ reload 同源语义，8e844eaa9）：pi message
      // 级 timestamp 是消息开始时刻，JSONL entry 级是追加时刻，合成 entry 镜像后者
      const payload = sent[0].payload as { sessionId: string; entry: { type: string; parentId: null; timestamp: string; message: unknown } }
      expect(payload).toEqual({
        sessionId: SID_m2,
        entry: { type: 'message', parentId: null, timestamp: expect.any(String), message },
      })
      expect(Math.abs(Date.parse(payload.entry.timestamp) - Date.now())).toBeLessThan(5000)
    }
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('未建模 role（bashExecution/compactionSummary）→ warn + 跳过：零 WS 帧（双计防线）', async () => {
    const { adapter, sent } = createAdapter_m4_m4()
    for (const role of ['bashExecution', 'compactionSummary', 'branchSummary']) {
      dispatchOne_m3_m3(adapter, { type: 'message_end', message: { role, content: 'x' } })
    }
    await flushAsync_m4_m4()

    expect(sent).toEqual([]) // 不产任何 WS 帧（含 noop 帧也不上 wire）
    for (const role of ['bashExecution', 'compactionSummary', 'branchSummary']) {
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`message_end with unmodeled role '${role}', skipping (dual-count guard`),
      )
    }
  })

  it('customType 判定：role 不在白名单但 customType 存在 → 放行（custom 以 customType 为权威标识，对齐 handleMessageStart）', async () => {
    const { adapter, sent } = createAdapter_m4_m4()
    // pi custom message 的 role 形如 'custom'（不在白名单），权威标识是 customType 字段
    const message = { role: 'custom', customType: 'subagent-bg-notify', content: 'bg done' }
    dispatchOne_m3_m3(adapter, { type: 'message_end', message })
    await flushAsync_m4_m4()

    expect(sent).toHaveLength(1)
    const end = sent[0] as Extract<ServerMessageUnion, { type: 'message.message_end' }>
    expect(sent[0].type).toBe('message.message_end')
    expect(end.payload.entry?.message).toEqual(message)
    expect(warnSpy).not.toHaveBeenCalled() // custom 放行不是告警路径
  })

  it('畸形 message（缺失 / role 非字符串）→ warn + noop 降级丢弃（不中断事件流）', async () => {
    const { adapter, sent } = createAdapter_m4_m4()
    dispatchOne_m3_m3(adapter, { type: 'message_end' }) // message 缺失（pi 契约外）
    dispatchOne_m3_m3(adapter, { type: 'message_end', message: { role: 42 } }) // role 非字符串
    await flushAsync_m4_m4()

    expect(sent).toEqual([])
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('message_end without message or role, skipping'))
  })
})
})
describe('event-adapter-toolresult', () => {
/**
 * EventAdapter: toolResult message_start 语义修正测试。
 *
 * 根因：pi agent-core 每个工具执行完会 emit message_start{message:{role:'toolResult'}} +
 * message_end{message:{role:'toolResult'}}（agent-loop.js emitToolResultMessage）。
 * event-adapter 的 handleMessageStart 兜底分支把 toolResult 当 assistant turn 翻译，
 * 产出无意义的 message.message_start（前端建空 assistant message），
 * 干扰 findLastAssistantIndex 导致后续 tool_call_end 匹配错位。
 *
 * 修正：role==='toolResult' 不转发（return null）——前端已通过 tool_execution_end
 * 拿到 output，toolResult message_start 是 pi 内部记账，对前端是噪声。
 *
 * 运行：pnpm --filter @taiji/runtime run test -- test/event-adapter-toolresult.test.ts
 */
type PiTestEvent_m4_m4 = PiMessage & Record<string, unknown>

function createAdapter_m4_m4(): { adapter: EventAdapter; sent: ServerMessage[] } {
  const sent: ServerMessage[] = []
  const send: WsSender = (msg) => { sent.push(msg) }
  const adapter = createEventAdapter('test-session-1', send)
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

describe('EventAdapter: toolResult message_start 语义修正', () => {
  let adapter: EventAdapter
  let sent: ServerMessage[]

  beforeEach(() => {
    const result = createAdapter_m4_m4()
    adapter = result.adapter
    sent = result.sent
  })

  it('U1: role=toolResult 的 message_start 不转发到前端', async () => {
    dispatchOne_m3_m3(adapter, {
      type: 'message_start',
      message: {
        role: 'toolResult',
        toolCallId: 'tc-1',
        toolName: 'read',
        content: [{ type: 'text', text: '文件内容' }],
        isError: false,
        timestamp: Date.now(),
      },
    })
    await flushAsync_m4_m4()

    // toolResult 是 pi 内部记账（agent-loop emitToolResultMessage），
    // 前端已通过 tool_execution_end 拿到 output，不应再建空 assistant message
    expect(sent).toHaveLength(0)
  })

  it('U2: 无 role 的 assistant turn message_start 仍正常产出（回归保护）', async () => {
    dispatchOne_m3_m3(adapter, {
      type: 'message_start',
      message: undefined,
    })
    await flushAsync_m4_m4()

    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('message.message_start')
    expect(sent[0].payload).toHaveProperty('messageId')
  })

  it('U4: tool_execution_end → message_start(toolResult) → message_start(assistant) 序列', async () => {
    // 模拟 agent-loop.js:261-266 的真实事件序列：
    // tool_execution_end（带 output）→ message_start(toolResult) → message_start(assistant turn)
    dispatchOne_m3_m3(adapter, {
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'done' }] },
      isError: false,
    })
    dispatchOne_m3_m3(adapter, {
      type: 'message_start',
      message: {
        role: 'toolResult',
        toolCallId: 'tc-1',
        toolName: 'read',
        content: [{ type: 'text', text: 'done' }],
        isError: false,
      },
    })
    dispatchOne_m3_m3(adapter, {
      type: 'message_start',
      message: undefined, // 下一个 assistant turn
    })
    await flushAsync_m4_m4()

    // tool_execution_end 产出 message.tool_call_end（带 output，前端据此更新 toolCall）
    // toolResult message_start 不产出（噪声过滤）
    // assistant turn message_start 产出 message.message_start
    expect(sent).toHaveLength(2)
    expect(sent[0].type).toBe('message.tool_call_end')
    // [w21] payload 换 toolResult message entry 形态（isError:false ≡ status:'completed'）
    expect(sent[0].payload).toMatchObject({ entry: { type: 'message', message: { toolCallId: 'tc-1', isError: false } } })
    expect(sent[1].type).toBe('message.message_start')
  })
})
})
});
})
