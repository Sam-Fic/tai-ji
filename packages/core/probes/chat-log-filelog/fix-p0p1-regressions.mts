/**
 * filelog P0/P1 修复回归（core 半边）——redo-core / redo-trunk 攻击报告的针对性防线。
 *
 * 逐段对应（报告编号 → 用例）：
 * - F-04（trunk P1）：known-empty + 残留 pending 的快照不得把 isGenerating 翻真；
 * - F01（core P0）：快照 messages × pending 同内容副本互斥（内容级去重收口）；
 * - F03/R3（core P1 / runtime P1）：超阈值确认帧（无 entry）把待确认/在途正文提升为持久层；
 * - F04（core P1）：快照恢复运行中工具——completed 无 output 不误标闭合、
 *   inflight.tools 按 hostKey 并入持久层宿主（running + outputTail）；
 * - F07（core P2）：宿主在待确认层时 tool_call_start / tool_call_update 照常应用；
 * - F05（core P1）：ordinal 订阅消费 reply 快照段；gap 且无快照段不推进 lastOrdinal；
 *   onGap 触发；
 * - F06（core P1）：notice 位于投影头部时 loadMore 游标取第一条带文件序号的消息
 *   （store 读口级断言）；
 * - F08（core P2）：重复确认（序号已在持久层）仍登记 alias。
 *
 * 运行：cd packages/core && node --import tsx probes/chat-log-filelog/fix-p0p1-regressions.mts
 */
import { effectScope } from 'vue'
import {
  configureRouteInbound,
  resetSubscriptionStates,
  resubscribeAll,
  subscribeSessionFromOrdinal,
  getSubscriptionState,
  setGapHistoryRefreshPort,
  type InboundEffects,
  type TransportPorts,
} from '../../src/index.js'
import { _resetLruForTest } from '../../src/domain/chat/lru.js'
import {
  assertEqual,
  assertTrue,
  assistantEntry,
  makeStore,
  snapshotMessages,
  userEntry,
} from './_lib.mts'

const SID = 'probe-filelog-fix-regress'
const PATH_VERSION = { instance: 'probe-runtime-fix', n: 0 }

let checks = 0
function ok(condition: unknown, message: string): void {
  assertEqual(!!condition, true, message)
  checks += 1
}

function baseSnapshot(overrides: Partial<Parameters<typeof snapshotMessages>[0] extends never ? never : object> = {}): Record<string, unknown> {
  return {
    messages: [], watermark: 0, pathVersion: PATH_VERSION, windowStartOrdinal: 0,
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    pending: [], notices: [], fileChanges: [], ...overrides,
  }
}

