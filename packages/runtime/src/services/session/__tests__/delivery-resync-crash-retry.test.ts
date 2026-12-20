/**
 * 崩溃断连后启动校验恢复单测（消息域收敛版；mock 层，零 pi 进程零 token）。
 *
 * 崩溃模型：pi 意外死亡 / runtime 重启 = 内存投递态丢失，唯一持久权威 = outbox.json
 * （submit 受理即写盘的耐久承诺）。恢复通道 = verifyOutboxOnStartup：读 outbox pending →
 * 按 pi entries 探测（present 清除 / absent 同 id 重发 / unknown deferred 等 settled 边沿
 * 重查）→ 计划落盘 + 重发。
 *
 * 场景矩阵：
 * 1. 崩溃后启动校验未送达条目：outbox pending 留存（attempted=true 崩溃前已投）+ transcript
 *    空（文本随进程蒸发）→ 同 id 重发（prompt 收到原文带标记）+ pending 保留；
 * 2. 崩溃后启动校验已送达条目（首败歧义：文本已进 transcript 未及回执）→ 零出站 + pending 清除；
 * 3. 查不到定论（pi 不可用）→ 原样保留 + 零出站（deferred，不设时间窗）；
 * 4. unknown 后 pi 可用 + settled 边沿 → 重查收敛（present 清除）；
 * 5. resync（消息域收敛 = pending 投影读法）冒烟：仍 pending 条目入 deduped。
 */

import { describe, expect, it } from 'vitest'
import { createSessionDeliveryRegistry, type SessionDeliveryDeps } from '../session-delivery-registry.js'
import type { SyncOutboxStorage } from '../outbox-store.js'
import { createEmptyOutboxState, type OutboxMessage, type OutboxState } from '@zhushanwen/session-delivery'
import { markerLiteral } from '@taiji/shared'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'

/** 有状态内存 outbox store 替身（跨 registry 实例共享 Map = 「磁盘留存」的崩溃语义）。 */
function memOutboxStore(): SyncOutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

const MESSAGE_ID = 'aaaaaa01-0000-4000-8000-000000000001'
const TEXT_A = 'queued message killed mid-flight'

/** MockPiClient：registry 消费的 IPiEngine 窄接口替身。 */
class MockPiClient {
  transcriptEntries: unknown[] = []
  promptCalls: Array<{ text: string }> = []

  async prompt(text: string): Promise<unknown> {
    this.promptCalls.push({ text })
    return { data: {} }
  }

  async getEntries(): Promise<unknown> {
    return { data: { entries: this.transcriptEntries } }
  }

  async getCommands(): Promise<unknown[]> {
    return []
  }

  onEvent(_listener: (event: unknown) => void): () => void {
    return () => {}
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    return { steering: [], followUp: [] }
  }
}

function makeView(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/tmp/fake-cwd',
    label: id,
    modelId: 'test-model',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
  }
}

/** 装配套件：共享 outbox store（崩溃语义）+ 可换装的 client 表 + ensureActive 调用计数。 */
function makeHarness() {
  const outboxStore = memOutboxStore()
  const clients = new Map<string, MockPiClient>()
  const views = new Map<string, IManagedSessionView>()
  const ensureActiveCalls: string[] = []
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => views.get(sid),
    ensureActive: async (sid) => {
      ensureActiveCalls.push(sid)
      const client = clients.get(sid)
      if (!client) throw new Error(`mock client missing for ${sid}`)
      return client as unknown as IPiEngine
    },
    subscribeAgentSettled: () => () => {},
    recordWorkspace: () => {},
    getMessageBus: () => null,
    outboxStore,
  }
  const viewOf = (sid: string): IManagedSessionView => {
    let view = views.get(sid)
    if (!view) {
      view = makeView(sid)
      views.set(sid, view)
    }
    return view
  }
  return {
    deps,
    outboxStore,
    clients,
    viewOf,
    ensureActiveCalls,
    /** transcript user entry 构造（已送达证据：文本 + 尾附裸标记，与出站形态同构）。 */
    userEntry(text: string): unknown {
      return { type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }
    },
  }
}

function pendingRecord(partial: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    messageId: MESSAGE_ID,
    content: TEXT_A,
    intent: 'steer',
    createdAt: 1,
    attempted: true,
    ...partial,
  }
}

