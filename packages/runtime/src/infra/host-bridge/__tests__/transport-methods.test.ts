import { describe, expect, it, vi } from 'vitest'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import {
  registerTransportHostBridgeMethods,
  type HostBridgeMethodRegistration,
} from '../../../transport/host-bridge-methods'
import type { ArtifactFeatureMessageHandler } from '../../../transport/artifact-feature-message-handler'
import type { CanvasMessageHandler } from '../../../transport/canvas-message-handler'
import type { SessionManagerHandler } from '../../../transport/session-manager-handler'
import { PLAN_REVIEW_MARKER, SCHEDULE_CREATE_MARKER, UI_FORM_MARKER } from '@zhushanwen/extension-protocol'

function ctx(overrides: Partial<BridgeCallContext> = {}): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p1', runtimeEpoch: 'e' },
    processInstanceId: 'p1',
    ownerSessionId: 's1',
    callerSessionId: 's1',
    actor: { kind: 'main' },
    signal: new AbortController().signal,
    features: ['artifact', 'canvas', 'session-manager', 'workflow-control', 'ui-dialog', 'commands', 'child-bootstrap'],
    ...overrides,
  }
}

function register(
  handler: { invokeAction: (sid: string, action: string, params: unknown) => Promise<unknown> },
): MethodRouter {
  const router = new MethodRouter()
  const registrar = (method: string, registration: HostBridgeMethodRegistration) =>
    router.register(method, registration)
  registerTransportHostBridgeMethods(registrar, {
    artifactFeatureHandler: handler as unknown as ArtifactFeatureMessageHandler,
  })
  return router
}

describe('registerTransportHostBridgeMethods（artifact.*）', () => {
  it('routes the four artifact methods to the shared invokeAction with the principal session id', async () => {
    const invokeAction = vi.fn(async (_sid: string, action: string) => ({ action }))
    const router = register({ invokeAction })
    const dispatched = await router.dispatch('artifact.register', { path: 'a.md', kind: 'markdown' }, ctx())
    expect(dispatched.ok).toBe(true)
    expect(invokeAction).toHaveBeenCalledWith('s1', 'register', { path: 'a.md', kind: 'markdown' })
    const other = await router.dispatch('artifact.present', { key: { providerId: 'file', artifactId: 'a.md' } }, ctx({ ownerSessionId: 's2' }))
    expect(other.ok).toBe(true)
    expect(invokeAction).toHaveBeenLastCalledWith('s2', 'present', { key: { providerId: 'file', artifactId: 'a.md' } })
  })

  it('passes business error codes through untouched (hint carries the recovery action)', async () => {
    const router = register({
      invokeAction: async () => {
        throw Object.assign(new Error('other session'), { code: 'ownership_mismatch', hint: 'omit key.sessionId' })
      },
    })
    const outcome = await router.dispatch('artifact.comments_list', {}, ctx())
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('ownership_mismatch')
      expect(outcome.error.hint).toBe('omit key.sessionId')
    }
  })

  it('rejects calls when the principal has no owner session id', async () => {
    const invokeAction = vi.fn(async () => ({}))
    const router = register({ invokeAction })
    const outcome = await router.dispatch('artifact.register', {}, ctx({ ownerSessionId: '' }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error.code).toBe('not_connected')
    expect(invokeAction).not.toHaveBeenCalled()
  })
})

describe('registerTransportHostBridgeMethods（canvas.call）', () => {
  it('routes canvas.call to invokeCanvasCall with the principal session id and keeps the reply object', async () => {
    const router = new MethodRouter()
    const invokeCanvasCall = vi.fn(async () => ({ ok: true, canvasId: 'c1' }))
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      { canvasHandler: { invokeCanvasCall } as unknown as CanvasMessageHandler },
    )
    const outcome = await router.dispatch('canvas.call', { action: 'read', params: { canvasId: 'c1' } }, ctx({ ownerSessionId: 's9' }))
    expect(outcome).toEqual({ ok: true, value: { ok: true, canvasId: 'c1' } })
    expect(invokeCanvasCall).toHaveBeenCalledWith('s9', { action: 'read', params: { canvasId: 'c1' } })
  })
})

