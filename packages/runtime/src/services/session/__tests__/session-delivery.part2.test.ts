/**
 * session 投递域单测（part 2）：delivery 命令面 / edit-peek 编排 / SessionService.editAndResend 装配 /
 * SessionDeliveryRegistry 内核（消息域收敛版 outbox 主链）。
 *
 * 来源（分节注释见内）：
 * - src/services/session/__tests__/session-delivery-commands.test.ts
 * - src/services/session/__tests__/session-delivery-edit.test.ts
 * - src/services/session/__tests__/session-service-edit-resend.test.ts
 * - src/__tests__/session-delivery-registry.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAttachmentsDir } from '@taiji/shared/paths'
import {
  createSessionDeliveryRegistry,
  type SessionDeliveryDeps,
} from '../session-delivery-registry.js'
import { applySessionOccupancyTransition } from '../event-interpreter.js'
import type { SkillInjector, SkillInjectionResult, SkillNotice } from '../skill-injector.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import {
  createEmptyOutboxState,
  type OutboxMessage,
  type OutboxState,
  type OutboxStorage,
} from '@zhushanwen/session-delivery'
import { extractMessageId, markerLiteral, TAIJI_NAV_COMMAND } from '@taiji/shared'
import type { Segment, ServerMessage } from '@taiji/shared'
import { SessionService } from '../session-service.js'
import type { IMessageBroker } from '../../../interfaces.js'

const PI_COMPACTING_MSG =
  'Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'
const PI_PROCESSING_MSG =
  "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."


// ════════════════ 来源: src/services/session/__tests__/session-delivery-commands.test.ts ════════════════

interface CommandsHarnessOptions { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  /** client.prompt 的返回（disposition 接线）。 */
  promptResult?: unknown
  /** [v13.1 D1] 持久投递记录替身（closeTarget 的 pending 计数源；缺省 = 无 store）。 */
  store?: { loadAll(): { records: Array<{ id: string }>; okIds: string[]; corruptLines: number }; loadTerminalIds(): readonly string[] }
  /** [v13.1 D1] 归档执行体替身（生产 = ArchiveService.archive）。 */
  archiveTarget?: (sessionId: string) => Promise<void>
}

function makeCommandsHarness(opts: CommandsHarnessOptions = {}) {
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
  const outboxStore: OutboxStorage = {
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
    const h = makeCommandsHarness({ archiveTarget: async (sid) => { archived.push(sid) } })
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
    const h = makeCommandsHarness({ archiveTarget: async (sid) => { archived.push(sid) }, store })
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
    const h = makeCommandsHarness({ archiveTarget: async (sid) => { archived.push(sid) } })
    const outcome = await h.registry.closeTarget('s1', { force: false })
    expect(outcome).toEqual({ closed: true, pending: 0 })
    expect(archived).toEqual(['s1'])
    expect(h.client.abort).not.toHaveBeenCalled()
  })
})

