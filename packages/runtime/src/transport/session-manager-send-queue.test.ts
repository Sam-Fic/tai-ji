/**
 * sd-u5（session-manager send 排队）单元验收测试。
 *
 * 覆盖 A1-A6 验收（describe 名含验收 id，cw 名字级比对）：
 * - A1: busy 时入队而非拒绝（真内核 + mock kernel port 材料）
 * - A2: sendChecked 失败同步返回 error + hint
 * - A3: sessionId 单例注册表（同 id 复用 handle）
 * - A4: handleCreate 初始 prompt 直投（不走内核队列，失败照旧 throw 走外层 catch）
 * - A5: D7 置位副作用（occupancy dispatching 置位 + lastActiveAt/workspaceService.record 在 port.send 成功后发生）
 * - A6: plugin-service 两路径仍走 dispatcher 不变（D7 声明的防误改锁）
 *
 * 内核用真实 @zhushanwen/session-delivery（A1/A5 依赖 busy 排队与 settled 边沿的真实
 * 语义）；SessionService / pi client / workspace 为 mock。内核 timer 依赖 vitest fake timers。
 *
 * 运行：cd packages/runtime && npx vitest run src/transport/session-manager-send-queue.test.ts
 */

import type { SyncOutboxStorage } from '../services/session/outbox-store.js'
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


