/**
 * chat-log notice 记录的生产点（T-b2，api.md 挂点「taiji 自产提示 → notice 记录」）：
 *
 * - pi-respawn：RespawnOrchestrator.onRestoreSuccess 崩溃恢复出口 → session.restored 帧
 *   （保留在 ring 承担 revive / 重订阅，C#7）+ notice{kind:'pi-respawn', variant:'restored'}；
 * - skill：publishSkillNotices → session.skillNotice 帧（保留）+ notice{kind:'skill'}；
 * - compacting-reason：CompactionNotifier.onCompactionStart → session.compacting 帧（保留）
 *   + notice{kind:'compacting-reason'}；
 * - fork：session.forkNotice 广播（保留）+ notice{kind:'fork'} 发布到**源 session**
 *   （bus.publish(srcSessionId)——提示行归属源 session 日志）。
 *
 * key 恒 `n-<uuid>`（notice-frames.ts 单点分配），所有帧带 seq / epoch（bus recordize）。
 */
import { describe, it, expect, vi } from 'vitest'
import { MessageBus } from '../../message-bus/message-bus.js'
import { SessionLogRegistry } from '../../session-log/session-log.js'
import { RespawnOrchestrator } from '../pi-respawn.js'
import { publishSkillNotices } from '../skill-notice-publisher.js'
import { CompactionNotifier } from '../event-interpreter-compaction.js'
import type { ServerMessage } from '@taiji/shared'

const SID = 'sess-notice-prod'

function makeBus(): { bus: MessageBus; registry: SessionLogRegistry; sent: ServerMessage[] } {
  const registry = new SessionLogRegistry()
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  const sent: ServerMessage[] = []
  const client = {
    readyState: 1,
    send: (raw: string) => {
      sent.push(JSON.parse(raw) as ServerMessage)
      return true
    },
  }
  bus.subscribe(SID, client as never)
  return { bus, registry, sent }
}

function seed(registry: SessionLogRegistry, bus: MessageBus): void {
  const base = bus.reserveSeq(SID, 1)
  registry.seed(SID, [
    { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } },
  ], { anchorEntryId: 'e1', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
}

function notices(sent: ServerMessage[]): ServerMessage[] {
  return sent.filter((m) => m.type === 'message.notice')
}

describe('notice 生产点：pi-respawn', () => {
  it('崩溃后恢复成功 → session.restored 帧 + notice{pi-respawn, variant:restored} 双发', () => {
    const { bus, registry, sent } = makeBus()
    seed(registry, bus)
    const orch = new RespawnOrchestrator({
      isActive: () => false,
      restore: async () => ({}),
      publish: (sid, m) => bus.publish(sid, m),
    })
    // 先制造一次崩溃登记（crashedSessions 命中才发布 restored 帧与 notice 记录）
    orch.crashExit(SID)
    orch.onRestoreSuccess(SID)

    expect(sent.some((m) => m.type === 'session.restored')).toBe(true)
    const notice = notices(sent)
    expect(notice).toHaveLength(1)
    expect(notice[0]!.payload).toMatchObject({ sessionId: SID, kind: 'pi-respawn', variant: 'restored' })
    expect((notice[0]!.payload as { key?: unknown }).key).toMatch(/^n-[0-9a-f-]{36}$/)
    // 记录入日志
    const records = registry.get(SID)!.recordsSnapshot.filter((r) => r.kind === 'notice')
    expect(records).toHaveLength(1)
    expect(records[0]!.key).toBe((notice[0]!.payload as { key?: unknown }).key)
  })

  it('非崩溃的普通懒恢复（无 crashed 登记）→ 不发布任何帧（静默恢复语义不变）', () => {
    const { bus, registry, sent } = makeBus()
    seed(registry, bus)
    const orch = new RespawnOrchestrator({
      isActive: () => true,
      restore: async () => ({}),
      publish: (sid, m) => bus.publish(sid, m),
    })
    orch.onRestoreSuccess(SID)
    expect(sent).toHaveLength(0)
  })
})

describe('notice 生产点：skill / compacting-reason', () => {
  it('publishSkillNotices → session.skillNotice 帧 + notice{skill}（details 带 reason/skills/clientUuid）', () => {
    const { bus, registry, sent } = makeBus()
    seed(registry, bus)
    publishSkillNotices(bus, SID, 'hello <!--taiji:msg:u-11111111-2222-3333-4444-555555555555-->', [
      { reason: 'skill_missing', skills: ['demo'] },
    ])
    expect(sent.some((m) => m.type === 'session.skillNotice')).toBe(true)
    const notice = notices(sent)
    expect(notice).toHaveLength(1)
    expect(notice[0]!.payload).toMatchObject({
      sessionId: SID,
      kind: 'skill',
      details: { reason: 'skill_missing', skills: ['demo'], clientUuid: 'u-11111111-2222-3333-4444-555555555555' },
    })
    expect(registry.get(SID)!.recordsSnapshot.filter((r) => r.kind === 'notice')).toHaveLength(1)
  })

  it('skill chip 的出站文本无投递标记时用 delivery entryId 补内联锚', () => {
    const { bus, sent } = makeBus()
    const clientUuid = 'u-11111111-2222-3333-4444-555555555555'
    publishSkillNotices(bus, SID, 'chip prompt', [{ reason: 'skill_missing', skills: ['demo'] }], 4, clientUuid)
    const skill = sent.find((message) => message.type === 'session.skillNotice')
    expect(skill?.payload).toMatchObject({ sessionId: SID, clientUuid, reason: 'skill_missing' })
    expect(notices(sent)[0]?.payload).toMatchObject({ afterOrdinal: 4, details: { clientUuid } })
  })

  it('CompactionNotifier.onCompactionStart → session.compacting 帧 + notice{compacting-reason}', () => {
    const { bus, registry, sent } = makeBus()
    seed(registry, bus)
    const notifier = new CompactionNotifier({
      sessionId: SID,
      send: (m) => bus.publish(SID, m),
      onOccupancyTransition: vi.fn(),
    })
    notifier.onCompactionStart('threshold')
    expect(sent.some((m) => m.type === 'session.compacting')).toBe(true)
    const notice = notices(sent)
    expect(notice).toHaveLength(1)
    expect(notice[0]!.payload).toMatchObject({ sessionId: SID, kind: 'compacting-reason', details: { reason: 'threshold' } })
    expect(registry.get(SID)!.recordsSnapshot.filter((r) => r.kind === 'notice')).toHaveLength(1)
  })
})
