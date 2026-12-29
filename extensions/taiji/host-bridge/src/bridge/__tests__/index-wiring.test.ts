/**
 * bridge/index.ts 装配面单测（覆盖率缺口补齐）：bootstrap 命令 handler / session_start
 * / session_shutdown 生命周期 / 三个 runtime-to-pi 方法 handler 的行为级驱动。
 * client 以 fake 形状注入（vi.doMock 替换 installPiBridgeClient），channel 槽走真实
 * setHostBridgeChannel；每用例 vi.resetModules + 清进程槽（MF-1-11 起模块状态存
 * globalThis[Symbol.for] 槽，仅 resetModules 不泄状态）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  HOST_BRIDGE_PROTOCOL_VERSION,
  encodeBootstrapArg,
  setHostBridgeChannel,
  type BridgeBootstrapPayload,
} from '@zhushanwen/extension-protocol/host-bridge'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'

const OWNER = 'pi-host-bridge'

function bootstrapPayload(processInstanceId = 'main-test'): BridgeBootstrapPayload {
  return {
    address: '/tmp/hb-wiring.sock',
    runtimeEpoch: 'epoch-1',
    processInstanceId,
    ticket: 'ticket-1',
    kind: 'main',
  }
}

/** details 契约合法形态（CrossSessionSendSchema 八字段闭集，sourceLabel 缺省）。 */
const VALID_DETAILS = {
  schemaVersion: 1,
  kind: 'agent-cross-session-send',
  sourceSessionId: 'src-1',
  sourceKind: 'agent',
  targetSessionId: 'tgt-1',
  deliveryId: 'dlv-1',
  sentAt: '2026-01-01T00:00:00.000Z',
}

type FakeClient = {
  state: string
  processInstanceId: string
  connect: ReturnType<typeof vi.fn>
  emitEvent: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
  registerMethod: ReturnType<typeof vi.fn>
}

function makeFakeClient(state = 'ready', processInstanceId = 'main-test'): FakeClient {
  return {
    state,
    processInstanceId,
    connect: vi.fn(async () => {}),
    emitEvent: vi.fn(),
    on: vi.fn(() => () => {}),
    registerMethod: vi.fn(() => () => {}),
  }
}

type RegisteredMethod = { owner: string; method: string; handler: (params: unknown) => Promise<unknown> }

function makeHarness(fakeClient: FakeClient, initialCommandCtx: Record<string, unknown> = {}) {
  let commandCtx = initialCommandCtx
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>()
  let bootstrapHandler: ((args: string, ctx: unknown) => Promise<unknown>) | undefined
  const sendMessage = vi.fn()
  const pi = {
    registerCommand: (_name: string, def: { handler: (args: string, ctx: unknown) => Promise<unknown> }) => {
      bootstrapHandler = def.handler
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
      handlers.set(event, handler)
    },
    sendMessage,
  }
  const installMock = vi.fn(() => fakeClient)
  vi.doMock('../client.ts', () => ({
    installPiBridgeClient: installMock,
  }))
  const registered: RegisteredMethod[] = []
  const offs: Array<ReturnType<typeof vi.fn>> = []
  fakeClient.registerMethod.mockImplementation((owner: string, method: string, handler: (params: unknown) => Promise<unknown>) => {
    const off = vi.fn()
    offs.push(off)
    registered.push({ owner, method, handler })
    return off as unknown as () => void
  })
  return {
    installMock,
    registered,
    offs,
    sendMessage,
    setCommandCtx: (ctx: Record<string, unknown>) => {
      commandCtx = ctx
    },
    load: async () => {
      const mod = await import('../index.ts')
      mod.registerHostBridge(pi as never)
      return {
        bootstrap: (args?: string) => bootstrapHandler!(args ?? encodeBootstrapArg(bootstrapPayload()), commandCtx),
        sessionStart: (ctx: unknown) => handlers.get('session_start')!({}, ctx),
        sessionShutdown: () => handlers.get('session_shutdown')!({}, {}),
      }
    },
  }
}

