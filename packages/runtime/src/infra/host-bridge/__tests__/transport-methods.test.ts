import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../method-router'
import { createHostBridgeRuntime, registerSubagentRawStdoutBridgeMethod } from '../wiring'
import { SubagentStreamHub } from '../../pi/subagent-tee.js'
import {
  registerTransportHostBridgeMethods,
  type HostBridgeMethodRegistration,
} from '../../../transport/host-bridge-methods'
import type { ArtifactFeatureMessageHandler } from '../../../transport/artifact-feature-message-handler'
import type { CanvasMessageHandler } from '../../../transport/canvas-message-handler'
import type { SessionManagerHandler } from '../../../transport/session-manager-handler'
import { HOST_BRIDGE_METHOD_POLICIES } from '@zhushanwen/extension-protocol/host-bridge'
import type { ServerMessage } from '@taiji/shared'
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
  it('dialogQueue 路径的任务携带 onCurrentCancelled 钩子；触发时委托 deps.cancelBridgeDialog(requestId)', async () => {
    const router = new MethodRouter()
    const { HostDialogQueue } = await import('../../../services/host-dialog-queue')
    const cancelBridgeDialog = vi.fn()
    let capturedTask: { onCurrentCancelled?: () => void; requestId: string } | undefined
    const queue = new HostDialogQueue()
    const origEnqueue = queue.enqueue.bind(queue)
    queue.enqueue = (task) => {
      capturedTask = task
      return origEnqueue({ ...task, present: () => new Promise(() => {}) })
    }
    registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      {
        dialogQueue: queue,
        registerBridgeDialog: () => {},
        cancelBridgeDialog,
      },
    )
    const dispatchPromise = router.dispatch('ui.select', { title: 'a' }, ctx())
    await Promise.resolve()
    // 任务入队且携带取消联动钩子（current 被取消时由队列回调）
    expect(capturedTask).toBeDefined()
    expect(typeof capturedTask?.onCurrentCancelled).toBe('function')
    capturedTask?.onCurrentCancelled?.()
    expect(cancelBridgeDialog).toHaveBeenCalledTimes(1)
    expect(cancelBridgeDialog).toHaveBeenCalledWith(capturedTask?.requestId)
    // 收尾：走挂起单表登记的 respond 通道结算（入队替换了 present，直接终结队列项）
    queue.cancelItem(capturedTask?.requestId ?? '', 'cleanup')
    await expect(dispatchPromise).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } })
  })

  it('整批反登记闭包逐方法注销（offs 逐一执行）', async () => {
    const router = new MethodRouter()
    const disposer = registerTransportHostBridgeMethods(
      (method, registration) => router.register(method, registration),
      {
        artifactFeatureHandler: { invokeAction: async () => ({}) } as unknown as ArtifactFeatureMessageHandler,
        canvasHandler: { invokeCanvasCall: async () => ({}) } as unknown as CanvasMessageHandler,
        sessionManagerHandler: { invokeAction: async () => ({}) } as unknown as SessionManagerHandler,
        registerBridgeDialog: () => {},
        dialogQueue: undefined,
        cancelBridgeDialog: () => {},
      },
    )
    const registered = router.registeredMethods()
    expect(registered.length).toBeGreaterThan(0)
    disposer()
    for (const method of registered) {
      expect(router.has(method)).toBe(false)
    }
    expect(router.registeredMethods()).toEqual([])
  })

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



const FEATURES = ['commands'] as const

function rawStdoutCtx(overrides: Partial<BridgeCallContext> = {}): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p1', runtimeEpoch: 'e' },
    processInstanceId: 'p1',
    ownerSessionId: 'main-A',
    callerSessionId: 'main-A',
    actor: { kind: 'main' },
    signal: new AbortController().signal,
    features: [...FEATURES],
    ...overrides,
  }
}

function childCtx(rootSessionId: string): BridgeCallContext {
  return {
    principal: {
      kind: 'subagent',
      processInstanceId: 'c1',
      runtimeEpoch: 'e',
      rootProcessInstanceId: 'p1',
      parentProcessInstanceId: 'p1',
      rootSessionId,
      subagentId: 'child-caller',
      runId: 'run-1',
      depth: 1,
    },
    processInstanceId: 'c1',
    ownerSessionId: rootSessionId,
    callerSessionId: 'child-caller',
    actor: { kind: 'subagent', subagentId: 'child-caller', runId: 'run-1' },
    signal: new AbortController().signal,
    features: [...FEATURES],
  }
}

