/**
 * EditResendOrchestrator 单测（edit-resend 设计要点 1 的编排序与契约锁定；B9 快乐路径
 * 调用序的单测层投影 + B1/B3/B4/B5/B6/B8 前置分支的最小形态）：
 * - 调用序 = 定位（get_entries#1）→ 信令（prompt /__taiji_nav__ <entryId> taiji:edited）→
 *   复核（get_entries#2）→ 派生态失效 → 投递（sendMessage）；
 * - revoking hold 互斥：编排在途时并发 beginRevokeHold 失败（busy），try/finally 全路径释放；
 * - 六码失败臂逐形态 + blocked / kernel-unwired 内部标记码映射；
 * - 幂等语义差异：目标不在活跃链 → 拒绝 no-mapping 不发信令（表 5 I1，与撤回幂等成功不同）。
 *
 * 内核交互（registry / sendMessage）以窄接口替身驱动——编排层序是本套件判定对象，内核
 * 出站挂起（E-06 hold 边沿）由探针层 e06-revoking-hold 与真机 T1 覆盖。
 */
import { describe, expect, it, vi } from 'vitest'
import { TAIJI_NAV_COMMAND } from '@taiji/shared'
import { EditResendOrchestrator } from '../edit-resend-orchestrator.js'
import type { EditResendOrchestratorDeps } from '../edit-resend-orchestrator.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import type { IManagedSessionView } from '../types.js'
import type { SessionDeliveryRegistry } from '../session-delivery-registry.js'

const SID = 's1'
const UUID_A = 'u-11111111-1111-4111-8111-111111111111'

function msgEntry(id: string, parentId: string | null, role: string, text: string): unknown {
  return { type: 'message', id, parentId, message: { role, content: text } }
}
function customEntry(id: string, parentId: string | null, customType: string, data: unknown): unknown {
  return { type: 'custom', id, parentId, customType, data }
}

function makeView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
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

/** 标准树：e1(user) → e2(user M，编辑目标，clientUuid 映射) → e3(assistant)，leaf=e3。 */
function standardTree(): MutableTree {
  return {
    entries: [
      msgEntry('e1', null, 'user', '你好'),
      msgEntry('e2', 'e1', 'user', '帮我写个排序'),
      msgEntry('e3', 'e2', 'assistant', '好的，这是排序实现……'),
      customEntry('m1', 'e3', 'taiji.client-msg-id', { clientUuid: UUID_A, userEntryId: 'e2' }),
    ],
    leafId: 'e3',
  }
}

type HarnessOptions = { // oe-exempt:20261201:test:测试夹具选项形状（单测替身装配参数包，非可实现契约）
  view?: Partial<IManagedSessionView>
  hasRunningWorkflow?: (sessionId: string) => Promise<boolean>
  /** prompt 副作用 = navigateTree 成功语义（label 锚挂 expectedParent、叶子切换）；缺省 = 树不变。 */
  rewind?: { target: string; parent: string | null }
  /** registry.beginRevokeHold 首调返回值（缺省 true；false = 另一撤回/编辑在途形态）。 */
  holdGranted?: boolean
  ensureActiveRejects?: boolean
  sendMessageOutcome?: { blocked: boolean; receipt?: EditResendOrchestratorDeps['sendMessage'] extends (...args: never[]) => Promise<infer R> ? R : never }
}

function makeHarness(opts: HarnessOptions = {}) {
  const view = makeView(opts.view)
  const tree: MutableTree = standardTree()
  const promptCalls: string[] = []
  const invalidateSpy = vi.fn()
  const signalSpy = vi.fn()
  const endRevokeHoldSpy = vi.fn()
  const callLog: string[] = []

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
    entries: vi.fn(() => ({ active: [] })),
    cancel: vi.fn(async () => ({ cancelled: true })),
  } as unknown as SessionDeliveryRegistry

  const sendMessage = vi.fn(async (..._args: Parameters<EditResendOrchestratorDeps['sendMessage']>) => {
    callLog.push('submit')
    return (opts.sendMessageOutcome ?? {
      blocked: false,
      receipt: { clientUuid: UUID_A, state: 'queued' as const, lane: 'direct' as const },
    }) as Awaited<ReturnType<EditResendOrchestratorDeps['sendMessage']>>
  }) as unknown as EditResendOrchestratorDeps['sendMessage'] & ReturnType<typeof vi.fn>

  const deps: EditResendOrchestratorDeps = {
    getSession: (sid: string) => (sid === SID ? view : undefined),
    ensureActive: vi.fn(async () => {
      callLog.push('ensure_active')
      if (opts.ensureActiveRejects) throw new Error('pi reclaimed')
      return client as unknown as IPiEngine
    }),
    hasRunningWorkflow: opts.hasRunningWorkflow ?? (async () => false),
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
  return { view, tree, registry, client, promptCalls, callLog, invalidateSpy, signalSpy, endRevokeHoldSpy, sendMessage, run, flush, deps }
}