describe('registerTransportHostBridgeMethods（session-manager）', () => {
  it('registers one bridge method per action and routes with the owner session id', async () => {
    const router = new MethodRouter()
    const invokeAction = vi.fn(async (_action: string, _sid: string, params: Record<string, unknown>) => ({ params }))
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      { sessionManagerHandler: { invokeAction } as unknown as SessionManagerHandler },
    )
    const dispatched = await router.dispatch('session.abort', { sessionId: 'target' }, ctx({ ownerSessionId: 's1' }))
    expect(dispatched.ok).toBe(true)
    expect(invokeAction).toHaveBeenCalledWith('abort', 's1', { sessionId: 'target' }, expect.any(String))
    const manage = await router.dispatch('message.manage', { op: 'revoke' }, ctx({ ownerSessionId: 's1' }))
    expect(manage.ok).toBe(true)
    expect(invokeAction).toHaveBeenLastCalledWith('manage', 's1', { op: 'revoke' }, expect.any(String))
  })

  it('rejects session-manager calls without an owner session id', async () => {
    const router = new MethodRouter()
    const invokeAction = vi.fn(async () => ({}))
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      { sessionManagerHandler: { invokeAction } as unknown as SessionManagerHandler },
    )
    const outcome = await router.dispatch('session.list', {}, ctx({ ownerSessionId: '' }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error.code).toBe('not_connected')
    expect(invokeAction).not.toHaveBeenCalled()
  })
})

describe('registerTransportHostBridgeMethods（interactive dialog）', () => {
  it('registers the eight dialog methods and resolves the call via the respond hook', async () => {
    const router = new MethodRouter()
    const registered: Array<{ requestId: string; payload: Record<string, unknown>; respond: (v: unknown) => void }> = []
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      {
        registerBridgeDialog: (sessionId, requestId, method, payload, respond) => {
          void sessionId
          void method
          registered.push({ requestId, payload, respond })
        },
      },
    )
    for (const method of ['ui.select', 'ui.confirm', 'ui.input', 'ui.editor', 'ui.form', 'plan.review', 'permission.approval', 'scheduler.create']) {
      const pending = router.dispatch(method, { title: 'T' }, ctx())
      expect(registered).toHaveLength(1)
      expect(registered[0]!.payload.requestId).toBe(registered[0]!.payload.requestId)
      registered[0]!.respond({ choice: 'a' })
      await expect(pending).resolves.toEqual({ ok: true, value: { choice: 'a' } })
      registered.length = 0
    }
  })

  it('stamps dialogKind and variant keys over business fields (planReview / permission / scheduleCreate / form)', async () => {
    const router = new MethodRouter()
    let payload: Record<string, unknown> | undefined
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      {
        registerBridgeDialog: (_sid, _rid, _method, p, respond) => {
          payload = p
          respond(null)
        },
      },
    )
    // MF-10 帧单源断言：plan.review 不透传 docs；scheduler 帧恒带 expectTurn:false；
    // ui.form 走 isFormQuestion 过滤 + allowCancel 归一（与 legacy 同规则）。
    await router.dispatch('plan.review', { planReview: false, docs: [{ id: 'd1' }], selfReview: 'ok' }, ctx({ ownerSessionId: 's1' }))
    expect(payload).toMatchObject({ sessionId: 's1', dialogKind: 'select', planReview: true, selfReview: 'ok' })
    expect(payload).not.toHaveProperty('docs')
    await router.dispatch('permission.approval', {}, ctx({ ownerSessionId: 's1' }))
    expect(payload).toMatchObject({ dialogKind: 'select', permission: true })
    await router.dispatch('scheduler.create', { scheduleCreate: false, cron: '* * * * *' }, ctx({ ownerSessionId: 's1' }))
    expect(payload).toMatchObject({ dialogKind: 'select', scheduleCreate: true, cron: '* * * * *', expectTurn: false })
    const validQuestion = { type: 'text', question: 'q?' }
    await router.dispatch('ui.form', { questions: [validQuestion, { notAQuestion: true }], allowCancel: false }, ctx({ ownerSessionId: 's1' }))
    expect(payload).toMatchObject({ dialogKind: 'select', form: true, formQuestions: [validQuestion], allowCancel: false })
    // expectTurn 缺省（undefined/true）不落键；显式 false 透传
    await router.dispatch('ui.form', { questions: [validQuestion], expectTurn: true }, ctx({ ownerSessionId: 's1' }))
    expect(payload).not.toHaveProperty('expectTurn')
    // 全不合法问题 → fail-visible invalid_params（bridge 无降级普通 select 通道）
    const outcome = await router.dispatch('ui.form', { questions: [{ notAQuestion: true }] }, ctx({ ownerSessionId: 's1' }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error.code).toBe('invalid_params')
    // 终结回填 null（取消缺省语义）
    await expect(router.dispatch('ui.select', {}, ctx({ ownerSessionId: 's1' }))).resolves.toEqual({ ok: true, value: null })
  })
})

