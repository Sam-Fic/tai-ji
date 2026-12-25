/**
 * routeInbound effects 装配兜底测试（session.subagents / workflowNext:event 终态推送链路；
 * 原 session-workflow-update-fallback.test.ts 的 TC2 已并入本文件，同 mock 骨架）。
 *
 * 锁定根因：subagent/workflow 终态推送（session.subagents / workflowNext:event）此前只在
 * per-focus 订阅里处理，用户切走 session 即退订 → dispatchSession 静默丢弃
 * → 分区里 running 记录永不更新 → 侧栏菊花永转。修复：routeInbound 兜底，在 dispatchSession 之后
 * 无条件 applyRecords / onWorkflowNextFrame（仿 session.exited / message.complete）。
 *
 * 验证链路：transport.onMessage 注册的 routeInbound handler 收到终态推送 →
 *   1. subagents 非活跃 session（focus≠A）：applyRecords(A, [done]) → A 分区更新，hasRunning(A)=false
 *   2. workflowNext:event 非活跃 session：帧只失效不直写 store（C-data-04）→ 触发 workflowNextList 重取 → 分区更新（status 终态）
 *
 * mock 策略：vi.hoisted 捕获 ws-client.onMessage 注册的 routeInbound handler，测试向其注入
 * ServerMessage。mock ipc/ws-client 避免 init() 真实连接。mock @/api/domains/session 域函数
 * （store 经 @/api 门面导入 session，需把门面指回 domains 命名空间，同 subagent-push.test.ts）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/session-subagents-fallback.test.ts
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'
import type { ServerMessage, SessionGroup, Subagent } from '@taiji/shared'

// vi.hoisted 保证 mock 工厂在模块加载前就绪；resetModules 后重新加载 useConnection 时
// 仍走同一 mock 工厂（mock 在 hoisted 层注册，不受 resetModules 影响）
const mockHolder = vi.hoisted(() => {
  return {
    // 捕获 transport.on（ws-client.onMessage）注册的 routeInbound handler
    routeHandler: null as ((msg: ServerMessage) => void) | null,
    // ws-client.getState 返回的 ref。vi.hoisted 在 import 前执行，不能调 vue 的 ref，
    // 这里放 null，在 beforeEach 中用真正的 ref 替换。
    stateRef: null as ReturnType<typeof ref<string>> | null,
  }
})

// §10.2 D-1 后 useConnection 迁 core：dispatcher 经 core ws-client onMessage 注册。
// u1 实证：shim/桥不转发 mock，必须 mock core ws-client 叶子模块本身（按相对路径
// 直指 core 源文件解析到同一模块 ID）；u4 已删除 renderer lib/ws-client deprecated shim。
vi.mock('../../../core/src/transport/ws-client', () => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  send: vi.fn(),
  getState: () => mockHolder.stateRef!,
  setRestarting: vi.fn(),
  setFailed: vi.fn(),
  onMessage: vi.fn((cb: (msg: ServerMessage) => void) => {
    mockHolder.routeHandler = cb
    return () => { mockHolder.routeHandler = null }
  }),
  onQueueDrop: vi.fn(() => () => {}),
}))

vi.mock('@/lib/ipc', () => ({
  // 连接控制器快照读口桩（connection-datasync-ssot §6.2：null = 不发起连接）
  getRuntimeTargetSnapshot: vi.fn(async () => null),
  onRuntimePort: vi.fn(() => () => {}),
  onRuntimeRestarting: vi.fn(() => () => {}),
  onRuntimeFailed: vi.fn(() => () => {}),
  // RD-3#2：启动失败真因消费端口（core use-connection init 会调用，mock 须补形状）
  onRuntimeError: vi.fn(() => () => {}),
  getRuntimeStartError: vi.fn(async () => null),
  restartRuntime: vi.fn(async () => {}),
}))

// mock sessionApi（subagent/workflow-next store 内部 import；getSubagents 首次拉取返回空，
// workflowNextList 用 vi.fn() 由用例内 mockResolvedValueOnce 控制返回值）
vi.mock('@taiji/core/transport/api/domains/session', () => ({
  // RT-4#8 起 API 返结构化形状 { subagents, oversize }（store 按此解构）
  getSubagents: vi.fn(async () => ({ subagents: [], oversize: false })),
  getSubagentHistory: vi.fn(async () => []),
  workflowNextList: vi.fn(),
  workflowAction: vi.fn(),
  // useConnection.ensureDispatcher 经 sessionApi.subscribe 注入 ports（T2 后）
  subscribe: vi.fn(async () => {}),
  unsubscribe: vi.fn(async () => {}),
}))

// subagent store 经 @/api 门面导入 session，需把门面 session 指回上面 mock 的 domains 命名空间，
// 保证 store 与断言用的是同一个 vi.fn()（同 subagent-push.test.ts:21-25）。
vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  const session = await import('@taiji/core/transport/api/domains/session')
  return { ...actual, session }
})

// 动态 import 容器：beforeAll 一次性装载全文件共享（respawn-pending / session-exited 同模式；
// 原每用例 resetModules + 动态 import 重求值整张模块图，是本文件耗时主因 1.20s median）
let useConnection: typeof import('@/composables/useConnection').useConnection
let usePanelStore: typeof import('@/stores/panel').usePanelStore
let useSessionStore: typeof import('@/stores/session').useSessionStore
let useSubagentStore: typeof import('@/stores/subagent').useSubagentStore
let useWorkflowNextStore: typeof import('@/stores/workflow-next').useWorkflowNextStore
let sessionApi: typeof import('@taiji/core/transport/api/domains/session')

beforeAll(async () => {
  vi.resetModules()
  const conn = await import('@/composables/useConnection')
  useConnection = conn.useConnection
  usePanelStore = (await import('@/stores/panel')).usePanelStore
  useSessionStore = (await import('@/stores/session')).useSessionStore
  useSubagentStore = (await import('@/stores/subagent')).useSubagentStore
  useWorkflowNextStore = (await import('@/stores/workflow-next')).useWorkflowNextStore
  sessionApi = await import('@taiji/core/transport/api/domains/session')
}, 60_000) // 冷 transform：worker 负载下超默认 10s 钩子预算（respawn-pending 同模式先例）

// 手动状态重置清单（模块图共享后，用例隔离的全部承担点）：
// - pinia 新实例：panel/session/subagent/workflow store 分区态归零（inflightDedup /
//   dirtyWorkflows 是 store factory 内部态，随新 pinia 重建）
// - useConnection().teardown()：core use-connection 模块级单例复位，使本用例 init()
//   重新安装 dispatcher（routeHandler 重新捕获）
// - mock 桩重播种：模块图共享后 mock 工厂的 vi.fn() 实例跨用例存活，clearAllMocks 只清
//   call 历史（含 mockResolvedValueOnce 队列）不清 implementation——有默认实现的桩
//   （getSubagents/getSubagentHistory/subscribe/unsubscribe）在 beforeEach 显式重播种，
//   保证用例拿到与 mock 工厂等价的默认行为
beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mockHolder.routeHandler = null
  mockHolder.stateRef = ref('disconnected')
  useConnection().teardown()

  vi.mocked(sessionApi.getSubagents).mockResolvedValue({ subagents: [], oversize: false })
  vi.mocked(sessionApi.getSubagentHistory).mockResolvedValue([])
  vi.mocked(sessionApi.subscribe).mockResolvedValue(undefined)
  vi.mocked(sessionApi.unsubscribe).mockResolvedValue(undefined)

  // 初始化 session store 含两个 session（A、B）
  const sessionStore = useSessionStore()
  const group: SessionGroup = {
    cwd: '/repo',
    sessions: [
      { id: 'sess-A', label: 'A', cwd: '/repo', status: 'idle', lastActiveAt: 100 },
      { id: 'sess-B', label: 'B', cwd: '/repo', status: 'idle', lastActiveAt: 100 },
    ],
  }
  sessionStore.applySnapshot({ groups: [group] })
})

async function initAndConnect(): Promise<void> {
  mockHolder.stateRef.value = 'connecting'
  const { init } = useConnection()
  await init()
  mockHolder.stateRef.value = 'connected'
}

/** 构造测试 Subagent */
function makeRecord(overrides: Partial<Subagent> = {}): Subagent {
  return {
    subagentId: 'sa-1',
    sessionFile: null,
    agent: 'reviewer',
    slug: 'fix',
    task: 'Fix',
    status: 'running',
    ...overrides,
  }
}

