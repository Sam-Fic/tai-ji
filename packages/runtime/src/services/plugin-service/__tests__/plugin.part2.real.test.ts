/** @real-impl src/services/plugin-service/hook-api.ts, src/services/plugin-service/plugin-rpc-client.ts, src/services/plugin-service/plugin-rpc-server.ts, src/services/plugin-service/plugin-types.ts */
/**
 * plugin 合并目标 part 2/15（源：test/domains-bundle.test.ts）：
 * - plugin-sandbox-process-guards：MF-1 initSandbox process 检查（process.kill / process.ppid）
 * - plugin-api-hooks：Hook API — registerHookRpcHandlers / createHookApi (Worker side)
 *
 * 机械合并产物（P5 落盘，bucket B45 part 2）；源 bundle 保持原位不删。
 * 相对路径已按目标目录深度重算（test/ → src/services/plugin-service/__tests__/）；
 * fixture 仍引用原 test/ 下的数据文件（不新建 fixture）。
 */
import { fork } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import { createPrebundledPluginBootstrapFork, type PrebundledPluginBootstrapFork } from '../../../../test/helpers/plugin-bootstrap-bundle.js'
import { createHookApi, executeHookRequest, registerHookRpcHandlers } from '../hook-api.js'
import type { PluginRpcClient } from '../plugin-rpc-client.js'
import { PluginRpcServer, type WorkerPort } from '../plugin-rpc-server.js'
import type { HookEntry, PluginDescriptor } from '../plugin-types.js'

const __dirname = dirname(fileURLToPath(import.meta.url))


const FIXTURE = resolve(__dirname, '../../../../test/fixtures/sandbox-process-guards.fixture.cjs')


interface GuardResult {  // oe-exempt:20261027:test:
  killBlocked: boolean
  killErrorCode?: string
  ppidMasked: boolean
  ppidValue?: unknown
}


/** 预打包 plugin-bootstrap 装配：同文件 5 次 fork 共用一次 esbuild 构建（见 helper 注释） */
let prebundledFork: PrebundledPluginBootstrapFork | null = null

beforeAll(async () => {
  prebundledFork = await createPrebundledPluginBootstrapFork()
})

afterAll(() => {
  prebundledFork?.dispose()
  prebundledFork = null
})

function getPrebundledFork(): PrebundledPluginBootstrapFork {
  if (!prebundledFork) throw new Error('plugin-bootstrap 预打包未初始化（文件级 beforeAll 未执行）')
  return prebundledFork
}


/**
 * 在隔离 CJS 子进程中运行 fixture，返回 stdout 解析的 GuardResult。
 *
 * fork 子进程纯 node 加载预打包的 plugin-bootstrap CJS（同生产 tsup CJS 产物 require
 * 语义；重定向脚本见 helper 注释），无需 tsx 注册链（全局 process 污染随进程退出丢弃）。
 */
function runFixture(): Promise<GuardResult> {
  return new Promise((resolveP, reject) => {
    const child = fork(FIXTURE, [], {
      execPath: process.execPath,
      execArgv: getPrebundledFork().execArgv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => { stdout += d.toString() })
    child.stderr?.on('data', (d) => { stderr += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`fixture exited ${code}. stderr=${stderr}`))
        return
      }
      try {
        resolveP(JSON.parse(stdout) as GuardResult)
      } catch (e) {
        reject(new Error(`fixture did not emit JSON: ${(e as Error).message}. stdout=${stdout} stderr=${stderr}`))
      }
    })
  })
}

interface RpcResponse {
  jsonrpc: '2.0'
  id: number
  result?: unknown
  error?: { code: number; message: string }
}

// ── Helper: mock WorkerPort ──────────────────────────────────────────────

function createMockPort(): WorkerPort & { messages: unknown[] } {
  const messages: unknown[] = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg)
    },
  }
}


