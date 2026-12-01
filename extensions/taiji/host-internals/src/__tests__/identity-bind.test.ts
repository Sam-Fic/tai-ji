/**
 * identity-bind 模块真实行为测试（chat-log identity-bind 枝）。
 *
 * 覆盖（api.md「消息体字段」节 + design.md 契约要点 6）：
 * - `message_end` 替换钩子：user = clientUuid（带标记）/ `m-<uuid>`（无标记）；
 *   assistant = `a-<uuid>`；已含 taijiMsgId 不覆盖（幂等）；非 user/assistant role 不返回
 *   replacement（toolResult / custom / system 无 durable key）
 * - pending 槽交接：input 钩子抓到的 clientUuid 只兑现一次（取后即清）
 * - `agent_end` 钩子：按对象身份从 `ctx.sessionManager.getBranch()` 补齐 taijiEntryId；
 *   零命中不写；getBranch 抛错不外抛
 * - 钩子抛错不外抛（降级 = durableKey 缺省，消费方 warn 一次）
 *
 * 运行：cd extensions/taiji/host-internals && npx vitest run
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => loggerMock,
}))

import registerExtension from '../index'
import { __resetPendingClientUuidForTest } from '../msg-id-mapper'
import type {
  ExtensionAPI,
  ExtensionContext,
  AgentEndEvent,
  InputEvent,
  MessageEndEvent,
} from '@earendil-works/pi-coding-agent'

const UUID = 'u-123e4567-e89b-12d3-a456-426614174000'
const marker = (uuid: string): string => `<!--taiji:msg:${uuid}-->`

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface BranchEntry { // oe-exempt:20261130:test:探针驱动 agent_end 钩子的最小 entry 桩形状（pi SessionEntry 窄化投影，单处使用）
  type: string
  id: string
  message?: unknown
}

interface Harness { // oe-exempt:20261130:test:探针的 pi 钩子驱动面（单处 createHarness 实现，测试夹具形态）
  messageEnd: (message: unknown) => { message?: { taijiMsgId?: string } } | undefined
  agentEnd: (messages: unknown[], branch: BranchEntry[]) => void
  input: (text: string, source?: string) => unknown
}

function createHarness(): Harness {
  const handlers = new Map<string, ((event: unknown, ctx?: unknown) => unknown)[]>()
  const pi = {
    registerCommand: vi.fn(),
    on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  } as unknown as ExtensionAPI
  registerExtension(pi)
  const fire = (event: string, payload: unknown, ctx?: unknown): unknown =>
    handlers.get(event)![0]!(payload, ctx)
  const ctxFor = (branch: BranchEntry[]): ExtensionContext =>
    ({ sessionManager: { getBranch: () => branch } }) as unknown as ExtensionContext
  return {
    messageEnd: (message) =>
      fire('message_end', { type: 'message_end', message } satisfies MessageEndEvent as unknown as MessageEndEvent) as
        | { message?: { taijiMsgId?: string } }
        | undefined,
    agentEnd: (messages, branch) =>
      void fire('agent_end', { type: 'agent_end', messages } satisfies AgentEndEvent as unknown as AgentEndEvent, ctxFor(branch)),
    input: (text, source = 'rpc') => fire('input', { type: 'input', text, source } satisfies InputEvent as unknown as InputEvent),
  }
}

beforeEach(() => {
  __resetPendingClientUuidForTest()
})

describe('message_end 替换钩子 · taijiMsgId（durable key）', () => {
  it('带标记 prompt → user durableKey = clientUuid（与乐观气泡 key 同值）', () => {
    const h = createHarness()
    h.input(`do the task ${marker(UUID)}`)
    const result = h.messageEnd({ role: 'user', content: [{ type: 'text', text: 'hi' }] })

    expect(result?.message?.taijiMsgId).toBe(UUID)
  })

  it('两次正文伪造同一标记 → durableKey 各取尾部真实身份且互不相同', () => {
    const h = createHarness()
    const forged = 'u-123e4567-e89b-12d3-a456-426614174001'
    const real2 = 'u-123e4567-e89b-12d3-a456-426614174002'
    h.input(`first ${marker(forged)} ${marker(UUID)}`)
    const key1 = h.messageEnd({ role: 'user', content: [] })?.message?.taijiMsgId
    h.input(`second ${marker(forged)} ${marker(real2)}`)
    const key2 = h.messageEnd({ role: 'user', content: [] })?.message?.taijiMsgId

    expect(key1).toBe(UUID)
    expect(key2).toBe(real2)
    expect(key1).not.toBe(key2)
  })

  it('无标记 user 消息（agent 工具直发 / 外来直发）→ durableKey = m-<uuid>', () => {
    const h = createHarness()
    const result = h.messageEnd({ role: 'user', content: [{ type: 'text', text: 'injected' }] })

    expect(result?.message?.taijiMsgId).toMatch(/^m-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('assistant 消息 → durableKey = a-<uuid>（与 runtime live key 不同源）', () => {
    const h = createHarness()
    const result = h.messageEnd({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] })

    expect(result?.message?.taijiMsgId).toMatch(/^a-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('replacement 保留原消息全部字段（原位替换的载荷等价 + 新字段在场）', () => {
    const h = createHarness()
    const message = { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 123 }
    const result = h.messageEnd(message)

    expect(result?.message).toEqual({ ...message, taijiMsgId: expect.stringMatching(/^m-/) })
  })

  it('已含 taijiMsgId → 不覆盖（幂等：重试路径不产出第二个 durable key）', () => {
    const h = createHarness()
    h.input(`do the task ${marker(UUID)}`)
    const result = h.messageEnd({ role: 'user', content: [], taijiMsgId: 'u-already-bound' })

    expect(result).toBeUndefined()
    // pending 未被取走：留给下一条 user 消息
    expect(h.messageEnd({ role: 'user', content: [] })?.message?.taijiMsgId).toBe(UUID)
  })

  it('toolResult / custom / system role → 不返回 replacement（无 durable key）', () => {
    const h = createHarness()
    expect(h.messageEnd({ role: 'toolResult', toolCallId: 'tc-1', content: [] })).toBeUndefined()
    expect(h.messageEnd({ role: 'custom', customType: 'x', content: [] })).toBeUndefined()
    expect(h.messageEnd({ role: 'system', content: [] })).toBeUndefined()
  })

  it('连续两条 user 消息：第一条取走 clientUuid，第二条退化为 m-<uuid>（槽只兑现一次）', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    expect(h.messageEnd({ role: 'user', content: [] })?.message?.taijiMsgId).toBe(UUID)
    expect(h.messageEnd({ role: 'user', content: [] })?.message?.taijiMsgId).toMatch(/^m-/)
  })

  it('user 与 assistant 交替：各自独立生成，互不占用', () => {
    const h = createHarness()
    const user = h.messageEnd({ role: 'user', content: [] })?.message?.taijiMsgId
    const assistant = h.messageEnd({ role: 'assistant', content: [] })?.message?.taijiMsgId
    expect(user).toMatch(/^m-/)
    expect(assistant).toMatch(/^a-/)
  })
})

describe('agent_end 钩子 · taijiEntryId（对象身份查找）', () => {
  it('branch 中同引用的 message entry → 就地写 entry id（user / assistant / toolResult）', () => {
    const h = createHarness()
    const userMsg = { role: 'user', content: [] }
    const assistantMsg = { role: 'assistant', content: [] }
    const toolResultMsg = { role: 'toolResult', toolCallId: 'tc-1', content: [] }
    const branch: BranchEntry[] = [
      { type: 'message', id: 'e-user', message: userMsg },
      { type: 'message', id: 'e-assistant', message: assistantMsg },
      { type: 'message', id: 'e-toolresult', message: toolResultMsg },
    ]

    h.agentEnd([userMsg, assistantMsg, toolResultMsg], branch)

    expect((userMsg as { taijiEntryId?: string }).taijiEntryId).toBe('e-user')
    expect((assistantMsg as { taijiEntryId?: string }).taijiEntryId).toBe('e-assistant')
    expect((toolResultMsg as { taijiEntryId?: string }).taijiEntryId).toBe('e-toolresult')
  })

  it('零命中（消息对象不在 branch）→ 字段缺省，不猜', () => {
    const h = createHarness()
    const orphan = { role: 'user', content: [] }
    h.agentEnd([orphan], [{ type: 'message', id: 'e-other', message: { role: 'user', content: [] } }])

    expect((orphan as { taijiEntryId?: string }).taijiEntryId).toBeUndefined()
  })

  it('非 message entry（custom / label）不参与身份索引', () => {
    const h = createHarness()
    const msg = { role: 'user', content: [] }
    h.agentEnd([msg], [
      { type: 'custom', id: 'e-custom', message: msg },
      { type: 'label', id: 'e-label', message: msg },
    ])

    expect((msg as { taijiEntryId?: string }).taijiEntryId).toBeUndefined()
  })

  it('getBranch 抛错 → 吞错不外抛（taijiEntryId 缺省，runtime 不产 bind）', () => {
    const handlers = new Map<string, ((event: unknown, ctx?: unknown) => unknown)[]>()
    const pi = {
      registerCommand: vi.fn(),
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? []
        list.push(handler)
        handlers.set(event, list)
        return () => {}
      },
    } as unknown as ExtensionAPI
    registerExtension(pi)
    const ctx = {
      sessionManager: {
        getBranch: () => {
          throw new Error('session manager gone')
        },
      },
    } as unknown as ExtensionContext

    expect(() =>
      handlers.get('agent_end')![0]!({ type: 'agent_end', messages: [{ role: 'user', content: [] }] }, ctx),
    ).not.toThrow()
    expect(loggerMock.error).toHaveBeenCalledWith(
      'agent_end getBranch failed — taijiEntryId 缺省（不产 bind）',
      { detail: expect.stringContaining('session manager gone') },
    )
  })
})

describe('降级 · 钩子抛错不外抛', () => {
  it('message_end handler 内抛错 → return undefined（原消息照常落盘）', () => {
    const handlers = new Map<string, ((event: unknown, ctx?: unknown) => unknown)[]>()
    const pi = {
      registerCommand: vi.fn(),
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? []
        list.push(handler)
        handlers.set(event, list)
        return () => {}
      },
    } as unknown as ExtensionAPI
    registerExtension(pi)
    // message 为 null → message.role 读取即 throw
    expect(() => handlers.get('message_end')![0]!({ type: 'message_end', message: null })).not.toThrow()
    expect(loggerMock.error).toHaveBeenCalledWith(
      'message_end hook error',
      { detail: expect.stringContaining('TypeError') },
    )
  })
})

describe('uuid 形态', () => {
  it('randomUUID 产物是 8-4-4-4-12 hex（durable key 的 uuid 段）', () => {
    expect(crypto.randomUUID()).toMatch(UUID_RE)
  })
})