describe('session.subagents routeInbound 兜底', () => {
  it('TC1 非活跃 session 兜底：focus=B 时 A 的终态推送仍更新 A 分区（侧栏不卡 running）', async () => {
    await initAndConnect()
    expect(mockHolder.routeHandler).not.toBeNull()

    const panel = usePanelStore()
    const subagentStore = useSubagentStore()

    // 焦点为 B（A 为非活跃 session）
    panel.loadSession(panel.panels[0].id, 'sess-B')

    // 预填 A 分区一条 running 记录（模拟 subagent 发起后侧栏显示菊花）
    subagentStore.applyRecords('sess-A', [makeRecord({ subagentId: 'sa-1', status: 'running' })])
    expect(subagentStore.hasRunning('sess-A')).toBe(true)

    // 注入 A 的终态推送（status: done）
    const msg: ServerMessage = {
      type: 'session.subagents',
      payload: { sessionId: 'sess-A', subagents: [makeRecord({ subagentId: 'sa-1', status: 'done' })] },
    }
    mockHolder.routeHandler!(msg)

    // A 分区更新为 done
    expect(subagentStore.getRecordsBySession('sess-A')[0].status).toBe('done')
    // 侧栏不再显示 running
    expect(subagentStore.hasRunning('sess-A')).toBe(false)
  })

  // （原 TC4「活跃 session 兜底」已删：route-inbound 兜底本就不判焦点，与 TC1 走同一
  // 代码路径产出同一断言，属重复锁面。）

  /** 构造测试 WorkflowRunView（最小字段集，覆盖 status 断言） */
  function makeWorkflow(overrides: { runId?: string; status?: 'running' | 'completed' | 'interrupted' } = {}) {
    const status = overrides.status ?? 'completed'
    const runId = overrides.runId ?? 'w1'
    return {
      runId,
      mainSessionId: 'sess-A',
      workflowName: 'flow',
      spec: { args: {}, workspace: '/tmp' },
      artifactsDir: `/tmp/wf-test/${runId}/artifacts`,
      runLogPath: `/tmp/wf-test/runs/${runId}.jsonl`,
      status,
      owner: status === 'running' ? { pid: 1 } : undefined,
      ownerAlive: status === 'running',
      steps: [],
      seq: 1,
      createdAt: 0,
      lastEventTs: 0,
      elapsed: 0,
      terminal: status === 'completed',
      resumable: { resumable: false, code: 'already_terminal' },
      ops: {
        stop: { allowed: false },
        discard: { allowed: false },
        resume: { allowed: false },
        setModel: { allowed: false },
      },
      usageTotal: { input: 0, output: 0 },
    }
  }

  it('TC2-W 非活跃 session workflow 终态兜底：focus≠A 时 A 的帧触发 workflowNextList 重取并更新分区', async () => {
    await initAndConnect()
    expect(mockHolder.routeHandler).not.toBeNull()

    const panel = usePanelStore()
    const workflowStore = useWorkflowNextStore()

    // 焦点为 B（A 非活跃）
    panel.loadSession(panel.panels[0].id, 'sess-B')

    // 预填 A 分区 running workflow
    vi.mocked(sessionApi.workflowNextList).mockResolvedValueOnce({ runs: [makeWorkflow({ status: 'running' })] })
    await workflowStore.refresh('sess-A')
    expect(workflowStore.runsOf('sess-A').value.some((r) => r.status === 'running')).toBe(true)

    // 重取返回终态
    vi.mocked(sessionApi.workflowNextList).mockResolvedValueOnce({ runs: [makeWorkflow({ status: 'completed' })] })

    // 注入 A 的 workflowNext:event 帧（帧只失效不直写 store）
    const msg: ServerMessage = {
      type: 'workflowNext:event',
      payload: {
        sessionId: 'sess-A',
        runId: 'w1',
        seq: 2,
        event: { seq: 2, ts: 1, type: 'run.settled', outcome: 'completed' },
      },
    }
    mockHolder.routeHandler!(msg)

    // 等 workflowNextList RPC flush
    await vi.waitFor(() => {
      expect(workflowStore.runsOf('sess-A').value[0]?.status).toBe('completed')
    }, { interval: 1 })

    expect(sessionApi.workflowNextList).toHaveBeenCalledWith('sess-A')
  })
})
