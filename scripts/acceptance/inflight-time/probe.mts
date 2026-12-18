/**
 * inflight-time 轻量探针（thinking-time-fix）——进程内驱动真实 core 模块，秒级零 token。
 *
 * 用法：node_modules/.bin/tsx scripts/acceptance/inflight-time/probe.mts --case <name>
 * 退出码：0 = PASS（打印 `PROBE PASS <case>`）；1 = FAIL（逐条列出差异）。
 *
 * 本枝（tool-duration-ms）实现两例（acceptance.md B4 / B5 轻量段）：
 *   tool-duration-reload  B4：回放三份会话文件 fixture——带 durationMs 1500 的 toolResult
 *                          → 工具块 startTime = toolResult.timestamp − 1500；旧文件无 durationMs
 *                          与 pi 缺省路径（immediate / aborted / 截断不写该字段）→ 沿用 assistant
 *                          消息 timestamp，不产 NaN、不产负耗时
 *   tool-duration-live    B5：live 双帧 last-wins（tool_call_end 先到、message_end toolResult
 *                          后到）——后到帧携 pi 权威 durationMs 时 startTime / endTime 同步
 *                          取权威值，与 reload 回放等价；durationMs 缺省时保持既有首条版本
 *
 * clock-stamp-convergence 枝与验收资产枝增补（S2，acceptance.md B1/B2/B3/B6/B7/B8）：
 *   runtime-stamp           B1：真 EventInterpreter + InflightTracker——帧出站盖章与 tracker 记录同源
 *   materialize-continuity  B2：filelog 生产路径建块 + 切回快照重建（materialize 只搬运不重盖章）
 *   missing-timestamp       B3：旧形态快照缺值省略 / 不判进行中 / 聚合 max 跳过 / mobile 耗时标签
 *   live-chain-frame-clock  B7：两条 live 链（filelog + legacy）帧戳主路径 + 无戳回退 +
 *                           filelog block_end 缺戳留缺省 vs legacy 回退的刻意不对称 +
 *                           静态扫描 no-forged-clock.mjs 联跑断言 exit 0
 *   thinking-start-stamp    任务书 B6 子集入口：thinking_start 登记戳 → delta/progress 建块取用序
 *                           （acceptance.md 的 B6 = 静态扫描，独立脚本 no-forged-clock.mjs）
 *   stamp-convergence       任务书 B7 入口别名 = live-chain-frame-clock 同体（含静态扫描联跑）
 *   finalize-join           B8：F11 定稿 join——pending / 确认持久层 / 切回快照三段保留 + 无 live 不伪造
 *
 * 断言口径以实际实现为准（exec-s1-done.json / exec-guard-done.json 锚点）：帧缺戳回退
 * Date.now() 是 S1 裁定的兼容回退形态（非主路径）；filelog block_end 缺戳留缺省与 legacy
 * block-close 缺戳回退是刻意不对称（trunk 已定点），两条断言不可写反。
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  applyEntry,
  createInitialChatViewState,
  replayEntries,
  type ChatViewState,
  type PiEntry,
  type PiMessageEntry,
} from '../../../packages/core/src/domain/chat/apply-entry.ts'
import { createChatStore, type ChatStoreInstance } from '../../../packages/core/src/domain/chat/store.ts'
import { deriveTurnAggregates } from '../../../packages/core/src/domain/chat/turn-aggregates.ts'
import { flattenTurnBlocks, splitProcessSegments } from '../../../packages/core/src/domain/chat/trace-window.ts'
import { EventInterpreter } from '../../../packages/runtime/src/services/session/event-interpreter.ts'
import { InflightTracker } from '../../../packages/runtime/src/services/session/event-interpreter-inflight-tracker.ts'
import { translate } from '../../../packages/runtime/src/infra/pi/event-adapter.ts'
import { isThinkingStreaming } from '../../../packages/ui/src/features/chat/composables/useProcessAggregate.ts'
import { formatDuration } from '../../../packages/ui/src/features/chat/format-utils.ts'
import { toolDurationLabel } from '../../../packages/mobile-renderer/src/features/tool-duration-label.ts'
import type { HistorySnapshot, Message, ServerMessage } from '@taiji/shared'

const ISO = (ms: number): string => new Date(ms).toISOString()

function assistantEntry(id: string, toolCallIds: string[], ts: number): PiMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: ISO(ts),
    message: {
      role: 'assistant',
      content: toolCallIds.map((tcId) => ({
        type: 'toolCall',
        id: tcId,
        name: 'bash',
        arguments: { command: 'sleep 2' },
      })),
      timestamp: ts,
    },
  }
}

function toolResultEntry(id: string, toolCallId: string, ts: number, durationMs?: number): PiMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: ISO(ts),
    message: {
      role: 'toolResult',
      toolCallId,
      toolName: 'bash',
      content: [{ type: 'text', text: 'done' }],
      isError: false,
      timestamp: ts,
      ...(durationMs !== undefined && { durationMs }),
    },
  }
}

function toolCallOf(state: ChatViewState, toolCallId: string) {
  for (const message of state.messages) {
    const found = message.toolCalls?.find((tool) => tool.id === toolCallId)
    if (found !== undefined) return found
  }
  return undefined
}

function finiteNonNegativeElapsed(startTime: number | undefined, endTime: number | undefined): boolean {
  return (
    typeof startTime === 'number' &&
    typeof endTime === 'number' &&
    Number.isFinite(startTime) &&
    Number.isFinite(endTime) &&
    endTime - startTime >= 0
  )
}

type ToolCallView = NonNullable<ReturnType<typeof toolCallOf>>

/** 工具块耗时口径：起止齐备且差 = 权威 durationMs。 */
function hasDurationMs(tc: ToolCallView | undefined, durationMs: number): boolean {
  return (
    typeof tc?.startTime === 'number' &&
    typeof tc?.endTime === 'number' &&
    tc.endTime - tc.startTime === durationMs
  )
}

/** 首块思考的起止 / 正文（无思考块返回 undefined）。 */
function firstThinkingStart(message: Message | undefined): number | undefined {
  return message?.thinking?.[0]?.startTime
}