import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SessionManagerHandler } from './session-manager-handler.js'
import { createSessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import { createClaimLedger } from '../services/session/notify-claims.js'
import type { ClaimLedger } from '../services/session/notify-claims.js'
import { applySessionOccupancyTransition } from '../services/session/event-interpreter.js'
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import type { ISessionService } from '../interfaces.js'
import type { IManagedSessionView } from '../services/session/types.js'
import type { SessionSummary } from '@taiji/shared'

// ─── harness：真 registry + 真 handler，材料层全 mock ─────────────────────

interface HarnessView {
  id: string
  cwd: string
  lastActiveAt: number
  occupancy: NonNullable<IManagedSessionView['occupancy']>
}

/** occupancy 字面量助手（U1 派生三布尔退役后，占用态以四维状态字表达） */
function occ(
  turn: 'idle' | 'generating',
  extra?: Partial<{ compacting: boolean; bash: boolean; handingOff: boolean }>,
): NonNullable<IManagedSessionView['occupancy']> {
  return { turn, compacting: false, bash: false, handingOff: false, ...extra }
}

/** 调用顺序记录（A5 断言 D7 副作用发生顺序的权威） */
type CallLog = string[]

function makeHarness(overrides: {
  view?: Partial<HarnessView>
  createResult?: Partial<SessionSummary>
  ensureActiveError?: Error
  recordWorkspaceError?: Error
  /** false = 不接受理回执（P9 否定用例：armed 悬挂滞留至 clearSession）；缺省 true（组合根同款接线） */
  wireReceipt?: boolean
} = {}) {
  const calls: CallLog = []
  const customCalls: Array<{ content: string; details: unknown; deliverAs?: string }> = []
  const client = {
    prompt: vi.fn(async (..._args: unknown[]) => {
      calls.push('prompt')
      return {}
    }),
    // card-09-2：handler.send 走 custom 分流，旧 pi client 无桥即 fail-closed——测试
    // 替身须声明桥已注册并捕获 custom 帧，text 路径（GUI/create）仍用上方 prompt。
    getCommands: vi.fn(async () => [{ name: '__taiji_cross_session_send__', source: 'extension' }]),
    sendCustomMessage: vi.fn(async (payload: { content: string; details: unknown; deliverAs?: string }) => {
      calls.push('prompt')
      customCalls.push(payload)
      return {}
    }),
  }
  const view: HarnessView = {
    id: 's1',
    cwd: '/test/workspace',
    lastActiveAt: 1_000,
    occupancy: occ('idle'),
    ...overrides.view,
  }
  const settledCbs: Array<(sid: string) => void> = []
  const claims: ClaimLedger = createClaimLedger()
  spawnedLedgers.push(claims)
  const registry = createSessionDeliveryRegistry({
    getSession: (sid) => (sid === view.id ? (view as unknown as IManagedSessionView) : undefined),
    ensureActive: async (sid: string) => {
      calls.push(`ensureActive:${sid}`)
      if (overrides.ensureActiveError) throw overrides.ensureActiveError
      return client as unknown as never
    },
    subscribeAgentSettled: (cb) => {
      settledCbs.push(cb)
      return () => {}
    },
    recordWorkspace: (cwd: string) => {
      calls.push(`record:${cwd}`)
      if (overrides.recordWorkspaceError) throw overrides.recordWorkspaceError
    },
    getMessageBus: () => null,
    outboxStore: memOutboxStore(),
    // notify-once D2 受理回执（组合根 index.ts 同款接线形态——P9 事件序的集成层）：
    // delivered → markInjected（injected 锚先于其后的 settled 帧）/ rejected → disarm。
    ...(overrides.wireReceipt === false
      ? {}
      : {
          onSettledMessage: (_sid: string, msg: { meta?: { notifyId?: unknown; parentSid?: unknown } }, outcome: 'delivered' | 'rejected') => {


            const notifyId = typeof msg.meta?.notifyId === 'string' ? msg.meta.notifyId : undefined
            const parentSid = typeof msg.meta?.parentSid === 'string' ? msg.meta.parentSid : undefined
            if (notifyId === undefined || parentSid === undefined) return
            if (outcome === 'delivered') claims.markInjected(parentSid, notifyId)
            else claims.disarmDeliveryFailed(parentSid, notifyId)
          },
        }),
  })
  const sendExtensionUiResponse = vi.fn()
  const sessionService = {
    create: vi.fn().mockResolvedValue({
      id: 'child-1',
      label: 'child',
      cwd: '/test/workspace',
      status: 'active',
      lastActiveAt: Date.now(),
      ...overrides.createResult,
    }),
    // W3：respond 的 modelId 读点从 create 返回值改到注册表记录（双写缓存）。
    getSession: vi.fn().mockReturnValue({ id: 'child-1', modelId: 'm/x' }),
    sendMessage: vi.fn(),
    getHistory: vi.fn(),
    // 存在性门材料：s1 在内存 Map 在册即放行（session-free-interconnect：send 按「内存在册 ‖
    // 磁盘扫描在册」判存在，不再校验 spawnSource/parentAgentSessionId；getSummary 返回的
    // spawnSource/parentAgentSessionId 仅作数据保真，不参与门判定）
    getSummary: vi.fn().mockImplementation((sid: string) =>
      sid === 's1'
        ? { id: 's1', status: 'active', spawnSource: 'agent', parentAgentSessionId: 'parent-1' }
        : undefined,
    ),
    listPersistedSessions: vi.fn().mockReturnValue([]),
    abort: vi.fn(),
    // 受理成功后清旧终态 sidecar（session-manager-send-sidecar-stale）；A2 失败路径不触
    clearSessionOutcome: vi.fn(),
  } as unknown as ISessionService
  const handler = new SessionManagerHandler({
    sessionService,
    delivery: registry,
    sendExtensionUiResponse,
    notifySessionChanged: vi.fn(),
    claims,
  })
  /** 触发 agent_settled 边沿（模拟组合根多播分发到本 session） */
  const emitSettled = (sid = view.id): void => {
    for (const cb of settledCbs) cb(sid)
  }
  return { handler, registry, client, view, sendExtensionUiResponse, sessionService, calls, customCalls, emitSettled, claims }
}

/** 解析 handler 回写 pi 的 respond JSON（唯一一条） */
function readRespond(h: ReturnType<typeof makeHarness>): Record<string, unknown> {
  expect(h.sendExtensionUiResponse).toHaveBeenCalledTimes(1)
  return JSON.parse(h.sendExtensionUiResponse.mock.calls[0][2] as string) as Record<string, unknown>
}

/** flush microtask 链（deliverText: await ensureActive → await prompt → 置位） */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** 切换 view busy/idle（经转移原语派生，isIdle 读同源标志；u3c 单写原语收尾——fixture 直写禁令对测试同样生效） */
function setBusy(h: ReturnType<typeof makeHarness>, busy: boolean): void {
  applySessionOccupancyTransition(h.view, null, busy ? 'generating' : 'idle')
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  // ClaimLedger 统一收尾（每 harness 一个实例，登记制 dispose——ledger 无内部定时器，调用保持接口契约）
  while (spawnedLedgers.length > 0) spawnedLedgers.pop()!.dispose()
  vi.useRealTimers()
})

