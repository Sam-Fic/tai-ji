/**
 * message_manage 撤回/编辑统一编排单测（unified-delivery-semantics v13.1 E 档，波 6）：
 *
 * A 组 registry 层（真 registry + 内存 store 替身 + 内存 client 替身）：
 * - locateEntry 解析顺序 entryId → deliveryId → content；landed 判据 = transcript 精确
 *   匹配（details.deliveryId / 裸标记尾锚）；pending 判据 = 投递记录命中且无终局行；
 *   content 只作 pending 键；transcript 读失败抛 DeliveryTranscriptReadError
 * - revokeQueued：内核排队撤销 + 耐久 discard 行；重启形态（记录在盘、内核条目缺席）
 *   磁盘层撤销；content 剥出站裸标记
 * - editQueued：同 id 耐久覆盖（meta.rev 递增）；重启形态磁盘层覆盖；二次编辑 rev 累加
 * - 编辑耐久化（E 档硬约束 2）：delivery.edit 对 queued 条目的磁盘记录同 id 覆盖
 *
 * B 组 MessageManageService 回执映射（deps 全 mock）：
 * - api §2 回执表逐形态（pending revoked/edited、landed revoked/edited）
 * - 六码映射（busy / no-target / not-user-message / nav-failed / pi-reclaimed /
 *   content-blocked；workflow-running 折叠 busy；extension-missing → unsupported）
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/message-manage-service.test.ts
 */

import type { SyncOutboxStorage } from '../outbox-store.js'
import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'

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


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSessionDeliveryRegistry, DeliveryLocateAmbiguousError, DeliveryTranscriptReadError } from '../session-delivery-registry.js'
import type { DeliveryStore, DeliveryStoreRecord } from '@zhushanwen/session-delivery'
import { markerLiteral } from '@taiji/shared'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import type { SkillInjector } from '../skill-injector.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import { createMessageManageService } from '../message-manage-service.js'
import type { MessageManageServiceDeps } from '../message-manage-service.js'
import type { SessionDeliveryRegistry } from '../session-delivery-registry.js'
import type { EditResendOutcome } from '../edit-resend-orchestrator.js'
import type { SessionRevokeMessageReply } from '@taiji/shared'



const A = 'u-9c1e2b3a-1111-4222-8333-444455556666'
const B = 'u-9c1e2b3a-1111-4222-8333-444455556667'
const bare = (id: string): string => id.replace(/^u-/, '')

/** DeliveryStore 端口的内存替身（折叠语义与 disk-store 同构；零 fs——单测只测 mock）。 */
function makeMemStore(): DeliveryStore & { lines: Array<Record<string, unknown>> } {
  const records = new Map<string, DeliveryStoreRecord>()
  const terminal = new Set<string>()
  const ok = new Set<string>()
  const lines: Array<Record<string, unknown>> = []
  return {
    lines,
    persist(record: DeliveryStoreRecord): void {
      records.set(record.id, record)
      lines.push({ t: 'record', r: record })
    },
    ack(id: string): void {
      terminal.add(id)
      lines.push({ t: 'settled', id, at: 0 })
    },
    discard(id: string): void {
      records.delete(id)
      terminal.add(id)
      lines.push({ t: 'discard', id, at: 0 })
    },
    loadUndelivered() {
      return [...records.values()].filter((r) => !terminal.has(r.id))
    },
    loadTerminalIds() {
      return [...terminal]
    },
    hasTerminal(id: string): boolean {
      return terminal.has(id)
    },
    loadAll() {
      return { records: [...records.values()], okIds: [...ok], corruptLines: 0 }
    },
    markOk(id: string): void {
      ok.add(id)
      lines.push({ t: 'ok', id, at: 0 })
    },
  } as never
}

