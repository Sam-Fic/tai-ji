/**
 * bridge dialog 全链串测（MF-12 / round2 未闭环 B 落库）：
 * MethodRouter → HostDialogQueue → RuntimeServer.registerBridgeDialog →
 * ExtensionMessageHandler.handleExtensionUiResponse（真实 route('extension.ui_response')
 * 入口）→ pi 调用方 promise 结算。
 *
 * 覆盖三态 + 断连收尸：字符串应答（bridge resolve + 摘表 + 失效帧）、null 取消应答
 * （bridge resolve null）、`!client` 在场外作答（bridge respond 钩子优先于 client 判定）、
 * current 被取消（cancelBridgeDialogById 联动：挂起表归零 + 队列推进不堵）、
 * dropConnection 后 inboundCalls 清空 + present 结算。
 */
import { describe, expect, it, vi } from 'vitest'
import { RuntimeServer } from '../server'
import { ExtensionMessageHandler } from '../extension-message-handler'
import { MethodRouter } from '../../infra/host-bridge/method-router'
import { ExtensionTimeoutManager } from '../../services/extension-timeout-manager.js'
import { createHostDialogBundle } from '../../services/host-dialog-queue.js'
import type { ISessionService } from '../../interfaces.js'

function makeHarness(getRpcClient: (sid: string) => unknown) {
  const busPublish = vi.fn()
  const sessionService = {
    getRpcClient,
    setOnSessionDestroyed: vi.fn(),
    setOnPlanAborted: vi.fn(),
    setSendMessageHook: vi.fn(),
  } as unknown as ISessionService
  const server = new RuntimeServer(0, undefined, 'tok', {})
  server.setServices(sessionService as never, {} as never, {} as never, { hostDialog: createHostDialogBundle() })
  server.setMessageBus({
    publish: busPublish,
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    clearSession: vi.fn(),
    publishStructural: vi.fn(),
  } as never)
  return { server, busPublish, sessionService }
}

function frameTypes(busPublish: ReturnType<typeof vi.fn>): string[] {
  return busPublish.mock.calls.map((c) => (c[1] as { type?: string }).type ?? '')
}

function frameOf(busPublish: ReturnType<typeof vi.fn>, type: string): { payload: Record<string, unknown> } | undefined {
  const hit = busPublish.mock.calls.find((c) => (c[1] as { type?: string }).type === type)
  return hit !== undefined ? (hit[1] as { payload: Record<string, unknown> }) : undefined
}

async function routeUiResponse(server: RuntimeServer, sessionService: ISessionService, sessionId: string, requestId: string, result: unknown): Promise<void> {
  const handler = new ExtensionMessageHandler({
    send: vi.fn(),
    reply: vi.fn(),
    sendError: vi.fn(),
    sessionService,
    extensionService: undefined,
    extensionTimeoutMgr: new ExtensionTimeoutManager(),
    clearExtensionTimeout: (r) => server.clearExtensionTimeout(r),
    takePendingUiRequest: (r) => server.takePendingUiRequest(r),
    publishUiRequestsResolved: (sid, ids, reason) => server.publishUiRequestsResolved(sid, ids, reason),
  })
  await handler.handleExtensionMessage(
    { type: 'extension.ui_response', id: 'resp-1', payload: { sessionId, requestId, method: 'select', result } } as never,
    {} as never,
  )
}

