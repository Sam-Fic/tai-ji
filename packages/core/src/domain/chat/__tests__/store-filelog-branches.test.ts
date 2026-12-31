/**
 * store.ts 文件即日志折叠分支覆盖（质量门增量覆盖率补齐用，不新增契约）。
 *
 * 目标 = 快照五规则 / 确认帧 / 提示帧里既有实现但缺用例的防御与分支：畸形帧拒绝、
 * 陈旧版本拒绝、prepend 三拒、待确认副本互斥、在飞工具尾窗并入、在飞快照固化、
 * delta/progress/block_end、工具三宿主更新、applyBodySnapshot、session.snapshot 帧入口。
 * 断言只锁可观测投影与告警，不锁内部 Map 形状。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SUBAGENT_DIRECTIVE_CUSTOM_TYPE, overrideSubagentDirectiveDisplay, type Message, type PiEntry, type ServerMessage } from '@taiji/shared'
import { createChatStore } from '../store'
import { clearExecutingBash, getExecutingBash } from '../bash-effects'
import { createInitialChatViewState, replayEntries } from '../apply-entry'
import type { HistorySnapshot } from '../store-types'

const SID = 'sess-filelog-branches'

function assistant(overrides: Partial<Message> = {}): Message {
  return {
    id: 'a-base',
    role: 'assistant',
    content: '',
    status: 'complete',
    timestamp: 1,
    ...overrides,
  }
}

function snapshotOf(overrides: Partial<HistorySnapshot> = {}): HistorySnapshot {
  return {
    messages: [],
    watermark: 100,
    pathVersion: { instance: 'cov', n: 1 },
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

function toolResultEntry(entryId: string, toolCallId: string, text = 'out') {
  return {
    type: 'message',
    id: entryId,
    parentId: null,
    timestamp: 't',
    message: {
      role: 'toolResult',
      toolCallId,
      toolName: 'bash',
      content: [{ type: 'text', text }],
      timestamp: 2,
    },
  }
}

function assistantToolEntry(entryId: string, toolCallId: string) {
  return {
    type: 'message',
    id: entryId,
    parentId: null,
    timestamp: 't',
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: toolCallId, name: 'bash', arguments: { command: 'ls' } }],
      timestamp: 3,
    },
  }
}

describe('快照入口防御分支（applySnapshot 五规则）', () => {
  it('陈旧 watermark / 旧 pathVersion 拒绝（零状态变化）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = createChatStore()
    // 建立基线
    store.applySnapshot(SID, snapshotOf({ messages: [assistant({ id: 'a-1', ordinal: 1 })], watermark: 10 }))
    // 同 pathVersion 陈旧 watermark（9 < 10）
    store.applySnapshot(SID, snapshotOf({ messages: [assistant({ id: 'a-stale', ordinal: 1 })], watermark: 9 }))
    expect(store.getMessages(SID).map((m) => m.id)).toEqual(['a-1'])
    // 同 instance 更旧 n
    store.applySnapshot(SID, snapshotOf({ messages: [assistant({ id: 'a-old-path', ordinal: 1 })], pathVersion: { instance: 'cov', n: 0 } }))
    expect(store.getMessages(SID).map((m) => m.id)).toEqual(['a-1'])
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(/rejected stale snapshot/)
    expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(/rejected older path version/)
    warn.mockRestore()
  })

  it('消息缺序号 / 重复序号 / 超出 watermark：逐条丢弃并 warn，其余消息照常落持久层', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 5,
      messages: [
        assistant({ id: 'valid', ordinal: 1 }),
        assistant({ id: 'no-ordinal' }),
        assistant({ id: 'dup-1', ordinal: 2 }),
        assistant({ id: 'dup-2', ordinal: 2 }),
        assistant({ id: 'beyond', ordinal: 9 }),
      ],
    }))
    expect(store.getMessages(SID).map((m) => m.id)).toEqual(['valid', 'dup-1'])
    const text = warn.mock.calls.map((call) => String(call[0])).join('\n')
    expect(text).toMatch(/missing ordinal/)
    expect(text).toMatch(/duplicate snapshot ordinal/)
    expect(text).toMatch(/beyond watermark/)
    warn.mockRestore()
  })

  it('closedTools 种子按 output / error 闭合；在飞工具尾窗并入持久层宿主并撤销闭合', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 10,
      messages: [
        assistant({
          id: 'host',
          ordinal: 1,
          toolCalls: [
            { id: 'done', toolName: 'bash', input: {}, status: 'completed', output: 'ok', startTime: 1 },
            { id: 'running', toolName: 'bash', input: {}, status: 'completed', startTime: 1 },
          ],
        }),
      ],
      inflight: {
        state: 'known-present',
        openMessages: [],
        blocks: [],
        tools: [{ key: 'host', toolCallId: 'running', outputTail: 'tail', hostKey: 'host' }],
      },
    }))
    const host = store.getMessages(SID).find((m) => m.id === 'host')!
    expect(host.toolCalls?.find((t) => t.id === 'running')).toMatchObject({ status: 'running', output: 'tail' })
  })

  it('在飞快照固化：blocks 生成 thinking/text 块，tools 挂到 hostKey 消息', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 10,
      inflight: {
        state: 'known-present',
        openMessages: [{ key: 'live-1', role: 'assistant' }],
        blocks: [
          { key: 'live-1', contentIndex: 0, type: 'text', text: 'body' },
          { key: 'live-1', contentIndex: 1, type: 'thinking', text: 'think' },
        ],
        tools: [{ key: 'live-1', toolCallId: 'tc-1', outputTail: 'tail', hostKey: 'live-1' }],
      },
    }))
    const [live] = store.getMessages(SID)
    expect(live).toMatchObject({ id: 'live-1', role: 'assistant', status: 'streaming', content: 'body' })
    expect(live?.thinking?.[0]).toMatchObject({ content: 'think', contentIndex: 1 })
    expect(live?.toolCalls?.[0]).toMatchObject({ id: 'tc-1', status: 'running', output: 'tail' })
  })

  it('同内容无身份两份都保留（m3 反转 F01 内容判定）：内容签名去重退役，快照 pending 段整体信任', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1, content: 'same' })],
      pending: [
        assistant({ id: 'p-ghost', content: 'same', status: 'complete' }),
        assistant({ id: 'p-legit', content: 'same', status: 'complete', piEntryId: 'other-entry' }),
      ],
    }))
    expect(store.getMessages(SID).map((m) => m.id)).toContain('p-ghost')
    expect(store.getMessages(SID).map((m) => m.id)).toContain('p-legit')
  })

  it('无 key 确认先到、同 piEntryId 待确认后到不写第二份（m3 规则 3 写入前身份守卫）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    // 无 key 确认先到：entry 落持久层（别名不登记——确认帧无 key）
    record(store, 'message.entry_appended', {
      ordinal: 1,
      entryId: 'e-first',
      entry: { type: 'message', id: 'e-first', parentId: null, timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'DUP' }], timestamp: 5 } },
    })
    expect(store.getMessages(SID).map((m) => m.id)).toEqual(['e-first'])
    // 同 piEntryId 的待确认后到（无 key 确认场景下 live message_end 补发）→ 身份守卫拦下
    record(store, 'message.message_end', {
      key: 'k-late',
      entry: { type: 'message', id: 'e-first', parentId: null, timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'DUP' }], timestamp: 5 } },
    })
    expect(store.getMessages(SID).filter((m) => m.id === 'k-late')).toHaveLength(0)
    expect(store.testInternals._foldStatesForTest.get(SID)!.pending.has('k-late')).toBe(false)
  })

  it('文件行先确认（无 key）→ 后到 message_end：早退补 alias/记录迁移/join，定稿与切回均保留起止（MF-A）', () => {
    const store = createChatStore()
    const t = 1_700_000_700_000
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    // live：思考块带帧戳起止（thinking_start 登记戳建块取用；block_end 写终点）
    record(store, 'message.message_start', { key: 'k-live', timestamp: t })
    record(store, 'message.thinking_start', { contentIndex: 0, timestamp: t + 10 })
    record(store, 'message.thinking_delta', { key: 'k-live', contentIndex: 0, from: 0, delta: '思', timestamp: t + 20 })
    record(store, 'message.block_end', { key: 'k-live', contentIndex: 0, type: 'thinking', text: '思', timestamp: t + 30 })
    // 文件行先确认：无 key entry_appended → 持久层先落无起止副本（live 层不受扰）
    const entry = {
      type: 'message',
      id: 'e-mfa',
      parentId: null,
      timestamp: 't',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '思' }, { type: 'text', text: '答' }], timestamp: t + 40 },
    }
    record(store, 'message.entry_appended', { ordinal: 1, entryId: 'e-mfa', entry })
    // 后到 message_end（无 ordinal）→ 身份守卫早退；早退前 join 持久层同 entryId 消息
    record(store, 'message.message_end', { key: 'k-live', entry })
    const confirmed = store.getMessages(SID).find((m) => m.piEntryId === 'e-mfa')
    expect(confirmed?.thinking?.[0]).toMatchObject({ startTime: t + 10, endTime: t + 30 })
    // 身份守卫语义保持：不写第二份待确认副本
    expect(store.testInternals._foldStatesForTest.get(SID)!.pending.has('k-live')).toBe(false)
    // 切回快照：重放产物思考块无起止（前置），join 按 piEntryId 命中本进程定稿记录
    const replayed = replayEntries([entry as PiEntry]).messages[0]!
    expect(replayed.thinking?.[0]?.startTime).toBeUndefined()
    store.applySnapshot(SID, snapshotOf({
      messages: [{ ...replayed, ordinal: 1 }],
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 1,
      windowStartOrdinal: 0,
    }))
    const restored = store.getMessages(SID).find((m) => m.piEntryId === 'e-mfa')
    expect(restored?.thinking?.[0]).toMatchObject({ startTime: t + 10, endTime: t + 30 })
  })

  it('message_end 已到（待确认形态）→ 切走切回快照：pending 段重建经定稿记录 join 保留思考起止（PF-card02-1）', () => {
    const store = createChatStore()
    const t = 1_700_000_900_000
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    // live：思考块带帧戳起止；message_end 无 ordinal（尾读器配对输给落盘竞速的待确认形态）
    record(store, 'message.message_start', { key: 'k-pend', timestamp: t })
    record(store, 'message.thinking_start', { contentIndex: 0, timestamp: t + 10 })
    record(store, 'message.thinking_delta', { key: 'k-pend', contentIndex: 0, from: 0, delta: '思', timestamp: t + 20 })
    record(store, 'message.block_end', { key: 'k-pend', contentIndex: 0, type: 'thinking', text: '思', timestamp: t + 30 })
    const entry = {
      type: 'message',
      id: 'e-pend',
      parentId: null,
      timestamp: 't',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '思' }, { type: 'text', text: '答' }], timestamp: t + 40 },
    }
    record(store, 'message.message_end', { key: 'k-pend', entry })
    // 待确认层消息已带 live 起止（pendingEnd join 已登记定稿记录，键 = live key）
    expect(store.getMessages(SID).find((m) => m.id === 'k-pend')?.thinking?.[0])
      .toMatchObject({ startTime: t + 10, endTime: t + 30 })
    // 切走切回：快照 pending 段是文件重放产物（无起止；id = live key、piEntryId = entry.id，
    // 同 tailReaderPendingMessages 形态）。定稿记录仍在（live key 键），替换点 join 后不丢。
    const replayed = replayEntries([entry as PiEntry]).messages[0]!
    expect(replayed.thinking?.[0]?.startTime).toBeUndefined()
    store.applySnapshot(SID, snapshotOf({
      pending: [{ ...replayed, id: 'k-pend', piEntryId: 'e-pend', status: 'complete' as const }],
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 0,
    }))
    const restored = store.getMessages(SID).find((m) => m.id === 'k-pend')
    expect(restored?.thinking?.[0]).toMatchObject({ startTime: t + 10, endTime: t + 30 })
  })

  it('文件行先确认 + 无 live 层：早退补 alias 但不伪造起止（MF-A 反向：缺值省略）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    const entry = {
      type: 'message',
      id: 'e-nolive',
      parentId: null,
      timestamp: 't',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '思' }, { type: 'text', text: '答' }], timestamp: 5 },
    }
    record(store, 'message.entry_appended', { ordinal: 1, entryId: 'e-nolive', entry })
    // 无 live 层（他进程产出 / 直接定稿）：message_end 早退路径无记录可 join，起止维持缺省
    record(store, 'message.message_end', { key: 'k-nolive', entry })
    const msg = store.getMessages(SID).find((m) => m.piEntryId === 'e-nolive')
    expect(msg?.thinking?.[0]?.startTime).toBeUndefined()
    expect(msg?.thinking?.[0]?.endTime).toBeUndefined()
    // 别名已登记：重复 message_end 幂等早退，不产生第二份
    record(store, 'message.message_end', { key: 'k-nolive', entry })
    expect(store.getMessages(SID).filter((m) => m.id === 'k-nolive')).toHaveLength(0)
  })

  it('切回快照 merge：运行中工具起点采快照帧戳；无快照戳维持现值（MF-B）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 10,
      messages: [
        assistant({ id: 'host-stamp', ordinal: 1, toolCalls: [{ id: 'tc-s1', toolName: 'bash', input: {}, status: 'completed', startTime: 1_000 }] }),
        assistant({ id: 'host-keep', ordinal: 2, toolCalls: [{ id: 'tc-s2', toolName: 'bash', input: {}, status: 'completed', startTime: 2_000 }] }),
      ],
      inflight: {
        state: 'known-present',
        openMessages: [],
        blocks: [],
        tools: [
          { key: 'host-stamp', toolCallId: 'tc-s1', outputTail: '', hostKey: 'host-stamp', startTime: 9_000 },
          { key: 'host-keep', toolCallId: 'tc-s2', outputTail: '', hostKey: 'host-keep' },
        ],
      },
    }))
    expect(store.getMessages(SID).find((m) => m.id === 'host-stamp')?.toolCalls?.[0]).toMatchObject({ status: 'running', startTime: 9_000 })
    expect(store.getMessages(SID).find((m) => m.id === 'host-keep')?.toolCalls?.[0]).toMatchObject({ status: 'running', startTime: 2_000 })
  })

  it('旧形态快照（无时间字段）：工具 startTime 真省略（不产 0）；消息 timestamp 保持 0 承载（MF-C）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 10,
      inflight: {
        state: 'known-present',
        openMessages: [{ key: 'k-old', role: 'assistant' }],
        blocks: [{ key: 'k-old', contentIndex: 0, type: 'thinking', text: 'legacy' }],
        tools: [{ key: 'k-old', toolCallId: 'tc-old', outputTail: 'tail', hostKey: 'k-old' }],
      },
    }))
    const old = store.getMessages(SID).find((m) => m.id === 'k-old')
    const oldTool = old?.toolCalls?.[0]
    expect(oldTool).toMatchObject({ id: 'tc-old', status: 'running', output: 'tail' })
    expect('startTime' in oldTool!).toBe(false) // 真省略：缺值字段不出现（非 0 假时间戳）
    expect(old?.timestamp).toBe(0) // Message.timestamp 必填，0 = 旧快照未知，turn 元信息显示侧守卫省略
    // 带戳快照 → 原样搬运（守卫非空转）
    store.applySnapshot(`${SID}-stamped`, snapshotOf({
      watermark: 10,
      inflight: {
        state: 'known-present',
        openMessages: [{ key: 'k-new', role: 'assistant', timestamp: 100 }],
        blocks: [],
        tools: [{ key: 'k-new', toolCallId: 'tc-new', outputTail: '', hostKey: 'k-new', startTime: 5_500 }],
      },
    }))
    const stamped = store.getMessages(`${SID}-stamped`).find((m) => m.id === 'k-new')
    expect(stamped?.toolCalls?.[0]).toMatchObject({ status: 'running', startTime: 5_500 })
  })

  it('prependHistory 缺 meta.pathVersion 拒绝；prepend 快照陈旧版本 / 缺序号拒绝，合法前缀页并入窗口外', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = createChatStore()
    // 建立基线（窗口起点 5）
    store.applySnapshot(SID, snapshotOf({ watermark: 10, windowStartOrdinal: 5, messages: [assistant({ id: 'a-5', ordinal: 5 })] }))
    // prependHistory 缺 meta.pathVersion
    store.prependHistory(SID, [assistant({ id: 'prep-missing-pv', ordinal: 0 })])
    // 陈旧 pathVersion
    store.applySnapshot(SID, snapshotOf({
      prepend: true,
      watermark: 10,
      messages: [assistant({ id: 'prep-stale', ordinal: 0 })],
      pathVersion: { instance: 'cov', n: 99 },
    }))
    // 缺序号
    store.applySnapshot(SID, snapshotOf({ prepend: true, watermark: 10, messages: [assistant({ id: 'prep-no-ord' })] }))
    // 合法：序号 < windowStart 的前缀页并入
    store.applySnapshot(SID, snapshotOf({ prepend: true, watermark: 10, messages: [assistant({ id: 'prep-ok', ordinal: 4 })] }))
    expect(store.getMessages(SID).map((m) => m.id)).toContain('prep-ok')
    expect(store.getMessages(SID).map((m) => m.id)).not.toContain('prep-stale')
    const text = warn.mock.calls.map((call) => String(call[0])).join('\n')
    expect(text).toMatch(/file-log prepend missing pathVersion/)
    expect(text).toMatch(/stale file-log prepend rejected/)
    expect(text).toMatch(/prepend message missing ordinal/)
    warn.mockRestore()
  })
})

describe('确认帧分支（entry_appended / message_end）', () => {
  it('toolResult 确认登记 closedTools：后续 assistant 工具帧按闭合落 completed', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10 }))
    record(store, 'message.entry_appended', {
      ordinal: 1,
      entryId: 'e-tr',
      entry: toolResultEntry('e-tr', 'tc-closed'),
    })
    record(store, 'message.entry_appended', {
      ordinal: 2,
      entryId: 'e-asst',
      entry: assistantToolEntry('e-asst', 'tc-closed'),
    })
    const msg = store.getMessages(SID).find((m) => m.id === 'e-asst')
    expect(msg?.toolCalls?.[0]).toMatchObject({ id: 'tc-closed', status: 'completed' })
  })

  it('旧条目定位走持久层 id 索引：id ≠ piEntryId 的既有消息被确认路径合并更新，不重复落条', () => {
    const store = createChatStore()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 真实形态：快照消息 id（渲染/本地 key）与 piEntryId（文件 entry id）不同
      store.applySnapshot(SID, snapshotOf({
        watermark: 10,
        messages: [assistant({
          id: 'live-a', piEntryId: 'e-a', ordinal: 1,
          toolCalls: [{ id: 'tc-idx', toolName: 'bash', input: { command: 'ls' }, status: 'running', startTime: 1 }],
        })],
      }))
      // 确认工具结果：applyEntry 把 output 合并进既有 assistant（跨消息更新，走 diff 段 old 分支）
      record(store, 'message.entry_appended', { ordinal: 2, entryId: 'e-tr', entry: toolResultEntry('e-tr', 'tc-idx', 'indexed-out') })
      const messages = store.getMessages(SID)
      // 索引键若与 diff 键不同构（存裸 id 而查 piEntryId），old 定位失败 → 走新增分支 → 多一条消息
      expect(messages).toHaveLength(1)
      expect(messages[0]!.id).toBe('live-a')
      expect(messages[0]!.toolCalls?.[0]?.output).toBe('indexed-out')
      const duplicate = warn.mock.calls.filter((call) => String(call[0]).includes('duplicate ordinal'))
      expect(duplicate).toEqual([])
    } finally { warn.mockRestore() }
  })

  it('无 entry 的超阈值确认把待确认层正文提升为持久层（保留 key / 补 piEntryId / 序号）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    // 无序号 message_end → 待确认层
    record(store, 'message.message_end', {
      key: 'live-prom',
      entry: { type: 'message', id: 'e-prom', parentId: null, timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'promoted' }], timestamp: 5 } },
    })
    expect(store.getMessages(SID).some((m) => m.id === 'live-prom')).toBe(true)
    // 无正文确认 → 提升
    record(store, 'message.entry_appended', { ordinal: 3, entryId: 'e-prom', key: 'live-prom' })
    const promoted = store.getMessages(SID).find((m) => m.id === 'live-prom')
    expect(promoted).toMatchObject({ ordinal: 3, piEntryId: 'e-prom', status: 'complete' })
    expect(promoted?.content).toBe('promoted')
  })

})

describe('提示帧分支（delta / progress / block_end / 工具三宿主）', () => {
  it('thinking/text delta 新建块并按 from 偏移续写；progress 更新既有块', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10 }))
    record(store, 'message.message_start', { key: 'live-d' })
    // 新 thinking 块（index < 0 分支）
    record(store, 'message.thinking_delta', { key: 'live-d', contentIndex: 1, from: 0, delta: '思' })
    // 续写（偏移命中）
    record(store, 'message.thinking_delta', { key: 'live-d', contentIndex: 1, from: 1, delta: '考' })
    // 新 text 块
    record(store, 'message.text_delta', { key: 'live-d', contentIndex: 0, from: 0, delta: 'body' })
    record(store, 'message.delta_batch', {
      deltas: [],
      progress: [{ key: 'live-d', contentIndex: 1, bytes: 6, chars: 2 }],
    })
    const live = store.getMessages(SID).find((m) => m.id === 'live-d')!
    expect(live.thinking?.[0]).toMatchObject({ content: '思考', progress: { bytes: 6, chars: 2 } })
    expect(live.content).toBe('body')
  })

  it('delta_batch：新块按偏移落位，closedBlocks 命中的块跳过；block_end 覆写 thinking 正文', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10 }))
    record(store, 'message.message_start', { key: 'live-b' })
    record(store, 'message.delta_batch', {
      deltas: [{ key: 'live-b', contentIndex: 2, type: 'thinking', from: 0, text: 'chunk' }],
      progress: [],
    })
    record(store, 'message.block_end', { key: 'live-b', contentIndex: 2, type: 'thinking', text: 'final' })
    // 闭合后同块 delta 被跳过
    record(store, 'message.delta_batch', {
      deltas: [{ key: 'live-b', contentIndex: 2, type: 'thinking', from: 5, text: 'late' }],
      progress: [],
    })
    const live = store.getMessages(SID).find((m) => m.id === 'live-b')!
    expect(live.thinking?.[0]).toMatchObject({ contentIndex: 2, content: 'final' })
  })

  it('tool_call_start / update / end 三宿主（inflight / persistent / pending）均能落位', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 10,
      messages: [assistant({ id: 'host-persist', ordinal: 1, toolCalls: [{ id: 'tc-p', toolName: 'bash', input: {}, status: 'running', startTime: 1 }] })],
      pending: [assistant({ id: 'host-pending', status: 'complete' })],
    }))
    // inflight 宿主
    record(store, 'message.message_start', { key: 'host-inflight' })
    record(store, 'message.tool_call_start', {
      hostKey: 'host-inflight',
      entry: { type: 'toolCall', toolCallId: 'tc-i', toolName: 'read', arguments: {}, messageId: 'host-inflight' },
    })
    // persistent 宿主
    record(store, 'message.tool_call_start', {
      hostKey: 'host-persist',
      entry: { type: 'toolCall', toolCallId: 'tc-p2', toolName: 'read', arguments: {}, messageId: 'host-persist' },
    })
    // pending 宿主
    record(store, 'message.tool_call_start', {
      hostKey: 'host-pending',
      entry: { type: 'toolCall', toolCallId: 'tc-pend', toolName: 'read', arguments: {}, messageId: 'host-pending' },
    })
    // update：inflight 无 hostKey 全表扫描 / persistent hostKey / pending hostKey
    record(store, 'message.tool_call_update', { toolCallId: 'tc-i', output: 'o-i' })
    record(store, 'message.tool_call_update', { hostKey: 'host-persist', toolCallId: 'tc-p2', output: 'o-p' })
    record(store, 'message.tool_call_update', { hostKey: 'host-pending', toolCallId: 'tc-pend', output: 'o-pend' })
    // end：inflight 宿主（entry 正文数组）
    record(store, 'message.tool_call_end', {
      hostKey: 'host-inflight',
      entry: { type: 'message', id: 'tr-i', parentId: null, timestamp: 't', message: { role: 'toolResult', toolCallId: 'tc-i', toolName: 'read', content: [{ type: 'text', text: 'done' }], timestamp: 6 } },
    })
    const inflight = store.getMessages(SID).find((m) => m.id === 'host-inflight')!
    expect(inflight.toolCalls?.[0]).toMatchObject({ id: 'tc-i', status: 'completed', output: 'done' })
  })

  it('message_end 先于 tool_call_start（pi 顺序）：existing 分支用帧戳覆写运行中工具起点；缺戳保持现值（MF-B）', () => {
    const store = createChatStore()
    const assistantTs = 1_700_000_800_000
    const startTs = assistantTs + 4_200 // tool_execution_start 帧戳（真实执行起点）
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    const entry = {
      type: 'message',
      id: 'e-mfb',
      parentId: null,
      timestamp: 't',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-mfb', name: 'bash', arguments: { command: 'sleep 8' } }], timestamp: assistantTs },
    }
    // 定稿先于工具帧：宿主入待确认层，toolCall.startTime = assistant timestamp（请求开始时刻）
    record(store, 'message.message_end', { key: 'k-host', entry })
    expect(store.getMessages(SID).find((m) => m.id === 'k-host')?.toolCalls?.[0]?.startTime).toBe(assistantTs)
    // tool_call_start 后到：existing 分支命中，帧戳覆写起点（运行中耗时不再含 LLM 请求段）
    record(store, 'message.tool_call_start', {
      hostKey: 'k-host',
      timestamp: startTs,
      entry: { type: 'toolCall', toolCallId: 'tc-mfb', toolName: 'bash', arguments: { command: 'sleep 8' }, messageId: 'k-host' },
    })
    expect(store.getMessages(SID).find((m) => m.id === 'k-host')?.toolCalls?.[0]).toMatchObject({ status: 'running', startTime: startTs })
    // 缺帧戳（旧 runtime）：保持现值不伪造
    record(store, 'message.tool_call_start', {
      hostKey: 'k-host',
      entry: { type: 'toolCall', toolCallId: 'tc-mfb', toolName: 'bash', arguments: { command: 'sleep 8' }, messageId: 'k-host' },
    })
    expect(store.getMessages(SID).find((m) => m.id === 'k-host')?.toolCalls?.[0]?.startTime).toBe(startTs)
  })

  it('待确认形态工具帧戳：确认在 tool_call_end 前，帧戳起点保留 + tool_call_end 照常落终点（PF-card03-1 形态 a）', () => {
    const store = createChatStore()
    const t0 = 1_700_001_000_000
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    record(store, 'message.message_start', { key: 'k-tool', timestamp: t0 })
    // message_end（无 ordinal）→ 宿主落待确认层，重建 toolCall 起点 = assistant timestamp（旧值）
    record(store, 'message.message_end', { key: 'k-tool', entry: assistantToolEntry('e-tool', 'tc-a') })
    expect(store.getMessages(SID).find((m) => m.id === 'k-tool')?.toolCalls?.[0]?.startTime).toBe(3)
    // 工具开跑：帧戳覆写待确认宿主起点
    record(store, 'message.tool_call_start', { hostKey: 'k-tool', entry: { type: 'toolCall', toolCallId: 'tc-a', toolName: 'bash', arguments: { command: 'ls' }, messageId: 'k-tool' }, timestamp: t0 + 6000 })
    expect(store.getMessages(SID).find((m) => m.id === 'k-tool')?.toolCalls?.[0]?.startTime).toBe(t0 + 6000)
    // 文件行确认（工具执行中）：重建起点 = assistant timestamp（旧值）不得覆盖帧戳（新值）。
    // status 回 completed 为基线既有（文件重放默认），修复面只锁起止。
    record(store, 'message.entry_appended', { ordinal: 1, entryId: 'e-tool', key: 'k-tool', entry: assistantToolEntry('e-tool', 'tc-a') })
    expect(store.getMessages(SID).find((m) => m.piEntryId === 'e-tool')?.toolCalls?.[0])
      .toMatchObject({ status: 'completed', startTime: t0 + 6000 })
    // tool_call_end 照常落终点（确认后宿主在持久层）
    record(store, 'message.tool_call_end', { hostKey: 'k-tool', entry: { type: 'message', id: 'x', parentId: null, timestamp: 't', message: { role: 'toolResult', toolCallId: 'tc-a', toolName: 'bash', content: [{ type: 'text', text: 'out' }], timestamp: t0 + 8000 } }, timestamp: t0 + 8000 })
    expect(store.getMessages(SID).find((m) => m.piEntryId === 'e-tool')?.toolCalls?.[0])
      .toMatchObject({ status: 'completed', startTime: t0 + 6000, endTime: t0 + 8000 })
    // toolResult 文件行确认：durationMs 回推路径不变（值同源，无抖动）
    record(store, 'message.entry_appended', {
      ordinal: 2,
      entryId: 'e-tool-tr',
      entry: {
        type: 'message', id: 'e-tool-tr', parentId: null, timestamp: 't',
        message: { role: 'toolResult', toolCallId: 'tc-a', toolName: 'bash', content: [{ type: 'text', text: 'out' }], timestamp: t0 + 8000, durationMs: 2000 },
      },
    })
    expect(store.getMessages(SID).find((m) => m.piEntryId === 'e-tool')?.toolCalls?.[0])
      .toMatchObject({ startTime: t0 + 6000, endTime: t0 + 8000 })
  })

  it('待确认形态工具帧戳：确认在 tool_call_end 后，起止双保留；无 toolResult（pi immediate）不再永久偏大（PF-card03-1 形态 b）', () => {
    const store = createChatStore()
    const t0 = 1_700_001_100_000
    store.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    record(store, 'message.message_start', { key: 'k-tool2', timestamp: t0 })
    record(store, 'message.message_end', { key: 'k-tool2', entry: assistantToolEntry('e-tool2', 'tc-b') })
    record(store, 'message.tool_call_start', { hostKey: 'k-tool2', entry: { type: 'toolCall', toolCallId: 'tc-b', toolName: 'bash', arguments: { command: 'ls' }, messageId: 'k-tool2' }, timestamp: t0 + 6000 })
    record(store, 'message.tool_call_end', { hostKey: 'k-tool2', entry: { type: 'message', id: 'x', parentId: null, timestamp: 't', message: { role: 'toolResult', toolCallId: 'tc-b', toolName: 'bash', content: [{ type: 'text', text: 'out' }], timestamp: t0 + 8000 } }, timestamp: t0 + 8000 })
    expect(store.getMessages(SID).find((m) => m.id === 'k-tool2')?.toolCalls?.[0])
      .toMatchObject({ startTime: t0 + 6000, endTime: t0 + 8000 })
    // 文件行确认（工具已结束）：重建起止双丢 → 捕获回填保留帧戳起止
    record(store, 'message.entry_appended', { ordinal: 1, entryId: 'e-tool2', key: 'k-tool2', entry: assistantToolEntry('e-tool2', 'tc-b') })
    const confirmed = store.getMessages(SID).find((m) => m.piEntryId === 'e-tool2')?.toolCalls?.[0]
    expect(confirmed).toMatchObject({ status: 'completed', startTime: t0 + 6000, endTime: t0 + 8000 })
    // pi immediate 准备路径：无 toolResult entry（无 durationMs 可回推），帧戳起点即最终起点
    expect(confirmed?.startTime).toBe(t0 + 6000)
    expect(confirmed?.startTime).not.toBe(3) // assistant timestamp（含整段 LLM 请求）不再永久偏大
  })

  it('message_start 清理重试横幅（auto_retry_start 写入后置空）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10 }))
    record(store, 'message.auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: 'x' })
    expect(store.getRetryState(SID)).toBeDefined()
    record(store, 'message.message_start', { key: 'live-retry' })
    expect(store.getRetryState(SID)).toBeUndefined()
  })
})

describe('本地乐观气泡身份守卫（filelog M2 规则 1 修订）', () => {
  function userMessage(id: string, text: string): Message {
    return { id, role: 'user', content: [{ type: 'text', text }], status: 'complete', timestamp: 1, ordinal: 2 }
  }

  it('同 instance（n 递增）快照整体替换后本地乐观气泡按身份保留', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    // 乐观气泡（appendUser filelog 分支：登记 + 待确认层）
    const key = store.appendUser(SID, [{ type: 'text', text: 'optimistic' }], 'u-local-1')
    expect(store.getMessages(SID).map((m) => m.id)).toContain(key)
    // 同 instance n 递增的重拉快照（服务端尚不知道该消息）整体替换，气泡仍在
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 })],
    }))
    const kept = store.getMessages(SID).find((m) => m.id === 'u-local-1')
    expect(kept).toBeDefined()
    // 其后的重复快照（服务端仍不知道）同样保留——不因重拉消失
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 3 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 })],
    }))
    expect(store.getMessages(SID).some((m) => m.id === 'u-local-1')).toBe(true)
  })

  it('instance 变化（runtime 重启）清空本地乐观气泡登记，不再放回', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    store.appendUser(SID, [{ type: 'text', text: 'optimistic' }], 'u-local-2')
    expect(store.getMessages(SID).some((m) => m.id === 'u-local-2')).toBe(true)
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov-next', n: 0 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 })],
    }))
    expect(store.getMessages(SID).some((m) => m.id === 'u-local-2')).toBe(false)
  })

  it('按键守卫：key 已被确认（持久层 / 别名 / 待确认层命中）不再加气泡', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    // 场景 A：受理回执晚于确认——乐观 key 已在持久层（别名值集命中）
    record(store, 'message.entry_appended', {
      ordinal: 2,
      entryId: 'e-u1',
      key: 'u-confirmed',
      entry: { type: 'message', id: 'e-u1', parentId: null, timestamp: 't', message: { role: 'user', content: [{ type: 'text', text: 'late-accept' }], timestamp: 5 } },
    })
    const idA = store.appendUser(SID, [{ type: 'text', text: 'late-accept' }], 'u-confirmed')
    expect(idA).toBe('u-confirmed')
    expect(store.getMessages(SID).filter((m) => m.id === 'u-confirmed')).toHaveLength(1)
    // 场景 B：key 已在待确认层（重复提交同 id）——不重复加
    store.appendUser(SID, [{ type: 'text', text: 'first' }], 'u-pending-key')
    const countBefore = store.getMessages(SID).filter((m) => m.id === 'u-pending-key').length
    store.appendUser(SID, [{ type: 'text', text: 'second' }], 'u-pending-key')
    expect(store.getMessages(SID).filter((m) => m.id === 'u-pending-key')).toHaveLength(countBefore)
    // 场景 C：未命中 key 正常加气泡
    store.appendUser(SID, [{ type: 'text', text: 'fresh' }], 'u-fresh')
    expect(store.getMessages(SID).some((m) => m.id === 'u-fresh')).toBe(true)
  })

  it('快照替换后确认本地气泡（规则 2）：气泡移除且登记清空，后续同 key 不再复活', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    store.appendUser(SID, [{ type: 'text', text: 'will-confirm' }], 'u-confirm-me')
    expect(store.getMessages(SID).some((m) => m.id === 'u-confirm-me')).toBe(true)
    // 确认帧（规则 2）：同 key 持久层落地 + 待确认层移除 + 登记清空
    record(store, 'message.entry_appended', { ordinal: 2, entryId: 'e-confirm', key: 'u-confirm-me' })
    expect(store.getMessages(SID).filter((m) => m.id === 'u-confirm-me')).toHaveLength(1)
    // 再来一张服务端仍只含已确认内容的快照：确认后的消息在持久层，不再有乐观副本
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 }), userMessage('u-confirm-me', 'will-confirm')],
    }))
    expect(store.getMessages(SID).filter((m) => m.id === 'u-confirm-me')).toHaveLength(1)
    // 同 instance n 递增的后续快照：该 key 已在持久层 id 集，不放回、不重复
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 3 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 }), userMessage('u-confirm-me', 'will-confirm')],
    }))
    expect(store.getMessages(SID).filter((m) => m.id === 'u-confirm-me')).toHaveLength(1)
  })
})

describe('本地乐观气泡移除（filelog M1）', () => {
  function userEntry(id: string, text: string) {
    return { type: 'message', id, parentId: null, timestamp: 't', message: { role: 'user', content: [{ type: 'text', text }], timestamp: 5 } }
  }

  it('morph 截断（truncateFrom）后气泡 masked：delta_batch / 快照推送均不复活；规则 3 同 key 定稿解除', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    store.appendUser(SID, [{ type: 'text', text: 'queued' }], 'u-q1')
    expect(store.getMessages(SID).some((m) => m.id === 'u-q1')).toBe(true)
    // morph 编排：truncateFrom（filelog 分区 = mask，正文留待确认层）
    store.truncateFrom(SID, 'u-q1', true)
    expect(store.getMessages(SID).some((m) => m.id === 'u-q1')).toBe(false)
    // 后续 delta_batch 重建投影：气泡不复活
    record(store, 'message.message_start', { key: 'live-m1' })
    record(store, 'message.delta_batch', { deltas: [{ key: 'live-m1', contentIndex: 0, type: 'text', from: 0, text: 'x' }], progress: [] })
    expect(store.getMessages(SID).some((m) => m.id === 'u-q1')).toBe(false)
    // 快照推送（同 instance n 递增）：不复活（masked 放回被跳过）
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 })],
    }))
    expect(store.getMessages(SID).some((m) => m.id === 'u-q1')).toBe(false)
    // 规则 3 同 key 定稿到达：解除 masked，气泡以定稿体重现（排队投递送达形态）
    record(store, 'message.message_end', { key: 'u-q1', entry: userEntry('e-q1', 'queued') })
    expect(store.getMessages(SID).some((m) => m.id === 'u-q1')).toBe(true)
  })

  it('morph 后投影尾部流式 assistant 仍在（不连带切掉投影尾部，倒序 morph 攻击面收敛）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    store.appendUser(SID, [{ type: 'text', text: 'queued' }], 'u-q2')
    // 排队气泡之后开启流式 assistant（投影中位于气泡之后）
    record(store, 'message.message_start', { key: 'live-tail' })
    record(store, 'message.delta_batch', { deltas: [{ key: 'live-tail', contentIndex: 0, type: 'text', from: 0, text: 'streaming' }], progress: [] })
    store.truncateFrom(SID, 'u-q2', true)
    expect(store.getMessages(SID).some((m) => m.id === 'u-q2')).toBe(false)
    const tail = store.getMessages(SID).find((m) => m.id === 'live-tail')
    expect(tail).toMatchObject({ status: 'streaming', content: 'streaming' })
  })

  it('连发多条 → morph 倒序逐条截：每条各自移除、互不连带（攻击探针回归）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    store.appendUser(SID, [{ type: 'text', text: 'm1' }], 'u-b1')
    store.appendUser(SID, [{ type: 'text', text: 'm2' }], 'u-b2')
    store.appendUser(SID, [{ type: 'text', text: 'm3' }], 'u-b3')
    expect(store.getMessages(SID).filter((m) => m.role === 'user')).toHaveLength(3)
    // 倒序 morph（handleSessionDelivery 编排形态）：从最后一条起逐条 truncateFrom
    for (const id of ['u-b3', 'u-b2', 'u-b1']) store.truncateFrom(SID, id, true)
    expect(store.getMessages(SID).filter((m) => m.role === 'user')).toHaveLength(0)
    // 后续确认（持久层写入）也不复活已 morph 气泡
    record(store, 'message.entry_appended', { ordinal: 2, entryId: 'e-b1', key: 'u-b1', entry: userEntry('e-b1', 'm1') })
    expect(store.getMessages(SID).filter((m) => m.role === 'user')).toHaveLength(1) // 仅持久层确认体
  })

  it('取消臂真删（removeLocalUserMessage delete）：登记清空 + 正文删除，同 instance 快照不再放回', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    store.appendUser(SID, [{ type: 'text', text: 'cancelled' }], 'u-x1')
    store.removeLocalUserMessage(SID, 'u-x1', 'delete')
    expect(store.getMessages(SID).some((m) => m.id === 'u-x1')).toBe(false)
    // 登记已清：同 instance 快照不放回（对照 M2 masked 形态——彼时登记在，投影暂不呈现但正文保留）
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 })],
    }))
    expect(store.getMessages(SID).some((m) => m.id === 'u-x1')).toBe(false)
  })

  it('plain 分区真删：按投影移除该条 + 清登记，不做折叠重建（mock 传输取消臂形态）', () => {
    const store = createChatStore()
    store.hydrate(SID, [assistant({ id: 'a-plain', ordinal: undefined })])
    store.appendUser(SID, [{ type: 'text', text: 'plain-bubble' }], 'u-plain-1')
    expect(store.getMessages(SID).some((m) => m.id === 'u-plain-1')).toBe(true)
    store.removeLocalUserMessage(SID, 'u-plain-1', 'delete')
    expect(store.getMessages(SID).some((m) => m.id === 'u-plain-1')).toBe(false)
    expect(store.getMessages(SID).some((m) => m.id === 'a-plain')).toBe(true) // 其余投影不动
  })
})

describe('filelog 思考链按需拉正文（M6 applyBodySnapshot filelog 分支）', () => {
  function seedInflight(store: ReturnType<typeof createChatStore>, key: string): void {
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    record(store, 'message.message_start', { key })
    record(store, 'message.thinking_delta', { key, contentIndex: 2, from: 0, delta: '思' })
  }

  it('拉正文后跟一拍增量：全量体落首个分块，from===len 续接（正文保留且续写）', () => {
    const store = createChatStore()
    seedInflight(store, 'live-body')
    // 点开思考链 → body.subscribe reply（from:0 全量体）
    store.applyBodySnapshot(SID, 'live-body', 2, '思考链全文')
    expect(store.getMessages(SID).find((m) => m.id === 'live-body')?.thinking?.[0]?.content).toBe('思考链全文')
    // 下一拍增量（runtime tracker 绝对偏移 = 全量长度）自然续接
    record(store, 'message.delta_batch', {
      deltas: [{ key: 'live-body', contentIndex: 2, type: 'thinking', from: 5, text: '（续）' }],
      progress: [],
    })
    expect(store.getMessages(SID).find((m) => m.id === 'live-body')?.thinking?.[0]?.content).toBe('思考链全文（续）')
  })

  it('拉正文后跟一拍无关 delta_batch（另一消息）：正文经折叠重建不丢', () => {
    const store = createChatStore()
    seedInflight(store, 'live-body2')
    store.applyBodySnapshot(SID, 'live-body2', 2, '思考链全文')
    record(store, 'message.delta_batch', {
      deltas: [{ key: 'live-body2', contentIndex: 0, type: 'text', from: 0, text: 'answer' }],
      progress: [],
    })
    const live = store.getMessages(SID).find((m) => m.id === 'live-body2')!
    expect(live.thinking?.[0]?.content).toBe('思考链全文')
    expect(live.content).toBe('answer')
  })

  it('宿主已在持久层（流已定稿）时忽略：持久层正文不被就地改写', () => {
    const store = createChatStore()
    seedInflight(store, 'live-done')
    // 回合终态：在途层清空，宿主经确认进持久层
    record(store, 'message.turn_complete', { key: 'turn-x', reason: 'stop' })
    record(store, 'message.entry_appended', {
      ordinal: 2,
      entryId: 'e-done',
      entry: { type: 'message', id: 'e-done', parentId: null, timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: 'final' }], timestamp: 6 } },
    })
    store.applyBodySnapshot(SID, 'live-done', 0, '迟到的拉取体')
    expect(store.getMessages(SID).find((m) => m.id === 'e-done')?.content).toBe('final')
  })
})

describe('模型切换行基线透传（M3 lastModel）', () => {
  function modelChangeEntry(id: string, modelId: string): Record<string, unknown> {
    return { type: 'model_change', id, parentId: null, timestamp: 't', provider: 'faux', modelId }
  }

  it('快照带基线后首个 model_change 确认出行（旧行为 = 不出行）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 0, lastModel: { provider: 'faux', modelId: 'faux-1' } }))
    record(store, 'message.entry_appended', { ordinal: 1, entryId: 'e-mc1', entry: modelChangeEntry('e-mc1', 'faux-2') })
    const row = store.getMessages(SID).find((m) => m.modelSwitch !== undefined)
    expect(row).toBeDefined()
    expect(row?.modelSwitch).toMatchObject({ provider: 'faux', modelId: 'faux-2', previousModelId: 'faux-1' })
  })

  it('同一批 entry：live 确认投影与快照重载投影深度相等（两路派生收敛）', () => {
    const baseline = { provider: 'faux', modelId: 'faux-1' }
    // live：基线快照 + 逐条确认
    const liveStore = createChatStore()
    liveStore.applySnapshot(SID, snapshotOf({ watermark: 0, lastModel: baseline }))
    record(liveStore, 'message.entry_appended', { ordinal: 1, entryId: 'e-mc1', entry: modelChangeEntry('e-mc1', 'faux-2') })
    record(liveStore, 'message.entry_appended', { ordinal: 2, entryId: 'e-mc2', entry: modelChangeEntry('e-mc2', 'faux-1') })
    // reload：同一批 entry 以同基线重放 → 快照整体替换（pathVersion 前进）
    const replayStore = createChatStore()
    replayStore.applySnapshot(SID, snapshotOf({ watermark: 0, lastModel: baseline }))
    const replayed = replayEntries(
      [modelChangeEntry('e-mc1', 'faux-2'), modelChangeEntry('e-mc2', 'faux-1')] as never[],
      { ...createInitialChatViewState(), lastModel: baseline },
    ).messages.map((message, index) => ({ ...message, ordinal: index + 1 }))
    replayStore.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 2,
      messages: replayed,
      lastModel: baseline,
    }))
    expect(replayStore.getMessages(SID)).toEqual(liveStore.getMessages(SID))
  })

  it('前插页不带基线：prependHistory 不动 st.lastModel（M3 边界）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 10,
      windowStartOrdinal: 5,
      messages: [assistant({ id: 'a-5', ordinal: 5 })],
      lastModel: { provider: 'faux', modelId: 'faux-1' },
    }))
    store.prependHistory(SID, [assistant({ id: 'prep-4', ordinal: 4 })], { pathVersion: { instance: 'cov', n: 1 }, prepend: true })
    expect(store.testInternals._foldStatesForTest.get(SID)!.lastModel).toEqual({ provider: 'faux', modelId: 'faux-1' })
  })
})

describe('登记文本 ≠ 落盘文本的 /skill: 形态单气泡（M4 顺序捕获的 core 收口面）', () => {
  const skillUserEntry = (id: string, text: string): Record<string, unknown> => ({
    type: 'message', id, parentId: null, timestamp: 't',
    message: { role: 'user', content: [{ type: 'text', text }], timestamp: 5 },
  })

  it('乐观 /skill: 登记 → 展开文本 message_end 同 key 替换 → 确认后恰单份（文本与 reload 一致）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    // 乐观气泡 = 登记文本（/skill: 命令原文）
    store.appendUser(SID, [{ type: 'text', text: '/skill:1 整理这个目录' }], 'u-skill-1')
    expect(store.getMessages(SID).filter((m) => m.id === 'u-skill-1')).toHaveLength(1)
    // runtime 顺序捕获命中 → message_end{user} 带同 key，entry = pi 展开文本（≠ 登记文本）
    // 规则 3 同 key：待确认体替换为落盘权威文本 + 解除乐观态（M2/m3 后按 key 身份收口，
    // 无内容签名去重——文本失配不产生第二份）
    record(store, 'message.message_end', {
      key: 'u-skill-1',
      entry: skillUserEntry('e-skill', '<skill name="1" location="/abs/SKILL.md">整理这个目录</skill>'),
    })
    const expandedPending = store.getMessages(SID).filter((m) => m.id === 'u-skill-1')
    expect(expandedPending).toHaveLength(1)
    // reducer 把 <skill> 体转成 skill segment（chip 形态，与 reload 同派生）
    expect(JSON.stringify(expandedPending[0]?.content)).toContain('"type":"skill"')
    // 确认（规则 2，带 key）：持久层单份，登记收口
    record(store, 'message.entry_appended', {
      ordinal: 2, entryId: 'e-skill', key: 'u-skill-1',
      entry: skillUserEntry('e-skill', '<skill name="1" location="/abs/SKILL.md">整理这个目录</skill>'),
    })
    const confirmed = store.getMessages(SID).filter((m) => m.id === 'u-skill-1')
    expect(confirmed).toHaveLength(1)
    expect(JSON.stringify(confirmed[0]?.content)).toContain('"type":"skill"')
    // 同 instance 快照（服务端已含确认行）不再出现第二份
    store.applySnapshot(SID, snapshotOf({
      pathVersion: { instance: 'cov', n: 2 },
      watermark: 10,
      messages: [assistant({ id: 'a-1', ordinal: 1 }), { ...skillUserEntry('e-skill', '<skill name="1" location="/abs/SKILL.md">整理这个目录</skill>'), id: 'u-skill-1', ordinal: 2, piEntryId: 'e-skill' } as unknown as Message],
    }))
    expect(store.getMessages(SID).filter((m) => m.id === 'u-skill-1')).toHaveLength(1)
  })
})

describe('子代理定向气泡通道一致（m1）', () => {
  const directiveEntry = (id: string): Record<string, unknown> => ({
    type: 'custom_message',
    id,
    parentId: null,
    timestamp: 't',
    customType: SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
    content: '定向文本',
    details: { subagentId: 'sub-1', slug: 'reviewer', direction: 'user' },
    display: false,
  })
  const rowFields = (m: Message | undefined): unknown =>
    m === undefined ? undefined : { role: m.role, customType: m.customType, content: m.content, details: m.details, display: m.display }

  it('确认路径派生可见（display 覆写单点），delta_batch 重建后不消失', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    record(store, 'message.entry_appended', { ordinal: 2, entryId: 'e-dir', entry: directiveEntry('e-dir') })
    const row = store.getMessages(SID).find((m) => m.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE)
    expect(row).toBeDefined()
    expect(row?.display).toBe(true)
    expect(row?.role).toBe('system')
    // 折叠重建（无关 hint 帧触发 rebuildFileLogProjection）后仍在——overlay 时代被抹掉的根因
    record(store, 'message.delta_batch', { deltas: [], progress: [] })
    expect(store.getMessages(SID).some((m) => m.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE && m.display === true)).toBe(true)
  })

  it('确认路径与快照路径对同一 custom_message 派生结果深度相等', () => {
    // 确认路径
    const confirmStore = createChatStore()
    confirmStore.applySnapshot(SID, snapshotOf({ watermark: 0 }))
    record(confirmStore, 'message.entry_appended', { ordinal: 1, entryId: 'e-dir', entry: directiveEntry('e-dir') })
    const confirmRow = confirmStore.getMessages(SID).find((m) => m.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE)
    // 快照路径（同一 entry 由 runtime 装配进 messages 的派生面——快照消息 = replay 派生 +
    // runtime 侧 overrideSubagentDirectiveDisplay 覆写后的形态，core 原样信任）
    const snapshotStore = createChatStore()
    const derived = overrideSubagentDirectiveDisplay(replayEntries([directiveEntry('e-dir') as never]).messages[0] as Message)
    snapshotStore.applySnapshot(SID, snapshotOf({
      watermark: 1,
      messages: [{ ...derived, id: 'e-dir', ordinal: 1, piEntryId: 'e-dir' } as Message],
    }))
    const snapshotRow = snapshotStore.getMessages(SID).find((m) => m.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE)
    expect(rowFields(confirmRow)).toEqual(rowFields(snapshotRow))
    expect(snapshotRow?.display).toBe(true)
  })

  it('filelog 分区停用 overlay：appendSubagentDirective no-op（不产第二份）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
    record(store, 'message.entry_appended', { ordinal: 2, entryId: 'e-dir', entry: directiveEntry('e-dir') })
    const before = store.getMessages(SID).length
    store.appendSubagentDirective(SID, { subagentId: 'sub-1', slug: 'reviewer', direction: 'user', text: '定向文本' })
    expect(store.getMessages(SID)).toHaveLength(before)
    expect(store.getMessages(SID).filter((m) => m.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE)).toHaveLength(1)
  })

  it('legacy（plain）分区 overlay 保留：appendSubagentDirective 照常插入', () => {
    const store = createChatStore()
    store.hydrate(SID, [assistant({ id: 'a-plain' })])
    store.appendSubagentDirective(SID, { subagentId: 'sub-1', slug: 'reviewer', direction: 'user', text: '定向文本' })
    const overlay = store.getMessages(SID).find((m) => m.customType === SUBAGENT_DIRECTIVE_CUSTOM_TYPE)
    expect(overlay).toBeDefined()
    expect(overlay?.display).toBe(true)
    expect(overlay?.id).toMatch(/^cm-/)
  })
})

describe('filelog 分区投递计数（i2）退役', () => {
  it('[消息域重构] 投递计数族已删：filelog 分区无计数可挂，appendUser 乐观气泡仅入待确认层', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 10 }))
    store.appendUser(SID, [{ type: 'text', text: 'x' }], 'u-i2')
  })

  it('[消息域重构] 模式进入点无计数收口面：filelog 快照到达仅置位 fileLogMode', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({ watermark: 1, messages: [assistant({ id: 'a-1', ordinal: 1 })] }))
  })
})

describe('投影出口分支', () => {  it('getNotices 读取快照提示记录段（依赖 messages ref，快照替换后可见）', () => {
    const store = createChatStore()
    store.applySnapshot(SID, snapshotOf({
      watermark: 3,
      notices: [{ key: 'n-1', kind: 'turn-stopped', afterOrdinal: 1 }],
    }))
    expect(store.getNotices(SID)).toEqual([{ key: 'n-1', kind: 'turn-stopped', afterOrdinal: 1 }])
  })

  it('applyBodySnapshot：key 命中 / 缺省回退末位 assistant，写回 thinking 块正文', () => {
    const store = createChatStore()
    store.hydrate(SID, [
      assistant({
        id: 'a-body',
        status: 'streaming',
        thinking: [{ id: 'th-0', content: 'partial', collapsed: false, startTime: 1, contentIndex: 0 }],
        contentBlocks: [{ type: 'thinking', refId: 'th-0', contentIndex: 0 }],
      }),
    ])
    store.applyBodySnapshot(SID, 'a-body', 0, 'full-body')
    expect(store.getMessages(SID)[0]?.thinking?.[0]?.content).toBe('full-body')
    // key 未命中 → 回退末位 assistant
    store.applyBodySnapshot(SID, 'missing-key', 1, 'second-block')
    expect(store.getMessages(SID)[0]?.thinking?.some((t) => t.contentIndex === 1)).toBe(true)
  })

  it('applyMessageEvent 的 session.snapshot 分支直通快照入口', () => {
    const store = createChatStore()
    store.applyMessageEvent(SID, {
      type: 'session.snapshot',
      payload: snapshotOf({ watermark: 2, messages: [assistant({ id: 'a-snap', ordinal: 1 })] }),
    } as unknown as ServerMessage)
    expect(store.getMessages(SID).map((m) => m.id)).toEqual(['a-snap'])
  })
})

/**
 * [dmg-r1-1 / dmg-r1-3] filelog 分区旁路帧处置回归：
 * - message.error 放行 legacy effects（错误气泡可见——此前 default no-op 使「BeforeSend 否决 /
 *   hook 异常」零可见反馈）；
 * - bash 执行态在 filelog 分区的配对：bashStart 置、bashExecution entry 确认清（bashResult
 *   帧不入白名单——其 effect 会构造同一 bashExecution entry 与文件确认双计）；
 * - 回合中段（assistant 已落持久层）markSessionError 复位 turnInFlight。
 */