/** harness 声明前登记点（makeHarness 内部 push） */
const spawnedLedgers: ClaimLedger[] = []

// ─── A1: busy 排队路径 ────────────────────────────────────────────────────

describe('A1-busy-queue-vitest: handleSend busy 时入队而非拒绝', () => {
  it('目标 busy → respond {queued: true} 且立即经 steer 受理入 pi 队列（受理即可达确认）', async () => {
    const h = makeHarness({ view: { occupancy: occ('generating') } })

    await h.handler.handle('req-1', 'parent-1', 'send', { sessionId: 's1', prompt: 'hello' })

    const respond = readRespond(h)
    expect(respond).toEqual({ queued: true, willNotify: false }) // notify-once：未带 notifyId 不 arm
    // 不再出现旧拒绝形状
    expect(respond.blocked).toBeUndefined()
    expect(respond.rejected).toBeUndefined()
    // busy 分支也触达 port.send（内核 #8：受理即可达性确认）：agent 通路走 custom 桥，
    // intent 默认 interrupt-at-turn-boundary → deliverAs='steer'（不传 streamingBehavior）。
    expect(h.customCalls).toHaveLength(1)
    expect(h.customCalls[0]!.content).toBe('hello')
    expect(h.customCalls[0]!.deliverAs).toBe('steer')
    expect(h.client.prompt).not.toHaveBeenCalled()
    expect(h.registry.getOrCreateDelivery('s1').depth()).toBe(0)
    // 不再走 dispatcher 的 busy 预检拒绝路径
    expect(h.sessionService.sendMessage).not.toHaveBeenCalled()
  })

  it('普通 send 出站在 port promise settle 前留守内核 → settled 边沿后出站以 steer 注入', async () => {
    const h = makeHarness({ view: { occupancy: occ('generating') } })
    // 普通 send()（非 sendChecked）：同步链在 port.send 的 promise settle 前返回——条目
    // 仍 queued（出站交接在 deliverOne 的 async 链上推进，generating 非 hold 维度，
    // v2/v3 同）；断言锚 = settle 前不出站、链完成后已出站
    const handle = h.registry.getOrCreateDelivery('s1')
    handle.send({ payload: { kind: 'text', content: 'steered' } })
    expect(h.client.prompt).not.toHaveBeenCalled()
    expect(handle.depth()).toBe(1)

    // run 结束：settled 事件到达（对账触发点 + 等待者多源唤醒）
    setBusy(h, false)
    h.emitSettled()
    await flushMicrotasks()

    // intent 默认 interrupt-at-turn-boundary → pi streamingBehavior='steer'
    expect(h.client.prompt).toHaveBeenCalledWith('steered', undefined, 'steer')
    expect(h.registry.getOrCreateDelivery('s1').depth()).toBe(0)
  })

  it('isCompacting：pi 压缩拒绝 → deferred 留守（attempted=false）；isBashRunning 受理即出站（v3 bash 持有退役）', async () => {
    // compacting：压缩持有由 pi 侧拒绝驱动（TOCTOU）——mock prompt 抛压缩拒绝 → deferred
    // 留守（条目 pending 未交通道，重投等 compaction_end 边沿）
    const hC = makeHarness({ view: { occupancy: occ('idle', { compacting: true }) } })
    hC.client.prompt.mockRejectedValueOnce(
      new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.'),
    )
    const handleC = hC.registry.getOrCreateDelivery('s1')
    handleC.send({ payload: { kind: 'text', content: 'm' } })
    await flushMicrotasks()
    expect(handleC.depth(), '压缩拒绝条目应留守内核（deferred 未交通道）').toBe(1)
    expect(hC.client.prompt, '出站尝试已发生（受理即出站；拒绝由 pi 侧返回）').toHaveBeenCalledTimes(1)

    // isBashRunning：v3 受理即出站——bash 运行中提交不再排队（bash 持有随本地队列退役），
    // 经 prompt(steer) 直接入 pi 队列（pi 忙时入队不拒）
    const hB = makeHarness({ view: { occupancy: occ('idle', { bash: true }) } })
    const handleB = hB.registry.getOrCreateDelivery('s1')
    handleB.send({ payload: { kind: 'text', content: 'm' } })
    await flushMicrotasks()
    expect(hB.client.prompt, 'bash 运行中提交应受理即出站（prompt steer 入 pi 队列）').toHaveBeenCalledWith('m', undefined, 'steer')
    expect(hB.registry.getOrCreateDelivery('s1').depth(), '出站受理后不留内核队列').toBe(0)
  })
})