function firstThinkingEnd(message: Message | undefined): number | undefined {
  return message?.thinking?.[0]?.endTime
}

function firstThinkingContent(message: Message | undefined): string | undefined {
  return message?.thinking?.[0]?.content
}

/** 按 id 定位消息内工具块（不存在返回 undefined）。 */
function toolCallIn(message: Message | undefined, toolCallId: string): ToolCallView | undefined {
  return message?.toolCalls?.find((tool) => tool.id === toolCallId)
}

const failures: string[] = []

function check(label: string, ok: boolean, detail?: string): void {
  if (ok) {
    console.log(`  ok  ${label}`)
  } else {
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
    failures.push(label)
  }
}

// ── B4：reload 链工具起点（durationMs 回推 / 缺省回退）──────────────────────────────

/** B4 fixture 1：带 durationMs 的 toolResult 按 timestamp − durationMs 回推起点。 */
function checkDurationFixture(tc: ToolCallView | undefined, assistantTs: number, durationMs: number, withDurationEnd: number): void {
  check('带 durationMs：toolCall 已回填', tc !== undefined)
  check(
    '带 durationMs：startTime = toolResult.timestamp − durationMs',
    tc?.startTime === withDurationEnd - durationMs,
    `startTime=${String(tc?.startTime)} expected=${withDurationEnd - durationMs}`,
  )
  check(
    '带 durationMs：startTime ≠ assistant 消息 timestamp',
    tc?.startTime !== assistantTs,
    `startTime=${String(tc?.startTime)} assistantTs=${assistantTs}`,
  )
  check(
    '带 durationMs：startTime 不早于 assistant 消息 timestamp',
    typeof tc?.startTime === 'number' && tc.startTime >= assistantTs,
    `startTime=${String(tc?.startTime)} assistantTs=${assistantTs}`,
  )
  check('带 durationMs：endTime = toolResult.timestamp', tc?.endTime === withDurationEnd)
  check(
    '带 durationMs：工具耗时 = durationMs（不产负耗时）',
    hasDurationMs(tc, durationMs),
  )
}

/** B4 fixture 2：旧会话文件（toolResult 无 durationMs）沿用 assistant 消息 timestamp。 */
function checkLegacyFixture(tc: ToolCallView | undefined, assistantTs: number, legacyEnd: number, durationMs: number): void {
  check('旧文件缺 durationMs：startTime 沿用 assistant 消息 timestamp', tc?.startTime === assistantTs, `startTime=${String(tc?.startTime)}`)
  check('旧文件缺 durationMs：endTime 仍为 toolResult.timestamp', tc?.endTime === legacyEnd)
  check(
    '旧文件缺 durationMs：不产 NaN、不产负耗时',
    finiteNonNegativeElapsed(tc?.startTime, tc?.endTime),
    `startTime=${String(tc?.startTime)} endTime=${String(tc?.endTime)}`,
  )
  check('旧文件缺 durationMs：不伪造 durationMs 派生值', tc?.startTime !== legacyEnd - durationMs)
}

/** B4 fixture 3：新会话缺 durationMs 形态（pi 的 immediate / aborted / 截断路径不写该字段）。 */
function checkMissingDurationFixture(assistantTs: number): void {
  const missingModes = ['immediate', 'aborted', 'truncated'] as const
  const missingEntries: PiEntry[] = [
    assistantEntry('e-a-missing', missingModes.map((mode) => `tc-${mode}`), assistantTs),
    ...missingModes.map((mode, i) =>
      toolResultEntry(`e-tr-${mode}`, `tc-${mode}`, assistantTs + 2000 + i * 1000),
    ),
  ]
  const missing = replayEntries(missingEntries)
  for (const mode of missingModes) {
    const tc = toolCallOf(missing, `tc-${mode}`)
    check(
      `缺 durationMs（${mode} 路径）：startTime 回退 assistant 消息 timestamp`,
      tc?.startTime === assistantTs,
      `startTime=${String(tc?.startTime)}`,
    )
    check(
      `缺 durationMs（${mode} 路径）：不产 NaN、不产负耗时`,
      finiteNonNegativeElapsed(tc?.startTime, tc?.endTime),
      `startTime=${String(tc?.startTime)} endTime=${String(tc?.endTime)}`,
    )
  }
}

function caseToolDurationReload(): void {
  const assistantTs = 1_700_000_000_000
  const durationMs = 1500

  // fixture 1：新会话带 durationMs 的 toolResult（pi createToolResultMessage 条件写入）
  const withDurationEnd = assistantTs + 6000
  const withDuration = replayEntries([
    assistantEntry('e-a-duration', ['tc-duration'], assistantTs),
    toolResultEntry('e-tr-duration', 'tc-duration', withDurationEnd, durationMs),
  ])
  checkDurationFixture(toolCallOf(withDuration, 'tc-duration'), assistantTs, durationMs, withDurationEnd)

  // fixture 2：旧会话文件（toolResult 无 durationMs）
  const legacyEnd = assistantTs + 4000
  const legacy = replayEntries([
    assistantEntry('e-a-legacy', ['tc-legacy'], assistantTs),
    toolResultEntry('e-tr-legacy', 'tc-legacy', legacyEnd),
  ])
  checkLegacyFixture(toolCallOf(legacy, 'tc-legacy'), assistantTs, legacyEnd, durationMs)

  // fixture 3：新会话缺 durationMs 形态（pi 的 immediate / aborted / 截断路径不写该字段）
  checkMissingDurationFixture(assistantTs)
}

// ── B5 轻量段：live 双帧 last-wins（tool_call_end → message_end toolResult）──────────────

/** live 双帧回放：assistant 先落地，再按序 apply toolResult 帧，返回工具块视图。 */
function liveToolAfter(assistant: PiEntry, deliveries: PiEntry[]): ToolCallView | undefined {
  let live = applyEntry(createInitialChatViewState(), assistant)
  for (const delivery of deliveries) {
    live = applyEntry(live, delivery)
  }
  return toolCallOf(live, 'tc-live')
}

