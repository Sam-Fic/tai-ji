/**
 * [dmg-r1-1 / dmg-r1-3] filelog 分区旁路帧处置回归：
 * - message.error 放行 legacy effects（错误气泡可见——此前 default no-op 使「BeforeSend 否决 /
 *   hook 异常」零可见反馈）；
 * - bash 执行态在 filelog 分区的配对：bashStart 置、bashExecution entry 确认清（bashResult
 *   帧不入白名单——其 effect 会构造同一 bashExecution entry 与文件确认双计）；
 * - 回合中段（assistant 已落持久层）markSessionError 复位 turnInFlight。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { createChatStore } from '../store'
import { clearExecutingBash, getExecutingBash } from '../bash-effects'
import type { HistorySnapshot } from '../store-types'

const SID = 'sess-filelog-effect-passthrough'

function snapshotOf(overrides: Partial<HistorySnapshot> = {}): HistorySnapshot {
  return {
    messages: [],
    watermark: 10,
    pathVersion: { instance: 'effect', n: 1 },
    windowStartOrdinal: 0,
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    pending: [],
    notices: [],
    fileChanges: [],
    ...overrides,
  }
}

function record(
  store: ReturnType<typeof createChatStore>,
  type: ServerMessage['type'],
  payload: Record<string, unknown>,
): void {
  store.applyRecord(SID, { type, payload: { sessionId: SID, ...payload } } as unknown as ServerMessage)
}

function bashExecutionEntry(entryId: string, command: string) {
  return {
    type: 'message',
    id: entryId,
    parentId: null,
    timestamp: 't',
    message: {
      role: 'bashExecution',
      command,
      output: 'hi',
      exitCode: 0,
      cancelled: false,
      truncated: false,
      excludeFromContext: false,
      timestamp: 2,
    },
  }
}

describe('filelog 分区旁路帧处置（dmg-r1-1 / dmg-r1-3）', () => {
  let store: ReturnType<typeof createChatStore>

  beforeEach(() => {
    clearExecutingBash(SID)
    store = createChatStore()
    store.applySnapshot(SID, snapshotOf())
  })

  afterEach(() => {
    clearExecutingBash(SID)
  })

  it('message.error 放行 legacy effects：错误气泡出现在消息流（发送否决不再零可见反馈）', () => {
    record(store, 'message.error', { message: 'Message blocked by plugin hook' })
    const messages = store.getMessages(SID)
    expect(messages).toHaveLength(1)
    expect(messages[0]!.role).toBe('assistant')
    expect(messages[0]!.status).toBe('error')
    expect(messages[0]!.error).toBe('Message blocked by plugin hook')
  })

  it('bashStart 置执行态、bashExecution entry 确认清执行态；bashResult 帧不重复产出消息', () => {
    record(store, 'message.bashStart', { key: 'bash-live-1', command: 'echo hi', timestamp: 1 })
    expect(getExecutingBash(SID)).toMatchObject({ command: 'echo hi' })

    // 终态帧在本分区不派发 legacy effects（effect 会构造第二条 bashExecution entry）
    record(store, 'message.bashResult', { command: 'echo hi', output: 'hi', exitCode: 0, timestamp: 2 })
    expect(getExecutingBash(SID)).toBeDefined()
    expect(store.getMessages(SID)).toHaveLength(0)

    // 文件侧 bashExecution entry 确认 = 终态落地 → 清执行态（filelog 的清点）
    record(store, 'message.entry_appended', {
      ordinal: 11,
      entryId: 'bash-entry-1',
      key: 'bash-live-1',
      entry: bashExecutionEntry('bash-entry-1', 'echo hi'),
    })
    expect(getExecutingBash(SID)).toBeUndefined()
    const bashMessages = store.getMessages(SID).filter((message) => message.bashExecution !== undefined)
    expect(bashMessages).toHaveLength(1)
    expect(bashMessages[0]!.bashExecution?.command).toBe('echo hi')
  })

  it('回合中段 markSessionError 复位 turnInFlight（isGenerating 不再永久 true）', () => {
    record(store, 'message.message_start', { key: 'a-live' })
    expect(store.isGenerating(SID)).toBe(true)
    // assistant 已 message_end 落持久层：回合仍在途（工具执行 / 消息间隙）
    record(store, 'message.entry_appended', {
      ordinal: 11,
      entryId: 'e-1',
      key: 'a-live',
      type: 'message',
      entry: {
        type: 'message',
        id: 'e-1',
        parentId: null,
        timestamp: 't',
        message: { role: 'assistant', content: 'done', timestamp: 2 },
      },
    })
    expect(store.isGenerating(SID)).toBe(true)

    store.markSessionError(SID, 'Session process exited (code: 1)')
    expect(store.isGenerating(SID)).toBe(false)
    const messages = store.getMessages(SID)
    const last = messages[messages.length - 1]!
    expect(last.status).toBe('error')
    expect(last.error).toBe('Session process exited (code: 1)')
  })
})
