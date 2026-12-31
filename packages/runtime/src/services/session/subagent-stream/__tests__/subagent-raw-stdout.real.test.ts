/** @real-impl src/infra/host-bridge/wiring.ts, src/infra/pi/subagent-tee.ts, src/infra/pi/raw-stdout-payload.ts, src/infra/logger.ts, src/infra/pi/pi-protocol.ts */
/** 集成真测：host-bridge subagent.raw_stdout 路由 → SubagentStreamHub 翻译 →
 * WS 帧序列（session.subagentEntriesAppended / stream_chunk / stream_delta）。全链真实实现，
 * 免真实 LLM 与真实进程；TAIJI_TEST_INTEGRATION 门控（集成组按改动范围触发）。 */

import { describe, expect, it } from 'vitest'
import { subagentVirtualId } from '@taiji/shared'
import type { ServerMessage } from '@taiji/shared'
import type { BridgeCallContext } from '@zhushanwen/extension-protocol/host-bridge'
import { MethodRouter } from '../../../../infra/host-bridge/method-router.js'
import { registerSubagentRawStdoutBridgeMethod } from '../../../../infra/host-bridge/wiring.js'
import { SubagentStreamHub } from '../../../../infra/pi/subagent-tee.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../../test-guard/integration-gate.ts'

const MAIN_SID = 's-rawstdout-real-main'
const RECORD_ID = 'rec-rawstdout-real-1'
const VIRTUAL_ID = subagentVirtualId(MAIN_SID, RECORD_ID)

function bridgeCtx(sessionId: string): BridgeCallContext {
  return {
    principal: { kind: 'main', processInstanceId: 'p-raw', runtimeEpoch: 'e-raw' },
    processInstanceId: 'p-raw',
    ownerSessionId: sessionId,
    callerSessionId: sessionId,
    actor: { kind: 'main' },
    signal: new AbortController().signal,
    features: ['commands'],
  }
}

function taskPiLines(): string[] {
  const msgStart = (ts: number): string =>
    JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: ts } })
  const delta = (d: string): string =>
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: d } })
  return [
    JSON.stringify({ type: 'message_start', message: { role: 'user', content: [], timestamp: 1000 } }),
    JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '跑一下测试' }], timestamp: 1001 } }),
    msgStart(1100),
    delta('开始'),
    delta('执行'),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '开始执行' }], stopReason: 'end_turn', timestamp: 1200 } }),
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-raw-1', toolName: 'bash', args: { command: 'ls' } }),
    JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'tc-raw-1',
      toolName: 'bash',
      isError: false,
      result: { content: [{ type: 'text', text: 'a.ts\nb.ts' }], details: null },
    }),
    JSON.stringify({
      type: 'message_end',
      message: { role: 'toolResult', toolCallId: 'tc-raw-1', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'a.ts\nb.ts' }], timestamp: 1300 },
    }),
    msgStart(1400),
    delta('完成：两个文件'),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '完成：两个文件' }], stopReason: 'end_turn', timestamp: 1500 } }),
  ]
}