interface HarnessOptions { // oe-exempt:20261209:test:测试 harness 参数包（单文件局部，非架构契约）
  entries?: unknown[]
  /** 预置磁盘记录（重启形态：记录在盘、内核条目缺席）。 */
  seedRecords?: DeliveryStoreRecord[]
  /** 共享 store 实例（跨 registry 断言磁盘折叠状态）。 */
  store?: ReturnType<typeof makeMemStore>
  compacting?: boolean
}

function makeHarness(opts: HarnessOptions = {}) {
  const view = {
    id: 's1',
    cwd: '/test/workspace',
    lastActiveAt: 1_000,
    occupancy: { turn: 'idle' as string, compacting: opts.compacting === true, bash: false, handingOff: false },
  } as unknown as IManagedSessionView
  const promptCalls: string[] = []
  const client = {
    prompt: vi.fn(async (...args: unknown[]) => {
      promptCalls.push(String(args[0]))
      return {} as never
    }),
    getCommands: vi.fn(async () => [] as never),
    getEntries: vi.fn(async () => ({ data: { entries: opts.entries ?? [] } }) as never),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] }) as never),
    onEvent: vi.fn(() => () => {}),
  }
  const store = opts.store ?? makeMemStore()
  for (const record of opts.seedRecords ?? []) store.persist(record)
  const injector = { inject: vi.fn(async (_c: unknown, text: string) => ({ text, notices: [] })) } as unknown as SkillInjector
  /** ensureActive 前置挂起闸（C01-2 ensureActive 往返窗竞态用；null = 直通）。 */
  const ensureGate = { gate: null as null | (() => Promise<void>) }
  const outboxStore = memOutboxStore()
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === 's1' ? view : undefined),
      ensureActive: async () => {
        if (ensureGate.gate) await ensureGate.gate()
        return client as unknown as IPiEngine
      },
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => ({ publish: vi.fn() } as unknown as IMessageBus),
      outboxStore,
      createDeliveryStore: () => store as never,
    },
    injector,
  )
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 80; i += 1) await Promise.resolve()
  }
  return { registry, client, view, store, promptCalls, flush, ensureGate, outboxStore }
}

/** 宏任务推进（waitDeliverable 释放边沿的 holdEdgeTick = setTimeout(0)——微任务 flush 不跨）。 */
async function settleMacrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0))
}

/** 投递承诺记录构造（文本通道受理形态：payload.content 尾附裸标记）。 */
function outboxRecord(messageId: string, content: string, extra: Partial<Parameters<ReturnType<typeof memOutboxStore>['save']>[1]['pending'][number]> = {}): OutboxState['pending'][number] {
  return {
    messageId,
    content,
    intent: 'steer',
    createdAt: Date.now(),
    attempted: false,
    ...extra,
  }
}

/** 磁盘投递记录构造（countUnsettled 的只读兼容面种子；文本通道受理形态）。 */
function diskRecord(id: string, content: string): DeliveryStoreRecord {
  return {
    id,
    lane: 'direct',
    payload: { kind: 'text', content: `${content}\n${markerLiteral(bare(id))}` },
    intent: 'interrupt-at-turn-boundary',
    recordedAt: Date.now(),
    receiptAnchor: 'marker',
  }
}

/** transcript user entry（registry locate 的裸标记尾锚判定形态）。 */
function userEntry(id: string, text: string, entryId = 'aaaaaaaa'): unknown {
  return { id: entryId, type: 'message', message: { role: 'user', content: text } }
}

/** transcript custom_message entry（跨会话通道 landed 命中形态）。 */
function customEntry(entryId: string, deliveryId: string): unknown {
  return {
    id: entryId,
    type: 'custom_message',
    customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
    details: { schemaVersion: 1, kind: 'agent-cross-session-send', sourceSessionId: 'parent', deliveryId },
    content: `cross-send ${deliveryId}`,
  }
}

