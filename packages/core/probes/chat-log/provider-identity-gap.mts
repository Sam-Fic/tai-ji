/**
 * C6 轻量探针（acceptance.md C6 行）：provider 缺 identity 三 fixture——message_start 无
 * `responseId`、start 无 end 有、`stopReason:'error'` 的 assistant；经记录折叠后断言投影与
 * 文件重放一致、error assistant 以 error 气泡呈现且 isGenerating 复位、无记录滞留待缺缓冲。
 *
 * 断言（↔ 探针位置）：
 * - fixture ①（start/end 均无 responseId）与 ②（end 有 responseId）：记录驱动的投影 ≡
 *   文件重放（replayEntries 同一 entry 序列；id 按设计异构——live key vs entry 派生 id——
 *   对账只看持久投影字段，design.md 显式不做「跨重启 live key 稳定」）
 * - fixture ③（stopReason:'error' + errorMessage）：assistant 以 error 气泡呈现
 *   （status 'error' + error 非空，apply-entry-convert assistantReplayError 单源）；
 *   turn_complete{reason:'error'} 后 isGenerating 复位（finalizeSession 单一出口）
 * - 无记录滞留：T-c 起待缺缓冲已退役（记录 seq 与 bus 全序同空间，断档不缓冲），不变式换成
 *   「每条记录要么已应用要么被 W 覆盖」——可观察形态 = appliedSeq 等于所投记录最大 seq
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/provider-identity-gap.mts
 * 预期：exit:0;contains:IDENTITY_GAP_OK
 */
import { replayEntries } from '../../src/domain/chat/apply-entry'
import type { PiEntry, PiMessageEntry } from '@taiji/shared'
import {
  assistantEntry,
  assertEqual,
  assertTrue,
  hint,
  makeStore,
  markers,
  normalizeProjection,
  rec,
  userEntry,
} from './_lib.mts'

const SID = 'probe-c6'

/** 记录驱动一个回合（message_start → delta → block_end → message_end），返回投影与文件重放对账。 */
function driveTurnAndCompare(label: string, entry: PiMessageEntry, opts: { withThinkingHint?: boolean } = {}): void {
  const { store, dispose } = makeStore()
  try {
    const user = userEntry('f-u1', 'prompt text', 1_700_002_000_000)
    // live：user 定稿记录 + assistant 占位 + delta + block_end + message_end
    store.applyRecord(SID, rec(SID, 'message.message_end', 2, 1, { key: 'u-live-1', entry: user }))
    store.applyRecord(SID, rec(SID, 'message.message_start', 4, 1, { key: 'a-live-1', role: 'assistant' }))
    if (opts.withThinkingHint === true) {
      store.applyRecord(SID, hint(SID, 'message.thinking_start', { contentIndex: 0 }))
      store.applyRecord(SID, hint(SID, 'message.thinking_delta', { delta: 'reasoning', contentIndex: 0 }))
    }
    store.applyRecord(SID, hint(SID, 'message.text_delta', { delta: 'hello ', contentIndex: 0 }))
    store.applyRecord(SID, hint(SID, 'message.text_delta', { delta: 'world', contentIndex: 0 }))
    store.applyRecord(SID, rec(SID, 'message.block_end', 6, 1, { key: 'a-live-1', contentIndex: 0, type: 'text', text: 'hello world' }))
    store.applyRecord(SID, rec(SID, 'message.message_end', 8, 1, { key: 'a-live-1', entry }))

    const actual = normalizeProjection(store.getMessages(SID))
    const expected = normalizeProjection(replayEntries([user, entry] as PiEntry[]).messages)
    assertEqual(JSON.stringify(actual), JSON.stringify(expected), `${label}: projection == file replay`)

    const st = store.testInternals._foldStatesForTest.get(SID)
    assertEqual(st?.appliedSeq, 8, `${label}: appliedSeq covers all records (no stranded buffer)`)
    assertEqual(st?.records.size, 4, `${label}: all four fed records retained (no snapshot yet, W=0)`)
    console.log(`[c6] ${label}: projection == file replay (roles=${actual.map((m) => m.role).join(',')}, outputTokens=${actual[1]?.outputTokens})`)
  } finally {
    dispose()
  }
}

function main(): void {
  // ── fixture ①：message_start 与 message_end 均无 responseId ──
  driveTurnAndCompare(
    'fixture1 no-responseId',
    assistantEntry('f-a1', { text: 'hello world', usage: { input: 12, output: 7 }, timestamp: 1_700_002_001_000 }),
  )

  // ── fixture ②：start 无 end 有（responseId 只落在 message_end 的 entry.message） ──
  const withResponseId = assistantEntry('f-a2', { text: 'hello world', usage: { input: 12, output: 7 }, timestamp: 1_700_002_001_000 })
  ;(withResponseId.message as Record<string, unknown>).responseId = 'resp-2'
  driveTurnAndCompare('fixture2 end-has-responseId', withResponseId)

  // ── fixture ③：stopReason:'error' 的 assistant ──
  {
    const { store, dispose } = makeStore()
    try {
      const user = userEntry('f-u1', 'prompt text', 1_700_002_000_000)
      store.applyRecord(SID, rec(SID, 'message.message_end', 2, 1, { key: 'u-live-1', entry: user }))
      store.applyRecord(SID, rec(SID, 'message.message_start', 4, 1, { key: 'a-live-1', role: 'assistant' }))
      const errorEntry = assistantEntry(undefined, {
        text: '',
        stopReason: 'error',
        errorMessage: 'upstream 401 unauthorized',
        timestamp: 1_700_002_003_000,
      })
      store.applyRecord(SID, rec(SID, 'message.message_end', 8, 1, { key: 'a-live-1', entry: errorEntry }))
      const beforeTurnComplete = store.getMessages(SID)
      const bubble = beforeTurnComplete[beforeTurnComplete.length - 1]!
      assertEqual(bubble.status, 'error', 'fixture3: error bubble status')
      assertTrue(bubble.error !== undefined && bubble.error.length > 0, 'fixture3: error bubble text present')
      assertTrue(store.isGenerating(SID) === true, 'fixture3: turn still in flight before turn_complete')

      store.applyRecord(SID, rec(SID, 'message.turn_complete', 10, 1, { key: 'turn-1', reason: 'error' }))
      assertTrue(store.isGenerating(SID) === false, 'fixture3: isGenerating reset after turn_complete{error}')
      const st = store.testInternals._foldStatesForTest.get(SID)
      assertEqual(st?.appliedSeq, 10, 'fixture3: appliedSeq covers all records (no stranded buffer)')

      // 文件重放同源：replayEntries 对同 entry 产出同一 error 呈现
      const replayed = replayEntries([user, errorEntry] as PiEntry[]).messages
      const replayedBubble = replayed[replayed.length - 1]!
      assertEqual(replayedBubble.status, 'error', 'fixture3: replay error status matches')
      assertEqual(replayedBubble.error, bubble.error, 'fixture3: replay error text matches live')
      console.log(`[c6] fixture3 error-assistant: status=error error="${bubble.error?.slice(0, 24)}…" isGenerating reset, no stranded records`)
    } finally {
      dispose()
    }
  }

  markers('IDENTITY_GAP_OK')
}

main()