// ── F-04：known-empty + pending 不翻 isGenerating ─────────────────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    store.applySnapshot(SID, baseSnapshot({ messages: snapshotMessages([
      userEntry('f-u1', 'q', 1_700_000_001_000),
      assistantEntry('f-a1', { text: 'answer', timestamp: 1_700_000_001_500 }),
    ]), watermark: 1 }) as never)
    // 无序号 message_end → 待确认层（幽灵 pending 形态）
    store.applyRecord(SID, { type: 'message.message_end', payload: { sessionId: SID, key: 'k-ghost', entry: assistantEntry('f-a-ghost', { text: 'ghost', timestamp: 1 }) } } as never)
    assertTrue(store.testInternals._foldStatesForTest.get(SID)!.pending.size > 0, 'F-04 pending layer holds ghost')
    // turn_complete 后的切回快照（known-empty + pending 段）
    store.applySnapshot(SID, baseSnapshot({
      messages: snapshotMessages([
        userEntry('f-u1', 'q', 1_700_000_001_000),
        assistantEntry('f-a1', { text: 'answer', timestamp: 1_700_000_001_500 }),
      ]), watermark: 1, windowStartOrdinal: 0,
      pending: [{ id: 'k-ghost', role: 'assistant', content: 'ghost', status: 'complete', timestamp: 0 }],
    }) as never)
    ok(!store.isGenerating(SID), 'F-04 known-empty + pending keeps isGenerating false')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── F01 core：快照 messages × pending 同内容互斥 ──────────────────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    const entry = assistantEntry('f-dup', { text: 'SAME-BODY', timestamp: 1_700_000_002_000 })
    store.applySnapshot(SID, baseSnapshot({
      messages: snapshotMessages([userEntry('f-u-dup', 'q', 1_700_000_001_000), entry]),
      watermark: 1,
      pending: [{ id: 'k-dup', role: 'assistant', content: 'SAME-BODY', status: 'complete', timestamp: 0 }],
    }) as never)
    const copies = store.getMessages(SID).filter((message) => message.content === 'SAME-BODY').length
    assertEqual(copies, 1, 'F01 snapshot pending copy deduped against persistent same body')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── F03/R3：超阈值确认帧正文提升 ──────────────────────────────────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    // 先落一张 file-log 快照建立 fileLogMode（后续帧走六条规则门控）
    store.applySnapshot(SID, baseSnapshot({ messages: snapshotMessages([userEntry('f-u-big', 'q', 1_700_000_000_500)]) }) as never)
    // message_end 先到（无序号）→ 待确认层持有正文
    store.applyRecord(SID, { type: 'message.message_end', payload: { sessionId: SID, key: 'k-big', entry: assistantEntry('f-big', { text: 'BIG-BODY', timestamp: 1 }) } } as never)
    // 超阈值确认帧：只带 {ordinal, entryId, key}，无 entry
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 1, entryId: 'f-big', key: 'k-big', type: 'message' } } as never)
    const big = store.getMessages(SID).find((message) => message.piEntryId === 'f-big')
    ok(big !== undefined, 'F03 oversize confirmation promotes pending body to persistent')
    ok(big?.content === 'BIG-BODY', 'F03 promoted body keeps content')
    ok(store.getMessages(SID).filter((message) => message.content === 'BIG-BODY').length === 1, 'F03 single copy after promotion')
    assertEqual(store.getFileLogWatermark(SID), 1, 'F03 watermark advanced')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── F04 core：快照恢复运行中工具 ──────────────────────────────────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    const entry = assistantEntry('f-tool-host', { text: 'host', timestamp: 1_700_000_003_000, tools: [{ id: 'call-s', name: 'read' }] })
    store.applySnapshot(SID, baseSnapshot({
      messages: snapshotMessages([entry]),
      watermark: 1,
      inflight: {
        state: 'known-present',
        openMessages: [],
        blocks: [],
        tools: [{ key: 'call-s', toolCallId: 'call-s', outputTail: 'partial-tail', hostKey: 'f-tool-host' }],
      },
    }) as never)
    const st = store.testInternals._foldStatesForTest.get(SID)!
    ok(!st.closedTools.has('call-s'), 'F04 completed-no-output tool not seeded closed')
    const host = store.getMessages(SID).find((message) => message.piEntryId === 'f-tool-host')
    const call = host?.toolCalls?.find((tool) => tool.id === 'call-s')
    ok(call?.status === 'running', 'F04 inflight tool merged into persistent host as running')
    ok(call?.output === 'partial-tail', 'F04 outputTail restored on persistent tool')
    // 后续 tool_call_update 应用（不再被 closedTools 吞掉）
    store.applyRecord(SID, { type: 'message.tool_call_update', payload: { sessionId: SID, toolCallId: 'call-s', hostKey: 'f-tool-host', output: 'more' } } as never)
    const updated = store.getMessages(SID).find((message) => message.piEntryId === 'f-tool-host')?.toolCalls?.find((tool) => tool.id === 'call-s')
    ok(updated?.output === 'more', 'F04 tool_call_update applies after snapshot restore')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── F07 core：宿主在待确认层时工具提示照常应用 ────────────────────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    store.applySnapshot(SID, baseSnapshot({ messages: snapshotMessages([userEntry('f-u-pend', 'q', 1_700_000_000_600)]) }) as never)
    store.applyRecord(SID, { type: 'message.message_end', payload: { sessionId: SID, key: 'k-pend-host', entry: assistantEntry('f-pend-host', { text: 'host', timestamp: 1, tools: [{ id: 'call-p', name: 'read' }] }) } } as never)
    store.applyRecord(SID, { type: 'message.tool_call_update', payload: { sessionId: SID, toolCallId: 'call-p', hostKey: 'k-pend-host', output: 'streaming-out' } } as never)
    const host = store.testInternals._foldStatesForTest.get(SID)!.pending.get('k-pend-host')
    const call = host?.toolCalls?.find((tool) => tool.id === 'call-p')
    ok(call !== undefined, 'F07 pending host tool_call_update lands in pending layer')
    ok(call?.output === 'streaming-out', 'F07 pending tool update applied')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── F05 core：ordinal 订阅消费 reply 快照段 / gap 防线 / onGap ────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    resetSubscriptionStates()
    const entries = [userEntry('f-u-sub', 'q', 1_700_000_004_000)]
    store.applySnapshot(SID, baseSnapshot({ messages: snapshotMessages(entries), watermark: 0 }) as never)
    const reply = {
      snapshot: [], stateSnapshot: [], lastSeq: 0, gap: true,
      entries: [],
      messages: snapshotMessages([...entries, assistantEntry('f-x9', { text: 'missed', timestamp: 1_700_000_004_500 })]),
      truncated: false, loadedTurns: 1, totalTurnsEstimate: 2,
      watermark: 9, pathVersion: { instance: 'new-runtime', n: 0 }, leafEntryId: 'f-x9', windowStartOrdinal: 0,
      inflight: { state: 'known-empty' as const, openMessages: [], blocks: [], tools: [] },
      pending: [], notices: [], fileChanges: [],
    }
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, message) => store.applyMessageEvent(sid, message),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: async () => reply as never,
      subscribeByOrdinal: async () => reply as never,
    }
    configureRouteInbound(ports, {} satisfies InboundEffects)
    let explicitGap = 0
    await subscribeSessionFromOrdinal(SID, 0, undefined, async () => { explicitGap += 1 })
    ok(explicitGap === 1, 'F05 explicit onGap invoked on gap reply')
    ok(store.getMessages(SID).some((message) => message.content === 'missed'), 'F05 reply snapshot segment consumed via session.snapshot')
    assertEqual(getSubscriptionState(SID)?.lastOrdinal, 9, 'F05 lastOrdinal advances with snapshot delivered')
    // resubscribeAll 传 onGap（filelog F05）：端口回调经重订阅链触发
    let portGap = 0
    setGapHistoryRefreshPort(() => { portGap += 1 })
    await resubscribeAll('reconnect')
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    ok(portGap >= 1, 'F05 resubscribeAll wires gap history refresh port')
  } finally {
    setGapHistoryRefreshPort(undefined)
    resetSubscriptionStates()
    dispose()
    scope.stop()
  }
}
{
  // gap 且 reply 无快照段（pathVersion 缺失）→ lastOrdinal 不推进（缺口可重订）
  resetSubscriptionStates()
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, message) => store.applyMessageEvent(sid, message),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: async () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 }) as never,
      subscribeByOrdinal: async () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0, gap: true, entries: [], watermark: 9 }) as never,
    }
    configureRouteInbound(ports, {} satisfies InboundEffects)
    await subscribeSessionFromOrdinal(SID, 0)
    assertEqual(getSubscriptionState(SID)?.lastOrdinal, -1, 'F05 gap without snapshot segment does not advance lastOrdinal')
  } finally {
    resetSubscriptionStates()
    dispose()
    scope.stop()
  }
}

