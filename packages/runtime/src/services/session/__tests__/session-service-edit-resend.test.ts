/**
 * SessionService.editAndResend 装配集成测试（edit-resend 编排域装配面——
 * session-service.ts 的 EditResendOrchestrator 组装箭头 + editAndResend 委托行的唯一
 * 单测驱动点；编排本体语义见 edit-resend-orchestrator.test.ts 替身装配，不在此重复）。
 *
 * 装配 = 真实 SessionService（makeSessionService 最小构造，同 scalar-state-invalidation
 * 形态）+ 真实 MessageDispatcher + 真实 SessionDeliveryRegistry（post-inject）+ mock pi
 * client。用例锁定：
 * - 成功臂：svc.editAndResend → 编排全链（定位 → 清扫 → 信令 → 复核 → 失效 → 受理）→
 *   ok 回执（编辑稿本体出站 = 占用态事件边沿的内核投递语义，编排面断言到受理回执）；
 * - 复核拒绝臂：nav 命令无树回退副作用（替身 prompt 不 mutate 树）→ verify target-on-chain
 *   → nav-failed + 编辑稿零受理（受理后置于复核，结构性零出站）；
 * - 入口 busy 臂：occupancy 生成中置位 → 零受理零信令。
 */
import { describe, it, expect, vi } from 'vitest'
import { TAIJI_NAV_COMMAND } from '@taiji/shared'
import type { ServerMessage } from '@taiji/shared'
import { SessionService } from '../session-service.js'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import type { SessionDeliveryDeps } from '../session-delivery-registry.js'
import type { OutboxState } from '@zhushanwen/session-delivery'
import { applySessionOccupancyTransition } from '../event-interpreter.js'
import type { IManagedSessionView } from '../types.js'
import type { IMessageBroker } from '../../../interfaces.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { SkillInjector, SkillInjectionResult } from '../skill-injector.js'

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
async function makeHarness(opts: { rewind?: { target: string; parent: string | null } } = {}) {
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
    const h = await makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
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
    const h = await makeHarness() // 无 rewind = nav prompt 不 mutate 树
    const outcome = await h.svc.editAndResend(SID, 'e2', '编辑后的文本', EDIT_UUID)
    expect(outcome).toMatchObject({ ok: false, error: 'nav-failed', reason: 'verify: target still on active chain' })
    // 信令已发（复核前），受理后置未到达（编辑稿零受理结构性零出站）
    expect(h.promptCalls.some((t) => String(t).startsWith(`/${TAIJI_NAV_COMMAND}`))).toBe(true)
    await h.flush()
    expect(h.promptCalls.some((t) => t.includes('编辑后的文本'))).toBe(false)
    expect(h.published.some((m) => m.type === 'message.error')).toBe(false)
  })

  it('入口 busy 臂：occupancy 生成中置位 → 零受理零信令，回 busy（occupancy）', async () => {
    const h = await makeHarness()
    applySessionOccupancyTransition(h.view, null, 'generating')
    const outcome = await h.svc.editAndResend(SID, 'e2', '编辑后的文本', EDIT_UUID)
    expect(outcome).toMatchObject({ ok: false, error: 'busy', reason: 'session busy (occupancy)' })
    expect(h.promptCalls).toHaveLength(0)
  })
})