describe('断连幂等（无运行时 / 无在途条目 no-op）', () => {
  it('无 confirmed 条目时 onPiDisconnected 零广播、不抛', async () => {
    const h = makeCommandsHarness({ promptResult: { disposition: 'handled' } })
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
    const h = makeCommandsHarness()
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



// ════════════════ 来源: src/services/session/__tests__/session-delivery-edit.test.ts ════════════════

/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): OutboxStorage {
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



// ════════════════ 来源: src/services/session/__tests__/session-service-edit-resend.test.ts ════════════════

const SID = 's1'
const EDIT_UUID = 'u-66666666-6666-4666-8666-666666666666'

function msgEntry(id: string, parentId: string | null, role: string, text: string): unknown {
  return { type: 'message', id, parentId, message: { role, content: text } }
}

/** 模拟 navigateTree 成功语义（label 锚挂 expectedParent、叶子切换——dispatcher 测试同款）。 */
function applyRewind(
  tree: { entries: unknown[]; leafId: string | null },
  targetEntryId: string,
  expectedParentId: string | null,
): void {
  const label = { type: 'label', id: `L-${targetEntryId}`, parentId: expectedParentId, label: 'taiji:edited', targetId: targetEntryId }
  tree.entries = [...tree.entries, label]
  tree.leafId = label.id as string
}

/** mock pi client：get_entries 返回可变树；nav 命令 prompt 按 opts.rewind 做/不做树回退副作用。 */
function makeClient(
  tree: { entries: unknown[]; leafId: string | null },
  opts: { rewind?: { target: string; parent: string | null } } = {},
) {
  const promptCalls: string[] = []
  const client = {
    prompt: vi.fn(async (text: string) => {
      promptCalls.push(text)
      if (String(text).startsWith(`/${TAIJI_NAV_COMMAND}`) && opts.rewind) {
        applyRewind(tree, opts.rewind.target, opts.rewind.parent)
      }
      return {}
    }),
    getEntries: vi.fn(async () => ({ data: { entries: tree.entries, leafId: tree.leafId } })),
    getCommands: vi.fn(async () => [{ name: TAIJI_NAV_COMMAND, source: 'taiji' }]),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    onEvent: vi.fn(() => () => {}),
    touchActivity: vi.fn(),
  }
  return { client, promptCalls }
}

/** 最小 SessionService 装置（参考 scalar-state-invalidation.test.ts 构造形态）。 */
function makeSessionService(client: IPiEngine): SessionService {
  const broker = { broadcast: vi.fn() } as unknown as IMessageBroker
  const pm = {
    onSessionExit: vi.fn(),
    getClient: vi.fn(() => client),
  } as unknown as IProcessManager
  return new SessionService(
    pm,
    broker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/test/project-root',
    {} as never, // extensionService：被测路径未消费
    { getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }) } as never, // configStore
    { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never, // sessionStore
    { pruneStaleCache: vi.fn(), readGitInfo: vi.fn(() => undefined) } as never, // gitInfoReader
    {} as never, // workspaceService
  )
}

/** 编辑重发集成装置：真实 SessionService + 真实 dispatcher + 真实 delivery registry。 */
async function makeEditResendServiceHarness(opts: { rewind?: { target: string; parent: string | null } } = {}) {
  const tree = {
    entries: [
      msgEntry('e1', null, 'user', '你好'),
      msgEntry('e2', 'e1', 'user', '原问题'),
      msgEntry('e3', 'e2', 'assistant', '好的，这是回答。'),
    ],
    leafId: 'e3',
  }
  const { client, promptCalls } = makeClient(tree, opts)
  const svc = makeSessionService(client as unknown as IPiEngine)
  const published: ServerMessage[] = []
  const bus = { publish: vi.fn((_sid: string, m: ServerMessage) => published.push(m)) }
  svc.setMessageBus(bus as never)

  const injector = {
    inject: vi.fn(async (_c: IPiEngine, text: string): Promise<SkillInjectionResult> => ({ text, notices: [] })),
  } as unknown as SkillInjector
  const deliveryDeps: SessionDeliveryDeps = {
    getSession: (sid) => svc.getSession(sid),
    ensureActive: (sid) => svc.ensureActive(sid),
    subscribeAgentSettled: () => () => {},
    recordWorkspace: vi.fn(),
    getMessageBus: () => bus as never,
    // 新 registry 必需的 outbox 存储（内存替身：本测试只断言编排面，不验磁盘持久化）
    outboxStore: (() => {
      const states = new Map<string, OutboxState>()
      return {
        load: (sid: string) => states.get(sid) ?? { pending: [], lastDelivered: null },
        save: (sid: string, state: OutboxState) => { states.set(sid, state) },
      }
    })(),
  }
  svc.setDeliveryRegistry(createSessionDeliveryRegistry(deliveryDeps, injector))

  const view: IManagedSessionView = await svc.initializeManagedSession(SID, client as unknown as IPiEngine, '/tmp/edit-resend-svc', 'test')
  /** flush 异步链（编排 await 段 + hold 释放后的内核投递交接）。 */
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve()
  }
  return { svc, client, promptCalls, published, view, flush }
}

describe('SessionService.editAndResend 装配集成（真实编排 + 真实投递内核）', () => {
  it('成功臂：树回退复核通过 → ok 回执（携带内核签发 messageId 镜像的 clientUuid）+ 信令进 prompt（dispatcher 旁路）', async () => {
    const h = await makeEditResendServiceHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const outcome = await h.svc.editAndResend(SID, 'e2', '编辑后的文本', EDIT_UUID)
    expect(outcome.ok).toBe(true)
    // 消息身份换源后内核回执 clientUuid = 镜像 messageId（裸 uuid，runtime 生成）；传入的
    // u- 词形是 legacy wire 形态，不再作回执 id（L4 协议换源后随 wire 词形退役）
    if (outcome.ok) expect(outcome.receipt.clientUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    // 信令进 prompt（经 dispatcher.sendSystemCommand 旁路：requireCommand 探测 + 直发）。
    // 编辑稿本体出站 = hold 释放后按占用态事件边沿的内核投递语义（direct 提交落 queued，
    // 由 turn-end 边沿驱动；mock client 无 pi 事件不出站），编排面断言到受理回执为止。
    expect(h.promptCalls.some((t) => String(t).startsWith(`/${TAIJI_NAV_COMMAND}`))).toBe(true)
  })

  it('复核拒绝臂：nav 无树回退副作用 → nav-failed（target still on active chain）+ 编辑稿零出站', async () => {
    const h = await makeEditResendServiceHarness() // 无 rewind = nav prompt 不 mutate 树
    const outcome = await h.svc.editAndResend(SID, 'e2', '编辑后的文本', EDIT_UUID)
    expect(outcome).toMatchObject({ ok: false, error: 'nav-failed', reason: 'verify: target still on active chain' })
    // 信令已发（复核前），受理后置未到达（编辑稿零受理结构性零出站）
    expect(h.promptCalls.some((t) => String(t).startsWith(`/${TAIJI_NAV_COMMAND}`))).toBe(true)
    await h.flush()
    expect(h.promptCalls.some((t) => t.includes('编辑后的文本'))).toBe(false)
    expect(h.published.some((m) => m.type === 'message.error')).toBe(false)
  })

  it('入口 busy 臂：occupancy 生成中置位 → 零受理零信令，回 busy（occupancy）', async () => {
    const h = await makeEditResendServiceHarness()
    applySessionOccupancyTransition(h.view, null, 'generating')
    const outcome = await h.svc.editAndResend(SID, 'e2', '编辑后的文本', EDIT_UUID)
    expect(outcome).toMatchObject({ ok: false, error: 'busy', reason: 'session busy (occupancy)' })
    expect(h.promptCalls).toHaveLength(0)
  })
})



// ════════════════ 来源: src/__tests__/session-delivery-registry.test.ts ════════════════

/** mock session view（occupancy 经转移原语写入——sentinel 视图与 IManagedSessionView 结构兼容）。 */
function makeView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 's1',
    cwd: '/test',
    label: 'test',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
    ...overrides,
  }
}

function outboxMessage(partial: Partial<OutboxMessage> & { messageId: string; content: string }): OutboxMessage {
  return {
    intent: 'steer',
    createdAt: 1,
    attempted: false,
    ...partial,
  }
}

interface RegistryHarnessOptions {
  view?: Partial<IManagedSessionView>
  /** prompt 按次序抛错，耗尽后成功 */
  promptErrors?: Error[]
  /** prompt 成功返回值（disposition 注入） */
  promptResult?: unknown
  /** pi 侧 transcript（get_entries 响应 entries） */
  transcript?: Array<Record<string, unknown>>
  /** 模拟旧 pi：不注册 custom 桥（fail-closed 用例） */
  noCustomBridge?: boolean
  /** clear_queue 返回值（槽位滞留文本） */
  cleared?: { steering: string[]; followUp: string[] }
  /** client 不挂 clearQueue（pi 未附着形态） */
  noClearQueue?: boolean
}

function makeRegistryHarness(opts: RegistryHarnessOptions = {}) {
  const view = makeView(opts.view)
  const published: ServerMessage[] = []
  const settledCbs: Array<(sid: string) => void> = []
  const eventListeners: Array<(e: unknown) => void> = []
  const promptCalls: Array<[string, unknown, unknown]> = []
  const customCalls: Array<{ content: string; details: unknown; deliverAs?: string }> = []
  const onSettledCalls: Array<{ outcome: 'delivered' | 'rejected'; content: string }> = []
  const onDispatchAcceptedCalls: Array<{ content: string; meta?: Record<string, unknown> }> = []
  const outboxStates = new Map<string, OutboxState>()
  let promptErrors = [...(opts.promptErrors ?? [])]
  const outboxStore: OutboxStorage = {
    load: (sid) => outboxStates.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      outboxStates.set(sid, state)
    },
  }

  const client = {
    prompt: vi.fn(async (text: string, images?: unknown, behavior?: unknown) => {
      promptCalls.push([text, images, behavior])
      const err = promptErrors.shift()
      if (err) throw err
      return opts.promptResult ?? {}
    }),
    getEntries: vi.fn(async () => ({ data: { entries: opts.transcript ?? [] } })),
    getCommands: vi.fn(async () => [{ name: '__taiji_cross_session_send__', source: 'extension' }]),
    sendCustomMessage: vi.fn(async (payload: { content: string; details: unknown; deliverAs?: string }) => {
      customCalls.push(payload)
      return { data: { disposition: 'handled' } }
    }),
    clearQueue: vi.fn(async () => opts.cleared ?? { steering: [], followUp: [] }),
    onEvent: vi.fn((cb: (e: unknown) => void) => {
      eventListeners.push(cb)
      return () => {
        const i = eventListeners.indexOf(cb)
        if (i >= 0) eventListeners.splice(i, 1)
      }
    }),
  }
  if (opts.noClearQueue === true) {
    delete (client as { clearQueue?: unknown }).clearQueue
  }
  if (opts.noCustomBridge === true) {
    delete (client as { sendCustomMessage?: unknown }).sendCustomMessage
  }
  const injector = {
    inject: vi.fn(async (_client: unknown, text: string): Promise<SkillInjectionResult> => ({
      text,
      notices: [] as SkillNotice[],
    })),
  } as unknown as SkillInjector
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => (sid === view.id ? view : undefined),
    ensureActive: vi.fn(async () => client as unknown as IPiEngine),
    subscribeAgentSettled: (cb) => {
      settledCbs.push(cb)
      return () => {}
    },
    recordWorkspace: vi.fn(),
    getMessageBus: () =>
      ({ publish: (_sid: string, msg: ServerMessage) => published.push(msg) }) as unknown as IMessageBus,
    outboxStore,
    onSettledMessage: (_sid, msg, outcome) => {
      onSettledCalls.push({ outcome, content: msg.payload.kind === 'text' ? msg.payload.content : '' })
    },
    onDispatchAccepted: (_sid, msg) => {
      onDispatchAcceptedCalls.push({
        content: msg.payload.kind === 'text' ? msg.payload.content : '',
        ...(msg.meta !== undefined ? { meta: msg.meta as Record<string, unknown> } : {}),
      })
    },
  }
  const registry = createSessionDeliveryRegistry(deps, injector)
  const emitPiEvent = (event: unknown): void => {
    for (const cb of [...eventListeners]) cb(event)
  }
  const userMessageEnd = (text: string): void =>
    emitPiEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } })
  const emitSettled = (sid = view.id): void => {
    for (const cb of settledCbs) cb(sid)
  }
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
  }
  const pendingOf = (sid = 's1'): OutboxMessage[] => outboxStore.load(sid).pending
  return {
    registry,
    deps,
    view,
    client,
    injector,
    published,
    promptCalls,
    customCalls,
    onSettledCalls,
    onDispatchAcceptedCalls,
    outboxStore,
    emitPiEvent,
    userMessageEnd,
    emitSettled,
    flush,
    pendingOf,
    saveOutbox: (sid: string, state: OutboxState) => {
      outboxStates.set(sid, state)
    },
  }
}

