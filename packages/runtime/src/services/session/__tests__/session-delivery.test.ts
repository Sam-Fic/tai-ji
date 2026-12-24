/**
 * session 投递域单测（part 1）：崩溃恢复 / 编辑重发编排 / 消息管理回执映射 / outbox 存储健壮性。
 *
 * 来源（分节注释见内）：
 * - src/services/session/__tests__/delivery-resync-crash-retry.test.ts
 * - src/services/session/__tests__/edit-resend-orchestrator.test.ts
 * - src/services/session/__tests__/message-manage-service.test.ts
 * - src/services/session/__tests__/outbox-store.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSessionDeliveryRegistry,
  type SessionDeliveryDeps,
  type SessionDeliveryRegistry,
  type DeliverySubmitResult,
  DeliveryLocateAmbiguousError,
  DeliveryTranscriptReadError,
} from '../session-delivery-registry.js'
import { createOutboxStore } from '../outbox-store.js'
import type { SyncOutboxStorage } from '../outbox-store.js'
import {
  createEmptyOutboxState,
  type DeliveryStore,
  type DeliveryStoreRecord,
  type OutboxMessage,
  type OutboxState,
} from '@zhushanwen/session-delivery'
import { TAIJI_NAV_COMMAND, markerLiteral } from '@taiji/shared'
import type { SessionRevokeMessageReply } from '@taiji/shared'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import type { SkillInjector } from '../skill-injector.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import { EditResendOrchestrator, type EditResendOrchestratorDeps } from '../edit-resend-orchestrator.js'
import { createMessageManageService, type MessageManageServiceDeps } from '../message-manage-service.js'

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


// ════════════════ 来源: src/services/session/__tests__/delivery-resync-crash-retry.test.ts ════════════════

const RESYNC_MESSAGE_ID = 'aaaaaa01-0000-4000-8000-000000000001'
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

function makeResyncView(id: string): IManagedSessionView {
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
function makeResyncHarness() {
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
      view = makeResyncView(sid)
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
    messageId: RESYNC_MESSAGE_ID,
    content: TEXT_A,
    intent: 'steer',
    createdAt: 1,
    attempted: true,
    ...partial,
  }
}

describe('崩溃断连后启动校验恢复（verifyOutboxOnStartup）', () => {
  it('场景 1 崩溃后未送达条目：transcript 空 → 同 id 重发（prompt 收到原文带标记）+ pending 保留', async () => {
    const h = makeResyncHarness()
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
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    await r1.verifyOutboxOnStartup('s1')

    // 恢复触发证据：同 id 重发出站（ensureActive 已在 warmup 拉活）
    const resent = client2.promptCalls.slice(warmupPrompts)
    expect(resent.some((c) => c.text.includes(TEXT_A))).toBe(true)
    expect(resent[0]?.text.endsWith(markerLiteral(RESYNC_MESSAGE_ID))).toBe(true)
    expect(r1.entries('s1')?.active.some((e) => e.id === RESYNC_MESSAGE_ID)).toBe(true)
    expect(h.outboxStore.load('s1').pending.map((m) => m.messageId)).toEqual([RESYNC_MESSAGE_ID])
  })

  it('场景 2 崩溃后已送达条目（文本已进 transcript）：零出站 + pending 清除', async () => {
    const h = makeResyncHarness()
    h.viewOf('s1')
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    const client2 = new MockPiClient()
    client2.transcriptEntries = [h.userEntry(`${TEXT_A} ${markerLiteral(RESYNC_MESSAGE_ID)}`)]
    h.clients.set('s1', client2)
    const r1 = createSessionDeliveryRegistry(h.deps)
    await r1.sendDirect('s1', 'warmup')
    const warmupPrompts = client2.promptCalls.length
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    await r1.verifyOutboxOnStartup('s1')

    expect(client2.promptCalls.length).toBe(warmupPrompts)
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    expect(r1.entries('s1')?.active ?? []).toHaveLength(0)
  })

  it('场景 3 pi 不可用（ensureActive 失败）→ 查不到定论：原样保留 + 零出站（deferred）', async () => {
    const h = makeResyncHarness()
    h.viewOf('s1')
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    const r1 = createSessionDeliveryRegistry(h.deps)

    await r1.verifyOutboxOnStartup('s1')

    expect(h.ensureActiveCalls).toEqual(['s1'])
    expect(h.outboxStore.load('s1').pending).toHaveLength(1)
  })

  it('场景 4 unknown 后 settled 边沿重查收敛（present → pending 清除）', async () => {
    const h = makeResyncHarness()
    const view = h.viewOf('s1')
    const client = new MockPiClient()
    client.transcriptEntries = [h.userEntry(`${TEXT_A} ${markerLiteral(RESYNC_MESSAGE_ID)}`)]
    h.clients.set('s1', client)
    const r1 = createSessionDeliveryRegistry(h.deps)
    // 先出站一条使 client 附着 watchClient（transcript 探测通道就绪）
    h.outboxStore.save('s1', { pending: [], lastDelivered: null })
    const seeded = r1.submit('s1', { content: 'warmup' })
    await r1.flushOutbox('s1')
    expect(seeded.state).toBe('pending')
    view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    // 模拟崩溃遗留 + settled 边沿（deferredVerify → 重查）
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    await r1.verifyOutboxOnStartup('s1')
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    void view
  })

  it('场景 5 resync 投影读法：仍 pending 条目入 deduped（崩溃恢复后对账冒烟）', async () => {
    const h = makeResyncHarness()
    h.viewOf('s1')
    h.outboxStore.save('s1', { pending: [pendingRecord()], lastDelivered: null })
    const client2 = new MockPiClient()
    h.clients.set('s1', client2)
    const r1 = createSessionDeliveryRegistry(h.deps)
    await r1.sendDirect('s1', 'warmup')
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']

    await r1.verifyOutboxOnStartup('s1')

    const deduped = await r1.resync('s1', [RESYNC_MESSAGE_ID])
    // 在队条目（outbox pending）不入 deduped——队列状态由 session.delivery 帧承载；
    // deduped 通道只收「transcript 已落盘且非在队」的 id 供 renderer 隐去
    expect(deduped).toEqual([])
    expect(client2.promptCalls.some((c) => c.text.includes(TEXT_A))).toBe(true)
  })
})



// ════════════════ 来源: src/services/session/__tests__/edit-resend-orchestrator.test.ts ════════════════

const SID = 's1'
const UUID_A = 'u-11111111-1111-4111-8111-111111111111'
// 投递裸标记（内核 withDeliveryMarker 对全部投递消息统一尾附——locateTarget 末尾锚判据的
// 数据前提，P-04-02 wave-1 后通道 a 映射 entry 必须以本标记结尾）
const MARKER_A = `\n<!--taiji:msg:11111111-1111-4111-8111-111111111111-->`

function msgEntry(id: string, parentId: string | null, role: string, text: string): unknown {
  return { type: 'message', id, parentId, message: { role, content: text } }
}
function editCustomEntry(id: string, parentId: string | null, customType: string, data: unknown): unknown {
  return { type: 'custom', id, parentId, customType, data }
}

function makeEditView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: SID,
    cwd: '/test',
    label: 'test',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    bashRunToken: undefined,
    occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
    ...overrides,
  } as IManagedSessionView
}

/** 可变 pi 树（get_entries 数据源；prompt 副作用 mutate 它模拟 navigateTree 成功）。 */
type MutableTree = { // oe-exempt:20261201:test:测试替身数据形状（非可实现契约）
  entries: unknown[]
  leafId: string | null
}

