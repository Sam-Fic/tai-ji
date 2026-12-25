/**
 * `message.notice` 记录帧投影（chat-log T-b2，effects/notice-record.ts）：
 *
 * - kind → systemNotice 投影映射（pi-respawn / turn-stopped / turn-truncated / stream-warn / mobile-action）；
 * - key 幂等（重复投递 / 回放重叠段不产生第二行）；
 * - turn-stopped 的实体守卫（本回合已有 assistant **产出**——空占位不算，pi 1.0.0 早 abort 恒建占位；/ 已见非 abort 终态 → 不投影）；
 * - turn-truncated 按 details.stopReason 分流文案键；
 * - skill → skill-notice 系统消息投影（filelog-verify：内联行渲染源迁记录投影，
 *   renderer useSkillNoticeStream.skillNoticeEntriesOfMessages 派生内联 entry）。
 * - 未登记投影的 kind（stream-error / fork / compacting-reason）
 *   只入日志不投影（壳侧消费方迁移归后续枝）。
 *
 * 同时覆盖原 core 本地插入点退役后的等价行为（stream_warn 直插 / 停止·截断提示行直插）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore, type ChatStoreInstance } from '../store'
import { configureChatNoticeText, resetChatNoticeTextForTest } from '../effects/notice-text'
import { resetNaturalTurnEndSeenForTest, __clearUnhandledFrameTypeWarnForTest } from '../effects/registry'
import type { ServerMessage } from '@taiji/shared'
import { PI_RESPAWN_NOTICE_CUSTOM_TYPE, SKILL_NOTICE_CUSTOM_TYPE } from '@taiji/shared'

let store: ChatStoreInstance
let dispose: () => void

beforeEach(() => {
  const scope = effectScope(true)
  store = scope.run(() => createChatStore())!
  dispose = () => scope.stop()
  configureChatNoticeText((key) => `t(${key})`)
  resetNaturalTurnEndSeenForTest()
  __clearUnhandledFrameTypeWarnForTest()
})

afterEach(() => {
  dispose()
  resetChatNoticeTextForTest()
  resetNaturalTurnEndSeenForTest()
})

/** 经 store 的记录入口应用一帧（走 applyRecord 的顺序门控，与生产同路）。 */
function applyFrame(sid: string, type: string, payload: Record<string, unknown>, seq: number): void {
  store.applyMessageEvent(sid, { type, payload, seq } as unknown as ServerMessage)
}

/** 经 store 的单一入口应用一帧（无 seq = 兼容路径直派，投影语义单测用）。 */
function dispatch(sid: string, type: string, payload: Record<string, unknown>): void {
  store.applyMessageEvent(sid, { type, payload } as unknown as ServerMessage)
}

const userMsg = (id: string, content = 'hi') => ({ id, role: 'user' as const, content, status: 'complete' as const, timestamp: 1 })
const assistantMsg = (id: string, content = '回复') => ({ id, role: 'assistant' as const, content, status: 'complete' as const, timestamp: 1 })

function noticePayload(key: string, kind: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { sessionId: 's1', key, kind, ...extra }
}

