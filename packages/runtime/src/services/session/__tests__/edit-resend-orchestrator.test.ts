/**
 * EditResendOrchestrator 单测（edit-resend 设计要点 1 的编排序与契约锁定；B9 快乐路径
 * 调用序的单测层投影 + B1/B3/B4/B5/B6/B8 前置分支的最小形态）：
 * - 调用序（c2 outbox 先行重排，wave-2.5）= 定位（get_entries#1）→ 信令前校验 → 受理
 *   （sendMessage，出站由 revoking hold 挂起）→ 信令（prompt /__taiji_nav__ <entryId>
 *   taiji:edited）→ 复核（重取句柄 + get_entries#2）→ 派生态失效 → 成功放行出站；
 *   受理后任何失败分支经 finally 撤销受理条目（registry.cancel，零出站）；
 * - revoking hold 互斥：编排在途时并发 beginRevokeHold 失败（busy），try/finally 全路径释放；
 * - 六码失败臂逐形态 + blocked / kernel-unwired 内部标记码映射；
 * - 幂等语义差异：目标不在活跃链 → 拒绝 no-mapping 不发信令（表 5 I1，与撤回幂等成功不同）。
 *
 * 内核交互（registry / sendMessage）以窄接口替身驱动——编排层序是本套件判定对象，内核
 * 出站挂起（E-06 hold 边沿）由探针层 e06-revoking-hold 与真机 T1 覆盖。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { TAIJI_NAV_COMMAND } from '@taiji/shared'
import { EditResendOrchestrator } from '../edit-resend-orchestrator.js'
import type { EditResendOrchestratorDeps } from '../edit-resend-orchestrator.js'
import type { IPiEngine } from '../../ports/pi-engine.js'
import type { IManagedSessionView } from '../types.js'
import type { SessionDeliveryRegistry } from '../session-delivery-registry.js'

const SID = 's1'
const UUID_A = 'u-11111111-1111-4111-8111-111111111111'
// 投递裸标记（内核 withDeliveryMarker 对全部投递消息统一尾附——locateTarget 末尾锚判据的
// 数据前提，P-04-02 wave-1 后通道 a 映射 entry 必须以本标记结尾）
const MARKER_A = `\n<!--taiji:msg:11111111-1111-4111-8111-111111111111-->`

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

/** 标准树：e1(user) → e2(user M，编辑目标，clientUuid 映射 + 末尾投递标记) → e3(assistant)，leaf=e3。 */
function standardTree(): MutableTree {
  return {
    entries: [
      msgEntry('e1', null, 'user', '你好'),
      msgEntry('e2', 'e1', 'user', `帮我写个排序${MARKER_A}`),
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
  /** wave-1 A-01-01：getSession 逐次出队（第 1 次 = 入口空闲检查、第 2 次 = 信令前二次复查），耗尽后回落 view。 */
  sessionViews?: IManagedSessionView[]
  /** wave-1 P-04-04：内核 active 条目替身（live 数组——capture 在编排入口，清扫只消费冻结快照）。 */
  activeIds?: string[]
  /** hasRunningWorkflow 替身的观察缝（在 capture 与清扫之间注入并发受理，证「不扫 hold 后新受理」）。 */
  onWorkflowCheck?: () => void
}

function makeHarness(opts: HarnessOptions = {}) {
  const view = makeView(opts.view)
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
  it('ORDER_LOCATE_SUBMIT_NAV_VERIFY：定位 → 受理 → 信令 → 复核顺序（c2 outbox 先行）；信令串携带 taiji:edited', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const outcome = await h.run()
    expect(outcome).toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
    // 信令串：`/__taiji_nav__ <entryId> taiji:edited`（label 锚审计，N1 两参形态）
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2 taiji:edited`])
    // 调用序（c2）：ensure_active → get_entries#1（定位+校验）→ submit（受理，出站被 hold 挂起）
    // → nav-signal → ensure_active（复核前重取句柄）→ get_entries#2（复核）
    expect(h.callLog).toEqual(['ensure_active', 'get_entries', 'submit', 'nav-signal', 'ensure_active', 'get_entries'])
    // 受理条目不被撤销（成功路径）
    expect(h.cancelCalls).toEqual([])
    h.flush()
  })

  it('DERIVED_INVALIDATED_AFTER_VERIFY + 恒配对：复核通过后 records 失效与插件信号成对触发', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await h.run()
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.invalidateSpy).toHaveBeenCalledWith(SID)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledWith(SID)
    // 失效在复核（get_entries#2）之后：callLog 中复核读是最后一个 get_entries
    expect(h.callLog.lastIndexOf('get_entries')).toBeGreaterThan(h.callLog.indexOf('nav-signal'))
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
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'busy', reason: 'another revoke/edit orchestration in progress' })
    expect(h.promptCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).not.toHaveBeenCalled() // 置位失败不进 try，不误清他人 hold
  })

  it('occupancy 任一维非空闲 → busy；workflow running → workflow-running（均零信令零投递）', async () => {
    const busy = makeHarness({ view: { occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } } })
    await expect(busy.run()).resolves.toEqual({ ok: false, error: 'busy', reason: 'session busy (occupancy)' })
    expect(busy.promptCalls).toEqual([])
    expect(busy.sendMessage).not.toHaveBeenCalled()

    const workflow = makeHarness({ hasRunningWorkflow: async () => true, rewind: { target: 'e2', parent: 'e1' } })
    await expect(workflow.run()).resolves.toEqual({ ok: false, error: 'workflow-running', reason: 'session has a running workflow' })
    expect(workflow.promptCalls).toEqual([])
    expect(workflow.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('ensureActive 失败 → pi-reclaimed；hold 释放', async () => {
    const h = makeHarness({ ensureActiveRejects: true })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'pi-reclaimed', reason: 'ensureActive failed' })
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B4 目标不在活跃链（已被前序回退带走，全文件仍在）→ no-mapping 不发信令不投递（表 5 I1 拒绝语义，与撤回幂等成功不同）', async () => {
    const h = makeHarness({ rewind: undefined })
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
    const h = makeHarness()
    h.client.getEntries.mockRejectedValueOnce(new Error('rpc dead'))
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'pre-signal get_entries read failed' })
    expect(h.promptCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B5 复核不过（信令已 resolve 但目标仍在活跃链）→ nav-failed、受理条目撤销、防御性派生态失效', async () => {
    // rewind 缺省 = 树不变（navigateTree 无效果形态）→ 复核 target-on-chain
    const h = makeHarness()
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'verify: target still on active chain' })
    // c2：受理已发生（先于信令）——失败分支经 finally 撤销受理条目（零出站）
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.cancelCalls).toEqual([UUID_A])
    // 复核不过四分支统一防御性失效（acceptance B5 裁决口径）：失效幂等，消除「信令与复核
    // 读取之间树被并发改动」的残影窗口（撤回编排的对称分支不在本枝范围，维持现状）
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('B5 变体：复核读失败（post get_entries 抛错）→ nav-failed + 受理撤销 + 防御性失效（两路成对）', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    // 第 1 次 get_entries（定位）成功，第 2 次（复核读）抛错——按序注入
    h.client.getEntries.mockResolvedValueOnce({ data: { entries: h.tree.entries, leafId: h.tree.leafId } })
    h.client.getEntries.mockRejectedValueOnce(new Error('rpc dead'))
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'verify: get_entries read failed' })
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.cancelCalls).toEqual([UUID_A])
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('c2 附带随手修：复核前重取句柄（pi 中途死亡 → ensureActive 惰性重生）', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await h.run()
    // ensureActive 调用两次：数据范围拉活 + 复核前重取（信令前句柄不再复用——CW-3 P2 假阴性消除）
    expect(h.callLog.filter((s) => s === 'ensure_active')).toHaveLength(2)
    expect(h.callLog.indexOf('submit')).toBeLessThan(h.callLog.indexOf('nav-signal'))
    expect(h.callLog.lastIndexOf('ensure_active')).toBeGreaterThan(h.callLog.indexOf('nav-signal'))
  })

  it('复核前句柄重取失败 → pi-reclaimed + 受理撤销 + 防御性失效（树状态不确定）', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    // 首次 ensureActive 放行，复核段重取失败——按序注入
    h.deps.ensureActive = vi.fn()
      .mockResolvedValueOnce(h.client as unknown as IPiEngine)
      .mockRejectedValueOnce(new Error('respawn failed'))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'pi-reclaimed', reason: 'verify: ensureActive failed' })
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.cancelCalls).toEqual([UUID_A])
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1)
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('sendSystemCommand 传输级失败 → nav-failed（树状态不确定）+ 受理条目撤销；hold 释放', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.deps.sendSystemCommand = vi.fn(async () => ({ kind: 'error' as const, message: 'ws dead' }))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'nav command transport error' })
    // c2：受理先于信令——传输失败撤销已受理条目（零出站）
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.cancelCalls).toEqual([UUID_A])
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('extension-missing / pi-reclaimed 信令终态码原样透传', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    h.deps.sendSystemCommand = vi.fn(async () => ({ kind: 'extension-missing' as const }))
    const again = new EditResendOrchestrator(h.deps)
    await expect(again.editAndResend(SID, UUID_A, '编辑后的文本', UUID_A)).resolves.toEqual({ ok: false, error: 'extension-missing', reason: 'nav command outcome: extension-missing' })
  })
})

describe('投递段契约（blocked / kernel-unwired / 受理回执）', () => {
  it('B7 hook 否决（blocked）→ 内部标记码，receipt 不产；受理阶段短路——零信令树未动 + 派生态未失效（c2）', async () => {
    const h = makeHarness({
      rewind: { target: 'e2', parent: 'e1' },
      sendMessageOutcome: { blocked: true },
    })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'blocked', reason: 'blocked by plugin hook' })
    // c2：hook 否决发生在受理阶段（信令之前）——零信令、树未动、无防御性失效面
    expect(h.promptCalls).toEqual([])
    expect(h.invalidateSpy).not.toHaveBeenCalled()
    expect(h.signalSpy).not.toHaveBeenCalled()
    // 受理事实不成立（hook 在内核提交之前短路）→ 无撤销动作
    expect(h.cancelCalls).toEqual([])
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('内核未接线形态（blocked:false + receipt 缺席）→ kernel-unwired 内部标记码', async () => {
    const h = makeHarness({
      rewind: { target: 'e2', parent: 'e1' },
      sendMessageOutcome: { blocked: false },
    })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'kernel-unwired', reason: 'delivery registry unwired' })
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('REPLY_CARRIES_SUBMIT_RECEIPT：成功臂携带内核受理回执原样（handler 映射 submit + segments 登记的数据面）', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    const receipt = { clientUuid: UUID_A, state: 'delivering' as const, lane: 'direct' as const, isCommand: true } as const
    h.sendMessage.mockResolvedValueOnce({ blocked: false, receipt } as Awaited<ReturnType<EditResendOrchestratorDeps['sendMessage']>>)
    await expect(h.run()).resolves.toEqual({ ok: true, receipt })
    // 投递不传 requireCommand（编辑稿不是命令，command-missing 不可达）
    expect(h.sendMessage).toHaveBeenCalledWith(SID, '编辑后的文本', undefined, UUID_A)
  })
})

// ── wave-1 修复守卫（prune-findings P-04-01/P-04-05/P-06-02/P-07-2/P-04-03/A-01-06/ ──
// ── A-01-01/P-04-04/P-05-01/P-05-02/P-05-03）正反两面 ─────────────────────────────
describe('wave-1 守卫：入口载荷形态（content-blocked，进 hold 前拒绝）', () => {
  it('P-04-01 正面：content 命令形态（trim 后 `/` 开头）→ content-blocked，零 hold 零信令零投递', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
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
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.orchestrator.editAndResend(SID, UUID_A, '/__taiji_nav__ e1 taiji:revoked EXTRA-TOKEN', 'u-draft')).resolves.toEqual({
      ok: false,
      error: 'content-blocked',
      reason: 'edited text starts with "/" (command form rejected)',
    })
    expect(h.promptCalls).toEqual([])
  })

  // P-06-02 的 images 形态攻击面随 images 链路整体删除（P-07-5 wave-1 死契约面清理）结构性
  // 闭合：session.editAndResend payload 无 images 字段（shared protocol 契约行 + 本编排 4 参
  // 签名为守卫），无形态可伪。
})

describe('wave-1 守卫：信令前目标与链校验（零树操作零清扫）', () => {
  it('P-07-2/P-04-03/A-01-06 正面：非 user 目标（assistant entryId 直用）→ no-mapping，零信令零清扫', async () => {
    const h = makeHarness({ activeIds: ['u-stale-1'], rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.orchestrator.editAndResend(SID, 'e3', '编辑后的文本', 'u-draft')).resolves.toEqual({ ok: false, error: 'no-mapping', reason: 'edit target is not a user message entry' })
    expect(h.promptCalls).toEqual([])
    expect(h.cancelCalls).toEqual([]) // 清扫在信令前校验之后——前置拒绝不产生清扫副作用
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('P-05-02/P-05-03 正面：活跃链断裂（parentId 悬空）→ 信令前 nav-failed，零信令零清扫零投递', async () => {
    const h = makeHarness({ activeIds: ['u-stale-1'], rewind: { target: 'e2', parent: 'e1' } })
    // 断点在目标之上（P-05-02 形态）：e1 的 parentId 悬空 → 回溯链 complete=false
    ;(h.tree.entries[0] as { parentId: string }).parentId = 'ghost-missing'
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'active chain broken pre-signal' })
    expect(h.promptCalls).toEqual([]) // 不发信令——原形态会先落盘回退再复核失败
    expect(h.cancelCalls).toEqual([])
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.invalidateSpy).not.toHaveBeenCalled() // 未发出信令，树未动，无防御性失效面
  })
})

describe('wave-1 守卫：信令前二次空闲复查（A-01-01）', () => {
  it('反面：入口空闲但信令前转忙（卡住条目恢复出站形态）→ busy，零信令零投递', async () => {
    const idle = makeView()
    const busy = makeView({ occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } })
    const h = makeHarness({ sessionViews: [idle, busy], rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'busy', reason: 'session turned busy before nav signal' })
    expect(h.promptCalls).toEqual([]) // 不发信令——真 pi isStreaming 会拒绝且并发条目落点分裂
    expect(h.sendMessage).not.toHaveBeenCalled()
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('正面：入口与信令前均空闲 → 二次复查放行（调用序含两次 occupancy 读取）', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
    expect(h.promptCalls).toEqual([`/${TAIJI_NAV_COMMAND} e2 taiji:edited`])
  })
})

describe('wave-1 守卫：active 清扫集合收敛（P-04-04）', () => {
  it('清扫集合 = 编排入口快照：hold 后新受理条目（workflow 检查窗内入册）不被清扫', async () => {
    const activeIds = ['u-old-stale']
    const h = makeHarness({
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
    const h = makeHarness({ activeIds: ['u-old-stale'] })
    const label = { type: 'label', id: 'L-prev', parentId: 'e1', label: 'taiji:edited', targetId: 'e2' }
    h.tree.entries = [...h.tree.entries, label]
    h.tree.leafId = 'L-prev'
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'no-mapping', reason: 'target not on active chain' })
    expect(h.cancelCalls).toEqual([])
    expect(h.promptCalls).toEqual([])
  })
})

describe('wave-1 守卫：复核后盘面验证（P-05-01 文件尾 label 锚）', () => {
  const anchorLine = JSON.stringify({ type: 'label', id: 'L-1', parentId: 'e1', timestamp: '2026-12-01T00:00:00.000Z', targetId: 'e2', label: 'taiji:edited' })
  let dir: string
  let filePath: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'edit-resend-anchor-'))
    filePath = join(dir, 'session.jsonl')
  } catch { // oe-exempt:20261201:test:测试夹具构建失败回退（无 tmp 环境时跳过磁盘用例）
    dir = ''
    filePath = ''
  }

  it('反面：锚未落盘（只读文件 / persist 失败形态）→ nav-failed + 受理撤销 + 防御性失效', async () => {
    if (!filePath) return
    writeFileSync(filePath, `${JSON.stringify({ type: 'message', id: 'e1', parentId: null })}\n`, 'utf-8')
    const h = makeHarness({ view: { sessionFilePath: filePath }, rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: false, error: 'nav-failed', reason: 'label anchor missing from session file tail' })
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
    expect(h.cancelCalls).toEqual([UUID_A]) // c2：受理先于信令——锚验证失败撤销已受理条目
    expect(h.invalidateSpy).toHaveBeenCalledTimes(1) // 树已在 pi 内存回退 = 不确定态，防御性失效
    expect(h.signalSpy).toHaveBeenCalledTimes(1)
    expect(h.endRevokeHoldSpy).toHaveBeenCalledTimes(1)
  })

  it('正面：锚在文件尾（含其后损坏行）→ 放行投递', async () => {
    if (!filePath) return
    writeFileSync(filePath, `${anchorLine}\nnot-json-corrupted-tail\n`, 'utf-8')
    const h = makeHarness({ view: { sessionFilePath: filePath }, rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
    expect(h.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('fail-open 边界：sessionFilePath 指向不存在文件（读侧故障）→ 按内存复核放行', async () => {
    const h = makeHarness({ view: { sessionFilePath: join(dir || tmpdir(), 'no-such-session.jsonl') }, rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
  })

  it('fail-open 边界：view 无 sessionFilePath（替身装配）→ 跳过盘面验证', async () => {
    const h = makeHarness({ rewind: { target: 'e2', parent: 'e1' } })
    await expect(h.run()).resolves.toEqual({ ok: true, receipt: { clientUuid: UUID_A, state: 'queued', lane: 'direct' } })
  })

  afterAll(() => {
    // maxRetries：teardown 递归删除与在途异步写竞争防 ENOTEMPTY flake（flake 卫生检查规则）
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
})