// ─── A2: 错误路径 hint ────────────────────────────────────────────────────

describe('A2-error-hint-vitest: sendChecked 失败同步返回 error + hint', () => {
  it('ensureActive 抛错（pi 进程不可达）→ respond 含 error 与固定 hint', async () => {
    const h = makeHarness({ ensureActiveError: new Error('pi process died') })

    await h.handler.handle('req-1', 'parent-1', 'send', { sessionId: 's1', prompt: 'hello' })

    const respond = readRespond(h)
    // v13.1 D9：出站首败 = 承诺已 persist；[C02-3/C04-6] 回执事实驱动——已受理留队（[E2]
    // 英文回执 accepted and queued）+ 补投归重放对账接管，禁「将自动补投」（空闲目标不成立）
    // 与 retry 话术（同正文重发 = 双投）
    expect(respond.error).toContain('pi process died')
    expect(respond.error).toContain('accepted and queued')
    expect(respond.error).toContain('startup verification')
    expect(respond.error).not.toContain('将自动补投')
    expect(respond.hint).toBe(
      'delivery promise kept in outbox; redelivery is owned by outbox startup verification (same-id resend) — do not resend the same content, it would be created as a new message',
    )
    expect(respond.hint).not.toContain('retry')
  })

  it('失败消息留队（v13.1 D9：首败承诺留队 + 显式上报，重放接管；不再 reject 即出队）', async () => {
    const h = makeHarness({ ensureActiveError: new Error('boom') })
    await h.handler.handle('req-1', 'parent-1', 'send', { sessionId: 's1', prompt: 'hello' })
    // custom 缺省 retain：首败转回 queued 留守（depth 计 queued），等下一 settled 边沿 /
    // 重放对账接管——承诺不再无痕消失
    expect(h.registry.getOrCreateDelivery('s1').depth()).toBe(1)
    expect(h.registry.entries('s1')?.active[0]?.state).toBe('pending')
  })
})

// ─── A3: sessionId 单例注册表 ─────────────────────────────────────────────