function applyRewind(tree: MutableTree, targetEntryId: string, expectedParentId: string | null): void {
  const label = { type: 'label', id: `L-${targetEntryId}`, parentId: expectedParentId, label: 'taiji:edited', targetId: targetEntryId }
  tree.entries = [...tree.entries, label]
  tree.leafId = label.id
}

/** 标准树：e1(user) → e2(user M，编辑目标，clientUuid 映射 + 末尾投递标记) → e3(assistant)，leaf=e3。 */
function standardTree(): MutableTree {
  return {
    entries: [
      msgEntry('e1', null, 'user', '你好'),
      msgEntry('e2', 'e1', 'user', `帮我写个排序${MARKER_A}`),
      msgEntry('e3', 'e2', 'assistant', '好的，这是排序实现……'),
      editCustomEntry('m1', 'e3', 'taiji.client-msg-id', { clientUuid: UUID_A, userEntryId: 'e2' }),
    ],
    leafId: 'e3',
  }
}

type EditHarnessOptions = { // oe-exempt:20261201:test:测试夹具选项形状（单测替身装配参数包，非可实现契约）
  view?: Partial<IManagedSessionView>
  hasRunningWorkflow?: (sessionId: string) => Promise<boolean>
  /** prompt 副作用 = navigateTree 成功语义（label 锚挂 expectedParent、叶子切换）；缺省 = 树不变。 */
  rewind?: { target: string; parent: string | null }
  /** registry.beginRevokeHold 首调返回值（缺省 true；false = 另一撤回/编辑在途形态）。 */
  holdGranted?: boolean
  ensureActiveRejects?: boolean
  sendMessageOutcome?: { blocked: boolean; receipt?: EditResendOrchestratorDeps['sendMessage'] extends (...args: never[]) => Promise<infer R> ? R : never }
  /** 入口空闲检查 + 信令前二次复查逐次出队（第 1 次 = 入口、第 2 次 = 信令前），耗尽后回落 view。 */
  sessionViews?: IManagedSessionView[]
  /** 内核 active 条目替身（live 数组——capture 在编排入口，清扫只消费冻结快照）。 */
  activeIds?: string[]
  /** hasRunningWorkflow 替身的观察缝（在 capture 与清扫之间注入并发受理，证「不扫 hold 后新受理」）。 */
  onWorkflowCheck?: () => void
}

