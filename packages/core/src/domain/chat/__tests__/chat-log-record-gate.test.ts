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
import type { Message, PiMessageEntry, ServerMessage, SessionLogRecord } from '@taiji/shared'
import { PI_RESPAWN_NOTICE_CUSTOM_TYPE } from '@taiji/shared'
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

describe('applyRecord 门控：断档容忍（记录 seq 与 bus 全序计数器同一空间，T-c）', () => {
  it('seq > appliedSeq + 1 的断档记录到达即应用（号段断档属别的 topic，不会被回拉补齐）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    // 12 先到（11 属于 state / stream 帧的占号）→ 立即应用并推进基线
    store.applyRecord(SID, endUser(12, 'u-12', '第二条'))
    expect(ids(store)).toEqual(['u-12'])
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.appliedSeq).toBe(12)
    expect(st.records.has(12)).toBe(true)
    // 补投的 11（seq-gap 回拉重叠段）→ no-op，不重复入流
    store.applyRecord(SID, endUser(11, 'u-11', '第一条'))
    expect(ids(store)).toEqual(['u-12'])
    expect(st.appliedSeq).toBe(12)
  })

  it('记录重复到达（回放 / 回拉重叠）幂等：同一 seq 只入流一次', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord(SID, endUser(11, 'u-11', '第一条'))
    store.applyRecord(SID, endUser(11, 'u-11', '第一条'))
    store.applyRecord(SID, endUser(12, 'u-12', '第二条'))
    store.applyRecord(SID, endUser(12, 'u-12', '第二条'))
    expect(ids(store)).toEqual(['u-11', 'u-12'])
    expect(store.testInternals._foldStatesForTest.get(SID)!.appliedSeq).toBe(12)
  })

  it('快照水位推进后已应用记录不再补投（无缓冲可释放：收敛由 no-op 门承担）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10 })
    store.applyRecord(SID, endUser(13, 'u-13', '三'))
    expect(ids(store)).toEqual(['u-13'])
    // 快照整体替换（快照承载 11..13 的效果）→ 水位覆盖，补投记录走 no-op 门
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 13 })
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.appliedSeq).toBe(13)
    store.applyRecord(SID, endUser(13, 'u-13', '三'))
    expect(ids(store)).toEqual([])
  })
})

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
    // 不推进 appliedSeq（跳空：其 seq 是 hook 链 await 后的发布序，可晚于其后 pi 事件）
    const st = store.testInternals._foldStatesForTest.get(SID)!
    expect(st.appliedSeq).toBe(10)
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

    // 旧 epoch 帧忽略
    store.applyRecord(SID, endUser(13, 'u-old', '旧帧', 1))
    expect(ids(store)).toEqual(['u-11'])
    // 新 epoch 记录（快照尚未到）：appliedSeq 仍是 10（翻转不清 appliedSeq——快照重置它），
    // 13 > 10 → 直接应用（无待缺缓冲；快照到达后整体替换收敛）
    store.applyRecord(SID, endUser(13, 'u-new', '新帧', 2))
    expect(ids(store)).toEqual(['u-11', 'u-new'])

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

describe('applyRecord：epoch 0 快照后的首条带 epoch 记录建立基线（T-c 真机回归）', () => {
  it('epoch 0 文件直读快照 → 后续 live 记录（seq 从 14 起）依序应用，不滞留待缺缓冲', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    // 切入链步 9′ 与 switchSession 并行：冷会话的 history 先于日志种子完成 → epoch 0 文件直读
    store.applySnapshot(SID, { messages: [], epoch: 0, watermark: 0 })

    store.applyRecord(SID, endUser(14, 'u-live', '实时问题', 1))
    store.applyRecord(SID, rec('message.message_start', 16, { key: 'a-live', role: 'assistant' }, 1))
    store.applyRecord(SID, rec('message.message_end', 18, { key: 'a-live', entry: { type: 'message', id: 'e-a', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '实时回答' }], timestamp: 1 } } }, 1))

    expect(ids(store)).toEqual(['u-live', 'a-live'])
    expect(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq).toBe(18)
  })

  it('豁免类 tool 记录先行到达也不破坏基线建立（真机形态：工具在动、正文不动的撕裂修复）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 0, watermark: 0 })

    store.applyRecord(SID, rec('message.tool_call_start', 25, { key: 'tool-1', toolCallId: 'tool-1', hostKey: 'a-live', entry: { type: 'toolCall', toolCallId: 'tool-1', toolName: 'ls', arguments: {} } }, 1))
    store.applyRecord(SID, endUser(14, 'u-live', '实时问题', 1))

    expect(ids(store)).toEqual(['u-live'])
    expect(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq).toBe(14)
  })
})

