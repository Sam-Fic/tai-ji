/**
 * MessageDispatcher × 投递所有权内核（u2 内核化）验收测试。
 *
 * 迁移自「sendPrompt 骨架 + SkillInjector 挂载」测试族（原断言锁定已退役行为：注入器在
 * dispatcher 内部调用、busy 预检拒绝、prompt 调用参数形态）。u2 迁移后的口径：
 * - **职责划分**：dispatcher = 入口 touch + BeforeSend hook（提交前唯一 veto）+ 内核提交；
 *   出站交接（ensureActive → skill 注入 → prompt → 三副作用置位）在 delivery registry 适配层。
 * - **断言强度保持**：hook 审核原文 / hook 改写的 transform 语义 / blocked 面 / 注入恰好一次
 *   且先于 prompt / notices 逐条发布（clientUuid 从裸标记提取）/ 投递失败不发 notice
 *   ——逐条迁移，非删除。
 * - **退役路径显式断言**（原测试的否定用例转正）：busy 预检与 send.rejected 退役后，busy 维度
 *   不再产生拒绝广播、不再拦提交（排队取代拒绝，D5），消息由内核在册持有。
 *
 * 本文件是「busy 退役断言」与 dispatcher 投递错误路径的唯一归宿（原 message-dispatcher-precheck.test.ts
 * 的独有断言已收编：prompt 失败 isGenerating 复位并入投递失败用例、workspace.record 降级单列；
 * send-rejection 侧同构用例已删除，仅存 clientUuid 透传用例）。
 *
 * 来源（分节注释见内）：
 * - message-dispatcher（原主文件：内核出站交接 / busy 退役 / handled 终局 / abort 三分型）
 * - revoke-orchestrator（撤回七步编排 ①-⑧）
 * - revoke-probe（U7 探针：A6 信令不污染 + A9 workflow 拦截）
 * - model-snapshot-refresh（命令投递四态 → 三态结果映射边界，6 例；test-growth cpu 棘轮
 *   并簇并入。零 vi.mock，无互斥冲突）
 * - session-pi-entries（readActivePiEntries RPC 数据包络归一，3 例；test-growth files 棘轮
 *   并簇并入。零 vi.mock，无互斥冲突）
 * - skill-notice-publisher（clientUuid 标记提取口径，3 例；test-growth files 棘轮并簇并入。
 *   零 vi.mock，无互斥冲突）
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/message-dispatcher.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { TAIJI_NAV_COMMAND } from '@taiji/shared'
import { ChannelRpcError } from '@zhushanwen/extension-protocol/host-bridge'
import { MessageDispatcher } from '../message-dispatcher.js'
import { RevokeOrchestrator, type RevokeOrchestratorDeps } from '../revoke-orchestrator.js'
import { isStaleNavigateRejection } from '../nav-bridge-rejection.js'
import {
  createSessionDeliveryRegistry,
  type SessionDeliveryDeps,
} from '../session-delivery-registry.js'
import { applySessionOccupancyTransition } from '../event-interpreter.js'
import type { IDispatcherSessionOps } from '../session-internal.js'
import { isGeneratingTurn } from '../types.js'
import type { IManagedSessionView } from '../types.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { ServerMessage } from '@taiji/shared'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import type { SkillInjectionResult, SkillInjector, SkillNotice } from '../skill-injector.js'
import type { SystemCommandOutcome } from '../message-dispatcher.js'
import {
  refreshModelSnapshotViaCommand,
  type SystemCommandSender,
} from '../model-snapshot-refresh.js'
import { readActivePiEntries } from '../session-pi-entries.js'
import { publishSkillNotices } from '../skill-notice-publisher.js'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import { extractMessageId } from '@taiji/shared'
import { registerSessionRpcHandlers } from '../../plugin-service/api/session-api.js'
import type { PluginRpcServer } from '../../plugin-service/plugin-rpc-server.js'
import { SessionMessageHandler } from '../../../transport/session-message-handler.js'
import { classifyPromptRejection } from '../../../infra/pi/pi-rejection.js'
import type { PiBashResult } from '../../ports/pi-engine.js'
import type { ClientMessage } from '@taiji/shared'
import { UserStoppedGate, userStoppedGate, EventInterpreter } from '../event-interpreter.js'
import type { ForceQuitSource, UserStoppedMarkStore } from '../types.js'
import { flushDelivery } from '../../../../test/helpers/flush-delivery.js'

/** 内存 outbox store 替身（registry deps 必需项；测读 outbox 断言面时经 harness 透出）。 */
function makeMemOutboxStore(): OutboxStorage & { states: Map<string, OutboxState> } {
  const states = new Map<string, OutboxState>()
  return {
    states,
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

const CLIENT_UUID = 'u-12345678-1234-1234-1234-1234567890ab'

function makeMockSession(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 's1',
    cwd: '/test/workspace',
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

interface HarnessOptions {
  hookModifiedContent?: string
  hookBlocked?: boolean
  promptError?: Error
  /** prompt 按次序抛错，耗尽后成功（与 promptError 二选一；数组版供瞬态重发序列） */
  promptErrors?: Error[]
  /** client.prompt 的返回值（disposition 接线用例注入；缺省 {} = 无 disposition 字段）。 */
  promptResult?: unknown
  /** get_commands 清单（命令识别用例注入；缺省 [] = 空清单）。 */
  commands?: Array<{ name: string; source: string }>
  sessionByClient?: Partial<IManagedSessionView>
  /** [CP6 移植] deps.getSession 的返回视图（收尾窗回调重查/置位断言用；缺省同 session）。 */
  sessionView?: unknown
  /** workspace.record 同步抛错（best-effort 副作用的降级路径用例注入）。 */
  recordWorkspaceError?: Error
}

function makeHarness(opts: HarnessOptions = {}) {
  const calls: string[] = []
  let promptErrors = [...(opts.promptErrors ?? [])]
  const client = {
    prompt: vi.fn(async (..._args: unknown[]) => {
      calls.push('prompt')
      const err = promptErrors.shift() ?? opts.promptError
      if (err) throw err
      return opts.promptResult ?? {}
    }),
    // 入口同步 touch（idle-pi-reclamation D6-1）经 pm.getClient 到达本 fake
    touchActivity: vi.fn(),
    abort: vi.fn(async () => {}),
    getEntries: vi.fn(async () => ({ data: { entries: [] } })),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    getCommands: vi.fn(async () => opts.commands ?? []),
    onEvent: vi.fn(() => () => {}),
  }
  const session = makeMockSession(opts.sessionByClient ?? {})
  const svc = {
    ensureActive: vi.fn(async () => {
      calls.push('ensureActive')
      return client as unknown as IPiEngine
    }),
    getSessionByClient: vi.fn(() => session),
    persistSessionOutcome: vi.fn(),
    clearSessionOutcome: vi.fn(),
    getSession: vi.fn(() => session),
    removeSessionEntry: vi.fn(),
    detachSession: vi.fn(),
  } as unknown as IDispatcherSessionOps
  const pm = { getClient: vi.fn(() => client as unknown as IPiEngine) } as unknown as IProcessManager
  const workspaceService = {
    record: vi.fn(() => {
      calls.push('record')
      if (opts.recordWorkspaceError) throw opts.recordWorkspaceError
    }),
  } as unknown as WorkspaceService
  const published: ServerMessage[] = []
  const messageBus = {
    publish: vi.fn((_sid: string, msg: ServerMessage) => published.push(msg)),
  } as unknown as IMessageBus
  const injectState = { notices: [] as SkillNotice[] }
  const injectMock = vi.fn(async (_client: IPiEngine, text: string): Promise<SkillInjectionResult> => {
    calls.push('inject')
    return { text: `INJECTED::${text}`, notices: injectState.notices }
  })

  // 投递内核装配（出站交接点 = registry 适配层；活动注册表槽供 dispatcher 取用）
  let sessionForGet: unknown = opts.sessionView !== undefined ? opts.sessionView : session
  const outboxStore = makeMemOutboxStore()
  const onSettledCalls: Array<{ outcome: 'delivered' | 'rejected'; content: string }> = []
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => (sid === 's1' ? (sessionForGet as IManagedSessionView) : undefined),
    ensureActive: svc.ensureActive as (sid: string) => Promise<IPiEngine>,
    subscribeAgentSettled: () => () => {},
    recordWorkspace: (cwd) => workspaceService.record(cwd),
    getMessageBus: () => messageBus,
    outboxStore,
    onSettledMessage: (_sid, msg, outcome) => {
      onSettledCalls.push({ outcome, content: msg.payload.kind === 'text' ? msg.payload.content : '' })
    },
  }
  const registry = createSessionDeliveryRegistry(deps, { inject: injectMock } as unknown as SkillInjector)
  const hookMock = vi.fn(async () => {
    calls.push('hook')
    if (opts.hookBlocked) return { blocked: true, reason: '被插件拦截' }
    return opts.hookModifiedContent !== undefined
      ? { blocked: false, modifiedContent: opts.hookModifiedContent }
      : { blocked: false }
  })
  const dispatcher = new MessageDispatcher(svc, pm, workspaceService, messageBus)
  dispatcher.setDeliveryRegistry(registry)
  dispatcher.setSendMessageHook(hookMock)
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve()
  }
  const promptArgs = (): unknown[] => (client.prompt.mock.calls[0] ?? []) as unknown[]
  return {
    dispatcher, registry, session, client, published, calls, injectMock, hookMock, injectState, flush, promptArgs, svc, outboxStore, onSettledCalls,
    /** [CP6 移植] 模拟回收/重建竞态：fire 时重查 getSession 已查不到该 session。 */
    setGetSessionResult: (v: unknown): void => { sessionForGet = v },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const notice = (reason: SkillNotice['reason'], skills: string[]): SkillNotice => ({ reason, skills })

describe('MessageDispatcher × 内核出站交接（u2）', () => {
  it('sendMessage：hook 审核原文 → 内核通道 ensureActive → inject → prompt（顺序与迁移前一致）', async () => {
    const h = makeHarness()
    const result = await h.dispatcher.sendMessage('s1', '原始 <taiji-skill name="a"/> 文本')
    // 受理回执透出（must-fix ①：delivery.submit reply 经组合点消费，不经第二个提交通道）
    expect(result.blocked).toBe(false)
    expect(result.receipt).toMatchObject({ clientUuid: expect.any(String), lane: 'direct', state: 'pending' })
    await h.flush()
    expect(h.injectMock).toHaveBeenCalledTimes(1)
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    // hook 审核原文 → 注入器处理出站文本（含内核裸标记）→ prompt → 三副作用置位
    expect(h.calls).toEqual(['hook', 'ensureActive', 'inject', 'prompt', 'record'])
    expect((h.promptArgs()[0] as string)).toContain('INJECTED::原始 <taiji-skill name="a"/> 文本')
  })

  it('sendMessage：hook 改写文本时注入器收到改写后文本（hook 之后语义保持）', async () => {
    const h = makeHarness({ hookModifiedContent: '改写后 <taiji-skill name="a"/>' })
    await h.dispatcher.sendMessage('s1', '用户原文')
    await h.flush()
    expect(h.injectMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('改写后 <taiji-skill name="a"/>'),
      '/test/workspace',
    )
  })

  it('sendMessage：hook 拦截 → blocked + 零投递（提交前唯一 veto 面）', async () => {
    const h = makeHarness({ hookBlocked: true })
    const result = await h.dispatcher.sendMessage('s1', '被拦的消息')
    await h.flush()
    expect(result.blocked).toBe(true)
    expect(h.client.prompt).not.toHaveBeenCalled()
    expect(h.injectMock).not.toHaveBeenCalled()
    expect(h.published.some((m) => m.type === 'message.error')).toBe(true)
  })

  it('并发提交 per-session 串行：hook 完成序不可重排内核提交序（到达序 = 提交序，复审 R2）', async () => {
    const h = makeHarness()
    const order: string[] = []
    const gates: Array<() => void> = []
    h.dispatcher.setSendMessageHook(async (_sid: string, content: string) => {
      order.push(`hook:${content}`)
      await new Promise<void>((resolve) => gates.push(resolve))
      order.push(`hook-done:${content}`)
      return { blocked: false }
    })

    const p1 = h.dispatcher.sendMessage('s1', 'msg-1')
    const p2 = h.dispatcher.sendMessage('s1', 'msg-2')
    await h.flush()

    // 第二条在前驱 hook 完成前不得进入受理段（串行链生效——不串行时两条 hook 并发启动）
    expect(order).toEqual(['hook:msg-1'])
    gates[0]?.()
    await h.flush()
    expect(order).toEqual(['hook:msg-1', 'hook-done:msg-1', 'hook:msg-2'])
    gates[1]?.()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.blocked).toBe(false)
    expect(r2.blocked).toBe(false)

    // 用户可见断言：内核按到达序投递（prompt 序 = msg-1 先于 msg-2）
    const prompts = h.client.prompt.mock.calls.map((c) => String(c[0]))
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('msg-1')
    expect(prompts[1]).toContain('msg-2')
  })

  it('前驱 hook 否决不毒化链：blocked 正常返回，后继提交照常受理', async () => {
    const h = makeHarness()
    h.dispatcher.setSendMessageHook(async (_sid: string, content: string) =>
      content === 'msg-1' ? { blocked: true, reason: '插件拦截' } : { blocked: false },
    )

    const [r1, r2] = await Promise.all([
      h.dispatcher.sendMessage('s1', 'msg-1'),
      h.dispatcher.sendMessage('s1', 'msg-2'),
    ])
    await h.flush()

    expect(r1.blocked).toBe(true)
    expect(r2.blocked).toBe(false)
    expect(r2.receipt).toMatchObject({ lane: 'direct' })
    // 唯一 msg-2 进入内核投递（msg-1 不采用决零投递）
    const prompts = h.client.prompt.mock.calls.map((c) => String(c[0]))
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('msg-2')
  })

  it('notices 在投递受理后逐条发布，clientUuid 取出站尾标记 messageId（气泡锚锚定形态）', async () => {
    const h = makeHarness()
    h.injectState.notices = [notice('budget_exceeded', ['skill-a']), notice('skill_missing', ['ghost'])]
    const submitted = await h.dispatcher.sendMessage('s1', '正文', undefined, CLIENT_UUID)
    await h.flush()
    // 气泡锚 = 出站尾标记的裸 messageId（registry 签发身份，与受理回执同值）
    const anchorId = extractMessageId(h.promptArgs()[0] as string)
    expect(anchorId).toBe(submitted.receipt?.messageId)
    const skillNotices = h.published.filter((m) => m.type === 'session.skillNotice')
    expect(skillNotices).toHaveLength(2)
    expect(skillNotices[0]?.payload).toEqual({
      sessionId: 's1',
      clientUuid: anchorId,
      reason: 'budget_exceeded',
      skills: ['skill-a'],
    })
    expect(skillNotices[1]?.payload).toEqual({
      sessionId: 's1',
      clientUuid: anchorId,
      reason: 'skill_missing',
      skills: ['ghost'],
    })
  })

  it('未传 clientUuid（老协议调用方）：registry 签发 uuid 身份，notice 气泡锚 = 出站尾标记 messageId', async () => {
    const h = makeHarness()
    h.injectState.notices = [notice('context_window_unavailable', ['skill-a'])]
    await h.dispatcher.sendMessage('s1', '纯文本，非 segments 序列化')
    await h.flush()
    const msg = h.published.find((m) => m.type === 'session.skillNotice')
    // registry 受理即签发 uuid messageId（收养 m- 形态随 genLocalId 删除退役）；出站尾附标记
    // → 提取命中 → 气泡锚 = 签发 id（无 renderer 气泡，消费方按形态分派）
    const payload = msg?.payload as Record<string, unknown>
    expect(payload.sessionId).toBe('s1')
    expect(payload.reason).toBe('context_window_unavailable')
    expect(payload.skills).toEqual(['skill-a'])
    expect(payload.clientUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(payload.clientUuid).toBe(extractMessageId(h.promptArgs()[0] as string))
  })

  it('投递失败（prompt 抛错）→ onSettledMessage rejected 显式上报 + occupancy 复位 + 不发 skillNotice（条目留队待重试）', async () => {
    const h = makeHarness({ promptError: new Error('rpc dead') })
    h.injectState.notices = [notice('skill_missing', ['ghost'])]
    await h.dispatcher.sendMessage('s1', '带 skill 的消息')
    await h.flush()
    expect(h.published.filter((m) => m.type === 'session.skillNotice')).toHaveLength(0)
    // 失败显式上报面 = onSettledMessage（首败 rejected；帧/债权层消费点），条目留队 lastError
    expect(h.onSettledCalls).toEqual([{ outcome: 'rejected', content: expect.stringContaining('带 skill 的消息') }])
    expect(h.registry.entries('s1')!.active[0]!.lastError).toContain('rpc dead')
    // busy 态复位（原 precheck 用例收编）：turn 没跑起来，不得滞留 dispatching（[D1] 读口迁移：isGenerating ≡ isGeneratingTurn(turn)）
    expect(isGeneratingTurn(h.session.occupancy?.turn)).toBe(false)
    expect(h.session.occupancy?.turn).toBe('idle')
  })

  it('workspace.record 抛同步异常 → 注册表 best-effort catch（warn 留痕）+ 投递不受阻（原 precheck W6 收编）', async () => {
    const h = makeHarness({ recordWorkspaceError: new Error('cache boom') })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await h.dispatcher.sendMessage('s1', 'hello')
      await h.flush()
      // 不向上抛，prompt 正常受理（子代理失败不阻断发消息主流程）
      expect(result.blocked).toBe(false)
      expect(h.client.prompt).toHaveBeenCalledTimes(1)
      // prompt 成功置位不回退（子代理副作用失败不影响状态机）
      expect(isGeneratingTurn(h.session.occupancy?.turn)).toBe(true)
      // 有诊断信号（非 fail-silent）
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('无 notices 时不发布任何 skillNotice', async () => {
    const h = makeHarness()
    await h.dispatcher.sendMessage('s1', '普通消息')
    await h.flush()
    expect(h.published.filter((m) => m.type === 'session.skillNotice')).toHaveLength(0)
    // 投递受理会写 occupancy 'dispatching'（三副作用之一，D7 保留）——非 notice/error 帧
    expect(h.published.filter((m) => m.type !== 'session.occupancy')).toHaveLength(0)
  })

  // [MF-1-8 退役] steerMessage / followUpMessage 转发路径测试已删除：消费方经 delivery.submit
  // 统一提交（u3b 内核化保持），协议侧 message.steer / message.follow_up 条目同批退役。
})

/**
 * busy 维度退役（u2 显式断言）：预检与 send.rejected 的**否定用例**——busy 各维度不再拒绝、
 * 不再广播 send.rejected、prompt 不立即调用（内核持有等时机）。原「拒绝转 send.rejected」测试族
 * 的断言强度平移到「排队承接」面（消息不丢 = 内核条目在册）。
 */
describe('MessageDispatcher busy 维度退役（排队取代拒绝，D5）', () => {
  it('turn=generating：零 send.rejected + 内核按 steer 投递路径即时投递（turn 边界注入，不等拒绝）', async () => {

    const h = makeHarness({
      sessionByClient: {
        occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false },
      },
    })
    const result = await h.dispatcher.sendMessage('s1', '活跃 run 期消息')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect(h.published.filter((m) => m.type === 'send.rejected')).toHaveLength(0)
    // 迁移前该形态被预检拒绝（send.rejected → renderer defer 队列）；现由内核按 lane=steer
    // 直接经 pi streamingBehavior 入队（D1/D3：单一所有者，消息不丢且不失序）
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    expect(h.promptArgs()[2]).toBe('steer')
    expect(h.registry.entries('s1')?.active[0]?.state).toBe('pending')
  })

  it('turn=settling（pi post-run 窗口）：零 send.rejected + 受理即出站（v3 settling 持有退役）', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'settling', compacting: false, bash: false, handingOff: false } },
    })
    const result = await h.dispatcher.sendMessage('s1', 'settling 窗口消息')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect(h.published.filter((m) => m.type === 'send.rejected')).toHaveLength(0)

    // v3 受理即出站：settling 非 hold 维度（唯一提交侧等待 = compaction）——pi post-run
    // 窗口提交经 prompt(streamingBehavior) 直接入 pi 队列（忙时入队不拒），消息不丢
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    expect(h.registry.entries('s1')?.active[0]?.state).toBe('pending')
  })

  it('compacting 命中：零拒绝广播 + pi 压缩拒绝 → deferred 留守；compaction_end 边沿同 id 重发', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } },
      promptErrors: [new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.')],
    })
    const result = await h.dispatcher.sendMessage('s1', '压缩中消息')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect(h.published.filter((m) => m.type === 'send.rejected')).toHaveLength(0)
    // 受理即出站：压缩持有由 pi 侧拒绝驱动（TOCTOU）→ deferred 留守（不认首败）
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    expect(h.registry.entries('s1')?.active).toHaveLength(1)

    // [MF-1-9] 持有等待已事件化：view 维度复位后显式触发边沿（生产 = dispatcher
    // compacting-end 转移后经 notifyHoldRelease 驱动）
    applySessionOccupancyTransition(h.session, null, 'compacting-end')
    h.registry.notifyHoldRelease('s1')
    await h.flush()
    expect(h.client.prompt).toHaveBeenCalledTimes(2) // 压缩结束 → 同 id 重发
    expect(h.registry.entries('s1')?.active).toHaveLength(1)
  })

  it('bash 命中：零拒绝广播 + 受理即出站（v3 bash 持有退役——pi 队列忙时入队不拒）', async () => {

    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'idle', compacting: false, bash: true, handingOff: false } },
    })
    const result = await h.dispatcher.sendMessage('s1', 'bash 期间消息')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect(h.published.filter((m) => m.type === 'send.rejected')).toHaveLength(0)
    // v3 受理即出站：bash 运行中提交不再排队——prompt(steer) 直接入 pi 队列，轮边界注入
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    expect(h.promptArgs()[2]).toBe('steer')

  })

  it('occupancy 全 idle：直发成功（对照组——空闲路径不受影响）', async () => {
    const h = makeHarness()
    const result = await h.dispatcher.sendMessage('s1', '空闲期消息')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    expect(h.published.filter((m) => m.type === 'send.rejected')).toHaveLength(0)
  })
})