describe('A 组：registry.locateEntry / revokeQueued / editQueued（outbox 契约）', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** 附着 transcript 读取通道（rt.client 才可读 get_entries）：warmup 出站一次。 */
  async function attachClient(h: ReturnType<typeof makeHarness>): Promise<void> {
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: 'warmup' })
    await h.flush()
  }

  it('locateEntry：entryId 直查命中 landed（role/content 随行）', async () => {
    const h = makeHarness({ entries: [userEntry(A, '你好\n<--marker-->')] })
    await attachClient(h)
    const hit = await h.registry.locateEntry('s1', { entryId: 'aaaaaaaa' })
    expect(hit).toEqual({ layer: 'landed', entryId: 'aaaaaaaa', content: '你好\n<--marker-->', role: 'user' })
    h.registry.dispose('s1')
  })

  it('locateEntry：deliveryId 双通道精确匹配——custom_message details 与 user entry 裸标记尾锚', async () => {
    const h = makeHarness({ entries: [customEntry('bbbbbbbb', bare(A)), userEntry(B, `正文 ${markerLiteral(bare(B))}`, 'cccccccc')] })
    await attachClient(h)
    const viaDetails = await h.registry.locateEntry('s1', { deliveryId: A })
    expect(viaDetails).toEqual({ layer: 'landed', entryId: 'bbbbbbbb', content: `cross-send ${bare(A)}` })
    const viaMarker = await h.registry.locateEntry('s1', { deliveryId: B })
    expect(viaMarker?.layer).toBe('landed')
    if (viaMarker?.layer === 'landed') {
      expect(viaMarker.entryId).toBe('cccccccc')
      expect(viaMarker.role).toBe('user')
    }
    h.registry.dispose('s1')
  })

  it('locateEntry：deliveryId transcript miss + outbox pending 命中 → pending；无记录 → null', async () => {
    const h = makeHarness({})
    await attachClient(h)
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '排队正文')], lastDelivered: null })
    const pending = await h.registry.locateEntry('s1', { deliveryId: `u-${id}` })
    expect(pending).toEqual({ layer: 'pending', deliveryId: id, content: '排队正文' })

    expect(await h.registry.locateEntry('s1', { deliveryId: 'u-00000000-0000-4000-8000-000000000000' })).toBeNull()
    h.registry.dispose('s1')
  })

  it('locateEntry：content 只作 pending 键（命中 outbox 排队承诺；transcript 命中不改变判定）', async () => {
    const h = makeHarness({ entries: [userEntry(A, '独 特 正 文 已落记录', 'dddddddd')] })
    await attachClient(h)
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '独 特 正 文')], lastDelivered: null })
    const hit = await h.registry.locateEntry('s1', { content: '独 特 正 文' })
    expect(hit).toEqual({ layer: 'pending', deliveryId: id, content: '独 特 正 文' })
    h.registry.dispose('s1')
  })

  it('[C09-1] locateEntry：content 多条命中 → DeliveryLocateAmbiguousError（携带全部命中 id，拒绝默选）', async () => {
    const h = makeHarness({})
    await attachClient(h)
    const idA = '9c1e2b3a-1111-4222-8333-444455556666'
    const idB = '9c1e2b3a-1111-4222-8333-444455556667'
    h.outboxStore.save('s1', {
      pending: [outboxRecord(idA, 'deploy note: password="one"'), outboxRecord(idB, 'deploy note: password="two"')],
      lastDelivered: null,
    })
    const err = await h.registry.locateEntry('s1', { content: 'password=' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DeliveryLocateAmbiguousError)
    expect((err as DeliveryLocateAmbiguousError).matchedIds.sort()).toEqual([idA, idB].sort())
    const single = await h.registry.locateEntry('s1', { content: 'password="two"' })
    expect(single).toEqual({ layer: 'pending', deliveryId: idB, content: 'deploy note: password="two"' })
    h.registry.dispose('s1')
  })

  it('locateEntry：解析顺序 entryId → deliveryId（entryId miss 跌落 deliveryId）', async () => {
    const h = makeHarness({ entries: [userEntry(A, '别的条目', 'eeeeeeee')] })
    await attachClient(h)
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '排队正文')], lastDelivered: null })
    const hit = await h.registry.locateEntry('s1', { entryId: 'missing-id', deliveryId: `u-${id}` })
    expect(hit?.layer).toBe('pending')
    h.registry.dispose('s1')
  })

  it('locateEntry：transcript 读失败抛 DeliveryTranscriptReadError；无运行时返回 null', async () => {
    const h = makeHarness({})
    h.registry.getOrCreateDelivery('s1')
    h.client.getEntries = vi.fn(async () => {
      throw new Error('EACCES')
    })
    await expect(h.registry.locateEntry('s1', { entryId: 'aaaaaaaa' })).rejects.toBeInstanceOf(DeliveryTranscriptReadError)
    expect(await h.registry.locateEntry('no-runtime', { entryId: 'aaaaaaaa' })).toBeNull()
    h.registry.dispose('s1')
  })

  it('revokeQueued：outbox pending 撤销 + content 剥标记 + clearQueue 尽力收回', async () => {
    const h = makeHarness({ compacting: true })
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: '要撤回的正文', clientUuid: A })
    await h.flush()
    const id = h.outboxStore.load('s1').pending.find((m) => m.content === '要撤回的正文')?.messageId
    expect(id).toBeDefined()
    // 已交通道（attempted）撤销的事实凭据：clearQueue 返回携带标记的原文 = pi 确认出队
    h.client.clearQueue.mockResolvedValue({ steering: [`要撤回的正文 ${markerLiteral(id!)}`], followUp: [] } as never)

    const outcome = await h.registry.revokeQueued('s1', `u-${id}`)
    expect(outcome).toEqual({ revoked: true, content: '要撤回的正文' })
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    expect(h.registry.entries('s1')?.active ?? []).toHaveLength(0) // 内核条目离场
    expect(h.client.clearQueue).toHaveBeenCalled()
    h.registry.dispose('s1')
  })

  it('revokeQueued：重启形态（outbox 在盘、内核条目缺席）本地撤销', async () => {
    const h = makeHarness({})
    h.registry.getOrCreateDelivery('s1')
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '崩溃前排队的正文')], lastDelivered: null })
    const outcome = await h.registry.revokeQueued('s1', `u-${id}`)
    expect(outcome).toEqual({ revoked: true, content: '崩溃前排队的正文' })
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    h.registry.dispose('s1')
  })

  it('editQueued：outbox 同 id 原位覆盖 + 释放后出站新文本', async () => {
    const h = makeHarness({})
    h.registry.getOrCreateDelivery('s1')
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '旧文本')], lastDelivered: null })
    const first = await h.registry.editQueued('s1', `u-${id}`, '新文本一')
    expect(first).toEqual({ edited: true })
    expect(h.outboxStore.load('s1').pending[0]?.content).toBe('新文本一')

    await h.registry.notifyHoldRelease('s1')
    await h.flush()
    expect(h.promptCalls.some((t) => t.includes('新文本一'))).toBe(true)
    expect(h.promptCalls.some((t) => t.includes('旧文本'))).toBe(false)
    h.registry.dispose('s1')
  })

  it('编辑耐久化（delivery.edit 既有入口同步受益）：queued 编辑后 outbox 记录换新', async () => {
    const h = makeHarness({})
    h.registry.getOrCreateDelivery('s1')
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, 'RPC 编辑前')], lastDelivered: null })
    const edited = await h.registry.edit('s1', `u-${id}`, { content: 'RPC 编辑后' })
    expect(edited).toEqual({ edited: true })
    expect(h.outboxStore.load('s1').pending[0]?.content).toBe('RPC 编辑后')
    h.registry.dispose('s1')
  })

  it('终局守卫：非 pending id 不可覆盖/撤销（not-found）', async () => {
    const h = makeHarness({})
    h.registry.getOrCreateDelivery('s1')
    expect(await h.registry.editQueued('s1', 'u-00000000-0000-4000-8000-000000000000', '不应生效')).toEqual({ edited: false, reason: 'not-found' })
    expect(await h.registry.revokeQueued('s1', 'u-00000000-0000-4000-8000-000000000000')).toEqual({ revoked: false })
    h.registry.dispose('s1')
  })
})