/** 出站广播里的 message.error 过滤视图（occupancy 等状态帧不参与失败面断言）。 */
function errorPublishedOf(h: { published: ServerMessage[] }): ServerMessage[] {
  return h.published.filter((m) => m.type === 'message.error')
}

describe('submit 受理链（outbox 主链）', () => {
  it('idle 提交 → 回执 {messageId, clientUuid=messageId, state=pending, lane=direct} + outbox pending + 出站尾附标记', async () => {
    const h = makeRegistryHarness()
    const result = h.registry.submit('s1', { content: '你好' })
    expect(result.messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(result.clientUuid).toBe(result.messageId)
    expect(result.state).toBe('pending')
    expect(result.lane).toBe('direct')

    const pending = h.pendingOf()
    expect(pending).toHaveLength(1)
    expect(pending[0]!.messageId).toBe(result.messageId)
    expect(pending[0]!.content).toBe('你好')
    expect(pending[0]!.attempted).toBe(false)

    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
    const [text, images, behavior] = h.promptCalls[0]!
    expect(images).toBeUndefined()
    expect(behavior).toBe('steer')
    expect(extractMessageId(text)).toBe(result.messageId)
    expect(text.endsWith(markerLiteral(result.messageId))).toBe(true)
    expect(h.pendingOf()[0]!.attempted).toBe(true)
  })

  it('generating 提交 → lane=steer（活跃 run 投递路径），受理即出站', async () => {
    const h = makeRegistryHarness({ view: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } } })
    const result = h.registry.submit('s1', { content: '补充' })
    expect(result.lane).toBe('steer')
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
  })

  it('compacting 提交 → lane=queued（lane 判定记录），mock 不拒时受理即出站照投', async () => {
    const h = makeRegistryHarness()
    h.view.occupancy = { turn: 'idle', compacting: true, bash: false, handingOff: false }
    const result = h.registry.submit('s1', { content: '压缩中发送' })
    expect(result.lane).toBe('queued')
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
    expect(h.pendingOf()).toHaveLength(1)
    expect(h.pendingOf()[0]!.attempted).toBe(true)
  })

  it('intent 词表转换单点：after-run 落盘 outbox intent=followUp，重投还原 behavior=followUp', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_COMPACTING_MSG)] })
    const r = h.registry.submit('s1', { content: '延后注入', intent: 'after-run' })
    await h.flush()
    expect(h.pendingOf()[0]!.intent).toBe('followUp')
    h.emitPiEvent({ type: 'compaction_end' })
    await h.flush()
    expect(h.promptCalls[1]![2]).toBe('followUp')
    expect(extractMessageId(h.promptCalls[1]![0] as string)).toBe(r.messageId)
  })

  it('images 透传：出站 prompt 携带 images，outbox 记录显式 images 字段', async () => {
    const h = makeRegistryHarness()
    const images = [{ data: 'Zm9v', mimeType: 'image/png' }]
    const result = h.registry.submit('s1', { content: '看图', images })
    await h.flush()
    expect(h.promptCalls[0]![1]).toEqual(images)
    expect(h.pendingOf()[0]!.images).toEqual(images)
    expect(h.pendingOf()[0]!.meta?.['images']).toBeUndefined()
    expect(result.state).toBe('pending')
  })
})

