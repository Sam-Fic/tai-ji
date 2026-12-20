/**
 * delivery.peek / delivery.edit 编排测试（消息域收敛版：outbox 主链 + 原位替换）：
 *
 * - peek：outbox pending 条目全文 + 未知 id undefined（WS 层转 found:false）
 * - edit queued（压缩 deferred 留守，未交通道）：原位替换即时生效，释放后出站 = 新文本（带原身份标记）
 * - edit 已交接（attempted）：显式忙拒 busy（替换会与在途文本双投）
 * - edit 终态基线：撤销后 / 未知 id → not-found
 * - A11 反向场景：同条目连续 edit × N（最后一次胜出）+ 混合撤销 + 队列集合全等
 *   （内容 = 最后一次编辑、相对序不变）
 *
 * 旧内核收回-重投 / transcript 判定 / unconfirmed 第四值 / tombstones 断言随 L3 registry
 * 重写退役（收回-重投编排已删：edit 已交接条目 = busy，撤回-重投走 cancel + 新 submit）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-delivery-edit.test.ts
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import { extractMessageId, markerLiteral } from '@taiji/shared'
import type { SkillInjector } from '../skill-injector.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import type { SyncOutboxStorage } from '../outbox-store.js'
import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'

const PI_COMPACTING_MSG =
  'Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'

/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): SyncOutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

const A = '9c1e2b3a-1111-4222-8333-444455556666'
const B = '9c1e2b3a-1111-4222-8333-444455556667'
const C = '9c1e2b3a-1111-4222-8333-444455556668'

function makeEditHarness() {
  const view = {
    id: 's1',
    cwd: '/test/workspace',
    lastActiveAt: 1_000,
    isGenerating: false,
    isCompacting: false,
    isBashRunning: false,
    occupancy: { turn: 'idle' as string, compacting: false, bash: false, handingOff: false },
  } as unknown as IManagedSessionView
  const client = {
    prompt: vi.fn(async (..._args: unknown[]) => ({}) as never),
    getCommands: vi.fn(async () => [] as never),
    getEntries: vi.fn(async () => ({ data: { entries: [] } }) as never),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] }) as never),
    onEvent: vi.fn((cb: (e: unknown) => void) => {
      eventListeners.push(cb)
      return () => {}
    }),
  }
  const eventListeners: Array<(e: unknown) => void> = []
  const injector = { inject: vi.fn(async (_c: unknown, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector
  const outboxStore = memOutboxStore()
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === 's1' ? view : undefined),
      ensureActive: async () => client as unknown as IPiEngine,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => ({ publish: vi.fn() } as unknown as IMessageBus),
      outboxStore,
    },
    injector,
  )
  const emitPiEvent = (event: unknown): void => {
    for (const cb of [...eventListeners]) cb(event)
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve()
  }
  return { registry, client, view, outboxStore, emitPiEvent, flush }
}

describe('delivery.peek / delivery.edit 编排（outbox 契约）', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('peek：outbox pending 条目返回全文；未知 id 返回 undefined', async () => {
    const h = makeEditHarness()
    h.registry.getOrCreateDelivery('s1')
    const r = h.registry.submit('s1', { content: '排队原文', clientUuid: A })
    await h.flush()

    const peeked = h.registry.peek('s1', r.messageId)
    expect(peeked?.found).toBe(true)
    expect(peeked?.content).toContain('排队原文')
    expect(h.registry.peek('s1', 'no-such-id')).toBeUndefined()
    h.registry.dispose('s1')
  })

  it('edit queued（压缩 deferred 留守，未交通道）：原位替换即时生效，释放后出站新文本带原标记', async () => {
    const h = makeEditHarness()
    h.client.prompt.mockRejectedValueOnce(new Error(PI_COMPACTING_MSG))
    h.registry.getOrCreateDelivery('s1')
    const r = h.registry.submit('s1', { content: '持有原文', clientUuid: A })
    await h.flush()
    expect(h.client.prompt).toHaveBeenCalledTimes(1) // 受理即出站尝试；压缩拒绝 → deferred 留守

    const outcome = await h.registry.edit('s1', r.messageId, { content: '持有新文' })
    expect(outcome).toEqual({ edited: true })

    // compaction_end 边沿 → 同 id 重投 = 新文本带原标记
    h.emitPiEvent({ type: 'compaction_end' })
    await h.flush()
    expect(h.client.prompt).toHaveBeenCalledTimes(2)
    const outbound = h.client.prompt.mock.calls[1]![0] as string
    expect(outbound.startsWith('持有新文')).toBe(true)
    expect(outbound.endsWith(markerLiteral(r.messageId))).toBe(true)
    expect(extractMessageId(outbound)).toBe(r.messageId)
    h.registry.dispose('s1')
  })

  it('edit 已交接（attempted）：显式忙拒 busy，条目保持', async () => {
    const h = makeEditHarness()
    h.registry.getOrCreateDelivery('s1')
    const r = h.registry.submit('s1', { content: '交接原文', clientUuid: A })
    await h.flush()
    expect(h.registry.entries('s1')?.active[0]?.attempted).toBe(true)

    const outcome = await h.registry.edit('s1', r.messageId, { content: '交接新文' })
    expect(outcome).toEqual({ edited: false, reason: 'busy' })
    expect(h.registry.entries('s1')?.active.some((e) => e.id === r.messageId)).toBe(true)
    h.registry.dispose('s1')
  })

  it('edit 终态基线：撤销后 → not-found；未知 id → not-found', async () => {
    const h = makeEditHarness()
    h.registry.getOrCreateDelivery('s1')
    const r = h.registry.submit('s1', { content: '待撤销', clientUuid: A })
    const cancelled = await h.registry.cancel('s1', r.messageId)
    expect(cancelled.cancelled).toBe(true)

    expect(await h.registry.edit('s1', r.messageId, { content: 'x' })).toEqual({ edited: false, reason: 'not-found' })
    expect(await h.registry.edit('s1', 'no-such-id', { content: 'x' })).toEqual({ edited: false, reason: 'not-found' })
    h.registry.dispose('s1')
  })

  it('A11 反向场景：同条目连续 edit × 3（编辑即重投最新文本）+ 混合撤销 + 队列集合全等', async () => {
    const h = makeEditHarness()
    const slots: string[] = []
    // 首投各拒一次（压缩 deferred 留守 = 未交通道窗口），此后出站成功（mock 收集槽位镜像）
    let failBudget = 3
    h.client.prompt.mockImplementation(async (text: unknown) => {
      if (failBudget > 0) {
        failBudget -= 1
        throw new Error(PI_COMPACTING_MSG)
      }
      slots.push(text as string)
      return {} as never
    })
    h.registry.getOrCreateDelivery('s1')
    const ra = h.registry.submit('s1', { content: 'A0', clientUuid: A })
    const rb = h.registry.submit('s1', { content: 'B0', clientUuid: B })
    const rc = h.registry.submit('s1', { content: 'C0', clientUuid: C })
    await h.flush()
    expect(h.registry.entries('s1')?.active).toHaveLength(3)
    expect(slots).toEqual([]) // 首投全部 deferred（文本未进底层通道）

    // 同条目连续 edit × 3：outbox 同 id 原位覆盖（最后一次胜出）；edit 间的 flush 会按
    // FIFO 先重投队首条目（A0 抢先出站），B 在轮到时取到当时最新文本
    expect((await h.registry.edit('s1', rb.messageId, { content: 'B1' })).edited).toBe(true)
    await h.flush()
    expect((await h.registry.edit('s1', rb.messageId, { content: 'B2' })).edited).toBe(true)
    await h.flush()
    expect((await h.registry.edit('s1', rb.messageId, { content: 'B3' })).edited).toBe(true)
    await h.flush()
    expect(slots).toEqual([`A0 ${markerLiteral(ra.messageId)}`, `B3 ${markerLiteral(rb.messageId)}`, `C0 ${markerLiteral(rc.messageId)}`])
    expect(h.outboxStore.load('s1').pending.find((m) => m.messageId === rb.messageId)?.content).toBe('B3')

    // 混合撤销（A 离场，B/C 保持相对序；已出站的 A0 不因撤销重投）：A 已交通道（attempted），
    // 撤回命中以 clearQueue 返回携带标记文本为凭（事实驱动）
    const slotsBeforeCancel = slots.length
    h.client.clearQueue.mockResolvedValue({ steering: [slots[0]!], followUp: [] } as never)
    const cancelReply = await h.registry.cancel('s1', ra.messageId)
    expect(cancelReply.cancelled).toBe(true)
    expect(cancelReply.content).toContain('A0')
    await h.flush()
    expect(slots.length).toBe(slotsBeforeCancel)

    // compaction_end 边沿 → flushOutbox 补投未出站条目（C0；B 已 attempted 不双投）
    h.emitPiEvent({ type: 'compaction_end' })
    await h.flush()
    expect(slots[slots.length - 1]).toBe(`C0 ${markerLiteral(rc.messageId)}`)

    // 队列集合全等：条目集（A 离场）、内容（B = 最后一次编辑）、相对序不变
    const active = h.registry.entries('s1')!.active
    expect(active.map((e) => e.id)).toEqual([rb.messageId, rc.messageId])
    expect(active.find((e) => e.id === rb.messageId)!.payload.content.startsWith('B3')).toBe(true)
    expect(h.outboxStore.load('s1').pending.map((m) => m.messageId)).toEqual([rb.messageId, rc.messageId])
    h.registry.dispose('s1')
  })
})