/** MessageManageService 的 deps 全 mock（B 组：回执映射为被测主体）。 */
function makeServiceHarness(overrides: Partial<MessageManageServiceDeps> = {}) {
  const locateEntry = vi.fn()
  const revokeQueued = vi.fn()
  const editQueued = vi.fn()
  const registry = {
    locateEntry,
    revokeQueued,
    editQueued,
  } as unknown as SessionDeliveryRegistry
  const revokeMessage = vi.fn()
  const editAndResend = vi.fn()
  const deps: MessageManageServiceDeps = {
    registry: () => registry,
    revokeMessage: revokeMessage as unknown as MessageManageServiceDeps['revokeMessage'],
    editAndResend: editAndResend as unknown as MessageManageServiceDeps['editAndResend'],
    ...overrides,
  }
  return { service: createMessageManageService(deps), registry, locateEntry, revokeQueued, editQueued, revokeMessage, editAndResend }
}

describe('B 组：MessageManageService 回执映射（api §2 表）', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // [F2/E1] edit 空正文前置拒绝（先于定位、零副作用）：缺省/空串若放行会静默抹掉
  // 目标消息（pending 覆盖空承诺 / landed 回退后重发空稿）。
  it('[F2/E1] edit 无 content → {revoked:false, error:"content-blocked"}，定位零副作用', async () => {
    const h = makeServiceHarness()
    const reply = await h.service.manageMessage('t1', { action: 'edit', entryId: 'aaaaaaaa' })
    expect(reply).toEqual({ revoked: false, error: 'content-blocked' })
    expect(h.locateEntry).not.toHaveBeenCalled()
    expect(h.revokeMessage).not.toHaveBeenCalled()
    expect(h.editAndResend).not.toHaveBeenCalled()
  })

  it('[F2/E1] edit content 空串 → {revoked:false, error:"content-blocked"}，定位零副作用', async () => {
    const h = makeServiceHarness()
    const reply = await h.service.manageMessage('t1', { action: 'edit', deliveryId: A, content: '' })
    expect(reply).toEqual({ revoked: false, error: 'content-blocked' })
    expect(h.locateEntry).not.toHaveBeenCalled()
  })

  it('pending revoke 回执：{action:"revoked", layer:"pending", revoked:true, content}', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'pending', deliveryId: A, content: '排队正文\n<--m-->' })
    h.revokeQueued.mockResolvedValue({ revoked: true, content: '排队正文' })
    const reply = await h.service.manageMessage('t1', { action: 'revoke', deliveryId: A })
    expect(reply).toEqual({ action: 'revoked', layer: 'pending', revoked: true, content: '排队正文' })
    expect(h.revokeQueued).toHaveBeenCalledWith('t1', A)
  })

  it('pending edit 回执：{action:"edited", layer:"pending"}（meta.rev 已随内核删除，回执不携 rev）', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'pending', deliveryId: A, content: '旧\n<--m-->' })
    h.editQueued.mockResolvedValue({ edited: true, rev: 1 })
    const reply = await h.service.manageMessage('t1', { action: 'edit', deliveryId: A, content: '新正文' })
    expect(reply).toEqual({ action: 'edited', layer: 'pending' })
    expect(h.editQueued).toHaveBeenCalledWith('t1', A, '新正文')
  })

  it('pending revoke 竞态（撤销失败 + 重定位 landed）落 landed 层', async () => {
    const h = makeServiceHarness()
    h.locateEntry
      .mockResolvedValueOnce({ layer: 'pending', deliveryId: A, content: 'x' })
      .mockResolvedValueOnce({ layer: 'landed', entryId: 'aaaaaaaa', content: '已落原文', role: 'user' })
    h.revokeQueued.mockResolvedValue({ revoked: false })
    h.revokeMessage.mockResolvedValue({ sessionId: 't1', revoked: true, content: '已落原文' })
    const reply = await h.service.manageMessage('t1', { action: 'revoke', deliveryId: A })
    expect(reply).toEqual({ action: 'revoked', layer: 'landed', revoked: true, content: '已落原文' })
    expect(h.revokeMessage).toHaveBeenCalledWith('t1', 'aaaaaaaa')
  })

  it('landed revoke 回执与 session.revokeMessage 同形；六码映射逐一核对', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'landed', entryId: 'aaaaaaaa', content: '原文', role: 'user' })

    h.revokeMessage.mockResolvedValue({ sessionId: 't1', revoked: true, content: '原文' })
    expect(await h.service.manageMessage('t1', { action: 'revoke', entryId: 'aaaaaaaa' })).toEqual({
      action: 'revoked',
      layer: 'landed',
      revoked: true,
      content: '原文',
    })

    // busy 与 workflow-running（E 档硬约束 1 折叠）→ busy
    for (const code of ['busy', 'workflow-running'] as const) {
      h.revokeMessage.mockResolvedValue({ sessionId: 't1', revoked: false, error: code })
      expect(await h.service.manageMessage('t1', { action: 'revoke', entryId: 'aaaaaaaa' })).toEqual({ revoked: false, error: 'busy' })
    }
    // no-mapping → no-target；nav-failed / pi-reclaimed 同形
    h.revokeMessage.mockResolvedValue({ sessionId: 't1', revoked: false, error: 'no-mapping' })
    expect(await h.service.manageMessage('t1', { action: 'revoke', entryId: 'aaaaaaaa' })).toEqual({ revoked: false, error: 'no-target' })
    h.revokeMessage.mockResolvedValue({ sessionId: 't1', revoked: false, error: 'nav-failed' })
    expect(await h.service.manageMessage('t1', { action: 'revoke', entryId: 'aaaaaaaa' })).toEqual({ revoked: false, error: 'nav-failed' })
    h.revokeMessage.mockResolvedValue({ sessionId: 't1', revoked: false, error: 'pi-reclaimed' })
    expect(await h.service.manageMessage('t1', { action: 'revoke', entryId: 'aaaaaaaa' })).toEqual({ revoked: false, error: 'pi-reclaimed' })
  })

  it('能力声明制：extension-missing → {unsupported:"tree-navigation"}，不假装成功', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'landed', entryId: 'aaaaaaaa', content: '原文', role: 'user' })
    h.revokeMessage.mockResolvedValue({ sessionId: 't1', revoked: false, error: 'extension-missing' })
    const reply = await h.service.manageMessage('t1', { action: 'revoke', entryId: 'aaaaaaaa' })
    expect(reply).toEqual({ unsupported: 'tree-navigation' })
    expect(h.revokeMessage).toHaveBeenCalledTimes(1) // 不降级追加忽略句（无第二次投递）
  })

  it('landed edit：user 条目 → {action:"edited", layer:"landed", revoked:true, content}；非 user → not-user-message', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'landed', entryId: 'aaaaaaaa', content: '原 user 原文', role: 'user' })
    h.editAndResend.mockResolvedValue({ ok: true, receipt: { clientUuid: 'u-new', state: 'queued', lane: 'direct' } })
    expect(await h.service.manageMessage('t1', { action: 'edit', entryId: 'aaaaaaaa', content: '编辑稿' })).toEqual({
      action: 'edited',
      layer: 'landed',
      revoked: true,
      content: '原 user 原文',
    })
    const clientUuid = h.editAndResend.mock.calls[0]?.[3] as string
    expect(clientUuid).toMatch(/^u-[0-9a-f-]{36}$/) // 重发用新 deliveryId（E 档硬约束 3）

    h.locateEntry.mockResolvedValue({ layer: 'landed', entryId: 'bbbbbbbb', content: 'assistant 条目', role: 'assistant' })
    expect(await h.service.manageMessage('t1', { action: 'edit', entryId: 'bbbbbbbb', content: 'x' })).toEqual({
      revoked: false,
      error: 'not-user-message',
    })
    expect(h.editAndResend).toHaveBeenCalledTimes(1) // role 门 fail-fast，不触编排

    // custom_message landed（role 缺席）同样不可编辑
    h.locateEntry.mockResolvedValue({ layer: 'landed', entryId: 'cccccccc', content: 'cross', role: undefined })
    expect(await h.service.manageMessage('t1', { action: 'edit', entryId: 'cccccccc', content: 'x' })).toEqual({
      revoked: false,
      error: 'not-user-message',
    })
  })

  it('landed edit 失败映射：content-blocked 同形；blocked 归 content-blocked；kernel-unwired 抛错', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'landed', entryId: 'aaaaaaaa', content: '原文', role: 'user' })
    h.editAndResend.mockResolvedValue({ ok: false, error: 'content-blocked', reason: 'command form' })
    expect(await h.service.manageMessage('t1', { action: 'edit', entryId: 'aaaaaaaa', content: '/cmd' })).toEqual({
      revoked: false,
      error: 'content-blocked',
    })
    h.editAndResend.mockResolvedValue({ ok: false, error: 'blocked', reason: 'hook veto' })
    expect(await h.service.manageMessage('t1', { action: 'edit', entryId: 'aaaaaaaa', content: 'x' })).toEqual({
      revoked: false,
      error: 'content-blocked',
    })
    h.editAndResend.mockResolvedValue({ ok: false, error: 'kernel-unwired', reason: 'no receipt' })
    await expect(h.service.manageMessage('t1', { action: 'edit', entryId: 'aaaaaaaa', content: 'x' })).rejects.toThrow(/unwired/)
  })

  it('定位 miss / 会话记录读失败 / edit 无 id 键的收场', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue(null)
    expect(await h.service.manageMessage('t1', { action: 'revoke', deliveryId: A })).toEqual({ revoked: false, error: 'no-target' })

    h.locateEntry.mockRejectedValue(new DeliveryTranscriptReadError('t1', 'io'))
    expect(await h.service.manageMessage('t1', { action: 'revoke', deliveryId: A })).toEqual({ revoked: false, error: 'nav-failed' })

    // edit 无 id 键 fail-fast（edit 的 content 是新正文不作定位键）——独立 harness 隔离调用计数
    const fresh = makeServiceHarness()
    expect(await fresh.service.manageMessage('t1', { action: 'edit', content: '只有新正文' })).toEqual({ revoked: false, error: 'no-target' })
    expect(fresh.locateEntry).not.toHaveBeenCalled()
  })

  it('[C09-1] content 键多条命中 → ambiguous（回执不含命中承诺全文，不默选最早）', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockRejectedValue(new DeliveryLocateAmbiguousError('t1', [A, B]))
    const reply = await h.service.manageMessage('t1', { action: 'revoke', content: 'password=' })
    expect(reply).toEqual({ revoked: false, error: 'ambiguous' })
    expect(h.revokeQueued).not.toHaveBeenCalled() // 歧义不触发破坏性动作
  })

  it('[C09-1] content 键撤销成功：回执 content = 调用方定位子串（不回吐承诺全文）；id 键维持全文回显契约', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'pending', deliveryId: A, content: 'deploy note: password="Hunter2"\n<--m-->' })
    h.revokeQueued.mockResolvedValue({ revoked: true, content: 'deploy note: password="Hunter2"' })
    const viaContent = await h.service.manageMessage('t1', { action: 'revoke', content: 'password=' })
    expect(viaContent).toEqual({ action: 'revoked', layer: 'pending', revoked: true, content: 'password=' })

    const viaId = await h.service.manageMessage('t1', { action: 'revoke', deliveryId: A })
    expect(viaId).toEqual({ action: 'revoked', layer: 'pending', revoked: true, content: 'deploy note: password="Hunter2"' })
  })
})