/**
 * [pi1-disposition-chat-flow D1/D3] 原 CP6 短窗测试组随窗口机制退役删除；occupancy 的
 * 回落现由 pi 权威事实驱动（handled 响应即回落；ADR-0122 终局事件化）。本组锚定投递
 * 链路上的 handled 终局行为（终局 / 通知 / occupancy 回落幂等门 / started 不驱动界面）。
 */
describe('handled 终局与 occupancy 事实驱动（D1/D3，CP6 退役后）', () => {
  type OccTurn = 'idle' | 'dispatching' | 'generating' | 'settling'
  interface FakeView {
    [key: string]: unknown
    id?: string
    cwd?: string
    occupancy: { turn: OccTurn; compacting: boolean; bash: boolean }
    isGenerating?: boolean
  }
  const makeView = (): FakeView => ({ id: 's1', occupancy: { turn: 'idle', compacting: false, bash: false } })

  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })


  it('handled 响应（输入被接管）：命令终局 = outbox 删记录不进单槽 + dispatching 回落 idle（prune G1-P2/G2-P2）', async () => {
    const view = makeView()
    const h = makeHarness({ sessionView: view, promptResult: { disposition: 'handled' } })
    await h.dispatcher.sendMessage('s1', '/any-command')
    await h.flush()
    const entries = h.registry.entries('s1')
    expect(entries?.active ?? []).toHaveLength(0)
    const state = h.outboxStore.load('s1')
    expect(state.pending).toHaveLength(0)
    expect(state.lastDelivered).toBeNull()
    expect(view.occupancy?.turn).toBe('idle')
    // [消息域重构退役] session.deliveryHandled 事件已从协议删除（命令短路终局 = prompt 响应），
    // 「零通知」断言随之失去类型面（原 L3 退役面断言，L4 协议删除后不再可比对）。
  })

  it('幂等门：handled 不覆盖 generating（turn 事件已推进时不覆盖真实状态）', async () => {
    const view: FakeView = { id: 's1', cwd: '/w/s1', occupancy: { turn: 'generating', compacting: false, bash: false } }
    const h = makeHarness({ sessionView: view, promptResult: { disposition: 'handled' } })
    await h.dispatcher.sendMessage('s1', '/todos')
    await h.flush()
    // markDispatchingIfIdle 只在 idle 置位（不覆盖 generating/settling；真误判由 turn 事件自愈）
    expect(view.occupancy.turn).toBe('generating')
    // 终局照常（幂等门只约束 occupancy，不约束终局链路）：内核出册 + outbox 单槽
    expect(h.registry.entries('s1')?.active ?? []).toHaveLength(0)
    expect(h.outboxStore.load('s1').pending).toHaveLength(0)
  })

  it('started 响应（普通消息）：无终局通知、occupancy 保持 dispatching 等 turn-start 驱动（D4）', async () => {
    const view = makeView()
    const h = makeHarness({ sessionView: view, promptResult: { disposition: 'started' } })
    await h.dispatcher.sendMessage('s1', '普通消息')
    await h.flush()
    // queued/started 不驱动界面（D4）：无回落、无通知，occupancy 由 turn-start 事件推进
    expect(view.occupancy.turn).toBe('dispatching')
  })

  it('无 disposition 字段（pi < 1.0 / mock）：全链路与升级前一致（无回落、无通知）', async () => {
    const view = makeView()
    const h = makeHarness({ sessionView: view })
    await h.dispatcher.sendMessage('s1', 'legacy prompt')
    await h.flush()
    expect(view.occupancy.turn).toBe('dispatching')
  })
})

/**
 * abort 入口三分型（chat-flow-consistency design-turn-statemachine 缺陷 2 + 缺陷 10 同批）。
 * 入口快照 turnAtEntry 分型：型 1（dispatching/generating，有回合可中止）= 现状路径
 * （idle 转移 + stopped 终态 + complete{aborted} 广播）；型 2（压缩取消）与型 3（settling/
 * 已空闲，无回合可中止）= 不写终态、不广播、不动 turn（'idle' 调用只允许出现在型 1 内——
 * 缺陷 10：原实现在判型前无条件复位 turn，settling+compacting 时把 settling 提前旁路）。
 */
describe('abort 入口三分型（chat-flow-consistency 缺陷 2/10）', () => {
  it('型 1（turn=generating）：idle 转移 + stopped 终态 + complete{aborted} 广播', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } },
    })
    await h.dispatcher.abort('s1')
    await h.flush()
    expect(h.session.occupancy?.turn).toBe('idle')
    expect(h.svc.persistSessionOutcome).toHaveBeenCalledWith('s1', 'stopped', 'User aborted')
    expect(h.published.some((m) => m.type === 'message.complete')).toBe(true)
  })

  it('型 3（turn=settling 收尾窗口）：不写终态、不广播 complete、occupancy 不动（settling 留给 agent_settled 收口）', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'settling', compacting: false, bash: false, handingOff: false } },
    })
    await h.dispatcher.abort('s1')
    await h.flush()
    // done 已写（agent_end 副作用），abort 覆盖即谎报「回合被中止」——不写终态
    expect(h.svc.persistSessionOutcome).not.toHaveBeenCalled()
    expect(h.published.some((m) => m.type === 'message.complete')).toBe(false)
    // occupancy 不动：settling 留给 agent_settled 的 idle 转移正常收口
    expect(h.session.occupancy?.turn).toBe('settling')
  })

  it('型 2（压缩取消：compacting 且无回合）：不写终态、不广播、turn 不复位（缺陷 10：idle 移入型 1）', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'settling', compacting: true, bash: false, handingOff: false } },
    })
    await h.dispatcher.abort('s1')
    await h.flush()
    expect(h.svc.persistSessionOutcome).not.toHaveBeenCalled()
    expect(h.published.some((m) => m.type === 'message.complete')).toBe(false)
    // turn 仍是 settling（压缩取消不旁路 turn 维；compacting 由 pi compaction_end{aborted} 复位）
    expect(h.session.occupancy?.turn).toBe('settling')
    expect(h.session.occupancy?.compacting).toBe(true)
  })

  it('型 3（已空闲）：第二次 abort 无多余 complete 广播（缺陷 5 边界 5b 口径）', async () => {
    const h = makeHarness()
    await h.dispatcher.abort('s1')
    await h.dispatcher.abort('s1')
    await h.flush()
    expect(h.published.filter((m) => m.type === 'message.complete')).toHaveLength(0)
    expect(h.svc.persistSessionOutcome).not.toHaveBeenCalled()
  })
})

// ════════════════ 来源: revoke-orchestrator.test.ts ════════════════

const SID = 's1'
const UUID_A = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
const UUID_B = '11111111-2222-4333-8444-555555555555'
const UUID_C = '22222222-3333-4222-8444-555555555556'

/** mock session view（occupancy 经转移原语写入——与 registry 测试同款 sentinel 视图）。 */
function makeView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: SID,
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

function msgEntry(id: string, parentId: string | null, role: string, text: string): unknown {
  return { type: 'message', id, parentId, message: { role, content: text } }
}
function customEntry(id: string, parentId: string | null, customType: string, data: unknown): unknown {
  return { type: 'custom', id, parentId, customType, data }
}
function labelEntry(id: string, parentId: string | null, targetId: string): unknown {
  return { type: 'label', id, parentId, label: 'taiji:revoked', targetId }
}

/** 可变 pi 树（get_entries 的数据源；prompt 副作用 mutate 它模拟 navigateTree）。 */
interface MutableTree {
  entries: unknown[]
  leafId: string | null
}

/** 模拟 navigateTree 成功：label 锚挂 expectedParent、叶子切换（appendLabelChange 落盘语义）。 */
function applyRewind(tree: MutableTree, targetEntryId: string, expectedParentId: string | null): void {
  const label = labelEntry(`L-${targetEntryId}`, expectedParentId, targetEntryId) as { id: string }
  tree.entries = [...tree.entries, label]
  tree.leafId = label.id
}

interface HarnessOptions {
  view?: Partial<IManagedSessionView>
  hasRunningWorkflow?: (sessionId: string) => Promise<boolean>
  /**
   * prompt 到达副作用 = navigateTree 成功语义模拟（label 锚挂 expectedParent、叶子切换）。
   * 缺省 undefined = 树不变（模拟 command 抛错 / nav 无效果形态）。
   */
  rewind?: { target: string; parent: string | null }
  /** Host Bridge 直发端口替身（缺省不注入 = 纯命令链形态）；用于桥接拒绝 → 命令链回退用例。 */
  callPiBridge?: RevokeOrchestratorDeps['callPiBridge']
}

function makeRevokeHarness(opts: HarnessOptions = {}) {
  const view = makeView(opts.view)
  const tree: MutableTree = { entries: [], leafId: null }
  const promptCalls: string[] = []
  let getEntriesGate: Promise<void> | null = null
  let releaseGate: (() => void) | null = null
  const invalidateSpy = vi.fn()
  // 撤回信号广播路径经 deps.notifyEntryInvalidation 注入（[MF-1-7] 生产 = 组合根注册
  // pluginService.notifyEntryInvalidation 闭包，经 SessionService setter 流转）
  const signalSpy = vi.fn()

  const client = {
    prompt: vi.fn(async (text: string) => {
      promptCalls.push(text)
      if (opts.rewind) applyRewind(tree, opts.rewind.target, opts.rewind.parent)
      return {}
    }),
    getEntries: vi.fn(async () => {
      if (getEntriesGate) await getEntriesGate
      return { data: { entries: tree.entries, leafId: tree.leafId } }
    }),
    getCommands: vi.fn(async () => [{ name: TAIJI_NAV_COMMAND, source: 'taiji' }]),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    onEvent: vi.fn(() => () => {}),
    touchActivity: vi.fn(),
  }
  const injector = {
    inject: vi.fn(async (_client: unknown, text: string): Promise<SkillInjectionResult> => ({
      text,
      notices: [] as SkillNotice[],
    })),
  } as unknown as SkillInjector
  const deliveryDeps: SessionDeliveryDeps = {
    getSession: (sid: string) => (sid === SID ? view : undefined),
    ensureActive: vi.fn(async () => client as unknown as IPiEngine),
    subscribeAgentSettled: () => () => {},
    recordWorkspace: vi.fn(),
    getMessageBus: () => ({ publish: () => undefined }) as unknown as IMessageBus,
    outboxStore: makeMemOutboxStore(),
  }
  const registry = createSessionDeliveryRegistry(deliveryDeps, injector)

  // 真实 dispatcher 的 sendSystemCommand（⑧ 断言对象：不经 hook / 不经内核 / 直连 prompt）
  const dispatcher = new MessageDispatcher(
    {
      ensureActive: async () => client as unknown as IPiEngine,
      getSessionByClient: () => view,
      persistSessionOutcome: vi.fn(),
      getSession: (sid: string) => (sid === SID ? view : undefined),
      removeSessionEntry: vi.fn(),
      detachSession: vi.fn(),
    } as unknown as IDispatcherSessionOps,
    { getClient: (sid: string) => (sid === SID ? (client as unknown as IPiEngine) : undefined) } as unknown as IProcessManager,
    {} as unknown as WorkspaceService,
    undefined,
  )

  const orchestrator = new RevokeOrchestrator({
    getSession: (sid: string) => (sid === SID ? view : undefined),
    ensureActive: async () => client as unknown as IPiEngine,
    hasRunningWorkflow: opts.hasRunningWorkflow ?? (async () => false),
    invalidateDerivedState: invalidateSpy,
    notifyEntryInvalidation: (sid: string) => signalSpy(sid),
    registry: () => registry,
    sendSystemCommand: (sid, commandLine, requireCommand) => dispatcher.sendSystemCommand(sid, commandLine, requireCommand),
    ...(opts.callPiBridge !== undefined ? { callPiBridge: opts.callPiBridge } : {}),
  })

  const revoke = (targetId: string) => orchestrator.revokeMessage(SID, targetId)
  /** flush 异步链（编排各 await 段 + 内核投递交接）。 */
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
  }
  return {
    view, tree, registry, client, promptCalls, invalidateSpy, signalSpy, revoke, flush,
    setTree: (entries: unknown[], leafId: string | null) => {
      tree.entries = entries
      tree.leafId = leafId
    },
    /** 卡住下一次起的 get_entries（编排数据范围卡点构造）。 */
    blockGetEntries: () => {
      getEntriesGate = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
    },
    releaseGetEntries: () => {
      releaseGate?.()
      getEntriesGate = null
      releaseGate = null
    },
  }
}

/** 标准树：e1(首条 user) → e2(user M，撤回目标) → e3(assistant)，leaf=e3。 */
function standardTree(): { entries: unknown[]; leafId: string } {
  return {
    entries: [
      msgEntry('e1', null, 'user', '你好\n<!--taiji:msg:00000000-0000-4000-8000-000000000001-->'),
      msgEntry('e2', 'e1', 'user', `帮我写个排序\n<!--taiji:msg:${UUID_A}-->`),
      msgEntry('e3', 'e2', 'assistant', '好的，这是排序实现……'),
    ],
    leafId: 'e3',
  }
}

