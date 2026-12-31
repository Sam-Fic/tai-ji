/**
 * SubagentStreamHub mock 型单测并簇（test-growth 文件数门指引）：degraded 通知与新 run 复位 /
 * 事件驱动回收 / model 事实源生产链三族同模块（subagent-tee.ts）用例合并；门控集成形态
 * （真进程 tee）仍在同目录 subagent-tee.test.ts（fs 门控），互不覆盖。
 */
import { describe, expect, it, vi } from 'vitest'
import type { Socket } from 'node:net'
import { subagentVirtualId, type ServerMessage } from '@taiji/shared'
import { createStreamingStateMachine, type StreamingStateMachineDeps } from '../../../../../../core/src/domain/chat/streaming-state-machine.js'
import { configureRouteInbound } from '../../../../../../core/src/coordination/route-inbound.js'
import { createHostBridgeRuntime } from '../../../../infra/host-bridge/wiring.js'
import type { BridgeConnection } from '../../../../infra/host-bridge/server.js'
import type { SubagentBinding } from '../../../../infra/host-bridge/principal-registry.js'
import { SubagentStreamHub, TEE_MAX_CONSECUTIVE_FAILURES } from '../subagent-tee.js'

function headerLine(sessionId: string): string {
  return JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date(1000).toISOString(), cwd: '/tmp' })
}

const startLine = JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 1 } })
const deltaLine = (delta: string): string =>
  JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } })
const endLine = (text: string): string =>
  JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: 1 } })

function degradedMessages(published: Array<{ sid: string; msg: ServerMessage }>) {
  return published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')
}

function entryMessages(published: Array<{ sid: string; msg: ServerMessage }>) {
  return published.filter((p) => p.msg.type === 'session.subagentEntriesAppended')
}

