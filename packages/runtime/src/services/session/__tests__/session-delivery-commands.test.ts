/**
 * session-delivery-commands（消息域收敛版）单元测试。
 *
 * 覆盖：closeTarget 忙拒/force 归档/未结清计数 · 断连幂等（无在途条目 no-op）·
 * reconcile 事件触发 = flushOutbox 幂等冒烟。旧内核机制用例（命令识别不注标出站、
 * unmarkedEntryIds 收养、tombstones 判重、session.deliveryHandled 通知、断连回排队
 * sweepInFlight、holdWaiters 生命周期）随 L3 registry 重写退役——命令短路语义在
 * message-dispatcher.test.ts（submitCommandShortCircuit），断连未知态广播在
 * session-delivery-registry.test.ts（onPiDisconnected）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-delivery-commands.test.ts
 */
import { describe, expect, it, vi } from 'vitest'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import { applySessionOccupancyTransition } from '../event-interpreter.js'
import type { SkillInjector } from '../skill-injector.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'
import type { SyncOutboxStorage } from '../outbox-store.js'

interface HarnessOptions {
  /** client.prompt 的返回（disposition 接线）。 */
  promptResult?: unknown
  /** [v13.1 D1] 持久投递记录替身（closeTarget 的 pending 计数源；缺省 = 无 store）。 */
  store?: { loadAll(): { records: Array<{ id: string }>; okIds: string[]; corruptLines: number }; loadTerminalIds(): readonly string[] }
  /** [v13.1 D1] 归档执行体替身（生产 = ArchiveService.archive）。 */
  archiveTarget?: (sessionId: string) => Promise<void>
}

function makeHarness(opts: HarnessOptions = {}) {
  const view = {
    id: 's1',
    cwd: '/test/workspace',
    lastActiveAt: 1_000,
    isGenerating: false,
    isCompacting: false,
    isBashRunning: false,
    occupancy: { turn: 'idle' as string, compacting: false, bash: false },
  } as unknown as IManagedSessionView
  const client = {
    prompt: vi.fn(async (..._args: unknown[]) => (opts.promptResult ?? {}) as never),
    getCommands: vi.fn(async () => [] as never),
    getEntries: vi.fn(async () => ({ data: { entries: [] } }) as never),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] }) as never),
    onEvent: vi.fn(() => () => {}),
    abort: vi.fn(async () => ({}) as never),
  }
  const published: Array<{ type: string; payload: unknown }> = []
  const inject = vi.fn(async (_c: unknown, text: string) => ({ text, notices: [] }))
  const injector = { inject } as unknown as SkillInjector
  const settledCbs: Array<(sid: string) => void> = []
  const outboxStates = new Map<string, OutboxState>()
  const outboxStore: SyncOutboxStorage = {
    load: (sid) => outboxStates.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      outboxStates.set(sid, state)
    },
  }
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === 's1' ? view : undefined),
      ensureActive: async () => client as unknown as IPiEngine,
      subscribeAgentSettled: (cb) => {
        settledCbs.push(cb)
        return () => {}
      },
      recordWorkspace: () => {},
      getMessageBus: () => ({ publish: vi.fn((_sid: string, msg: { type: string; payload: unknown }) => published.push(msg)) } as unknown as IMessageBus),
      outboxStore,
      ...(opts.store !== undefined ? { createDeliveryStore: () => opts.store as never } : {}),
      ...(opts.archiveTarget !== undefined ? { archiveTarget: opts.archiveTarget } : {}),
    },
    injector,
  )
  const occupancyTurn = (): string => (view as unknown as { occupancy: { turn: string } }).occupancy.turn
  const emitSettled = (): void => {
    for (const cb of settledCbs) cb('s1')
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve()
  }
  return { registry, client, view, published, occupancyTurn, emitSettled, flush }
}