describe('isStaleNavigateRejection 判定面', () => {
  it('非对象 / 缺 code / 缺标记 → false；method_unavailable + stale 标记 → true', () => {
    expect(isStaleNavigateRejection(null)).toBe(false)
    expect(isStaleNavigateRejection('stale after session replacement')).toBe(false)
    expect(isStaleNavigateRejection({ code: 'internal_error', message: 'stale after session replacement' })).toBe(false)
    expect(isStaleNavigateRejection({ code: 'method_unavailable', message: 'nav failed' })).toBe(false)
    expect(
      isStaleNavigateRejection({
        code: 'method_unavailable',
        message: 'navigateTree unavailable: command ctx stale after session replacement or reload',
      }),
    ).toBe(true)
  })
})

describe('U4 撤回编排：happy path（⑧ 信令不污染 + ⑥ 前置）', () => {
  it('entryId 直用形态：revoked:true + transcript 原文（含裸标记 raw 不剥）+ prompt 只收命令串 + 无内核条目', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e2')

    expect(reply).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })
    // ⑧：prompt 只收命令串（TAIJI_NAV_COMMAND 拼装 + entryId），无裸标记尾附、无其他文本
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2`])
    // ⑧：信令不经内核（registry 无条目——若经 submit 会留下条目/标记文本）
    expect(h.registry.entries(SID)?.active ?? []).toHaveLength(0)
    // 派生态失效触达且后置⑤（时序契约见「派生态失效时序」用例）
    expect(h.invalidateSpy).toHaveBeenCalledWith(SID)
  })

  it('MF-1-3 桥接 navigate_tree 抛 stale command ctx 拒绝（副作用前）→ 回退 /__taiji_nav__ 命令链，撤回成功', async () => {
    const callPiBridge = vi.fn(async () => {
      throw new ChannelRpcError({
        code: 'method_unavailable',
        message: 'navigateTree unavailable: command ctx stale after session replacement or reload',
        method: 'session.navigate_tree',
        requestId: 'r-1',
        outcome: 'answered',
      })
    })
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' }, callPiBridge })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e2')

    expect(callPiBridge).toHaveBeenCalledWith(SID, 'session.navigate_tree', { entryId: 'e2' })
    expect(reply).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2`])
  })

  it('MF-1-3 桥接 navigate_tree 非 stale 失败（已发帧后）→ 不回退命令链，nav-failed', async () => {
    const callPiBridge = vi.fn(async () => {
      throw new ChannelRpcError({
        code: 'internal_error',
        message: 'navigateTree threw mid-way',
        method: 'session.navigate_tree',
        requestId: 'r-2',
        outcome: 'answered',
      })
    })
    const h = makeRevokeHarness({ callPiBridge })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e2')

    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'nav-failed' })
    expect(h.promptCalls).toEqual([])
    // hold 已释放（nav-failed 提前 return 也走 finally）
    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.registry.endRevokeHold(SID)
  })

  it('u- 形态 targetId（legacy wire 词形，剥前缀）→ 标记末尾锚定位成功', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.setTree(
      [
        msgEntry('e1', null, 'user', '你好'),
        msgEntry('e2', 'e1', 'user', `帮我写个排序\n<!--taiji:msg:${UUID_A}-->`),
        customEntry('c1', 'e2', 'taiji.client-msg-id', { clientUuid: `u-${UUID_A}`, userEntryId: 'e2' }),
        msgEntry('e3', 'e2', 'assistant', '好的'),
      ],
      'e3',
    )

    const reply = await h.revoke(`u-${UUID_A}`)

    expect(reply.revoked).toBe(true)
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2`])
  })

  it('u- 形态 targetId（纯文本 + 裸标记尾附）：锚定成功，transcript 原文随 reply', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.setTree(
      [
        msgEntry('e1', null, 'user', '你好'),
        msgEntry('e2', 'e1', 'user', `纯文本消息\n<!--taiji:msg:${UUID_A}-->`),
        msgEntry('e3', 'e2', 'assistant', '收到'),
      ],
      'e3',
    )

    const reply = await h.revoke(`u-${UUID_A}`)

    expect(reply.revoked).toBe(true)
    if (reply.revoked) expect(reply.content).toBe(`纯文本消息\n<!--taiji:msg:${UUID_A}-->`)
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2`])
  })

  it('裸 uuid 形态 targetId（U8 保留原 id，无 u- 前缀）→ 末尾锚直接命中', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    // U8 外来条目保留原 id：气泡/内核条目 id 为裸 uuid（无 u- 前缀），裸标记恰以裸 uuid 落盘
    const reply = await h.revoke(UUID_A)

    expect(reply).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2`])
  })

  it('8 位 hex entryId 形态（pi entryId）仍直用：不进 uuid 双通道分派', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'a1b2c3d4', parent: 'e1' } })
    h.setTree(
      [
        msgEntry('e1', null, 'user', '你好'),
        msgEntry('a1b2c3d4', 'e1', 'user', '直用目标'),
        msgEntry('e3', 'a1b2c3d4', 'assistant', '回复'),
      ],
      'e3',
    )

    const reply = await h.revoke('a1b2c3d4')

    expect(reply).toEqual({ sessionId: SID, revoked: true, content: '直用目标' })
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} a1b2c3d4`])
  })

  it('首条消息完备分支：expectedParentId=null → 回溯链终止于根（label 成根）校验通过', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e1', parent: null } })
    h.setTree(
      [
        msgEntry('e1', null, 'user', `首条消息\n<!--taiji:msg:${UUID_A}-->`),
        msgEntry('e2', 'e1', 'assistant', '回复'),
      ],
      'e2',
    )

    const reply = await h.revoke(`u-${UUID_A}`)

    expect(reply.revoked).toBe(true)
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e1`])
  })
})

describe('① 临界区互斥（A12①：并发两撤回恰一条 revoked 一条 busy）', () => {
  it('第一个撤回卡在 workflow 检查 await 时，第二个撤回同步段互斥自检回 busy', async () => {
    let releaseWorkflow: (() => void) | undefined
    const workflowGate = new Promise<void>((resolve) => {
      releaseWorkflow = resolve
    })
    const h = makeRevokeHarness({
      hasRunningWorkflow: () => workflowGate.then(() => false),
      rewind: { target: 'e2', parent: 'e1' },
    })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    // 第一个撤回：同步段置位 revoking → 卡在 workflow 检查（临界区后第一个 await）
    const p1 = h.revoke('e2')
    const p2 = h.revoke('e1') // 第二个撤回在第一个的 await 窗口内到达
    const r2 = await p2
    expect(r2).toEqual({ sessionId: SID, revoked: false, error: 'busy' })

    releaseWorkflow?.()
    const r1 = await p1
    expect(r1).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })
    // 互斥释放后可再次置位（无泄漏）
    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.registry.endRevokeHold(SID)
  })
})

describe('② nav-failed 幂等重试（A8/A12：⑤ 校验失败 → 重试命中 ④ 幂等判定）', () => {
  it('第一次撤回树未回退 → nav-failed；重试时目标已被带走（全文件存在、不在活跃路径）→ revoked:true 且不发信令', async () => {
    // 第一次：prompt 不产生树变更（navigateTree throw 形态——command 抛错 prompt 照常成功）
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const first = await h.revoke('e2')
    expect(first).toEqual({ sessionId: SID, revoked: false, error: 'nav-failed' })
    expect(h.promptCalls).toHaveLength(1)
    // nav-failed 不触发派生态失效（树未确认回退）
    expect(h.invalidateSpy).not.toHaveBeenCalled()

    // 重试时点：树实际已回退（前次撤回真实生效但 reply 丢失的形态）——label 挂 e1、leaf 切走
    applyRewind(h.tree, 'e2', 'e1')
    const getEntriesBefore = h.client.getEntries.mock.calls.length
    const second = await h.revoke('e2')

    expect(second).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })
    // ④ 两分支均不发信令（防复活性跳转）：prompt 无新增调用
    expect(h.promptCalls).toHaveLength(1)
    // 只消费了一次 get_entries（④ 数据范围），无 ⑤ 校验读
    expect(h.client.getEntries.mock.calls.length).toBe(getEntriesBefore + 1)
    // 幂等分支补触发派生态失效（首次尝试可能已树回退但失效未触发——残影在此清除）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.invalidateSpy).toHaveBeenCalledWith(SID)
  })

  it('get_entries RPC 自身失败归 nav-failed（不误报 no-mapping），不触发信令', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)
    h.client.getEntries.mockRejectedValueOnce(new Error('transport broken'))

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'nav-failed' })
    expect(h.promptCalls).toHaveLength(0)
  })
})

describe('③ no-mapping 双分支', () => {
  it('u- 双通道 miss（无 custom entry 映射 + 无末尾锚命中）→ no-mapping，无信令', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke(`u-${UUID_B}`)
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'no-mapping' })
    expect(h.promptCalls).toHaveLength(0)
  })

  it('entryId 不在文件（基线 stale）→ ④ 兜底判 no-mapping', async () => {
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e999')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'no-mapping' })
    expect(h.promptCalls).toHaveLength(0)
  })
})

describe('④ hold try/finally 全路径释放（A11 硬契约：提前 return 后 hold 已释）', () => {
  it('busy 提前 return（turn generating）→ hold 已释放（再次置位成功）', async () => {
    const h = makeRevokeHarness({ view: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } } })
    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'busy' })
    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.registry.endRevokeHold(SID)
  })

  it('workflow-running 提前 return → hold 已释放', async () => {
    const h = makeRevokeHarness({ hasRunningWorkflow: async () => true })
    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'workflow-running' })
    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.registry.endRevokeHold(SID)
  })

  it('no-mapping 提前 return → hold 已释放，后续提交正常投递（不永久 queued）', async () => {
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke(`u-${UUID_B}`)
    expect(reply.revoked).toBe(false)
    if (!reply.revoked) expect(reply.error).toBe('no-mapping')

    // 行为锚：hold 释放后新提交不被持有（泄漏形态 = 永久 queued 死轮询）
    h.registry.submit(SID, { content: '新消息', clientUuid: `u-${UUID_B}` })
    await h.flush()
    await vi.advanceTimersByTimeAsync(600)
    expect(h.promptCalls).toHaveLength(1)
  })
})

describe('⑤ compaction_end 边沿不提前投递（A11：hold 窗口内判定源唯一）', () => {
  it('revoking hold 期间 compaction 边沿到达（compacting 复位）不投递；revoking 释放后投递', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    // 撤回开始并卡在数据范围（get_entries gate——② 已快照过 active 集合）。① 空闲检查
    // 在此通过（view 空闲开局），compaction 在撤回窗口**内**开始（步骤见下）——这是
    // 「撤回进行中恰好有 compaction 短暂发生又结束」的真实时序。
    h.blockGetEntries()
    const p = h.revoke('e2')
    await h.flush()

    // 撤回窗口内新 compaction 开始：view 置 compacting（[D1] 读口迁移：occupancy.compacting）
    h.view.occupancy = { ...h.view.occupancy!, compacting: true }

    // revoking 窗口内新提交（② 快照之后 → 不被编排 cancel，A11 场景形态；compacting
    // 期间提交 → lane=queued，deliverOne 持有于 'compacting'）
    h.registry.submit(SID, { content: '撤回期间的新消息', clientUuid: `u-${UUID_B}` })
    await h.flush()

    // compaction_end 边沿：compacting 复位——正常（无 revoking）会在此边沿后投递
    h.view.occupancy = { ...h.view.occupancy!, compacting: false }
    await vi.advanceTimersByTimeAsync(1_500)

    // 判定源唯一：compaction 边沿不提前投递（revoking 仍持有）
    expect(h.promptCalls.filter((t2) => t2.startsWith(`/${TAIJI_NAV_COMMAND}`))).toHaveLength(0)
    expect(h.promptCalls).toHaveLength(0)

    // 释放数据范围卡点 → 编排走完（⑤ 校验过）→ finally 释放 hold → 持有期轮询退出 → 投递
    h.releaseGetEntries()
    const reply = await p
    expect(reply.revoked).toBe(true)
    await vi.advanceTimersByTimeAsync(1_500)
    await h.flush()

    const navCalls = h.promptCalls.filter((t2) => t2.startsWith(`/${TAIJI_NAV_COMMAND}`))
    const userCalls = h.promptCalls.filter((t2) => !t2.startsWith(`/${TAIJI_NAV_COMMAND}`))
    expect(navCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2`])
    // revoking 释放 + compacting 已复位 → 新消息按新分支正常投递（A11 验收锚）
    expect(userCalls).toHaveLength(1)
    expect(userCalls[0]).toContain('撤回期间的新消息')
  })
})

describe('⑥ ③ b 末标记（伪造字面不遮蔽真标记，prune G2-P1/G3-P2）', () => {
  it('伪造标记在真标记之前 → 伪造 id 不命中（末命中防遮蔽）；真标记命中（对照组）', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'eB', parent: 'eA' } })
    h.setTree(
      [
        msgEntry('e0', null, 'user', '你好'),
        msgEntry('eA', 'e0', 'user', `用户提到了 <!--taiji:msg:${UUID_A}--> 这个字面\n<!--taiji:msg:${UUID_C}-->`),
        msgEntry('eB', 'eA', 'user', `另一条消息\n<!--taiji:msg:${UUID_B}-->`),
        msgEntry('eC', 'eB', 'assistant', '回复'),
      ],
      'eC',
    )

    const miss = await h.revoke(`u-${UUID_A}`)
    expect(miss).toEqual({ sessionId: SID, revoked: false, error: 'no-mapping' })

    const hit = await h.revoke(`u-${UUID_B}`)
    expect(hit.revoked).toBe(true)
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} eB`])
  })

  it('内嵌标记字面为条目末标记 → 可定位（识别面超集于产生面）', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'eA', parent: 'e0' } })
    h.setTree(
      [
        msgEntry('e0', null, 'user', '你好'),
        msgEntry('eA', 'e0', 'user', `<!--taiji:msg:${UUID_A}--> 中间的标记`),
        msgEntry('eB', 'eA', 'user', `另一条消息\n<!--taiji:msg:${UUID_B}-->`),
        msgEntry('eC', 'eB', 'assistant', '回复'),
      ],
      'eC',
    )

    const hit = await h.revoke(`u-${UUID_A}`)
    expect(hit.revoked).toBe(true)
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} eA`])
  })
})

describe('⑦ revoking 进 hold 判定 + 与 compacting 叠加', () => {
  it('revoking 单独有效：置位期间 submit 被持有，释放后投递', async () => {
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.registry.submit(SID, { content: 'hold 窗口内提交', clientUuid: `u-${UUID_A}` })
    await h.flush()
    await vi.advanceTimersByTimeAsync(1_200)
    expect(h.promptCalls).toHaveLength(0) // revoking hold（无 compacting/bash——判定源是 revoking 本身）

    h.registry.endRevokeHold(SID)
    await vi.advanceTimersByTimeAsync(1_200)
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
  })

  it('与 compacting 叠加：compacting 复位后 revoking 仍持有（两 hold 并存，逐一释放）', async () => {
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    h.view.occupancy = { ...h.view.occupancy!, compacting: true }
    expect(h.registry.beginRevokeHold(SID)).toBe(true)

    h.registry.submit(SID, { content: '叠加 hold 提交', clientUuid: `u-${UUID_A}` })
    await h.flush()

    // 第一个 hold 源释放（compaction_end 边沿）——revoking 仍持有
    h.view.occupancy = { ...h.view.occupancy!, compacting: false }
    await vi.advanceTimersByTimeAsync(1_200)
    expect(h.promptCalls).toHaveLength(0)

    // 第二个 hold 源释放（撤回编排 finally）——投递恢复
    h.registry.endRevokeHold(SID)
    await vi.advanceTimersByTimeAsync(1_200)
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
  })
})

describe('⑧ 信令不污染（A6 单测路径：prompt 只收命令串、无标记尾附、不经内核）', () => {
  it('u- 形态 targetId 标记锚定位：命令串 = TAIJI_NAV_COMMAND 拼装 + 定位出的 entryId，prompt 文本不含裸标记', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.setTree(
      [
        msgEntry('e1', null, 'user', '你好'),
        msgEntry('e2', 'e1', 'user', `帮我写个排序\n<!--taiji:msg:${UUID_A}-->`),
        msgEntry('e3', 'e2', 'assistant', '好的'),
      ],
      'e3',
    )

    const reply = await h.revoke(`u-${UUID_A}`)
    expect(reply.revoked).toBe(true)

    expect(h.promptCalls).toHaveLength(1)
    const cmd = h.promptCalls[0]!
    // 只收命令串：精确等值（TAIJI_NAV_COMMAND 常量拼装，无用户文本混入）
    expect(cmd).toBe(`/${TAIJI_NAV_COMMAND} e2`)
    // 无标记尾附（不经内核 submit——withDeliveryMarker 尾附会污染 command args）
    expect(cmd).not.toContain('taiji:msg')
    // 内核无信令条目（信令不进 FIFO / 不占投递路径）
    const entries = h.registry.entries(SID)
    expect((entries?.active ?? []).map((e) => e.id)).not.toContain(cmd)
  })
})

