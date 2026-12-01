/**
 * [A-02-03 wave-2.5 升格仓内回归 / R1-08 回归载体入库] holdWaiters 生命周期单测：
 * - notifyWaiters 唤醒后集合归零（快照 → clear → 唤醒）——集合尺寸不随 hold 周期累积；
 * - dispose 路径同样清空（清空语义由 notifyWaiters 内的 clear 承载；dispose 无独立二次
 *   clear——R1-14 wave-3 核实收编：dispose 同步执行、notifyWaiters 与旧独立 clear 之间
 *   无可插入等待者的同步点（resolver 续体走微任务），独立二次 clear 是空操作重复保险）。
 *
 * holdWaiters 是 RuntimeState 内部集合（不暴露读口），经 Set.prototype.add 打点观察
 *（a9 探针同款形态——只跟踪「空集首个 add 元素为函数」的集合，即等待者 resolver 集）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/delivery-hold-waiters-lifecycle.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import type { SkillInjector } from '../skill-injector.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'

const CLIENT_UUID = 'u-9c1e2b3a-1111-4222-8333-444455556666'

function makeHarness() {
  const view = {
    id: 's1',
    cwd: '/test/workspace',
    lastActiveAt: 1_000,
    occupancy: { turn: 'idle' as string, compacting: false, bash: false },
  } as unknown as IManagedSessionView
  const client = {
    prompt: vi.fn(async (..._args: unknown[]) => ({}) as never),
    getCommands: vi.fn(async () => [] as never),
    getEntries: vi.fn(async () => ({ data: { entries: [] } }) as never),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] }) as never),
    onEvent: vi.fn(() => () => {}),
  }
  const published: Array<{ type: string; payload: unknown }> = []
  const injector = { inject: vi.fn(async (_c: unknown, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === 's1' ? view : undefined),
      ensureActive: async () => client as unknown as IPiEngine,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => ({ publish: vi.fn((_sid: string, msg: { type: string; payload: unknown }) => published.push(msg)) } as unknown as IMessageBus),
    },
    injector,
  )
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve()
  }
  return { registry, client, published, flush }
}

/** Set.prototype.add 打点（测试窗内生效，finally 恢复原实现）：记录「空集首次 add 函数值」
 * 的集合对象——holdWaiters 初始为空、add 的唯一元素是 resolver 函数，命中该形态。 */
function trackFunctionSets(): { tracked: Set<Set<unknown>>; restore: () => void } {
  const origAdd = Set.prototype.add
  const tracked = new Set<Set<unknown>>()
  const patchedAdd = function <T>(this: Set<T>, value: T) {
    if (typeof value === 'function' && (this as Set<unknown>).size === 0) tracked.add(this as Set<unknown>)
    return origAdd.call(this, value)
  } as typeof Set.prototype.add
  Set.prototype.add = patchedAdd
  return { tracked, restore: () => { Set.prototype.add = origAdd } }
}

async function attach(h: ReturnType<typeof makeHarness>): Promise<void> {
  h.registry.getOrCreateDelivery('s1')
  await h.registry.reconcile('s1', 'agent-settled')
  await h.flush()
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('holdWaiters 生命周期（A-02-03 / R1-14 wave-3）', () => {
  it('revoking hold 释放边沿：等待者被唤醒且集合归零（不随周期累积）', async () => {
    const h = makeHarness()
    await attach(h)
    const { tracked, restore } = trackFunctionSets()
    try {
      expect(h.registry.beginRevokeHold('s1')).toBe(true)
      h.registry.submit('s1', { content: '普通消息', clientUuid: CLIENT_UUID })
      await h.flush()
      const waiterSets = [...tracked].filter((s) => s.size >= 1)
      expect(waiterSets.length).toBeGreaterThanOrEqual(1) // hold 期出站交接挂起，resolver 已登记
      h.registry.endRevokeHold('s1')
      await h.flush()
      for (const s of waiterSets) expect(s.size).toBe(0) // 快照 → clear → 唤醒：集合归零
      // 释放边沿后出站照常（事件驱动正确性对照）；出站链含多个 await 段，断言语义等待
      for (let i = 0; i < 200 && h.client.prompt.mock.calls.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(h.client.prompt).toHaveBeenCalledTimes(1)
    } finally {
      restore()
      h.registry.dispose('s1')
    }
  })

  it('dispose 路径：挂起中的等待者被唤醒且集合归零（清空由 notifyWaiters 承载）', async () => {
    const h = makeHarness()
    await attach(h)
    const { tracked, restore } = trackFunctionSets()
    try {
      expect(h.registry.beginRevokeHold('s1')).toBe(true)
      h.registry.submit('s1', { content: '普通消息', clientUuid: CLIENT_UUID })
      await h.flush()
      const waiterSets = [...tracked].filter((s) => s.size >= 1)
      expect(waiterSets.length).toBeGreaterThanOrEqual(1)
      h.registry.dispose('s1')
      await h.flush()
      for (const s of waiterSets) expect(s.size).toBe(0) // dispose 内 notifyWaiters 快照 → clear → 唤醒
    } finally {
      restore()
    }
  })
})