describe('C 组：出站交接窗语义（C01-2/C04-5 回归，受理即出站版）', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('压缩 deferred 留守（未交接）edit 即时生效：回执 edited + 释放后出站新文本（C04-5）', async () => {
    const h = makeHarness({ compacting: true })
    // 压缩持有由 pi 侧拒绝驱动（TOCTOU）：mock prompt 抛压缩拒绝 → deferred 留守
    ;(h.client.prompt as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'),
    )
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: '活态持有期排队的原文', clientUuid: A })
    await h.flush()
    const id = h.outboxStore.load('s1').pending.find((m) => m.content === '活态持有期排队的原文')?.messageId
    expect(id).toBeDefined()

    const outcome = await h.registry.editQueued('s1', `u-${id}`, 'A 改口后的新正文')
    expect(outcome).toEqual({ edited: true })
    ;(h.view.occupancy as { compacting: boolean }).compacting = false
    h.registry.notifyHoldRelease('s1')
    await h.flush()
    // 出站交接前以条目当前内容为准：出站即新文本（改口不丢失）
    expect(h.promptCalls.some((t) => t.includes('活态持有期排队的原文'))).toBe(false)
    expect(h.promptCalls.some((t) => t.includes('A 改口后的新正文'))).toBe(true)
    h.registry.dispose('s1')
  })

  it('prompt RPC 往返窗（已交接）：edit 显式忙拒；revoke 本地撤销 + 尽力收回（C01-2）', async () => {
    const h = makeHarness({})
    h.registry.getOrCreateDelivery('s1')
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    ;(h.client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async (...args: unknown[]) => {
      await gate
      h.promptCalls.push(String(args[0]))
      return {} as never
    })
    h.registry.submit('s1', { content: 'SECRET-MSG', clientUuid: A })
    await h.flush() // 出站推进至 prompt RPC 往返窗内挂起
    const id = h.outboxStore.load('s1').pending.find((m) => m.content === 'SECRET-MSG')?.messageId
    expect(id).toBeDefined()

    const editOutcome = await h.registry.editQueued('s1', `u-${id}`, '不应生效的新文')
    expect(editOutcome).toEqual({ edited: false, reason: 'busy' })

    const revokeOutcome = await h.registry.revokeQueued('s1', `u-${id}`)
    expect(revokeOutcome).toEqual({ revoked: true, content: 'SECRET-MSG' })
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)

    release()
    await h.flush()
    // 文本已交接（出站赢得竞态）；终局由 message_end / 启动校验按 id 收敛
    expect(h.promptCalls.some((t) => t.includes('SECRET-MSG'))).toBe(true)
    h.registry.dispose('s1')
  })

  it('countUnsettled 口径：outbox pending + 内核 active + 磁盘承诺 −（终局 ∪ ok）（C07-4）', () => {
    const store = makeMemStore()
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')
    // 磁盘层：2 已终局 + 1 未终局承诺
    store.persist(diskRecord(A, '已送达一'))
    store.ack(A)
    store.persist(diskRecord(B, '未终局承诺'))
    const unsettled = h.registry.countUnsettled('s1')
    expect(unsettled).toBe(1)
    h.registry.dispose('s1')
  })
})

/** SessionRevokeMessageReply 形态锚（编译期对账：reply 六码闭集不被静默扩员）。 */
type _ReplyAnchor = Extract<SessionRevokeMessageReply, { revoked: false }>['error']
const _replyAnchorCheck: _ReplyAnchor[] = ['busy', 'no-mapping', 'extension-missing', 'nav-failed', 'pi-reclaimed', 'workflow-running']
void _replyAnchorCheck