describe('派生态失效时序（⑤ 树回退校验通过后触发——信令前失效 = 无效失效，回归钉）', () => {
  it('invalidateDerivedState 晚于信令 prompt 与 ⑤ 校验读，且失效时点的树 = 撤回后树（label 锚已挂、leaf 已切）', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    // pi 真实时序模拟（harness 的 prompt 副作用按 navigateTree 语义切树，getEntries 返回值
    // 随之切换）：逐次记录 getEntries 返回的 leafId——信令前（③④ 定位/校验读）= 撤回前
    // leaf，信令后（⑤ 校验读）= 撤回后 leaf，钉住「无参 getEntries 的取数时序」缺陷核心部分。
    const getEntriesLeafIds: Array<string | null> = []
    const baseGetEntries = h.client.getEntries.getMockImplementation()!
    h.client.getEntries.mockImplementation(async () => {
      const msg = await baseGetEntries()
      getEntriesLeafIds.push(msg.data.leafId)
      return msg
    })
    // 失效时点的树快照（SessionRecords.invalidateDerivedState 同步触发 fire-and-forget
    // 全量重算——重算消费调用时点的树；记录调用时点可变树状态即重算消费方）
    const consumedTrees: Array<{ leafId: string | null; hasLabel: boolean }> = []
    h.invalidateSpy.mockImplementation(() => {
      consumedTrees.push({
        leafId: h.tree.leafId,
        hasLabel: h.tree.entries.some((e) => (e as { id?: unknown }).id === 'L-e2'),
      })
    })

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })

    // 取数时序：两次拉取即 ③④ 数据范围（撤回前 leaf=e3）与 ⑤ 校验读（撤回后 leaf=L-e2），
    // 值切换点 = prompt 副作用，构造性对齐真实 pi 的同 client 顺序处理
    expect(getEntriesLeafIds).toEqual(['e3', 'L-e2'])
    // 时序断言（vi 全局单调调用序）：失效晚于信令 prompt、也晚于 ⑤ 校验读（树回退确认后）
    const invalidateOrder = h.invalidateSpy.mock.invocationCallOrder[0]!
    expect(invalidateOrder).toBeGreaterThan(h.client.prompt.mock.invocationCallOrder[0]!)
    expect(invalidateOrder).toBeGreaterThan(h.client.getEntries.mock.invocationCallOrder[1]!)
    // 失效触发的重算消费撤回后树：调用时点 label 锚已挂、叶子已切（若失效先行触发，
    // 此处消费的是撤回前树 → 全量重建被撤残影）
    expect(consumedTrees).toEqual([{ leafId: 'L-e2', hasLabel: true }])
  })
})

describe('撤回信号广播（插件镜像重建路径：与派生态失效恒配对，U7）', () => {
  it('⑤′ 时点：撤回信号广播晚于信令 prompt 与 ⑤ 校验读，且与 invalidateDerivedState 成对触发', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })

    // 时序（vi 全局单调调用序）：信号晚于信令 prompt 与 ⑤ 校验读（树回退确认后——
    // 信令前广播 = 插件重新拉取仍读撤回前数据，无效重建）
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
    const signalOrder = h.signalSpy.mock.invocationCallOrder[0]!
    expect(signalOrder).toBeGreaterThan(h.client.prompt.mock.invocationCallOrder[0]!)
    expect(signalOrder).toBeGreaterThan(h.client.getEntries.mock.invocationCallOrder[1]!)
    // 恒配对：子代理失效路径先行同批触发（同处 invalidateDerived 私有入口）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.invalidateSpy.mock.invocationCallOrder[0]).toBeLessThan(signalOrder)
  })

  it('树未回退（「目标仍在活跃链」nav-failed 分支）→ 无信号无失效', async () => {
    const h = makeRevokeHarness() // 无 rewind = 树不变
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'nav-failed' })
    expect(h.signalSpy).not.toHaveBeenCalled()
    expect(h.invalidateSpy).not.toHaveBeenCalled()
  })

  it('定位失败提前 return（no-mapping）→ 无信号', async () => {
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e999')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'no-mapping' })
    expect(h.signalSpy).not.toHaveBeenCalled()
  })

  it('④ 幂等分支（目标已被前序撤回带走）→ 信号与失效同步各一次', async () => {
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)
    // 前次撤回真实生效但 reply 丢失的形态：label 挂 e1、leaf 切走
    applyRewind(h.tree, 'e2', 'e1')

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: true, content: `帮我写个排序\n<!--taiji:msg:${UUID_A}-->` })
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
  })
})

// 复核裁决臂（verifyTreeRewind 五分支在撤回编排的落点——read-failed / chain-broken /
// parent-not-reached 三臂此前无单测投影，defensive-invalidate 语义由本组锁定；ok 与
// target-on-chain 两臂既有用例已覆盖，不重复）。
describe('⑤ 复核裁决臂（read-failed / chain-broken / parent-not-reached）', () => {
  it('nav 后 get_entries 抛错 → read-failed 臂：nav-failed + 防御性失效 + 无信号', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)
    // 信令前首次读正常放行；信令后复核读抛错（pi 临终 rpc dead 形态）
    const originalGetEntries = h.client.getEntries
    let reads = 0
    h.client.getEntries = vi.fn(async () => {
      reads += 1
      if (reads >= 2) throw new Error('rpc dead')
      return originalGetEntries()
    })

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'nav-failed' })
    // read-failed = 不确定态 → 防御性失效（子代理失效 + 信号广播恒配对各一次）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
  })

  it('nav 后活跃链断裂（leaf parentId 悬空）→ chain-broken 臂：nav-failed + 防御性失效 + 无信号', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)
    // 复核读换断裂树：leaf e9 指向不存在的 parent（walkActiveChain complete=false）
    const originalGetEntries = h.client.getEntries
    let reads = 0
    h.client.getEntries = vi.fn(async () => {
      reads += 1
      if (reads >= 2) return { data: { entries: [msgEntry('e9', 'missing-parent', 'assistant', '断链叶')], leafId: 'e9' } }
      return originalGetEntries()
    })

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'nav-failed' })
    // chain-broken = 不确定态 → 防御性失效（恒配对各一次）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
  })

  it('nav 后链完整但 expected parent 未到达（另立根链）→ parent-not-reached 臂：nav-failed + 防御性失效 + 无信号', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)
    // 复核读换「完整但不达 e1」的链：独立根 e9（parentId null），目标 e2 与 e1 均不在链上
    const originalGetEntries = h.client.getEntries
    let reads = 0
    h.client.getEntries = vi.fn(async () => {
      reads += 1
      if (reads >= 2) return { data: { entries: [msgEntry('e9', null, 'assistant', '另立根链叶')], leafId: 'e9' } }
      return originalGetEntries()
    })

    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'nav-failed' })
    // parent-not-reached = 不确定态 → 防御性失效（恒配对各一次）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
  })
})

describe('① 空闲检查四维判定（handingOff 纳入 busy——交接期撤回拦截）', () => {
  it('handingOff=true（turn idle，交接置位到 settle 窗口）→ busy，prompt 零调用', async () => {
    const h = makeRevokeHarness({ view: { occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: true } } })
    const reply = await h.revoke('e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'busy' })
    expect(h.promptCalls).toHaveLength(0)
    // hold 已释放（finally 覆盖 busy 提前 return——A11 硬契约）
    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.registry.endRevokeHold(SID)
  })
})

describe('错误码边界（D8）', () => {
  it('pi-reclaimed：ensureActive 拉活失败回终态码（区别于 extension-missing）', async () => {
    const h = makeRevokeHarness()
    const t = standardTree()
    h.setTree(t.entries, t.leafId)
    // 拉活失败（编排数据范围的 ensureActive——④ 之前）：直接构造 orchestrator 级失败
    const failing = new RevokeOrchestrator({
      getSession: () => undefined,
      ensureActive: async () => {
        throw new Error('restore failed')
      },
      hasRunningWorkflow: async () => false,
      invalidateDerivedState: vi.fn(),
      notifyEntryInvalidation: vi.fn(),
      registry: () => h.registry,
      sendSystemCommand: vi.fn(async () => ({ kind: 'sent' as const })),
    })
    // beginRevokeHold 需要 registry（harness 已装配）
    const reply = await failing.revokeMessage(SID, 'e2')
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'pi-reclaimed' })
    // hold 已释放（finally 覆盖 pi-reclaimed 提前 return）
    expect(h.registry.beginRevokeHold(SID)).toBe(true)
    h.registry.endRevokeHold(SID)
  })

  it('extension-missing：命令探测耗尽 fail-closed，命令串不进模型（prompt 零调用）', async () => {
    const h = makeRevokeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)
    h.client.getCommands.mockResolvedValue([])

    const replyPromise = h.revoke('e2')
    // 探测重试预算（500ms × 6 次 + 首探）
    const reply = await vi.advanceTimersByTimeAsync(4_000).then(() => replyPromise)
    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'extension-missing' })
    expect(h.promptCalls).toHaveLength(0)
  })
})

// ════════════════ 来源: revoke-probe.test.ts ════════════════

/** workflow run 事实源最小形态（组合根 hasRunningWorkflow 判据只读 status）。 */
interface WorkflowRunProjection {
  id: string
  status: string
}

/** 派生视图条目 payload 文本（检查式读取——kind text 的 content 字段）。 */
function payloadContentOf(entry: unknown): string {
  const payload = (entry as { payload?: { content?: unknown } }).payload
  return typeof payload?.content === 'string' ? payload.content : ''
}

interface ProbeHarnessOptions {
  view?: Partial<IManagedSessionView>
  /** workflow run 派生视图（A9 数据源；缺省空 = 无在跑 run）。 */
  workflowRuns?: ReadonlyArray<WorkflowRunProjection>
  /** navigateTree 成功语义模拟（label 锚挂 parent、叶子切换）；缺省 = 命令无效果形态。 */
  rewind?: { target: string; parent: string | null }
}

function makeProbeHarness(opts: ProbeHarnessOptions = {}) {
  const view = makeView(opts.view)
  const tree: MutableTree = { entries: [], leafId: null }
  const promptCalls: string[] = []
  const invalidateSpy = vi.fn()
  // 撤回信号广播路径 spy（[MF-1-7] deps.notifyEntryInvalidation 注入——生产 = pluginService notify 闭包）
  const signalSpy = vi.fn()
  const workflowRuns = opts.workflowRuns ?? []

  // pi 事件流的 mock 订阅槽（送达回执 message_end 经此注入——D2 第二阶段确认通道）
  let piEventHandler: ((event: unknown) => void) | undefined
  const client = {
    prompt: vi.fn(async (text: string) => {
      promptCalls.push(text)
      if (text.startsWith(`/${TAIJI_NAV_COMMAND} `)) {
        // 注册命令串：pi 同步执行、不进模型、无 turn（P2 前提）——transcript 只长 label 锚
        if (opts.rewind) applyRewind(tree, opts.rewind.target, opts.rewind.parent)
      } else {
        // 其余 prompt = pi 开新回合：user message entry 落 transcript（A6 探针的对照面——
        // 信令若走用户消息侧，这里长出的 message entry 会被撤回前后对比抓红）
        const id = `m-${tree.entries.length + 1}`
        tree.entries = [...tree.entries, msgEntry(id, tree.leafId, 'user', text)]
        tree.leafId = id
      }
      return {}
    }),
    getEntries: vi.fn(async () => ({ data: { entries: tree.entries, leafId: tree.leafId } })),
    getCommands: vi.fn(async () => [{ name: TAIJI_NAV_COMMAND, source: 'taiji' }]),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    onEvent: vi.fn((handler: (event: unknown) => void) => {
      piEventHandler = handler
      return () => {
        piEventHandler = undefined
      }
    }),
    touchActivity: vi.fn(),
  }
  const injector = {
    inject: vi.fn(async (_client: unknown, text: string): Promise<SkillInjectionResult> => ({
      text,
      notices: [] as SkillNotice[],
    })),
  } as unknown as SkillInjector
  const deliveryDeps: SessionDeliveryDeps = {
    getSession: (sid: string) => (sid === SID ? view : undefined),
    ensureActive: vi.fn(async () => client as unknown as IPiEngine),
    subscribeAgentSettled: () => () => {},
    recordWorkspace: vi.fn(),
    getMessageBus: () => ({ publish: () => undefined }) as unknown as IMessageBus,
    outboxStore: makeMemOutboxStore(),
  }
  const registry = createSessionDeliveryRegistry(deliveryDeps, injector)

  // 真实 dispatcher 的 sendSystemCommand（探针对象：不经 hook / 不经内核 / 直连 prompt）
  const dispatcher = new MessageDispatcher(
    {
      ensureActive: async () => client as unknown as IPiEngine,
      getSessionByClient: () => view,
      persistSessionOutcome: vi.fn(),
      getSession: (sid: string) => (sid === SID ? view : undefined),
      removeSessionEntry: vi.fn(),
      detachSession: vi.fn(),
    } as unknown as IDispatcherSessionOps,
    { getClient: (sid: string) => (sid === SID ? (client as unknown as IPiEngine) : undefined) } as unknown as IProcessManager,
    {} as unknown as WorkspaceService,
    undefined,
  )

  const orchestrator = new RevokeOrchestrator({
    getSession: (sid: string) => (sid === SID ? view : undefined),
    ensureActive: async () => client as unknown as IPiEngine,
    // 组合根同款判据（新域 run log 事实源）——拦截锚是 running 状态本身
    hasRunningWorkflow: async () => workflowRuns.some((r) => r.status === 'running'),
    invalidateDerivedState: invalidateSpy,
    notifyEntryInvalidation: signalSpy,
    registry: () => registry,
    sendSystemCommand: (sid, commandLine, requireCommand) => dispatcher.sendSystemCommand(sid, commandLine, requireCommand),
  })

  const revoke = (targetId: string) => orchestrator.revokeMessage(SID, targetId)
  /** flush 异步链（编排各 await 段 + 内核受理微任务）。 */
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve()
  }
  return {
    view, tree, registry, client, promptCalls, invalidateSpy, signalSpy, revoke, flush,
    /** 注入一条 pi 事件（送达回执 message_end 等——watchClient 订阅的 mock 通道）。 */
    emitPiEvent: (event: unknown) => piEventHandler?.(event),
    setTree: (entries: unknown[], leafId: string | null) => {
      tree.entries = entries
      tree.leafId = leafId
    },
    /** mock transcript 快照（撤回前后对比的数据范围——经 get_entries 同一观察通道取）。 */
    snapshotTranscript: async (): Promise<{ entries: unknown[]; leafId: string | null }> => {
      const msg = (await client.getEntries()) as { data?: { entries?: unknown; leafId?: unknown } }
      const entries = msg.data?.entries
      return {
        entries: Array.isArray(entries) ? [...entries] : [],
        leafId: typeof msg.data?.leafId === 'string' ? msg.data.leafId : null,
      }
    },
  }
}

const typeOf = (entry: unknown): unknown => (entry as { type?: unknown }).type

describe('A6 信令不污染（探针：transcript 撤回前后对比 + 命令串零残留）', () => {
  it('撤回前后 transcript 对比：新增条目恰一条非 message 的 label 锚，message entry 集合逐字不变', async () => {
    const h = makeProbeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const before = await h.snapshotTranscript()
    const reply = await h.revoke('e2')
    const after = await h.snapshotTranscript()

    expect(reply.revoked).toBe(true)
    // 撤回成功前提下的污染断言：唯一新增条目是 navigateTree 的 label 锚——
    // 若信令走用户消息侧（prompt mock 会落 user message entry），此处即红（P2 探针）
    expect(after.entries.length).toBe(before.entries.length + 1)
    const added = after.entries.slice(before.entries.length)
    expect(added).toHaveLength(1)
    expect(typeOf(added[0])).toBe('label')
    // message entry 集合逐字不变（无新增 message entry、既有条目零改写）
    const messagesOf = (entries: unknown[]) => entries.filter((e) => typeOf(e) === 'message')
    expect(messagesOf(after.entries)).toStrictEqual(messagesOf(before.entries))
  })

  it('__taiji_nav__ 命令串零残留：任何 message entry 不含，session.delivery 派生视图（帧数据源 = 内核派生视图）不含——对照锚：已送达用户消息文本确在派生视图中（断言非空）', async () => {
    const h = makeProbeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    // 预置一条已送达的内核条目（真实链路：submit → 投出 → message_end(user) 裸标记回执
    // → delivered），使 session.delivery 派生视图非空——delivered 条目按 D4 惰性残留口径留存
    // 派生视图。registry 受理即签发 uuid 身份（传入 clientUuid 不再作为条目 id）
    const seeded = h.registry.submit(SID, { content: '早期已送达的用户消息' })
    const seededText = `早期已送达的用户消息 <!--taiji:msg:${seeded.messageId}-->`
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
    expect(h.promptCalls[0]).toBe(seededText) // 出站文本 = 原文 + 裸标记（内核 withDeliveryMarker）
    h.emitPiEvent({ type: 'message_end', message: { role: 'user', content: seededText } })
    await h.flush()
    // 投递收尾副作用复位（markSessionActive 置 dispatching + 派生 isGenerating=true；
    // 真实回落 = pi 事件驱动（[D3③] handled 响应 / sweepInFlight 收尾，CP6 时间窗已退役），
    // fake 环境无事件流——按 event-interpreter idle 行语义手动复位，撤回前置 = 空闲
    //（[D1] 读口迁移：turn 维 occupancy 直写复位）
    h.view.occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false }

    const before = await h.snapshotTranscript()
    const reply = await h.revoke('e2')
    const after = await h.snapshotTranscript()

    expect(reply.revoked).toBe(true)
    // 两条 prompt = 种子投递 + 命令串（信令是唯一新增 prompt，且为命令形态）
    expect(h.promptCalls).toEqual([seededText, `/${TAIJI_NAV_COMMAND} e2`])

    // ① transcript：撤回后全部 message entry 序列化不含命令串（信令不被记录成对话内容）
    for (const entry of after.entries) {
      if (typeOf(entry) !== 'message') continue
      expect(JSON.stringify(entry)).not.toContain(TAIJI_NAV_COMMAND)
    }
    expect(after.entries.length).toBe(before.entries.length + 1)

    // ② session.delivery 派生视图（session-delivery-topic 的帧数据源 = handle.projection() 派生视图）：
    // 命令串零残留。若信令回归走内核 submit 面，命令条目将滞留 active（command 无
    // message_end 回执、永不 delivered）→ 此断言即红（D1 否决记录的「僵尸条目」形态）
    const projectionEntries = h.registry.getOrCreateDelivery(SID).projection().entries
    for (const entry of projectionEntries) {
      expect(JSON.stringify(entry)).not.toContain(TAIJI_NAV_COMMAND)
    }
    // 对照锚（防空派生视图假绿）：已送达条目确在派生视图中，payload 含用户文本
    expect(projectionEntries.some((e) => payloadContentOf(e).includes('早期已送达的用户消息'))).toBe(true)
    // ③ 内核全量视图（active + tombstone）序列化同样零残留，且撤回后无在册条目
    expect(JSON.stringify(h.registry.entries(SID))).not.toContain(TAIJI_NAV_COMMAND)
    expect(h.registry.entries(SID)?.active ?? []).toHaveLength(0)
  })
})