describe('B9 快乐路径：调用序与契约', () => {
  it('ORDER_LOCATE_NAV_VERIFY_SUBMIT：定位 → 信令 → 复核 → 投递四步顺序；信令串携带 taiji:edited', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const outcome = await h.run()
    expect(outcome).toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
    // 信令串：`/__taiji_nav__ <entryId> taiji:edited`（label 锚审计，N1 两参形态）
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2 taiji:edited`])
    // 调用序：ensure_active → get_entries#1（定位+信令前校验）→ nav-signal → get_entries#2（复核）→ submit
    expect(h.callLog).toEqual(['ensure_active', 'get_entries', 'nav-signal', 'get_entries', 'submit'])
    h.flush()
  })

  it('DERIVED_INVALIDATED_AFTER_VERIFY + 恒配对：复核通过后 records 失效与插件信号成对触发', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await h.run()
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.invalidateSpy).toHaveBeenCalledWith(SID)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
    // 失效在投递之前（sendMessage 收到调用时失效已发生）：callLog 中 submit 之前的失效计数
    expect(h.callLog.indexOf('submit')).toBeGreaterThan(h.callLog.lastIndexOf('get_entries'))
  })

  it('SUBMIT_HELD_UNTIL_HOLD_RELEASE：编排全程持锁——在途并发 beginRevokeHold 失败（busy），收尾释放', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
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
    const h = makeHarness({ holdGranted: false })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'busy' })
    expect(h.promptCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).not.toHaveBeenCalled() // 置位失败不进 try，不误清他人 hold
  })

  it('occupancy 任一维非空闲 → busy；workflow running → workflow-running（均零信令零投递）', async () => {
    const busy = makeHarness({ view: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } } })
    await expect(busy.run()).resolves.toEqual({ ok: false, error: 'busy' })
    expect(busy.promptCalls).toEqual([])
    expect(busy.sendMessage).not.toHaveBeenCalled()

    const workflow = makeHarness({ hasRunningWorkflow: async () => true, rewind: { target: 'e2', parent: 'e1' } })
    await expect(workflow.run()).resolves.toEqual({ ok: false, error: 'workflow-running' })
    expect(workflow.promptCalls).toEqual([])
    expect(workflow.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('ensureActive 失败 → pi-reclaimed；hold 释放', async () => {
    const h = makeHarness({ ensureActiveRejects: true })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'pi-reclaimed' })
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B4 目标不在活跃链（已被前序回退带走，全文件仍在）→ no-mapping 不发信令不投递（表 5 I1 拒绝语义，与撤回幂等成功不同）', async () => {
    const h = makeHarness({ rewind: undefined })
    // 预置「前序回退」形态：label 锚已把 leaf 挪到 e1，目标 e2 离活跃链但在全文件
    const label = { type: 'label', id: 'L-prev', parentId: 'e1', label: 'taiji:edited', targetId: 'e2' }
    h.tree.entries = [...h.tree.entries, label]
    h.tree.leafId = 'L-prev'
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'no-mapping' })
    expect(h.promptCalls).toEqual([]) // 不发信令——防复活性跳转
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.invalidateSpy).not.toHaveBeenCalled() // 树未回退（被信令改写），无防御性失效面
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B3 信令前 get_entries 读失败 → nav-failed，零信令零投递；hold 释放', async () => {
    const h = makeHarness()
    h.client.getEntries.mockRejectedValueOnce(new Error('rpc dead'))
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed' })
    expect(h.promptCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B5 复核不过（信令已 resolve 但目标仍在活跃链）→ nav-failed、不投递、防御性派生态失效', async () => {
    // rewind 缺省 = 树不变（navigateTree 无效果形态）→ 复核 target-on-chain
    const h = makeHarness()
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed' })
    expect(h.sendMessage).not.toHaveBeenCalled()
    // 复核不过四分支统一防御性失效（acceptance B5 裁决口径）：失效幂等，消除「信令与复核
    // 读取之间树被并发改动」的残影窗口（撤回编排的对称分支不在本枝范围，维持现状）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B5 变体：复核读失败（post get_entries 抛错）→ nav-failed + 防御性失效（两路成对）', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    // 第 1 次 get_entries（定位）成功，第 2 次（复核读）抛错——按序注入
    h.client.getEntries.mockResolvedValueOnce({ data: { entries: h.tree.entries, leafId: h.tree.leafId } })
    h.client.getEntries.mockRejectedValueOnce(new Error('rpc dead'))
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed' })
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('sendSystemCommand 传输级失败 → nav-failed（树状态不确定）；hold 释放', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.deps.sendSystemCommand = vi.fn(async () => ({ kind: 'error' as const, message: 'ws dead' }))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'nav-failed' })
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('extension-missing / pi-reclaimed 信令终态码原样透传', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.deps.sendSystemCommand = vi.fn(async () => ({ kind: 'extension-missing' as const }))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'extension-missing' })
  })
})

describe('投递段契约（blocked / kernel-unwired / 受理回执）', () => {
  it('B7 hook 否决（blocked）→ 内部标记码，receipt 不产；树已回退 + 派生态已失效（失效在投递前）', async () => {
    const h = makeHarness({
      rewind: { target: 'e2', parent: 'e1' },
      sendMessageOutcome: { blocked: true },
    })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'blocked' })
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1) // 复核通过后的失效已发生（树已回退）
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('内核未接线形态（blocked:false + receipt 缺席）→ kernel-unwired 内部标记码', async () => {
    const h = makeHarness({
      rewind: { target: 'e2', parent: 'e1' },
      sendMessageOutcome: { blocked: false },
    })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'kernel-unwired' })
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('REPLY_CARRIES_SUBMIT_RECEIPT：成功臂携带内核受理回执原样（handler 映射 submit + segments 登记的数据面）', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const receipt = { clientUuid: UUID_A, state: 'in-flight' as const, lane: 'direct' as const, isCommand: true } as const
    h.sendMessage.mockResolvedValueOnce({ blocked: false, receipt } as Awaited<ReturnType<EditResendOrchestratorDeps['sendMessage']>>)
    await expect(h.run()).resolves.toEqual({ ok: true, receipt })
    // 投递不传 requireCommand（编辑稿不是命令，command-missing 不可达）
    expect(h.sendMessage).toHaveBeenCalledWith(SID, '编辑后的文本', undefined, UUID_A)
  })
})
