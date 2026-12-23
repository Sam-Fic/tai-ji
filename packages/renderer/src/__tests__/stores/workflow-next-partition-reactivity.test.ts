/**
 * workflow-next store 分区响应式失效锚（读路径 peekFor 的补全）。
 *
 * 读路径走 peekFor（只读、不建分区、不持分区依赖），所以「分区尚不存在时求值过」的
 * computed 只依赖 partitionEpoch——首拉经 updateFor 新建分区并写入 reactive 容器时，
 * 若不 bump 失效锚，该 computed 永不重算（缓存空 partition 结果直到某次 cleanup）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, watchEffect } from 'vue'
import { __clearSessionCleanupRegistryForTest } from '@taiji/core/foundation/use-session-scoped-state'
import { makeRunView } from '@/components/panel/workflow-next/__tests__/workflow-next-fixtures'
import { useWorkflowNextStore } from '@/stores/workflow-next'

const api = vi.hoisted(() => ({
  session: {
    workflowNextList: vi.fn(),
    workflowAction: vi.fn(),
  },
}))

vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  return {
    ...actual,
    session: { ...actual.session, ...api.session },
  }
})

describe('workflow-next store：分区新建边沿触发失效（peekFor 读路径）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  afterEach(() => {
    __clearSessionCleanupRegistryForTest()
  })

  it('分区不存在时求值过的 computed，首拉建分区写入后重算（effect 通知）', async () => {
    const view = makeRunView({ runId: 'run-a', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValue({ runs: [view] })
    const store = useWorkflowNextStore()

    const runs = store.runsOf('s1')
    const loaded = store.isLoadedOf('s1')
    const snapshots: Array<[number, boolean]> = []
    const stop = watchEffect(() => {
      snapshots.push([runs.value.length, loaded.value])
    })
    expect(runs.value).toEqual([])
    expect(loaded.value).toBe(false)
    expect(snapshots.length).toBeGreaterThan(0)

    await store.refresh('s1')
    await nextTick()

    expect(runs.value).toEqual([view])
    expect(loaded.value).toBe(true)
    // 重算发生了（effect 被重新调度）；中间态（loading 置位）允许各一次 flush
    expect(snapshots.length).toBeGreaterThan(1)
    expect(snapshots.at(-1)).toEqual([1, true])
    stop()
  })

  it('分区存在后求值过的 computed 随写路径更新（依赖 reactive 分区）', async () => {
    const first = makeRunView({ runId: 'run-a', seq: 1 })
    const second = makeRunView({ runId: 'run-a', seq: 2, status: 'completed' })
    api.session.workflowNextList.mockResolvedValueOnce({ runs: [first] })
    const store = useWorkflowNextStore()
    await store.refresh('s1')

    const runs = store.runsOf('s1')
    expect(runs.value).toEqual([first])

    api.session.workflowNextList.mockResolvedValueOnce({ runs: [second] })
    await store.refresh('s1')
    await nextTick()
    expect(runs.value).toEqual([second])
  })
})