describe('v13.1 D1 closeTarget：忙时拒绝 / force abort+归档 / 未结清计数', () => {
  it('忙时拒绝（occupancy=dispatching）：{closed:false,running:true,hint}，零副作用', async () => {
    const archived: string[] = []
    const h = makeHarness({ archiveTarget: async (sid) => { archived.push(sid) } })
    applySessionOccupancyTransition(h.view, null, 'dispatching')
    const outcome = await h.registry.closeTarget('s1', { force: false })
    expect(outcome).toEqual({ closed: false, running: true, hint: 'wait for execution to settle, or force:true' })
    expect(archived).toEqual([])
    expect(h.client.abort).not.toHaveBeenCalled()
  })

  it('force：abort → settled 边沿 → 归档 → {closed:true,pending:N}', async () => {
    const archived: string[] = []
    const store = {
      loadAll: () => ({
        records: [{ id: 'a' }, { id: 'b' }],
        okIds: ['b'],
        corruptLines: 0,
      }),
      loadTerminalIds: () => [] as readonly string[], // [C07-4] 口径消费点：耐久终局集（此替身无终局行）
    }
    const h = makeHarness({ archiveTarget: async (sid) => { archived.push(sid) }, store })
    // 不建投递运行时（store 替身只承载 closeTarget 的只读计数；内核端口由既有用例覆盖）
    applySessionOccupancyTransition(h.view, null, 'dispatching')
    const pending = h.registry.closeTarget('s1', { force: true })
    await h.flush()

    // abort 已发；settled 边沿到达前不归档
    expect(h.client.abort).toHaveBeenCalledTimes(1)
    expect(archived).toEqual([])
    h.emitSettled()
    await expect(pending).resolves.toEqual({ closed: true, pending: 1 })
    expect(archived).toEqual(['s1'])
  })

  it('idle：立即归档（不 abort）；outbox/内核全空时 pending=0', async () => {
    const archived: string[] = []
    const h = makeHarness({ archiveTarget: async (sid) => { archived.push(sid) } })
    const outcome = await h.registry.closeTarget('s1', { force: false })
    expect(outcome).toEqual({ closed: true, pending: 0 })
    expect(archived).toEqual(['s1'])
    expect(h.client.abort).not.toHaveBeenCalled()
  })
})

describe('断连幂等（无运行时 / 无在途条目 no-op）', () => {
  it('无 confirmed 条目时 onPiDisconnected 零广播、不抛', async () => {
    const h = makeHarness({ promptResult: { disposition: 'handled' } })
    h.registry.submit('s1', { content: '即达消息' })
    await h.flush()
    expect(h.registry.entries('s1')?.active).toHaveLength(0)
    expect(() => h.registry.onPiDisconnected('s1')).not.toThrow()
    expect(() => h.registry.onPiDisconnected('s2')).not.toThrow()
    expect(h.published.filter((m) => m.type === 'message.error')).toHaveLength(0)
  })
})

describe('reconcile 事件触发（消息域收敛 = flushOutbox 幂等冒烟）', () => {
  it('reconcile 对空 outbox 零出站；对 pending 记录同 id 重发一次（幂等不重复建条目）', async () => {
    const h = makeHarness()
    h.registry.getOrCreateDelivery('s1')
    await h.registry.reconcile('s1', 'agent-settled')
    await h.flush()
    expect(h.client.prompt).not.toHaveBeenCalled()

    const seeded = h.registry.submit('s1', { content: '在队消息' })
    await h.flush()
    const afterSubmit = h.client.prompt.mock.calls.length
    expect(afterSubmit).toBeGreaterThanOrEqual(1)

    await h.registry.reconcile('s1', 'agent-settled')
    await h.flush()
    // 同 id 条目在册 → flushOutbox skip + 内核 flush 幂等（不新建第二个条目）
    expect(h.registry.entries('s1')!.active).toHaveLength(1)
    expect(h.registry.entries('s1')!.active[0]!.id).toBe(seeded.messageId)
    expect(h.client.prompt.mock.calls.length).toBeGreaterThanOrEqual(afterSubmit)
  })
})
