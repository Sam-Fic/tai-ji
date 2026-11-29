/**
 * chat-log T-a1：applyRecord 记录门控单测（docs/chat-log/design.md 契约要点 4 / 任务书规则）。
 *
 * 规则：
 * - seq ≤ W 或 seq ≤ appliedSeq → no-op
 * - seq > appliedSeq + 1 → per-session 待缺缓冲（Map<seq, frame>，无定时器；缺段补齐即依序
 *   应用；下一张快照替换时释放）
 * - 否则按 key upsert 并推进 appliedSeq
 * - 顺序门控豁免：tool_call_start / tool_call_end / file_changes / bind（seq = runtime 发布
 *   序，在 hook / diff 链 await 之后分配）——按 key 幂等 upsert、不进待缺缓冲、不推进 appliedSeq
 * - message.epoch 记录：翻转（丢弃记录缓冲，以随后的快照整体替换；旧 epoch 帧一律忽略）
 * - 无 seq 的帧（旧 runtime / 非 record 形态）= 兼容路径，直接按现有 effects 应用
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/chat-log-record-gate.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../store'
import type { ChatStoreInstance } from '../store'
import type { Message, PiMessageEntry, ServerMessage } from '@taiji/shared'
import { msg } from './helpers/fixtures'

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

function partitionUser(id: string, content = '基线'): Message {
  return { id, role: 'user', content, status: 'complete', timestamp: 1 }
}

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
})

const SID = 's1'

/** 记录帧：seq 落 envelope（bus 契约），epoch/key 落 payload（api.md 协议帧表）。 */
function rec(type: string, seq: number, payload: Record<string, unknown> = {}, epoch?: number): ServerMessage {
  return {
    ...msg(SID, type, { ...(epoch !== undefined && { epoch }), ...payload }),
    seq,
  } as ServerMessage
}

function userEntry(id: string, content: string, timestamp = 1): PiMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content, timestamp },
  }
}

function endUser(seq: number, id: string, content: string, epoch?: number): ServerMessage {
  return rec('message.message_end', seq, { key: id, entry: userEntry(id, content) }, epoch)
}

function startAssistant(seq: number, key: string, epoch?: number): ServerMessage {
  return rec('message.message_start', seq, { key, role: 'assistant' }, epoch)
}

function ids(store: ChatStoreInstance): string[] {
  return store.getMessages(SID).map((m) => m.id)
}

// ── no-op 门 ────────────────────────────────────────────────────────

describe('applyRecord 门控：no-op', () => {
  it('seq ≤ W 的记录丢弃（快照已承载其效果，不双计）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord(SID, endUser(8, 'u-old', 'old'))
    expect(ids(store)).toEqual([])
    expect(store.testInternals._foldStatesForTest.get(SID)!.appliedSeq).toBe(10)
  })

  it('重复 seq（≤ appliedSeq）丢弃：订阅回放 / gap 回拉重叠段幂等', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, endUser(1, 'u-1', '第一条'))
    store.applyRecord(SID, endUser(1, 'u-1', '第一条'))
    expect(ids(store)).toEqual(['u-1'])
    expect(store.testInternals._foldStatesForTest.get(SID)!.appliedSeq).toBe(1)
  })

  it('payload 携带 seq 的帧形态同样被门控（兼容 api.md 协议帧表字段位）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    const frame = msg(SID, 'message.message_end', { seq: 8, key: 'u-old', entry: userEntry('u-old', 'old') })
    store.applyRecord(SID, frame)
    expect(ids(store)).toEqual([])
  })
})

// ── 待缺缓冲 ────────────────────────────────────────────────────────