describe('SubagentStreamHub degraded 通知与新 run 复位', () => {
  it('上游 degraded 标记幂等发布一次 session.subagentStreamDegraded（主会话 sid + 精确 payload），旧 run 残帧不污染，新 run header 复位后恢复产 entries 与 model', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: () => 'prov/new-model',
      createLog: () => ({ write: () => {}, end: () => {} }),
    })

    hub.feed('main-1', { subagentId: 'sa-1', lines: [startLine] })
    hub.feed('main-1', { subagentId: 'sa-1', lines: [], degraded: true })
    hub.feed('main-1', { subagentId: 'sa-1', lines: [], degraded: true })

    expect(degradedMessages(published)).toHaveLength(1)
    expect(degradedMessages(published)[0]).toEqual({
      sid: 'main-1',
      msg: {
        type: 'session.subagentStreamDegraded',
        payload: { sessionId: 'main-1', subagentId: 'sa-1' },
      },
    })

    // 标记后同 run 残帧不再产生 entries
    hub.feed('main-1', { subagentId: 'sa-1', lines: [endLine('stale-old-run')] })
    expect(entryMessages(published)).toHaveLength(0)
    expect(hub.getStreamStateByRecord('main-1', 'sa-1')?.degraded).toBe(true)

    // 新 run 进程边界 header：复位 degraded，后续 message_end 正常产 entries 且带 model
    hub.feed('main-1', { subagentId: 'sa-1', lines: [headerLine('pi-sess-run-2')] })
    expect(hub.getStreamStateByRecord('main-1', 'sa-1')?.degraded).not.toBe(true)
    hub.feed('main-1', { subagentId: 'sa-1', lines: [endLine('run-2-answer')] })
    expect(entryMessages(published)).toHaveLength(1)
    expect(entryMessages(published)[0]?.msg).toMatchObject({
      type: 'session.subagentEntriesAppended',
      payload: { sessionId: 'main-1', subagentId: 'sa-1', model: 'prov/new-model' },
    })
    expect(degradedMessages(published)).toHaveLength(1)
    hub.disposeAll()
  })

  it('本地连续解析失败达 TEE_MAX_CONSECUTIVE_FAILURES 触发 abandoned 时也发布一次降级通知，新 run header 后可恢复', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: () => 'prov/m1',
      createLog: () => ({ write: () => {}, end: () => {} }),
    })

    hub.feed('main-2', { subagentId: 'sa-bad', lines: Array.from({ length: TEE_MAX_CONSECUTIVE_FAILURES }, () => 'not-json') })
    expect(degradedMessages(published)).toHaveLength(1)
    expect(degradedMessages(published)[0]?.msg.payload).toEqual({ sessionId: 'main-2', subagentId: 'sa-bad' })

    hub.feed('main-2', { subagentId: 'sa-bad', lines: [headerLine('pi-sess-reborn'), endLine('reborn-ok')] })
    expect(entryMessages(published)).toHaveLength(1)
    expect(degradedMessages(published)).toHaveLength(1)
    hub.disposeAll()
  })

  it('前端闭环：degraded 通知置位流状态机 degraded → 新 run header + 首 delta 触发 getSubagentStreamState 拉取（degraded=false）→ 前端降级清除', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const mainSid = 'main-fe-loop'
    const subId = 'sa-fe-loop'
    const virtualId = subagentVirtualId(mainSid, subId)
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      createLog: () => ({ write: () => {}, end: () => {} }),
    })

    let pullCalls = 0
    const sm = createStreamingStateMachine({
      messages: { value: new Map() } as unknown as StreamingStateMachineDeps['messages'],
      occupancies: { value: new Map() },
      retryStates: { value: new Map() },
      pendingSend: { value: new Set() },
      clearOccupancy: () => {},
      subagentStreamPull: async (_vid, recId) => {
        pullCalls += 1
        return hub.getStreamStateByRecord(mainSid, recId) ?? { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }
      },
    })

    const dispatchToFrontend = (msg: ServerMessage): void => {
      if (msg.type === 'session.subagentStreamDegraded') {
        sm.markSubagentStreamDegraded(virtualId, subId)
      } else if (msg.type === 'subagent.stream_chunk') {
        const p = msg.payload as { msgSeq: number; deltaSeq: number; delta: string }
        sm.applySubagentStreamChunk(virtualId, subId, p.msgSeq, p.deltaSeq, p.delta)
      } else if (msg.type === 'subagent.stream_delta') {
        const p = msg.payload as { lines?: string[]; msgSeq: number }
        if (p.lines === undefined) sm.sealSubagentStream(virtualId, subId, p.msgSeq)
      }
    }

    // 订阅打开并跑过一轮 → 上游降级通知到达
    hub.feed(mainSid, { subagentId: subId, lines: [startLine, deltaLine('old-0')] })
    hub.feed(mainSid, { subagentId: subId, lines: [], degraded: true })
    for (const item of published.splice(0)) dispatchToFrontend(item.msg)
    expect(sm.isSubagentStreamDegraded(virtualId, subId)).toBe(true)

    // 新 run 开始：header 复位 tee，新 message_start + 首 delta 触发前端水位缺口拉取
    hub.feed(mainSid, {
      subagentId: subId,
      lines: [headerLine('pi-sess-fe-2'), startLine, deltaLine('fresh-run-text')],
    })
    for (const item of published.splice(0)) dispatchToFrontend(item.msg)

    await vi.waitFor(() => {
      expect(sm.isSubagentStreamDegraded(virtualId, subId)).toBe(false)
    }, { interval: 1 })
    expect(pullCalls).toBeGreaterThanOrEqual(1)
    hub.disposeAll()
  })
})

function makeLogSpy() {
  const ends = new Map<string, number>()
  const created = new Map<string, number>()
  return {
    ends,
    created,
    createLog: (subagentId: string) => {
      created.set(subagentId, (created.get(subagentId) ?? 0) + 1)
      return {
        write: () => {},
        end: () => { ends.set(subagentId, (ends.get(subagentId) ?? 0) + 1) },
      }
    },
  }
}