describe('applySnapshot 的 notice 记录段（chat-log T-f F7：快照整体替换不抹提示行）', () => {
  /** notice 帧载荷（record.payload 原样；单测直供）。 */
  function noticePayload(key: string, kind = 'pi-respawn'): Record<string, unknown> {
    return { sessionId: SID, key, kind, ...(kind === 'pi-respawn' ? { variant: 'restored' } : {}) }
  }

  /** notice 记录（LogRecord 形态；payload = notice 帧载荷原样）。 */
  function noticeRecord(seq: number, key: string, kind = 'pi-respawn'): SessionLogRecord {
    return { seq, epoch: 1, kind: 'notice', key, payload: noticePayload(key, kind) }
  }

  it('快照 notices 段在整体替换后按序投影（seq 升序；提示行不再被替换抹掉）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    // 旧投影：live 期投影出的崩溃恢复横幅（notice 记录 live 应用）
    store.applyRecord(SID, rec('message.notice', 20, noticePayload('n-1')))
    expect(ids(store)).toEqual(['n-1'])

    // 重连快照（epoch 1 / W=30）：fold 出的 messages 不含提示行（notice 不产 entry），
    // notices 段携带 seq ≤ W 的 notice 记录 → 替换后按序重投影。
    store.applySnapshot(SID, {
      messages: [partitionUser('f-u1'), { id: 'f-a1', role: 'assistant', content: '回答', status: 'complete', timestamp: 1 }],
      epoch: 1,
      watermark: 30,
      notices: [noticeRecord(20, 'n-1')],
    })

    expect(ids(store)).toEqual(['f-u1', 'f-a1', 'n-1'])
    const notice = store.getMessages(SID)[2]!
    expect(notice.role).toBe('system')
    expect(notice.customType).toBe(PI_RESPAWN_NOTICE_CUSTOM_TYPE)
  })

  it('幂等：快照 notices + records 回放各一次不产生两条（seq ≤ W 的 notice 被 no-op 门挡下）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, {
      messages: [partitionUser('f-u1')],
      epoch: 1,
      watermark: 30,
      notices: [noticeRecord(20, 'n-1')],
    })
    // records 回放（首订 fromSeq=0 形态）：notice 记录 seq=20 ≤ W=30 → no-op 门挡下
    store.applyRecord(SID, rec('message.notice', 20, noticePayload('n-1')))
    // live 重复投递（seq-gap 回放重叠段）同样被门挡下
    store.applyRecord(SID, rec('message.notice', 20, noticePayload('n-1')))

    expect(ids(store)).toEqual(['f-u1', 'n-1'])
  })

  it('notices 的 seq 计入已应用基线（appliedSeq ≥ notice seq，防 records 回放二次投影）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, {
      messages: [partitionUser('f-u1')],
      epoch: 1,
      watermark: 30,
      notices: [noticeRecord(20, 'n-1'), noticeRecord(25, 'n-2')],
    })
    expect(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq).toBeGreaterThanOrEqual(25)
    expect(ids(store)).toEqual(['f-u1', 'n-1', 'n-2'])
  })

  it('未登记投影的 notice kind（skill）只入日志不投影（单源投影的 kind 白名单不变）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, {
      messages: [partitionUser('f-u1')],
      epoch: 1,
      watermark: 30,
      notices: [noticeRecord(20, 'n-skill', 'skill')],
    })
    expect(ids(store)).toEqual(['f-u1'])
    // 基线仍推进（记录已消费，不回放二次判定）
    expect(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq).toBeGreaterThanOrEqual(20)
  })

  it('快照 fileChanges 段在整体替换后按序重放（变更集卡不被替换抹掉）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    // 旧投影：先建宿主 assistant 消息，再经 live 期 file_changes 记录挂上变更集卡
    store.applySnapshot(SID, { messages: [partitionUser('u-live'), { id: 'a-live', role: 'assistant', content: '旧回答', status: 'complete', timestamp: 1 }], epoch: 1, watermark: 10 })
    store.applyRecord(SID, rec('message.file_changes', 20, {
      key: 'a-live', messageId: 'a-live', changeSetStatus: 'ready', isFullSet: true,
      fileChanges: [{ filePath: '.x.txt', status: 'added' }],
    }, 1))
    expect(store.getChangeSetStatus(SID, 'a-live')).toBe('ready')

    // 重连 / 切回快照（epoch 1 / W=30）：fold 出的 messages 不含 file_changes 派生态，
    // fileChanges 段携带 seq ≤ W 的 file_changes 记录 → 替换后按序重放。
    store.applySnapshot(SID, {
      messages: [partitionUser('f-u1'), { id: 'a-live', role: 'assistant', content: '回答', status: 'complete', timestamp: 1 }],
      epoch: 1,
      watermark: 30,
      fileChanges: [{
        seq: 20, epoch: 1, kind: 'file_changes', key: 'a-live',
        payload: { sessionId: SID, key: 'a-live', messageId: 'a-live', changeSetStatus: 'ready', isFullSet: true, fileChanges: [{ filePath: '.x.txt', status: 'added' }] },
      }],
    })

    expect(store.getChangeSetStatus(SID, 'a-live')).toBe('ready')
    // seq 计入已应用基线（防随后的 records 回放二次投影——effect 侧另有 hostKey 幂等双保险）
    expect(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq).toBeGreaterThanOrEqual(20)
  })

  it('旧 runtime reply 无 notices 字段 = 零提示段（向后兼容，行为与改造前一致）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [partitionUser('f-u1')], epoch: 1, watermark: 30 })
    expect(ids(store)).toEqual(['f-u1'])
  })
})