function makeEditResendHarness(opts: EditHarnessOptions = {}) {
  const view = makeEditView(opts.view)
  const tree: MutableTree = standardTree()
  const promptCalls: string[] = []
  const invalidateSpy = vi.fn()
  const signalSpy = vi.fn()
  const endRevokeHoldSpy = vi.fn()
  const callLog: string[] = []
  const cancelCalls: string[] = []
  const activeIds = opts.activeIds ?? []

  const client = {
    prompt: vi.fn(async (text: string) => {
      callLog.push('nav-signal')
      promptCalls.push(text)
      if (opts.rewind) applyRewind(tree, opts.rewind.target, opts.rewind.parent)
      return {}
    }),
    getEntries: vi.fn(async () => {
      callLog.push('get_entries')
      return { data: { entries: tree.entries, leafId: tree.leafId } }
    }),
    touchActivity: vi.fn(),
  }

  // hold 状态模型：置位后拒新（并发探测 false），endRevokeHold 释放后放行——真实内核
  // begin/end 互斥语义的最小替身（出站挂起边沿由 e06 探针与真机 T1 覆盖，此处只证互斥面）。
  let held = false
  let holdAttempts = 0
  const registry = {
    beginRevokeHold: vi.fn(() => {
      holdAttempts += 1
      if (held) return false
      // holdGranted false = 另一撤回/编辑在途形态：编排自身置位即失败（held 不置位）
      if (holdAttempts === 1 && opts.holdGranted === false) return false
      held = true
      return true
    }),
    endRevokeHold: endRevokeHoldSpy.mockImplementation(() => {
      held = false
    }),
    entries: vi.fn(() => ({ active: activeIds.map((id) => ({ id, state: 'queued' })) })),
    cancel: vi.fn(async (_sid: string, id: string) => {
      cancelCalls.push(id)
      return { cancelled: true }
    }),
  } as unknown as SessionDeliveryRegistry

  const sendMessage = vi.fn(async (..._args: Parameters<EditResendOrchestratorDeps['sendMessage']>) => {
    callLog.push('submit')
    return (opts.sendMessageOutcome ?? {
      blocked: false,
      receipt: { clientUuid: UUID_A, state: 'queued' as const, lane: 'direct' as const },
    }) as Awaited<ReturnType<EditResendOrchestratorDeps['sendMessage']>>
  }) as unknown as EditResendOrchestratorDeps['sendMessage'] & ReturnType<typeof vi.fn>

  const deps: EditResendOrchestratorDeps = {
    getSession: (sid: string) => {
      if (sid !== SID) return undefined
      const next = opts.sessionViews?.shift()
      return next ?? view
    },
    ensureActive: vi.fn(async () => {
      callLog.push('ensure_active')
      if (opts.ensureActiveRejects) throw new Error('pi reclaimed')
      return client as unknown as IPiEngine
    }),
    hasRunningWorkflow: opts.hasRunningWorkflow ?? (async () => {
      opts.onWorkflowCheck?.()
      return false
    }),
    invalidateDerivedState: invalidateSpy,
    notifyEntryInvalidation: signalSpy,
    registry: () => registry,
    sendSystemCommand: vi.fn(async (_sid: string, commandLine: string, requireCommand: string) => {
      expect(requireCommand).toBe(TAIJI_NAV_COMMAND)
      void promptCalls
      void callLog
      // 模拟 sendSystemCommand 的真实执行语义：命令已送达 pi（'sent'），prompt 副作用同步发生
      await client.prompt(commandLine)
      return { kind: 'sent' } as const
    }),
    sendMessage,
  }

  const orchestrator = new EditResendOrchestrator(deps)
  const run = () =>
    orchestrator.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
  }
  return { view, tree, registry, client, promptCalls, callLog, invalidateSpy, signalSpy, endRevokeHoldSpy, sendMessage, cancelCalls, orchestrator, run, flush, deps }
}