function extractLastResponse(port: ReturnType<typeof createMockPort>): RpcResponse & { error?: { code: number; message: string } } {
  const last = port.messages[port.messages.length - 1] as { response: RpcResponse }
  return last.response as RpcResponse & { error?: { code: number; message: string } }
}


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
describe('plugin-sandbox-process-guards', () => {
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `MF-1: initSandbox process 检查（process.kill / process.ppid）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  // 两条用例共用一次 fork：同 fixture 同配置，fixture 一次产出 killBlocked / ppid
  // 两个断言量（省一次 fork；两份断言各自完整保留）
  let fixtureResult: Promise<GuardResult> | null = null
  beforeAll(() => {
    fixtureResult = runFixture()
  })
  function getFixtureResult(): Promise<GuardResult> {
    if (!fixtureResult) throw new Error('MF-1 fixture 未启动（beforeAll 未执行）')
    return fixtureResult
  }
  // 超时登记（用例级门控后仅集成组真跑时生效）：真实 fork 子进程，CI 满并行下
  // 冷启可达数秒超 vitest 默认 5s testTimeout；15s 是 CI 负载余量非真实耗时，
  // 且只作用于门控开启后的集成组。
  it('process.kill 被封堵 → 抛 PERMISSION_DENIED（阻断 DoS 向量）', async () => {
    const result = await getFixtureResult()
    // MF-2 核心防护：sandbox 插件 process.kill(process.ppid,'SIGKILL') 必须被拦截
    expect(result.killBlocked).toBe(true)
    expect(result.killErrorCode).toBe('PERMISSION_DENIED')
  }, 15000)

  // 超时登记同上（同一 fork，15s = CI 负载余量）
  it('process.ppid 被屏蔽 → undefined（阻断父进程 PID 定位）', async () => {
    const result = await getFixtureResult()
    expect(result.ppidMasked).toBe(true)
    expect(result.ppidValue).toBeNull()
  }, 15000)
})
});

describe('plugin-api-hooks', () => {
// ── 主线程侧：registerHookRpcHandlers ─────────────────────────────────

describe('Hook API — registerHookRpcHandlers', () => {
  let rpc: PluginRpcServer
  let hookRegistry: Map<string, HookEntry[]>
  let port: ReturnType<typeof createMockPort>

  /** mock getDescriptor：根据 source/trustLevel 返回不同优先级 */
  let mockDescriptors = new Map<string, PluginDescriptor>()

  beforeEach(() => {
    rpc = new PluginRpcServer()
    hookRegistry = new Map()
    mockDescriptors = new Map()

    registerHookRpcHandlers(rpc, {
      hookRegistry,
      getDescriptor: (pluginId) => mockDescriptors.get(pluginId),
    })

    port = createMockPort()
    rpc.registerWorker('w1', port)
  })

  // ── TC-HK-01: 注册成功 ──────────────────────────────────────────

  it('TC-HK-01: register hook → returns { registered: true }', async () => {
    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 1,
      method: 'plugin.hooks.register',
      params: {
        pluginId: 'my-plugin',
        hookType: 'onBeforeSendMessage',
        handlerId: 'hook_my-plugin_1',
      },
    })

    const resp = extractLastResponse(port)
    expect(resp.id).toBe(1)
    expect('result' in resp).toBeTruthy()
    expect((resp as { result: unknown }).result).toEqual({ registered: true })

    // 验证 registry
    const entries = hookRegistry.get('onBeforeSendMessage')!
    expect(entries).toBeTruthy()
    expect(entries.length).toBe(1)
    expect(entries[0].handlerId).toBe('hook_my-plugin_1')
    // 没有 descriptor → 默认 priority 200
    expect(entries[0].priority).toBe(200)
  })

  // ── TC-HK-02: 多个 handler 按优先级排序 ─────────────────────────

  it('TC-HK-02: multiple handlers sorted by priority (lowest first)', async () => {
    // 注册三个 handler，模拟不同 trustLevel
    mockDescriptors.set('plugin-builtin', {
      pluginId: 'plugin-builtin',
      version: '1.0.0',
      displayName: 'Built-in',
      description: '',
      main: 'index.js',
      activationEvents: [],
      trustLevel: 'trusted',
      status: 'ACTIVE',
      contributes: {},
      permissions: [],
      engines: { 'taiji': '*' },
      pluginPath: '/tmp/builtin',
      source: 'built-in',
      extensionDependencies: [],
    })
    mockDescriptors.set('plugin-trusted', {
      pluginId: 'plugin-trusted',
      version: '1.0.0',
      displayName: 'Trusted',
      description: '',
      main: 'index.js',
      activationEvents: [],
      trustLevel: 'trusted',
      status: 'ACTIVE',
      contributes: {},
      permissions: [],
      engines: { 'taiji': '*' },
      pluginPath: '/tmp/trusted',
      source: 'external',
      extensionDependencies: [],
    })
    mockDescriptors.set('plugin-sandboxed', {
      pluginId: 'plugin-sandboxed',
      version: '1.0.0',
      displayName: 'Sandboxed',
      description: '',
      main: 'index.js',
      activationEvents: [],
      trustLevel: 'sandbox',
      status: 'ACTIVE',
      contributes: {},
      permissions: [],
      engines: { 'taiji': '*' },
      pluginPath: '/tmp/sandbox',
      source: 'external',
      extensionDependencies: [],
    })

    // 按乱序注册 → 验证优先级排序结果
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 1, method: 'plugin.hooks.register',
      params: { pluginId: 'plugin-sandboxed', hookType: 'onBeforeSendMessage', handlerId: 'h_sandbox' },
    })
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 2, method: 'plugin.hooks.register',
      params: { pluginId: 'plugin-builtin', hookType: 'onBeforeSendMessage', handlerId: 'h_builtin' },
    })
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 3, method: 'plugin.hooks.register',
      params: { pluginId: 'plugin-trusted', hookType: 'onBeforeSendMessage', handlerId: 'h_trusted' },
    })

    const entries = hookRegistry.get('onBeforeSendMessage')!
    expect(entries).toBeTruthy()
    expect(entries.length).toBe(3)

    // 期望顺序: built-in (priority=0) → trusted (priority=100) → sandbox (priority=200)
    expect(entries[0].handlerId).toBe('h_builtin')
    expect(entries[0].priority).toBe(0)

    expect(entries[1].handlerId).toBe('h_trusted')
    expect(entries[1].priority).toBe(100)

    expect(entries[2].handlerId).toBe('h_sandbox')
    expect(entries[2].priority).toBe(200)
  })
})
// ── Worker 侧：createHookApi ──────────────────────────────────────────

describe('Hook API — createHookApi (Worker side)', () => {
  let mockClient: MockRpcClient & PluginRpcClient
  let invokedParams: unknown[]

  beforeEach(() => {
    mockClient = createMockRpcClient()
    invokedParams = []
  })

  // ── TC-HK-03: onPiEvent 注册并触发 ────────────────────────────

  it('TC-HK-03: onPiEvent registers handler and triggers via executeHookRequest', async () => {
    const hookApi = createHookApi(mockClient, 'test-plugin')

    // 注册 onPiEvent handler
    const collected: Array<{ eventName: string; data: unknown }> = []
    const disposable = await hookApi.onPiEvent('session:create', async (eventName, data) => {
      collected.push({ eventName, data })
    })

    // 验证注册请求已发送
    const registerCall = mockClient.requestCalls.find(c => c.method === 'plugin.hooks.register')!
    expect(registerCall).toBeTruthy()
    expect(registerCall.params.pluginId).toBe('test-plugin')
    // D2-4：注册 key 统一泛型 'onPiEvent'（事件名经 context 传给 handler，插件自滤）
    expect(registerCall.params.hookType).toBe('onPiEvent')
    expect(typeof registerCall.params.handlerId === 'string').toBeTruthy()

    const handlerId = registerCall.params.handlerId as string

    // 模拟主线程的 plugin.hooks.invoke request（D2-1 request 直连执行入口）
    const result = await executeHookRequest({
      handlerId,
      context: { eventName: 'session:create', data: { sessionId: 's1' } },
    })

    // handler 被调用
    expect(collected.length).toBe(1)
    expect(collected[0].eventName).toBe('session:create')
    expect(collected[0].data).toEqual({ sessionId: 's1' })

    // observer 类 hook 不产拦截结果（invoke 包装器返回 undefined，主线程按放行处理）
    expect(result).toBeUndefined()

    // 清理
    disposable.dispose()
  })

  // ── TC-HK-04: onBeforeSendMessage 注册并触发 ───────────────────

  it('TC-HK-04: onBeforeSendMessage registers and intercepts via executeHookRequest', async () => {
    const hookApi = createHookApi(mockClient, 'test-plugin')

    const interceptorResult = { blocked: true, proceed: false, modifiedContent: 'SECRET' } as const
    const disposable = await hookApi.onBeforeSendMessage(async (ctx) => {
      invokedParams.push(ctx)
      return interceptorResult
    })

    const registerCall = mockClient.requestCalls.find(c => c.method === 'plugin.hooks.register')!
    expect(registerCall).toBeTruthy()
    expect(registerCall.params.hookType).toBe('onBeforeSendMessage')

    const handlerId = registerCall.params.handlerId as string

    const result = await executeHookRequest({
      handlerId,
      context: { pluginId: 'test-plugin', hookType: 'onBeforeSendMessage', data: { text: 'hello' }, timestamp: Date.now() },
    })

    expect(invokedParams.length).toBe(1)
    expect((invokedParams[0] as Record<string, unknown>).hookType).toBe('onBeforeSendMessage')

    // InterceptorResult 原样回传（字段映射在主线程 HookPipeline，D2-3）
    expect(result).toEqual(interceptorResult)

    disposable.dispose()
  })

  // ── TC-HK-05: dispose 清理本地 handler ─────────────────────────

  it('TC-HK-05: dispose removes handler, executeHookRequest proceeds after dispose', async () => {
    const hookApi = createHookApi(mockClient, 'test-plugin')

    const collected: number[] = []
    const disposable = await hookApi.onBeforeToolCall(async (ctx) => {
      collected.push(1)
      return { blocked: false, proceed: true }
    })

    const registerCall = mockClient.requestCalls.find(c => c.method === 'plugin.hooks.register')!
    expect(registerCall).toBeTruthy()
    const handlerId = registerCall.params.handlerId as string

    // dispose
    disposable.dispose()

    // 再次执行 invoke → 不触发 handler（已清除），返回放行
    const result = await executeHookRequest({ handlerId, context: {} })
    expect(collected.length).toBe(0) // handler should not be called after dispose
    expect(result).toEqual({ proceed: true })

    // 验证 unregister 请求已发送
    const unregisterCall = mockClient.requestCalls.find(c => c.method === 'plugin.hooks.unregister')!
    expect(unregisterCall).toBeTruthy()
    expect(unregisterCall.params.handlerId).toBe(handlerId)
  })
})
});
});