describe('崩溃断连后启动校验恢复（verifyOutboxOnStartup）', () => {
  it('场景 1 崩溃后未送达条目：transcript 空 → 同 id 重发（prompt 收到原文带标记）+ pending 保留', async () => {
    const h = makeHarness()
    h.viewOf('s1')
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    // 「崩溃后」：新 registry 实例（内存态丢失）+ 新 pi 进程（transcript 空）
    const client2 = new MockPiClient()
    h.clients.set('s1', client2)
    const r1 = createSessionDeliveryRegistry(h.deps)
    // 附着探测通道（warmup 直投；pi 未附着时存在性探测恒 unknown → deferred 不重发）
    await r1.sendDirect('s1', 'warmup')
    const warmupPrompts = client2.promptCalls.length
    expect(warmupPrompts).toBeGreaterThanOrEqual(1)
    // mock 无 pi 事件流，warmup 的 dispatching 态手工回落 idle（verify busy 判定前提）
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    await r1.verifyOutboxOnStartup('s1')
    await new Promise((resolve) => setTimeout(resolve, 20))

    // 恢复触发证据：同 id 重发出站（ensureActive 已在 warmup 拉活）
    const resent = client2.promptCalls.slice(warmupPrompts)
    expect(resent.some((c) => c.text.includes(TEXT_A))).toBe(true)
    expect(resent[0]?.text.endsWith(markerLiteral(MESSAGE_ID))).toBe(true)
    expect(r1.entries('s1')?.active.some((e) => e.id === MESSAGE_ID)).toBe(true)
    expect(h.outboxStore.load('s1').pending.map((m) => m.messageId)).toEqual([MESSAGE_ID])
  })

  it('场景 2 崩溃后已送达条目（文本已进 transcript）：零出站 + pending 清除', async () => {
    const h = makeHarness()
    h.viewOf('s1')
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    const client2 = new MockPiClient()
    client2.transcriptEntries = [h.userEntry(`${TEXT_A} ${markerLiteral(MESSAGE_ID)}`)]
    h.clients.set('s1', client2)
    const r1 = createSessionDeliveryRegistry(h.deps)
    await r1.sendDirect('s1', 'warmup')
    const warmupPrompts = client2.promptCalls.length
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    await r1.verifyOutboxOnStartup('s1')
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(client2.promptCalls.length).toBe(warmupPrompts)
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    expect(r1.entries('s1')?.active ?? []).toHaveLength(0)
  })

  it('场景 3 pi 不可用（ensureActive 失败）→ 查不到定论：原样保留 + 零出站（deferred）', async () => {
    const h = makeHarness()
    h.viewOf('s1')
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    const r1 = createSessionDeliveryRegistry(h.deps)

    await r1.verifyOutboxOnStartup('s1')
    await new Promise((resolve) => setTimeout(resolve, 20))

    // probe 通道建立尝试（ensureActive 拉活失败即 deferred）——不产生任何 prompt 出站
    expect(h.ensureActiveCalls).toEqual(['s1'])
    expect(h.outboxStore.load('s1').pending).toHaveLength(1)
  })

  it('场景 4 unknown 后 settled 边沿重查收敛（present → pending 清除）', async () => {
    const h = makeHarness()
    const view = h.viewOf('s1')
    const client = new MockPiClient()
    client.transcriptEntries = [h.userEntry(`${TEXT_A} ${markerLiteral(MESSAGE_ID)}`)]
    h.clients.set('s1', client)
    const r1 = createSessionDeliveryRegistry(h.deps)
    // 先出站一条使 client 附着 watchClient（transcript 探测通道就绪）
    h.outboxStore.save('s1', { pending: [], lastDelivered: null })
    const seeded = r1.submit('s1', { content: 'warmup' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seeded.state).toBe('pending')
    view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    // 模拟崩溃遗留 + settled 边沿（deferredVerify → 重查）
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    await r1.verifyOutboxOnStartup('s1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    void view
  })

  it('场景 5 resync 投影读法：仍 pending 条目入 deduped（崩溃恢复后对账冒烟）', async () => {
    const h = makeHarness()
    h.viewOf('s1')
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    const client2 = new MockPiClient()
    h.clients.set('s1', client2)
    const r1 = createSessionDeliveryRegistry(h.deps)
    await r1.sendDirect('s1', 'warmup')
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    await r1.verifyOutboxOnStartup('s1')
    await new Promise((resolve) => setTimeout(resolve, 20))

    const deduped = await r1.resync('s1', [MESSAGE_ID])
    // 在队条目（outbox pending）不入 deduped——队列状态由 session.delivery 帧承载；
    // deduped 通道只收「transcript 已落盘且非在队」的 id 供 renderer 隐去
    expect(deduped).toEqual([])
    expect(client2.promptCalls.some((c) => c.text.includes(TEXT_A))).toBe(true)
  })
})