describe('A3-singleton-registry-vitest: 同 sessionId 复用同一 delivery handle', () => {
  it('同 sessionId 两次 getOrCreateDelivery 返回同一引用', () => {
    const h = makeHarness()
    const a = h.registry.getOrCreateDelivery('s1')
    const b = h.registry.getOrCreateDelivery('s1')
    expect(b).toBe(a)
  })

  it('不同 sessionId 各自独立 handle', () => {
    const h = makeHarness()
    const a = h.registry.getOrCreateDelivery('sid-a')
    const b = h.registry.getOrCreateDelivery('sid-b')
    expect(b).not.toBe(a)
  })

  it('dispose(sessionId) 后再取是新 handle（旧队列随 dispose 丢弃）', () => {
    // 前提构造：send() 的同步链内（port promise settle 前）条目仍 queued——depth=1 可
    // 观察（generating 非 hold 维度，出站交接在 async 链推进）
    const h = makeHarness({ view: { occupancy: occ('generating') } })
    const a = h.registry.getOrCreateDelivery('s1')
    a.send({ payload: { kind: 'text', content: 'queued' } })
    expect(a.depth()).toBe(1)

    h.registry.dispose('s1')
    expect(a.depth()).toBe(0)

    const b = h.registry.getOrCreateDelivery('s1')
    expect(b).not.toBe(a)
  })
})

// ─── A4: handleCreate 初始 prompt 直投 ────────────────────────────────────

describe('A4-create-prompt-vitest: handleCreate 初始 prompt 直投不走内核队列', () => {
  it('create 带 prompt → port 同款 ensureActive+prompt 直发（无 streamingBehavior）', async () => {
    const h = makeHarness()

    await h.handler.handle('req-1', 'parent-1', 'create', { cwd: '/test', label: 'c', prompt: 'init prompt' })

    expect(h.sessionService.create).toHaveBeenCalled()
    // 直投：ensureActive + prompt（第三参 undefined——新 session 必 idle，无竞态不需要 steer 兜底）
    expect(h.client.prompt).toHaveBeenCalledWith('init prompt', undefined, undefined)
    // 不走 dispatcher 链路
    expect(h.sessionService.sendMessage).not.toHaveBeenCalled()
    const respond = readRespond(h)
    expect(respond).toEqual(expect.objectContaining({ sessionId: 'child-1', status: 'created' }))
  })

  it('create 不带 prompt → 不触发任何投递', async () => {
    const h = makeHarness()
    await h.handler.handle('req-1', 'parent-1', 'create', { cwd: '/test', label: 'c' })
    expect(h.client.prompt).not.toHaveBeenCalled()
    expect(readRespond(h)).toEqual(expect.objectContaining({ sessionId: 'child-1' }))
  })

  it('直投失败 → 照旧 throw 走外层 catch：respond 附 sessionId + use send_to_session hint', async () => {
    const h = makeHarness({ ensureActiveError: new Error('restore failed') })

    await h.handler.handle('req-1', 'parent-1', 'create', { cwd: '/test', prompt: 'init' })

    // create+send 原子性契约：错误对象携带 sessionId（外层 catch 组装恢复路径）
    const respond = readRespond(h)
    expect(respond.error).toBe('restore failed')
    expect(respond.sessionId).toBe('child-1')
    expect(respond.hint).toBe('use send_to_session to retry')
  })
})

// ─── A5: D7 置位副作用 ────────────────────────────────────────────────────

