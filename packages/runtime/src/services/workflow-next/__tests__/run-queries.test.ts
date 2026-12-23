/**
 * WorkflowNextQueries 单测：session.workflowNextList 投影透传 + 共享协议面对齐
 * （shared 协议 / core api / core mock 三方均无已删除的 session.workflowNextEvents）。
 *
 * IO 缝注入内存替身——零真文件系统、零定时器。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLIENT_MESSAGE_TYPES, type ClientMessage } from '@taiji/shared'
import type { WebSocket as WsType } from 'ws'
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { session as mockSessionApi } from '@taiji/core/transport/mock'
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js'
import { WorkflowNextControl } from '../control.js'
import { setWorkflowNextServices } from '../event-ingestion.js'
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

describe('session.workflowNextList handler：sessionId 前置校验', () => {
  afterEach(() => {
    setWorkflowNextServices(null)
    vi.restoreAllMocks()
  })

  it('非法 sessionId（路径穿越/含分隔符冒号空格/空串/非字符串）→ invalid_params error envelope，不调 queries.list、不建投影分区', async () => {
    const store = new InMemoryRunLogStore()
    store.seed('../escape', RUN_ID_A, standardLog(RUN_ID_A, '../escape')) // 即便磁盘路径存在也不读
    const projection = new WorkflowNextProjection({ io: store })
    const queries = new WorkflowNextQueries({ projection })
    const listSpy = vi.spyOn(queries, 'list')
    setWorkflowNextServices({
      projection,
      queries,
      control: new WorkflowNextControl({ getClient: () => undefined }),
      publish: () => {},
    })

    const sendError = vi.fn()
    const reply = vi.fn()
    const ctx = { sendError, reply } as unknown as SessionHandlerContext
    const handler = new SessionMessageHandler(ctx)
    const invalidIds: unknown[] = ['../escape', 'a/b', 'btw:abc', 'bad id', '', 'trail.', 42, null]
    for (const [i, badId] of invalidIds.entries()) {
      await handler.handleSessionMessage(
        { type: 'session.workflowNextList', id: `req-${i}`, payload: { sessionId: badId } } as unknown as ClientMessage,
        {} as WsType,
      )
    }

    expect(sendError).toHaveBeenCalledTimes(invalidIds.length)
    for (const call of sendError.mock.calls) {
      expect(call[1]).toBe('invalid_params')
    }
    expect(reply).not.toHaveBeenCalled()
    expect(listSpy).not.toHaveBeenCalled()
    expect((projection as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0)
  })

  it('合法 sessionId 正常透传 queries.list 并回 session.workflowNextList', async () => {
    const sid = 'sess-valid-list'
    const store = new InMemoryRunLogStore()
    store.seed(sid, RUN_ID_A, standardLog(RUN_ID_A, sid))
    const projection = new WorkflowNextProjection({ io: store })
    const queries = new WorkflowNextQueries({ projection })
    setWorkflowNextServices({
      projection,
      queries,
      control: new WorkflowNextControl({ getClient: () => undefined }),
      publish: () => {},
    })
    const reply = vi.fn()
    const sendError = vi.fn()
    const handler = new SessionMessageHandler({ sendError, reply } as unknown as SessionHandlerContext)

    await handler.handleSessionMessage(
      { type: 'session.workflowNextList', id: 'req-ok', payload: { sessionId: sid } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(sendError).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]?.[2]).toBe('session.workflowNextList')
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