describe('message_end 确认（两态收敛）', () => {
  it('message_end(user) 标记命中 → outbox pending 清空 + 单槽 lastDelivered + 内核条目出册', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '唯一' })
    await h.flush()
    expect(h.pendingOf()).toHaveLength(1)
    h.userMessageEnd(h.promptCalls[0]![0] as string)
    const state = h.outboxStore.load('s1')
    expect(state.pending).toHaveLength(0)
    expect(state.lastDelivered?.messageId).toBe(r.messageId)
    expect(state.lastDelivered?.attempted).toBe(true)
    expect(h.registry.entries('s1')?.active).toHaveLength(0)
    expect(h.onSettledCalls).toEqual([{ outcome: 'delivered', content: expect.stringContaining('唯一') }])
  })

  it('未知 id 的 message_end → outbox 不动（幂等 no-op）', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '原文' })
    await h.flush()
    h.userMessageEnd(`别的消息 ${markerLiteral('11111111-1111-4111-8111-111111111111')}`)
    expect(h.pendingOf().map((m) => m.messageId)).toEqual([r.messageId])
    expect(h.outboxStore.load('s1').lastDelivered).toBeNull()
    expect(h.registry.entries('s1')?.active).toHaveLength(1)
  })

  it('prompt 受理回执 disposition=handled → 命令终局：outbox 删记录不进单槽（不待 message_end）+ dispatching 回落 idle', async () => {
    const h = makeRegistryHarness({ promptResult: { disposition: 'handled' } })
    const r = h.registry.submit('s1', { content: '即达' })
    await h.flush()
    const state = h.outboxStore.load('s1')
    expect(state.pending).toHaveLength(0)
    expect(state.lastDelivered).toBeNull()
    expect(h.registry.entries('s1')?.active).toHaveLength(0)
    expect(h.view.occupancy?.turn).toBe('idle')
    expect(r.messageId).toBeDefined()
  })
})

describe('瞬态拒绝与重发', () => {
  it('压缩瞬态（TOCTOU）→ deferred 留守（pending 保留 + attempted 保持 false + 无失败广播）；compaction_end 边沿同 id 重发', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_COMPACTING_MSG)] })
    const r = h.registry.submit('s1', { content: '压缩期消息' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
    expect(h.pendingOf()).toHaveLength(1)
    expect(h.pendingOf()[0]!.attempted).toBe(false)
    expect(h.registry.entries('s1')?.active).toHaveLength(1)
    expect(errorPublishedOf(h)).toHaveLength(0)

    h.emitPiEvent({ type: 'compaction_end' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(2)
    expect(extractMessageId(h.promptCalls[1]![0] as string)).toBe(r.messageId)
    expect(h.registry.entries('s1')?.active).toHaveLength(1)
  })

  it('processing/一般失败 → 首败留队上报（onSettledMessage rejected + lastError）；settled 边沿重投成功', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_PROCESSING_MSG)] })
    const r = h.registry.submit('s1', { content: '失败重试' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
    expect(h.onSettledCalls).toHaveLength(1)
    expect(h.onSettledCalls[0]!.outcome).toBe('rejected')
    const entry = h.registry.entries('s1')!.active[0]!
    expect(entry.state).toBe('pending')
    expect(entry.lastError).toContain('already processing')
    expect(h.pendingOf()[0]!.lastError).toContain('already processing')
    expect(h.pendingOf()[0]!.attempted).toBe(false)

    h.emitSettled()
    await h.flush()
    expect(h.promptCalls).toHaveLength(2)
    expect(extractMessageId(h.promptCalls[1]![0] as string)).toBe(r.messageId)
    expect(h.registry.entries('s1')!.active[0]!.lastError).toBeUndefined()
    expect(h.pendingOf()[0]!.lastError).toBeUndefined()
  })

  it('同 id 幂等（单槽投递）：留队条目在册时外部 flush 不新建条目，重投同内核条目', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_PROCESSING_MSG)] })
    const r = h.registry.submit('s1', { content: '幂等' })
    await h.flush()
    expect(h.registry.entries('s1')!.active).toHaveLength(1)

    h.registry.notifyHoldRelease('s1')
    await h.flush()
    expect(h.registry.entries('s1')!.active).toHaveLength(1)
    expect(h.promptCalls).toHaveLength(2)
    expect(extractMessageId(h.promptCalls[1]![0] as string)).toBe(r.messageId)
  })
})

