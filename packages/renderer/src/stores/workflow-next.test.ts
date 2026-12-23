/**
 * WorkflowNext store 单测（B5 G5-4）。
 *
 * 覆盖（mock 型逻辑，'@/api' 门面 mock）：
 * - 拉取写分区：runsOf / runViewOf（byRun 写时索引）+ isLoading/isLoaded facet
 * - per-session 隔离：双 session 分区互不串
 * - 帧失效 → 重取（C-data-04）：帧不直写数据，数据只随 workflowNextList reply 到达
 * - 在途合并 + trailing 补拉：帧密集到达合并为一次在途 + settle 后补拉一轮
 * - 拉取失败：loadError 留痕 + 旧分区数据保留
 * - runAction：冻结动词透传 + 成功/失败均重取（失败时原错不被重取错误覆盖）
 * - 会话删除 cleanup：分区清空 + updateFor 僵尸写拦截
 * - clearSession 显式清理入口（btw 线终结路径）
 *
 * run 开合锚不在本 store（单一事实源 = core overlay workspace 的 L2 run tab）。
 *
 * 运行：cd packages/renderer && npx vitest run src/stores/workflow-next.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  __clearSessionCleanupRegistryForTest,
  triggerSessionCleanups,
} from '@taiji/core/foundation/use-session-scoped-state'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import { makeRunView } from '@/components/panel/workflow-next/__tests__/workflow-next-fixtures'
import { useWorkflowNextStore } from '@/stores/workflow-next'

const api = vi.hoisted(() => {
  const session = {
    workflowNextList: vi.fn(),
    workflowAction: vi.fn(),
  }
  const config = {
    listProviders: vi.fn(),
  }
  return { session, config }
})

vi.mock('@/api', () => ({ session: api.session, config: api.config }))

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

afterEach(() => {
  // cleanup 注册表跨用例清空（store setup 内的注册随 pinia 实例残留在模块级注册表）
  __clearSessionCleanupRegistryForTest()
})

describe('workflow-next store：拉取写分区（唯一写入口 = workflowNextList reply）', () => {
  it('refresh 拉取写 runs 与 byRun 索引；facet 随拉取翻转', async () => {
    const view = makeRunView({ runId: 'run-a', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValue({ runs: [view] })
    const store = useWorkflowNextStore()

    const loadingDuring = vi.fn()
    const pending = store.refresh('s1').then(() => {
      // settle 后 loading 复位
      expect(store.isLoadingOf('s1').value).toBe(false)
    })
    loadingDuring(store.isLoadingOf('s1').value)

    await pending
    expect(api.session.workflowNextList).toHaveBeenCalledWith('s1')
    expect(store.runsOf('s1').value).toEqual([view])
    // reactive 分区容器内的视图对象以 proxy 读出：按值断言（引用相等不成立）
    expect(store.runViewOf('s1', 'run-a').value).toEqual(view)
    expect(store.runViewOf('s1', 'missing').value).toBeNull()
    expect(store.isLoadedOf('s1').value).toBe(true)
    expect(store.loadErrorOf('s1').value).toBeNull()
  })

  it('per-session 隔离：双 session 分区互不串（ADR-0049）', async () => {
    const viewA = makeRunView({ runId: 'run-a' })
    const viewB = makeRunView({ runId: 'run-b' })
    api.session.workflowNextList.mockImplementation((sid: string) =>
      Promise.resolve({ runs: sid === 's1' ? [viewA] : [viewB] }),
    )
    const store = useWorkflowNextStore()

    await Promise.all([store.refresh('s1'), store.refresh('s2')])

    expect(store.runsOf('s1').value).toEqual([viewA])
    expect(store.runsOf('s2').value).toEqual([viewB])
    expect(store.runViewOf('s1', 'run-b').value).toBeNull()
    expect(store.runViewOf('s2', 'run-a').value).toBeNull()
  })

  it('拉取失败：loadError 留痕 + 旧分区数据保留（不覆盖）', async () => {
    const view = makeRunView({ runId: 'run-a' })
    api.session.workflowNextList.mockResolvedValueOnce({ runs: [view] })
    api.session.workflowNextList.mockRejectedValueOnce(new Error('rpc down'))
    const store = useWorkflowNextStore()
    await store.refresh('s1')
    expect(store.runsOf('s1').value).toEqual([view])

    await store.refresh('s1')

    expect(store.loadErrorOf('s1').value).toBe('rpc down')
    expect(store.runsOf('s1').value).toEqual([view])
    expect(store.isLoadedOf('s1').value).toBe(true)
  })
})

describe('workflow-next store：帧失效 → 重取（C-data-04 事件只失效）', () => {
  it('onWorkflowNextFrame 不直写数据：重取 reply 到达前分区保持旧值', async () => {
    const stale = makeRunView({ runId: 'run-a', seq: 1 })
    api.session.workflowNextList.mockResolvedValue({ runs: [stale] })
    const store = useWorkflowNextStore()
    await store.refresh('s1')

    // 新 reply（帧指向的更新后状态）——延迟 resolve 证明帧到达本身不写分区
    const fresh = makeRunView({ runId: 'run-a', seq: 2, status: 'completed' })
    let resolveList!: (reply: { runs: unknown[] }) => void
    api.session.workflowNextList.mockImplementationOnce(
      () => new Promise((resolve) => (resolveList = resolve)),
    )
    store.onWorkflowNextFrame({ sessionId: 's1', runId: 'run-a', seq: 2 })
    await flushPromises()
    // 帧已处理、reply 未到：分区仍是旧值（帧内容不进 store）
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(store.runsOf('s1').value).toEqual([stale])

    resolveList({ runs: [fresh] })
    await flushPromises()
    expect(store.runsOf('s1').value).toEqual([fresh])
    expect(store.runViewOf('s1', 'run-a').value).toEqual(fresh)
  })

  it('帧密集到达：在途合并 + settle 后 trailing 补拉收敛（多次触发合并为一次补拉）', async () => {
    const first = makeRunView({ runId: 'run-a', seq: 1 })
    const second = makeRunView({ runId: 'run-a', seq: 2 })
    let resolveFirst!: (reply: { runs: unknown[] }) => void
    api.session.workflowNextList
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce({ runs: [second] })
    const store = useWorkflowNextStore()

    const inFlight = store.refresh('s1')
    // 在途期间两帧到达：合并为同一个 trailing 标记（集合成员资格），不另起 RPC
    store.onWorkflowNextFrame({ sessionId: 's1', runId: 'run-a', seq: 2 })
    store.onWorkflowNextFrame({ sessionId: 's1', runId: 'run-a', seq: 3 })
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(1)

    resolveFirst({ runs: [first] })
    await inFlight
    // settle 后 trailing 补拉一轮（一次，非每帧一次）→ 收敛到最新（dedup 的 settle 清理
    // 注册先于调用方 continuation，await inFlight 期间补拉可能已写入，不锚中间值）
    await flushPromises()
    await flushPromises()
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(store.runsOf('s1').value).toEqual([second])
  })

  it('G5-3 已落盘直调：reply 带 sessionId 时仅消费 runs（sessionId 不进分区）', async () => {
    const view = makeRunView({ runId: 'run-a' })
    // 落盘 wire 契约 WorkflowNextListReply = { sessionId, runs }：store 只取 runs 整表
    api.session.workflowNextList.mockResolvedValue({ sessionId: 's1', runs: [view] })
    const store = useWorkflowNextStore()

    await store.refresh('s1')
    expect(store.runsOf('s1').value).toEqual([view])
  })
})

describe('workflow-next store：控制面 runAction', () => {
  it('冻结动词透传 + 成功后重取该 session', async () => {
    const view = makeRunView({ runId: 'run-a', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValue({ runs: [view] })
    api.session.workflowAction.mockResolvedValue(undefined)
    const store = useWorkflowNextStore()
    await store.refresh('s1')

    await store.runAction('s1', 'stop', 'run-a')
    expect(api.session.workflowAction).toHaveBeenCalledWith('s1', 'stop', 'run-a', undefined)

    await store.runAction('s1', 'setModel', 'run-a', { provider: 'acme', modelId: 'm9' })
    expect(api.session.workflowAction).toHaveBeenCalledWith('s1', 'setModel', 'run-a', {
      provider: 'acme',
      modelId: 'm9',
    })
    // 每次成功后重取（workflowNextList 再各调一次）
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(3)
  })

  it('派发失败：仍触发一次 refresh 重取，原 error 原样 reject 给调用方', async () => {
    const view = makeRunView({ runId: 'run-a' })
    api.session.workflowNextList.mockResolvedValue({ runs: [view] })
    const actionError = new Error('run_already_running')
    api.session.workflowAction.mockRejectedValue(actionError)
    const store = useWorkflowNextStore()
    await store.refresh('s1')

    await expect(store.runAction('s1', 'discard', 'run-a')).rejects.toBe(actionError)
    // 首拉 + 失败后 finally 重取各一次；重取成功不改 loadError
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(api.session.workflowNextList).toHaveBeenLastCalledWith('s1')
    expect(store.loadErrorOf('s1').value).toBeNull()
  })

  it('派发失败且失败后的 refresh 也失败：原 sendWorkflowNextAction 错误不被覆盖', async () => {
    const view = makeRunView({ runId: 'run-a' })
    api.session.workflowNextList.mockResolvedValueOnce({ runs: [view] })
    const actionError = new Error('lock_held: owner alive')
    api.session.workflowAction.mockRejectedValue(actionError)
    const store = useWorkflowNextStore()
    await store.refresh('s1')
    api.session.workflowNextList.mockRejectedValueOnce(new Error('workflowNextList offline'))

    await expect(store.runAction('s1', 'discard', 'run-a')).rejects.toBe(actionError)
    await flushPromises()
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(store.loadErrorOf('s1').value).toBe('workflowNextList offline')
  })

  it('runAction 不 await 重取：list RPC 未回时动作已 settle，list 晚到后写分区；动作失败也立即 reject 不等 list', async () => {
    const initial = makeRunView({ runId: 'run-a', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValueOnce({ runs: [initial] })
    const store = useWorkflowNextStore()
    await store.refresh('s1')

    let resolveList!: (reply: { runs: WorkflowRunView[] }) => void
    api.session.workflowNextList.mockImplementationOnce(
      () => new Promise<{ runs: WorkflowRunView[] }>((resolve) => { resolveList = resolve }),
    )
    api.session.workflowAction.mockResolvedValue(undefined)

    // list 仍 pending，runAction 已成功 settle（动作回执/toast/loading 复位不绑 list）
    await store.runAction('s1', 'resume', 'run-a')
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(store.runViewOf('s1', 'run-a').value?.status).toBe('interrupted')

    resolveList({ runs: [makeRunView({ runId: 'run-a', status: 'running' })] })
    await flushPromises()
    expect(store.runViewOf('s1', 'run-a').value?.status).toBe('running')

    let rejectList!: (err: Error) => void
    api.session.workflowNextList.mockImplementationOnce(
      () => new Promise<{ runs: WorkflowRunView[] }>((_resolve, reject) => { rejectList = reject }),
    )
    const actionError = new Error('lock_held')
    api.session.workflowAction.mockRejectedValue(actionError)

    await expect(store.runAction('s1', 'stop', 'run-a')).rejects.toBe(actionError)
    rejectList(new Error('list later failed'))
    await flushPromises()
    expect(store.loadErrorOf('s1').value).toBe('list later failed')
  })
})

describe('workflow-next store：会话删除 cleanup（triggerSessionCleanups）', () => {
  it('cleanup 后分区清空 + 迟到的 reply 不复活分区（僵尸写拦截）', async () => {
    const view = makeRunView({ runId: 'run-a' })
    let resolveList!: (reply: { runs: unknown[] }) => void
    api.session.workflowNextList
      .mockImplementationOnce(() => new Promise((resolve) => (resolveList = resolve)))
      .mockResolvedValueOnce({ runs: [view] })
    const store = useWorkflowNextStore()
    const inFlight = store.refresh('s1')

    triggerSessionCleanups('s1')
    expect(store.runsOf('s1').value).toEqual([])
    expect(store.runViewOf('s1', 'run-a').value).toBeNull()

    // 迟到 reply：updateFor 已删拦截 → 不复活分区；后续拉取照常发起但写入仍被拦
    // （会话删除不可逆，同 sid 恒写拦截——ADR-0049 D-B2-1 的删除语义）
    resolveList({ runs: [view] })
    await inFlight
    expect(store.runsOf('s1').value).toEqual([])

    await store.refresh('s1')
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(store.runsOf('s1').value).toEqual([])
  })
})

describe('workflow-next store：clearSession 显式清理（btw 线终结路径）', () => {
  it('clearSession 清分区 + 迟到 reply 不复活分区（与 triggerSessionCleanups 同语义，幂等）', async () => {
    const view = makeRunView({ runId: 'run-a' })
    api.session.workflowNextList.mockResolvedValueOnce({ runs: [view] })
    const store = useWorkflowNextStore()
    await store.refresh('s1')
    expect(store.runsOf('s1').value).toEqual([view])

    store.clearSession('s1')
    expect(store.runsOf('s1').value).toEqual([])
    expect(store.runViewOf('s1', 'run-a').value).toBeNull()

    // 幂等：二次调用不抛；已删分区迟到拉取不复活
    store.clearSession('s1')
    await store.refresh('s1')
    expect(store.runsOf('s1').value).toEqual([])
  })
})