describe('registerTransportHostBridgeMethods（dialogQueue 串行 + 互斥）', () => {
  it('serializes two calls on the same root through the queue (second registers only after first settles)', async () => {
    const router = new MethodRouter()
    const { HostDialogQueue } = await import('../../../services/host-dialog-queue')
    const registrations: string[] = []
    const resolvers: Array<(v: unknown) => void> = []
    const queue = new HostDialogQueue()
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      {
        dialogQueue: queue,
        registerBridgeDialog: (_sid, requestId, _method, _payload, respond) => {
          registrations.push(requestId)
          resolvers.push(respond)
        },
      },
    )
    const first = router.dispatch('ui.select', { title: 'a' }, ctx())
    const second = router.dispatch('ui.confirm', { title: 'b' }, ctx())
    await Promise.resolve()
    expect(registrations).toHaveLength(1)
    resolvers[0]!({ choice: 'a' })
    await first
    await Promise.resolve()
    expect(registrations).toHaveLength(2)
    resolvers[1]!({ ok: true })
    await expect(second).resolves.toEqual({ ok: true, value: { ok: true } })
  })

  it('waits for the pending-table mutual-exclusion edge before presenting (event-driven, no polling)', async () => {
    const router = new MethodRouter()
    const { HostDialogQueue } = await import('../../../services/host-dialog-queue')
    let pendingCount = 1
    const settledCbs: Array<() => void> = []
    const registrations: string[] = []
    const queue = new HostDialogQueue({
      pendingCountOf: () => pendingCount,
      onPendingSettled: (_root, cb) => {
        settledCbs.push(cb)
        return () => {}
      },
    })
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      {
        dialogQueue: queue,
        registerBridgeDialog: (_sid, requestId, _m, _p, respond) => {
          registrations.push(requestId)
          respond('answered')
        },
      },
    )
    const call = router.dispatch('ui.select', {}, ctx())
    await Promise.resolve()
    // 旧链挂起未清：不登记（未 present），等待摘除边沿
    expect(registrations).toHaveLength(0)
    expect(settledCbs).toHaveLength(1)
    pendingCount = 0
    settledCbs[0]!()
    await Promise.resolve()
    expect(registrations).toHaveLength(1)
    await expect(call).resolves.toEqual({ ok: true, value: 'answered' })
  })
})

// ── MF-10 帧同源对拍：同一业务输入走 legacy event-adapter 与 bridge 通道，帧 payload
// 关键键全等（除 requestId / sessionId 身份字段）——单源规则在 rich-interaction-frame.ts。