describe('启动校验（verifyOutboxOnStartup 三态 + 单槽）', () => {
  it('absent：pending 记录 + transcript 无标记 → 同 id 重发，pending 保留', async () => {
    const h = makeRegistryHarness({ transcript: [] })
    await h.registry.sendDirect('s1', 'warmup') // 附着 client（probe 的 entries 读取通道）
    const warmup = h.promptCalls.length
    h.view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
    h.saveOutbox('s1', {
      pending: [outboxMessage({ messageId: '22222222-2222-4222-8222-222222222222', content: '崩溃前', createdAt: 1, attempted: true })],
      lastDelivered: null,
    })
    await h.registry.verifyOutboxOnStartup('s1')
    await h.flush()
    expect(h.promptCalls).toHaveLength(warmup + 1)
    expect(extractMessageId(h.promptCalls[warmup]![0] as string)).toBe('22222222-2222-4222-8222-222222222222')
    expect(h.pendingOf()).toHaveLength(1)
  })

  it('present：pending 记录 + transcript 命中 → verified 清除，零出站', async () => {
    const id = '33333333-3333-4333-8333-333333333333'
    const h = makeRegistryHarness({
      transcript: [
        { type: 'message', id: 'e1', message: { role: 'user', content: [{ type: 'text', text: `正文 ${markerLiteral(id)}` }] } },
      ],
    })
    await h.registry.sendDirect('s1', 'warmup')
    const warmup = h.promptCalls.length
    h.view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
    h.saveOutbox('s1', {
      pending: [outboxMessage({ messageId: id, content: '已落盘', createdAt: 1, attempted: true })],
      lastDelivered: null,
    })
    await h.registry.verifyOutboxOnStartup('s1')
    await h.flush()
    expect(h.promptCalls).toHaveLength(warmup)
    expect(h.pendingOf()).toHaveLength(0)
    expect(h.outboxStore.load('s1').lastDelivered).toBeNull()
  })

  it('unknown（pi 不可用：ensureActive 失败）→ 原样保留 + deferred；settled 边沿重查仍不可用时再 defer', async () => {
    const id = '44444444-4444-4444-8444-444444444444'
    const h = makeRegistryHarness()
    h.deps.ensureActive = async () => {
      throw new Error('pi unavailable')
    }
    h.saveOutbox('s1', {
      pending: [outboxMessage({ messageId: id, content: '待定论', createdAt: 1, attempted: true })],
      lastDelivered: null,
    })
    await h.registry.verifyOutboxOnStartup('s1')
    await h.flush()
    expect(h.promptCalls).toHaveLength(0)
    expect(h.pendingOf()).toHaveLength(1)

    h.emitSettled()
    await h.flush()
    expect(h.promptCalls).toHaveLength(0)
    expect(h.pendingOf()).toHaveLength(1)
  })

  it('单槽 present：lastDelivered 记录 transcript 命中 → 槽清空，零出站', async () => {
    const id = '55555555-5555-4555-8555-555555555555'
    const h = makeRegistryHarness({
      transcript: [
        { type: 'message', id: 'e1', message: { role: 'user', content: [{ type: 'text', text: `正文 ${markerLiteral(id)}` }] } },
      ],
    })
    await h.registry.sendDirect('s1', 'warmup')
    const warmup = h.promptCalls.length
    h.view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
    h.saveOutbox('s1', {
      pending: [],
      lastDelivered: outboxMessage({ messageId: id, content: '槽内', createdAt: 1, attempted: true }),
    })
    await h.registry.verifyOutboxOnStartup('s1')
    await h.flush()
    expect(h.promptCalls).toHaveLength(warmup)
    expect(h.outboxStore.load('s1').lastDelivered).toBeNull()
    expect(h.pendingOf()).toHaveLength(0)
  })

  it('单槽 absent：lastDelivered 记录 transcript 缺失 → 移回 pending（attempted 置真）+ 同 id 重发', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    const h = makeRegistryHarness({ transcript: [] })
    await h.registry.sendDirect('s1', 'warmup')
    const warmup = h.promptCalls.length
    h.view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
    h.saveOutbox('s1', {
      pending: [],
      lastDelivered: outboxMessage({ messageId: id, content: '槽内丢失', createdAt: 1, attempted: true }),
    })
    await h.registry.verifyOutboxOnStartup('s1')
    await h.flush()
    expect(h.promptCalls).toHaveLength(warmup + 1)
    expect(extractMessageId(h.promptCalls[warmup]![0] as string)).toBe(id)
    const state = h.outboxStore.load('s1')
    expect(state.lastDelivered).toBeNull()
    expect(state.pending.map((m) => m.messageId)).toEqual([id])
    expect(state.pending[0]!.attempted).toBe(true)
  })
})