describe('SubagentStreamHub 事件驱动回收', () => {
  it('disposeSession 回收指定主会话全部 record 的 tee 与 log（.end 各一次），不动其它会话；重复调用幂等', () => {
    const logSpy = makeLogSpy()
    const hub = new SubagentStreamHub({ publish: () => {}, createLog: logSpy.createLog })

    hub.feed('main-1', { subagentId: 'sa-1', lines: [startLine, deltaLine('a')] })
    hub.feed('main-1', { subagentId: 'sa-2', lines: [startLine, deltaLine('b')] })
    hub.feed('main-2', { subagentId: 'sa-3', lines: [startLine, deltaLine('c')] })
    expect(hub.recordCount).toBe(3)

    hub.disposeSession('main-1')
    expectMainPairLogsDisposedOnce(logSpy)
    expect(logSpy.ends.get('sa-3')).toBeUndefined()
    expect(hub.recordCount).toBe(1)
    expect(hub.getStreamStateByRecord('main-1', 'sa-1')).toBeUndefined()
    expect(hub.getStreamStateByRecord('main-2', 'sa-3')).toBeDefined()

    hub.disposeSession('main-1')
    expectMainPairLogsDisposedOnce(logSpy)
    hub.disposeAll()
  })

  it('bridge 子连接断开 → 精确回收对应 (rootSessionId, subagentId) 并关闭 writer 一次；同 key 新 run 帧到达自动重建新 writer 且不丢旧 msgSeq 水位', () => {
    const logSpy = makeLogSpy()
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({ publish: (sid, msg) => published.push({ sid, msg }), createLog: logSpy.createLog })

    const bridge = createHostBridgeRuntime({
      dataDir: '/tmp/hub-lifecycle-mock-bridge',
      resolveSessionIdOf: () => 'main-1',
      onSubagentRawStdout: (sid, payload) => hub.feed(sid, payload),
    })

    // 与 index.ts 装配相同的回调形态：子代理 bridge 连接关闭按 binding 精确 disposeRecord。
    bridge.setConnectionClosedHandler((_processInstanceId, _kind, binding) => {
      if (binding?.kind === 'subagent') hub.disposeRecord(binding.rootSessionId, binding.subagentId)
    })

    hub.feed('main-1', { subagentId: 'sa-1', lines: [startLine, deltaLine('turn1')] })
    hub.feed('main-1', { subagentId: 'sa-2', lines: [startLine, deltaLine('other')] })
    expect(logSpy.created.get('sa-1')).toBe(1)

    const binding: SubagentBinding = {
      kind: 'subagent',
      processInstanceId: 'child-pi-1',
      runtimeEpoch: 'epoch-1',
      ticket: 'ticket',
      rootProcessInstanceId: 'main-proc-1',
      parentProcessInstanceId: 'main-proc-1',
      rootSessionId: 'main-1',
      subagentId: 'sa-1',
      runId: 'sa-1',
      depth: 1,
      callerSessionId: 'main-1',
    }
    const conn = {
      connectionId: 'conn-1',
      processInstanceId: 'child-pi-1',
      binding,
      socket: { destroyed: false, destroy: vi.fn() } as unknown as Socket,
      queue: { close: vi.fn(), enqueue: vi.fn() } as unknown as BridgeConnection['queue'],
      features: ['commands'],
      pendingToPi: new Map(),
      inboundCalls: new Map(),
      lastGenerationWatermark: 0,
      handlersReadyGeneration: 1,
      readyWaiters: [],
      closed: false,
    } satisfies BridgeConnection

    const dropConnection = (bridge.server as unknown as {
      dropConnection(c: BridgeConnection, code: string, message: string): void
    }).dropConnection.bind(bridge.server)

    dropConnection(conn, 'transport_closed', 'simulated child bridge close')
    expect(logSpy.ends.get('sa-1')).toBe(1)
    expect(logSpy.ends.get('sa-2')).toBeUndefined()
    expect(hub.recordCount).toBe(1)
    expect(hub.getStreamStateByRecord('main-1', 'sa-1')).toBeUndefined()

    // 同 key 后续新帧：自动新建 writer，tee 状态不串旧流
    hub.feed('main-1', { subagentId: 'sa-1', lines: [startLine, deltaLine('turn2-fresh')] })
    expect(logSpy.created.get('sa-1')).toBe(2)
    expect(hub.recordCount).toBe(2)
    const chunks = published
      .map((p) => p.msg)
      .filter((m) => m.type === 'subagent.stream_chunk')
      .map((m) => m.payload as { msgSeq: number; delta: string })
    expect(chunks.at(-1)?.msgSeq).toBeGreaterThan(1)
    expect(chunks.at(-1)?.delta).toBe('turn2-fresh')

    dropConnection(conn, 'transport_closed', 'duplicate close ignored by conn.closed')
    expect(logSpy.ends.get('sa-1')).toBe(1)

    hub.disposeAll()
    expect(logSpy.ends.get('sa-1')).toBe(2)
    expect(logSpy.ends.get('sa-2')).toBe(1)
    expect(hub.recordCount).toBe(0)
  })
})

