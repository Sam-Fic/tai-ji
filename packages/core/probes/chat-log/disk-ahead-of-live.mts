/**
 * C3 轻量探针（acceptance.md C3 行）：脱敏 fixture ③——磁盘领先 live 帧：快照（W）已含
 * A187，随后 A187 的 message_end 记录（seq ≤ W）与 delta 到达；再测 A204（message_start
 * seq ≤ W，message_end seq > W）；断言各恰好一份、A204 不丢、isGenerating 保持 true 到
 * 回合结束。
 *
 * 断言（↔ 探针位置）：
 * - A187 的 message_end 记录（seq 480 ≤ W 500）→ applyRecord no-op 门丢弃（快照已承载），
 *   A187 恰一份、正文不被陈旧帧改写（staleRecord 段）
 * - A187 的陈旧 delta → 不复制到 A187 自身（A187 正文恒 400）；收敛投影不被它污染
 *   （A204 的 message_end 权威体重建后正文恒为权威值）。NOTE：legacy text_delta 帧无偏移
 *   锚（event-adapter deltaUpdateMessage 只带 delta/contentIndex），陈旧 delta 会瞬态落到
 *   末位 assistant——design.md 契约要点 5 的偏移门控随 delta_batch（perf-batch 枝）落地，
 *   现状以「权威体重建收敛」承接，详见 docs/chat-log/t1-rootcause.md 新增发现
 * - A204 的 message_start 记录（seq 490 ≤ W）→ no-op；A204 由快照 inflight 物化承载，
 *   恰一份不丢（staleStart 段）
 * - A204 的 message_end 记录（seq 520 > W）→ 按 live key 原位重建：恰一份、权威正文 +
 *   usage 落位（finalize 段）
 * - isGenerating：快照 inflight 非空 → true；A204 定稿后（工具执行窗口形态）仍 true；
 *   turn_complete 后 false（inFlight 段）
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/disk-ahead-of-live.mts
 * 预期：exit:0;contains:SINGLE_COPY;contains:A204_PRESENT
 */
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
  userEntry,
} from './_lib.mts'

const SID = 'probe-c3'
const W = 500
const A187_TEXT_LEN = 400
const A187_TOKENS = 100
const A204_KEY = 'a-live-204'
const A204_INFLIGHT_LEN = 120
const A204_FINAL_LEN = 150
const A204_TOKENS = 40