/** 后到 message_end toolResult：startTime / endTime / 耗时 last-wins 断言组。 */
function checkPiLastWins(afterSecond: ToolCallView | undefined, piEndTs: number, piDurationMs: number): void {
  check(
    '后到 message_end toolResult：startTime 取 pi 权威 timestamp − durationMs（last-wins）',
    afterSecond?.startTime === piEndTs - piDurationMs,
    `startTime=${String(afterSecond?.startTime)} expected=${piEndTs - piDurationMs}`,
  )
  check(
    '后到 message_end toolResult：endTime 取 pi 落盘 timestamp（last-wins）',
    afterSecond?.endTime === piEndTs,
    `endTime=${String(afterSecond?.endTime)}`,
  )
  const liveStart = afterSecond?.startTime
  const liveEnd = afterSecond?.endTime
  check(
    'live 双帧后耗时为 pi 权威 durationMs（有限非负）',
    typeof liveStart === 'number' && typeof liveEnd === 'number' && liveEnd - liveStart === piDurationMs,
    `startTime=${String(liveStart)} endTime=${String(liveEnd)}`,
  )
}

/** live 双帧结果 ≡ reload 回放（startTime / endTime 同值）。 */
function checkLiveEqualsReload(afterSecond: ToolCallView | undefined, reloadedTc: ToolCallView | undefined): void {
  check(
    'live 双帧后 ≡ reload 回放（startTime / endTime 同值）',
    reloadedTc?.startTime === afterSecond?.startTime && reloadedTc?.endTime === afterSecond?.endTime,
    `live=${String(afterSecond?.startTime)}/${String(afterSecond?.endTime)} reload=${String(reloadedTc?.startTime)}/${String(reloadedTc?.endTime)}`,
  )
}

/** durationMs 缺省回归：保留首条 startTime，仅 endTime last-wins，耗时有限非负。 */
function checkMissingDurationLastWins(afterMissing: ToolCallView | undefined, expectedStart: number, expectedEnd: number): void {
  check(
    '后到帧缺 durationMs：startTime 保留首条版本（不覆写、不产 NaN）',
    afterMissing?.startTime === expectedStart,
    `startTime=${String(afterMissing?.startTime)}`,
  )
  check(
    '后到帧缺 durationMs：endTime 仍按 last-wins 取后到帧 timestamp',
    afterMissing?.endTime === expectedEnd,
    `endTime=${String(afterMissing?.endTime)}`,
  )
  check(
    '后到帧缺 durationMs：耗时有限非负',
    finiteNonNegativeElapsed(afterMissing?.startTime, afterMissing?.endTime),
  )
}

function caseToolDurationLive(): void {
  const assistantTs = 1_700_000_100_000
  const clientEndTs = assistantTs + 4600
  const piEndTs = assistantTs + 4500
  const piDurationMs = 1500
  const clientDurationMs = 1600

  // live 首帧：tool_call_end（客户端时钟 + 事件 durationMs，可能略偏）
  const assistant = assistantEntry('e-a-live', ['tc-live'], assistantTs)
  const firstDelivery = toolResultEntry('e-tr-client', 'tc-live', clientEndTs, clientDurationMs)
  const secondDelivery = toolResultEntry('e-tr-pi', 'tc-live', piEndTs, piDurationMs)

  const afterFirst = liveToolAfter(assistant, [firstDelivery])
  check(
    '首条 tool_call_end：startTime 按该帧 timestamp − durationMs 回推',
    afterFirst?.startTime === clientEndTs - clientDurationMs,
    `startTime=${String(afterFirst?.startTime)}`,
  )
  const afterSecond = liveToolAfter(assistant, [firstDelivery, secondDelivery])
  checkPiLastWins(afterSecond, piEndTs, piDurationMs)

  // live ≡ reload：同一 assistant + pi toolResult 走 replayEntries 得同一起止
  const reloaded = replayEntries([assistant, secondDelivery])
  const reloadedTc = toolCallOf(reloaded, 'tc-live')
  checkLiveEqualsReload(afterSecond, reloadedTc)

  // durationMs 缺省回归：后到帧缺 durationMs 时保留首条 startTime（行为不变），仅 endTime last-wins
  const secondNoDuration = toolResultEntry('e-tr-pi-nodur', 'tc-live', piEndTs + 100)
  const afterMissing = liveToolAfter(assistant, [firstDelivery, secondNoDuration])
  checkMissingDurationLastWins(afterMissing, clientEndTs - clientDurationMs, piEndTs + 100)
}

// ── 共用驱动（S2 案例：core store filelog 生产路径 / runtime 翻译层）────────────────────

const DateNowHost = Date as unknown as { now: () => number }

/** 期间把 Date.now 替换为另一值，验证被测路径不再取当前时刻（用后恢复）。 */
function withFakeNow<T>(fake: number, run: () => T): T {
  const realNow = DateNowHost.now
  DateNowHost.now = () => fake
  try {
    return run()
  } finally {
    DateNowHost.now = realNow
  }
}

/** 进入 filelog 生产模式（runtime 快照恒带 pathVersion 的构造性证据）。 */
function createFilelogStore(sid: string, n = 1): ChatStoreInstance {
  const store = createChatStore()
  store.applySnapshot(sid, {
    messages: [],
    pathVersion: { instance: 'i', n },
    watermark: 0,
    windowStartOrdinal: 0,
  } as HistorySnapshot)
  return store
}

function applyFrame(store: ChatStoreInstance, sid: string, type: string, payload: Record<string, unknown>): void {
  store.applyRecord(sid, { type, payload } as unknown as ServerMessage)
}

function projectionOf(store: ChatStoreInstance, sid: string): Message[] {
  return store.messages.value.get(sid)?.value ?? []
}

function messageById(store: ChatStoreInstance, sid: string, id: string): Message | undefined {
  return projectionOf(store, sid).find((message) => message.id === id)
}

function toolCallStartEntry(toolCallId: string, hostKey: string, ts: number): Record<string, unknown> {
  return {
    type: 'toolCall',
    toolCallId,
    toolName: 'bash',
    arguments: { command: 'sleep 1' },
    messageId: hostKey,
    timestamp: ISO(ts),
  }
}