async function sendInBlocks(
  router: MethodRouter,
  lines: string[],
  subagentId: string,
  sessionId: string,
): Promise<void> {
  const BLOCK = 4
  for (let i = 0; i < lines.length; i += BLOCK) {
    const outcome = await router.dispatch('subagent.raw_stdout', { subagentId, mainSessionId: sessionId, lines: lines.slice(i, i + BLOCK) }, bridgeCtx(sessionId))
    if (!outcome.ok) throw new Error(`bridge raw stdout rejected: ${outcome.error.code}`)
  }
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `host-bridge subagent.raw_stdout → tee 实时流链路${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  it('bridge 路由 → SubagentStreamHub → WS 帧序列逐字段锚定（wire 不变）', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({ publish: (sid: string, msg: ServerMessage) => published.push({ sid, msg }) })
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))

    await sendInBlocks(router, taskPiLines(), RECORD_ID, MAIN_SID)

    const appended = published.filter(
      (p): p is { sid: string; msg: ServerMessage & { payload: { sessionId: string; subagentId: string; entries: Array<Record<string, unknown>>; model?: string } } } =>
        p.msg.type === 'session.subagentEntriesAppended',
    )
    expect(appended).toHaveLength(6)
    for (const f of appended) {
      expect(Object.keys(f.msg).sort()).toEqual(['payload', 'type'])
      expect(Object.keys(f.msg.payload).sort()).toEqual(['entries', 'sessionId', 'subagentId'])
      expect(f.sid).toBe(MAIN_SID)
      expect(f.msg.payload.sessionId).toBe(MAIN_SID)
      expect(f.msg.payload.subagentId).toBe(RECORD_ID)
      expect(f.msg.payload.model).toBeUndefined()
    }
    const allEntries = appended.flatMap((f) => f.msg.payload.entries)
    expect(allEntries).toHaveLength(6)
    const overlayForms = allEntries.filter((e) => e.type === 'toolCall')
    expect(overlayForms).toHaveLength(1)

    const chunks = published.filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => p.msg.payload as { sessionId: string; subagentId: string; msgSeq: number; deltaSeq: number; delta: string })
    expect(chunks.map((c) => [c.msgSeq, c.deltaSeq, c.delta])).toEqual([
      [1, 0, '开始'],
      [1, 1, '执行'],
      [2, 0, '完成：两个文件'],
    ])
    for (const c of chunks) {
      expect(c.sessionId).toBe(VIRTUAL_ID)
      expect(c.subagentId).toBe(RECORD_ID)
    }

    const clears = published.filter((p) => p.msg.type === 'subagent.stream_delta')
      .map((p) => p.msg.payload as { sessionId: string; lines: string[] | undefined; msgSeq: number })
    expect(clears).toHaveLength(2)
    expect(clears.every((c) => c.lines === undefined)).toBe(true)
    expect(clears.map((c) => c.msgSeq)).toEqual([1, 2])

    expect(hub.getStreamStateByRecord(MAIN_SID, RECORD_ID)).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })

    expect(appended.some((f) => (f.msg.payload.entries[0] as { type?: string; message?: { role?: string } })?.type === 'message'
      && (f.msg.payload.entries[0] as { message?: { role?: string } })?.message?.role === 'toolResult')).toBe(true)

    hub.disposeAll()
  })

  it('分块经 bridge 串行到达（多批 subagent.raw_stdout）→ 同一 tee 状态跨批连续（msgSeq/deltaSeq 不重置）', async () => {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const hub = new SubagentStreamHub({ publish: (sid: string, msg: ServerMessage) => published.push({ sid, msg }) })
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))
    const all = taskPiLines()

    await sendInBlocks(router, all.slice(0, 6), RECORD_ID, MAIN_SID)
    await sendInBlocks(router, all.slice(6), RECORD_ID, MAIN_SID)

    const chunks = published.filter((p) => p.msg.type === 'subagent.stream_chunk')
      .map((p) => p.msg.payload as { msgSeq: number; deltaSeq: number })
    expect(chunks.map((c) => [c.msgSeq, c.deltaSeq])).toEqual([
      [1, 0],
      [1, 1],
      [2, 0],
    ])
    hub.disposeAll()
  })

  it('翻译连续失败 → tee 放弃 + degraded 置位（getSubagentStreamState 拉取可见）', async () => {
    const hub = new SubagentStreamHub({ publish: () => {}, warn: () => {} })
    const router = new MethodRouter()
    registerSubagentRawStdoutBridgeMethod(router, (sid, payload) => hub.feed(sid, payload))
    const badLines: string[] = []
    for (let i = 0; i < 50; i++) badLines.push(`not json ${i}`)
    const outcome = await router.dispatch('subagent.raw_stdout', { subagentId: RECORD_ID, mainSessionId: MAIN_SID, lines: badLines }, bridgeCtx(MAIN_SID))
    expect(outcome.ok).toBe(true)
    const state = hub.getStreamStateByRecord(MAIN_SID, RECORD_ID)
    expect(state).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })
    hub.feed(MAIN_SID, { subagentId: RECORD_ID, lines: [JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], timestamp: 2 } })] })
    expect(hub.getStreamStateByRecord(MAIN_SID, RECORD_ID)).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [], degraded: true })
    // RPC 真实序列无 session 头行：下一 assistant message_start 恢复
    hub.feed(MAIN_SID, { subagentId: RECORD_ID, lines: [JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 3 } })] })
    expect(hub.getStreamStateByRecord(MAIN_SID, RECORD_ID)).toEqual({ found: true, msgSeq: 1, lastDeltaSeq: -1, lines: [''] })
    hub.disposeAll()
  })
  },
)