// ── F06 core：notice 头部不劫持 loadMore 游标 ─────────────────────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    const entries = [userEntry('f-u-lm5', 'q5', 1_700_000_005_000), assistantEntry('f-a-lm5', { text: 'a5', timestamp: 1_700_000_005_500 })]
    store.applySnapshot(SID, baseSnapshot({
      messages: snapshotMessages(entries, [], 5),
      watermark: 6, windowStartOrdinal: 5,
      notices: [{ key: 'n-early', kind: 'stream-warn', text: 'tip', afterOrdinal: 0 }],
    }) as never)
    const head = store.getMessages(SID)[0]!
    assertEqual(head.id, 'n-early', 'F06 notice projected at head')
    // loadMore 游标判据（useChat.loadMoreHistory 同式读法）：第一条带 ordinal 的消息
    const cursorMessage = store.getMessages(SID).find((message) => message.ordinal !== undefined)
    ok(cursorMessage !== undefined && cursorMessage.piEntryId === 'f-u-lm5', 'F06 cursor skips notice head to first file-side message')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── F08 core：重复确认登记 alias ──────────────────────────────────
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    const entry = assistantEntry('f-dup2', { text: 'twice', timestamp: 1_700_000_006_000 })
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 1, entryId: 'f-dup2', key: 'k-first', entry } } as never)
    // 重复确认：同 ordinal、新 key——alias 必须更新（幂等早退不跳过登记）
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 1, entryId: 'f-dup2', key: 'k-second', entry } } as never)
    assertEqual(store.testInternals._foldStatesForTest.get(SID)!.aliases.get('f-dup2'), 'k-second', 'F08 duplicate confirmation still registers alias')
  } finally {
    dispose()
    scope.stop()
  }
}

console.log(`FIX_P0P1_CORE_OK checks=${checks}`)
void _resetLruForTest
