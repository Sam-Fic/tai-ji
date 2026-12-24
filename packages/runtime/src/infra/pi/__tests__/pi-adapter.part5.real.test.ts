import { describe, expect, it, vi } from 'vitest'
import { translate } from '../event-adapter.js'
import { EventInterpreter } from '../../../services/session/event-interpreter.js'
import type { PiEvent } from '../pi-protocol.js'
import type { ServerMessage } from '@taiji/shared'

type PiTestEvent_m5 = Record<string, unknown>

const SID_m2 = 'sess-d6'

// ── stdout 单通路「恰一次」断言（interpreter 层）────────────────

/**
 * 装配最小 interpreter：只统计 executeHooks('onPiEvent', …) 触发与 WS 帧。
 */
function setup() {
  const hookCalls: Array<{ hookType: string; context: Record<string, unknown> }> = []
  const sent: ServerMessage[] = []
  const interpreter = new EventInterpreter(SID_m2, {
    send: (msg) => { sent.push(msg) },
    executeHooks: async (hookType: string, context: Record<string, unknown>) => {
      hookCalls.push({ hookType, context })
      return { blocked: false }
    },
  })
  return { interpreter, hookCalls, sent }
}

// 来源：test/domains-bundle.test.ts（stdout single-path exactly-once 节）
describe('event-adapter-bundle', () => {
describe('event-adapter-dialog-kind', () => {
describe('stdout single-path exactly-once (six migrated event families)', () => {
  it('agent_start / agent_end / message_end / turn_end / tool_execution_start / tool_execution_end 各恰一次 onPiEvent', async () => {
    const { interpreter, hookCalls } = setup()
    const piEventNames = (ctx: Record<string, unknown>) => String(ctx.event)

    // 逐类投递单个事件（经 translate 全链路：构造 pi 原始事件形态 → interpreter.interpret）
    const feeds: PiTestEvent_m5[] = [
      { type: 'agent_start' },
      { type: 'message_start', message: { role: 'assistant' } }, // assistant turn 开始（产出 turn-start + message.message_start）
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } },
      { type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'bash', args: { cmd: 'ls' } },
      { type: 'tool_execution_end', toolCallId: 'tc-1', toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } },
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], timestamp: Date.now() },
      },
      { type: 'turn_end', message: { usage: { input: 1, output: 1, totalTokens: 2 } } },
      {
        type: 'agent_end',
        willRetry: false,
        messages: [{ stopReason: 'stop', usage: { input: 1, output: 1, totalTokens: 3 }, content: [{ type: 'text', text: 'hi' }] }],
      },
    ]
    for (const ev of feeds) {
      // 直用 translate：与生产 EventAdapter.attach 同一翻译入口（纯函数，无旁路消费差异）
      interpreter.interpret(translate(ev as never, SID_m2))
    }
    // tool-call-* 的 hook 改写是异步 handler（void 调用）——flush microtasks 后断言
    await new Promise((r) => setTimeout(r, 0))

    const onPiCalls = hookCalls.filter((c) => c.hookType === 'onPiEvent')
    const byEvent = new Map<string, number>()
    for (const c of onPiCalls) {
      const name = piEventNames(c.context)
      byEvent.set(name, (byEvent.get(name) ?? 0) + 1)
    }

    // 六类迁移事件各自恰一次（bridge 曾转发 → 现在 stdout 单通路零重复）
    for (const name of ['agent_start', 'agent_end', 'message_end', 'turn_end', 'tool_execution_start', 'tool_execution_end']) {
      expect(byEvent.get(name)).toBe(1)
    }
    // 无其他事件名混入（六类迁移事件是本次断言全集；tool_execution_update 等不在迁移清单）
    expect(byEvent.size).toBe(6)
  })

  it('message_end 登记点载荷 = 帧携带的 entry（与 reload 同构）', async () => {
    const { interpreter, hookCalls } = setup()
    const entry = { type: 'message', parentId: null, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [] } }
    interpreter.interpret([
      { kind: 'message', message: { type: 'message.message_end', payload: { sessionId: SID_m2, entry } } } as never,
    ])
    const call = hookCalls.find((c) => c.hookType === 'onPiEvent' && c.context.event === 'message_end')
    expect(call).toBeTruthy()
    expect(call!.context.entry).toEqual(entry)
  })

  it('同一 pi 事件批次内 message_end 恰一次（batch 复投不双触发）', async () => {
    const { interpreter, hookCalls } = setup()
    const ev = { type: 'message_end', message: { role: 'assistant', content: [], timestamp: Date.now() } }
    interpreter.interpret(translate(ev as never, SID_m2))
    const count = hookCalls.filter((c) => c.hookType === 'onPiEvent' && c.context.event === 'message_end').length
    expect(count).toBe(1)
  })
})
})
})

// 来源：test/domains-bundle.test.ts（event-adapter-record-reconcile 节）
describe('event-adapter-bundle', () => {
describe('event-adapter-record-reconcile', () => {
describe('event-adapter：agent_settled → record-reconcile-trigger（组合注册）', () => {
  it('agent_settled 输出 = [agent-settled, trace-trigger, record-reconcile-trigger]（原 handler 在前、追加在后）', () => {
    const out = translate({ type: 'agent_settled' } as PiEvent, 's1')
    expect(out).toEqual([
      { kind: 'agent-settled' },
      { kind: 'trace-trigger', trigger: 'agent_settled' },
      { kind: 'record-reconcile-trigger' },
    ])
  })

  it('entry_appended（子代理主信号）不追加对账触发（对账路径不挂 entry 级信号）', () => {
    const out = translate(
      { type: 'entry_appended', entry: { type: 'custom', customType: 'subagent-record' } } as unknown as PiEvent,
      's1',
    )
    expect(out).toContainEqual({ kind: 'record-entry-appended', customType: 'subagent-record' })
    expect(out).toContainEqual({ kind: 'trace-trigger', trigger: 'entry_appended' })
    expect(out.some((ev) => ev.kind === 'record-reconcile-trigger')).toBe(false)
  })

  it('message_end 只追加 trace-trigger（trace 路径与对账路径不串扰）', () => {
    const out = translate({
      type: 'message_end',
      message: { id: 'm1', role: 'assistant', content: [] },
    } as unknown as PiEvent, 's1')
    expect(out.some((ev) => ev.kind === 'trace-trigger')).toBe(true)
    expect(out.some((ev) => ev.kind === 'record-reconcile-trigger')).toBe(false)
  })
})
describe('event-interpreter：record-reconcile-trigger → onRecordReconcile', () => {
  it('恰好一次、参数 = interpreter 持有 sid（非事件 payload 自报——事件无 payload）', () => {
    const onRecordReconcile = vi.fn()
    const interpreter = new EventInterpreter('sid-rec', { send: () => {}, onRecordReconcile })

    interpreter.interpret([{ kind: 'record-reconcile-trigger' }])

    expect(onRecordReconcile).toHaveBeenCalledTimes(1)
    expect(onRecordReconcile).toHaveBeenCalledWith('sid-rec')
  })

  it('未注入回调 no-op（存量单测装配不受新增 opts 影响）', () => {
    const sent: ServerMessage[] = []
    const interpreter = new EventInterpreter('sid-rec-2', { send: (m) => { sent.push(m) } })

    expect(() => interpreter.interpret([{ kind: 'record-reconcile-trigger' }])).not.toThrow()
    expect(sent).toEqual([])
  })
})
});
});
