/**
 * C1 轻量探针（acceptance.md C1 行）：脱敏 fixture ① midturn-7plus7 —— 真实帧驱动 live
 * 分区（7 条已定稿 assistant + A204 在飞），快照到达触发重同步。
 *
 * 断言（↔ 探针位置）：
 * - 投影 ≡ 单份：快照整体替换后 A187（usage 4133）恰一条、A204（live key）恰一条
 *   （postSnapshot 段；合并启发式已退役，无第二条拼接路径）
 * - outputTokens 不双计：快照时刻轮头 = 4133（A187 单份，非事故签名 8604）；A204 的
 *   message_end 记录（seq > W）到达后收敛到 4471（4133 + 338，A204 恰一次）
 * - 过程段计数 [0/1, 2/2, 5/5, 2/2]（turn4..turn7 的 [工具步数/思考数]）
 * - A204 仍在（快照 inflight 物化 + 后续 message_end 按 key 原位重建）
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/midturn-reconcile.mts
 * 预期：exit:0;contains:USAGE_4471;contains:NO_DUPLICATE
 */
import { toRenderItems } from '../../src/domain/chat/message-turns'
import { deriveTurnAggregates } from '../../src/domain/chat/turn-aggregates'
import { flattenTurnBlocks } from '../../src/domain/chat/trace-window'
import { splitProcessSegments } from '../../src/domain/chat/trace-window'
import type { Message, PiEntry } from '@taiji/shared'
import {
  assistantEntry,
  assertEqual,
  assertTrue,
  fail,
  foldSnapshotMessages,
  hint,
  makeStore,
  markers,
  rec,
  readFixture,
  userEntry,
} from './_lib.mts'

const SID = 'probe-c1'
const ACCIDENT_SIGNATURE = 8604 // 2×4133(A187 双份) + 338(A204)
const A187_TOKENS = 4133
const A204_TOKENS = 338
const SNAPSHOT_W = 1870
const BASELINE_W = 1800

interface FixtureFinalized {
  turn: number
  fileId: string
  role: string
  textLen: number
  outputTokens?: number
}
interface FixtureShape {
  finalized: FixtureFinalized[]
  inflight: { liveKey: string; outputTokens: number; textLen: number }
  snapshot: { epoch: number; watermark: number; anchorEntryId: string }
}

/** 每回合的过程块规格（思考数 / 工具数）——fixture 只留块长度，过程结构由本探针按
 *  acceptance 的过程段计数预期构造：turn1-3 纯正文，turn4..7 = [0/1, 2/2, 5/5, 2/2]。 */
const PROCESS_SPEC: Record<number, { thinking: number; tools: number }> = {
  1: { thinking: 0, tools: 0 },
  2: { thinking: 0, tools: 0 },
  3: { thinking: 0, tools: 0 },
  4: { thinking: 1, tools: 0 },
  5: { thinking: 2, tools: 2 },
  6: { thinking: 5, tools: 5 },
  7: { thinking: 2, tools: 2 },
}

function finalizedEntry(f: FixtureFinalized): PiEntry {
  const spec = PROCESS_SPEC[f.turn] ?? { thinking: 0, tools: 0 }
  const body = 'x'.repeat(f.textLen)
  return f.role === 'user'
    ? userEntry(f.fileId, body, 1_700_000_000_000 + f.turn * 1000)
    : assistantEntry(f.fileId, {
      text: body,
      thinking: Array.from({ length: spec.thinking }, (_, i) => `t${f.turn}-${i}`),
      tools: Array.from({ length: spec.tools }, (_, i) => ({ id: `call-${f.turn}-${i}` })),
      ...(f.outputTokens !== undefined ? { usage: { input: 10, output: f.outputTokens } } : {}),
      timestamp: 1_700_000_000_000 + f.turn * 1000 + 500,
    })
}

function turnsOf(messages: Message[]) {
  return toRenderItems(messages).filter((i) => i.kind === 'turn').map((i) => (i.kind === 'turn' ? i.turn : undefined))
}