describe('B9 快乐路径：调用序与契约', () => {
  it('ORDER_LOCATE_NAV_VERIFY_SUBMIT：定位 → 信令 → 复核顺序（受理最后）；信令串携带 taiji:edited', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const outcome = await h.run()
    expect(outcome).toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
    // 信令串：`/__taiji_nav__ <entryId> taiji:edited`（label 锚审计，N1 两参形态）
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2 taiji:edited`])
    // 调用序：ensure_active → get_entries#1（定位+校验）→ nav-signal → ensure_active（复核前
    // 重取句柄）→ get_entries#2（复核）→ submit（受理，出站被 hold 挂起）
    expect(h.callLog).toEqual(['ensure_active', 'get_entries', 'nav-signal', 'ensure_active', 'get_entries', 'submit'])
    // 受理成功不被撤销（成功路径，清扫集为空）
    expect(h.cancelCalls).toEqual([])
    h.flush()
  })

  it('DERIVED_INVALIDATED_AFTER_VERIFY + 恒配对：复核通过后 records 失效与插件信号成对触发', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await h.run()
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.invalidateSpy).toHaveBeenCalledWith(SID)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
    // 失效在复核（get_entries#2）之后、受理（submit）之前：复核读是最后一个 get_entries，
    // submit 是编排最后一步
    expect(h.callLog.lastIndexOf('get_entries')).toBeGreaterThan(h.callLog.indexOf('nav-signal'))
    expect(h.callLog.indexOf('submit')).toBeGreaterThan(h.callLog.lastIndexOf('get_entries'))
  })

  it('SUBMIT_HELD_UNTIL_HOLD_RELEASE：编排全程持锁——在途并发 beginRevokeHold 失败（busy），收尾释放', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    // sendMessage 替身内探测：编排仍持有 revoking hold（投递在临界区内——E-06 挂起机制前提）
    h.sendMessage.mockImplementationOnce(async () => {
      expect(h.registry.beginRevokeHold(SID)).toBe(false) // 第二次置位被挡 = hold 在手
      return { blocked: false, receipt: { clientUuid: UUID_A, state: 'queued' as const, lane: 'direct' as const } }
    })
    await h.run()
    // 收尾释放：释放后互斥自检恢复放行
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.flush()
  })
})

describe('前置分支（busy / workflow-running / pi-reclaimed / no-mapping / nav-failed）', () => {
  it('另一撤回/编辑在途（beginRevokeHold false）→ busy，零信令零投递，hold 不误释放', async () => {
    const h = makeEditResendHarness({ holdGranted: false })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'busy', reason: 'another revoke/edit orchestration in progress' })
    expect(h.promptCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).not.toHaveBeenCalled() // 置位失败不进 try，不误清他人 hold
  })

  it('occupancy 任一维非空闲 → busy；workflow running → workflow-running（均零信令零投递）', async () => {
    const busy = makeEditResendHarness({ view: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } } })
    await expect(busy.run()).resolves.toEqual({ ok: false, error: 'busy', reason: 'session busy (occupancy)' })
    expect(busy.promptCalls).toEqual([])
    expect(busy.sendMessage).not.toHaveBeenCalled()

    const workflow = makeEditResendHarness({ hasRunningWorkflow: async () => true, rewind: { target: 'e2', parent: 'e1' } })
    await expect(workflow.run()).resolves.toEqual({ ok: false, error: 'workflow-running', reason: 'session has a running workflow' })
    expect(workflow.promptCalls).toEqual([])
    expect(workflow.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('ensureActive 失败 → pi-reclaimed；hold 释放', async () => {
    const h = makeEditResendHarness({ ensureActiveRejects: true })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'pi-reclaimed', reason: 'ensureActive failed' })
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B4 目标不在活跃链（已被前序回退带走，全文件仍在）→ no-mapping 不发信令不投递（表 5 I1 拒绝语义，与撤回幂等成功不同）', async () => {
    const h = makeEditResendHarness({ rewind: undefined })
    // 预置「前序回退」形态：label 锚已把 leaf 挪到 e1，目标 e2 离活跃链但在全文件
    const label = { type: 'label', id: 'L-prev', parentId: 'e1', label: 'taiji:edited', targetId: 'e2' }
    h.tree.entries = [...h.tree.entries, label]
    h.tree.leafId = 'L-prev'
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'no-mapping', reason: 'target not on active chain' })
    expect(h.promptCalls).toEqual([]) // 不发信令——防复活性跳转
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.invalidateSpy).not.toHaveBeenCalled() // 树未回退（被信令改写），无防御性失效面
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B3 信令前 get_entries 读失败 → nav-failed，零信令零投递；hold 释放', async () => {
    const h = makeEditResendHarness()
    h.client.getEntries.mockRejectedValueOnce(new Error('rpc dead'))
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'pre-signal get_entries read failed' })
    expect(h.promptCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B5 复核不过（信令已 resolve 但目标仍在活跃链）→ nav-failed、零受理零投递、防御性派生态失效', async () => {
    // rewind 缺省 = 树不变（navigateTree 无效果形态）→ 复核 target-on-chain
    const h = makeEditResendHarness()
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'verify: target still on active chain' })
    // 受理后置：复核失败发生在受理之前——编辑稿零受理零出站
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.cancelCalls).toEqual([])
    // 复核不过四分支统一防御性失效（裁决口径）：失效幂等，消除「信令与复核
    // 读取之间树被并发改动」的残影窗口（撤回编排的对称分支维持其现状）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B5 变体：复核读失败（post get_entries 抛错）→ nav-failed + 防御性失效（两路成对），零受理', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    // 第 1 次 get_entries（定位）成功，第 2 次（复核读）抛错——按序注入
    h.client.getEntries.mockResolvedValueOnce({ data: { entries: h.tree.entries, leafId: h.tree.leafId } })
    h.client.getEntries.mockRejectedValueOnce(new Error('rpc dead'))
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'verify: get_entries read failed' })
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.cancelCalls).toEqual([])
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('复核前重取句柄（pi 中途死亡 → ensureActive 惰性重生），受理在复核之后', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await h.run()
    // ensureActive 调用两次：数据范围拉活 + 复核前重取（信令前句柄不再复用——假阴性消除）
    expect(h.callLog.filter((s) => s === 'ensure_active')).toHaveLength(2)
    expect(h.callLog.lastIndexOf('ensure_active')).toBeGreaterThan(h.callLog.indexOf('nav-signal'))
    // 受理是编排最后一步（submit 晚于复核读）
    expect(h.callLog.indexOf('submit')).toBeGreaterThan(h.callLog.lastIndexOf('get_entries'))
  })

  it('复核前句柄重取失败 → pi-reclaimed + 防御性失效（树状态不确定），零受理', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    // 首次 ensureActive 放行，复核段重取失败——按序注入
    h.deps.ensureActive = vi.fn()
      .mockResolvedValueOnce(h.client as unknown as IPiEngine)
      .mockRejectedValueOnce(new Error('respawn failed'))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'pi-reclaimed', reason: 'verify: ensureActive failed' })
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.cancelCalls).toEqual([])
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('sendSystemCommand 传输级失败 → nav-failed（树状态不确定），零受理；hold 释放', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.deps.sendSystemCommand = vi.fn(async () => ({ kind: 'error' as const, message: 'ws dead' }))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'nav command transport error' })
    // 受理在信令之后——传输失败发生在受理之前，编辑稿零受理
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.cancelCalls).toEqual([])
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('extension-missing / pi-reclaimed 信令终态码原样透传', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.deps.sendSystemCommand = vi.fn(async () => ({ kind: 'extension-missing' as const }))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'extension-missing', reason: 'nav command outcome: extension-missing' })
  })
})

describe('投递段契约（blocked / kernel-unwired / 受理回执）', () => {
  it('B7 hook 否决（blocked）→ 内部标记码，receipt 不产；受理段短路（树已回退、派生态已失效）', async () => {
    const h = makeEditResendHarness({
      rewind: { target: 'e2', parent: 'e1' },
      sendMessageOutcome: { blocked: true },
    })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'blocked', reason: 'blocked by plugin hook' })
    // 受理是最后一步：hook 否决发生在树回退确认与派生态失效之后（树已回退）
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2 taiji:edited`])
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    // 受理事实不成立（hook 在内核提交之前短路）→ 零内核条目，无回收动作
    expect(h.cancelCalls).toEqual([])
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('内核未接线形态（blocked:false + receipt 缺席）→ kernel-unwired 内部标记码（树已回退、零受理）', async () => {
    const h = makeEditResendHarness({
      rewind: { target: 'e2', parent: 'e1' },
      sendMessageOutcome: { blocked: false },
    })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'kernel-unwired', reason: 'delivery registry unwired' })
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2 taiji:edited`])
    expect(h.cancelCalls).toEqual([])
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('REPLY_CARRIES_SUBMIT_RECEIPT：成功臂携带内核受理回执原样（handler 映射 submit + segments 登记的数据面）', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const receipt: DeliverySubmitResult = { messageId: UUID_A, clientUuid: UUID_A, state: 'pending', lane: 'direct', isCommand: true }
    h.sendMessage.mockResolvedValueOnce({ blocked: false, receipt })
    await expect(h.run()).resolves.toEqual({ ok: true, receipt })
    // 投递不传 requireCommand（编辑稿不是命令，command-missing 不可达）
    expect(h.sendMessage).toHaveBeenCalledWith(SID, '编辑后的文本', undefined, UUID_A)
  })
})

// ── 守卫（原 wave-1 修复项 P-04-01/P-04-05/P-06-02/P-07-2/P-04-03/A-01-06/ ──
// ── A-01-01/P-04-04）正反两面 ──────────────────────────────────────────────────────
describe('守卫：入口载荷形态（content-blocked，进 hold 前拒绝）', () => {
  it('P-04-01 正面：content 命令形态（trim 后 `/` 开头）→ content-blocked，零 hold 零信令零投递', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const beginSpy = h.registry.beginRevokeHold as ReturnType<typeof vi.fn>
    await expect(h.orchestrator.editAndResend(SID, UUID_A, '/__taiji_nav__ e1 taiji:revoked', 'u-draft')).resolves.toEqual({
      ok: false,
      error: 'content-blocked',
      reason: 'edited text starts with "/" (command form rejected)',
    })
    expect(beginSpy).not.toHaveBeenCalled() // 进 hold 前拒绝——临界区未置位
    expect(h.promptCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.invalidateSpy).not.toHaveBeenCalled()
  })

  it('P-04-05 同守卫收敛：尾随标记形态（tokens[2+] 不能中和的文本命令）同样拒绝', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.orchestrator.editAndResend(SID, UUID_A, '/__taiji_nav__ e1 taiji:revoked EXTRA-TOKEN', 'u-draft')).resolves.toEqual({
      ok: false,
      error: 'content-blocked',
      reason: 'edited text starts with "/" (command form rejected)',
    })
    expect(h.promptCalls).toEqual([])
  })

  // P-06-02 的 images 形态攻击面随 images 链路整体删除（编辑重发链路无生产者）结构性
  // 闭合：session.editAndResend payload 无 images 字段（shared protocol 契约行 + 本编排 4 参
  // 签名为守卫），无形态可伪。
})

describe('守卫：信令前目标与链校验（零树操作零清扫）', () => {
  it('P-07-2/P-04-03/A-01-06 正面：非 user 目标（assistant entryId 直用）→ no-mapping，零信令零清扫', async () => {
    const h = makeEditResendHarness({ activeIds: ['u-stale-1'], rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.orchestrator.editAndResend(SID, 'e3', '编辑后的文本', 'u-draft')).resolves.toEqual({ ok: false, error: 'no-mapping', reason: 'edit target is not a user message entry' })
    expect(h.promptCalls).toEqual([])
    expect(h.cancelCalls).toEqual([]) // 清扫在信令前校验之后——前置拒绝不产生清扫副作用
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('P-05-02/P-05-03 正面：活跃链断裂（parentId 悬空）→ 信令前 nav-failed，零信令零清扫零投递', async () => {
    const h = makeEditResendHarness({ activeIds: ['u-stale-1'], rewind: { target: 'e2', parent: 'e1' } })
    // 断点在目标之上（P-05-02 形态）：e1 的 parentId 悬空 → 回溯链 complete=false
    ;(h.tree.entries[0] as { parentId: string }).parentId = 'ghost-missing'
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'active chain broken pre-signal' })
    expect(h.promptCalls).toEqual([]) // 不发信令——原形态会先落盘回退再复核失败
    expect(h.cancelCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.invalidateSpy).not.toHaveBeenCalled() // 未发出信令，树未动，无防御性失效面
  })
})

describe('守卫：信令前二次空闲复查（A-01-01）', () => {
  it('反面：入口空闲但信令前转忙（卡住条目恢复出站形态）→ busy，零信令零投递', async () => {
    const idle = makeEditView()
    const busy = makeEditView({ occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } })
    const h = makeEditResendHarness({ sessionViews: [idle, busy], rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'busy', reason: 'session turned busy before nav signal' })
    expect(h.promptCalls).toEqual([]) // 不发信令——真 pi isStreaming 会拒绝且并发条目落点分裂
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('正面：入口与信令前均空闲 → 二次复查放行（调用序含两次 occupancy 读取）', async () => {
    const h = makeEditResendHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2 taiji:edited`])
  })
})