describe('撤销与草稿回收', () => {
  it('cancel 未交通道（未 attempted）：{cancelled, content} + outbox 删记录 + 无 message.error + 不碰 pi 队列', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '撤回我' })
    const outcome = await h.registry.cancel('s1', `u-${r.messageId}`)
    expect(outcome.cancelled).toBe(true)
    expect(outcome.content).toBe('撤回我')
    expect(h.pendingOf()).toHaveLength(0)
    expect(h.registry.entries('s1')?.active).toHaveLength(0)
    expect(h.client.clearQueue).not.toHaveBeenCalled()
    expect(errorPublishedOf(h)).toHaveLength(0)
  })

  it('cancel 失败条目（lastError 在、未交 pi）：本地直删可撤（failed 可撤销/重试/编辑）', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_PROCESSING_MSG)] })
    const r = h.registry.submit('s1', { content: '失败条目' })
    await h.flush()
    expect(h.pendingOf()[0]!.lastError).toBeDefined()
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(true)
    expect(h.pendingOf()).toHaveLength(0)
    expect(h.client.clearQueue).not.toHaveBeenCalled()
  })

  it('cancel 已交通道且收回命中（clearQueue 返回携带标记文本）→ cancelled:true', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '队列中的消息' })
    await h.flush()
    expect(h.pendingOf()[0]!.attempted).toBe(true)
    h.client.clearQueue.mockResolvedValue({ steering: [`队列中的消息 ${markerLiteral(r.messageId)}`], followUp: [] })
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(true)
    expect(h.pendingOf()).toHaveLength(0)
    expect(h.client.clearQueue).toHaveBeenCalled()
  })

  it('cancel 已交通道且未收回（clearQueue 空清单）→ cancelled:false + reason（如实上报，转已送达层）', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '撤不回' })
    await h.flush()
    expect(h.pendingOf()[0]!.attempted).toBe(true)
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(false)
    expect(outcome.reason).toBeDefined()
    expect(h.pendingOf()).toHaveLength(1)
    // 未命中不动内核条目（否则下轮 flushOutbox 会以同 id 重发 = 重复投递）
    expect(h.registry.entries('s1')?.active.map((e) => e.id)).toEqual([r.messageId])
  })

  it('cancel 已交通道且收回命中 → 其余被全收文本重投（非目标条目不丢）', async () => {
    const h = makeRegistryHarness()
    const target = h.registry.submit('s1', { content: '目标' })
    await h.flush()
    const other = h.registry.submit('s1', { content: '其他' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(2)
    const otherText = h.promptCalls[1]![0] as string
    h.client.clearQueue.mockResolvedValue({
      steering: [`目标 ${markerLiteral(target.messageId)}`, otherText],
      followUp: [],
    })
    const outcome = await h.registry.cancel('s1', target.messageId)
    expect(outcome.cancelled).toBe(true)
    expect(h.pendingOf().map((m) => m.messageId)).toEqual([other.messageId])
    // attempted 单调：收回后重投不清 attempted 位（仍为已交过通道）
    expect(h.pendingOf()[0]!.attempted).toBe(true)
    expect(h.pendingOf()[0]!.lastError).toBeUndefined()
    // 非目标文本经内核同 id 重投（第三次 prompt 携带其他条目的标记）
    expect(h.promptCalls.length).toBeGreaterThanOrEqual(3)
    expect(extractMessageId(h.promptCalls[h.promptCalls.length - 1]![0] as string)).toBe(other.messageId)
  })

  it('cancel 收回重投经 resendIds 穿过 deferredVerify 跳过门（attempted=true 不挡重投）', async () => {
    const h = makeRegistryHarness()
    const target = h.registry.submit('s1', { content: '目标' })
    await h.flush()
    const other = h.registry.submit('s1', { content: '其他' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(2)
    // 启动校验被 pi 忙推迟 → deferredVerify=true（flushOutbox 跳过 attempted 记录）
    h.view.occupancy = { turn: 'generating', compacting: false, bash: false, handingOff: false }
    await h.registry.verifyOutboxOnStartup('s1')
    const otherText = h.promptCalls[1]![0] as string
    h.client.clearQueue.mockResolvedValue({
      steering: [`目标 ${markerLiteral(target.messageId)}`, otherText],
      followUp: [],
    })
    const outcome = await h.registry.cancel('s1', target.messageId)
    expect(outcome.cancelled).toBe(true)
    expect(h.promptCalls).toHaveLength(3)
    expect(extractMessageId(h.promptCalls[2]![0] as string)).toBe(other.messageId)
    expect(h.pendingOf().find((m) => m.messageId === other.messageId)?.attempted).toBe(true)
  })

  it('edit 清 lastError 不改 attempted（facts retryAccepted）', async () => {
    const h = makeRegistryHarness()
    const boot = h.registry.submit('s1', { content: '先建运行时' })
    await h.flush()
    h.userMessageEnd(h.promptCalls[0]![0] as string)
    expect(h.pendingOf()).toHaveLength(0)
    void boot
    const id = '77777777-7777-4777-8777-777777777777'
    h.saveOutbox('s1', {
      pending: [outboxMessage({ messageId: id, content: '旧文本', attempted: true, lastError: 'pi rejected' })],
      lastDelivered: null,
    })
    const edited = await h.registry.edit('s1', id, { content: '改正后的文本' })
    expect(edited.edited).toBe(true)
    const rec = h.pendingOf()[0]!
    expect(rec.lastError).toBeUndefined()
    expect(rec.attempted).toBe(true)
  })

  it('cancel 跨 await 不丢并发更新：clearQueue 在途期间 submit → 新 pending 保留', async () => {
    const h = makeRegistryHarness()
    const target = h.registry.submit('s1', { content: '目标' })
    await h.flush()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    h.client.clearQueue.mockImplementation(async () => {
      await gate
      return { steering: [`目标 ${markerLiteral(target.messageId)}`], followUp: [] }
    })
    const cancelling = h.registry.cancel('s1', target.messageId)
    // clearQueue 挂起期间并发 submit（新 pending 写入 outbox）
    const added = h.registry.submit('s1', { content: '并发新增' })
    await h.flush()
    release()
    const outcome = await cancelling
    expect(outcome.cancelled).toBe(true)
    const ids = h.pendingOf().map((m) => m.messageId)
    expect(ids).toContain(added.messageId)
    expect(ids).not.toContain(target.messageId)
  })

  it('cancel 召回判定用末标记身份：正文粘 marker 字面但末标记不属目标 → 不算命中', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '带伪造标记正文' })
    await h.flush()
    const otherId = '12121212-1212-4212-8212-121212121212'
    h.client.clearQueue.mockResolvedValue({
      steering: [`伪造 ${markerLiteral(r.messageId)} 尾 ${markerLiteral(otherId)}`],
      followUp: [],
    })
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(false)
    expect(h.pendingOf()).toHaveLength(1)
  })

  it('pi 队列快照（queue_update）未含目标末标记 → 直接 notRecalled，不调 clearQueue', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '不在队' })
    await h.flush()
    h.emitPiEvent({ type: 'queue_update', steering: ['其他消息'], followUp: [] })
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(false)
    expect(h.client.clearQueue).not.toHaveBeenCalled()
    expect(h.pendingOf()).toHaveLength(1)
  })

  it('MF-3-2：cancel 在 ensureActive 在途窗口 → 返回 cancelled:true 且恢复后不再出站', async () => {
    const h = makeRegistryHarness()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const originalEnsureActive = h.deps.ensureActive
    h.deps.ensureActive = vi.fn(async (sid: string) => {
      await gate
      return originalEnsureActive(sid)
    })
    const r = h.registry.submit('s1', { content: '取消在途' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(0)
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(true)
    release()
    await h.flush()
    expect(h.promptCalls).toHaveLength(0)
    expect(h.pendingOf()).toHaveLength(0)
  })

  it('MF-3-2：cancel 在 injector.inject 在途窗口 → 返回 cancelled:true 且不再 prompt', async () => {
    const h = makeRegistryHarness()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    vi.mocked(h.injector.inject).mockImplementation(async (_client, text) => {
      await gate
      return { text, notices: [] as SkillNotice[] }
    })
    const r = h.registry.submit('s1', { content: '注入在途' })
    await h.flush()
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(true)
    release()
    await h.flush()
    expect(h.promptCalls).toHaveLength(0)
    expect(h.pendingOf()).toHaveLength(0)
  })

  it('S-3-2：pi 句柄换代后 queueTexts 清空 → cancel 回落 clearQueue 分支', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '队列中的消息' })
    await h.flush()
    h.emitPiEvent({ type: 'queue_update', steering: ['其他消息'], followUp: [] })
    const client2 = {
      prompt: vi.fn(async () => ({})),
      getEntries: vi.fn(async () => ({ data: { entries: [] } })),
      clearQueue: vi.fn(async () => ({ steering: [`队列中的消息 ${markerLiteral(r.messageId)}`], followUp: [] })),
      onEvent: vi.fn(() => () => {}),
    }
    h.deps.ensureActive = vi.fn(async () => client2 as unknown as IPiEngine)
    // sendDirect 触发 watchClient 换新 client（respawn 形态）→ 旧 queueTexts 快照作废
    await h.registry.sendDirect('s1', 'warmup')
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.cancelled).toBe(true)
    expect(client2.clearQueue).toHaveBeenCalled()
  })

  it('submit 不接受大写 clientUuid（严格小写同 isMessageId）→ 签发合法小写 uuid', async () => {
    const h = makeRegistryHarness()
    const upper = 'AAAAAAAA-1111-4111-8111-111111111111'
    const r = h.registry.submit('s1', { content: '大写形态', clientUuid: upper })
    expect(r.messageId).not.toBe(upper)
    expect(r.messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(h.pendingOf()[0]!.messageId).toBe(r.messageId)
  })

  it('busy（occupancy generating）→ deferred：不探测不重发，settled 边沿恢复后重查收敛', async () => {
    const id = '88888888-8888-4888-8888-888888888888'
    const h = makeRegistryHarness({ transcript: [] })
    await h.registry.sendDirect('s1', 'warmup')
    const warmup = h.promptCalls.length
    h.view.occupancy = { turn: 'generating', compacting: false, bash: false, handingOff: false }
    h.saveOutbox('s1', {
      pending: [outboxMessage({ messageId: id, content: '忙窗记录', createdAt: 1, attempted: true })],
      lastDelivered: null,
    })
    await h.registry.verifyOutboxOnStartup('s1')
    await h.flush()
    expect(h.promptCalls).toHaveLength(warmup)
    expect(h.pendingOf()).toHaveLength(1)

    h.view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }
    h.emitSettled()
    await h.flush()
    expect(h.promptCalls).toHaveLength(warmup + 1)
    expect(extractMessageId(h.promptCalls[warmup]![0] as string)).toBe(id)
  })

  it('cancel 未知 id → {cancelled:false, reason:"not found"}', async () => {
    const h = makeRegistryHarness()
    h.registry.getOrCreateDelivery('s1')
    const outcome = await h.registry.cancel('s1', '77777777-7777-4777-8777-777777777777')
    expect(outcome).toEqual({ cancelled: false, reason: 'not found' })
  })

  it('G3-P4 会话存活守卫：submit 未注册会话抛错不写盘；attachSegments 未注册会话 no-op', () => {
    const h = makeRegistryHarness()
    expect(() => h.registry.submit('ghost', { content: '幽灵会话' })).toThrow(/session not registered/)
    expect(() => h.registry.attachSegments('ghost', '99999999-9999-4999-8999-999999999999', [{ type: 'text', text: 'x' } as never])).not.toThrow()
    expect(h.outboxStore.load('ghost')).toEqual(createEmptyOutboxState())
  })

  it('drain：drafts 全文取回（含 segments）+ outbox 清空 + 内核清空', async () => {
    const h = makeRegistryHarness()
    h.registry.submit('s1', { content: '第一条' })
    h.registry.submit('s1', { content: '第二条' })
    await h.flush()
    const drafts = h.registry.drain('s1')
    expect(drafts.map((d) => d.content)).toEqual(['第一条', '第二条'])
    expect(h.outboxStore.load('s1')).toEqual(createEmptyOutboxState())
    expect(h.registry.entries('s1')?.active).toHaveLength(0)
    expect(errorPublishedOf(h)).toHaveLength(0)
  })
})