function lastTurnTokens(messages: Message[]): number {
  const turns = turnsOf(messages)
  const last = turns[turns.length - 1]
  return last ? deriveTurnAggregates(last).generatedTokens : 0
}

/** 每回合过程段计数 [工具步数, 思考数]（ AggregateSummaryRow 计数口径：步数不计思考）。 */
function processCountsOf(messages: Message[]): string[] {
  return turnsOf(messages).map((turn) => {
    const segments = splitProcessSegments(flattenTurnBlocks(turn!.assistants))
    const steps = segments.reduce((n, s) => n + s.members.filter((m) => m.block.kind !== 'thinking').length, 0)
    const thinking = segments.reduce((n, s) => n + s.counts.thinkingCount, 0)
    return `${steps}/${thinking}`
  })
}

function main(): void {
  const fixture = readFixture<FixtureShape>('midturn-7plus7.json')
  const { store, dispose } = makeStore()
  try {
    const finalized = fixture.finalized
    assertEqual(finalized.length, 14, 'fixture.finalized length')

    // ── 1. 基线：turns 1..6 文件侧消息（种子窗 fold，anchor = f-u101） ──
    const seedEntries = finalized.filter((f) => f.turn <= 6).map(finalizedEntry)
    store.hydrate(
      SID,
      foldSnapshotMessages(seedEntries, []),
      { truncated: true, loadedTurns: 6, totalTurnsEstimate: 7 },
      { epoch: 1, watermark: BASELINE_W, anchorEntryId: 'f-u101' },
    )
    assertEqual(store.getMessages(SID).length, 12, 'baseline message count')

    // ── 2. 真实帧驱动 turn 7 live 分区：user 定稿 + A187 定稿 + A204 在飞 ──
    const turn7 = finalized.filter((f) => f.turn === 7)
    const u701 = turn7.find((f) => f.role === 'user')!
    const a187 = turn7.find((f) => f.role === 'assistant')!
    const a204 = fixture.inflight
    store.applyRecord(SID, rec(SID, 'message.message_end', 1805, 1, {
      key: 'u-live-701',
      entry: userEntry(undefined, 'x'.repeat(u701.textLen), 1_700_000_007_000),
    }))
    store.applyRecord(SID, rec(SID, 'message.message_start', 1810, 1, { key: 'a-live-702', role: 'assistant' }))
    for (let i = 0; i < 3; i += 1) {
      store.applyRecord(SID, hint(SID, 'message.text_delta', { delta: 'x'.repeat(1400), contentIndex: 0 }))
    }
    store.applyRecord(SID, rec(SID, 'message.block_end', 1820, 1, {
      key: 'a-live-702', contentIndex: 0, type: 'text', text: 'x'.repeat(a187.textLen),
    }))
    store.applyRecord(SID, rec(SID, 'message.message_end', 1830, 1, {
      key: 'a-live-702',
      entry: assistantEntry(undefined, {
        text: 'x'.repeat(a187.textLen),
        thinking: Array.from({ length: 2 }, (_, i) => `t7-${i}`),
        tools: [{ id: 'call-7-0' }, { id: 'call-7-1' }],
        usage: { input: 10, output: a187.outputTokens! },
        timestamp: 1_700_000_007_500,
      }),
    }))
    store.applyRecord(SID, rec(SID, 'message.message_start', 1840, 1, { key: a204.liveKey, role: 'assistant' }))
    store.applyRecord(SID, hint(SID, 'message.text_delta', { delta: 'x'.repeat(a204.textLen), contentIndex: 0 }))

    const live = store.getMessages(SID)
    assertEqual(live.length, 15, 'live partition count before snapshot')
    assertEqual(live.filter((m) => m.content.length === a187.textLen && m.role === 'assistant').length, 1, 'A187 copies before snapshot')
    assertEqual(lastTurnTokens(live), A187_TOKENS, 'turn7 tokens before snapshot')
    assertTrue(lastTurnTokens(live) !== ACCIDENT_SIGNATURE, 'accident signature must not appear')

    // ── 3. 快照到达（W=1870，anchor=f-u101 → 锚落首条 = 整体替换；无合并路径） ──
    const logEntries: PiEntry[] = [
      ...seedEntries,
      userEntry(undefined, 'x'.repeat(u701.textLen), 1_700_000_007_000),
      assistantEntry(undefined, {
        text: 'x'.repeat(a187.textLen),
        thinking: Array.from({ length: 2 }, (_, i) => `t7-${i}`),
        tools: [{ id: 'call-7-0' }, { id: 'call-7-1' }],
        usage: { input: 10, output: a187.outputTokens! },
        timestamp: 1_700_000_007_500,
      }),
    ]
    store.applySnapshot(SID, {
      messages: foldSnapshotMessages(logEntries, [{ key: a204.liveKey, contentIndex: 0, type: 'text', text: 'x'.repeat(a204.textLen) }]),
      epoch: fixture.snapshot.epoch,
      watermark: fixture.snapshot.watermark,
      anchorEntryId: fixture.snapshot.anchorEntryId,
    })

    const after = store.getMessages(SID)
    assertEqual(after.length, 15, 'projection count after snapshot')
    assertEqual(after.filter((m) => m.usage?.outputTokens === A187_TOKENS).length, 1, 'A187 copies after snapshot')
    assertEqual(after.filter((m) => m.id === a204.liveKey).length, 1, 'A204 copies after snapshot')
    assertEqual(after.find((m) => m.id === a204.liveKey)?.content, 'x'.repeat(a204.textLen), 'A204 inflight text')
    assertEqual(lastTurnTokens(after), A187_TOKENS, 'turn7 tokens at snapshot (A187 once, no double count)')
    assertTrue(lastTurnTokens(after) !== ACCIDENT_SIGNATURE, 'accident signature must not appear at snapshot')
    console.log(`[c1] turn7.outputTokens@snapshot=${lastTurnTokens(after)} (accident signature ${ACCIDENT_SIGNATURE} absent)`)

    const counts = processCountsOf(after)
    const tail = counts.slice(-4).join(' ')
    assertEqual(tail, '0/1 2/2 5/5 2/2', 'process segment counts (turn4..turn7)')
    console.log(`[c1] processCounts=${counts.join(' ')}`)

    // ── 4. A204 定稿记录（seq > W）按 key 原位重建 → 收敛到 4471 ──
    store.applyRecord(SID, rec(SID, 'message.message_end', 1890, 1, {
      key: a204.liveKey,
      entry: assistantEntry(undefined, {
        text: 'x'.repeat(a204.textLen),
        usage: { input: 5, output: a204.outputTokens },
        timestamp: 1_700_000_009_000,
      }),
    }))
    store.applyRecord(SID, rec(SID, 'message.turn_complete', 1895, 1, { key: 'turn-7', reason: 'stop' }))

    const converged = store.getMessages(SID)
    assertEqual(converged.filter((m) => m.usage?.outputTokens === A187_TOKENS).length, 1, 'A187 copies after convergence')
    assertEqual(converged.filter((m) => m.id === a204.liveKey).length, 1, 'A204 copies after convergence')
    assertEqual(converged.find((m) => m.id === a204.liveKey)?.usage?.outputTokens, A204_TOKENS, 'A204 usage after message_end')
    assertEqual(lastTurnTokens(converged), A187_TOKENS + A204_TOKENS, 'turn7 tokens after convergence')
    assertTrue(store.isGenerating(SID) === false, 'isGenerating reset after turn_complete')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.watermark, SNAPSHOT_W, 'watermark after snapshot')
    console.log(`[c1] turn7.outputTokens@converged=${lastTurnTokens(converged)} (4133 + 338)`)

    markers('USAGE_4471', 'NO_DUPLICATE')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    dispose()
  }
}

main()