describe('A5-d7-sideeffects-vitest: D7 保留的置位副作用在 port.send 成功后发生', () => {
  it('投递前不置位；prompt 受理成功后 occupancy dispatching/lastActiveAt/子代理一并发生', async () => {
    const h = makeHarness()
    const before = h.view.lastActiveAt
    const handle = h.registry.getOrCreateDelivery('s1')

    await handle.sendChecked({ payload: { kind: 'text', content: 'x' } })

    // sendChecked await 返回 = port.send 链完成 → 三项副作用已发生（置位 = 空闲→dispatching）
    expect(h.view.occupancy.turn).toBe('dispatching')
    expect(h.view.lastActiveAt).toBeGreaterThanOrEqual(before)
    expect(h.calls).toEqual(expect.arrayContaining(['record:/test/workspace']))
    // 顺序：ensureActive → prompt → 子代理（副作用后于 prompt 受理）
    expect(h.calls.indexOf('prompt')).toBeLessThan(h.calls.indexOf('record:/test/workspace'))
  })

  it('busy 投递（受理即出站路径）成功后记录照常、occupancy 不被覆盖', async () => {
    const h = makeHarness({ view: { occupancy: occ('generating') } })
    // v3 受理即出站：send() 直投（generating 非 hold 维度）——出站链完成时记录置位
    const handle = h.registry.getOrCreateDelivery('s1')
    handle.send({ payload: { kind: 'text', content: 'q' } })
    expect(h.view.occupancy.turn).toBe('generating') // busy 本态

    // settled 边沿（多源唤醒路径）+ microtask 链完成 → 出站链置位（本用例的置位微任务在
    // setBusy(idle) 后才 flush，markSessionActive 看到空闲 → dispatching；生成中不覆盖
    // dispatching 的 ★3 契约由「受理即出站」的同步段时序另行保证）
    setBusy(h, false)
    h.emitSettled()
    await flushMicrotasks()
    expect(h.view.occupancy.turn).toBe('dispatching')
    expect(h.view.lastActiveAt).toBeGreaterThan(1_000)
  })

  it('workspaceService.record 抛错为 best-effort：置位不回退、投递不算失败', async () => {
    const h = makeHarness({ recordWorkspaceError: new Error('record boom') })
    const handle = h.registry.getOrCreateDelivery('s1')

    await expect(handle.sendChecked({ payload: { kind: 'text', content: 'x' } })).resolves.toBeUndefined()
    expect(h.view.occupancy.turn).toBe('dispatching')
  })

  it('prompt 失败不置位（成功后置位语义的否定用例）', async () => {
    const h = makeHarness()
    h.client.prompt.mockRejectedValue(new Error('pi reject'))
    const handle = h.registry.getOrCreateDelivery('s1')

    await expect(handle.sendChecked({ payload: { kind: 'text', content: 'x' } })).rejects.toThrow('pi reject')
    expect(h.view.occupancy.turn).toBe('idle')
    expect(h.calls).not.toContain('record:/test/workspace')
  })
})

// ─── A6: plugin-service 两路径保持 dispatcher 现状 ─────────────────────────

describe('A6-plugin-paths-vitest: plugin-service 两路径仍走 dispatcher 不变', () => {
  // process.cwd() 定位（runtime 源码树禁 ESM 定位原语——CJS bundle 约束，pre-commit 强制；
  // vitest 从 packages/runtime 运行，与 session-manager-handler.test.ts 的先例一致）
  const sessionApiPath = resolve(process.cwd(), 'src/services/plugin-service/api/session-api.ts')
  const pluginRpcSetupPath = resolve(process.cwd(), 'src/services/plugin-service/plugin-rpc-setup.ts')

  it('session-api.ts 的 plugin.sessions.sendMessage 仍经 deps.sendMessage（dispatcher 路径）', () => {
    const src = readFileSync(sessionApiPath, 'utf-8')
    expect(src).toContain("registerMethod('plugin.sessions.sendMessage'")
    // [u5b] requireCommand 透传（D6 写路径前置校验），回执映射 {blocked} → {accepted:false}
    expect(src).toContain('await deps.sendMessage(sessionId, role, content, requireCommand)')
    // 未切 delivery（D7 声明：plugin 路径保持现状，含 busy 拒绝语义）
    expect(src).not.toContain('getOrCreateDelivery')
    expect(src).not.toContain('sendChecked')
  })

  it('plugin-rpc-setup.ts 的 sendMessage 实现仍经 sessionService.sendMessage（dispatcher）', () => {
    const src = readFileSync(pluginRpcSetupPath, 'utf-8')
    // [u5b] requireCommand 透传到 dispatcher 第 5 参（restore 后、busy 预检前的原子校验）
    expect(src).toContain('deps.sessionService.sendMessage(sessionId, content, undefined, undefined, requireCommand)')
    expect(src).not.toContain('getOrCreateDelivery')
    expect(src).not.toContain('sendChecked')
  })
})