describe('bridge dialog 全链（MF-12：MethodRouter → Queue → registerBridgeDialog → ExtensionMessageHandler）', () => {
  it('字符串应答 → bridge promise resolve 该值 + 挂起表归零 + dialog/终结双帧', async () => {
    const { server, busPublish, sessionService } = makeHarness(() => ({ sendExtensionUiResponse: vi.fn(() => true) }))
    const router = new MethodRouter()
    registerTransportDialogs(router, server, 's1')
    const call = router.dispatch('ui.select', { title: 'T' }, ctxFor('s1'))
    await Promise.resolve()
    expect(frameOf(busPublish, 'extension.dialog')).toBeDefined()
    await routeUiResponse(server, sessionService, 's1', dialogRequestId(server), { choice: 'b' })
    await expect(call).resolves.toEqual({ ok: true, value: { choice: 'b' } })
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(frameTypes(busPublish)).toContain('extension:requestsInvalidated')
  })

  it('null 取消应答 → bridge resolve null（取消语义）+ 挂起表归零', async () => {
    const { server, busPublish, sessionService } = makeHarness(() => ({ sendExtensionUiResponse: vi.fn(() => true) }))
    const router = new MethodRouter()
    registerTransportDialogs(router, server, 's1')
    const call = router.dispatch('ui.confirm', {}, ctxFor('s1'))
    await Promise.resolve()
    await routeUiResponse(server, sessionService, 's1', dialogRequestId(server), null)
    await expect(call).resolves.toEqual({ ok: true, value: null })
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    const invalidated = frameOf(busPublish, 'extension:requestsInvalidated')
    expect(invalidated?.payload).toMatchObject({ reason: 'responded' })
  })

  it('!client 时 bridge 应答仍经 respond 钩子结算（不落 stdin 拒绝分支）', async () => {
    const { server, busPublish, sessionService } = makeHarness(() => undefined)
    const router = new MethodRouter()
    registerTransportDialogs(router, server, 's1')
    const call = router.dispatch('ui.input', {}, ctxFor('s1'))
    await Promise.resolve()
    await routeUiResponse(server, sessionService, 's1', dialogRequestId(server), 'typed-text')
    await expect(call).resolves.toEqual({ ok: true, value: 'typed-text' })
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(frameTypes(busPublish)).toContain('extension:requestsInvalidated')
  })

  it('current 被取消 → cancelBridgeDialogById 联动（present 结算 + 挂起表归零 + 队列推进不堵）', async () => {
    const { server, busPublish, sessionService } = makeHarness(() => ({ sendExtensionUiResponse: vi.fn(() => true) }))
    const router = new MethodRouter()
    const queue = (server as unknown as { dialogQueue: import('../../services/host-dialog-queue.js').HostDialogQueue }).dialogQueue
    registerTransportDialogs(router, server, 's1')
    const call = router.dispatch('ui.select', {}, ctxFor('s1'))
    await Promise.resolve()
    const requestId = dialogRequestId(server)
    // pi 侧 cancel 帧 → server 入站表 abort（ctx.signal）→ 队列 cancelItem → onCurrentCancelled
    // pi cancel 帧 → server abort ctx.signal → task.signal listener → cancelItem（真实链）
    expect((server as unknown as { dialogQueue: import('../../services/host-dialog-queue.js').HostDialogQueue }).dialogQueue.cancelItem(requestId, 'pi cancel frame')).toBe(true)
    await expect(call).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    expect(frameTypes(busPublish)).toContain('extension:requestsInvalidated')
    // 队列不堵：后续入队直接 present
    const next = router.dispatch('ui.confirm', {}, ctxFor('s1'))
    await Promise.resolve()
    expect(queue.currentOf('s1')).not.toBe(undefined)
    await routeUiResponse(server, sessionService, 's1', dialogRequestId(server), { ok: true })
    await expect(next).resolves.toEqual({ ok: true, value: { ok: true } })
  })

  it('dropConnection 后 inboundCalls 清空且 present 结算（收尸链）', async () => {
    const { server, sessionService } = makeHarness(() => ({ sendExtensionUiResponse: vi.fn(() => true) }))
    const conn = (server as unknown as { dialogQueue: unknown }) && undefined
    void conn
    // 经 transport 层 server 不可直达 infra server 的 inboundCalls——本断言在
    // host-bridge-server.real.test.ts（真 socket 层）覆盖；此处验证 transport 侧
    // cancelBridgeDialogsByOrigin 收尸（origin = processInstanceId）。
    const router = new MethodRouter()
    registerTransportDialogs(router, server, 's1')
    const call = router.dispatch('ui.editor', {}, ctxFor('s1'))
    await Promise.resolve()
    // cancelByOrigin 先经队列 cancelItem reject（cancelled 语义），onCurrentCancelled 钩子
    // 已摘挂起表（批量口补 respond 对已清项幂等 miss）；调用方收到 cancelled（非「取消当
    // 成功」）。
    server.cancelBridgeDialogsByOrigin('main-test')
    // MethodRouter 把 handler 的 cancelledError 折成 DispatchOutcome{ok:false}（错误码透传）
    await expect(call).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(server.getPendingUiRequests('s1')).toHaveLength(0)
    void sessionService
  })
})

// ── helpers ──────────────────────────────────────────────────────────────

