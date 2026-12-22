/**
 * WorkflowNextQueries 单测：session.workflowNextList 投影透传 + 共享协议面对齐
 * （shared 协议 / core api / core mock 三方均无已删除的 session.workflowNextEvents）。
 *
 * IO 缝注入内存替身——零真文件系统、零定时器。
 */
import { describe, expect, it } from 'vitest'
import { CLIENT_MESSAGE_TYPES } from '@taiji/shared'
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { session as mockSessionApi } from '@taiji/core/transport/mock'
import { WorkflowNextProjection } from '../run-projection.js'
import { WorkflowNextQueries } from '../run-queries.js'
import { InMemoryRunLogStore, RUN_ID_A, RUN_ID_B, standardLog } from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'

function makeQueries(store: InMemoryRunLogStore): WorkflowNextQueries {
  const projection = new WorkflowNextProjection({ io: store })
  return new WorkflowNextQueries({ projection })
}

describe('session.workflowNextList：投影透传', () => {
  it('冷会话首拉自动冷读；多 run 按 createdAt 稳定序；恒带 sessionId', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_B, [...standardLog(RUN_ID_B, SESSION).slice(0, 2)])
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const reply = makeQueries(store).list(SESSION)
    expect(reply.sessionId).toBe(SESSION)
    expect(reply.runs.map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B]) // 同 ts → runId 稳定 tie-break
    expect(reply.runs[0]?.status).toBe('completed')
    expect(reply.runs[1]?.status).toBe('running')
  })

  it('恒成功单臂：单 run 损坏由投影跳过/保留旧态，list 本身不抛', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({
      io: {
        listRunIds: () => [RUN_ID_A, RUN_ID_B],
        readEvents: (sid, runId) => {
          if (runId === RUN_ID_B) throw new Error('corrupt run log')
          return store.readEvents(sid, runId)
        },
      },
    })
    const queries = new WorkflowNextQueries({ projection })
    const reply = queries.list(SESSION)
    expect(reply.runs.map((r) => r.runId)).toEqual([RUN_ID_A])
  })
})

describe('共享协议面对齐（protocol / core api / core mock 三方一致）', () => {
  it('CLIENT_MESSAGE_TYPES 只登记 workflowNextList（已删的 workflowNextEvents 不在内）', () => {
    expect(CLIENT_MESSAGE_TYPES).toContain('session.workflowNextList')
    expect(CLIENT_MESSAGE_TYPES).not.toContain('session.workflowNextEvents')
  })

  it('core api 域与 mock 暴露 workflowNextList / workflowAction，不再暴露 workflowNextEvents', () => {
    expect(typeof sessionApi.workflowNextList).toBe('function')
    expect(typeof mockSessionApi.workflowNextList).toBe('function')
    expect(typeof mockSessionApi.workflowAction).toBe('function')
    expect('workflowNextEvents' in sessionApi).toBe(false)
    expect('workflowNextEvents' in mockSessionApi).toBe(false)
  })

  it('mock 契约：空列表（mock 无投影基建，不伪造 fixture）', async () => {
    await expect(mockSessionApi.workflowNextList(SESSION)).resolves.toEqual({ sessionId: SESSION, runs: [] })
  })

  it('mock workflowAction 接受扩展动词（stop / discard / setModel + model）', async () => {
    await expect(mockSessionApi.workflowAction(SESSION, 'stop', RUN_ID_A)).resolves.toBeUndefined()
    await expect(mockSessionApi.workflowAction(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1' })).resolves.toBeUndefined()
  })
})