function toolResultEndEntry(toolCallId: string, ts: number): Record<string, unknown> {
  return {
    type: 'message',
    parentId: null,
    timestamp: ISO(ts),
    message: {
      role: 'toolResult',
      toolCallId,
      toolName: 'bash',
      content: [{ type: 'text', text: 'done' }],
      isError: false,
      timestamp: ts,
    },
  }
}

// ── B1：runtime-stamp（真 EventInterpreter + InflightTracker）──────────────────────────

async function caseRuntimeStamp(): Promise<void> {
  const sid = 'probe-b1'
  const frames: Array<{ type: string; payload: Record<string, unknown> }> = []
  const interpreter = new EventInterpreter(sid, {
    send: (frame) => frames.push(frame as { type: string; payload: Record<string, unknown> }),
  })
  type PiEventInput = Parameters<typeof translate>[0]
  const feed = (event: Record<string, unknown>): void => {
    interpreter.interpret(translate(event as PiEventInput, sid))
  }
  // tool-call start/end 的 hook 编排是异步 send（executeHooks 缺省也要 drain 微任务）
  const drain = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
  }

  feed({ type: 'message_start' })
  feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } })
  feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '深呼吸。', contentIndex: 0 } })
  feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0 } })
  feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 1 } })
  feed({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '还在想', contentIndex: 1 } })
  feed({ type: 'tool_execution_start', toolCallId: 'tc-b1', toolName: 'bash', args: { command: 'sleep 1' } })
  await drain()
  feed({ type: 'tool_execution_end', toolCallId: 'tc-b1', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false })
  await drain()

  check('B1 词表帧全部携带出站盖章 timestamp', frames.every((f) => typeof f.payload['timestamp'] === 'number'),
    `未盖章帧：${frames.filter((f) => typeof f.payload['timestamp'] !== 'number').map((f) => f.type).join(',') || '无'}`)

  const stampOf = (type: string, filter?: (p: Record<string, unknown>) => boolean): number => {
    const frame = frames.find((f) => f.type === type && (filter === undefined || filter(f.payload)))
    if (frame === undefined) throw new Error(`未捕获帧 ${type}`)
    const ts = frame.payload['timestamp']
    if (typeof ts !== 'number') throw new Error(`帧 ${type} 缺出站盖章`)
    return ts
  }
  const byContentIndex = (want: number) => (p: Record<string, unknown>) => p['contentIndex'] === want

  // 与 tail-reader.observeFrame 同构路由：记录帧走 onRecordAppended，delta/start 走 observe。
  // 先喂到 tool_call_start 为止（工具保持在飞），快照后再喂 tool_call_end 验证退出。
  const tracker = new InflightTracker()
  const route = (frame: { type: string; payload: Record<string, unknown> }): void => {
    const recordKind: Record<string, string> = {
      'message.message_start': 'message_start',
      'message.block_end': 'block_end',
      'message.tool_call_start': 'tool_call_start',
      'message.tool_call_end': 'tool_call_end',
    }
    const kind = recordKind[frame.type]
    if (kind !== undefined) tracker.onRecordAppended({ kind, key: typeof frame.payload['key'] === 'string' ? frame.payload['key'] : '', payload: frame.payload } as Parameters<InflightTracker['onRecordAppended']>[0])
    else tracker.observe(frame)
  }
  const toolCallEndAt = frames.findIndex((f) => f.type === 'message.tool_call_end')
  frames.forEach((frame, i) => {
    if (i !== toolCallEndAt) route(frame)
  })

  const snap = tracker.snapshot()
  const messageStart = stampOf('message.message_start')
  const thinkStart0 = stampOf('message.thinking_start', byContentIndex(0))
  const thinkStart1 = stampOf('message.thinking_start', byContentIndex(1))
  const blockEnd0 = stampOf('message.block_end')
  const toolStart = stampOf('message.tool_call_start')
  check('B1 openMessages timestamp = message_start 帧戳', snap.openMessages[0]?.timestamp === messageStart,
    `snapshot=${String(snap.openMessages[0]?.timestamp)} frame=${messageStart}`)
  const closed = snap.blocks.find((b) => b.contentIndex === 0)
  check('B1 已闭合思考块 startTime = thinking_start 帧戳', closed?.startTime === thinkStart0,
    `snapshot=${String(closed?.startTime)} frame=${thinkStart0}`)
  check('B1 已闭合思考块 endTime = interpreter 合成 block_end 帧戳（同一事件同源）', closed?.endTime === blockEnd0,
    `snapshot=${String(closed?.endTime)} frame=${blockEnd0}`)
  check('B1 闭合块正文 = block_end 全量体', closed?.text === '深呼吸。')
  const open = snap.blocks.find((b) => b.contentIndex === 1)
  check('B1 未闭合思考块 startTime = thinking_start 帧戳', open?.startTime === thinkStart1)
  check('B1 未闭合思考块 endTime 缺省（不是 0、不是当前时刻）', open?.endTime === undefined,
    `endTime=${String(open?.endTime)}`)
  const tool = snap.tools.find((t) => t.toolCallId === 'tc-b1')
  check('B1 运行中工具 startTime = tool_call_start 帧戳', tool?.startTime === toolStart,
    `snapshot=${String(tool?.startTime)} frame=${toolStart}`)

  route(frames[toolCallEndAt]!)
  check('B1 tool_call_end 后工具退出在飞快照', tracker.snapshot().tools.every((t) => t.toolCallId !== 'tc-b1'))
}

// ── B2：materialize-continuity（filelog 建块 + 切回快照重建）──────────────────────────

