/**
 * plugin 合并目标 part 3/15（源：test/domains-bundle.test.ts）：
 * - plugin-api-hooks：onPiEvent context shape adaptation (Fix-2) /
 *   executeHookRequest (D2-1 request direct path) / multiple hook executors (P-5)
 *
 * 机械合并产物（P5 落盘，bucket B45 part 3）；源 bundle 保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/services/plugin-service/__tests__/）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createHookApi, disposePluginHooks, executeHookRequest } from '../hook-api.js'
import type { PluginRpcClient } from '../plugin-rpc-client.js'

// ── Helper: mock PluginRpcClient ─────────────────────────────────────────

interface MockRpcClient { // oe-exempt:20261027:test:测试夹具接口（合并产物内多节共用的 mock 形状契约）
  requestCalls: Array<{ method: string; params: Record<string, unknown> }>
  requestResults: Map<string, unknown>
  onNotificationHandlers: Map<string, (params: unknown) => void>
  // 暴露与 PluginRpcClient 相同的接口
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>
  onNotification: (method: string, handler: (params: unknown) => void) => () => void
  notify: (method: string, params: Record<string, unknown>) => void
}


function createMockRpcClient(): MockRpcClient & PluginRpcClient {
  const requestCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const requestResults = new Map<string, unknown>()
  const onNotificationHandlers = new Map<string, (params: unknown) => void>()

  return {
    requestCalls,
    requestResults,
    onNotificationHandlers,

    request: (method: string, params: Record<string, unknown>) => {
      requestCalls.push({ method, params })
      const result = requestResults.get(method)
      return Promise.resolve(result !== undefined ? result : undefined)
    },

    onNotification: (method: string, handler: (params: unknown) => void) => {
      // 每个 method 只允许一个 handler（在当前测试场景中够用）
      onNotificationHandlers.set(method, handler)
      return () => {
        onNotificationHandlers.delete(method)
      }
    },

    notify: (_method: string, _params: Record<string, unknown>) => {
      // 测试中不需要
    },
  } as unknown as MockRpcClient & PluginRpcClient
}

describe('plugin-sandbox-bundle', () => {
describe('plugin-api-hooks', () => {
describe('onPiEvent context shape adaptation (Fix-2)', () => {
  let mockClient: MockRpcClient & PluginRpcClient

  beforeEach(() => {
    mockClient = createMockRpcClient()
  })

  /** 注册 onPiEvent 并返回（handlerId 采集器 + 收集到的 (eventName, data)） */
  async function registerObserver(registeredAs: string): Promise<{
    handlerId: () => string
    collected: Array<{ eventName: string; data: unknown }>
  }> {
    const hookApi = createHookApi(mockClient, 'shape-plugin')
    const collected: Array<{ eventName: string; data: unknown }> = []
    await hookApi.onPiEvent(registeredAs, async (eventName, data) => {
      collected.push({ eventName, data })
    })
    const registerCall = mockClient.requestCalls.find(c => c.method === 'plugin.hooks.register')!
    return { handlerId: () => registerCall.params.handlerId as string, collected }
  }

  it('interpreter flat shape {event, ...payload}: data excludes the event field itself', async () => {
    const { handlerId, collected } = await registerObserver('agent_start')
    await executeHookRequest({
      handlerId: handlerId(),
      // event-interpreter 平铺形状（event-interpreter.ts:310 等）
      context: { event: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'bash', input: { cmd: 'ls' } },
    })
    expect(collected).toEqual([{
      eventName: 'tool_execution_start',
      // handler 的 data 只含业务负载，不混入 event 元字段（Fix-2 主断言）
      data: { toolCallId: 'tc-1', toolName: 'bash', input: { cmd: 'ls' } },
    }])
  })

  it('interpreter flat shape with top-level data field: eventName stays the received event, not the registered one', async () => {
    const { handlerId, collected } = await registerObserver('agent_start')
    await executeHookRequest({
      handlerId: handlerId(),
      // 平铺 payload 恰含顶层 data 字段且其内无 eventName——不得用注册时事件名覆盖
      // 实际收到的 event 字段（Fix-2 错报边界）
      context: { event: 'tool_execution_end', toolCallId: 'tc-2', data: { output: 'ok' } },
    })
    expect(collected).toEqual([{
      eventName: 'tool_execution_end',
      data: { toolCallId: 'tc-2', data: { output: 'ok' } },
    }])
  })

  // [pi1-disposition-chat-flow D7①] bridge 包装形状用例随通路退役删除（适配层该分支已删）。

  it('flat variant {eventName, data} at top level: takes top-level data', async () => {
    const { handlerId, collected } = await registerObserver('agent_start')
    await executeHookRequest({
      handlerId: handlerId(),
      context: { eventName: 'session_tree', data: { nodes: 3 } },
    })
    expect(collected).toEqual([{
      eventName: 'session_tree',
      data: { nodes: 3 },
    }])
  })
})
// ── D2-1 request 直连：executeHookRequest 形态 ──────────────────────

