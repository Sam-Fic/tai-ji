import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  _resetBackgroundTaskQueryForTest,
  BACKGROUND_TASK_QUERY_SLOT_KEY,
  getActiveBackgroundTaskQuery,
  setActiveBackgroundTaskQuery,
  type ActiveBackgroundTaskQuery,
} from './index'

function makeQuery(taskIds: string[]): ActiveBackgroundTaskQuery {
  return {
    listActiveBackgroundTasks: () =>
      taskIds.map((taskId) => ({ taskId, state: 'running' as const })),
    countActiveBackgroundTasks: () => taskIds.length,
  }
}

describe('background-task-query-slot — 进程级槽语义（C-ext-06 形态）', () => {
  beforeEach(() => {
    _resetBackgroundTaskQueryForTest()
  })
  afterEach(() => {
    _resetBackgroundTaskQueryForTest()
  })

  it('缺席语义：未装配时 getActiveBackgroundTaskQuery 返回 undefined', () => {
    expect(getActiveBackgroundTaskQuery()).toBeUndefined()
  })

  it('槽键是 Symbol.for 形态（字符串键稳定，跨 jiti 多实例同槽）', () => {
    expect(BACKGROUND_TASK_QUERY_SLOT_KEY).toBe(
      Symbol.for('@zhushanwen/extension-protocol.backgroundTaskQuery'),
    )
    expect(typeof BACKGROUND_TASK_QUERY_SLOT_KEY).toBe('symbol')
  })

  it('set 后 get 返回同一实现引用', () => {
    const query = makeQuery(['bt-1'])
    setActiveBackgroundTaskQuery(query)
    expect(getActiveBackgroundTaskQuery()).toBe(query)
  })

  it('重复 set 同槽覆盖（幂等重挂，session 替换重 load 形态）', () => {
    const first = makeQuery(['bt-1'])
    const second = makeQuery(['bt-2', 'bt-3'])
    setActiveBackgroundTaskQuery(first)
    setActiveBackgroundTaskQuery(second)
    expect(getActiveBackgroundTaskQuery()).toBe(second)
    expect(getActiveBackgroundTaskQuery()?.countActiveBackgroundTasks()).toBe(2)
  })

  it('查询结果只含 taskId/state 只读投影（无写路径暴露）', () => {
    setActiveBackgroundTaskQuery(makeQuery(['bt-1', 'bt-2']))
    const list = getActiveBackgroundTaskQuery()!.listActiveBackgroundTasks()
    expect(list).toEqual([
      { taskId: 'bt-1', state: 'running' },
      { taskId: 'bt-2', state: 'running' },
    ])
    // 接口面只有两个查询方法——结构性无写路径
    const query = getActiveBackgroundTaskQuery()!
    expect(Object.keys(query).sort()).toEqual(
      ['countActiveBackgroundTasks', 'listActiveBackgroundTasks'].sort(),
    )
  })

  it('reset 清槽回到缺席态（测试隔离通道）', () => {
    setActiveBackgroundTaskQuery(makeQuery(['bt-1']))
    expect(getActiveBackgroundTaskQuery()).not.toBeUndefined()
    _resetBackgroundTaskQueryForTest()
    expect(getActiveBackgroundTaskQuery()).toBeUndefined()
  })
})