describe('applyRecord 门控：待缺缓冲（无定时器）', () => {
  it('seq > appliedSeq + 1 缓冲不应用；缺段补齐后依序应用', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    // 12 先到（缺 11）→ 只缓冲，不应用、不推进
    store.applyRecord(SID, endUser(12, 'u-12', '第二条'))
    expect(ids(store)).toEqual([])
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.pendingRecords.get(12)).toBeDefined()
    expect(st.appliedSeq).toBe(10)
    // 11 补齐 → 11、12 依序应用
    store.applyRecord(SID, endUser(11, 'u-11', '第一条'))
    expect(ids(store)).toEqual(['u-11', 'u-12'])
    expect(st.appliedSeq).toBe(12)
    expect(st.pendingRecords.size).toBe(0)
  })

  it('连续超前帧全部缓冲，逐段补齐依序排空', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord(SID, endUser(14, 'u-14', '四'))
    store.applyRecord(SID, endUser(13, 'u-13', '三'))
    expect(ids(store)).toEqual([])
    store.applyRecord(SID, endUser(11, 'u-11', '一'))
    // 11 应用后拉 12？12 缺失 → 停在 11（13/14 继续缓冲）
    expect(ids(store)).toEqual(['u-11'])
    store.applyRecord(SID, endUser(12, 'u-12', '二'))
    expect(ids(store)).toEqual(['u-11', 'u-12', 'u-13', 'u-14'])
    expect(store.testInternals._foldStatesForTest.get(SID)!.appliedSeq).toBe(14)
  })

  it('下一张快照替换时释放待缺缓冲（无定时器；由快照收敛）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord(SID, endUser(13, 'u-13', '三'))
    expect(store.testInternals._foldStatesForTest.get(SID)!.pendingRecords.size).toBe(1)
    // 快照整体替换（快照承载 11..13 的效果）→ 缓冲释放，记录不再补投
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 13 })
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.pendingRecords.size).toBe(0)
    expect(st.appliedSeq).toBe(13)
  })
})

// ── 顺序门控豁免（tool / file_changes / bind）───────────────────────

describe('applyRecord 门控豁免：tool 记录按发布序幂等 upsert', () => {
  it('tool_call_start seq 跳跃（hook 链 await 后发布）立即应用：不缓冲、不推进 appliedSeq', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 9 })
    store.applyRecord(SID, startAssistant(10, 'a-live-1'))
    expect(store.getMessages(SID)).toHaveLength(1)
    // seq 14 跳过 11..13：豁免类直接应用
    store.applyRecord(SID, rec('message.tool_call_start', 14, {
      key: 'call-1',
      hostKey: 'a-live-1',
      entry: { type: 'toolCall', toolCallId: 'call-1', toolName: 'read', arguments: { path: 'a.ts' }, messageId: 'a-live-1' },
    }))
    const assistant = store.getMessages(SID)[0]!
    expect(assistant.toolCalls?.map((t) => t.id)).toEqual(['call-1'])
    expect(assistant.toolCalls?.[0]).toMatchObject({ status: 'running' })
    // 不推进 appliedSeq、不进缓冲
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.appliedSeq).toBe(10)
    expect(st.pendingRecords.size).toBe(0)
    // 缺口记录照常按序门控（11 是下一序）
    store.applyRecord(SID, endUser(11, 'u-11', '一'))
    expect(ids(store)).toEqual(['a-live-1', 'u-11'])
    expect(st.appliedSeq).toBe(11)
  })

  it('tool_call_end 同豁免：seq 回拉重叠段按 toolCallId 幂等不双计', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 9 })
    store.applyRecord(SID, startAssistant(10, 'a-live-1'))
    // tool_call_start seq 14（缺口）先建 running 条目（豁免类不缓冲）
    store.applyRecord(SID, rec('message.tool_call_start', 14, {
      key: 'call-1',
      hostKey: 'a-live-1',
      entry: { type: 'toolCall', toolCallId: 'call-1', toolName: 'read', arguments: { path: 'a.ts' }, messageId: 'a-live-1' },
    }))
    const toolResultEntry: PiMessageEntry = {
      type: 'message',
      id: 'tr-1',
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'toolResult', content: 'done', toolCallId: 'call-1', isError: false, timestamp: 2 } as PiMessageEntry['message'],
    }
    store.applyRecord(SID, rec('message.tool_call_end', 15, { key: 'call-1', hostKey: 'a-live-1', entry: toolResultEntry }))
    const assistant = store.getMessages(SID)[0]!
    expect(assistant.toolCalls?.[0]).toMatchObject({ id: 'call-1', status: 'completed' })
    // 重放同 seq 同 key（订阅回放重叠）：幂等
    store.applyRecord(SID, rec('message.tool_call_end', 15, { key: 'call-1', hostKey: 'a-live-1', entry: toolResultEntry }))
    expect(store.getMessages(SID)[0]!.toolCalls?.[0]).toMatchObject({ id: 'call-1', status: 'completed' })
    expect(store.testInternals._foldStatesForTest.get(SID)!.appliedSeq).toBe(10)
  })

  it('file_changes 豁免：seq 跳跃下直接应用（变更集卡即时挂载）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [{ id: 'a-host-1', role: 'assistant', content: '', status: 'streaming', timestamp: 1 }], epoch: 1, watermark: 5 })
    store.applyRecord(SID, rec('message.file_changes', 9, {
      key: 'a-host-1',
      messageId: 'a-host-1',
      fileChanges: [],
      changeSetStatus: 'accumulating',
      isFullSet: true,
    }))
    expect(store.getChangeSetStatus(SID, 'a-host-1')).toBe('accumulating')
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.pendingRecords.size).toBe(0)
    // 豁免类不推进 appliedSeq（缺口 6..8 仍待补）
    expect(st.appliedSeq).toBe(5)
  })
})

