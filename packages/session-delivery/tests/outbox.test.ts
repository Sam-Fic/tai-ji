/**
 * outbox 契约纯函数用例（持久形状 + 启动单槽校验计划）。
 * 全量行为覆盖由 spec/probes/storage-outbox-shape.mjs 承载，本套件补包内回归锚。
 */
import { describe, expect, it } from 'vitest'
import {
  OUTBOX_FILE_NAME,
  clearDeliveredSlot,
  createEmptyOutboxState,
  markAttempted,
  markDeliveredSlot,
  markLastError,
  removePending,
  takeStartupPlan,
  upsertPending,
  type OutboxMessage,
} from '../src/outbox.js'

const id1 = '11111111-1111-4111-8111-111111111111'
const id2 = '22222222-2222-4222-8222-222222222222'

function mk(messageId: string, createdAt: number, extra: Partial<OutboxMessage> = {}): OutboxMessage {
  return { messageId, content: `content-${messageId}`, intent: 'followUp', createdAt, attempted: false, ...extra }
}

describe('outbox 持久形状', () => {
  it('空状态只有 pending 与 lastDelivered；文件名 outbox.json', () => {
    const empty = createEmptyOutboxState()
    expect(Object.keys(empty).sort()).toEqual(['lastDelivered', 'pending'])
    expect(OUTBOX_FILE_NAME).toBe('outbox.json')
  })

  it('upsertPending 同 id 幂等替换、不同 id 追加、不改入参', () => {
    const empty = createEmptyOutboxState()
    const s1 = upsertPending(empty, mk(id1, 1))
    const s2 = upsertPending(s1, mk(id1, 1, { content: 'updated' }))
    const s3 = upsertPending(s2, mk(id2, 2))
    expect(empty.pending).toHaveLength(0)
    expect(s3.pending.map((m) => m.content)).toEqual(['updated', `content-${id2}`])
  })

  it('markAttempted 置位与 lastError 写/清；removePending 删除', () => {
    const s = upsertPending(createEmptyOutboxState(), mk(id1, 1))
    const attempted = markAttempted(s, id1, 'pi busy')
    expect(attempted.pending[0]!.attempted).toBe(true)
    expect(attempted.pending[0]!.lastError).toBe('pi busy')
    expect(markAttempted(attempted, id1).pending[0]!.lastError).toBeUndefined()
    expect(removePending(attempted, id1).pending).toHaveLength(0)
  })

  it('markDeliveredSlot 移入单槽（attempted 置真、lastError 清除）；槽随下次送达替换', () => {
    let s = upsertPending(createEmptyOutboxState(), mk(id1, 1, { lastError: 'e' }))
    s = markDeliveredSlot(s, id1)
    expect(s.pending).toHaveLength(0)
    expect(s.lastDelivered?.messageId).toBe(id1)
    expect(s.lastDelivered?.attempted).toBe(true)
    expect(s.lastDelivered?.lastError).toBeUndefined()
    s = upsertPending(s, mk(id2, 2))
    s = markDeliveredSlot(s, id2)
    expect(s.lastDelivered?.messageId).toBe(id2)
    expect(clearDeliveredSlot(s)).toEqual({ pending: [], lastDelivered: null })
  })

  it('持久 JSON 无旧行族键（rev/ok/discard/settled/tombstone）', () => {
    const s = upsertPending(createEmptyOutboxState(), mk(id1, 1))
    expect(/"(rev|ok|discard|settled|tombstone|records|terminal)"/.test(JSON.stringify(s))).toBe(false)
  })

  it('facts 驱动后 attempted 单调：markLastError 不改 attempted，重试受理后不回退', () => {
    let s = upsertPending(createEmptyOutboxState(), mk(id1, 1))
    s = markAttempted(s, id1)
    s = markLastError(s, id1, 'pi rejected')
    expect(s.pending[0]!.attempted).toBe(true)
    expect(s.pending[0]!.lastError).toBe('pi rejected')
    // 重试受理：清 lastError，attempted 仍 true
    s = markAttempted(s, id1)
    expect(s.pending[0]!.attempted).toBe(true)
    expect(s.pending[0]!.lastError).toBeUndefined()
    // 从未 attempted 的失败条目：attempted 保持 false（可走未入队分支）
    const fresh = markLastError(upsertPending(createEmptyOutboxState(), mk(id2, 2)), id2, 'persist failed')
    expect(fresh.pending[0]!.attempted).toBe(false)
    expect(fresh.pending[0]!.lastError).toBe('persist failed')
  })
})

describe('takeStartupPlan 启动单槽校验', () => {
  it('present：清 pending / 清槽，记 verified', () => {
    let s = upsertPending(createEmptyOutboxState(), mk(id1, 1))
    s = markDeliveredSlot(s, id1)
    const plan = takeStartupPlan(s, (id) => (id === id1 ? 'present' : 'absent'))
    expect(plan.nextState).toEqual({ pending: [], lastDelivered: null })
    expect(plan.verified).toEqual([id1])
    expect(plan.resend).toEqual([])
  })

  it('absent：pending 保留 + 单槽复活进 resend（createdAt 升序；复活记录 attempted 置真）', () => {
    let s = upsertPending(createEmptyOutboxState(), mk(id2, 20))
    s = upsertPending(s, mk(id1, 10))
    s = markDeliveredSlot(s, id1) // 槽 = id1
    const plan = takeStartupPlan(s, () => 'absent')
    expect(plan.nextState.pending.map((m) => m.messageId)).toEqual([id2, id1])
    expect(plan.resend.map((m) => m.messageId)).toEqual([id1, id2]) // createdAt 升序
    expect(plan.resend[0]!.attempted).toBe(true) // 槽复活置真
    expect(plan.resend[1]!.attempted).toBe(false) // pending 记录原样保留
    // 槽复活经 attemptedFacts：lastError 清（旧失败不随重发外泄）
    expect(plan.resend[0]!.lastError).toBeUndefined()
  })

  it('unknown：原样保留记 deferred（等下一事件边沿，无时间窗）', () => {
    const s = upsertPending(createEmptyOutboxState(), mk(id1, 1))
    const plan = takeStartupPlan(s, () => 'unknown')
    expect(plan.nextState.pending.map((m) => m.messageId)).toEqual([id1])
    expect(plan.deferred).toEqual([id1])
    expect(plan.resend).toEqual([])
    expect(plan.verified).toEqual([])
  })
})