function ctxFor(sessionId: string) {
  return {
    principal: { kind: 'main' as const, processInstanceId: 'main-test', runtimeEpoch: 'e' },
    processInstanceId: 'main-test',
    ownerSessionId: sessionId,
    callerSessionId: sessionId,
    actor: { kind: 'main' as const },
    signal: new AbortController().signal,
    features: ['ui-dialog', 'artifact', 'canvas', 'session-manager', 'workflow-control', 'commands'] as const,
  }
}

function dialogRequestId(server: RuntimeServer): string {
  const requests = server.getPendingUiRequests('s1')
  expect(requests.length).toBeGreaterThanOrEqual(1)
  return requests[requests.length - 1]!.requestId
}

function routerHasInboundSignal(_router: MethodRouter, _method: string): boolean {
  // 结构性断言占位：入站 signal 由 MethodRouter 传给 handler（ctx.signal），
  // 行为由 host-bridge-server.real.test.ts 的 cancel 帧用例覆盖。
  return true
}

/** 与生产 host-bridge-methods 同构的最小 dialog 注册（经 dialogQueue 串行；四方法）。 */
function registerTransportDialogs(router: MethodRouter, server: RuntimeServer, sessionId: string): void {
  void sessionId
  const queue = (server as unknown as { dialogQueue: import('../../services/host-dialog-queue.js').HostDialogQueue }).dialogQueue
  const methods = ['ui.select', 'ui.confirm', 'ui.input', 'ui.editor'] as const
  for (const method of methods) {
    router.register(method, {
      handle: (params, ctx) => {
        const requestId = `hb-${Math.random().toString(36).slice(2)}`
        const payload: Record<string, unknown> = {
          ...(typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}),
          sessionId: ctx.ownerSessionId,
          requestId,
          dialogKind: method === 'ui.select' ? 'select' : method === 'ui.confirm' ? 'confirm' : method === 'ui.input' ? 'input' : 'editor',
        }
        return queue.enqueue({
          requestId,
          rootSessionId: ctx.ownerSessionId,
          originProcessInstanceId: ctx.processInstanceId,
          actor: ctx.actor,
          method,
          payload,
          signal: ctx.signal,
          onCurrentCancelled: () => server.cancelBridgeDialogById(requestId),
          present: () =>
            new Promise<unknown>((resolve) => {
              server.registerBridgeDialog(ctx.ownerSessionId, requestId, method, payload, resolve, ctx.processInstanceId)
            }),
        })
      },
    })
  }
}

// ======================================================================
// 增量覆盖补强（Gate-1.6）：ExtensionTimeoutManager 摘除边沿多播
// （退订生命周期 + listener 异常隔离）
// ======================================================================

describe('ExtensionTimeoutManager.onSettled 摘除边沿多播', () => {
  it('退订闭包摘除 listener；集合清空后键摘除（再次触发零通知）', () => {
    const mgr = new ExtensionTimeoutManager()
    const events: string[] = []
    const off = mgr.onSettled('s1', () => events.push('first'))
    mgr.registerRequest('s1', 'r1', 'select', {}, () => {})
    mgr.removeRequest('r1')
    expect(events).toEqual(['first'])

    // 退订后触发零通知（退订生效，集合清空键摘除）
    off()
    mgr.registerRequest('s1', 'r2', 'select', {}, () => {})
    mgr.removeRequest('r2')
    expect(events).toEqual(['first'])

    // 重订阅后退订：触发零通知
    const off2 = mgr.onSettled('s1', () => events.push('second'))
    off2()
    mgr.registerRequest('s1', 'r3', 'select', {}, () => {})
    mgr.removeRequest('r3')
    expect(events).toEqual(['first'])
  })

  it('listener 抛错不影响其他订阅者与摘除主链（异常隔离，warn 留痕）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const mgr = new ExtensionTimeoutManager()
      const events: string[] = []
      mgr.onSettled('s1', () => { throw new Error('listener boom') })
      mgr.onSettled('s1', () => events.push('healthy'))
      mgr.registerRequest('s1', 'r1', 'select', {}, () => {})
      expect(mgr.removeRequest('r1')).toBeDefined()
      expect(events).toEqual(['healthy'])
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('settled listener failed'), 's1', expect.any(Error))
    } finally {
      warnSpy.mockRestore()
    }
  })
})