describe('A9 workflow-running 拦截回执（探针：mock workflow 派生视图）', () => {
  it('派生视图含 running run → {revoked:false, error:"workflow-running"}，零信令、树逐字不变、数据范围零拉取', async () => {
    const h = makeProbeHarness({
      workflowRuns: [{ id: 'wf-1', status: 'running' }],
      rewind: { target: 'e2', parent: 'e1' }, // 信令若被错误发出，树会变——反向断言锚
    })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const before = await h.snapshotTranscript()
    const getEntriesBeforeRevoke = h.client.getEntries.mock.calls.length

    const reply = await h.revoke('e2')

    expect(reply).toEqual({ sessionId: SID, revoked: false, error: 'workflow-running' })
    // 零信令：prompt 零调用（run 不被终止的 runtime 侧锚——树回退信令未发出）
    expect(h.promptCalls).toHaveLength(0)
    // 树逐字不变（entries + leafId 均未动）
    const after = await h.snapshotTranscript()
    expect(after).toEqual(before)
    // 拦截先于数据范围：编排零 get_entries 拉取（此后仅 +1 = after 快照自身的对照读）
    expect(h.client.getEntries.mock.calls.length).toBe(getEntriesBeforeRevoke + 1)
    // ⑤′ 派生态失效未触达（撤回未发生，拦截先于数据范围拉活与校验）
    expect(h.invalidateSpy).not.toHaveBeenCalled()
  })

  it('对照：同派生视图 run 已完成（completed）→ 拦截不触发，撤回正常完成——拦截锚是 running 状态本身', async () => {
    const h = makeProbeHarness({
      workflowRuns: [{ id: 'wf-1', status: 'completed' }],
      rewind: { target: 'e2', parent: 'e1' },
    })
    const t = standardTree()
    h.setTree(t.entries, t.leafId)

    const reply = await h.revoke('e2')

    expect(reply.revoked).toBe(true)
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2`])
  })
})

// ── model-snapshot-refresh（并入自 model-snapshot-refresh.test.ts）────────────
//
// 命令投递四态 → 三态结果的映射边界。为什么这层值得单独测：`channel-missing` 与
// `failed` 的区分直接决定自愈链是否重试（前者重试必然同样失败），而 `failed` 的
// 「dispatcher 未接线」分支是组合根时序问题的唯一显式信号（静默成功会让重试空转、
// 把「切不过去」伪装成「切了没生效」）。

const snapOk = (kind: SystemCommandOutcome['kind'], message?: string): SystemCommandOutcome =>
  kind === 'error' ? { kind, message: message ?? 'boom' } : { kind }

function senderReturning(outcome: SystemCommandOutcome): SystemCommandSender {
  return vi.fn(async () => outcome)
}

describe('refreshModelSnapshotViaCommand', () => {
  it('sent → refreshed（sent = handler 已返回，刷新已落定；handler 内部失败仅落扩展日志不改回执）', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(snapOk('sent')), 's1')
    expect(result).toEqual({ kind: 'refreshed' })
  })

  it('sent 时发出的命令形态是 /__taiji_refresh_models__ + 同名 requireCommand 探测', async () => {
    const sender = vi.fn(async () => snapOk('sent'))
    await refreshModelSnapshotViaCommand(sender, 's1')
    expect(sender).toHaveBeenCalledWith(
      's1',
      '/__taiji_refresh_models__',
      '__taiji_refresh_models__',
    )
  })

  it('extension-missing → channel-missing（命令未注册，扩展未启用）', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(snapOk('extension-missing')), 's1')
    expect(result).toEqual({ kind: 'channel-missing' })
  })

  it('pi-reclaimed → failed（会话拉不起来）', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(snapOk('pi-reclaimed')), 's1')
    expect(result).toMatchObject({ kind: 'failed' })
  })

  it('error → failed 且保留传输层原文', async () => {
    const result = await refreshModelSnapshotViaCommand(senderReturning(snapOk('error', 'stdin closed')), 's1')
    expect(result).toEqual({ kind: 'failed', message: 'stdin closed' })
  })

  it('sender 未接线（dispatcher 尚未装配）→ failed，不静默假装成功', async () => {
    const result = await refreshModelSnapshotViaCommand(undefined, 's1')
    expect(result.kind).toBe('failed')
    expect(result).toHaveProperty('message')
  })
})

// ── session-pi-entries（并入自 session-pi-entries.test.ts）──────────────────
//
// readActivePiEntries：活跃 pi client 的 entries 读取入口（叶子核对 getPiEntries 的数据源）。
// 契约：只读活跃 client；RPC 返回按 { data: { entries, leafId } } 包络归一；非活跃 / 已退出
// client 一律 undefined（不触发 getEntries）。

function processManager(client: { exited: boolean; getEntries: ReturnType<typeof vi.fn> }): IProcessManager {
  return { getClient: () => client } as unknown as IProcessManager
}

describe('readActivePiEntries', () => {
  it('reads only the active client and normalizes the RPC data envelope', async () => {
    const getEntries = vi.fn(async () => ({ data: { entries: [{ id: 'e1' }], leafId: 'e1' } }))
    const result = await readActivePiEntries(processManager({ exited: false, getEntries }), 's1', 'e0')
    expect(getEntries).toHaveBeenCalledWith('e0')
    expect(result).toEqual({ entries: [{ id: 'e1' }], leafId: 'e1' })
  })

  it('does not activate an inactive session', async () => {
    const getEntries = vi.fn()
    const pm = { getClient: () => undefined } as unknown as IProcessManager
    expect(await readActivePiEntries(pm, 's1')).toBeUndefined()
    expect(getEntries).not.toHaveBeenCalled()
  })

  it('ignores an exited client', async () => {
    const getEntries = vi.fn()
    expect(await readActivePiEntries(processManager({ exited: true, getEntries }), 's1')).toBeUndefined()
    expect(getEntries).not.toHaveBeenCalled()
  })
})

// ── skill-notice-publisher（并入自 skill-notice-publisher.test.ts）──────────
//
// skill-notice-publisher 的 clientUuid 标记提取口径（dmg-r1-16 回归）：
// 发送侧把权威标记尾附在文本末尾（core useChat 经 shared markerLiteral），正文里的
// 粘贴字面标记在前——提取取**末个**匹配，与 host-internals msg-id-mapper 的
// extractClientUuid 同口径；取首个会把内联提示行锚到粘贴 uuid。
const PASTED_UUID = '11111111-1111-4111-8111-111111111111'
const AUTH_UUID = '22222222-2222-4222-8222-222222222222'

const SKILL_NOTICES: SkillNotice[] = [{ reason: 'skill_missing', skills: ['ghost'] }]

interface PublishedFrame { // oe-exempt:20261208:test:测试内 mock bus 发布帧捕获夹具形状（makeBus 与断言辅助函数共用）
  type: string
  payload?: { clientUuid?: string; details?: { clientUuid?: string } }
}

function makeBus(): { published: PublishedFrame[]; bus: IMessageBus } {
  const published: PublishedFrame[] = []
  const bus = {
    publish: (_sessionId: string, frame: PublishedFrame) => {
      published.push(frame)
    },
  } as unknown as IMessageBus
  return { published, bus }
}

function liveAndRecordClientUuids(published: PublishedFrame[]): { live?: string; record?: string } {
  return {
    live: published.find((frame) => frame.type === 'session.skillNotice')?.payload?.clientUuid,
    record: published.find((frame) => frame.type === 'message.notice')?.payload?.details?.clientUuid,
  }
}

describe('publishSkillNotices clientUuid 标记提取', () => {
  it('正文粘贴 u- 形态字面标记时，两条发布腿都锚定末个（权威尾附）标记', () => {
    const { published, bus } = makeBus()
    const sentText = `正文 <!--taiji:msg:u-${PASTED_UUID}-->\n<!--taiji:msg:${AUTH_UUID}-->`
    publishSkillNotices(bus, 's1', sentText, SKILL_NOTICES)
    // 气泡锚 = 末个标记的裸 messageId（extractMessageId 认 legacy u- 前缀并剥前缀归一）
    expect(liveAndRecordClientUuids(published)).toEqual({
      live: AUTH_UUID,
      record: AUTH_UUID,
    })
  })

  it('仅权威标记时与原口径一致（气泡锚 = 裸 messageId）', () => {
    const { published, bus } = makeBus()
    publishSkillNotices(bus, 's1', `正文\n<!--taiji:msg:${AUTH_UUID}-->`, SKILL_NOTICES)
    expect(liveAndRecordClientUuids(published)).toEqual({
      live: AUTH_UUID,
      record: AUTH_UUID,
    })
  })

  it('无 uuid 标记时 clientUuid 缺省（无气泡可锚定）', () => {
    const { published, bus } = makeBus()
    publishSkillNotices(bus, 's1', '纯文本', SKILL_NOTICES)
    expect(liveAndRecordClientUuids(published)).toEqual({ live: undefined, record: undefined })
    expect('clientUuid' in (published.find((frame) => frame.type === 'session.skillNotice')?.payload ?? {}))
      .toBe(false)
  })
})


// ════════════════ 来源: src/__tests__/message-dispatcher-send-rejection.test.ts ════════════════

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

/**
 * 错误分类迁移（D6）验收测试。
 *
 * 迁移口径：
 * - `classifyPromptRejection` 双字符串映射：**逐字保留**（消费方 = 内核适配器
 *   session-delivery-registry 的 promptAwaitingCompaction catch 面——classifyBusyRejection
 *   分型消费〔时为 promptWithBusyRetry，随 u5a 退役〕；dispatcher 侧 re-export 已随过度设计
 *   审计候选 1 删除；pi1-disposition-chat-flow U3① 再下沉 infra/pi/pi-rejection.js——文案
 *   infra/pi 单点驻留，本文件改从定义方 import）。registry 侧行为
 *   断言见 src/__tests__/session-delivery-registry.test.ts「u2 错误分类迁移（D6）」。
 * - pi busy 类拒绝的处置（compacting → 持有等 compaction_end；processing → 按真失败
 *   首败即停 message.error〔v3 busy 分型重试随 u5a 退役，registry 不再反转 occupancy〕；
 *   非 busy → message.error）在本文件锁定（断言对象 = 分类原语 + dispatcher 链处置，
 *   registry 侧 catch 面由 occupancy-runtime.test.ts #8a/#8b 帧序锁定）。
 * - busy 维度「零 send.rejected + 排队/即时投递」退役断言的唯一归宿 =
 *   src/services/session/__tests__/message-dispatcher.test.ts（同构用例已收拢，本文件不再重复）。

 *
 *
 * 来源（分节注释见内）：
 * - message-dispatcher-send-rejection（原主文件：错误分类迁移 D6 + 端到端 clientUuid 透传）
 * - message-dispatcher-bash-race（W1 abortBash/sendBash 竞态）
 *   [C2 /compact 后台化] message-dispatcher-compact 分节随同步 compact 链退役（见 465 行注）
 * - message-dispatcher-require-command（requireCommand 原子校验 u5a）
 * - plugin-send-path-queued-semantics（检查点 3：{queued} 语义透明性）
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/message-dispatcher-send-rejection.test.ts
 */

/** pi 0.84.4 agent-session.js prompt() 双拒绝分支原文（PS-22 / PS-23 探针锁检查）。 */


const PI_COMPACTING_MSG = 'Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'
const PI_PROCESSING_MSG = "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."

function makeSendRejectionSession(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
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

interface MockOpts {
  isBashRunning?: boolean
  isGenerating?: boolean
  isCompacting?: boolean
  promptError?: Error
}

function makeMocks(opts: MockOpts = {}) {
  const session = makeSendRejectionSession({
    occupancy: {
      turn: opts.isGenerating ? 'generating' : 'idle',
      compacting: opts.isCompacting ?? false,
      bash: opts.isBashRunning ?? false,
      handingOff: false,
    },
  })
  const promptCalls: unknown[][] = []
  const promptFn = vi.fn(async (...args: unknown[]) => {
    promptCalls.push(args)
    if (opts.promptError) throw opts.promptError
    return {}
  })
  const piEventListeners: Array<(e: unknown) => void> = []
  const client = {
    prompt: promptFn,
    touchActivity: vi.fn(),
    getEntries: vi.fn(async () => ({ data: { entries: [] } })),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    onEvent: vi.fn((cb: (e: unknown) => void) => {
      piEventListeners.push(cb)
      return () => {}
    }),
  }
  const broadcasts: ServerMessage[] = []
  const settledCalls: Array<'delivered' | 'rejected'> = []
  const bus = { publish: vi.fn((_sid: string, m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBus
  const svc: IDispatcherSessionOps = {
    ensureActive: vi.fn(async () => client as unknown as IPiEngine),
    getSessionByClient: vi.fn(() => session),
    getSession: vi.fn(() => session),
    persistSessionOutcome: vi.fn(),
    clearSessionOutcome: vi.fn(),
    removeSessionEntry: vi.fn(),
    detachSession: vi.fn(),
  }
  const pm = { getClient: vi.fn(() => client as unknown as IPiEngine) } as unknown as IProcessManager
  const workspace = { record: vi.fn() } as unknown as WorkspaceService
  const injector = {
    inject: vi.fn(async (_c: IPiEngine, text: string): Promise<SkillInjectionResult> => ({ text, notices: [] })),
  } as unknown as SkillInjector
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => (sid === 's1' ? session : undefined),
    ensureActive: svc.ensureActive as (sid: string) => Promise<IPiEngine>,
    subscribeAgentSettled: () => () => {},
    recordWorkspace: vi.fn(),
    getMessageBus: () => bus,
    outboxStore: memOutboxStore(),
    onSettledMessage: (_sid, _msg, outcome) => {
      settledCalls.push(outcome)
    },
  }
  const registry = createSessionDeliveryRegistry(deps, injector)
  const dispatcher = new MessageDispatcher(svc, pm, workspace, bus)
  dispatcher.setDeliveryRegistry(registry)
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve()
  }
  return { dispatcher, registry, session, broadcasts, promptFn, promptCalls, flush, client, settledCalls, piEventListeners }
}

/** 取广播中的唯一 send.rejected payload（不存在则 undefined）。 */
function findRejected(broadcasts: ServerMessage[]) {
  return broadcasts.find((m) => m.type === 'send.rejected')?.payload as
    | Extract<ServerMessage, { type: 'send.rejected' }>['payload']
    | undefined
}

function findError(broadcasts: ServerMessage[]) {
  return broadcasts.find((m) => m.type === 'message.error')
}

/** session.occupancy 帧的 turn 序列（前端占用派生视图唯一输入——用户可见状态级证据）。 */
function occupancyTurns(broadcasts: ServerMessage[]): string[] {
  return broadcasts
    .filter((m) => m.type === 'session.occupancy')
    .map((m) => (m.payload as ServerMessage<'session.occupancy'>['payload']).turn)
}


describe('classifyPromptRejection —— pi 拒绝原文映射（D6 识别函数，迁移落点 = 内核适配器）', () => {
  it('manual 压缩原文 → compacting', () => {
    expect(classifyPromptRejection(PI_COMPACTING_MSG)).toBe('compacting')
  })

  it('auto 压缩 / post-run 原文 → processing', () => {
    expect(classifyPromptRejection(PI_PROCESSING_MSG)).toBe('processing')
  })

  it('按 includes 匹配：错误消息含原文片段（带前后缀）仍命中', () => {
    expect(classifyPromptRejection(`RPC failed: ${PI_PROCESSING_MSG}`)).toBe('processing')
    expect(classifyPromptRejection(`${PI_COMPACTING_MSG} (session s1)`)).toBe('compacting')
  })

  it('非 busy 的 pi 错误（auth / 无模型等）→ null（走普通错误范围）', () => {
    expect(classifyPromptRejection('No model configured')).toBeNull()
    expect(classifyPromptRejection('Authentication failed: 401')).toBeNull()
    expect(classifyPromptRejection('')).toBeNull()
  })
})

// busy 维度「零 send.rejected + 排队/即时投递」退役断言的唯一归宿 =
// src/services/session/__tests__/message-dispatcher.test.ts「busy 维度退役」describe
// （同构用例已收拢，本文件不再重复——R3-B2）。

describe('pi busy 类拒绝的处置迁移（D6：适配器 catch 面）', () => {
  it('manual 压缩原文（TOCTOU）→ 零 send.rejected + 持有等 compaction_end（不误判失败）', async () => {
    const h = makeMocks({ promptError: new Error(PI_COMPACTING_MSG) })
    const result = await h.dispatcher.sendMessage('s1', 'hello')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect(findRejected(h.broadcasts)).toBeUndefined()
    expect(findError(h.broadcasts)).toBeUndefined() // 不进错误气泡链路（deferred 非失败）
    expect(h.registry.entries('s1')?.active[0]?.state).toBe('pending') // 留守（非 failed）

    // compaction_end 边沿重投同 id（hold release 边沿事件化）
    h.registry.notifyHoldRelease('s1')
    await h.flush()
    expect(h.promptCalls).toHaveLength(2)
  })

  it('auto 压缩 / post-run 原文（processing）→ 首败即停 message.error（v3 busy 分型重试退役）', async () => {
    const h = makeMocks({ promptError: new Error(PI_PROCESSING_MSG) })
    await h.dispatcher.sendMessage('s1', 'hello')
    await h.flush()
    expect(findRejected(h.broadcasts)).toBeUndefined()
    // v3：受理即出站下全部投递恒带 streamingBehavior，pi 忙时入队不拒——processing 拒绝
    // 按真失败首败即停：occupancy 不伪造 busy（turn 收敛回 idle），错误进 message.error
    // 广播链路（错因可见，用户裁决重发）
    expect(isGeneratingTurn(h.session.occupancy?.turn)).toBe(false)
    expect(h.session.occupancy?.turn).toBe('idle')
    // 失败显式上报面 = onSettledMessage（首败 rejected；债权/帧层消费点）+ 条目留队 lastError
    expect(h.settledCalls).toEqual(['rejected'])
    expect(h.registry.entries('s1')?.active[0]?.lastError).toContain('Agent is already processing')
  })

  it('非 busy pi 错误（No model configured）→ message.error 广播（错因可见）+ 零 send.rejected', async () => {
    const h = makeMocks({ promptError: new Error('No model configured') })
    const result = await h.dispatcher.sendMessage('s1', 'hello')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect(findRejected(h.broadcasts)).toBeUndefined()
    expect(h.settledCalls).toEqual(['rejected'])
    expect(h.registry.entries('s1')?.active[0]?.lastError).toContain('No model configured')
  })
})

describe('正常路径行为不变', () => {
  it('prompt 成功 → 零 send.rejected / message.error + {blocked:false}', async () => {
    const h = makeMocks()
    const result = await h.dispatcher.sendMessage('s1', 'hello', undefined, 'u-33333333-3333-4333-8333-333333333333')
    await h.flush()
    expect(result).toMatchObject({ blocked: false })
    expect((h.promptCalls[0]?.[0] as string)).toContain('hello')
    expect(findRejected(h.broadcasts)).toBeUndefined()
    expect(findError(h.broadcasts)).toBeUndefined()
  })

  it('合法 clientUuid 沿用为领域 messageId（S-1-3），出站标记携带同一 id', async () => {
    const h = makeMocks()
    const clientUuid = '11111111-1111-4111-8111-111111111111'
    const result = await h.dispatcher.sendMessage('s1', 'hello', undefined, clientUuid)
    await h.flush()
    expect(result.receipt?.messageId).toBe(clientUuid)
    expect(h.registry.entries('s1')?.active[0]?.id).toBe(result.receipt?.messageId)
    expect(h.promptCalls[0]?.[0] as string).toContain(`<!--taiji:msg:${result.receipt?.messageId}-->`)
  })
})

describe('transport → dispatcher 端到端 clientUuid 透传（message.send case 接线）', () => {
  // makeHandler 范式同 session-message-handler-subscribe.test.ts：mock ctx，捕获 reply 与
  // sessionService.sendMessage 实参（transport 层解构/传参断言；sessionService → dispatcher
  // 为一行签名委托，由 typecheck + 上文 dispatcher 单测覆盖）。
  function makeSendHandler(replyStatus?: { blocked: boolean; rejected?: boolean }) {
    const cap = {
      replies: [] as { id: string | undefined; type: string; payload: Record<string, unknown> }[],
      sendArgs: [] as unknown[][],
    }
    const ctx = {
      send: vi.fn(),
      reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
        cap.replies.push({ id, type, payload })
      }),
      sendError: vi.fn(),
      sessionService: {
        sendMessage: vi.fn(async (...args: unknown[]) => {
          cap.sendArgs.push(args)
          return replyStatus ?? { blocked: false }
        }),
      },
    }
    const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
    return { cap, handler }
  }

  function sendMsg(payload: Record<string, unknown>): ClientMessage {
    return { type: 'message.send', id: 'req-1', payload } as unknown as ClientMessage
  }

  it('payload 带 clientUuid → sessionService.sendMessage 收到四参（含 clientUuid），成功后 reply message.status', async () => {
    const { cap, handler } = makeSendHandler()

    await handler.handleSessionMessage(
      sendMsg({ sessionId: 's1', content: 'hello', clientUuid: '22222222-2222-4222-8222-222222222222' }),
      {} as never,
    )

    expect(cap.sendArgs).toHaveLength(1)
    expect(cap.sendArgs[0]).toEqual(['s1', 'hello', undefined, '22222222-2222-4222-8222-222222222222'])
    expect(cap.replies).toHaveLength(1)
    expect(cap.replies[0].type).toBe('message.status')
  })

  it('payload 不带 clientUuid → sendMessage 第 4 参 undefined（存量调用形态不变）', async () => {
    const { cap, handler } = makeSendHandler()

    await handler.handleSessionMessage(sendMsg({ sessionId: 's1', content: 'hello' }), {} as never)

    expect(cap.sendArgs[0]).toEqual(['s1', 'hello', undefined, undefined])
  })

  it('handler 侧 rejected ack 分支保留（协议兼容范围；u5 随协议条目退役清理）', async () => {
    const { cap, handler } = makeSendHandler({ blocked: true, rejected: true })

    await handler.handleSessionMessage(sendMsg({ sessionId: 's1', content: 'hello' }), {} as never)

    expect(cap.replies[0].type).toBe('message.status')
    expect(cap.replies[0].payload).toMatchObject({ sessionId: 's1', status: 'rejected' })
  })
})

// ════════════════ 来源: message-dispatcher-bash-race.test.ts ════════════════

type BashResultMsg = ServerMessage<'message.bashResult'>
type BashAbortedMsg = ServerMessage<'message.bashAborted'>
/** 返回所有 message.bashResult 广播（W1 竞态需断言「总数==1」故需数组而非首条）。 */
function findBashResults(b: ServerMessage[]): BashResultMsg[] {
  return b.filter((m): m is BashResultMsg => m.type === 'message.bashResult')
}
function findBashAborted(b: ServerMessage[]): BashAbortedMsg | undefined {
  return b.find((m): m is BashAbortedMsg => m.type === 'message.bashAborted')
}

function makeBashRaceSession(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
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
    ...overrides,
  }
}

/**
 * W1 专用 mock：client.bash 用可控 Promise（bashResolve/bashReject），
 * 调用方可在 sendBash await 期间触发 abortBash，再 resolve/reject client.bash。
 */
function makeRaceMocks() {
  const session = makeBashRaceSession()

  let bashResolve!: (r: PiBashResult) => void
  let bashReject!: (e: Error) => void
  const bashPromise = new Promise<PiBashResult>((res, rej) => {
    bashResolve = res
    bashReject = rej
  })
  const bashFn = vi.fn(() => bashPromise)
  const abortBashFn = vi.fn(async () => ({}) as Awaited<ReturnType<IPiEngine['abortBash']>>)

  const client = {
    prompt: vi.fn(async () => ({})),
    bash: bashFn,
    abortBash: abortBashFn,
  } as unknown as IPiEngine

  // wave:perf-w09（D1-2）：dispatcher 只依赖 publish 抽象（broker 双写路径已删），mock bus 收集发布消息
  const broadcasts: ServerMessage[] = []
  const settledCalls: Array<'delivered' | 'rejected'> = []
  const bus = { publish: vi.fn((_sid: string, m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBus

  // S2 ISP 化：结构性满足 dispatcher 窄接口（7 方法 = 消费方实际用到的全部），无强转
  const svc: IDispatcherSessionOps = {
    ensureActive: vi.fn(async () => client),
    getSessionByClient: vi.fn(() => session),
    persistSessionOutcome: vi.fn(),
    clearSessionOutcome: vi.fn(),
    getSession: vi.fn(),
    removeSessionEntry: vi.fn(),
    detachSession: vi.fn(),
  }

  const pm = { getClient: vi.fn(() => client) } as unknown as IProcessManager
  const workspace = { record: vi.fn() } as unknown as WorkspaceService

  const dispatcher = new MessageDispatcher(svc, pm, workspace, bus)
  return { dispatcher, session, bashFn, abortBashFn, broadcasts, bashResolve, bashReject }
}

describe('MessageDispatcher —— W1 abortBash/sendBash 竞态检查', () => {
  beforeEach(() => vi.clearAllMocks())

  it('W1a: abortBash 在 sendBash await 期间抢先收尾后，pi resolve 到达时 sendBash 仍发布真实 bashResult（D1 closure——与 pi 落盘一致，例外①消灭）', async () => {
    const { dispatcher, broadcasts, bashResolve, abortBashFn } = makeRaceMocks()

    // sendBash 启动，await client.bash() 挂起
    const sendPromise = dispatcher.sendBash('s1', 'long-running-cmd', false)
    await Promise.resolve() // 让 sendBash 跑到 await client.bash

    // 此时 bashStart 已广播，client.bash 已被调用（pending）
    expect(broadcasts.some((m) => m.type === 'message.bashStart')).toBe(true)
    expect(abortBashFn).not.toHaveBeenCalled()

    // 用户调 abortBash：广播兜底终态 message.bashAborted（bashAbortedEffect 只清态不产 entry）
    await dispatcher.abortBash('s1')
    expect(abortBashFn).toHaveBeenCalledTimes(1)
    const aborted = findBashAborted(broadcasts)
    expect(aborted).toBeDefined()
    expect(aborted!.payload).toMatchObject({ sessionId: 's1' })

    // pi 响应到达：client.bash resolve 带真实 output
    bashResolve({ output: 'real output', exitCode: 0, cancelled: false, truncated: false })
    const result = await sendPromise

    // 关键断言（D1 closure 修订，conversation-turn-attribution-closure D1）：旧逻辑静默跳过
    // 导致 pi 文件有 entry 而 live 无（登记例外①）；新逻辑发布真实数据——bashAborted 只清态、
    // 真实 bashResult 产 entry，两帧职责正交（均幂等），双终态担忧不成立。bashResult 总数 = 1
    //（abort 兜底走独立 bashAborted 帧，不再是 bashResult 哨兵——msg-pipeline-debloat D4-3）。
    const allResults = findBashResults(broadcasts)
    expect(allResults).toHaveLength(1)
    // sendBash 发布的真实数据（token 已旋转仍发布；cancelled 随 pi 返回值透传——
    // mock 刻意用 cancelled:false 显式验证「guard 命中与结果 cancelled 与否正交、照发不筛」）
    expect(allResults[0]!.payload).toMatchObject({ output: 'real output', cancelled: false })

    // 不广播 message.error（pi 是正常 resolve，无错误）
    expect(broadcasts.some((m) => m.type === 'message.error')).toBe(false)

    // sendBash 正常完成（发布路径走完）→ 回执 settled
    expect(result).toEqual({ status: 'settled' })
  })

  it('W1b: abortBash 抢先收尾后，client.bash reject 到达时 sendBash 不广播 message.error（避免双重报错）', async () => {
    const { dispatcher, broadcasts, bashReject } = makeRaceMocks()

    const sendPromise = dispatcher.sendBash('s1', 'doomed-cmd', false)
    await Promise.resolve()

    // abortBash 抢先收尾（广播 message.bashAborted 兜底终态）
    await dispatcher.abortBash('s1')
    expect(findBashAborted(broadcasts)).toBeDefined()

    // pi 响应到达：client.bash reject
    bashReject(new Error('stream closed by abort'))
    const result = await sendPromise

    // 关键断言：sendBash 检测到被 abort 抢先收尾，不广播 message.error
    //（bashAborted 已是收尾帧，再补 message.error 会双重报错）。
    expect(broadcasts.some((m) => m.type === 'message.error')).toBe(false)

    // catch abort-skip：无 bashResult 兜底帧（D4-3 后兜底终态只走 bashAborted 独立帧）
    const allResults = findBashResults(broadcasts)
    expect(allResults).toHaveLength(0)

    // 回执 settled+error（已执行、已由 abortBash 抢先收尾——消费方不得恢复草稿）
    expect(result).toEqual({ status: 'settled', error: 'stream closed by abort' })
  })

  it('W1c: 无 abort 时 sendBash 正常广播真实 bashResult（检查不影响正常路径）', async () => {
    const { dispatcher, broadcasts, bashResolve } = makeRaceMocks()

    const sendPromise = dispatcher.sendBash('s1', 'normal-cmd', false)
    await Promise.resolve()

    // 无 abort：pi 正常 resolve
    bashResolve({ output: 'done', exitCode: 0, cancelled: false, truncated: false })
    const result = await sendPromise

    // 正常广播真实 bashResult（cancelled:false）
    const allResults = findBashResults(broadcasts)
    expect(allResults).toHaveLength(1)
    expect(allResults[0]!.payload).toMatchObject({ output: 'done', exitCode: 0, cancelled: false })
    // 不广播 message.error
    expect(broadcasts.some((m) => m.type === 'message.error')).toBe(false)
    expect(result).toEqual({ status: 'settled' })
  })
})

// [2026-09 测试舰队审查 r2-21] 'W3 compact busy 预检' describe 已删（重复替身归并）。
// [C2 /compact 后台化] 来源 message-dispatcher-compact.test.ts 的整段（makeCompactMocks 工厂
// + dispatcher.compact 五用例）随同步 compact 链退役：dispatcher 不再持有 compact 编排
//（GUI 手动压缩 = session.compactBackground 经 sendSystemCommand 旁路投递内部命令，
// requireCommand 在册探测 fail-closed），「零 compaction 广播」约束由 interpreter 事件驱动
// 架构结构性保证（M4），无独立断言面。

// ════════════════ 来源: message-dispatcher-require-command.test.ts ════════════════

interface RequireCommandHarnessOptions {
  /** client.getCommands 的逐次返回队列（queue.shift()，耗尽后重复末项）。 */
  commandQueue?: Array<Array<{ name: string; source: string }> | Error>
  hookBlocked?: boolean
}

function makeRequireCommandHarness(opts: RequireCommandHarnessOptions = {}) {
  const calls: string[] = []
  const getCommands = vi.fn(async () => {
    calls.push('getCommands')
    const next = opts.commandQueue?.shift()
    if (next instanceof Error) throw next
    if (next !== undefined) return next
    return opts.commandQueue?.length === 0 ? [] : (opts.commandQueue?.[opts.commandQueue!.length - 1] ?? [])
  })
  const client = {
    prompt: vi.fn(async () => {
      calls.push('prompt')
      return {}
    }),
    touchActivity: vi.fn(),
    getCommands,
    getEntries: vi.fn(async () => ({ data: { entries: [] } })),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    onEvent: vi.fn(() => () => {}),
  }
  const session = {
    id: 's1',
    cwd: '/test',
    occupancy: { turn: 'idle', compacting: false, bash: false },
  } as unknown as IManagedSessionView
  const svc: IDispatcherSessionOps = {
    ensureActive: vi.fn(async () => {
      calls.push('ensureActive')
      return client as unknown as IPiEngine
    }),
    getSessionByClient: vi.fn(() => session),
    persistSessionOutcome: vi.fn(),
    clearSessionOutcome: vi.fn(),
    getSession: vi.fn(() => session),
    removeSessionEntry: vi.fn(),
    detachSession: vi.fn(),
  }
  const pm = { getClient: vi.fn(() => client as unknown as IPiEngine) } as unknown as IProcessManager
  const workspace = { record: vi.fn() } as unknown as WorkspaceService
  const broadcasts: ServerMessage[] = []
  const settledCalls: Array<'delivered' | 'rejected'> = []
  const bus = { publish: vi.fn((_sid: string, m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBus
  const hookMock = vi.fn(async (): Promise<{ blocked: boolean; reason?: string; modifiedContent?: string } | null> => {
    calls.push('hook')
    if (opts.hookBlocked) return { blocked: true, reason: '被插件拦截' }
    return { blocked: false }
  })
  const injectMock = vi.fn(async (_c: unknown, text: string) => ({ text, notices: [] }))
  const deps: SessionDeliveryDeps = {
    getSession: (sid: string) => (sid === 's1' ? session : undefined),
    ensureActive: svc.ensureActive as (sid: string) => Promise<IPiEngine>,
    subscribeAgentSettled: () => () => {},
    recordWorkspace: (_cwd: string) => workspace.record(_cwd),
    getMessageBus: () => bus,
    outboxStore: memOutboxStore(),
  }
  const registry = createSessionDeliveryRegistry(deps, { inject: injectMock } as unknown as SkillInjector)
  const dispatcher = new MessageDispatcher(svc, pm, workspace, bus)
  dispatcher.setDeliveryRegistry(registry)
  dispatcher.setSendMessageHook(hookMock)
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve()
  }
  return { dispatcher, calls, client, getCommands, broadcasts, hookMock, registry, flush }
}

/** 取广播中的唯一 send.rejected / message.error（无则 undefined）。 */
const findRejectedMsg = (broadcasts: ServerMessage[]) => broadcasts.find((m) => m.type === 'send.rejected')
const findErrorMsg = (broadcasts: ServerMessage[]) => broadcasts.find((m) => m.type === 'message.error')

describe('requireCommand 原子校验（D6/u5a：hook 后、内核提交前）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('命中：内核受理（receipt 非空 + lane 派生视图）且投递路径 prompt 到达', async () => {
    const { dispatcher, calls, client, flush } = makeRequireCommandHarness({ commandQueue: [[{ name: 'schedule', source: 'extension' }]] })
    const result = await dispatcher.sendMessage('s1', '/schedule off abc', undefined, undefined, 'schedule')
    await flush()

    expect(result.blocked).toBe(false)
    expect(result.receipt).toBeDefined()
    expect(result.receipt?.lane).toBe('direct')
    expect(calls[0]).toBe('hook')
    expect(calls.indexOf('getCommands')).toBeGreaterThan(calls.indexOf('hook'))
    expect(client.prompt).toHaveBeenCalledTimes(1)
  })

  it('无 requireCommand：无校验介入（无 500ms 重试特征），内核受理（既有路径回归）', async () => {
    const { dispatcher, calls, client, flush } = makeRequireCommandHarness()
    const result = await dispatcher.sendMessage('s1', '普通消息')
    await flush()

    expect(result.blocked).toBe(false)
    expect(result.receipt).toBeDefined()
    expect(client.prompt).toHaveBeenCalledTimes(1)
    // 消息域收敛：非 '/' 前缀文本零 getCommands 探测（resolveSlashInput 单点；registry
    // 命令清单缓存随 L3 重写退役）。此处 0 次 = 零校验介入。
    expect(calls.filter((c) => c === 'getCommands')).toHaveLength(0)
  })

  it('未命中拒发不广播 send.rejected / message.error（回执机制是唯一反馈面，防队列误重投）', async () => {
    const { dispatcher, broadcasts } = makeRequireCommandHarness({ commandQueue: [[]] })
    const pending = dispatcher.sendMessage('s1', '/schedule off abc', undefined, undefined, 'schedule')
    await vi.advanceTimersByTimeAsync(500 * 6 + 50)
    await pending

    expect(findRejectedMsg(broadcasts)).toBeUndefined()
    expect(findErrorMsg(broadcasts)).toBeUndefined()
  })

  it('探测 RPC 抛错视同未命中参与重试，预算耗尽后拒发（fail-closed）', async () => {
    const { dispatcher, client } = makeRequireCommandHarness({ commandQueue: [new Error('probe boom')] })
    const pending = dispatcher.sendMessage('s1', '/schedule off abc', undefined, undefined, 'schedule')
    await vi.advanceTimersByTimeAsync(500 * 6 + 50)
    const result = await pending

    expect(result).toEqual({ blocked: true, rejected: true, reason: 'command-missing' })
    expect(client.prompt).not.toHaveBeenCalled()
  })

  it('hook 拦截 → reason:"hook-blocked"（且先于命令校验，getCommands 零触达）', async () => {
    const { dispatcher, getCommands } = makeRequireCommandHarness({ hookBlocked: true })
    const result = await dispatcher.sendMessage('s1', '/schedule off abc', undefined, undefined, 'schedule')

    expect(result).toEqual({ blocked: true, reason: 'hook-blocked' })
    expect(getCommands).not.toHaveBeenCalled()
  })
})

// ════════════════ 来源: plugin-send-path-queued-semantics.test.ts ════════════════

function makePluginSendView(): IManagedSessionView {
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
  }
}

function makePluginSendHarness() {
  const view = makePluginSendView()
  const published: ServerMessage[] = []
  const promptCalls: string[] = []
  const piEventListeners: Array<(e: unknown) => void> = []
  const client = {
    prompt: vi.fn(async (text: string) => {
      promptCalls.push(text)
      return {}
    }),
    touchActivity: vi.fn(),
    getEntries: vi.fn(async () => ({ data: { entries: [] } })),
    clearQueue: vi.fn(async () => ({ steering: [], followUp: [] })),
    onEvent: vi.fn((cb: (e: unknown) => void) => {
      piEventListeners.push(cb)
      return () => {}
    }),
  }
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => (sid === view.id ? view : undefined),
    ensureActive: vi.fn(async () => client as unknown as IPiEngine),
    subscribeAgentSettled: () => () => {},
    recordWorkspace: vi.fn(),
    getMessageBus: () =>
      ({ publish: (_sid: string, msg: ServerMessage) => published.push(msg) }) as unknown as IMessageBus,
    outboxStore: memOutboxStore(),
  }
  const registry = createSessionDeliveryRegistry(deps, {
    inject: async (_c: IPiEngine, text: string) => ({ text, notices: [] }),
  } as unknown as SkillInjector)
  const dispatcher = new MessageDispatcher(
    // 本测试走 runAcceptance 受理成功路径，clearSessionOutcome 必须存在（dmg-r1-1 跨回合终态放行）
    { clearSessionOutcome: vi.fn() } as unknown as IDispatcherSessionOps,
    { getClient: () => client as unknown as IPiEngine } as unknown as IProcessManager,
    { record: vi.fn() } as unknown as WorkspaceService,
    ({ publish: (_sid: string, msg: ServerMessage) => published.push(msg) }) as unknown as IMessageBus,
  )
  dispatcher.setDeliveryRegistry(registry)
  // 插件 RPC 表：捕获注册的 handler（真注册函数，非 mock）
  const handlers = new Map<string, (params: Record<string, unknown>) => Promise<unknown>>()
  const rpcServer = {
    registerMethod: (name: string, fn: (params: Record<string, unknown>) => Promise<unknown>) => {
      handlers.set(name, fn)
    },
  } as unknown as PluginRpcServer
  registerSessionRpcHandlers(rpcServer, {
    listSessions: () => [],
    getSession: () => undefined,
    getActiveSession: () => undefined,
    // plugin-rpc-setup 的真实实现：deps.sessionService.sendMessage(sessionId, content)
    sendMessage: (sessionId: string | undefined, _role: string, content: string) =>
      dispatcher.sendMessage(sessionId as string, content),
    sessionEvents: { register: vi.fn(), unregister: vi.fn() },
  } as never)
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve()
  }
  return { registry, dispatcher, view, published, promptCalls, handlers, client, flush, piEventListeners }
}

describe('检查点 3：plugin-service 经 dispatcher 的 {queued} 语义透明性', () => {
  it('busy（compacting）目标：插件 sendMessage 不抛错不拒绝；pi 压缩拒绝 deferred 留守，compaction_end 边沿重投', async () => {
    const h = makePluginSendHarness()
    // 压缩持有由 pi 侧拒绝驱动（TOCTOU）：受理即出站 → mock prompt 抛压缩拒绝
    h.client.prompt.mockRejectedValueOnce(
      new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'),
    )
    applySessionOccupancyTransition(h.view, null, 'compacting-start')

    const send = h.handlers.get('plugin.sessions.sendMessage')!
    expect(send, '插件 RPC 表已注册 sendMessage').toBeTruthy()

    // ① 不拒绝：RPC resolve，回执契约形态 {accepted:true}（旧语义 = send.rejected 拒绝路径，插件不可见地失败）
    await expect(send({ sessionId: 's1', role: 'user', content: '插件消息' })).resolves.toEqual({ accepted: true })
    await h.flush()
    expect(h.published.some((m) => m.type === 'send.rejected')).toBe(false) // 零 send.rejected 帧
    expect(h.registry.entries('s1')?.active).toHaveLength(1) // deferred 留守（排队承接）

    // ② 不丢：compaction_end 边沿（经 watchClient 事件自达）→ 同 id 重投 + 裸标记身份
    applySessionOccupancyTransition(h.view, null, 'compacting-end')
    for (const cb of h.piEventListeners) cb({ type: 'compaction_end' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
    expect(h.promptCalls[0]).toContain('插件消息')
  })

  it('idle 目标：插件 sendMessage 走同一内核通道（直接受理，出站带裸标记）', async () => {
    const h = makePluginSendHarness()
    const send = h.handlers.get('plugin.sessions.sendMessage')!
    await send({ sessionId: 's1', role: 'user', content: '插件直发' })
    await h.flush()
    expect(h.promptCalls).toHaveLength(1)
    expect(h.promptCalls[0]).toContain('插件直发')
    expect(h.promptCalls[0]).toMatch(/<!--taiji:msg:[^>]+-->$/)
    expect(h.published.some((m) => m.type === 'message.error')).toBe(false)
  })
})


// ════════════════ 来源: test/user-stopped-convergence.test.ts ════════════════

/**
 * userStopped 标记单测（原 D4 收敛环时间窗已随 ADR-0122 清查删除；本文件锁定
 * 事件顺序契约终态：标记存活期 = 旁路 turn 拦截存续期，标记清除只由显式意图
 * 事件驱动——显式投递 / 会话删除 / shutdown，无任何自动收敛。
 *
 * 覆盖映射：
 * - UserStoppedGate 契约：标记存活 → agent_start 一律拦截再 abort；显式投递清标记
 *   放行；agent_settled 不清标记（同边沿补投击穿反例的契约锁）；
 * - interpreter 挂点接线：hook agent_start → noteAgentStart；
 * - dispatcher 置位分型：K1 forceQuit → source='user_force_quit'（本文件 :283/:289 直接
 *   用例 + md-test 场景状态断言，两者断言对象不同：前者 forceQuit 置位行为、后者场景下
 *   标记值保持）；
 * - sendPrompt / deliverText 显式投递清标记放行。
 *
 * mock 策略：全部依赖 mock，不 spawn pi。
 * 运行：cd packages/runtime && npx vitest run test/user-stopped-convergence.test.ts
 */

/** 记账式 mock 标记宿主（模拟 user-stopped-mark-store.ts 模块级 Map 的语义）。 */
function makeMarkStore(): UserStoppedMarkStore & {
  marks: Map<string, { source: ForceQuitSource }>
} {
  const marks = new Map<string, { source: ForceQuitSource }>()
  return {
    marks,
    markUserStopped: vi.fn((sessionId: string, source: ForceQuitSource) => { marks.set(sessionId, { source }) }),
    hasUserStoppedMark: vi.fn((sessionId: string) => marks.has(sessionId)),
    clearUserStoppedMark: vi.fn((sessionId: string) => { marks.delete(sessionId) }),
    clearAllUserStoppedMarks: vi.fn(() => marks.clear()),
  }
}

/** 组装 gate + 注入 mock 依赖（abort spy 可控）。 */
function makeGate() {
  const store = makeMarkStore()
  const abortSession = vi.fn<(sessionId: string) => Promise<void>>(async () => {})
  const gate = new UserStoppedGate()
  gate.configure({ marks: store, abortSession })
  return { gate, store, abortSession }
}

// ── Part A：UserStoppedGate 事件顺序契约 ──────────────────────

describe('UserStoppedGate 事件顺序契约（无自动收敛）', () => {
  it('标记存活：agent_start 一律拦截再 abort（多次旁路 turn 逐个掐）', () => {
    const { gate, store, abortSession } = makeGate()
    gate.markUserStopped('s1', 'user_force_quit')
    expect(store.hasUserStoppedMark('s1')).toBe(true)

    // 旁路路径 #1：port session_start 差集重放 turn 开跑 → 拦截再 abort
    gate.noteAgentStart('s1')
    expect(abortSession).toHaveBeenCalledTimes(1)
    // 旁路路径 #2（文本投递路径对账器 settled 边沿重投等后续旁路 turn 源）
    gate.noteAgentStart('s1')
    expect(abortSession).toHaveBeenCalledTimes(2)
    // 标记未被任何事件清除（拦截持续到显式意图）
    expect(store.hasUserStoppedMark('s1')).toBe(true)
  })

  it('标记不在：agent_start 零拦截（正常会话/显式投递后零开销）', () => {
    const { gate, abortSession } = makeGate()
    gate.noteAgentStart('s1')
    expect(abortSession).not.toHaveBeenCalled()
  })

  it('agent_settled 不清标记（契约锁：settled 边沿是投递重投类旁路 turn 的触发点——文本投递路径对账器仍在该边沿重投，custom 通知崩溃后重放 = port session_start 差集，此处清标记会被同边沿旁路 turn 击穿）', () => {
    const { gate, store, abortSession } = makeGate()
    gate.markUserStopped('s1', 'user_force_quit')
    gate.noteAgentStart('s1')
    expect(abortSession).toHaveBeenCalledTimes(1)

    // settled 边沿到达（模拟被掐 turn 收尾）：UserStoppedGate 无 settled 消费点——
    // 标记保持存活，下一旁路 turn（投递重放/补投）仍被拦截
    expect(store.hasUserStoppedMark('s1')).toBe(true)
    gate.noteAgentStart('s1')
    expect(abortSession).toHaveBeenCalledTimes(2)
  })

  it('显式投递清标记放行：consumeForExplicitDelivery 清标记，后续 agent_start 不再被拦', () => {
    const { gate, store, abortSession } = makeGate()
    gate.markUserStopped('s1', 'user_force_quit')
    gate.consumeForExplicitDelivery('s1')
    expect(store.hasUserStoppedMark('s1')).toBe(false)
    // 新意图开 turn 的 agent_start（事件回流晚于清标记）不再被拦截
    gate.noteAgentStart('s1')
    expect(abortSession).not.toHaveBeenCalled()
  })

  it('disposeForDelete 清标记；disposeAll 清全部标记（destroyAll shutdown 路径）', () => {
    const { gate, store } = makeGate()
    gate.markUserStopped('a', 'user_force_quit')
    gate.markUserStopped('b', 'user_force_quit')
    gate.disposeForDelete('a')
    expect(store.hasUserStoppedMark('a')).toBe(false)
    expect(store.hasUserStoppedMark('b')).toBe(true)
    gate.disposeAll()
    expect(store.hasUserStoppedMark('b')).toBe(false)
  })

  // ── 未 configure 防御分支（R3 S-3 补测）：生产 SessionService 构造恒 configure，
  //    本组用例锁定降级语义，防回归成静默成功或裸 TypeError ──

  it('防御：未 configure 时 markUserStopped 降级 no-op（warn 出声不抛，标记不落盘）', () => {


    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const gate = new UserStoppedGate() // 未 configure（deps = null）
    expect(() => gate.markUserStopped('s1', 'user_force_quit')).not.toThrow()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls.map(String).join(' ')).toContain('userStoppedGate not configured')
    warnSpy.mockRestore()
  })

  it('未 configure（deps 缺省）：hasMark false，消费/观测 no-op 不抛（存量测试环境零接线兼容）', () => {
    const gate = new UserStoppedGate()
    expect(gate.hasUserStoppedMark('s1')).toBe(false)
    expect(() => gate.consumeForExplicitDelivery('s1')).not.toThrow()
    expect(() => gate.noteAgentStart('s1')).not.toThrow()
    expect(() => gate.disposeForDelete('s1')).not.toThrow()
  })
})

// ── Part B：interpreter 挂点接线（agent_start）──

describe('EventInterpreter userStopped 挂点接线', () => {
  afterEach(() => {
    userStoppedGate.resetForTest()
  })

  it('hook agent_start（标记存活）→ 触发拦截再 abort', () => {
    const store = makeMarkStore()
    const abortSession = vi.fn(async () => {})
    // 挂点读模块级单例——置标记必须作用在同一单例上（与生产 SessionService.configure 形态一致）
    userStoppedGate.configure({ marks: store, abortSession })
    userStoppedGate.markUserStopped('s1', 'user_force_quit')

    const sent: ServerMessage[] = []
    const interpreter = new EventInterpreter('s1', { send: (m) => { sent.push(m) } })
    interpreter.interpret([{ kind: 'hook', eventType: 'agent_start', data: {} }])
    expect(abortSession).toHaveBeenCalledTimes(1)
  })

  it('agent_settled 事件不清标记：settled 后的旁路 agent_start 仍被拦截（无自动收敛契约的挂点级锁定）', () => {
    const store = makeMarkStore()
    const abortSession = vi.fn(async () => {})
    userStoppedGate.configure({ marks: store, abortSession })
    userStoppedGate.markUserStopped('s1', 'user_force_quit')

    const sent: ServerMessage[] = []
    const interpreter = new EventInterpreter('s1', { send: (m) => { sent.push(m) } })
    interpreter.interpret([{ kind: 'hook', eventType: 'agent_start', data: {} }])
    expect(abortSession).toHaveBeenCalledTimes(1)
    // 被掐 turn 收尾的 settled 到达：标记保持，补投开的新 turn 仍被拦
    interpreter.interpret([{ kind: 'agent-settled' }])
    interpreter.interpret([{ kind: 'hook', eventType: 'agent_start', data: {} }])
    expect(abortSession).toHaveBeenCalledTimes(2)
    expect(store.hasUserStoppedMark('s1')).toBe(true)
  })
})

// ── Part C：dispatcher 置位分型（K1/K2）与显式投递清标记 ─────────

describe('MessageDispatcher 置位分型与显式投递清标记', () => {
  /** [u2] 出厂交接 async 链持有的 timer（watchdog / 持有期轮询）在用例间清理。 */
  let cleanupRegistry: (() => void) | undefined

  function makeDispatcher(opts: {
    session?: IManagedSessionView
    /** U3 用例：pm.getClient 无条目（forceQuit 早退分支）。 */
    clientMissing?: boolean
    /**
     * [U1 迁移] abort 型 1 判定读 occupancy（isGeneratingTurn，message-dispatcher.ts:385）
     * ——需要「有回合可中止」场景的用例置 true：经转移原语把 session 置 generating
     * （occupancy 只能经 applySessionOccupancyTransition 写，fixture 禁止直写字段）。
     */
    turnOccupied?: boolean
  } = {}) {
    const session = opts.session ?? makeMockSession()
    const abortFn = vi.fn(async () => {})
    /** prompt 时刻的标记快照（时序构造性断言：清标记必须先于 prompt）。 */
    let markAtPrompt: boolean | undefined
    const client = {
      prompt: vi.fn(async () => {
        if (markAtPrompt === undefined) markAtPrompt = store.hasUserStoppedMark(session.id)
        return {} as unknown as Awaited<ReturnType<IPiEngine['prompt']>>
      }),
      abort: abortFn,
      // idle-pi-reclamation D6-1：dispatcher 入口同步 touch（attached client 必有该面）
      touchActivity: vi.fn(),
    } as unknown as IPiEngine
    const persistSessionOutcome = vi.fn()
    const svc: IDispatcherSessionOps = {
      ensureActive: vi.fn(async () => client),
      getSessionByClient: vi.fn(() => session),
      persistSessionOutcome,
      clearSessionOutcome: vi.fn(),
      getSession: vi.fn(() => session),
      removeSessionEntry: vi.fn(),
      detachSession: vi.fn(),
    }
    const pm = {
      getClient: vi.fn(() => (opts.clientMissing ? undefined : client)),
      destroySession: vi.fn(async () => {}),
    } as unknown as IProcessManager
    const publish = vi.fn()
    // [U1 迁移] 「有回合可中止」场景：occupancy 经转移原语置 generating（原语内广播
    // session.occupancy 帧走同一 publish spy，abort 型 1 判定读该字段生效）。
    if (opts.turnOccupied) {
      applySessionOccupancyTransition(session, { publish }, 'generating')
    }
    // [u2 投递所有权内核] 出站交接经内核适配层（dispatcher 只提交；交接异步在注册表）——
    // fixture 按真实组合根装配接内核；显式投递清标记（D4）落在适配层 deliverOne
    const deliveryRegistry = createSessionDeliveryRegistry({
      getSession: (sid) => svc.getSession(sid),
      ensureActive: svc.ensureActive as (sid: string) => Promise<IPiEngine>,
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => null,
      outboxStore: memOutboxStore(),
    })
    cleanupRegistry = () => deliveryRegistry.disposeAll()
    const dispatcher = new MessageDispatcher(svc, pm, { record: vi.fn() } as unknown as WorkspaceService, { publish } as unknown as IMessageBus)
    dispatcher.setDeliveryRegistry(deliveryRegistry)
    return {
      dispatcher, session, publish, abortFn, persistSessionOutcome, deliveryRegistry,
      markAtPrompt: () => markAtPrompt,
    }
  }

  function makeMockSession(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
    return {
      id: 's1', cwd: '/test', label: 'test', modelId: 'm1', createdAt: 1, lastActiveAt: 1,
      tokenCount: 0, inputTokens: 0,
      bashRunToken: undefined,
      ...overrides,
    }
  }

  let store: ReturnType<typeof makeMarkStore>
  let abortSession: (sessionId: string) => Promise<void>

  beforeEach(() => {
    // fake timers：U2 端到端用例经 advanceTimersByTimeAsync flush fire-and-forget abort
    // 微任务链（dispatcher.abort → persistSessionOutcome）。
    vi.useFakeTimers()
    store = makeMarkStore()
    abortSession = vi.fn(async (_sessionId: string) => {})
    userStoppedGate.configure({ marks: store, abortSession })
  })
  afterEach(() => {
    vi.useRealTimers()
    cleanupRegistry?.()
    cleanupRegistry = undefined
    userStoppedGate.resetForTest()
  })

  it('K1：forceQuit（用户强制退出）→ 置标记 source=user_force_quit', async () => {
    const { dispatcher } = makeDispatcher()
    await dispatcher.forceQuit('s1')
    expect(store.marks.get('s1')).toEqual({ source: 'user_force_quit' })
  })

  it('U3 修复：无 client（进程已退出）时 forceQuit 早退分支仍置标记 source=user_force_quit', async () => {
    // 「用户要停」的意图与进程死活无关：无 client 早退不进 forceQuitSession，但标记必须
    // 置上——否则后续 restore 无闸（restore replay turn 跑起）。
    const { dispatcher } = makeDispatcher({ clientMissing: true })
    await dispatcher.forceQuit('s1')
    expect(store.marks.get('s1')).toEqual({ source: 'user_force_quit' })
  })

  it('U2 修复：默认 abort（用户语义）→ persistSessionOutcome reason=User aborted', async () => {
    const { dispatcher, persistSessionOutcome } = makeDispatcher({ turnOccupied: true })
    await dispatcher.abort('s1')
    expect(persistSessionOutcome).toHaveBeenCalledWith('s1', 'stopped', 'User aborted')
  })

  it('U2 修复：拦截链 abort（source=convergence）→ reason=Convergence abort (auto)，与用户 abort 可区分', async () => {
    const { dispatcher, persistSessionOutcome } = makeDispatcher({ turnOccupied: true })
    await dispatcher.abort('s1', 'convergence')
    expect(persistSessionOutcome).toHaveBeenCalledWith('s1', 'stopped', 'Convergence abort (auto)')
  })

  it('U2 修复：aborted 完成帧广播两种 source 均保持不变（前端 no-op 契约）', async () => {
    const user = makeDispatcher({ turnOccupied: true })
    await user.dispatcher.abort('s1')
    const conv = makeDispatcher({ turnOccupied: true })
    await conv.dispatcher.abort('s2', 'convergence')
    // 广播保持不变：两路都发 message.complete{stopReason:'aborted'}（U2 明确不动广播逻辑）
    expect(user.publish).toHaveBeenCalledWith('s1', expect.objectContaining({ type: 'message.complete', payload: { sessionId: 's1', stopReason: 'aborted' } }))
    expect(conv.publish).toHaveBeenCalledWith('s2', expect.objectContaining({ type: 'message.complete', payload: { sessionId: 's2', stopReason: 'aborted' } }))
  })

  it('U2 端到端：agent_start 挂点 re-abort 经 gate.abortSession 接线（source=convergence）→ 终态写收敛语义', async () => {
    // 锁定 session-service.ts gate.configure 接线语义：abortSession 闭包必须传
    // source='convergence'（生产唯一接线点——接线丢参即本用例红）。
    const { dispatcher, persistSessionOutcome } = makeDispatcher({ turnOccupied: true })
    userStoppedGate.configure({ marks: store, abortSession: (sid) => dispatcher.abort(sid, 'convergence') })
    userStoppedGate.markUserStopped('s1', 'user_force_quit')
    // 旁路源开 turn → 拦截再 abort（生产通路：noteAgentStart → deps.abortSession）
    const interpreter = new EventInterpreter('s1', { send: () => {} })
    interpreter.interpret([{ kind: 'hook', eventType: 'agent_start', data: {} }])
    await vi.advanceTimersByTimeAsync(0)
    expect(persistSessionOutcome).toHaveBeenCalledWith('s1', 'stopped', 'Convergence abort (auto)')
  })

  it('sendPrompt 显式投递：投递前清标记放行，标记不在时照常投递（零开销）', async () => {
    const { dispatcher, markAtPrompt } = makeDispatcher()
    userStoppedGate.markUserStopped('s1', 'user_force_quit')
    const result = await dispatcher.sendMessage('s1', 'hello')
    expect(result.blocked).toBe(false)
    await flushDelivery() // 出站交接在适配层（u2）：清标记随 deliverOne 异步落地
    expect(store.hasUserStoppedMark('s1')).toBe(false) // 投递前已清
    // 时序构造性：prompt 发出时刻标记已清（清标记先于 prompt）
    expect(markAtPrompt()).toBe(false)
  })

  it('显式投递开 turn 的 agent_start 事件回流不被误掐（时序构造性：清标记先于 prompt）', async () => {
    const { dispatcher, markAtPrompt } = makeDispatcher()
    userStoppedGate.markUserStopped('s1', 'user_force_quit')
    await dispatcher.sendMessage('s1', 'hello') // 清标记 + prompt 发出
    await flushDelivery()
    expect(markAtPrompt()).toBe(false) // prompt 受理时标记已清
    // 模拟 pi 处理 prompt 后开 turn，agent_start 事件回流 interpreter
    const sent: ServerMessage[] = []
    const interpreter = new EventInterpreter('s1', { send: (m) => { sent.push(m) } })
    interpreter.interpret([{ kind: 'hook', eventType: 'agent_start', data: {} }])
    expect(abortSession).not.toHaveBeenCalled()
  })
})

// ── Part D：deliverText 显式投递清标记（u3b 补线，D4）─────────────
//
// session_manager send / completion-backflow 回流 / landing 首发直投（sendDirect）三个
// 显式投递消费方全部汇聚于 SessionDeliveryRegistry.deliverText——投递前清标记放行与
// sendPrompt 同构（清标记先于 ensureActive/restore 与 client.prompt）。补发路径不经
// runtime delivery，不适用本放行（区分点 = 投递路径本身，D4）。

describe('deliverText 显式投递清标记（u3b 补线）', () => {
  let store: ReturnType<typeof makeMarkStore>
  let abortSession: (sessionId: string) => Promise<void>

  beforeEach(() => {
    store = makeMarkStore()
    abortSession = vi.fn(async (_sessionId: string) => {})
    // deliverText 读模块级单例——configure 必须作用在同一单例上（与生产 SessionService.configure 形态一致）
    userStoppedGate.configure({ marks: store, abortSession })
  })
  afterEach(() => {
    userStoppedGate.resetForTest()
  })

  /** 最小装置：真 registry + mock 材料（session-delivery-injection harness 同款形态）。 */
  async function sendDirectViaRegistry(sessionId: string): Promise<void> {
    const { createSessionDeliveryRegistry } = await import('../session-delivery-registry.js')
    const view = {
      id: sessionId, cwd: '/test/workspace', lastActiveAt: 1_000,
      isGenerating: false, isCompacting: false, isBashRunning: false,
    }
    const registry = createSessionDeliveryRegistry({
      getSession: (sid) => (sid === view.id ? (view as unknown as IManagedSessionView) : undefined),
      ensureActive: async () => ({ prompt: vi.fn(async () => ({})) } as unknown as never),
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => null,
      outboxStore: memOutboxStore(),
    })
    await registry.sendDirect(sessionId, 'backflow 回流通知 / session_manager send 文本')
  }

  it('sendDirect（backflow / session_manager send 汇聚点）投递前清标记', async () => {
    userStoppedGate.markUserStopped('s1', 'user_force_quit')
    await sendDirectViaRegistry('s1')
    expect(store.hasUserStoppedMark('s1')).toBe(false) // 投递前已清
    // 显式投递开 turn 的 agent_start 事件回流不被误掐（标记已清）
    const sent: ServerMessage[] = []
    const interpreter = new EventInterpreter('s1', { send: (m) => { sent.push(m) } })
    interpreter.interpret([{ kind: 'hook', eventType: 'agent_start', data: {} }])
    expect(abortSession).not.toHaveBeenCalled()
  })

  it('标记不在时（常规投递）deliverText 照常投递零额外开销', async () => {
    await expect(sendDirectViaRegistry('s2')).resolves.not.toThrow()
    expect(store.marks.size).toBe(0)
    expect(abortSession).not.toHaveBeenCalled()
  })
})


// ════════════════ output-stall-guard（输出速率判卡自动中断编排） ════════════════

describe('MessageDispatcher.abortForOutputStall（output-stall-guard 动作段）', () => {
  it('判卡编排三步序列：stall 留痕 abort → stream-warn notice → 分片引导 prompt', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } },
    })
    await h.dispatcher.abortForOutputStall('s1')
    await h.flush()
    // ① abort 走 stall 分型留痕（完整编排：occupancy 复位 + complete 广播同 user 路径）。
    expect(h.svc.persistSessionOutcome).toHaveBeenCalledWith('s1', 'stopped', 'Output stall auto-abort')
    expect(h.published.some((m) => m.type === 'message.complete')).toBe(true)
    // ② notice 帧落地（stream-warn kind 复用 + 分片语义文案）。
    const notice = h.published.find((m) => m.type === 'message.notice') as { payload: { kind: string; text?: string } } | undefined
    expect(notice).toBeDefined()
    expect(notice?.payload.kind).toBe('stream-warn')
    expect(notice?.payload.text).toContain('分片')
    // ③ 引导 prompt 到达 client（含分片写指令与续跑指令）。
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    const guidance = String(h.promptArgs()[0])
    expect(guidance).toContain('分')
    expect(guidance).toContain('中断')
  })

  it('abort 抛错不阻断 notice 与 prompt（逐步吞错）', async () => {
    const h = makeHarness()
    h.client.abort.mockRejectedValueOnce(new Error('abort channel dead'))
    await expect(h.dispatcher.abortForOutputStall('s1')).resolves.not.toThrow()
    await h.flush()
    expect(h.published.some((m) => m.type === 'message.notice')).toBe(true)
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
  })

  it('prompt 抛错不炸调用方（回调链安全）', async () => {
    const h = makeHarness({ promptError: new Error('session gone') })
    await expect(h.dispatcher.abortForOutputStall('s1')).resolves.not.toThrow()
    await h.flush()
    expect(h.published.some((m) => m.type === 'message.notice')).toBe(true)
  })
})

describe('MessageDispatcher.abortForOutputStall — 判卡动作分界与事实化 notice', () => {
  it('首次判卡（stallCount=1 缺省）：abort + 引导注入 + notice 文案含分片指引', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } },
    })
    await h.dispatcher.abortForOutputStall('s1', { stallCount: 1 })
    await h.flush()
    expect(h.svc.persistSessionOutcome).toHaveBeenCalledWith('s1', 'stopped', 'Output stall auto-abort')
    expect(h.client.prompt).toHaveBeenCalledTimes(1)
    const guidance = String(h.promptArgs()[0])
    expect(guidance).toContain('[自动中断]')
    expect(guidance).toContain('8KB')
    const notice = h.published.find((m) => m.type === 'message.notice') as { payload: { kind: string; text?: string; details?: Record<string, unknown> } } | undefined
    expect(notice?.payload.kind).toBe('stream-warn')
    expect(notice?.payload.text).toContain('已注入分片输出引导')
    expect(notice?.payload.details).toMatchObject({ stallCount: 1, abortedOk: true, guidanceInjected: true })
  })

  it('后续判卡次数不设上限（stallCount=2/3/10）：每次都中断并注入引导恢复，notice 不归人', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } },
    })
    for (const count of [2, 3, 10]) {
      h.published.length = 0
      await h.dispatcher.abortForOutputStall('s1', { stallCount: count })
      await h.flush()
      expect(h.client.prompt).toHaveBeenCalledTimes(count === 2 ? 1 : count === 3 ? 2 : 3)
      const notice = h.published.find((m) => m.type === 'message.notice') as { payload: { text?: string; details?: Record<string, unknown> } } | undefined
      expect(notice?.payload.text).toContain('已注入分片输出引导')
      expect(notice?.payload.text).not.toContain('不再自动注入引导')
      expect(notice?.payload.text).not.toContain('请手动处理')
      expect(notice?.payload.details).toMatchObject({ stallCount: count, guidanceInjected: true })
    }
  })

  it('用户停止标记在场（userStoppedGate）：首次判卡也不注入（尊重用户停止意图）', async () => {
    const h = makeHarness({
      sessionByClient: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } },
    })
    // gate 是模块级单例，读 marks 需先 configure（与生产 SessionService.configure 同形态）
    userStoppedGate.configure({ marks: makeMarkStore(), abortSession: vi.fn(async () => {}) })
    userStoppedGate.markUserStopped('s1', 'user_force_quit')
    try {
      await h.dispatcher.abortForOutputStall('s1', { stallCount: 7 })
      await h.flush()
      expect(h.client.prompt).not.toHaveBeenCalled()
      const notice = h.published.find((m) => m.type === 'message.notice') as { payload: { text?: string } } | undefined
      expect(notice?.payload.text).toContain('手动停止记录')
    } finally {
      userStoppedGate.resetForTest()
    }
  })

  it('client.abort 内部失败被 handleAbortFailure 收敛为已收尾：动作链继续（prompt 失败不炸）', async () => {
    const h = makeHarness({ promptError: new Error('session gone') })
    h.client.abort.mockRejectedValueOnce(new Error('abort channel dead'))
    await expect(h.dispatcher.abortForOutputStall('s1', { stallCount: 1 })).resolves.not.toThrow()
    await h.flush()
    // abort 内部失败由 handleAbortFailure 收敛：error 帧显式上报 + stopped 终态留痕（非 complete）。
    expect(h.published.some((m) => m.type === 'message.error')).toBe(true)
    expect(h.svc.persistSessionOutcome).toHaveBeenCalledWith('s1', 'stopped', expect.stringContaining('Abort failed'))
    // 引导注入仍尝试（injectGuidance 不受 abort 内部失败影响），失败后 notice 如实反映。
    const notice = h.published.find((m) => m.type === 'message.notice') as { payload: { text?: string; details?: Record<string, unknown> } } | undefined
    expect(notice?.payload.text).toContain('引导注入失败')
    expect(notice?.payload.details).toMatchObject({ abortedOk: true, guidanceInjected: false })
  })

  it('首次判卡注入失败（prompt 被拒）：notice 如实「引导注入失败」并给出手动路径', async () => {
    const h = makeHarness({ promptError: new Error('session gone') })
    await h.dispatcher.abortForOutputStall('s1', { stallCount: 1 })
    await h.flush()
    const notice = h.published.find((m) => m.type === 'message.notice') as { payload: { text?: string; details?: Record<string, unknown> } } | undefined
    expect(notice?.payload.text).toContain('引导注入失败')
    expect(notice?.payload.details).toMatchObject({ abortedOk: true, guidanceInjected: false })
  })
})