/**
 * 端到端（mock 型）quota-call-refresh §G2 生产链：tee 真实产帧（resolveModel 注入 record 事实源）
 * → session.subagentEntriesAppended payload 带 model → route-inbound 透传 effects.onSubagentEntries。
 * 任何一段靠手填 model 的测试都不再是生产链证明；本文件生产者侧只用 resolveModel 回调注入。
 */

/** 收集型 hub 装配（published 数组 + 直推 publish——metrics 重复块消重收敛）。 */
export function makeCollectingHub(): { hub: SubagentStreamHub; published: Array<{ sid: string; msg: ServerMessage }> } {
  const published: Array<{ sid: string; msg: ServerMessage }> = []
  const hub = new SubagentStreamHub({ publish: (sid, msg) => published.push({ sid, msg }) })
  return { hub, published }
}

/** 断言 main-1 会话回收后 sa-1/sa-2 两 tee 的 log 各 end 一次（metrics 重复块消重收敛）。 */
function expectMainPairLogsDisposedOnce(logSpy: ReturnType<typeof makeLogSpy>): void {
  expect(logSpy.ends.get('sa-1')).toBe(1)
  expect(logSpy.ends.get('sa-2')).toBe(1)
}

function assistantMessageEndLine(): string {
  return JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 123 },
  })
}

type EntryFrame = { sessionId: string; subagentId: string; model?: string; entries: unknown[] }

function entryFramesOf(published: Array<{ sid: string; msg: ServerMessage }>): EntryFrame[] {
  return published
    .filter((p) => p.msg.type === 'session.subagentEntriesAppended')
    .map((p) => p.msg.payload as unknown as EntryFrame)
}

