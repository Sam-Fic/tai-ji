/**
 * WorkflowNextQueries 单测（B5/G5-3）：两条拉取 RPC 的 service handler——结构化错误臂
 * 分型（invalid_params / not_found / corrupt_run_log vs 通道 throw）、事件流原样回、
 * list 投影透传；共享协议面对齐断言（shared 协议 / core api / core mock 三方同在）。
 *
 * IO 缝注入内存替身——零真文件系统、零定时器。
 */
import { describe, expect, it } from 'vitest'
import { CLIENT_MESSAGE_TYPES } from '@taiji/shared'
import { RunLogStoreError } from '@zhushanwen/subagent-core/workflow'
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { session as mockSessionApi } from '@taiji/core/transport/mock'
import { WorkflowNextProjection } from '../run-projection.js'
import { WorkflowNextQueries } from '../run-queries.js'
import { InMemoryRunLogStore, RUN_ID_A, RUN_ID_B, standardLog } from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'

/** 成功臂收窄（判别 union 断言辅助；错误臂触达即抛）。 */
function expectEvents(reply: ReturnType<WorkflowNextQueries['events']>): Extract<typeof reply, { events: unknown[] }> {
  if (!('events' in reply)) throw new Error(`expected success arm, got ${JSON.stringify(reply)}`)
  return reply
}

/** 错误臂收窄（判别 union 断言辅助；成功臂触达即抛）。 */
function expectError(reply: ReturnType<WorkflowNextQueries['events']>): Extract<typeof reply, { error: unknown }> {
  if (!('error' in reply)) throw new Error(`expected error arm, got ${JSON.stringify(reply)}`)
  return reply
}

function makeQueries(store: InMemoryRunLogStore): WorkflowNextQueries {
  const projection = new WorkflowNextProjection({ io: store })
  return new WorkflowNextQueries({ projection, readEvents: (sessionId, runId) => store.readEvents(sessionId, runId) })
}

describe('session.workflowNextEvents：runId 白名单与错误分型', () => {
  it('非法 runId（含 wf2- 旧格式）→ 结构化 invalid_params（不触盘）', () => {
    const store = new InMemoryRunLogStore()
    const queries = makeQueries(store)
    for (const runId of ['not-a-run-id', '../escape', 'wf2-legacy-format-id']) {
      const reply = expectError(queries.events(SESSION, runId))
      expect(reply.error.code).toBe('invalid_params')
      expect(reply.runId).toBe(runId)
      expect(reply.sessionId).toBe(SESSION)
    }
    expect(store.readCalls).toBe(0)
  })

  it('run log 不在场 → 结构化 not_found', () => {
    const queries = makeQueries(new InMemoryRunLogStore())
    const reply = expectError(queries.events(SESSION, RUN_ID_A))
    expect(reply.error.code).toBe('not_found')
    expect(reply.error.message).toContain('Recovery')
  })

  it('事件流完整性失败（corrupt 族）→ 结构化 corrupt_run_log', () => {
    const store = new InMemoryRunLogStore()
    const queries = new WorkflowNextQueries({
      projection: new WorkflowNextProjection({ io: store }),
      readEvents: () => {
        throw new RunLogStoreError('seq_gap', 'seq must be strictly +1')
      },
    })
    const reply = expectError(queries.events(SESSION, RUN_ID_A))
    expect(reply.error.code).toBe('corrupt_run_log')
    expect(reply.error.message).toContain('seq_gap')
  })

  it('暂时性 IO 失败（非常规文件 / IO 不可用）→ 通道 throw（error envelope → 重试形态）', () => {
    const store = new InMemoryRunLogStore()
    const queries = new WorkflowNextQueries({
      projection: new WorkflowNextProjection({ io: store }),
      readEvents: () => {
        throw new RunLogStoreError('not_regular_file', 'fifo is not a valid event stream')
      },
    })
    expect(() => queries.events(SESSION, RUN_ID_A)).toThrowError(RunLogStoreError)
  })

  it('正常路径：run log 事件流原样回（全量、无截断、有序）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)
    const reply = expectEvents(makeQueries(store).events(SESSION, RUN_ID_A))
    expect(reply.events).toEqual(events)
    expect(reply.events).toHaveLength(4)
  })
})

describe('session.workflowNextList：投影透传', () => {
  it('冷会话首拉自动重建；多 run 按 createdAt 稳定序；恒带 sessionId', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_B, [...standardLog(RUN_ID_B, SESSION).slice(0, 2)])
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const reply = makeQueries(store).list(SESSION)
    expect(reply.sessionId).toBe(SESSION)
    expect(reply.runs.map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B]) // 同 ts → runId 稳定 tie-break
    expect(reply.runs[0]?.status).toBe('completed')
    expect(reply.runs[1]?.status).toBe('running')
  })
})

describe('共享协议面对齐（protocol / core api / core mock 三方同在）', () => {
  it('CLIENT_MESSAGE_TYPES 登记两条新 RPC（类型 ↔ 清单双向锁死的运行时侧锚）', () => {
    expect(CLIENT_MESSAGE_TYPES).toContain('session.workflowNextList')
    expect(CLIENT_MESSAGE_TYPES).toContain('session.workflowNextEvents')
  })

  it('core api 域与 mock 同构暴露 workflowNextList / workflowNextEvents / workflowAction', () => {
    expect(typeof sessionApi.workflowNextList).toBe('function')
    expect(typeof sessionApi.workflowNextEvents).toBe('function')
    expect(typeof mockSessionApi.workflowNextList).toBe('function')
    expect(typeof mockSessionApi.workflowNextEvents).toBe('function')
    expect(typeof mockSessionApi.workflowAction).toBe('function')
  })

  it('mock 契约：空列表 / 空事件（mock 无投影与 run log 基建，不伪造 fixture）', async () => {
    await expect(mockSessionApi.workflowNextList(SESSION)).resolves.toEqual({ sessionId: SESSION, runs: [] })
    await expect(mockSessionApi.workflowNextEvents(SESSION, RUN_ID_A)).resolves.toEqual({
      sessionId: SESSION,
      runId: RUN_ID_A,
      events: [],
    })
  })

  it('mock workflowAction 接受扩展动词（stop / discard / setModel + model）', async () => {
    await expect(mockSessionApi.workflowAction(SESSION, 'stop', RUN_ID_A)).resolves.toBeUndefined()
    await expect(mockSessionApi.workflowAction(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1' })).resolves.toBeUndefined()
  })
})