function caseMaterializeContinuity(): void {
  const sid = 'probe-b2'
  const T0 = 1_700_000_200_000
  const store = createFilelogStore(sid)

  applyFrame(store, sid, 'message.message_start', { sessionId: sid, key: 'k1', timestamp: T0 })
  applyFrame(store, sid, 'message.thinking_delta', { sessionId: sid, key: 'k1', delta: 'abc', from: 0, contentIndex: 0, timestamp: T0 + 100 })
  applyFrame(store, sid, 'message.block_end', { sessionId: sid, key: 'k1', contentIndex: 0, type: 'thinking', text: 'abc', timestamp: T0 + 200 })
  applyFrame(store, sid, 'message.tool_call_start', { sessionId: sid, hostKey: 'k1', entry: toolCallStartEntry('tc-b2', 'k1', T0 + 300), timestamp: T0 + 300 })
  applyFrame(store, sid, 'message.tool_call_end', { sessionId: sid, hostKey: 'k1', entry: toolResultEndEntry('tc-b2', T0 + 400), timestamp: T0 + 400 })

  const live = messageById(store, sid, 'k1')
  check('B2 live 思考块 endTime = block_end 帧戳', live?.thinking?.[0]?.endTime === T0 + 200,
    `endTime=${String(live?.thinking?.[0]?.endTime)}`)
  check('B2 live 思考块 startTime 为数值（帧戳）', typeof live?.thinking?.[0]?.startTime === 'number')
  check('B2 live 消息 timestamp 为数值（message_start 帧戳）', live?.timestamp === T0)
  const liveTool = live?.toolCalls?.find((t) => t.id === 'tc-b2')
  check('B2 live 工具起止 = tool_call 帧戳', liveTool?.startTime === T0 + 300 && liveTool?.endTime === T0 + 400)

  // 切回快照（pathVersion n+1）：期间 Date.now 被替换为 T0+10 分钟，materialize 不得重盖章
  const fake = T0 + 10 * 60_000
  const s0 = T0 + 60_000
  const s1 = T0 + 60_100
  const s2 = T0 + 60_300
  const s3 = T0 + 60_500
  withFakeNow(fake, () => {
    store.applySnapshot(sid, {
      messages: [],
      pathVersion: { instance: 'i', n: 2 },
      watermark: 0,
      windowStartOrdinal: 0,
      inflight: {
        state: 'known-present',
        openMessages: [{ key: 'k1', timestamp: s0 }],
        blocks: [{ key: 'k1', contentIndex: 0, type: 'thinking', text: 'abc', startTime: s1, endTime: s2 }],
        tools: [{ key: 'tc-b2', toolCallId: 'tc-b2', outputTail: '', hostKey: 'k1', startTime: s3 }],
      },
    } as HistorySnapshot)
  })
  const rebuilt = messageById(store, sid, 'k1')
  check('B2 重建 startTime = 快照值（≠ 被替换的当前时刻）', rebuilt?.thinking?.[0]?.startTime === s1,
    `startTime=${String(rebuilt?.thinking?.[0]?.startTime)} fake=${fake}`)
  check('B2 重建 endTime = 快照值', rebuilt?.thinking?.[0]?.endTime === s2)
  check('B2 重建消息 timestamp = 快照值（turn 起点不跳变）', rebuilt?.timestamp === s0,
    `timestamp=${String(rebuilt?.timestamp)} fake=${fake}`)
  const rebuiltTool = rebuilt?.toolCalls?.find((t) => t.id === 'tc-b2')
  check('B2 重建工具 startTime = 快照值', rebuiltTool?.startTime === s3)
}

// ── B3：missing-timestamp（旧形态快照缺值省略）───────────────────────────────────────