describe('守卫：active 清扫集合收敛（P-04-04）', () => {
  it('清扫集合 = 编排入口快照：hold 后新受理条目（workflow 检查窗内入册）不被清扫', async () => {
    const activeIds = ['u-old-stale']
    const h = makeEditResendHarness({
      activeIds,
      rewind: { target: 'e2', parent: 'e1' },
      onWorkflowCheck: () => {
        activeIds.push('u-new-accepted') // 模拟 hold 置位后、清扫执行前的新受理条目
      },
    })
    await expect(h.run()).resolves.toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
    // 快照内条目被清扫；窗口内新受理条目不扫（其出站由 hold 挂起、释放边沿按受理序先于编辑稿）
    expect(h.cancelCalls).toEqual(['u-old-stale'])
  })

  it('前置拒绝不产生清扫副作用（B4 目标离链形态）：零 cancel 调用', async () => {
    const h = makeEditResendHarness({ activeIds: ['u-old-stale'] })
    const label = { type: 'label', id: 'L-prev', parentId: 'e1', label: 'taiji:edited', targetId: 'e2' }
    h.tree.entries = [...h.tree.entries, label]
    h.tree.leafId = 'L-prev'
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'no-mapping', reason: 'target not on active chain' })
    expect(h.cancelCalls).toEqual([])
    expect(h.promptCalls).toEqual([])
  })
})