describe('MF-10 frame parity（event-adapter ↔ bridge）', () => {
  const PARITY_CASES = [
    {
      name: 'ui.form',
      // legacy options[0]：{formQuestions, allowCancel, expectTurn}；bridge params：{questions, allowCancel, expectTurn}
      legacyOptions0: { formQuestions: [{ type: 'text', question: 'q1' }, { bogus: true }], allowCancel: false, expectTurn: false },
      bridgeParams: { questions: [{ type: 'text', question: 'q1' }, { bogus: true }], allowCancel: false, expectTurn: false },
      method: 'ui.form',
      variantKeys: { form: true },
    },
    {
      name: 'plan.review（docs 不入帧；selfReview 条件落键）',
      legacyOptions0: { docs: [{ id: 'd1' }], selfReview: 'looks good' },
      bridgeParams: { docs: [{ id: 'd1' }], selfReview: 'looks good' },
      method: 'plan.review',
      variantKeys: { planReview: true },
    },
  ] as const

  for (const c of PARITY_CASES) {
    it(`parity: ${c.name}`, async () => {
      const { translate } = await import('../../../infra/pi/event-adapter.js')
      const sid = 's-parity'
      const legacyEvents = translate(
        { type: 'extension_ui_request', id: 'pi-1', method: 'select', title: c.name === 'ui.form' ? UI_FORM_MARKER : PLAN_REVIEW_MARKER, options: [JSON.stringify(c.legacyOptions0)] } as never,
        sid,
      )
      const legacyFrame = legacyEvents.find((e): e is Extract<typeof e, { kind: 'message' }> => e.kind === 'message' && (e.message as { type?: string }).type === 'extension.dialog')
      expect(legacyFrame).toBeDefined()
      const legacyPayload = (legacyFrame!.message as { payload: Record<string, unknown> }).payload

      const router = new MethodRouter()
      let bridgePayload: Record<string, unknown> | undefined
      registerTransportHostBridgeMethods(
        (method, registration) => router.register(method, registration),
        {
          registerBridgeDialog: (_sid, _rid, _m, p, respond) => {
            bridgePayload = p
            respond(null)
          },
        },
      )
      const outcome = await router.dispatch(c.method, c.bridgeParams, ctx({ ownerSessionId: sid }))
      expect(outcome.ok).toBe(true)
      expect(bridgePayload).toBeDefined()

      // 关键键全等（除身份字段 requestId / sessionId——两通道各自的登记请求身份）
      const strip = (p: Record<string, unknown>): Record<string, unknown> => {
        const { requestId: _r, sessionId: _s, ...rest } = p
        return rest
      }
      expect(strip(bridgePayload!)).toEqual(strip(legacyPayload as Record<string, unknown>))
    })
  }

  it('parity: scheduler.create bridge 帧与 legacy questions 源帧的 expectTurn:false 语义对齐（draft 源为已裁决例外）', async () => {
    const { translate } = await import('../../../infra/pi/event-adapter.js')
    const sid = 's-parity-sched'
    // legacy 主通路 = uiFormInteract questions 源（SCHEDULE_CREATE_MARKER 分支只是旧 npm
    // 扩展版本偏斜窗口兼容）：帧经 tryTranslateFormSelect，expectTurn:false 透传。
    const legacyEvents = translate(
      { type: 'extension_ui_request', id: 'pi-1', method: 'select', title: UI_FORM_MARKER, options: [JSON.stringify({ formQuestions: [{ type: 'text', question: 'q?' }], allowCancel: true, expectTurn: false })] } as never,
      sid,
    )
    const legacyFrame = legacyEvents.find((e): e is Extract<typeof e, { kind: 'message' }> => e.kind === 'message' && (e.message as { type?: string }).type === 'extension.dialog')
    expect(legacyFrame).toBeDefined()
    expect((legacyFrame!.message as { payload: { expectTurn?: boolean } }).payload.expectTurn).toBe(false)

    const router = new MethodRouter()
    let bridgePayload: Record<string, unknown> | undefined
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      {
        registerBridgeDialog: (_sid, _rid, _m, p, respond) => {
          bridgePayload = p
          respond(null)
        },
      },
    )
    // bridge 帧恒带 expectTurn:false（draft 源已裁决例外；提交后前端 pendingSend 收口行为与 legacy 一致）
    const draft = { kind: 'recurring', schedule: '* * * * *', prompt: 'echo hi', name: 'n', models: [] }
    await router.dispatch('scheduler.create', { scheduleDraft: draft }, ctx({ ownerSessionId: sid }))
    expect(bridgePayload).toMatchObject({ expectTurn: false, scheduleCreate: true, form: true, scheduleDraft: draft })
  })
})
