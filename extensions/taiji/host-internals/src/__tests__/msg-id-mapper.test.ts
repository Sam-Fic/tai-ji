import { beforeEach, describe, expect, it, vi } from 'vitest'

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@zhushanwen/pi-extension-logger', () => ({ getLogger: () => loggerMock }))

import registerExtension from '../index'
import { __pendingClientUuidCountForTest, __resetPendingClientUuidForTest } from '../msg-id-mapper'
import type { ExtensionAPI, ExtensionContext, InputEvent } from '@earendil-works/pi-coding-agent'

const UUID = 'u-123e4567-e89b-12d3-a456-426614174000'
const OTHER_UUID = 'u-123e4567-e89b-12d3-a456-426614174111'
const marker = (uuid: string): string => `<!--taiji:msg:${uuid}-->`

/** pi 持久化的 user message 形态（content 为 text 块数组；文本 = input 钩子 transform 后的提交文本）。 */
const userMessage = (text: string): { role: string; content: Array<{ type: string; text: string }> } => ({
  role: 'user',
  content: [{ type: 'text', text }],
})

interface Harness {
  input: (text: string, source?: string) => unknown
  fire: (event: string, payload?: unknown, ctx?: unknown) => unknown
  appendEntry: ReturnType<typeof vi.fn>
}

/** leafCtx：宿主只带 getLeafId 的桩形态；entriesCtx：pi 1.0.0 实装形态（对象身份反查）。 */
const leafCtx = (leafId: string | null): unknown =>
  ({ sessionManager: { getLeafId: () => leafId } }) as unknown as ExtensionContext

function createHarness(): Harness {
  const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>()
  const appendEntry = vi.fn()
  const pi = {
    registerCommand: vi.fn(),
    appendEntry,
    on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  } as unknown as ExtensionAPI
  registerExtension(pi)
  const fire = (event: string, payload: unknown = {}, ctx: unknown = leafCtx(null)): unknown => {
    let result: unknown
    for (const handler of handlers.get(event) ?? []) result = handler(payload, ctx)
    return result
  }
  return {
    input: (text: string, source = 'rpc') => fire('input', { type: 'input', text, source } satisfies InputEvent),
    fire,
    appendEntry,
  }
}

beforeEach(() => {
  __resetPendingClientUuidForTest()
  vi.clearAllMocks()
})