// ── epoch 帧 ────────────────────────────────────────────────────────

describe('applyRecord：message.epoch 翻转', () => {
  it('翻转丢弃记录缓冲与保留记录；旧 epoch 帧一律忽略；随后新 epoch 快照整体替换', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord(SID, endUser(11, 'u-11', '旧纪元'))
    expect(ids(store)).toEqual(['u-11'])

    store.applyRecord(SID, rec('message.epoch', 12, { reason: 'runtime-restart' }, 2))
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.epoch).toBe(2)
    expect(st.records.size).toBe(0)
    expect(st.pendingRecords.size).toBe(0)

    // 旧 epoch 帧忽略
    store.applyRecord(SID, endUser(13, 'u-old', '旧帧', 1))
    expect(ids(store)).toEqual(['u-11'])
    // 新 epoch 记录（快照尚未到）：appliedSeq 仍是 10（翻转不清 appliedSeq——快照重置它），
    // 13 > 11 → 待缺缓冲（待快照收敛）
    store.applyRecord(SID, endUser(13, 'u-new', '新帧', 2))
    expect(st.pendingRecords.has(13)).toBe(true)

    // 新 epoch 快照整体替换
    store.applySnapshot(SID, { messages: [partitionUser('f-new', '新纪元')], epoch: 2, watermark: 20 })
    expect(ids(store)).toEqual(['f-new'])
    expect(st.appliedSeq).toBe(20)
  })
})

// ── 兼容路径（无 seq 帧）────────────────────────────────────────────

describe('applyRecord：无 seq 帧（旧 runtime）直接按现有 effects 应用', () => {
  it('无 seq 的 message_end 照常入流（不做门控、不建水位）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applyRecord(SID, msg(SID, 'message.message_end', { entry: userEntry('u-legacy', '旧帧') }))
    expect(ids(store)).toEqual(['u-legacy'])
    expect(store.testInternals._foldStatesForTest.has(SID)).toBe(false)
  })

  it('快照后到达的无 seq 帧仍直接应用（过渡期混合形态）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [partitionUser('f-u1')], epoch: 1, watermark: 5 })
    store.applyRecord(SID, msg(SID, 'message.message_end', { entry: userEntry('u-legacy', '旧帧') }))
    expect(ids(store)).toEqual(['f-u1', 'u-legacy'])
  })
})