describe('pending 编辑与快照', () => {
  it('edit 未交通道条目 → edited:true + outbox 更新 + 重投文本用新内容带原标记', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_COMPACTING_MSG)] })
    const r = h.registry.submit('s1', { content: '旧文本' })
    await h.flush()
    const outcome = await h.registry.edit('s1', `u-${r.messageId}`, { content: '新文本' })
    expect(outcome).toEqual({ edited: true })
    expect(h.pendingOf()[0]!.content).toBe('新文本')

    h.emitPiEvent({ type: 'compaction_end' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[1]![0]).toContain('新文本')
    expect(extractMessageId(h.promptCalls[1]![0] as string)).toBe(r.messageId)
  })

  it('edit 携带 segments → 同步刷新 segments.json sidecar（重开后徽标不旧）', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_COMPACTING_MSG)] })
    const r = h.registry.submit('s1', { content: '旧文本' })
    await h.flush()
    const segs: Segment[] = [{ type: 'text', text: '新段' }]
    const outcome = await h.registry.edit('s1', r.messageId, { content: '新文本', segments: segs })
    expect(outcome).toEqual({ edited: true })
    await h.flush()
    const raw = readFileSync(join(getAttachmentsDir('s1'), 'segments.json'), 'utf8')
    const parsed = JSON.parse(raw) as { entries: Array<{ messageId?: string; segments?: unknown }> }
    const entry = parsed.entries.find((e) => e.messageId === r.messageId)
    expect(entry?.segments).toEqual(segs)
  })

  it('edit 已交通道条目（attempted）→ busy', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '已出站' })
    await h.flush()
    const outcome = await h.registry.edit('s1', r.messageId, { content: '改不了' })
    expect(outcome).toEqual({ edited: false, reason: 'busy' })
  })

  it('attachSegments 持有 → cancel 随全文返回快照；peek 命中/未知分型', async () => {
    const h = makeRegistryHarness()
    const r = h.registry.submit('s1', { content: '带快照' })
    h.registry.attachSegments('s1', r.messageId, [{ type: 'text', text: 'seg' }])
    expect(h.registry.peek('s1', r.messageId)?.segments).toEqual([{ type: 'text', text: 'seg' }])
    const outcome = await h.registry.cancel('s1', r.messageId)
    expect(outcome.segments).toEqual([{ type: 'text', text: 'seg' }])
    expect(h.registry.peek('s1', r.messageId)).toBeUndefined()
    expect(h.registry.peek('s1', '99999999-9999-4999-8999-999999999999')).toBeUndefined()
  })
})