const deltaLine = (delta: string): string => JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
const startLine = JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } })

describe('host-bridge subagent.raw_stdout wiring', () => {
  const hubs: SubagentStreamHub[] = []

  afterEach(() => {
    for (const hub of hubs.splice(0)) hub.disposeAll()
  })

  function makeHub(published: Array<{ sid: string; msg: ServerMessage }> = []): SubagentStreamHub {
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      createLog: () => ({ write: () => {}, end: () => {} }),
      warn: () => {},
    })
    hubs.push(hub)
    return hub
  }

  it('createHostBridgeRuntime 的 router 自带 subagent.raw_stdout 且策略与闭集声明一致', () => {
    const bridge = createHostBridgeRuntime({
      dataDir: '/tmp/unused-host-bridge-raw-stdout',
      resolveSessionIdOf: () => 'main-A',
      onSubagentRawStdout: () => {},
    })
    expect(bridge.router.has('subagent.raw_stdout')).toBe(true)
    expect(bridge.router.policyOf('subagent.raw_stdout')).toMatchObject(HOST_BRIDGE_METHOD_POLICIES['subagent.raw_stdout'])
  })

  it('mainSessionId 路由：与 principal 根会话核对一致后按 payload.mainSessionId 分区；缺 mainSessionId 或跨会话不一致一律拒绝', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = makeHub(published)
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))
    const subagentId = 'rec-shared'

    await router.dispatch('subagent.raw_stdout', { subagentId, mainSessionId: 'main-A', lines: [startLine, deltaLine('A')] }, rawStdoutCtx({ ownerSessionId: 'main-A' }))
    await router.dispatch('subagent.raw_stdout', { subagentId, mainSessionId: 'main-B', lines: [startLine, deltaLine('B')] }, rawStdoutCtx({ ownerSessionId: 'main-B' }))

    expect(hub.getStreamStateByRecord('main-A', subagentId)).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['A'] })
    expect(hub.getStreamStateByRecord('main-B', subagentId)).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['B'] })

    // 子代理 principal：mainSessionId 与 principal.rootSessionId 一致才受理；ctx.ownerSessionId 被伪造也不影响
    const child = childCtx('root-main-R')
    const forged = { ...child, ownerSessionId: 'forged-other-session' }
    const res = await router.dispatch('subagent.raw_stdout', { subagentId, mainSessionId: 'root-main-R', lines: [startLine, deltaLine('R')] }, forged)
    expect(res.ok).toBe(true)
    expect(hub.getStreamStateByRecord('root-main-R', subagentId)).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['R'] })
    expect(hub.getStreamStateByRecord('forged-other-session', subagentId)).toBeUndefined()

    // 跨会话迟到帧 / 缺失 mainSessionId：一律拒绝，不串流到其它会话
    const crossSession = await router.dispatch('subagent.raw_stdout', { subagentId, mainSessionId: 'main-A', lines: [deltaLine('late')] }, childCtx('root-main-R'))
    expect(crossSession.ok).toBe(false)
    if (!crossSession.ok) expect(crossSession.error.code).toBe('not_authorized')
    const missingMain = await router.dispatch('subagent.raw_stdout', { subagentId, lines: [deltaLine('no-main')] }, childCtx('root-main-R'))
    expect(missingMain.ok).toBe(false)
    if (!missingMain.ok) expect(missingMain.error.code).toBe('not_authorized')

    // 主桥 ctx.ownerSessionId 动态切走（rekey/switch_session）后，旧 mainSessionId 迟到帧拒绝路由到新会话
    const mainLate = await router.dispatch('subagent.raw_stdout', { subagentId, mainSessionId: 'main-A', lines: [deltaLine('late-main')] }, rawStdoutCtx({ ownerSessionId: 'main-B' }))
    expect(mainLate.ok).toBe(false)
    expect(hub.getStreamStateByRecord('main-B', subagentId)).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['B'] })

    const appendedSids = published.filter((p) => p.msg.type === 'subagent.stream_chunk').map((p) => p.sid)
    expect(appendedSids).toEqual(['main-A', 'main-B', 'root-main-R'])
  })

  it('子桥授权子树校验：伪造在册兄弟 subagentId 拒绝；自身 / 后代子树 / 未连桥新子代理放行；非法字符集拒绝', async () => {
    const feed = vi.fn()
    const bridge = createHostBridgeRuntime({
      dataDir: '/tmp/unused-host-bridge-subtree',
      resolveSessionIdOf: () => 'root-main-1',
      onSubagentRawStdout: feed,
    })
    const registry = bridge.server.registry
    registry.registerMain('main-root-pid', () => 'root-main-1')
    const grantA = registry.issueChild({ parentProcessInstanceId: 'main-root-pid', subagentId: 'sa-a', runId: 'sa-a' })
    registry.issueChild({ parentProcessInstanceId: 'main-root-pid', subagentId: 'sa-sibling', runId: 'sa-sibling' })
    registry.issueChild({ parentProcessInstanceId: grantA.processInstanceId, subagentId: 'sa-grandchild', runId: 'sa-grandchild' })

    const subCtx = childCtx('root-main-1')
    subCtx.processInstanceId = grantA.processInstanceId
    subCtx.principal = { ...subCtx.principal, kind: 'subagent', processInstanceId: grantA.processInstanceId, subagentId: 'sa-a' } as typeof subCtx.principal

    // 伪造在册兄弟 sa-sibling → not_authorized
    const forgedSibling = await bridge.router.dispatch('subagent.raw_stdout', { subagentId: 'sa-sibling', mainSessionId: 'root-main-1', lines: ['l'] }, subCtx)
    expect(forgedSibling.ok).toBe(false)
    if (!forgedSibling.ok) expect(forgedSibling.error.code).toBe('not_authorized')
    expect(feed).not.toHaveBeenCalled()

    // 自身 / 桥后代孙代理 / 未连桥的新子代理 → 放行
    for (const target of ['sa-a', 'sa-grandchild', 'sa-new-unconnected']) {
      const r = await bridge.router.dispatch('subagent.raw_stdout', { subagentId: target, mainSessionId: 'root-main-1', lines: ['l'] }, subCtx)
      expect(r.ok).toBe(true)
    }
    expect(feed).toHaveBeenCalledTimes(3)

    // 非法 record id 字符集（路径分隔/清洗碰撞）→ invalid_params
    const badId = await bridge.router.dispatch('subagent.raw_stdout', { subagentId: '../sa-sibling', mainSessionId: 'root-main-1', lines: ['l'] }, subCtx)
    expect(badId.ok).toBe(false)
    if (!badId.ok) expect(badId.error.code).toBe('invalid_params')
  })

  it('sessionId 未绑定（空串）→ not_authorized，不落 tee', async () => {
    const hub = makeHub()
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))
    const mainUnbound = await router.dispatch('subagent.raw_stdout', { subagentId: 'r', mainSessionId: 'main-A', lines: ['x'] }, rawStdoutCtx({ ownerSessionId: '' }))
    const childUnbound = await router.dispatch('subagent.raw_stdout', { subagentId: 'r', mainSessionId: 'root-main-R', lines: ['x'] }, childCtx(''))
    expect(mainUnbound.ok).toBe(false)
    if (!mainUnbound.ok) expect(mainUnbound.error.code).toBe('not_authorized')
    expect(childUnbound.ok).toBe(false)
    if (!childUnbound.ok) expect(childUnbound.error.code).toBe('not_authorized')
    expect(hub.recordCount).toBe(0)
  })

  it('未协商 commands feature → method_unavailable，handler 不执行', async () => {
    const feed = vi.fn()
    const hub = makeHub()
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, feed)
    const outcome = await router.dispatch('subagent.raw_stdout', { subagentId: 'r', mainSessionId: 'main-A', lines: ['x'] }, rawStdoutCtx({ features: [] }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error.code).toBe('method_unavailable')
    expect(feed).not.toHaveBeenCalled()
    expect(hub.recordCount).toBe(0)
  })

  it('onSubagentRawStdout 注入回调接收按序批次并携带 producerProcessInstanceId；多批按调用顺序连续喂入同一 tee', async () => {
    const feed = vi.fn()
    const bridge = createHostBridgeRuntime({
      dataDir: '/tmp/unused-host-bridge-raw-stdout',
      resolveSessionIdOf: () => 'main-A',
      onSubagentRawStdout: feed,
    })
    const r1 = await bridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-cb', mainSessionId: 'main-cb', lines: ['l1'] }, rawStdoutCtx({ ownerSessionId: 'main-cb' }))
    const r2 = await bridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-cb', mainSessionId: 'main-cb', lines: ['l2', 'l3'] }, rawStdoutCtx({ ownerSessionId: 'main-cb' }))
    expect(r1.ok && r2.ok).toBe(true)
    expect(feed.mock.calls).toEqual([
      ['main-cb', { subagentId: 'rec-cb', mainSessionId: 'main-cb', lines: ['l1'] }, 'p1'],
      ['main-cb', { subagentId: 'rec-cb', mainSessionId: 'main-cb', lines: ['l2', 'l3'] }, 'p1'],
    ])

    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = makeHub(published)
    const defaultBridge = createHostBridgeRuntime({
      dataDir: '/tmp/unused-host-bridge-raw-stdout-default',
      resolveSessionIdOf: () => 'main-seq',
      onSubagentRawStdout: (sid, payload) => hub.feed(sid, payload),
    })
    await defaultBridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-seq', mainSessionId: 'main-seq', lines: [startLine, deltaLine('你')] }, rawStdoutCtx({ ownerSessionId: 'main-seq' }))
    await defaultBridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-seq', mainSessionId: 'main-seq', lines: [deltaLine('好')] }, rawStdoutCtx({ ownerSessionId: 'main-seq' }))
    expect(hub.getStreamStateByRecord('main-seq', 'rec-seq')).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 1, lines: ['你好'] })

    await defaultBridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-seq', mainSessionId: 'main-seq', lines: [deltaLine('！')] }, rawStdoutCtx({ ownerSessionId: 'main-seq' }))
    expect(hub.getStreamStateByRecord('main-seq', 'rec-seq')).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 2, lines: ['你好！'] })
    const deltas = published.filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => (p.msg.payload as { deltaSeq: number; delta: string }))
    expect(deltas.map((d) => [d.deltaSeq, d.delta])).toEqual([[0, '你'], [1, '好'], [2, '！']])
  })

  it('降级标记帧与 end 结束帧穿透零行守卫投递 hub', async () => {
    const feed = vi.fn()
    const bridge = createHostBridgeRuntime({
      dataDir: '/tmp/unused-host-bridge-raw-stdout-marker',
      resolveSessionIdOf: () => 'main-mk',
      onSubagentRawStdout: feed,
    })
    await bridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-mk', mainSessionId: 'main-mk', lines: [], degraded: true }, rawStdoutCtx({ ownerSessionId: 'main-mk' }))
    expect(feed).toHaveBeenCalledWith('main-mk', { subagentId: 'rec-mk', mainSessionId: 'main-mk', lines: [], degraded: true }, 'p1')

    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = makeHub(published)
    const fullBridge = createHostBridgeRuntime({
      dataDir: '/tmp/unused-host-bridge-raw-stdout-marker-hub',
      resolveSessionIdOf: () => 'main-mk2',
      onSubagentRawStdout: (sid, payload, pid) => hub.feed(sid, payload, pid),
    })
    await fullBridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-mk2', mainSessionId: 'main-mk2', lines: [], degraded: true }, rawStdoutCtx({ ownerSessionId: 'main-mk2' }))
    // 端口契约（services/ports/subagent-stream.ts）：丢批标记帧走 resync 收敛，getStreamState
    // 不产生 degraded 标注（degraded 仅 tee 放弃态出现）。
    expect(hub.getStreamStateByRecord('main-mk2', 'rec-mk2')).toEqual({
      found: false,
      msgSeq: 0,
      lastDeltaSeq: 0,
      lines: [],
    })
    expect(hub.getStreamStateByRecord('main-mk2', 'rec-mk2')?.degraded).toBeUndefined()
    await fullBridge.router.dispatch('subagent.raw_stdout', { subagentId: 'rec-mk2', mainSessionId: 'main-mk2', lines: [], end: true }, rawStdoutCtx({ ownerSessionId: 'main-mk2' }))
    expect(hub.getStreamStateByRecord('main-mk2', 'rec-mk2')).toBeUndefined()
    expect(hub.recordCount).toBe(0)
  })
})
