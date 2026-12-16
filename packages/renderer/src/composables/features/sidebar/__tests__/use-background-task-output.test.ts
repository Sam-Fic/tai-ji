/**
 * useBackgroundTasks 输出观测订阅 + 帧边沿分发单测（realtime-file-refresh bashtail 枝 E12 / E15）。
 *
 * mock 型：domain RPC 替身（list / outputWatch / outputUnwatch）；core transport events 走真实模块
 * （dispatchSession 内存分发 → 模块级 per-sid refCount 物理订阅）；ws 连接态受控 ref（重连边沿重放）。
 * 覆盖：
 * - renderer 侧 outputWatch refCount：同 key 多实例首次 subscribe 一次 → 归零才 unwatch；
 *   不同 key 各自发；卸载/重建不重复发起
 * - 帧边沿分发：outputChanged 只带 taskId → 命中 listener；畸形帧丢弃；updated 同时写分区并分发
 *   edge；异 sid 不串；scope 销毁后 listener 移除
 * - 重连边沿重放：unwatch → watch 成对（同 runtime 残留订阅计数归零）
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/features/sidebar/__tests__/use-background-task-output.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { wsStateModuleWithControlledRef } from '@/__tests__/helpers/ws-state-ref-mock'
import { defineComponent, h, ref, nextTick } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import {
  useBackgroundTasks,
  __resetBackgroundTasksForTest,
  type BackgroundTaskFrameEdge,
  type UseBackgroundTasksReturn,
} from '../useBackgroundTasks'
import { __clearSessionCleanupRegistryForTest } from '@/composables/useSessionScopedState'

const apiMock = vi.hoisted(() => ({
  list: vi.fn(),
  outputWatch: vi.fn(),
  outputUnwatch: vi.fn(),
}))
vi.mock('@taiji/core/transport/api/domains/background-task', () => apiMock)

const wsMock = vi.hoisted(() => ({ ref: null as null | { value: string } }))
vi.mock('@taiji/core/transport/ws-client', () =>
  wsStateModuleWithControlledRef('@taiji/core/transport/ws-client', wsMock, 'connected'),
)

const wrappers: VueWrapper[] = []

type HostHandle = {
  sidRef: ReturnType<typeof ref<string | null>>
  tasks: UseBackgroundTasksReturn
  edges: Array<{ sid: string; edge: BackgroundTaskFrameEdge }>
}

function mountHost(initialSid: string | null): HostHandle {
  const sidRef = ref<string | null>(initialSid)
  const edges: Array<{ sid: string; edge: BackgroundTaskFrameEdge }> = []
  const wrapper = mount(
    defineComponent({
      name: 'UseBackgroundTasksHost',
      setup() {
        const tasks = useBackgroundTasks(sidRef)
        tasks.onFrameEdge((sid, edge) => edges.push({ sid, edge }))
        return { tasks }
      },
      render: () => h('div'),
    }),
  )
  wrappers.push(wrapper)
  const tasks = (wrapper.vm as unknown as { tasks?: UseBackgroundTasksReturn }).tasks
  if (!tasks) throw new Error('host 组件未暴露 tasks')
  return { sidRef, tasks, edges }
}

async function settle(): Promise<void> {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

beforeEach(() => {
  apiMock.list.mockReset().mockResolvedValue({ sessionId: 's1', tasks: [], corrupted: false })
  apiMock.outputWatch.mockReset().mockImplementation(async (sessionId: string, taskId: string) => ({
    sessionId,
    taskId,
    watching: true,
  }))
  apiMock.outputUnwatch.mockReset().mockImplementation(async (sessionId: string, taskId: string) => ({
    sessionId,
    taskId,
    watching: false,
  }))
  if (wsMock.ref) wsMock.ref.value = 'connected'
})

afterEach(() => {
  for (const w of wrappers.splice(0)) w.unmount()
  __resetBackgroundTasksForTest()
  __clearSessionCleanupRegistryForTest()
})

describe('useBackgroundTasks outputWatch refCount（renderer 侧记账）', () => {
  it('同 key 多实例：首个 acquire 发一次 outputWatch；归零才发 outputUnwatch', async () => {
    const a = mountHost('s1')
    const b = mountHost('s1')
    await settle()

    a.tasks.acquireOutputWatch('s1', 't1')
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(1)
    expect(apiMock.outputWatch).toHaveBeenCalledWith('s1', 't1')

    // 第二实例同 key：refCount +1，不重复发 RPC
    b.tasks.acquireOutputWatch('s1', 't1')
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(1)

    // 第一实例释放：仍有订阅方 → 不 unwatch
    a.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).not.toHaveBeenCalled()

    // 归零：发 outputUnwatch
    b.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(1)
    expect(apiMock.outputUnwatch).toHaveBeenCalledWith('s1', 't1')

    // 额外释放幂等（不重复发 RPC）
    b.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(1)
  })

  it('不同 key 各自独立（同 sid 两任务 / 异 sid 同 taskId）', async () => {
    const a = mountHost('s1')
    await settle()
    a.tasks.acquireOutputWatch('s1', 't1')
    a.tasks.acquireOutputWatch('s1', 't2')
    a.tasks.acquireOutputWatch('s2', 't1')
    expect(apiMock.outputWatch.mock.calls).toEqual([
      ['s1', 't1'],
      ['s1', 't2'],
      ['s2', 't1'],
    ])
    a.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).toHaveBeenCalledWith('s1', 't1')
    a.tasks.releaseOutputWatch('s1', 't2')
    a.tasks.releaseOutputWatch('s2', 't1')
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(3)
  })

  it('重连边沿重放：对活跃订阅成对发 unwatch → watch（清同进程残留计数）', async () => {
    const a = mountHost('s1')
    await settle()
    a.tasks.acquireOutputWatch('s1', 't1')
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(1)

    // 断连 → 重连（事件边沿；无定时器）
    wsMock.ref!.value = 'disconnected'
    await nextTick()
    wsMock.ref!.value = 'connected'
    await nextTick()
    await settle()

    // 重放顺序：outputUnwatch → outputWatch（同一 key）
    expect(apiMock.outputUnwatch).toHaveBeenCalledWith('s1', 't1')
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(2)
    expect(apiMock.outputWatch).toHaveBeenLastCalledWith('s1', 't1')
    // 本地计数未变（仍 1）：再释放一次即归零
    a.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(2)
  })
})

describe('useBackgroundTasks outputWatch 失败排空（prune wave2 P1-2）', () => {
  it('outputWatch reject 后删条目：同 key 再 acquire 重发 RPC；失败条目 release 不发 unwatch', async () => {
    const a = mountHost('s1')
    await settle()
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    apiMock.outputWatch.mockRejectedValueOnce(new Error('ws not open'))

    a.tasks.acquireOutputWatch('s1', 't1')
    await settle()
    await settle()
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(1)

    // 失败条目已排空：release 无条目可减，不多发 unwatch
    a.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).not.toHaveBeenCalled()

    // 再次 acquire 重发 RPC（而非只 count++）
    a.tasks.acquireOutputWatch('s1', 't1')
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(2)
    await settle()
    a.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(1)
    expect(apiMock.outputUnwatch).toHaveBeenCalledWith('s1', 't1')
    debug.mockRestore()
  })

  it('P5-5 outputWatch 失败 debug 参数压平换行：sid / taskId 含控制字符不伪造独立日志行', async () => {
    const a = mountHost('s1')
    await settle()
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    apiMock.outputWatch.mockRejectedValueOnce(new Error('ws not open'))
    a.tasks.acquireOutputWatch('s1\n[forged-sid]', 't1\n[forged-task]')
    await settle()
    await settle()
    const call = debug.mock.calls.find((c) => String(c[0]).includes('outputWatch failed'))
    expect(call).toBeDefined()
    expect(call![1]).toBe('s1 [forged-sid]')
    expect(call![2]).toBe('t1 [forged-task]')
    debug.mockRestore()
  })
})

describe('useBackgroundTasks 帧边沿分发（outputChanged / updated）', () => {
  it('outputChanged 帧（带 taskId）分发到 listener；updated 帧同时分发 edge 并写分区', async () => {
    const a = mountHost('s1')
    await settle()
    expect(a.edges).toEqual([])

    dispatchSession('s1', {
      type: 'backgroundTask:outputChanged',
      payload: { sessionId: 's1', taskId: 't1' },
    })
    expect(a.edges).toEqual([{ sid: 's1', edge: { kind: 'outputChanged', taskId: 't1' } }])

    dispatchSession('s1', {
      type: 'backgroundTask:updated',
      payload: {
        sessionId: 's1',
        tasks: [
          {
            taskId: 't1',
            pid: 100,
            command: 'echo hi',
            outputFile: '/tmp/t1.log',
            startedAt: 1000,
            state: 'running',
            ownerPiPid: 200,
            sessionId: 's1',
          },
        ],
      },
    })
    await settle()
    expect(a.edges[1]).toEqual({ sid: 's1', edge: { kind: 'updated' } })
    expect(a.tasks.current.value.tasks).toHaveLength(1)
    expect(a.tasks.current.value.tasks[0].taskId).toBe('t1')
  })

  it('畸形 outputChanged 帧（taskId 缺失 / 非字符串）丢弃，不派发', async () => {
    const a = mountHost('s1')
    await settle()
    dispatchSession('s1', { type: 'backgroundTask:outputChanged', payload: { sessionId: 's1' } })
    dispatchSession('s1', { type: 'backgroundTask:outputChanged', payload: { sessionId: 's1', taskId: 42 } })
    expect(a.edges).toEqual([])
  })

  it('帧边沿携带消息所属 sid（与分区写入同范式）；unmount 退订后不再接收帧', async () => {
    const a = mountHost('s1')
    const b = mountHost('s2')
    await settle()
    dispatchSession('s2', {
      type: 'backgroundTask:outputChanged',
      payload: { sessionId: 's2', taskId: 't2' },
    })
    // 模块级 listener 集合与 broadcastListeners 同范式：sid 参数 = 消息所属 session，
    // 消费方按 sid 过滤（面板侧见 BackgroundTaskDetailPanel 异 sid 帧断言）。
    expect(b.edges).toEqual([{ sid: 's2', edge: { kind: 'outputChanged', taskId: 't2' } }])
    expect(a.edges).toEqual([{ sid: 's2', edge: { kind: 'outputChanged', taskId: 't2' } }])

    // b unmount → s2 物理订阅归零 → 后续 s2 帧不再分发（a/b 都不再收到）
    const aCountBefore = a.edges.length
    wrappers.pop()!.unmount()
    dispatchSession('s2', {
      type: 'backgroundTask:outputChanged',
      payload: { sessionId: 's2', taskId: 't2' },
    })
    expect(b.edges).toHaveLength(1)
    expect(a.edges).toHaveLength(aCountBefore)
  })
})

describe('useBackgroundTasks 重连重放多实例去重（CA-2）', () => {
  it('两实例同 flush 触发只重放一次（in-flight 复用）；runtime refCount 与 renderer 记账一致，卸载释放后归零', async () => {
    let runtimeSubscribers = 0
    apiMock.outputWatch.mockImplementation(async (sessionId: string, taskId: string) => {
      runtimeSubscribers += 1
      return { sessionId, taskId, watching: true }
    })
    apiMock.outputUnwatch.mockImplementation(async (sessionId: string, taskId: string) => {
      runtimeSubscribers = Math.max(0, runtimeSubscribers - 1)
      return { sessionId, taskId, watching: runtimeSubscribers > 0 }
    })
    const a = mountHost('s1')
    const b = mountHost('s1')
    await settle()

    a.tasks.acquireOutputWatch('s1', 't1')
    b.tasks.acquireOutputWatch('s1', 't1')
    await settle()
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(1)
    expect(runtimeSubscribers).toBe(1)

    // 断连 → 重连：两实例的 watch(getState()) 在同一 flush 内各调一次 replayOutputWatches
    wsMock.ref!.value = 'disconnected'
    await nextTick()
    wsMock.ref!.value = 'connected'
    await nextTick()
    await settle()
    await settle()

    // 模块级 in-flight 复用：「watch → unwatch → watch」只一次（不双发 unwatch/watch）
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(1)
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(2)
    expect(runtimeSubscribers).toBe(1)

    // 先释放一个实例：renderer 记账 2→1，不发 RPC；runtime watcher 仍活
    a.tasks.releaseOutputWatch('s1', 't1')
    await settle()
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(1)
    expect(runtimeSubscribers).toBe(1)

    // 再释放最后一个订阅者：renderer 归零 → 一次 outputUnwatch → runtime 归零、watcher 关闭
    b.tasks.releaseOutputWatch('s1', 't1')
    await settle()
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(2)
    expect(runtimeSubscribers).toBe(0)
  })
})

describe('useBackgroundTasks outputWatch reply watching=false 处置（CA-9）', () => {
  it('reply watching=false → 清记账（不保留 phantom count）+ warn 一次；release 不多发 unwatch；再 acquire 重发 RPC', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apiMock.outputWatch.mockResolvedValueOnce({ sessionId: 's1', taskId: 't1', watching: false })
    const a = mountHost('s1')
    await settle()

    a.tasks.acquireOutputWatch('s1', 't1')
    await settle()
    await settle()
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('outputWatch declined')
    expect(warn.mock.calls[0]![1]).toBe('s1')
    expect(warn.mock.calls[0]![2]).toBe('t1')

    // 记账已清：release 无条目可减，不发 unwatch
    a.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).not.toHaveBeenCalled()

    // 下一次 acquire（面板边沿重试）重发 RPC
    a.tasks.acquireOutputWatch('s1', 't1')
    expect(apiMock.outputWatch).toHaveBeenCalledTimes(2)
    await settle()
    a.tasks.releaseOutputWatch('s1', 't1')
    expect(apiMock.outputUnwatch).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('watching=false warn 参数压平换行：sid / taskId 含控制字符不伪造独立日志行', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apiMock.outputWatch.mockResolvedValueOnce({ sessionId: 's1\n[forged-sid]', taskId: 't1\n[forged-task]', watching: false })
    const a = mountHost('s1')
    await settle()
    a.tasks.acquireOutputWatch('s1\n[forged-sid]', 't1\n[forged-task]')
    await settle()
    await settle()
    const call = warn.mock.calls.find((c) => String(c[0]).includes('outputWatch declined'))
    expect(call).toBeDefined()
    expect(call![1]).toBe('s1 [forged-sid]')
    expect(call![2]).toBe('t1 [forged-task]')
    warn.mockRestore()
  })
})