describe('message.notice 投影（chat-log T-b2）', () => {
  it('pi-respawn → RespawnNoticeBar 形态的 system 行（customType + variant + display）', () => {
    dispatch('s1', 'message.notice', noticePayload('n-1', 'pi-respawn', { variant: 'restored' }))
    const msgs = store.getMessages('s1')
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      id: 'n-1',
      role: 'system',
      customType: PI_RESPAWN_NOTICE_CUSTOM_TYPE,
      display: true,
      details: { variant: 'restored' },
      status: 'complete',
    })
  })

  it('stream-warn → system 提示行（text 透传，缺省兜底文案）', () => {
    dispatch('s1', 'message.notice', noticePayload('n-2', 'stream-warn', { text: '事件翻译失败，本帧已跳过：x' }))
    expect(store.getMessages('s1')[0]).toMatchObject({ id: 'n-2', role: 'system', content: '事件翻译失败，本帧已跳过：x' })
    dispatch('s1', 'message.notice', noticePayload('n-3', 'stream-warn'))
    expect(store.getMessages('s1')[1]).toMatchObject({ id: 'n-3', content: '长时间无响应' })
  })

  it('turn-truncated → 按 details.stopReason 分流文案键（max_tokens / content_filter）', () => {
    dispatch('s1', 'message.notice', noticePayload('n-4', 'turn-truncated', { details: { stopReason: 'max_tokens' } }))
    dispatch('s1', 'message.notice', noticePayload('n-5', 'turn-truncated', { details: { stopReason: 'content_filter' } }))
    const msgs = store.getMessages('s1')
    expect(msgs.map((m) => m.content)).toEqual(['t(truncatedMaxTokens)', 't(truncatedContentFilter)'])
  })

  it('key 幂等：同 key 重复投递（seq-gap 回放 / 重连重叠段）不产生第二行', () => {
    dispatch('s1', 'message.notice', noticePayload('n-6', 'stream-warn', { text: 'w' }))
    dispatch('s1', 'message.notice', noticePayload('n-6', 'stream-warn', { text: 'w' }))
    dispatch('s1', 'message.notice', noticePayload('n-6', 'stream-warn', { text: 'w' }))
    expect(store.getMessages('s1')).toHaveLength(1)
  })

  it('turn-stopped：dispatching 窗口（本回合无 assistant 气泡）→ 投影停止提示行', () => {
    store.hydrate('s1', [userMsg('u1')])
    dispatch('s1', 'message.notice', noticePayload('n-7', 'turn-stopped'))
    const msgs = store.getMessages('s1')
    expect(msgs).toHaveLength(2)
    expect(msgs[1]).toMatchObject({ id: 'n-7', role: 'system', content: 't(stoppedBeforeStart)' })
  })

  it('turn-stopped：本回合已有 assistant 气泡 → 不投影（回复已开始产出）', () => {
    store.hydrate('s1', [userMsg('u1'), assistantMsg('a1')])
    dispatch('s1', 'message.notice', noticePayload('n-8', 'turn-stopped'))
    expect(store.getMessages('s1')).toHaveLength(2)
  })

  it('turn-stopped：pi 1.0.0 早 abort 形态（message_start 已建空占位、无任何产出）→ 投影（「回复尚未开始」语义）', () => {
    // pi 1.0.0 streamAssistantResponse 的 abort 早于流 start 路径仍 emit message_start{finalMessage}
    // （PS-110；dist/agent-loop.js:316-319，fact-check.parts/A.md L20）——占位恒建；旧「有气泡即挡」判据使本行结构性不可达。
    store.hydrate('s1', [userMsg('u1'), { id: 'a-ph', role: 'assistant' as const, content: '', status: 'complete' as const, timestamp: 1 }])
    dispatch('s1', 'message.notice', noticePayload('n-8b', 'turn-stopped'))
    const msgs = store.getMessages('s1')
    expect(msgs).toHaveLength(3)
    expect(msgs[2]).toMatchObject({ id: 'n-8b', role: 'system', content: 't(stoppedBeforeStart)' })
  })

  it('turn-stopped：占位气泡已有 toolCalls / thinking / contentBlocks 任一产出 → 不投影', () => {
    store.hydrate('s1', [userMsg('u1'), { id: 'a-tc', role: 'assistant' as const, content: '', status: 'complete' as const, timestamp: 1, toolCalls: [{ id: 'tc-1', toolName: 'ls', input: {}, status: 'completed', startTime: 1 }] }])
    dispatch('s1', 'message.notice', noticePayload('n-8c', 'turn-stopped'))
    expect(store.getMessages('s1')).toHaveLength(2)
  })

  it('turn-stopped：已见非 abort 终态（迟到 aborted）→ 不投影（提示与事实相反）', () => {
    store.hydrate('s1', [userMsg('u1')])
    applyFrame('s1', 'message.turn_complete', { sessionId: 's1', key: 'a-1', reason: 'stop', stopReason: 'end_turn' }, 1)
    dispatch('s1', 'message.notice', noticePayload('n-9', 'turn-stopped'))
    expect(store.getMessages('s1')).toHaveLength(1)
  })

  it('mobile-action → text 原样投影；快照整体替换后由 notices 段重放，不重复', () => {
    applyFrame('s1', 'message.notice', noticePayload('n-mobile', 'mobile-action', { text: '已停止子代理' }), 1)
    expect(store.getMessages('s1')[0]).toMatchObject({ id: 'n-mobile', role: 'system', content: '已停止子代理' })
    store.applySnapshot('s1', {
      messages: [], pathVersion: { instance: 'test', n: 0 }, watermark: 1,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] }, fileChanges: [],
      notices: [{ key: 'n-mobile', kind: 'mobile-action', text: '已停止子代理', afterOrdinal: 1 }],
    })
    expect(store.getMessages('s1').map((message) => message.content)).toEqual(['已停止子代理'])
  })

  it('skill → skill-notice 系统消息（display:false 透明 + details 透传 + 畸形 reason 丢弃）', () => {
    dispatch('s1', 'message.notice', noticePayload('n-skill-1', 'skill', {
      // [消息域重构] 入参保持旧 clientUuid 字段——锁定旧帧只读兼容读（出口统一 messageId）
      details: { reason: 'skill_missing', skills: ['probe-a', 'probe-b'], clientUuid: 'u-abc' },
    }))
    const msgs = store.getMessages('s1')
    expect(msgs).toHaveLength(1)
    const projected = msgs[0]!
    expect(projected.customType).toBe(SKILL_NOTICE_CUSTOM_TYPE)
    expect(projected.role).toBe('system')
    expect(projected.display).toBe(false)
    expect(projected.details).toEqual({ reason: 'skill_missing', skills: ['probe-a', 'probe-b'], messageId: 'u-abc' })
    // key 幂等：同 key 重复投递不产生第二行
    dispatch('s1', 'message.notice', noticePayload('n-skill-1', 'skill', {
      details: { reason: 'skill_missing', skills: ['probe-a'] },
    }))
    expect(store.getMessages('s1')).toHaveLength(1)
    // 畸形 reason（缺省 / 非法词）不投影
    dispatch('s1', 'message.notice', noticePayload('n-skill-2', 'skill', { details: { skills: ['x'] } }))
    dispatch('s1', 'message.notice', noticePayload('n-skill-3', 'skill', { details: { reason: 'bogus_reason' } }))
    expect(store.getMessages('s1')).toHaveLength(1)
  })

  it('mobile-action 缺 text → 不投影（RPC 契约要求正文）', () => {
    dispatch('s1', 'message.notice', noticePayload('n-mobile-empty', 'mobile-action'))
    expect(store.getMessages('s1')).toHaveLength(0)
  })

  it('未登记投影的 kind（skill / fork / compacting-reason / stream-error）只入日志不投影', () => {
    for (const kind of ['skill', 'fork', 'compacting-reason', 'stream-error']) {
      dispatch('s1', 'message.notice', noticePayload(`n-${kind}`, kind, { text: 'x' }))
    }
    expect(store.getMessages('s1')).toHaveLength(0)
  })

  it('畸形记录帧（缺 key / kind）→ 不投影不抛错', () => {
    expect(() => dispatch('s1', 'message.notice', { sessionId: 's1', kind: 'stream-warn' })).not.toThrow()
    expect(() => dispatch('s1', 'message.notice', { sessionId: 's1', key: 'n-x' })).not.toThrow()
    expect(store.getMessages('s1')).toHaveLength(0)
  })

  it('经 applyRecord 记录入口：notice 帧过顺序门控后投影（live push 与订阅回放同一入口）', () => {
    store.hydrate('s1', [userMsg('u1')])
    applyFrame('s1', 'message.notice', noticePayload('n-10', 'stream-warn', { text: 'w' }), 1)
    expect(store.getMessages('s1')).toHaveLength(2)
    // 同一 seq 二次应用（重复帧）→ no-op 门拦截
    applyFrame('s1', 'message.notice', noticePayload('n-10', 'stream-warn', { text: 'w' }), 1)
    expect(store.getMessages('s1')).toHaveLength(2)
  })
})

describe('原 core 本地插入点退役（chat-log T-b2）', () => {
  it('message.stream_warn 帧不再直插 system 行（投影归 notice 记录）', () => {
    dispatch('s1', 'message.stream_warn', { sessionId: 's1', content: '长时间无响应' })
    expect(store.getMessages('s1')).toHaveLength(0)
  })

  it('message.complete{aborted} 不再追加停止提示行（归 notice{turn-stopped} 记录）', () => {
    store.hydrate('s1', [userMsg('u1')])
    applyFrame('s1', 'message.complete', { sessionId: 's1', stopReason: 'aborted' }, 1)
    expect(store.getMessages('s1')).toHaveLength(1)
  })

  it('message.complete{max_tokens} 不再追加截断提示行（归 notice{turn-truncated} 记录）', () => {
    store.hydrate('s1', [userMsg('u1'), assistantMsg('a1')])
    applyFrame('s1', 'message.complete', { sessionId: 's1', stopReason: 'max_tokens' }, 1)
    expect(store.getMessages('s1')).toHaveLength(2)
  })
})