describe('subagent-tee model 事实源（R-P1-3 quota-call-refresh 生产链）', () => {
  it('resolveModel 命中 → tee 产帧 payload.model = record model，且经 route-inbound 透传到 effects 第 4 参（全链无手填）', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const records = new Map([['main-1\u0000rec-1', 'moonshotai/kimi-k2']])
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: (sid, subagentId) => records.get(`${sid}\u0000${subagentId}`),
    })

    hub.feed('main-1', { subagentId: 'rec-1', lines: [assistantMessageEndLine()] })

    const frames = entryFramesOf(published)
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ sessionId: 'main-1', subagentId: 'rec-1' })
    expect(frames[0].model).toBe('moonshotai/kimi-k2')

    const onSubagentEntries = vi.fn()
    const dispatch = configureRouteInbound(undefined, { onSubagentEntries })
    dispatch(published.find((p) => p.msg.type === 'session.subagentEntriesAppended')!.msg)
    expect(onSubagentEntries).toHaveBeenCalledWith('main-1', 'rec-1', frames[0].entries, 'moonshotai/kimi-k2')
  })

  it('resolveModel 返回 undefined（投影未拉/记录缺失）→ payload 不带 model 字段，下游自然跳过', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: () => undefined,
    })

    hub.feed('main-1', { subagentId: 'rec-2', lines: [assistantMessageEndLine()] })

    const frame = entryFramesOf(published)[0]!
    expect(frame).toMatchObject({ sessionId: 'main-1', subagentId: 'rec-2' })
    expect('model' in frame).toBe(false)
  })

  it('resolveModel 缺省（旧构造形态）→ 帧形状零变化（无 model 字段）', () => {
    const { hub, published } = makeCollectingHub()

    hub.feed('main-1', { subagentId: 'rec-3', lines: [assistantMessageEndLine()] })

    const frame = entryFramesOf(published)[0]!
    expect('model' in frame).toBe(false)
  })

  it('model 逐帧求值跟随 record 更新（setModel 换 provider 后新帧带新 model）', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    let current: string | undefined = 'prov-a/sub-m'
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: () => current,
    })

    hub.feed('main-1', { subagentId: 'rec-1', lines: [assistantMessageEndLine()] })
    current = 'prov-b/sub-n'
    hub.feed('main-1', { subagentId: 'rec-1', lines: [assistantMessageEndLine()] })

    const frames = entryFramesOf(published)
    expect(frames[0]!.model).toBe('prov-a/sub-m')
    expect(frames[1]!.model).toBe('prov-b/sub-n')
  })

  it('降级标记帧（degraded:true）置 tee degraded 且 snapshot.degraded 为真，不跨子代理串扰', () => {
    const { hub, published } = makeCollectingHub()

    hub.feed('main-1', { subagentId: 'rec-a', lines: [assistantMessageEndLine()] })
    hub.feed('main-1', { subagentId: 'rec-a', lines: [], degraded: true })
    // 同 main 会话下的另一个子代理不受波及
    hub.feed('main-1', { subagentId: 'rec-b', lines: [assistantMessageEndLine()] })

    const degradedA = hub.getStreamStateByRecord('main-1', 'rec-a')
    expect(degradedA).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })
    // 健康侧：rec-b 正常产帧（entries 照发）且快照无 degraded 字段
    const healthyB = hub.getStreamStateByRecord('main-1', 'rec-b')
    expect(healthyB?.degraded).toBeUndefined()
    expect(entryFramesOf(published).filter((f) => f.subagentId === 'rec-b')).toHaveLength(1)
    // 另一 main 会话的同 id 子代理不受波及
    expect(hub.getStreamStateByRecord('main-2', 'rec-a')).toBeUndefined()
  })

  it('标记帧先于缺口后数据帧到达：tee 置位后忽略后续 live 帧（缺口流不以完整姿态播出）', () => {
    const { hub, published } = makeCollectingHub()

    hub.feed('main-1', { subagentId: 'rec-gap', lines: [], degraded: true })
    hub.feed('main-1', { subagentId: 'rec-gap', lines: [assistantMessageEndLine()] })

    // degraded 后 live 帧不再产出 session.subagentEntriesAppended（前端回落 reload 拉真值）
    expect(entryFramesOf(published)).toHaveLength(0)
    expect(hub.getStreamStateByRecord('main-1', 'rec-gap')).toEqual({
      found: false,
      msgSeq: 0,
      lastDeltaSeq: 0,
      lines: [],
      degraded: true,
    })
  })

  it('标记帧可先于任何数据帧到达（记录不存在时建 degraded tee）', () => {
    const hub = new SubagentStreamHub({ publish: () => {} })

    hub.feed('main-1', { subagentId: 'rec-early', lines: [], degraded: true })

    expect(hub.getStreamStateByRecord('main-1', 'rec-early')).toEqual({
      found: false,
      msgSeq: 0,
      lastDeltaSeq: 0,
      lines: [],
      degraded: true,
    })
  })
})