/** 桌面聚合侧（trace-window 切段计数）：构造单消息并按段返回 totalDurationMs。 */
function aggSegDurationOf(base: number, thinking: Array<Record<string, unknown>>, toolCalls: Array<Record<string, unknown>>): number {
  const msg = {
    id: 'm-agg', role: 'assistant', content: '', status: 'streaming', timestamp: base,
    ...(thinking.length > 0 ? { thinking } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    contentBlocks: [
      ...thinking.map((th) => ({ type: 'thinking', refId: th.id })),
      ...toolCalls.map((tc) => ({ type: 'toolCall', refId: tc.id })),
    ],
  } as unknown as Message
  const segs = splitProcessSegments(flattenTurnBlocks([msg]))
  return segs[0]?.counts.totalDurationMs ?? Number.NaN
}

function caseMissingTimestamp(): void {
  const sid = 'probe-b3'
  const fake = 2_000_000_000_000
  const store = createChatStore()
  withFakeNow(fake, () => {
    store.applySnapshot(sid, {
      messages: [],
      pathVersion: { instance: 'i', n: 1 },
      watermark: 0,
      windowStartOrdinal: 0,
      inflight: {
        state: 'known-present',
        openMessages: [{ key: 'k-old' }],
        blocks: [{ key: 'k-old', contentIndex: 0, type: 'thinking', text: 'legacy' }],
        tools: [{ key: 'tc-old', toolCallId: 'tc-old', outputTail: 'tail', hostKey: 'k-old' }],
      },
    } as HistorySnapshot)
  })
  const old = messageById(store, sid, 'k-old')
  check('B3 旧快照思考块 startTime / endTime 均缺省', firstThinkingStart(old) === undefined && firstThinkingEnd(old) === undefined,
    `startTime=${String(firstThinkingStart(old))} endTime=${String(firstThinkingEnd(old))}`)
  check('B3 缺值不判进行中（isThinkingStreaming=false）', isThinkingStreaming({ startTime: undefined, endTime: undefined }) === false)
  const oldTool = toolCallIn(old, 'tc-old')
  check('B3 旧快照工具块无 endTime', oldTool?.endTime === undefined)
  check('B3 旧快照工具 startTime 缺省（真省略不产 0 哨兵，F1/E13 缺值省略口径）', oldTool?.startTime === undefined,
    `startTime=${String(oldTool?.startTime)} fake=${fake}`)
  check('B3 缺值时长位省略（toolDurationLabel 空串）', toolDurationLabel(oldTool) === '')
  check('B3 null / undefined / 单缺任一字段均空串',
    toolDurationLabel(null) === ''
    && toolDurationLabel(undefined) === ''
    && toolDurationLabel({ startTime: 1000 }) === ''
    && toolDurationLabel({ endTime: 2000 }) === '')
  check('B3 消息 timestamp 以 0 承载（turn 元信息显示侧守卫省略）', old?.timestamp === 0)

  // core turn 聚合：缺起止的工具块在 endedAt 的 max 中显式跳过
  const base = 1_700_000_300_000
  const refMessage = { id: 'm-ref', role: 'assistant', content: '', status: 'complete', timestamp: base, endedAt: base + 5000 } as Message
  const gapTool = (extra: Record<string, unknown>): Message =>
    ({
      id: `m-gap-${String(extra.startTime)}`, role: 'assistant', content: '', status: 'complete', timestamp: base + 100,
      toolCalls: [{ id: 'tc-gap', toolName: 'tool', input: {}, status: 'running', ...extra }],
    } as Message)
  const turnOf = (...assistants: Message[]) => deriveTurnAggregates({ index: 0, user: null, assistants } as Parameters<typeof deriveTurnAggregates>[0])
  check('B3 缺起止工具块：endedAt = 自身 timestamp（max 跳过）', turnOf(gapTool({ startTime: 0 })).endedAt === base + 100,
    `endedAt=${String(turnOf(gapTool({ startTime: 0 })).endedAt)}`)
  check('B3 真缺省（无 startTime 字段）同样跳过', turnOf(gapTool({})).endedAt === base + 100)
  check('B3 缺起止工具块不影响跨消息 endedAt', turnOf(refMessage, gapTool({ startTime: 0 })).endedAt === base + 5000)
  check('B3 正向对照：带起止工具块参与 max（守卫非空转）',
    turnOf({ ...refMessage, id: 'm-full', toolCalls: [{ id: 'tc-full', toolName: 'tool', input: {}, status: 'completed', startTime: base + 8000, endTime: base + 9000 }] } as Message).endedAt === base + 9000)

  // 桌面聚合侧（trace-window 切段计数）：缺值块时长贡献省略——思考/工具同一条口径，任一
  // 时刻缺失按 0 贡献（不 NaN、不巨值），双值齐备才计入（时长位省略的聚合面锚点）
  check('B3 桌面聚合缺值省略：缺起止思考/工具块 totalDurationMs 贡献 0（时长位空，非 NaN / 非巨值）',
    aggSegDurationOf(base, [{ id: 'th-agg0', content: '', collapsed: false }], [{ id: 'tc-agg0', toolName: 'read', input: {}, status: 'running' }]) === 0,
    `totalDurationMs=${String(aggSegDurationOf(base, [{ id: 'th-agg0', content: '', collapsed: false }], [{ id: 'tc-agg0', toolName: 'read', input: {}, status: 'running' }]))}`)
  check('B3 桌面聚合正向对照：双值齐备块计入 totalDurationMs（守卫非空转）',
    aggSegDurationOf(base, [{ id: 'th-agg1', content: '', collapsed: false, startTime: base + 100, endTime: base + 600 }], []) === 500)

  // 反向：带时间戳快照 → 时长位产出 end − start 文本
  const sid2 = 'probe-b3-stamped'
  const b0 = base + 1000
  const b1 = base + 2000
  const b2 = base + 5500
  const b3 = base + 3000
  store.applySnapshot(sid2, {
    messages: [],
    pathVersion: { instance: 'j', n: 1 },
    watermark: 0,
    windowStartOrdinal: 0,
    inflight: {
      state: 'known-present',
      openMessages: [{ key: 'k-new', timestamp: b0 }],
      blocks: [{ key: 'k-new', contentIndex: 0, type: 'thinking', text: 'x', startTime: b1, endTime: b2 }],
      tools: [{ key: 'tc-new', toolCallId: 'tc-new', outputTail: '', hostKey: 'k-new', startTime: b3 }],
    },
  } as HistorySnapshot)
  const stamped = messageById(store, sid2, 'k-new')
  check('B3 带戳思考块起止搬运', firstThinkingStart(stamped) === b1 && firstThinkingEnd(stamped) === b2)
  check('B3 带戳时长位产出 end − start 文本（思考 formatDuration 4s / 工具 label 2.5s）',
    formatDuration(b2 - b1) === '4s' && toolDurationLabel({ startTime: b3, endTime: b3 + 2500 }) === '2.5s')
  check('B3 有 start 无 end 判进行中（反向守卫仍有效）', isThinkingStreaming({ startTime: b1 }) === true)
}

// ── B6 子集 / B7：两条 live 链的帧戳主路径 + 无戳回退 + 静态扫描联跑 ────────────────────

/** filelog 生产路径：thinking_start 登记戳取用序（登记 → 建块帧戳 → 接收时刻回退）。 */
function runFilelogFrameClock(): void {
  const sid = 'probe-b7-filelog'
  const fake = 2_000_000_000_000
  const t = 1_700_000_400_000
  const store = createFilelogStore(sid)
  withFakeNow(fake, () => {
    applyFrame(store, sid, 'message.message_start', { sessionId: sid, key: 'k1', timestamp: t })
    applyFrame(store, sid, 'message.thinking_start', { sessionId: sid, contentIndex: 0, timestamp: t + 10 })
    applyFrame(store, sid, 'message.thinking_delta', { sessionId: sid, key: 'k1', delta: 'x', from: 0, contentIndex: 0, timestamp: t + 20 })
    applyFrame(store, sid, 'message.thinking_start', { sessionId: sid, contentIndex: 1, timestamp: t + 30 })
    applyFrame(store, sid, 'message.delta_batch', { sessionId: sid, progress: [{ key: 'k1', contentIndex: 1, bytes: 2, chars: 1 }], timestamp: t + 40 })
    applyFrame(store, sid, 'message.block_end', { sessionId: sid, key: 'k1', contentIndex: 0, type: 'thinking', text: 'x', timestamp: t + 50 })
    applyFrame(store, sid, 'message.tool_call_start', { sessionId: sid, hostKey: 'k1', entry: toolCallStartEntry('tc-b7', 'k1', t + 60), timestamp: t + 60 })
    applyFrame(store, sid, 'message.tool_call_end', { sessionId: sid, hostKey: 'k1', entry: toolResultEndEntry('tc-b7', t + 70), timestamp: t + 70 })
  })
  const stamped = messageById(store, sid, 'k1')
  check('filelog 消息 timestamp = message_start 帧戳（≠ 被替换的 Date.now）', stamped?.timestamp === t)
  check('filelog thinking_start 登记戳优先于 delta 帧戳', stamped?.thinking?.[0]?.startTime === t + 10,
    `startTime=${String(stamped?.thinking?.[0]?.startTime)} 期望登记戳 ${t + 10}（≠ delta 帧戳 ${t + 20}）`)
  check('filelog progress 先到建块取 thinking_start 登记戳', stamped?.thinking?.[1]?.startTime === t + 30,
    `startTime=${String(stamped?.thinking?.[1]?.startTime)} 期望登记戳 ${t + 30}（≠ progress 帧戳 ${t + 40}）`)
  check('filelog block_end endTime = 帧戳', stamped?.thinking?.[0]?.endTime === t + 50)
  const stampedTool = stamped?.toolCalls?.find((tool) => tool.id === 'tc-b7')
  check('filelog 工具起止 = tool_call 帧戳', stampedTool?.startTime === t + 60 && stampedTool?.endTime === t + 70)

  // 无戳帧回退（S1 裁定的兼容回退形态）+ filelog block_end 缺戳留缺省（trunk 形态）
  withFakeNow(fake, () => {
    applyFrame(store, sid, 'message.message_start', { sessionId: sid, key: 'k3' })
    applyFrame(store, sid, 'message.thinking_start', { sessionId: sid, contentIndex: 0 })
    applyFrame(store, sid, 'message.thinking_delta', { sessionId: sid, key: 'k3', delta: 'y', from: 0, contentIndex: 0 })
    applyFrame(store, sid, 'message.block_end', { sessionId: sid, key: 'k3', contentIndex: 0, type: 'thinking', text: 'y' })
  })
  const fallback = messageById(store, sid, 'k3')
  check('无戳 message_start：timestamp 回退接收时刻（>0 且 = 被替换的 Date.now）', fallback?.timestamp === fake)
  check('无戳建块：startTime 回退接收时刻（>0）', fallback?.thinking?.[0]?.startTime === fake,
    `startTime=${String(fallback?.thinking?.[0]?.startTime)} fake=${fake}`)
  check('filelog 无戳 block_end：endTime 留缺省（不回退——与 legacy 刻意不对称，断言别写反）',
    fallback?.thinking?.[0]?.endTime === undefined,
    `endTime=${String(fallback?.thinking?.[0]?.endTime)}（不得 = fake ${fake}）`)
}

/** legacy 对照路径（无 pathVersion 分区 → effects registry / block-close）。 */
function runLegacyFrameClock(): void {
  const sid = 'probe-b7-legacy'
  const fake = 2_000_000_100_000
  const l = 1_700_000_500_000
  const store = createChatStore() // 无快照 → legacy 分区
  withFakeNow(fake, () => {
    applyFrame(store, sid, 'message.message_start', { sessionId: sid, key: 'L1', timestamp: l })
    applyFrame(store, sid, 'message.thinking_start', { sessionId: sid, contentIndex: 0, timestamp: l + 10 })
    applyFrame(store, sid, 'message.thinking_delta', { sessionId: sid, key: 'L1', delta: 'z', from: 0, contentIndex: 0, timestamp: l + 20 })
    applyFrame(store, sid, 'message.block_end', { sessionId: sid, key: 'L1', contentIndex: 0, type: 'thinking', text: 'z', timestamp: l + 30 })
    applyFrame(store, sid, 'message.tool_call_start', { sessionId: sid, entry: toolCallStartEntry('tc-l7', 'L1', l + 40), timestamp: l + 40 })
    applyFrame(store, sid, 'message.tool_call_end', { sessionId: sid, entry: toolResultEndEntry('tc-l7', l + 50), timestamp: l + 50 })
    // legacy 无戳 block_end → 缺戳回退 Date.now（与 filelog 留缺省刻意不对称的对照面）；
    // 带 key 走就地更新路径（无 key 的块闭合走追加副本防御形态，非本断言目标）
    applyFrame(store, sid, 'message.thinking_start', { sessionId: sid, contentIndex: 1 })
    applyFrame(store, sid, 'message.block_end', { sessionId: sid, key: 'L1', contentIndex: 1, type: 'thinking', text: '' })
  })
  const message = messageById(store, sid, 'L1')
  check('legacy 消息 timestamp = message_start 帧戳', message?.timestamp === l)
  check('legacy thinking_start 建块 = 帧戳', message?.thinking?.[0]?.startTime === l + 10)
  check('legacy block_end endTime = 帧戳', message?.thinking?.[0]?.endTime === l + 30)
  const legacyTool = message?.toolCalls?.find((tool) => tool.id === 'tc-l7')
  check('legacy 工具起止 = tool_call 帧戳', legacyTool?.startTime === l + 40 && legacyTool?.endTime === l + 50)
  check('legacy 无戳 block_end：endTime 回退接收时刻（刻意不对称的对照面）', message?.thinking?.[1]?.endTime === fake,
    `endTime=${String(message?.thinking?.[1]?.endTime)} fake=${fake}`)
}

/** 与静态扫描联跑：live 链无 Date.now 主路径 → no-forged-clock.mjs exit 0。 */
function runScannerJoin(label: string): void {
  const scannerPath = fileURLToPath(new URL('./no-forged-clock.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [scannerPath], { stdio: ['ignore', 'ignore', 'pipe'] })
  check(`${label}静态扫描联跑 exit 0（no-forged-clock）`, run.status === 0,
    `exit=${String(run.status)} stderr=${String(run.stderr).slice(0, 400)}`)
}

function caseThinkingStartStamp(): void {
  runFilelogFrameClock()
}

function caseLiveChainFrameClock(): void {
  runFilelogFrameClock()
  runLegacyFrameClock()
  runScannerJoin('B7 ')
}

// ── B8：finalize-join（F11 三段并入 + 无 live 不伪造）─────────────────────────────────

function caseFinalizeJoin(): void {
  const sid = 'probe-b8'
  const fake = 2_000_000_200_000
  const t = 1_700_000_600_000
  const entryId = 'e-b8'
  const liveEntry: PiMessageEntry = {
    type: 'message',
    id: entryId,
    parentId: null,
    timestamp: ISO(t + 100),
    message: {
      role: 'assistant',
      // pi ThinkingContent 无时间字段：entry 的 thinking part 不含起止（重建块无时刻来源）
      content: [{ type: 'thinking', thinking: 'deep thought' }, { type: 'text', text: 'answer' }],
      timestamp: t + 100,
    },
  }
  const store = createFilelogStore(sid)

  // live：帧戳建思考块并闭合
  withFakeNow(fake, () => {
    applyFrame(store, sid, 'message.message_start', { sessionId: sid, key: 'k1', timestamp: t })
    applyFrame(store, sid, 'message.thinking_start', { sessionId: sid, contentIndex: 0, timestamp: t + 10 })
    applyFrame(store, sid, 'message.thinking_delta', { sessionId: sid, key: 'k1', delta: 'deep thought', from: 0, contentIndex: 0, timestamp: t + 20 })
    applyFrame(store, sid, 'message.block_end', { sessionId: sid, key: 'k1', contentIndex: 0, type: 'thinking', text: 'deep thought', timestamp: t + 30 })
    // live message_end（无 ordinal，entry 不含起止时刻）→ 定稿重建 join
    applyFrame(store, sid, 'message.message_end', { sessionId: sid, key: 'k1', entry: liveEntry })
  })
  const pending = messageById(store, sid, 'k1')
  check('B8 待确认层思考块 startTime = live 登记值（不随定稿消失）', firstThinkingStart(pending) === t + 10,
    `startTime=${String(firstThinkingStart(pending))} 期望 ${t + 10}`)
  check('B8 待确认层思考块 endTime = block_end live 值', firstThinkingEnd(pending) === t + 30)
  check('B8 待确认层正文来自 entry 权威体', pending?.content === 'answer' && firstThinkingContent(pending) === 'deep thought')

  // 确认落持久层：entryId 别名迁移 + join
  withFakeNow(fake, () => {
    applyFrame(store, sid, 'message.entry_appended', { sessionId: sid, ordinal: 0, entryId, key: 'k1', type: 'message', entry: liveEntry })
  })
  const confirmed = messageById(store, sid, 'k1')
  check('B8 持久层消息仍带 live 起止（确认路径 join）', firstThinkingStart(confirmed) === t + 10 && firstThinkingEnd(confirmed) === t + 30,
    `start=${String(firstThinkingStart(confirmed))} end=${String(firstThinkingEnd(confirmed))}`)

  // 切回快照（runtime 形态：messages 为 replayEntries 产物无起止，inflight known-empty）整体替换
  const replayed = replayEntries([liveEntry as PiEntry]).messages[0]
  check('B8 前置：重放产物思考块无起止（无时间事实可搬运）', firstThinkingStart(replayed) === undefined && firstThinkingEnd(replayed) === undefined)
  withFakeNow(fake, () => {
    store.applySnapshot(sid, {
      // filelog 快照 messages 必带 ordinal（契约：缺序号的持久层消息被丢弃）；
      // 重放产物无起止，起止只能来自 finalizedThinkingTimes join
      messages: [{ ...replayed, ordinal: 0 }],
      pathVersion: { instance: 'i', n: 2 },
      watermark: 0,
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    } as HistorySnapshot)
  })
  const restored = messageById(store, sid, entryId)
  check('B8 切回快照重建后 join 保留（同进程定稿后切回时长连续）', firstThinkingStart(restored) === t + 10 && firstThinkingEnd(restored) === t + 30,
    `start=${String(firstThinkingStart(restored))} end=${String(firstThinkingEnd(restored))} fake=${fake}`)

  // 反向：无 live 记录的消息（直接重放文件）仍无起止，不伪造
  const sid2 = 'probe-b8-nolive'
  store.applySnapshot(sid2, {
    messages: [{ ...replayEntries([liveEntry as PiEntry]).messages[0], ordinal: 0 }],
    pathVersion: { instance: 'z', n: 1 },
    watermark: 0,
    windowStartOrdinal: 0,
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
  } as HistorySnapshot)
  const noLive = messageById(store, sid2, entryId)
  check('B8 无 live 记录：重放消息思考块无起止（不伪造当前时刻）',
    firstThinkingStart(noLive) === undefined && firstThinkingEnd(noLive) === undefined,
    `start=${String(firstThinkingStart(noLive))} end=${String(firstThinkingEnd(noLive))}`)
}

const CASE_RUNNERS: Record<string, () => void | Promise<void>> = {
  'tool-duration-reload': caseToolDurationReload,
  'tool-duration-live': caseToolDurationLive,
  'runtime-stamp': caseRuntimeStamp,
  'materialize-continuity': caseMaterializeContinuity,
  'missing-timestamp': caseMissingTimestamp,
  'live-chain-frame-clock': caseLiveChainFrameClock,
  'thinking-start-stamp': caseThinkingStartStamp,
  'stamp-convergence': caseLiveChainFrameClock,
  'finalize-join': caseFinalizeJoin,
}

function parseCaseArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--case') return argv[i + 1]
    if (arg?.startsWith('--case=')) return arg.slice('--case='.length)
  }
  return undefined
}

const name = parseCaseArg(process.argv.slice(2))
if (name === undefined || CASE_RUNNERS[name] === undefined) {
  console.error(`usage: tsx scripts/acceptance/inflight-time/probe.mts --case <${Object.keys(CASE_RUNNERS).join('|')}>`)
  process.exit(2)
}
await CASE_RUNNERS[name]()
if (failures.length > 0) {
  console.error(`PROBE FAIL ${name} (${failures.length} check(s) failed)`)
  process.exit(1)
}
console.log(`PROBE PASS ${name}`)