describe('msg-id-mapper U1 写入恢复', () => {
  it('input 剥离全部标记并保留最后一个 clientUuid', () => {
    const h = createHarness()
    expect(h.input(`task ${marker(UUID)}${marker(OTHER_UUID)}`)).toEqual({ action: 'transform', text: 'task' })
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', {
      clientUuid: OTHER_UUID,
      userEntryId: 'user-entry',
    })
  })

  it('无标记、非 rpc 与畸形标记不进入 pending', () => {
    const h = createHarness()
    expect(h.input('plain prompt')).toEqual({ action: 'continue' })
    expect(h.input(`task ${marker(UUID)}`, 'interactive')).toEqual({ action: 'continue' })
    expect(h.input(`task ${marker('u-abc')}`)).toEqual({ action: 'continue' })
    h.fire('message_end', { type: 'message_end', message: userMessage('plain prompt') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(h.appendEntry).not.toHaveBeenCalled()
  })

  it('落盘内容与提交摘要不匹配时不捕获；内容一致后写入', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    // 内容不匹配（无标记消息 / 图形界输入等）不捕获队列项
    h.fire('message_end', { type: 'message_end', message: userMessage('unrelated text') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(h.appendEntry).not.toHaveBeenCalled()
    h.fire('turn_end', { type: 'turn_end' }, leafCtx('user-entry'))
    expect(h.appendEntry).not.toHaveBeenCalled()
    // 内容一致（真实落盘）才捕获并写入
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('user-entry'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'user-entry' })
  })

  it('agent_end 是 abort 兜底，成功后重复钩子不重复写', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('user-entry'))
    h.fire('agent_end', { type: 'agent_end', messages: [] }, leafCtx('later-entry'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
  })

  it('appendEntry 抛错时保留 pending，下一钩子幂等重试', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.appendEntry.mockImplementationOnce(() => { throw new Error('append failed') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, leafCtx('user-entry'))
    expect(loggerMock.error).toHaveBeenCalledWith('flush error', { detail: expect.stringContaining('append failed') })
    h.fire('turn_end', { type: 'turn_end' }, leafCtx('user-entry'))
    expect(h.appendEntry).toHaveBeenCalledTimes(2)
    expect(h.appendEntry).toHaveBeenLastCalledWith('taiji.client-msg-id', {
      clientUuid: UUID,
      userEntryId: 'user-entry',
    })
  })

  it('index 注册链只保留 msg-id-mapper 的 message_end/agent_end 钩子', () => {
    const on = vi.fn((_event: string) => () => {})
    const pi = {
      registerCommand: vi.fn(),
      appendEntry: vi.fn(),
      on,
    } as unknown as ExtensionAPI
    registerExtension(pi)
    expect(on.mock.calls.filter(([event]) => event === 'message_end')).toHaveLength(1)
    expect(on.mock.calls.filter(([event]) => event === 'agent_end')).toHaveLength(1)
  })

  it('流式中排队多条 prompt：按队列序各归其主（FIFO 不被末个覆盖）', () => {
    const h = createHarness()
    // pi 1.0.0 prompt()：两次 input 钩子先于任一 user entry 落盘
    h.input(`first ${marker(UUID)}`)
    h.input(`second ${marker(OTHER_UUID)}`)
    // 排队消息按序发 user message_end（提交文本各归各的落盘消息，摘要按序捕获）
    h.fire('message_end', { type: 'message_end', message: userMessage('first') })
    h.fire('message_end', { type: 'message_end', message: userMessage('second') })
    // 两次 flush（宿主无 getEntries → leaf 代理逐项消费，队列序与落盘顺序对齐）
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-A'))
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-B'))
    expect(h.appendEntry).toHaveBeenCalledTimes(2)
    expect(h.appendEntry).toHaveBeenNthCalledWith(1, 'taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-A' })
    expect(h.appendEntry).toHaveBeenNthCalledWith(2, 'taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-B' })
  })

  it('宿主带 getEntries 时按对象身份反查精确 entry id，不再依赖 leaf 代理', () => {
    const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>()
    const appendEntry = vi.fn()
    const pi = {
      registerCommand: vi.fn(),
      appendEntry,
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? []
        list.push(handler)
        handlers.set(event, list)
        return () => {}
      },
    } as unknown as ExtensionAPI
    registerExtension(pi)
    const fire = (event: string, payload: unknown, ctx: unknown): void => {
      for (const handler of handlers.get(event) ?? []) handler(payload, ctx)
    }
    const entryA = { id: 'real-entry-A', message: userMessage('first') }
    const entryB = { id: 'real-entry-B', message: userMessage('second') }
    // leaf 故意指向「别的东西」（pi 排队形态下 getLeafId 不可信）
    const ctx = { sessionManager: { getLeafId: () => 'some-other-entry', getEntries: () => [entryA, entryB] } }
    fire('input', { type: 'input', source: 'rpc', text: `first ${marker(UUID)}` }, ctx)
    fire('input', { type: 'input', source: 'rpc', text: `second ${marker(OTHER_UUID)}` }, ctx)
    fire('message_end', { type: 'message_end', message: entryA.message }, ctx)
    fire('message_end', { type: 'message_end', message: entryB.message }, ctx)
    fire('message_start', { type: 'message_start' }, ctx)
    fire('message_start', { type: 'message_start' }, ctx)
    expect(appendEntry).toHaveBeenCalledTimes(2)
    expect(appendEntry).toHaveBeenNthCalledWith(1, 'taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'real-entry-A' })
    expect(appendEntry).toHaveBeenNthCalledWith(2, 'taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'real-entry-B' })
  })

  it('带 getEntries 但身份未命中（entry 尚未落盘）时保留队列等下一钩子，不退回 leaf', () => {
    const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>()
    const appendEntry = vi.fn()
    const pi = {
      registerCommand: vi.fn(),
      appendEntry,
      on: (event: string, handler: (e: unknown, ctx?: unknown) => unknown) => {
        const list = handlers.get(event) ?? []
        list.push(handler)
        handlers.set(event, list)
        return () => {}
      },
    } as unknown as ExtensionAPI
    registerExtension(pi)
    const fire = (event: string, payload: unknown, ctx: unknown): void => {
      for (const handler of handlers.get(event) ?? []) handler(payload, ctx)
    }
    const message = userMessage('task')
    const emptyCtx = { sessionManager: { getLeafId: () => 'stale-leaf', getEntries: () => [] } }
    fire('input', { type: 'input', source: 'rpc', text: `task ${marker(UUID)}` }, emptyCtx)
    fire('message_end', { type: 'message_end', message }, emptyCtx)
    fire('message_start', { type: 'message_start' }, emptyCtx)
    expect(appendEntry).not.toHaveBeenCalled()
    // 落盘完成后身份命中
    const entry = { id: 'real-entry', message }
    const readyCtx = { sessionManager: { getLeafId: () => 'whatever', getEntries: () => [entry] } }
    fire('turn_end', { type: 'turn_end' }, readyCtx)
    expect(appendEntry).toHaveBeenCalledTimes(1)
    expect(appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'real-entry' })
  })

  it('无标记的 user message_end 不占队列槽位（不与带标记项错配）', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('unmarked local input') })
    h.fire('message_end', { type: 'message_end', message: userMessage('task') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-A'))
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-B'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-A' })
  })
})