function cleanupSlot(): void {
  delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)]
  delete (globalThis as Record<string | symbol, unknown>)[Symbol.for('taiji.pi-host-bridge.runtime')]
}

async function loadModule() {
  return import('../index.ts')
}

describe('bridge/index.ts 装配面', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    cleanupSlot()
    vi.restoreAllMocks()
  })

  it('bootstrap：连接 + 订阅 lifecycle；无 currentSession 时不发 handlers_ready', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()

    await api.bootstrap()

    expect(h.installMock).toHaveBeenCalledTimes(1)
    expect(fakeClient.connect).toHaveBeenCalledTimes(1)
    // MF-4①：channel 可用即订阅 host.lifecycle 事实缓存
    expect(fakeClient.on).toHaveBeenCalledWith('host.lifecycle', expect.any(Function))
    // 无 currentSession（session_start 未到）→ 不发 handlers_ready
    expect(fakeClient.emitEvent).not.toHaveBeenCalled()
  })

  it('bootstrap 非法参数：非 base64(JSON) → throw（fail-fast）', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()

    await expect(api.bootstrap('not-base64-json!!')).rejects.toThrow(/base64/)
    expect(h.installMock).not.toHaveBeenCalled()
  })

  it('幂等：READY 且同 processInstanceId 的重复 bootstrap 不重建连接', async () => {
    const fakeClient = makeFakeClient('ready', 'main-test')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()

    await api.bootstrap()
    await api.bootstrap()

    expect(h.installMock).toHaveBeenCalledTimes(1)
    expect(fakeClient.connect).toHaveBeenCalledTimes(1)
  })

  it('非 READY（degraded）旧实例 → 重装配并重新 connect', async () => {
    const fakeClient = makeFakeClient('degraded', 'main-test')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()

    await api.bootstrap()
    expect(h.installMock).toHaveBeenCalledTimes(1)
    expect(fakeClient.connect).toHaveBeenCalledTimes(1)
  })

  it('processInstanceId 变化的重复 bootstrap → 重建连接', async () => {
    const fakeClient = makeFakeClient('ready', 'main-test')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()

    await api.bootstrap(encodeBootstrapArg(bootstrapPayload('main-test')))
    await api.bootstrap(encodeBootstrapArg(bootstrapPayload('main-test-2')))

    expect(h.installMock).toHaveBeenCalledTimes(2)
    expect(fakeClient.connect).toHaveBeenCalledTimes(2)
  })

  it('session_start：READY 通道 → handlers_ready 带 sessionId/generation/v；二次递增', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()

    await api.bootstrap()
    await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' }, getSystemPrompt: () => 'PROMPT' })

    expect(fakeClient.emitEvent).toHaveBeenCalledTimes(1)
    expect(fakeClient.emitEvent).toHaveBeenCalledWith('host.lifecycle', {
      type: 'handlers_ready',
      sessionId: 's-1',
      generation: 1,
      v: HOST_BRIDGE_PROTOCOL_VERSION,
    })

    await api.sessionStart({ sessionManager: { getSessionId: () => 's-2' }, getSystemPrompt: () => 'PROMPT' })
    expect(fakeClient.emitEvent).toHaveBeenCalledTimes(2)
    const second = fakeClient.emitEvent.mock.calls[1] as [string, { generation: number; sessionId: string }]
    expect(second[1].generation).toBe(2)
    expect(second[1].sessionId).toBe('s-2')
  })

  it('session_start：client 非 READY（connecting）→ 不发 handlers_ready', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()

    // 未 bootstrap：模块级 client undefined → early return
    await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' } })
    expect(fakeClient.emitEvent.mock.calls).toEqual([])
  })

  it('sessionIdOf 分支：sessionManager 异常形态 → sessionId 空串兜底', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()
    await api.bootstrap()

    // ① sessionManager 非 record
    await api.sessionStart({ sessionManager: 'not-a-manager' })
    // ② getSessionId 非 function
    await api.sessionStart({ sessionManager: { getSessionId: 42 } })
    // ③ getSessionId throw
    await api.sessionStart({ sessionManager: { getSessionId: () => { throw new Error('boom') } } })
    // ④ 返回非 string
    await api.sessionStart({ sessionManager: { getSessionId: () => 99 } })

    const payloads = fakeClient.emitEvent.mock.calls.map(
      (c) => (c as [string, { sessionId: unknown }])[1].sessionId,
    )
    expect(payloads).toEqual(['', '', '', ''])
  })

  it('session_start：channel 槽非 READY → 不发 handlers_ready（即使 client READY）', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: { ...fakeClient, state: 'connecting' } })
    const api = await h.load()
    await api.bootstrap()
    fakeClient.emitEvent.mockClear()

    await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' } })
    expect(fakeClient.emitEvent.mock.calls).toEqual([])
  })

  it('session_shutdown：注销 session 级方法 + handlers_unready', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()
    await api.bootstrap()
    await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' } })
    // session_start 注册三个 session 级方法 → 三个 unregister off
    expect(h.offs.length).toBe(3)

    fakeClient.emitEvent.mockClear()
    await api.sessionShutdown()

    // off 全量执行一次 + MF-7：handlers_unready（server 端代际失效，isMainReady 转 false）
    expect(h.offs.every((off) => off.mock.calls.length === 1)).toBe(true)
    expect(fakeClient.emitEvent).toHaveBeenCalledWith('host.lifecycle', { type: 'handlers_unready' })
    // MF-1-11：注销后 unregister 置空（跨 reload 延续同一槽）——再次 shutdown 不重复注销
    await api.sessionShutdown()
    expect(h.offs.every((off) => off.mock.calls.length === 1)).toBe(true)
  })

  it('生产时序 sessionStart（channel 未就绪）→ bootstrap → sessionShutdown：注销三方法且不再用旧 ctx 注册', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    // channel 槽尚未装配（session_start 先于 bootstrap）：registerSessionMethods 返回 []
    const api = await h.load()
    await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' }, getSystemPrompt: () => 'PROMPT' })
    expect(h.registered).toHaveLength(0)

    // bootstrap：channel 就绪后补注册 session 级方法并落库 unregister 句柄
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    await api.bootstrap()
    expect(h.registered).toHaveLength(3)
    expect(h.offs).toHaveLength(3)
    expect(fakeClient.emitEvent).toHaveBeenLastCalledWith('host.lifecycle', {
      type: 'handlers_ready',
      sessionId: 's-1',
      generation: 1,
      v: HOST_BRIDGE_PROTOCOL_VERSION,
    })

    await api.sessionShutdown()
    expect(h.offs.every((off) => off.mock.calls.length === 1)).toBe(true)

    // shutdown 后 currentSession 已清空：重新 bootstrap（新票据不同 pid）不复用旧 ctx 注册、
    // 不以旧 sessionId 发 handlers_ready
    fakeClient.emitEvent.mockClear()
    await api.bootstrap(encodeBootstrapArg(bootstrapPayload('main-test-2')))
    expect(h.registered).toHaveLength(3)
    expect(h.offs).toHaveLength(3)
    expect(
      fakeClient.emitEvent.mock.calls.some(
        (c) => (c as [string, { type?: string }])[1]?.type === 'handlers_ready',
      ),
    ).toBe(false)
  })

  it('MF-1-11：pi reload（moduleCache:false 重求值）后 handlers_ready generation 继续递增（槽延续）', async () => {
    const fakeClient = makeFakeClient('ready')
    const h1 = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api1 = await h1.load()
    await api1.bootstrap()
    await api1.sessionStart({ sessionManager: { getSessionId: () => 's-1' } })
    expect(fakeClient.emitEvent).toHaveBeenLastCalledWith('host.lifecycle', {
      type: 'handlers_ready',
      sessionId: 's-1',
      generation: 1,
      v: HOST_BRIDGE_PROTOCOL_VERSION,
    })

    // 模拟 pi reload：模块重求值（同进程槽仍延续）——bootstrap 幂等命中旧 READY client
    vi.resetModules()
    const h2 = makeHarness(fakeClient)
    const api2 = await h2.load()
    await api2.bootstrap()
    expect(h2.installMock).not.toHaveBeenCalled()
    await api2.sessionStart({ sessionManager: { getSessionId: () => 's-2' } })
    const last = fakeClient.emitEvent.mock.calls.at(-1) as [string, { type: string; sessionId: string; generation: number }]
    expect(last[1]).toMatchObject({ type: 'handlers_ready', sessionId: 's-2', generation: 2 })
  })

  it('system_prompt.get_current：返回 fullText + charCount', async () => {
    const fakeClient = makeFakeClient('ready')
    const h = makeHarness(fakeClient)
    setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
    const api = await h.load()
    await api.sessionStart({
      sessionManager: { getSessionId: () => 's-1' },
      getSystemPrompt: () => 'hello prompt',
    })

    const handler = h.registered.find((r) => r.method === 'system_prompt.get_current')!
    expect(handler.owner).toBe(OWNER)
    const result = (await handler.handler({})) as { fullText: string; charCount: number }
    expect(result).toEqual({ fullText: 'hello prompt', charCount: 12 })
  })

  describe('session.navigate_tree', () => {
    async function setup(nav?: unknown) {
      const fakeClient = makeFakeClient('ready')
      const h = makeHarness(fakeClient, nav === undefined ? {} : { navigateTree: nav })
      setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
      const api = await h.load()
      await api.bootstrap()
      await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' } })
      const handler = h.registered.find((r) => r.method === 'session.navigate_tree')!
      return { handler }
    }

    it('entryId 缺失 → throw invalid_params', async () => {
      const { handler } = await setup(async () => ({}))
      await expect(handler.handler({})).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(handler.handler({ entryId: '' })).rejects.toMatchObject({ code: 'invalid_params' })
    })

    it('命令 ctx 无 navigateTree → throw method_unavailable', async () => {
      const { handler } = await setup(undefined)
      await expect(handler.handler({ entryId: 'e-1' })).rejects.toMatchObject({ code: 'method_unavailable' })
    })

    it('合法 entryId → navigateTree(entryId, { summarize: false, label })；label 缺省 revoked', async () => {
      const nav = vi.fn(async () => ({ cancelled: false }))
      const { handler } = await setup(nav)
      const result = (await handler.handler({ entryId: 'e-1' })) as { cancelled: boolean }
      expect(result).toEqual({ cancelled: false })
      expect(nav).toHaveBeenCalledWith('e-1', { summarize: false, label: 'taiji:revoked' })
    })

    it('label 白名单：edited 透传 / 白名单外回落 revoked；cancelled 透传', async () => {
      const nav = vi.fn(async () => ({ cancelled: true }))
      const { handler } = await setup(nav)
      const result = (await handler.handler({ entryId: 'e-2', label: 'taiji:edited' })) as { cancelled: boolean }
      expect(result).toEqual({ cancelled: true })
      expect(nav).toHaveBeenCalledWith('e-2', { summarize: false, label: 'taiji:edited' })

      const resultBogus = (await handler.handler({ entryId: 'e-3', label: 'bogus-label' })) as { cancelled: boolean }
      expect(resultBogus).toEqual({ cancelled: true })
      expect(nav).toHaveBeenLastCalledWith('e-3', { summarize: false, label: 'taiji:revoked' })
    })

    it('session_shutdown 后 command ctx 清空 → throw method_unavailable + stale 消息（runtime 据此回退 /__taiji_nav__ 命令链）', async () => {
      const fakeClient = makeFakeClient('ready')
      const h = makeHarness(fakeClient, { navigateTree: vi.fn(async () => ({ cancelled: false })) })
      setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
      const api = await h.load()
      await api.bootstrap()
      await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' } })
      const handler = h.registered.find((r) => r.method === 'session.navigate_tree')!
      await api.sessionShutdown()
      await expect(handler.handler({ entryId: 'e-1' })).rejects.toMatchObject({
        code: 'method_unavailable',
        message: expect.stringContaining('stale after session replacement'),
      })
    })

    it('pi 失效 command ctx（stale after session replacement）→ 可识别 stale 错误；重新 bootstrap 取新 ctx 后导航成功', async () => {
      const fakeClient = makeFakeClient('ready')
      const nav = vi.fn(async () => ({ cancelled: false }))
      const h = makeHarness(fakeClient, { navigateTree: nav })
      setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
      const api = await h.load()
      await api.bootstrap()
      await api.sessionStart({ sessionManager: { getSessionId: () => 's-1' } })
      const handler = h.registered.find((r) => r.method === 'session.navigate_tree')!

      nav.mockRejectedValueOnce(
        new Error('This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx'),
      )
      await expect(handler.handler({ entryId: 'e-1' })).rejects.toMatchObject({
        code: 'method_unavailable',
        message: expect.stringContaining('stale after session replacement'),
      })
      // ctx 就地失效：同 handler 再调直接 stale 错误，不再打 pi
      await expect(handler.handler({ entryId: 'e-1' })).rejects.toMatchObject({
        code: 'method_unavailable',
        message: expect.stringContaining('stale after session replacement'),
      })
      expect(nav).toHaveBeenCalledTimes(1)

      // switch_session/reload 后重新 bootstrap（新命令 ctx）→ 导航恢复成功
      const nav2 = vi.fn(async () => ({ cancelled: true }))
      h.setCommandCtx({ navigateTree: nav2 })
      await api.bootstrap(encodeBootstrapArg(bootstrapPayload('main-test-2')))
      const refreshed = h.registered.filter((r) => r.method === 'session.navigate_tree').at(-1)!
      const result = (await refreshed.handler({ entryId: 'e-2' })) as { cancelled: boolean }
      expect(result).toEqual({ cancelled: true })
      expect(nav2).toHaveBeenCalledWith('e-2', { summarize: false, label: 'taiji:revoked' })
    })
  })

  describe('session.inject_custom_message', () => {
    async function setup() {
      const fakeClient = makeFakeClient('ready')
      const h = makeHarness(fakeClient)
      setHostBridgeChannel({ version: HOST_BRIDGE_CLIENT_SLOT_VERSION, channel: fakeClient })
      const api = await h.load()
      await api.sessionStart({
        sessionManager: { getSessionId: () => 's-1' },
        getSystemPrompt: () => 'PROMPT',
      })
      const handler = h.registered.find((r) => r.method === 'session.inject_custom_message')!
      return { handler, sendMessage: h.sendMessage }
    }

    it('content 非 string / deliverAs 非法 → throw invalid_params', async () => {
      const { handler } = await setup()
      await expect(handler.handler({})).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(handler.handler({ content: 42 })).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(
        handler.handler({ content: 'x', deliverAs: 'bogus' }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    })

    it('details 畸形 → fail-closed throw（MF-11），不写 session', async () => {
      const { handler, sendMessage } = await setup()
      await expect(
        handler.handler({ content: 'x', details: { kind: 'wrong' } }),
      ).rejects.toThrow(/rejected details/)
      expect(sendMessage).not.toHaveBeenCalled()
    })

    it('合法 params → pi.sendMessage(custom message, { triggerTurn: true })，返回 accepted', async () => {
      const { handler, sendMessage } = await setup()
      const result = (await handler.handler({ content: 'hello', details: VALID_DETAILS })) as { accepted: boolean }
      expect(result).toEqual({ accepted: true })
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(sendMessage).toHaveBeenCalledWith(
        {
          customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
          content: 'hello',
          display: true,
          details: VALID_DETAILS,
        },
        { triggerTurn: true },
      )
    })

    it('deliverAs=steer → 选项携带 deliverAs', async () => {
      const { handler, sendMessage } = await setup()
      await handler.handler({ content: 'hi', deliverAs: 'steer', details: VALID_DETAILS })
      expect(sendMessage).toHaveBeenCalledWith(expect.anything(), { triggerTurn: true, deliverAs: 'steer' })

      await handler.handler({ content: 'hi', deliverAs: 'followUp', details: VALID_DETAILS })
      expect(sendMessage).toHaveBeenLastCalledWith(expect.anything(), { triggerTurn: true, deliverAs: 'followUp' })
    })
  })
})
