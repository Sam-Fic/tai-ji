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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSessionDeliveryRegistry, DeliveryTranscriptReadError } from '../session-delivery-registry.js'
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
      return { records: [...records.values()], okIds: [...ok], corruptLines: 0, legacySettledIds: [] }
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
  const registry = createSessionDeliveryRegistry(
    {
      getSession: (sid) => (sid === 's1' ? view : undefined),
      ensureActive: async () => client as unknown as IPiEngine,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => ({ publish: vi.fn() } as unknown as IMessageBus),
      createDeliveryStore: () => store,
    },
    injector,
  )
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 80; i += 1) await Promise.resolve()
  }
  return { registry, client, view, store, promptCalls, flush }
}

/** 投递承诺记录构造（文本通道受理形态：payload.content 尾附裸标记）。 */
function textRecord(id: string, content: string, extra: Partial<DeliveryStoreRecord> = {}): DeliveryStoreRecord {
  return {
    id,
    lane: 'direct',
    payload: { kind: 'text', content: `${content}\n${markerLiteral(bare(id))}` },
    intent: 'interrupt-at-turn-boundary',
    recordedAt: Date.now(),
    receiptAnchor: 'marker',
    ...extra,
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

describe('A 组：registry.locateEntry / revokeQueued / editQueued（v13.1 E 档）', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('locateEntry：entryId 直查命中 landed（role/content 随行）', async () => {
    const h = makeHarness({ entries: [userEntry(A, '你好\n<--marker-->')] })
    h.registry.getOrCreateDelivery('s1')
    await h.registry.reconcile('s1', 'pi-restored') // 附着（rt.client 才可读 transcript）
    const hit = await h.registry.locateEntry('s1', { entryId: 'aaaaaaaa' })
    expect(hit).toEqual({ layer: 'landed', entryId: 'aaaaaaaa', content: '你好\n<--marker-->', role: 'user' })
    h.registry.dispose('s1')
  })

  it('locateEntry：deliveryId 双通道精确匹配——custom_message details 与 user entry 裸标记尾锚', async () => {
    const h = makeHarness({ entries: [customEntry('bbbbbbbb', A), userEntry(B, `正文\n${markerLiteral(bare(B))}`, 'cccccccc')] })
    h.registry.getOrCreateDelivery('s1')
    await h.registry.reconcile('s1', 'pi-restored')
    const viaDetails = await h.registry.locateEntry('s1', { deliveryId: A })
    expect(viaDetails).toEqual({ layer: 'landed', entryId: 'bbbbbbbb', content: `cross-send ${A}` })
    const viaMarker = await h.registry.locateEntry('s1', { deliveryId: B })
    expect(viaMarker?.layer).toBe('landed')
    if (viaMarker?.layer === 'landed') {
      expect(viaMarker.entryId).toBe('cccccccc')
      expect(viaMarker.role).toBe('user')
    }
    h.registry.dispose('s1')
  })

  it('locateEntry：deliveryId transcript miss + 投递记录无终局 → pending；有终局行 → null（早 ack 不可当 pending）', async () => {
    const store = makeMemStore()
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')
    await h.registry.reconcile('s1', 'pi-restored') // 先附着（空 store，重放零补投）
    store.persist(textRecord(A, '排队正文')) // 后种子（不参与重放）
    const pending = await h.registry.locateEntry('s1', { deliveryId: A })
    expect(pending).toEqual({ layer: 'pending', deliveryId: A, content: `排队正文\n${markerLiteral(bare(A))}` })

    store.ack(A) // 终局行（早 ack 形态）
    expect(await h.registry.locateEntry('s1', { deliveryId: A })).toBeNull()
    h.registry.dispose('s1')
  })

  it('locateEntry：content 只作 pending 键（命中排队承诺；transcript 命中不改变判定）', async () => {
    const store = makeMemStore()
    const h = makeHarness({ entries: [userEntry(A, '独 特 正 文 已落记录', 'dddddddd')], store })
    h.registry.getOrCreateDelivery('s1')
    await h.registry.reconcile('s1', 'pi-restored')
    store.persist(textRecord(A, '独 特 正 文'))
    const hit = await h.registry.locateEntry('s1', { content: '独 特 正 文' })
    expect(hit).toEqual({ layer: 'pending', deliveryId: A, content: `独 特 正 文\n${markerLiteral(bare(A))}` })
    h.registry.dispose('s1')
  })

  it('locateEntry：解析顺序 entryId → deliveryId（entryId miss 跌落 deliveryId）', async () => {
    const store = makeMemStore()
    const h = makeHarness({ entries: [userEntry(A, '别的条目', 'eeeeeeee')], store })
    h.registry.getOrCreateDelivery('s1')
    await h.registry.reconcile('s1', 'pi-restored')
    store.persist(textRecord(A, '排队正文'))
    const hit = await h.registry.locateEntry('s1', { entryId: 'missing-id', deliveryId: A })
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

  it('revokeQueued：内核排队撤销 + 耐久 discard 行 + content 剥标记', async () => {
    const store = makeMemStore()
    const h = makeHarness({ store, compacting: true })
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: '要撤回的正文', clientUuid: A })
    await h.flush()
    expect(h.promptCalls).toEqual([])

    const outcome = await h.registry.revokeQueued('s1', A)
    expect(outcome.revoked).toBe(true)
    expect(outcome.content).toBe('要撤回的正文')
    await h.flush()
    expect(h.registry.entries('s1')?.active).toHaveLength(0) // 内核条目离场
    expect(store.lines.some((l) => l.t === 'discard' && l.id === A)).toBe(true) // 耐久撤销意图
    expect(store.loadAll().records).toHaveLength(0) // 折叠层移除（重放不复活）

    // 释放持有 + 重放：已撤销消息不复活（内存意图集 + discard 双锚）
    ;(h.view.occupancy as { compacting: boolean }).compacting = false
    await h.registry.replayDeliveries('s1')
    await h.flush()
    expect(h.promptCalls).toEqual([])
    h.registry.dispose('s1')
  })

  it('revokeQueued：重启形态（记录在盘、内核条目缺席）磁盘层撤销', async () => {
    const store = makeMemStore()
    store.persist(textRecord(A, '崩溃前排队的正文'))
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')
    const outcome = await h.registry.revokeQueued('s1', A)
    expect(outcome).toEqual({ revoked: true, content: '崩溃前排队的正文' })
    expect(store.lines.some((l) => l.t === 'discard' && l.id === A)).toBe(true)
    expect(store.loadAll().records).toHaveLength(0)
    h.registry.dispose('s1')
  })

  it('editQueued：内核排队编辑同 id 耐久覆盖（rev=1）+ 解除抑制后出站新文本', async () => {
    const store = makeMemStore()
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: '旧文本', clientUuid: A })
    await h.flush()
    h.registry.onPiDisconnected('s1') // D10：在途条目回排队（queued + 等待裁决）——直接内核替换形态
    await h.flush()

    const first = await h.registry.editQueued('s1', A, '新文本一')
    expect(first).toEqual({ edited: true, rev: 1 })
    const record = store.loadAll().records.find((r) => r.id === A)
    expect(record?.payload).toEqual({ kind: 'text', content: `新文本一\n${markerLiteral(bare(A))}` }) // 同 id 后者覆盖 + 标记形态保持
    expect(record?.meta?.rev).toBe(1)

    await h.flush() // 编辑即重发（解除抑制 + flush）→ 出站 = 最新正文
    expect(h.promptCalls[1]?.includes('新文本一')).toBe(true) // 重发臂 = 新文本
    expect(h.promptCalls[1]?.includes('旧文本')).toBe(false)
    // rev 累加断言在重启形态用例（种子 meta.rev=1 → 编辑后 rev=2）
    h.registry.dispose('s1')
  })

  it('editQueued：重启形态磁盘层覆盖（内核条目缺席，rev 从磁盘记录起算）', async () => {
    const store = makeMemStore()
    store.persist(textRecord(A, '崩溃前的旧文本', { meta: { rev: 1 } }))
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')
    const outcome = await h.registry.editQueued('s1', A, '重启后的新文本')
    expect(outcome).toEqual({ edited: true, rev: 2 })
    const record = store.loadAll().records.find((r) => r.id === A)
    expect(record?.payload).toEqual({ kind: 'text', content: `重启后的新文本\n${markerLiteral(bare(A))}` })
    expect(record?.id).toBe(A) // id 不变（E 档硬约束 2）
    h.registry.dispose('s1')
  })

  it('编辑耐久化（delivery.edit 既有入口同步受益）：queued 编辑后磁盘记录换新', async () => {
    const store = makeMemStore()
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: 'RPC 编辑前', clientUuid: A })
    await h.flush()
    h.registry.onPiDisconnected('s1') // D10 回排队 → 直接内核替换形态
    await h.flush()
    const edited = await h.registry.edit('s1', A, { content: 'RPC 编辑后' })
    expect(edited).toEqual({ edited: true })
    expect(store.loadAll().records.find((r) => r.id === A)?.payload).toEqual({
      kind: 'text',
      content: `RPC 编辑后\n${markerLiteral(bare(A))}`,
    })
    h.registry.dispose('s1')
  })

  it('终局守卫：已终局记录不可覆盖/撤销（非 pending），editQueued 回 not-found', async () => {
    const store = makeMemStore()
    store.persist(textRecord(A, '已终局的承诺'))
    store.ack(A) // 早 ack 终局行
    const h = makeHarness({ store })
    h.registry.getOrCreateDelivery('s1')
    expect(await h.registry.editQueued('s1', A, '不应生效')).toEqual({ edited: false, reason: 'not-found' })
    expect(await h.registry.revokeQueued('s1', A)).toEqual({ revoked: false })
    // 磁盘记录原样（终局行不被改写）
    expect(store.loadAll().records.find((r) => r.id === A)?.payload).toEqual({
      kind: 'text',
      content: `已终局的承诺\n${markerLiteral(bare(A))}`,
    })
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

  it('pending revoke 回执：{action:"revoked", layer:"pending", revoked:true, content}', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'pending', deliveryId: A, content: '排队正文\n<--m-->' })
    h.revokeQueued.mockResolvedValue({ revoked: true, content: '排队正文' })
    const reply = await h.service.manageMessage('t1', { action: 'revoke', deliveryId: A })
    expect(reply).toEqual({ action: 'revoked', layer: 'pending', revoked: true, content: '排队正文' })
    expect(h.revokeQueued).toHaveBeenCalledWith('t1', A)
  })

  it('pending edit 回执：{action:"edited", layer:"pending", rev}', async () => {
    const h = makeServiceHarness()
    h.locateEntry.mockResolvedValue({ layer: 'pending', deliveryId: A, content: '旧\n<--m-->' })
    h.editQueued.mockResolvedValue({ edited: true, rev: 1 })
    const reply = await h.service.manageMessage('t1', { action: 'edit', deliveryId: A, content: '新正文' })
    expect(reply).toEqual({ action: 'edited', layer: 'pending', rev: 1 })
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
})

/** SessionRevokeMessageReply 形态锚（编译期对账：reply 六码闭集不被静默扩员）。 */
type _ReplyAnchor = Extract<SessionRevokeMessageReply, { revoked: false }>['error']
const _replyAnchorCheck: _ReplyAnchor[] = ['busy', 'no-mapping', 'extension-missing', 'nav-failed', 'pi-reclaimed', 'workflow-running']
void _replyAnchorCheck