describe('msg-id-mapper 幽灵防护（prune RV-3）', () => {
  it('永不落盘的队头（pi 拒绝 prompt）不错位后继映射：按摘要跳过幽灵直配后继', () => {
    const h = createHarness()
    h.input(`first ${marker(UUID)}`) // 提交后 pi 拒绝（无模型 / 无凭据）：永不落盘
    h.input(`second ${marker(OTHER_UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('second') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-second'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-second' })
    // 幽灵仍滞留（未达清除窗），后继落盘照常各归其主
    expect(__pendingClientUuidCountForTest()).toBe(1)
    h.input(`third ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: userMessage('third') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-third'))
    expect(h.appendEntry).toHaveBeenLastCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-third' })
  })

  it('撤销重投的重复条目：真实落盘消息绑到最近一条同摘要条目，重投原条目成幽灵', () => {
    const h = createHarness()
    h.input(`p2 ${marker(UUID)}`) // 排队 P2
    h.input(`p3 ${marker(OTHER_UUID)}`) // 排队 P3
    h.input(`p3 ${marker(OTHER_UUID)}`) // 撤销 P2 → clear_queue 全收 → P3 以原 id 重投 → 再次入队
    h.fire('message_end', { type: 'message_end', message: userMessage('p3') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-p3'))
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: OTHER_UUID, userEntryId: 'entry-p3' })
  })

  it('连续 3 个 turn 边界未被捕获的条目判幽灵清除，warn 一次', () => {
    const h = createHarness()
    h.input(`first ${marker(UUID)}`) // 永不落盘
    for (let boundary = 0; boundary < 2; boundary += 1) {
      h.fire('turn_end', { type: 'turn_end' })
      expect(__pendingClientUuidCountForTest()).toBe(1)
    }
    h.fire('turn_end', { type: 'turn_end' })
    expect(__pendingClientUuidCountForTest()).toBe(0)
    expect(loggerMock.warn).toHaveBeenCalledTimes(1)
    expect(String(loggerMock.warn.mock.calls[0]?.[0])).toContain('purged ghost pending mappings')
  })

  it('捕获即脱离幽灵计数：排队项跨越 2 个边界后落盘仍各归其主（真机 C8-1 时序）', () => {
    const h = createHarness()
    h.input(`first ${marker(UUID)}`)
    // 排队当回合终态：turn_end + agent_end 成对（合法条目最多跨这 2 个边界）
    h.fire('turn_end', { type: 'turn_end' })
    h.fire('agent_end', { type: 'agent_end', messages: [] })
    expect(__pendingClientUuidCountForTest()).toBe(1)
    // 下一回合 user 落盘 → 捕获 → message_start 写映射
    h.fire('message_end', { type: 'message_end', message: userMessage('first') })
    h.fire('message_start', { type: 'message_start' }, leafCtx('entry-first'))
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', { clientUuid: UUID, userEntryId: 'entry-first' })
    expect(loggerMock.warn).not.toHaveBeenCalled()
  })
})
