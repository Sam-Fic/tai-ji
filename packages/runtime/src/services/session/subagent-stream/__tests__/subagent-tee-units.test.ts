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
import { SubagentStreamHub, TEE_MAX_CONSECUTIVE_FAILURES } from '../../../../infra/pi/subagent-tee.js'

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

describe('SubagentStreamHub 上游丢批 → resync 收敛（subagent-live-stream-resync）', () => {
  function resyncMessages(published: Array<{ sid: string; msg: ServerMessage }>) {
    return published.filter((p) => p.msg.type === 'session.subagentStreamResync')
  }

  it('degraded 标记帧 → 发 session.subagentStreamResync（不发 degraded）；快照 found:false 不吐半截缓冲；下一个 assistant message_start 恢复 live（msgSeq 接续）并在边界补发第二条 resync 帧', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: () => 'prov/fallback-model',
      createLog: () => ({ write: () => {}, end: () => {} }),
    })

    hub.feed('main-1', { subagentId: 'sa-1', mainSessionId: 'main-1', lines: [startLine, deltaLine('partial')], model: 'prov/verified-m' })
    expect(hub.getStreamStateByRecord('main-1', 'sa-1')).toMatchObject({ found: true, msgSeq: 1, lines: ['partial'] })
    // 发送侧标记帧（lines 恒空，sticky 位保证送达）；重复标记帧幂等——只重申 resync，不叠帧
    hub.feed('main-1', { subagentId: 'sa-1', mainSessionId: 'main-1', lines: [], degraded: true })
    hub.feed('main-1', { subagentId: 'sa-1', mainSessionId: 'main-1', lines: [], degraded: true })

    expect(degradedMessages(published)).toHaveLength(0)
    expect(resyncMessages(published)).toHaveLength(2)
    expect(resyncMessages(published)[0]).toEqual({
      sid: 'main-1',
      msg: {
        type: 'session.subagentStreamResync',
        payload: { sessionId: 'main-1', subagentId: 'sa-1', gapFromSeq: 0, gapToSeq: 0 },
      },
    })
    // resyncing 期：inFlight 复位 → found:false，不把缺口半截缓冲当完整快照回放
    expect(hub.getStreamStateByRecord('main-1', 'sa-1')).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    // 洞后残帧（缺口旧消息的 delta / end）：resyncing 态跳过——但 assistant message_end 是退出边界
    // （自包含 entry）：消费本 entry 入 live + 补发第二条 resync 帧让前端在落盘后重拉
    hub.feed('main-1', { subagentId: 'sa-1', mainSessionId: 'main-1', lines: [deltaLine('stale-delta')] })
    expect(entryMessages(published)).toHaveLength(0)
    expect(resyncMessages(published)).toHaveLength(2)
    hub.feed('main-1', { subagentId: 'sa-1', mainSessionId: 'main-1', lines: [endLine('partial')] })
    expect(entryMessages(published)).toHaveLength(1)
    expect(resyncMessages(published)).toHaveLength(3)
    expect(resyncMessages(published)[2]?.msg.payload).toEqual({ sessionId: 'main-1', subagentId: 'sa-1', gapFromSeq: 0, gapToSeq: 0 })

    // 已退出 resyncing：下一条 assistant message_start 正常消费（msgSeq 从保留值接续）→ chunk 照发
    hub.feed('main-1', { subagentId: 'sa-1', mainSessionId: 'main-1', lines: [startLine, deltaLine('run-2-answer'), endLine('run-2-answer')] })
    expect(entryMessages(published)).toHaveLength(2)
    expect(entryMessages(published)[1]?.msg).toMatchObject({
      type: 'session.subagentEntriesAppended',
      payload: { sessionId: 'main-1', subagentId: 'sa-1', model: 'prov/verified-m' },
    })
    const newChunks = published
      .map((p) => p.msg)
      .filter((m) => m.type === 'subagent.stream_chunk')
      .map((m) => m.payload as { msgSeq: number; deltaSeq: number; delta: string })
    expect(newChunks).toEqual([
      { sessionId: subagentVirtualId('main-1', 'sa-1'), subagentId: 'sa-1', msgSeq: 1, deltaSeq: 0, delta: 'partial' },
      { sessionId: subagentVirtualId('main-1', 'sa-1'), subagentId: 'sa-1', msgSeq: 2, deltaSeq: 0, delta: 'run-2-answer' },
    ])
    expect(resyncMessages(published)).toHaveLength(3)
    expect(hub.getStreamStateByRecord('main-1', 'sa-1')).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    hub.disposeAll()
  })

  it('标记帧到达时正在 message_start 行（同批）：message_start 即复位边界——退出 resyncing 消费本行，边界再发一条 resync 帧', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({ publish: (sid, msg) => published.push({ sid, msg }), createLog: () => ({ write: () => {}, end: () => {} }) })
    hub.feed('main-1', { subagentId: 'sa-b', lines: [startLine, deltaLine('a')] })
    hub.feed('main-1', { subagentId: 'sa-b', lines: [], degraded: true })
    hub.feed('main-1', { subagentId: 'sa-b', lines: [startLine, deltaLine('b')] })
    // 标记帧 1 条 + message_start 边界补发 1 条 = 2 条；洞后 delta 照常产 chunk
    expect(resyncMessages(published)).toHaveLength(2)
    const chunks = published.filter((p) => p.msg.type === 'subagent.stream_chunk').map((p) => p.msg.payload as { msgSeq: number; deltaSeq: number; delta: string })
    expect(chunks.map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([[1, 0, 'a'], [2, 0, 'b']])
    expect(hub.getStreamStateByRecord('main-1', 'sa-b')).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: 0, lines: ['b'] })
    hub.disposeAll()
  })

  it('resyncing 期无 message 边界直接 run 收尾（turn_end / agent_end）→ 强制退出 resync 并补发 resync 帧；下一轮 message_start 正常恢复', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({ publish: (sid, msg) => published.push({ sid, msg }), createLog: () => ({ write: () => {}, end: () => {} }) })
    hub.feed('main-1', { subagentId: 'sa-c', lines: [startLine, deltaLine('half')] })
    hub.feed('main-1', { subagentId: 'sa-c', lines: [], degraded: true })
    hub.feed('main-1', { subagentId: 'sa-c', lines: [JSON.stringify({ type: 'turn_end' })] })
    expect(resyncMessages(published)).toHaveLength(2)
    hub.feed('main-1', { subagentId: 'sa-c', lines: [JSON.stringify({ type: 'agent_end' })] })
    hub.feed('main-1', { subagentId: 'sa-c', lines: [startLine, deltaLine('next-run')] })
    expect(resyncMessages(published)).toHaveLength(2)
    expect(hub.getStreamStateByRecord('main-1', 'sa-c')).toEqual({ found: true, msgSeq: 2, lastDeltaSeq: 0, lines: ['next-run'] })
    hub.disposeAll()
  })

  it('标记帧先于任何数据帧到达（记录不存在时建 tee）：仍发 resync 帧，首条 assistant message_start 即边界恢复', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({ publish: (sid, msg) => published.push({ sid, msg }), createLog: () => ({ write: () => {}, end: () => {} }) })
    hub.feed('main-1', { subagentId: 'rec-early', lines: [], degraded: true })
    expect(resyncMessages(published)).toHaveLength(1)
    expect(hub.getStreamStateByRecord('main-1', 'rec-early')).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    hub.feed('main-1', { subagentId: 'rec-early', lines: [endLine('self-contained')] })
    expect(resyncMessages(published)).toHaveLength(2)
    expect(entryMessages(published)).toHaveLength(1)
    hub.disposeAll()
  })

  it('本地连续解析失败达 TEE_MAX_CONSECUTIVE_FAILURES 触发 abandoned → 发一次 session.subagentStreamDegraded（快照 degraded:true）；放弃后遇标记帧不发 resync（死流不驱动重拉）；assistant message_start 自愈', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: () => 'prov/m1',
      createLog: () => ({ write: () => {}, end: () => {} }),
    })

    hub.feed('main-2', { subagentId: 'sa-bad', lines: Array.from({ length: TEE_MAX_CONSECUTIVE_FAILURES }, () => 'not-json') })
    expect(degradedMessages(published)).toHaveLength(1)
    expect(degradedMessages(published)[0]?.msg.payload).toEqual({ sessionId: 'main-2', subagentId: 'sa-bad' })
    expect(hub.getStreamStateByRecord('main-2', 'sa-bad')).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })

    hub.feed('main-2', { subagentId: 'sa-bad', lines: [], degraded: true })
    expect(resyncMessages(published)).toHaveLength(0)
    hub.feed('main-2', { subagentId: 'sa-bad', lines: [endLine('stale-before-boundary')] })
    expect(entryMessages(published)).toHaveLength(0)

    hub.feed('main-2', { subagentId: 'sa-bad', lines: [endLine('stale-before-boundary'), startLine, endLine('reborn-ok')] })
    expect(entryMessages(published)).toHaveLength(1)
    expect(hub.getStreamStateByRecord('main-2', 'sa-bad')?.degraded).toBeUndefined()
    expect(degradedMessages(published)).toHaveLength(1)
    hub.disposeAll()
  })

  it('前端闭环：resync 帧经 core 状态机清中间态 + 重拉历史（subagentHistoryResync）；resyncing 期拉取响应 found:false 不复活打字机', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const mainSid = 'main-fe-loop'
    const subId = 'sa-fe-loop'
    const virtualId = subagentVirtualId(mainSid, subId)
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      createLog: () => ({ write: () => {}, end: () => {} }),
    })

    let pullCalls = 0
    let historyResyncs = 0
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
      subagentHistoryResync: async () => {
        historyResyncs += 1
      },
    })

    const dispatchToFrontend = (msg: ServerMessage): void => {
      if (msg.type === 'session.subagentStreamResync') {
        sm.resyncSubagentStream(virtualId, subId)
      } else if (msg.type === 'subagent.stream_chunk') {
        const p = msg.payload as { msgSeq: number; deltaSeq: number; delta: string }
        sm.applySubagentStreamChunk(virtualId, subId, p.msgSeq, p.deltaSeq, p.delta)
      } else if (msg.type === 'subagent.stream_delta') {
        const p = msg.payload as { lines?: string[]; msgSeq: number }
        if (p.lines === undefined) sm.sealSubagentStream(virtualId, subId, p.msgSeq)
      }
    }

    hub.feed(mainSid, { subagentId: subId, lines: [startLine, deltaLine('old-0')] })
    hub.feed(mainSid, { subagentId: subId, lines: [], degraded: true })
    for (const item of published.splice(0)) dispatchToFrontend(item.msg)
    // 首次 resync 帧触发一次历史重拉（在途）
    await vi.waitFor(() => {
      expect(historyResyncs).toBeGreaterThanOrEqual(1)
    }, { interval: 1 })
    // 边界补发的第二条 resync 帧 → trailing 去重合并为在途一轮 + 一次补跑
    hub.feed(mainSid, { subagentId: subId, lines: [endLine('old-0'), startLine, deltaLine('fresh-run-text')] })
    for (const item of published.splice(0)) dispatchToFrontend(item.msg)
    await vi.waitFor(() => {
      expect(historyResyncs).toBeGreaterThanOrEqual(2)
    }, { interval: 1 })
    hub.disposeAll()
  })

  it('json 模式 session 头行仍可作 run 边界复位', () => {
    const { hub, published } = makeCollectingHub()
    hub.feed('main-2', { subagentId: 'sa-hdr', lines: [startLine, deltaLine('x'), endLine('x')] })
    hub.feed('main-2', { subagentId: 'sa-hdr', lines: [headerLine('pi-sess-hdr'), endLine('after-hdr')] })
    expect(entryMessages(published)).toHaveLength(2)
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

  it('子桥先关尾批后到 + 显式 end 帧回收：按 producer 索引精确释放不误杀主桥流，end 驱动 disposeRecord + log.end 且不建孤儿 record', () => {
    const logSpy = makeLogSpy()
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({ publish: (sid, msg) => published.push({ sid, msg }), createLog: logSpy.createLog })

    const bridge = createHostBridgeRuntime({
      dataDir: '/tmp/hub-lifecycle-mock-bridge',
      resolveSessionIdOf: () => 'main-1',
      onSubagentRawStdout: (sid, payload, producerPid) => hub.feed(sid, payload, producerPid),
    })

    bridge.setConnectionClosedHandler((processInstanceId) => {
      hub.disposeProducer(processInstanceId)
    })

    hub.feed('main-1', { subagentId: 'sa-parent', mainSessionId: 'main-1', lines: [startLine, deltaLine('parent-live')] }, 'main-proc-1')
    hub.feed('main-1', { subagentId: 'sa-grandchild', mainSessionId: 'main-1', lines: [startLine, deltaLine('grand')] }, 'child-pi-1')
    expect(hub.recordCount).toBe(2)

    const binding: SubagentBinding = {
      kind: 'subagent',
      processInstanceId: 'child-pi-1',
      runtimeEpoch: 'epoch-1',
      ticket: 'ticket',
      rootProcessInstanceId: 'main-proc-1',
      parentProcessInstanceId: 'main-proc-1',
      rootSessionId: 'main-1',
      subagentId: 'sa-parent',
      runId: 'sa-parent',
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
    expect(logSpy.ends.get('sa-parent')).toBeUndefined()
    expect(hub.getStreamStateByRecord('main-1', 'sa-parent')).toMatchObject({ found: true, lines: ['parent-live'] })
    expect(logSpy.ends.get('sa-grandchild')).toBe(1)
    expect(hub.getStreamStateByRecord('main-1', 'sa-grandchild')).toBeUndefined()
    expect(hub.recordCount).toBe(1)

    hub.feed('main-1', { subagentId: 'sa-grandchild', mainSessionId: 'main-1', lines: [startLine, deltaLine('grand-tail')] }, 'main-proc-1')
    expect(logSpy.created.get('sa-grandchild')).toBe(2)
    const chunks = published
      .map((p) => p.msg)
      .filter((m) => m.type === 'subagent.stream_chunk')
      .map((m) => m.payload as { msgSeq: number; delta: string })
    expect(chunks.at(-1)?.msgSeq).toBeGreaterThan(1)
    expect(chunks.at(-1)?.delta).toBe('grand-tail')

    hub.feed('main-1', { subagentId: 'sa-parent', mainSessionId: 'main-1', lines: [], end: true }, 'main-proc-1')
    hub.feed('main-1', { subagentId: 'sa-grandchild', mainSessionId: 'main-1', lines: [], end: true }, 'main-proc-1')
    hub.feed('main-1', { subagentId: 'sa-parent', mainSessionId: 'main-1', lines: [], end: true }, 'main-proc-1')
    expect(logSpy.ends.get('sa-parent')).toBe(1)
    expect(logSpy.ends.get('sa-grandchild')).toBe(2)
    expect(hub.recordCount).toBe(0)

    hub.feed('main-1', { subagentId: 'sa-orphan', mainSessionId: 'main-1', lines: [], end: true }, 'main-proc-1')
    expect(logSpy.created.get('sa-orphan')).toBeUndefined()
    expect(hub.recordCount).toBe(0)

    dropConnection(conn, 'transport_closed', 'duplicate close ignored by conn.closed')
    expect(hub.recordCount).toBe(0)
    hub.disposeAll()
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

  it('标记帧（degraded:true）→ resync 不置 degraded：快照 found:false 无 degraded 字段，不跨子代理串扰', () => {
    const { hub, published } = makeCollectingHub()

    hub.feed('main-1', { subagentId: 'rec-a', lines: [startLine, deltaLine('in-flight')] })
    hub.feed('main-1', { subagentId: 'rec-a', lines: [], degraded: true })
    // 同 main 会话下的另一个子代理不受波及
    hub.feed('main-1', { subagentId: 'rec-b', lines: [endLine('healthy')] })

    const resyncedA = hub.getStreamStateByRecord('main-1', 'rec-a')
    expect(resyncedA).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync' && (p.msg.payload as { subagentId: string }).subagentId === 'rec-a')).toHaveLength(1)
    // 健康侧：rec-b 正常产帧（entries 照发）且无 resync 帧
    expect(entryFramesOf(published).filter((f) => f.subagentId === 'rec-b')).toHaveLength(1)
    expect(published.filter((p) => p.msg.type === 'session.subagentStreamResync' && (p.msg.payload as { subagentId: string }).subagentId === 'rec-b')).toHaveLength(0)
    // 另一 main 会话的同 id 子代理不受波及
    expect(hub.getStreamStateByRecord('main-2', 'rec-a')).toBeUndefined()
  })

  it('标记帧先于缺口后数据帧到达：resyncing 态跳过洞后非边界行（缺口流不以完整姿态播出），assistant message_end 边界恢复', () => {
    const { hub, published } = makeCollectingHub()

    hub.feed('main-1', { subagentId: 'rec-gap', lines: [], degraded: true })
    hub.feed('main-1', { subagentId: 'rec-gap', lines: [deltaLine('orphan-tail')] })
    expect(entryFramesOf(published)).toHaveLength(0)
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(0)
    expect(hub.getStreamStateByRecord('main-1', 'rec-gap')).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    hub.feed('main-1', { subagentId: 'rec-gap', lines: [startLine, deltaLine('after-gap')] })
    expect(hub.getStreamStateByRecord('main-1', 'rec-gap')).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['after-gap'] })
  })

  it('标记帧可先于任何数据帧到达（记录不存在时建 tee）：resync 帧照发，快照 found:false 无 degraded', () => {
    const hub = new SubagentStreamHub({ publish: () => {} })

    hub.feed('main-1', { subagentId: 'rec-early', lines: [], degraded: true })

    expect(hub.getStreamStateByRecord('main-1', 'rec-early')).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
  })
})

// ======================================================================
// 增量覆盖补强（Gate-1.6）：放弃态 run 边界自愈 / 磁盘镜像 best-effort 写失败 /
// 镜像流关闭失败降级
// ======================================================================

describe('SubagentStreamHub 放弃态自愈与磁盘镜像降级', () => {
  const badLine = 'not-json-at-all'

  it('连续坏行超限 → 放弃态（degraded:true）；session 头行 run 边界自愈后新 run 正常消费（msgSeq 接续水位）', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      resolveModel: () => 'prov/m',
      createLog: () => ({ write: () => {}, end: () => {} }),
    })
    // 50 条坏行 → 连续失败超限 → 放弃态（degraded 通知）
    hub.feed('main-1', { subagentId: 'sa-ab', lines: Array.from({ length: TEE_MAX_CONSECUTIVE_FAILURES }, () => badLine) })
    const degraded = published.filter((p) => p.msg.type === 'session.subagentStreamDegraded')
    expect(degraded).toHaveLength(1)
    expect(hub.getStreamStateByRecord('main-1', 'sa-ab')).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })

    // 放弃态残帧（非边界）继续忽略
    hub.feed('main-1', { subagentId: 'sa-ab', lines: [deltaLine('stale')] })
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(0)
    // 放弃态内非对象 JSON 行（数组）同样被边界判定丢弃（parseJsonLine 非对象 → undefined）
    hub.feed('main-1', { subagentId: 'sa-ab', lines: ['[]'] })
    expect(published.filter((p) => p.msg.type === 'subagent.stream_chunk')).toHaveLength(0)

    // session 头行 = run 边界 → beginNewRun 自愈；边界行随后照常消费（新 session 头入 entries 流）
    hub.feed('main-1', { subagentId: 'sa-ab', lines: [headerLine('sess-new'), startLine, deltaLine('run-recovered')] })
    const chunks = published
      .filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => (p.msg.payload as { delta: string }).delta)
    expect(chunks).toEqual(['run-recovered'])
    // 自愈后放弃态解除（快照恢复 found:true 形态）
    expect(hub.getStreamStateByRecord('main-1', 'sa-ab')).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: 0, lines: ['run-recovered'] })
    hub.disposeAll()
  })

  it('放弃态内 assistant message_start（RPC 无头行形态）同样自愈新 run', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      createLog: () => ({ write: () => {}, end: () => {} }),
    })
    hub.feed('main-1', { subagentId: 'sa-ab2', lines: Array.from({ length: TEE_MAX_CONSECUTIVE_FAILURES }, () => badLine) })
    hub.feed('main-1', { subagentId: 'sa-ab2', lines: [startLine, deltaLine('rpc-resume')] })
    const chunks = published
      .filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => (p.msg.payload as { delta: string }).delta)
    expect(chunks).toEqual(['rpc-resume'])
    hub.disposeAll()
  })

  it('磁盘镜像 write 抛错 → 单行 warn + break（帧翻译继续，直播不断）', () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    let writes = 0
    const hub = new SubagentStreamHub({
      publish: (sid, msg) => published.push({ sid, msg }),
      createLog: () => ({
        write: () => {
          writes += 1
          throw new Error('disk full')
        },
        end: () => {},
      }),
    })
    hub.feed('main-1', { subagentId: 'sa-mirror', lines: [startLine, deltaLine('still-live')] })
    // 镜像写失败只影响落盘（warn+break），翻译与直播不受影响
    const chunks = published
      .filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => (p.msg.payload as { delta: string }).delta)
    expect(chunks).toEqual(['still-live'])
    expect(writes).toBe(1)
    hub.disposeAll()
  })

  it('镜像流 end 抛错 → disposeRecord 降级（logger.debug 留痕），记录正常摘除', () => {
    const hub = new SubagentStreamHub({
      publish: () => {},
      createLog: () => ({
        write: () => {},
        end: () => { throw new Error('end failed') },
      }),
    })
    hub.feed('main-1', { subagentId: 'sa-end', lines: [startLine] })
    // end=true → disposeRecord（流收尾）：end 抛错被吞，记录摘除不抛
    expect(() => hub.feed('main-1', { subagentId: 'sa-end', lines: [], end: true })).not.toThrow()
    // 记录已摘除（后续快照查询 = undefined，B2 缺省形态归 service 侧归一）
    expect(hub.getStreamStateByRecord('main-1', 'sa-end')).toBeUndefined()
    hub.disposeAll()
  })
})