// ─── P9 事件序（设计前提 P9，handler 集成层钉住）────────────────────────────
// P9 = pi stdout 单流 FIFO：prompt 受理回执帧先写于其后 agent_settled 帧——injected 锚
//（onSettled delivered → markInjected）先于兑现判定的安全性就在这里钉住。
describe('P9-accept-receipt-vitest: 受理回执（onSettled delivered → markInjected）先于 settled 帧', () => {
  const NID = 'sm-12345678-1234-4234-8234-123456789012'
  const NID2 = 'sm-12345678-1234-4234-8234-123456789013'

  it('send 受理即回执：sendChecked resolve 时 claim 已 injected → 其后首个 settle 即兑现', async () => {
    const h = makeHarness()
    await h.handler.handle('req-1', 'parent-1', 'send', {
      sessionId: 's1',
      prompt: 'run tests',
      notifyId: NID,
    })
    // 内核 onSendOk 同栈顺序（settleChecked → onSettled delivered → markInjected）：
    // await 返回时回执已落——比 pi stdout 上任何后续 settled 帧的处理更早（FIFO 帧序）
    expect(h.claims.getClaim('parent-1', NID)?.state).toBe('injected')

    // 模拟组合根 settle 兑现路径（首个 settled 帧到达）→ 即刻兑现，无 armed 悬挂缺口
    const batch = h.claims.settle('s1', 'done')
    expect(batch.settleSeq).toBe(1)
    expect(batch.fulfilled).toHaveLength(1)
    expect(batch.fulfilled[0].notifyId).toBe(NID)
  })

  it('否定用例：回执缺位（registry 未接 onSettledMessage）→ settle 不兑现（armed 悬挂滞留至 clearSession）', async () => {
    const h = makeHarness({ wireReceipt: false })
    await h.handler.handle('req-1', 'parent-1', 'send', {
      sessionId: 's1',
      prompt: 'run tests',
      notifyId: NID,
    })
    expect(h.claims.getClaim('parent-1', NID)?.state).toBe('armed')
    const batch = h.claims.settle('s1', 'done')
    expect(batch.fulfilled).toHaveLength(0)
    expect(batch.settleSeq).toBe(0) // 空批不占号
    expect(h.claims.getClaim('parent-1', NID)?.state).toBe('armed')
  })

  it('回执 per-message 不串键：单例 handle 上两条带各自 notifyId 的投递各自锚定', async () => {
    const h = makeHarness()
    h.claims.arm({ parentSid: 'parent-1', notifyId: NID, kind: 'claim', sessionId: 's1' })
    h.claims.arm({ parentSid: 'parent-1', notifyId: NID2, kind: 'claim', sessionId: 's1' })
    const handle = h.registry.getOrCreateDelivery('s1')
    expect(handle).toBe(h.registry.getOrCreateDelivery('s1')) // 单例约束（原 U6_SINGLETON 语义）
    // receiptAnchor:'acceptance' 申报与 handler send 生产路径同形（agent 通路无回执锚点，
    // 受理即 delivered——缺省 'marker' 会留守 in-flight，回执不触发）
    await handle.sendChecked(
      { payload: { kind: 'text', content: 'a' }, meta: { notifyId: NID, parentSid: 'parent-1' } },
      { receiptAnchor: 'acceptance' },
    )
    await handle.sendChecked(
      { payload: { kind: 'text', content: 'b' }, meta: { notifyId: NID2, parentSid: 'parent-1' } },
      { receiptAnchor: 'acceptance' },
    )
    expect(h.claims.getClaim('parent-1', NID)?.state).toBe('injected')
    expect(h.claims.getClaim('parent-1', NID2)?.state).toBe('injected')
    expect(h.client.prompt).toHaveBeenCalledTimes(2)
  })
})