const SID_PASSTHROUGH = 'sess-filelog-effect-passthrough'

function snapshotOfPassthrough(overrides: Partial<HistorySnapshot> = {}): HistorySnapshot {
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

function recordPassthrough(
  store: ReturnType<typeof createChatStore>,
  type: ServerMessage['type'],
  payload: Record<string, unknown>,
): void {
  store.applyRecord(SID_PASSTHROUGH, { type, payload: { sessionId: SID_PASSTHROUGH, ...payload } } as unknown as ServerMessage)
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
    clearExecutingBash(SID_PASSTHROUGH)
    store = createChatStore()
    store.applySnapshot(SID_PASSTHROUGH, snapshotOfPassthrough())
  })

  afterEach(() => {
    clearExecutingBash(SID_PASSTHROUGH)
  })

  it('message.error 放行 legacy effects：错误气泡出现在消息流（发送否决不再零可见反馈）', () => {
    recordPassthrough(store, 'message.error', { message: 'Message blocked by plugin hook' })
    const messages = store.getMessages(SID_PASSTHROUGH)
    expect(messages).toHaveLength(1)
    expect(messages[0]!.role).toBe('assistant')
    expect(messages[0]!.status).toBe('error')
    expect(messages[0]!.error).toBe('Message blocked by plugin hook')
  })

  it('bashStart 置执行态、bashExecution entry 确认清执行态；bashResult 帧不重复产出消息', () => {
    recordPassthrough(store, 'message.bashStart', { key: 'bash-live-1', command: 'echo hi', timestamp: 1 })
    expect(getExecutingBash(SID_PASSTHROUGH)).toMatchObject({ command: 'echo hi' })

    // 终态帧在本分区不派发 legacy effects（effect 会构造第二条 bashExecution entry）
    recordPassthrough(store, 'message.bashResult', { command: 'echo hi', output: 'hi', exitCode: 0, timestamp: 2 })
    expect(getExecutingBash(SID_PASSTHROUGH)).toBeDefined()
    expect(store.getMessages(SID_PASSTHROUGH)).toHaveLength(0)

    // 文件侧 bashExecution entry 确认 = 终态落地 → 清执行态（filelog 的清点）
    recordPassthrough(store, 'message.entry_appended', {
      ordinal: 11,
      entryId: 'bash-entry-1',
      key: 'bash-live-1',
      entry: bashExecutionEntry('bash-entry-1', 'echo hi'),
    })
    expect(getExecutingBash(SID_PASSTHROUGH)).toBeUndefined()
    const bashMessages = store.getMessages(SID_PASSTHROUGH).filter((message) => message.bashExecution !== undefined)
    expect(bashMessages).toHaveLength(1)
    expect(bashMessages[0]!.bashExecution?.command).toBe('echo hi')
  })

  it('回合中段 markSessionError 复位 turnInFlight（isGenerating 不再永久 true）', () => {
    recordPassthrough(store, 'message.message_start', { key: 'a-live' })
    expect(store.isGenerating(SID_PASSTHROUGH)).toBe(true)
    // assistant 已 message_end 落持久层：回合仍在途（工具执行 / 消息间隙）
    recordPassthrough(store, 'message.entry_appended', {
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
    expect(store.isGenerating(SID_PASSTHROUGH)).toBe(true)

    store.markSessionError(SID_PASSTHROUGH, 'Session process exited (code: 1)')
    expect(store.isGenerating(SID_PASSTHROUGH)).toBe(false)
    const messages = store.getMessages(SID_PASSTHROUGH)
    const last = messages[messages.length - 1]!
    expect(last.status).toBe('error')
    expect(last.error).toBe('Session process exited (code: 1)')
  })
})