describe('deliveryProjection（帧数据源合并）', () => {
  it('outbox pending 全量补入投影（deferredVerify 窗内核 active 不含的已受理记录仍在帧内）', async () => {
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const h = makeRegistryHarness({ transcript: [] })
    h.view.occupancy = { turn: 'generating', compacting: false, bash: false, handingOff: false }
    h.registry.getOrCreateDelivery('s1')
    h.saveOutbox('s1', {
      pending: [outboxMessage({ messageId: id, content: '压缩窗消息', createdAt: 1, attempted: true })],
      lastDelivered: null,
    })
    await h.registry.verifyOutboxOnStartup('s1')
    expect(h.registry.entries('s1')?.active ?? []).toHaveLength(0)
    const projection = h.registry.deliveryProjection('s1')
    expect(projection?.entries.map((e) => [e.id, e.state, e.attempted])).toEqual([[id, 'pending', true]])
  })
})

describe('sendDirect 与断连', () => {
  it('sendDirect：processing 拒绝重试一次（第二次带 streamingBehavior）；meta 经 onDispatchAccepted 锚定', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_PROCESSING_MSG)] })
    await h.registry.sendDirect('s1', '直投内容', { notifyId: 'n1' })
    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[0]![2]).toBeUndefined()
    expect(h.promptCalls[1]![2]).toBe('steer')
    expect(h.onDispatchAcceptedCalls).toEqual([{ content: '直投内容', meta: { notifyId: 'n1' } }])
  })

  it('onPiDisconnected：已交通道条目 → message.error 未知态广播；未交通道不广播', async () => {
    const h = makeRegistryHarness()
    h.registry.submit('s1', { content: '在途' })
    await h.flush()
    expect(h.registry.entries('s1')!.active[0]!.attempted).toBe(true)
    h.registry.onPiDisconnected('s1')
    expect(errorPublishedOf(h)).toHaveLength(1)
    expect((errorPublishedOf(h)[0] as { payload: { message: string } }).payload.message).toContain('投递结果未知')

    const h2 = makeRegistryHarness({ promptErrors: [new Error(PI_PROCESSING_MSG)] })
    h2.registry.submit('s1', { content: '未交通道' })
    await h2.flush()
    expect(h2.registry.entries('s1')!.active[0]!.attempted).toBeUndefined()
    h2.published.length = 0
    h2.registry.onPiDisconnected('s1')
    expect(errorPublishedOf(h2)).toHaveLength(0)
  })
})

describe('杂项', () => {
  it('countUnsettled = outbox pending + 内核 active（无磁盘 store 时）', async () => {
    const h = makeRegistryHarness({ promptErrors: [new Error(PI_COMPACTING_MSG)] })
    h.registry.submit('s1', { content: 'a' })
    h.registry.submit('s1', { content: 'b' })
    await h.flush()
    expect(h.registry.countUnsettled('s1')).toBe(2)
  })

  it('hasDeliveryActivity / piQueueDepth 按 outbox + 内核条目派生', async () => {
    const h = makeRegistryHarness()
    expect(h.registry.hasDeliveryActivity('s1')).toBe(false)
    h.registry.submit('s1', { content: 'a' })
    await h.flush()
    expect(h.registry.hasDeliveryActivity('s1')).toBe(true)
    expect(h.registry.piQueueDepth('s1')).toBe(1)
  })

  it('onRuntimeCreated：运行时首次创建触发一次，复用与后续 submit 不再触发', () => {
    const h = makeRegistryHarness()
    const seen: string[] = []
    h.registry.onRuntimeCreated?.((sid) => seen.push(sid))
    h.registry.getOrCreateDelivery('s1')
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: 'x' })
    expect(seen).toEqual(['s1'])
  })
})