describe('executeHookRequest (D2-1 request direct path)', () => {
  let mockClient: MockRpcClient & PluginRpcClient

  beforeEach(() => {
    mockClient = createMockRpcClient()
  })

  /** 注册一个 onBeforeSendMessage 拦截器并返回其 handlerId */
  async function registerInterceptor(
    handler: (ctx: unknown) => Promise<{ proceed: boolean; reason?: string; modifiedData?: unknown }>,
  ): Promise<{ handlerId: string; dispose: () => void }> {
    const hookApi = createHookApi(mockClient, 'direct-plugin')
    const disposable = await hookApi.onBeforeSendMessage(handler)
    const registerCall = mockClient.requestCalls.find(c => c.method === 'plugin.hooks.register')!
    return { handlerId: registerCall.params.handlerId as string, dispose: () => disposable.dispose() }
  }

  // ── block 形态 ─────────────────────────────────────────────────

  it('returns block form when handler returns proceed:false', async () => {
    const { handlerId, dispose } = await registerInterceptor(async () => ({
      proceed: false,
      reason: 'API key detected',
    }))

    const result = await executeHookRequest({ handlerId, context: { data: 'x' } })

    expect(result).toEqual({ proceed: false, reason: 'API key detected' })
    dispose()
  })

  // ── transform 形态 ─────────────────────────────────────────────

  it('returns transform form when handler returns modifiedData', async () => {
    const { handlerId, dispose } = await registerInterceptor(async () => ({
      proceed: true,
      modifiedData: { content: 'IMPORTANT' },
    }))

    const result = await executeHookRequest({ handlerId, context: { data: { content: '!important' } } })

    expect(result).toEqual({ proceed: true, modifiedData: { content: 'IMPORTANT' } })
    dispose()
  })

  // ── 放行形态 ───────────────────────────────────────────────────

  it('returns { proceed: true } for unknown handlerId', async () => {
    await registerInterceptor(async () => ({ proceed: true }))
    const result = await executeHookRequest({ handlerId: 'hook_nobody_999', context: {} })
    expect(result).toEqual({ proceed: true })
  })

  it('returns { proceed: true } for malformed params (no handlerId)', async () => {
    const result = await executeHookRequest({})
    expect(result).toEqual({ proceed: true })
  })
})
// ── P-5: 多执行器互不串扰（NOT_CLAIMED 链式认领） ──────────────────────

describe('multiple hook executors (P-5)', () => {
  it('two createHookApi instances claim their own handlerIds without cross-talk', async () => {
    const clientA = createMockRpcClient()
    const clientB = createMockRpcClient()
    const apiA = createHookApi(clientA, 'plugin-a')
    const apiB = createHookApi(clientB, 'plugin-b')

    const callsA: string[] = []
    const callsB: string[] = []
    await apiA.onBeforeSendMessage(async () => {
      callsA.push('a')
      return { proceed: true, modifiedData: 'FROM_A' }
    })
    await apiB.onBeforeSendMessage(async () => {
      callsB.push('b')
      return { proceed: false, reason: 'FROM_B' }
    })

    const handlerIdA = (clientA.requestCalls.find(c => c.method === 'plugin.hooks.register')!).params.handlerId as string
    const handlerIdB = (clientB.requestCalls.find(c => c.method === 'plugin.hooks.register')!).params.handlerId as string
    expect(handlerIdA).not.toBe(handlerIdB)

    // 分别 invoke：各自 executor 认领，另一 executor 返回 {claimed:false} 链式跳过
    const resultA = await executeHookRequest({ handlerId: handlerIdA, context: {} })
    const resultB = await executeHookRequest({ handlerId: handlerIdB, context: {} })

    expect(resultA).toEqual({ proceed: true, modifiedData: 'FROM_A' })
    expect(resultB).toEqual({ proceed: false, reason: 'FROM_B' })
    expect(callsA).toEqual(['a'])
    expect(callsB).toEqual(['b'])
  })

  it('disposePluginHooks removes one plugin entirely; the other executor keeps working (P-1/P-2)', async () => {
    const clientA = createMockRpcClient()
    const clientB = createMockRpcClient()
    const apiA = createHookApi(clientA, 'stays-alive')
    const apiB = createHookApi(clientB, 'gets-deactivated')

    const callsA: number[] = []
    const callsB: number[] = []
    await apiA.onBeforeToolCall(async () => {
      callsA.push(1)
      return { proceed: true }
    })
    await apiB.onBeforeToolCall(async () => {
      callsB.push(1)
      return { proceed: true }
    })
    const handlerIdA = (clientA.requestCalls.find(c => c.method === 'plugin.hooks.register')!).params.handlerId as string
    const handlerIdB = (clientB.requestCalls.find(c => c.method === 'plugin.hooks.register')!).params.handlerId as string

    // 'deactivate'：plugin-b 的全部本地 handler 被清 + 执行器从 Set 摘除
    disposePluginHooks('gets-deactivated')

    const resultB = await executeHookRequest({ handlerId: handlerIdB, context: {} })
    expect(resultB).toEqual({ proceed: true }) // 未认领 → 放行
    expect(callsB).toEqual([]) // handler 不再执行（P-1：禁用插件的 hook 不再执行）

    // 另一插件的执行器不受影响
    const resultA = await executeHookRequest({ handlerId: handlerIdA, context: {} })
    expect(resultA).toEqual({ proceed: true })
    expect(callsA).toEqual([1])
  })
})
});
});
