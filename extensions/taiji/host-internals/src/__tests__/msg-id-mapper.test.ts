import { beforeEach, describe, expect, it, vi } from 'vitest'

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@zhushanwen/pi-extension-logger', () => ({ getLogger: () => loggerMock }))

import registerExtension from '../index'
import { __resetPendingClientUuidForTest } from '../msg-id-mapper'
import type { ExtensionAPI, ExtensionContext, InputEvent } from '@earendil-works/pi-coding-agent'

const UUID = 'u-123e4567-e89b-12d3-a456-426614174000'
const OTHER_UUID = 'u-123e4567-e89b-12d3-a456-426614174111'
const marker = (uuid: string): string => `<!--taiji:msg:${uuid}-->`

interface Harness {
  input: (text: string, source?: string) => unknown
  fire: (event: string, payload?: unknown, leafId?: string | null) => unknown
  appendEntry: ReturnType<typeof vi.fn>
}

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
  const fire = (event: string, payload: unknown = {}, leafId: string | null = null): unknown => {
    const ctx = { sessionManager: { getLeafId: () => leafId } } as unknown as ExtensionContext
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
    h.fire('message_end', { type: 'message_end', message: { role: 'user', content: [] } })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, 'user-entry')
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
    h.fire('message_end', { type: 'message_end', message: { role: 'user', content: [] } })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, 'user-entry')
    expect(h.appendEntry).not.toHaveBeenCalled()
  })

  it('user message_end 只置标志；leafId 为空时保留并在下一钩子重试', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    expect(h.fire('message_end', { type: 'message_end', message: { role: 'user', content: [] } })).toBeUndefined()
    expect(h.appendEntry).not.toHaveBeenCalled()
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, null)
    expect(h.appendEntry).not.toHaveBeenCalled()
    h.fire('turn_end', { type: 'turn_end' }, 'user-entry')
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
    expect(h.appendEntry).toHaveBeenCalledWith('taiji.client-msg-id', {
      clientUuid: UUID,
      userEntryId: 'user-entry',
    })
  })

  it('agent_end 是 abort 兜底，成功后重复钩子不重复写', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: { role: 'user', content: [] } })
    h.fire('agent_end', { type: 'agent_end', messages: [] }, 'user-entry')
    h.fire('agent_end', { type: 'agent_end', messages: [] }, 'later-entry')
    expect(h.appendEntry).toHaveBeenCalledTimes(1)
  })

  it('appendEntry 抛错时保留 pending，下一钩子幂等重试', () => {
    const h = createHarness()
    h.input(`task ${marker(UUID)}`)
    h.fire('message_end', { type: 'message_end', message: { role: 'user', content: [] } })
    h.appendEntry.mockImplementationOnce(() => { throw new Error('append failed') })
    h.fire('message_start', { type: 'message_start', message: { role: 'assistant' } }, 'user-entry')
    expect(loggerMock.error).toHaveBeenCalledWith('flush error', { detail: expect.stringContaining('append failed') })
    h.fire('turn_end', { type: 'turn_end' }, 'user-entry')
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
})