// ════════════════ 来源: src/services/session/__tests__/message-manage-service.test.ts ════════════════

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

interface ManageHarnessOptions { // oe-exempt:20261209:test:测试 harness 参数包（单文件局部，非架构契约）
  entries?: unknown[]
  /** 预置磁盘记录（重启形态：记录在盘、内核条目缺席）。 */
  seedRecords?: DeliveryStoreRecord[]
  /** 共享 store 实例（跨 registry 断言磁盘折叠状态）。 */
  store?: ReturnType<typeof makeMemStore>
  compacting?: boolean
}

function makeManageHarness(opts: ManageHarnessOptions = {}) {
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
function manageCustomEntry(entryId: string, deliveryId: string): unknown {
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
  async function attachClient(h: ReturnType<typeof makeManageHarness>): Promise<void> {
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: 'warmup' })
    await h.flush()
  }

  it('locateEntry：entryId 直查命中 landed（role/content 随行）', async () => {
    const h = makeManageHarness({ entries: [userEntry(A, '你好\n<--marker-->')] })
    await attachClient(h)
    const hit = await h.registry.locateEntry('s1', { entryId: 'aaaaaaaa' })
    expect(hit).toEqual({ layer: 'landed', entryId: 'aaaaaaaa', content: '你好\n<--marker-->', role: 'user' })
    h.registry.dispose('s1')
  })

  it('locateEntry：deliveryId 双通道精确匹配——custom_message details 与 user entry 裸标记尾锚', async () => {
    const h = makeManageHarness({ entries: [manageCustomEntry('bbbbbbbb', bare(A)), userEntry(B, `正文 ${markerLiteral(bare(B))}`, 'cccccccc')] })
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
    const h = makeManageHarness({})
    await attachClient(h)
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '排队正文')], lastDelivered: null })
    const pending = await h.registry.locateEntry('s1', { deliveryId: `u-${id}` })
    expect(pending).toEqual({ layer: 'pending', deliveryId: id, content: '排队正文' })

    expect(await h.registry.locateEntry('s1', { deliveryId: 'u-00000000-0000-4000-8000-000000000000' })).toBeNull()
    h.registry.dispose('s1')
  })

  it('locateEntry：content 只作 pending 键（命中 outbox 排队承诺；transcript 命中不改变判定）', async () => {
    const h = makeManageHarness({ entries: [userEntry(A, '独 特 正 文 已落记录', 'dddddddd')] })
    await attachClient(h)
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '独 特 正 文')], lastDelivered: null })
    const hit = await h.registry.locateEntry('s1', { content: '独 特 正 文' })
    expect(hit).toEqual({ layer: 'pending', deliveryId: id, content: '独 特 正 文' })
    h.registry.dispose('s1')
  })

  it('[C09-1] locateEntry：content 多条命中 → DeliveryLocateAmbiguousError（携带全部命中 id，拒绝默选）', async () => {
    const h = makeManageHarness({})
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
    const h = makeManageHarness({ entries: [userEntry(A, '别的条目', 'eeeeeeee')] })
    await attachClient(h)
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '排队正文')], lastDelivered: null })
    const hit = await h.registry.locateEntry('s1', { entryId: 'missing-id', deliveryId: `u-${id}` })
    expect(hit?.layer).toBe('pending')
    h.registry.dispose('s1')
  })

  it('locateEntry：transcript 读失败抛 DeliveryTranscriptReadError；无运行时返回 null', async () => {
    const h = makeManageHarness({})
    h.registry.getOrCreateDelivery('s1')
    h.client.getEntries = vi.fn(async () => {
      throw new Error('EACCES')
    })
    await expect(h.registry.locateEntry('s1', { entryId: 'aaaaaaaa' })).rejects.toBeInstanceOf(DeliveryTranscriptReadError)
    expect(await h.registry.locateEntry('no-runtime', { entryId: 'aaaaaaaa' })).toBeNull()
    h.registry.dispose('s1')
  })

  it('revokeQueued：outbox pending 撤销 + content 剥标记 + clearQueue 尽力收回', async () => {
    const h = makeManageHarness({ compacting: true })
    h.registry.getOrCreateDelivery('s1')
    h.registry.submit('s1', { content: '要撤回的正文', clientUuid: A })
    await h.flush()
    const id = h.outboxStore.load('s1').pending.find((m) => m.content === '要撤回的正文')?.messageId
    expect(id).toBeDefined()
    h.client.clearQueue.mockResolvedValue({ steering: [`要撤回的正文 ${markerLiteral(id!)}`], followUp: [] } as never)

    const outcome = await h.registry.revokeQueued('s1', `u-${id}`)
    expect(outcome).toEqual({ revoked: true, content: '要撤回的正文' })
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    expect(h.registry.entries('s1')?.active ?? []).toHaveLength(0) // 内核条目离场
    expect(h.client.clearQueue).toHaveBeenCalled()
    h.registry.dispose('s1')
  })

  it('revokeQueued：重启形态（outbox 在盘、内核条目缺席）本地撤销', async () => {
    const h = makeManageHarness({})
    h.registry.getOrCreateDelivery('s1')
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, '崩溃前排队的正文')], lastDelivered: null })
    const outcome = await h.registry.revokeQueued('s1', `u-${id}`)
    expect(outcome).toEqual({ revoked: true, content: '崩溃前排队的正文' })
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
    h.registry.dispose('s1')
  })

  it('editQueued：outbox 同 id 原位覆盖 + 释放后出站新文本', async () => {
    const h = makeManageHarness({})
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
    const h = makeManageHarness({})
    h.registry.getOrCreateDelivery('s1')
    const id = '9c1e2b3a-1111-4222-8333-444455556666'
    h.outboxStore.save('s1', { pending: [outboxRecord(id, 'RPC 编辑前')], lastDelivered: null })
    const edited = await h.registry.edit('s1', `u-${id}`, { content: 'RPC 编辑后' })
    expect(edited).toEqual({ edited: true })
    expect(h.outboxStore.load('s1').pending[0]?.content).toBe('RPC 编辑后')
    h.registry.dispose('s1')
  })

  it('终局守卫：非 pending id 不可覆盖/撤销（not-found）', async () => {
    const h = makeManageHarness({})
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
    const h = makeManageHarness({ compacting: true })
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
    const h = makeManageHarness({})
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
    const h = makeManageHarness({ store })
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



// ════════════════ 来源: src/services/session/__tests__/outbox-store.test.ts ════════════════

const OUTBOX_MESSAGE_ID = '123e4567-e89b-42d3-a456-426614174000'

function freshDir(): string {
  return join(tmpdir(), `outbox-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}

function validState(): string {
  return JSON.stringify({
    pending: [
      {
        messageId: OUTBOX_MESSAGE_ID,
        content: '正文',
        intent: 'steer',
        createdAt: 1,
        attempted: false,
      },
    ],
    lastDelivered: null,
  })
}

describe('outbox-store 读路径健壮性', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = join(freshDir(), 'sessions')
    mkdirSync(dataDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const storeOf = (): ReturnType<typeof createOutboxStore> => createOutboxStore({ dataDir })
  // 与 store 同公式：getSessionStoreDir(dataDir) = <dataDir>/ext-sessions/<sid>/outbox.json
  const fileOf = (): string => join(dataDir, 'ext-sessions', 'sid-1', 'outbox.json')
  const seed = (content: string): void => {
    mkdirSync(join(dataDir, 'ext-sessions', 'sid-1'), { recursive: true })
    writeFileSync(fileOf(), content)
  }

  it('合法状态往返：save → load 原样回读', () => {
    const store = storeOf()
    store.save('sid-1', JSON.parse(validState()))
    const loaded = store.load('sid-1')
    expect(loaded.pending).toHaveLength(1)
    expect(loaded.pending[0]!.messageId).toBe(OUTBOX_MESSAGE_ID)
    expect(loaded.lastDelivered).toBeNull()
  })

  it('pending 含 null 元素 → 整体隔离 + 空态（形状门逐元素，不抛不穿透）', () => {
    seed('{"pending":[null],"lastDelivered":null}')
    const loaded = storeOf().load('sid-1')
    expect(loaded).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
    expect(readdirSync(join(dataDir, 'ext-sessions', 'sid-1')).some((n) => n.startsWith('outbox.json.corrupt-'))).toBe(true)
  })

  it('pending 元素缺字段（messageId 非 uuid / attempted 缺失）→ 隔离 + 空态', () => {
    seed('{"pending":[{"messageId":"not-a-uuid","content":"x","intent":"steer","createdAt":1}],"lastDelivered":null}')
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })

  it('lastDelivered 畸形（数组形态）→ 隔离 + 空态', () => {
    seed('{"pending":[],"lastDelivered":[]}') 
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })

  it('路径被目录置换（非常规文件形态）→ lstat 前置门：不 readFileSync，隔离 + 空态', () => {
    mkdirSync(join(dataDir, 'ext-sessions', 'sid-1'), { recursive: true })
    mkdirSync(fileOf())
    const loaded = storeOf().load('sid-1')
    expect(loaded).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
    expect(readdirSync(join(dataDir, 'ext-sessions', 'sid-1')).some((n) => n.startsWith('outbox.json.corrupt-'))).toBe(true)
  })

  it('文件缺失 → 空态不抛、不隔离', () => {
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })
})