function main(): void {
  const { store, dispose } = makeStore()
  try {
    // ── 1. 快照（W=500，anchor=f-u101）：fold（user + A187 定稿）⊕ A204 在飞物化 ──
    const logEntries = [
      userEntry('f-u101', 'x'.repeat(24), 1_700_000_100_000),
      assistantEntry('f-a187', {
        text: 'x'.repeat(A187_TEXT_LEN),
        usage: { input: 10, output: A187_TOKENS },
        timestamp: 1_700_000_100_500,
      }),
    ]
    store.applySnapshot(SID, {
      messages: foldSnapshotMessages(logEntries, [
        { key: A204_KEY, contentIndex: 0, type: 'text', text: 'x'.repeat(A204_INFLIGHT_LEN) },
      ]),
      inflight: {
        blocks: [{ key: A204_KEY, contentIndex: 0, type: 'text', text: 'x'.repeat(A204_INFLIGHT_LEN) }],
        tools: [],
      },
      epoch: 1,
      watermark: W,
      anchorEntryId: 'f-u101',
    })
    let msgs = store.getMessages(SID)
    assertEqual(msgs.length, 3, 'snapshot message count (user + A187 + A204 inflight)')
    assertEqual(msgs.filter((m) => m.id === 'f-a187').length, 1, 'A187 copies at snapshot')
    assertEqual(msgs.filter((m) => m.id === A204_KEY).length, 1, 'A204 copies at snapshot')
    assertTrue(store.isGenerating(SID) === true, 'isGenerating true while inflight present')

    // ── 2. 陈旧 live 帧：A187 的 message_end 记录（seq ≤ W）→ no-op ──
    store.applyRecord(SID, rec(SID, 'message.message_end', 480, 1, {
      key: 'a-live-187',
      entry: assistantEntry(undefined, { text: 'x'.repeat(A187_TEXT_LEN), usage: { input: 10, output: A187_TOKENS } }),
    }))
    msgs = store.getMessages(SID)
    assertEqual(msgs.filter((m) => m.usage?.outputTokens === A187_TOKENS).length, 1, 'A187 copies after stale message_end')
    assertEqual(msgs.find((m) => m.id === 'f-a187')?.content.length, A187_TEXT_LEN, 'A187 text untouched by stale record')

    // ── 3. 陈旧 live 帧：A187 的 delta（无 seq）→ 不复制到 A187、不污染收敛投影 ──
    store.applyRecord(SID, hint(SID, 'message.text_delta', { delta: 'y'.repeat(10), contentIndex: 0 }))
    msgs = store.getMessages(SID)
    assertEqual(msgs.find((m) => m.id === 'f-a187')?.content.length, A187_TEXT_LEN, 'A187 text untouched by stale delta')
    assertEqual(msgs.length, 3, 'no extra bubble from stale delta')

    // ── 4. 陈旧 live 帧：A204 的 message_start（seq ≤ W）→ no-op（快照已物化 A204） ──
    store.applyRecord(SID, rec(SID, 'message.message_start', 490, 1, { key: A204_KEY, role: 'assistant' }))
    msgs = store.getMessages(SID)
    assertEqual(msgs.filter((m) => m.id === A204_KEY).length, 1, 'A204 copies after stale message_start')

    // ── 5. A204 在飞 delta + message_end 记录（seq > W）→ 原位重建、权威体落位 ──
    store.applyRecord(SID, hint(SID, 'message.text_delta', { delta: 'z'.repeat(30), contentIndex: 0 }))
    assertTrue(store.isGenerating(SID) === true, 'isGenerating true in tool-execution window (message_end applied, turn_complete pending)')
    store.applyRecord(SID, rec(SID, 'message.message_end', 520, 1, {
      key: A204_KEY,
      entry: assistantEntry(undefined, {
        text: 'x'.repeat(A204_FINAL_LEN),
        usage: { input: 5, output: A204_TOKENS },
        timestamp: 1_700_000_102_000,
      }),
    }))
    msgs = store.getMessages(SID)
    const a204 = msgs.find((m) => m.id === A204_KEY)
    assertEqual(msgs.filter((m) => m.id === A204_KEY).length, 1, 'A204 copies after message_end')
    assertEqual(a204?.content.length, A204_FINAL_LEN, 'A204 authoritative text after message_end')
    assertEqual(a204?.usage?.outputTokens, A204_TOKENS, 'A204 usage after message_end')
    assertEqual(a204?.status, 'complete', 'A204 status after message_end')
    assertEqual(msgs.filter((m) => m.usage?.outputTokens === A187_TOKENS).length, 1, 'A187 copies after convergence')
    assertTrue(store.isGenerating(SID) === true, 'isGenerating still true before turn_complete')

    // ── 6. turn_complete → 回合在途复位 ──
    store.applyRecord(SID, rec(SID, 'message.turn_complete', 530, 1, { key: 'turn-1', reason: 'stop' }))
    assertTrue(store.isGenerating(SID) === false, 'isGenerating false after turn_complete')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.watermark, W, 'watermark unchanged by stale frames')

    console.log(`[c3] A187 copies=1 (text ${A187_TEXT_LEN}) A204 copies=1 (text ${A204_FINAL_LEN}, usage ${A204_TOKENS})`)
    console.log('[c3] NOTE stale text_delta carries no offset anchor (legacy frame) — transient misattribution onto the last assistant is healed by the message_end rebuild; offset gate lands with delta_batch (perf-batch)')
    markers('SINGLE_COPY', 'A204_PRESENT')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    dispose()
  }
}

main()
