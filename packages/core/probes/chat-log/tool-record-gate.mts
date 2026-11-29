/**
 * C8 轻量探针（acceptance.md C8 行）：tool 记录门控——assistant `message_end` 记录（seq 10）
 * 先到，`tool_call_start`（seq 12，发布序晚于 `message_start{下一轮}` seq 11）后到 → 按
 * toolCallId 幂等 upsert、不进待缺缓冲、seq 11 不被压住；`tool_call_update` 提示在 `tool_end`
 * 前到达 → 应用到该工具块，在 `tool_end` 后到达 → 丢弃；assistant `message_end` 后工具执行
 * 窗口内 `isGenerating` 族保持 true 直到 `turn_complete`。
 *
 * 断言（↔ 探针位置）：
 * - message_end（seq 10）先到：a-1 定稿、载荷 toolCall 占位（status completed）
 * - message_start{下一轮}（seq 11）先于 tool_call_start（seq 12）到达：a-2 在场（11 未被压住）
 * - tool_call_start（seq 12，豁免类）→ 即时应用（不进待缺缓冲）、按 toolCallId 幂等 upsert
 *   （locateToolCallHost ① 全局 ID 锚定命中 a-1 的 call-1；输入/工具名按帧校正、复活 running）
 * - 跳空序位的 tool_call_start（seq 20 > appliedSeq+1）同样即时应用且不推进 appliedSeq
 *   （C#10：tool 记录 seq = 发布序，不参与顺序门控）
 * - tool_call_update 在 tool_end 前 → 应用（output 落位）；在 tool_end 后 → 丢弃（C#9 尾窗门控：
 *   toolCall 状态非 running 即拒），终态 output 不被晚到 update 覆写
 * - 工具执行窗口内 isGenerating / isActive / isLruExempt / deriveStatus（非终态）/
 *   computeIsStreaming 保持 true；turn_complete 后复位
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/tool-record-gate.mts
 * 预期：exit:0;contains:TOOL_GATE_OK
 */
import { toRenderItems } from '../../src/domain/chat/message-turns'
import { deriveStatus } from '../../src/domain/chat/derive-status'
import { computeIsStreaming } from '../../src/domain/chat/turn-derived'
import type { Message } from '@taiji/shared'
import {
  assistantEntry,
  assertEqual,
  assertTrue,
  fail,
  hint,
  makeStore,
  markers,
  rec,
  toolCallForm,
  toolResultEntry,
} from './_lib.mts'

const SID = 'probe-c8'

/**
 * isLruExempt 派生点的对账：该谓词本身不进 store 公开面（注入 makeLruEvictDeps 的 LRU
 * 豁免判据），按其定义（store.ts:375）经公开读口复算——isGenerating ∨ pendingSend ∨
 * isCompacting ∨ isHandingOff。
 */
function lruExemptOf(store: ChatStoreInstanceLike): boolean {
  return store.isGenerating(SID) || store.isPendingSend(SID) || store.isCompacting(SID) || store.isHandingOff(SID)
}

interface ChatStoreInstanceLike {
  isGenerating(sid: string): boolean
  isPendingSend(sid: string): boolean
  isCompacting(sid: string): boolean
  isHandingOff(sid: string): boolean
}

function lastTurnAssistants(store: { getMessages(sid: string): Message[] }): Message[] {
  const turns = toRenderItems(store.getMessages(SID)).filter((i) => i.kind === 'turn')
  const last = turns[turns.length - 1]
  return last && last.kind === 'turn' ? last.turn.assistants : []
}

function main(): void {
  const { store, dispose } = makeStore()
  try {
    // ── 1. 基线快照（W=5）：一条 user ──
    store.applySnapshot(SID, {
      messages: [{ id: 'f-u1', role: 'user', content: 'prompt', status: 'complete', timestamp: 1_700_004_000_000, piEntryId: 'f-u1' }],
      epoch: 1,
      watermark: 5,
      anchorEntryId: 'f-u1',
    })

    // ── 2. message_end（seq 10）先到：a-1 定稿，载荷含 toolCall 占位 ──
    store.applyRecord(SID, rec(SID, 'message.message_start', 6, 1, { key: 'a-1', role: 'assistant' }))
    store.applyRecord(SID, rec(SID, 'message.message_end', 10, 1, {
      key: 'a-1',
      entry: assistantEntry(undefined, {
        text: 'calling tool',
        tools: [{ id: 'call-1', name: 'read' }],
        usage: { input: 8, output: 4 },
        timestamp: 1_700_004_001_000,
      }),
    }))
    let a1 = store.getMessages(SID).find((m) => m.id === 'a-1')!
    assertEqual(a1.toolCalls?.length, 1, 'a-1 toolCalls from message_end payload')
    // D3 规则 4：载荷 toolCall 无 live 对应物时补建为 running（工具执行严格晚于 message_end，
    // 随后 tool_call_start 按同 id 接管）
    assertEqual(a1.toolCalls?.[0]?.status, 'running', 'a-1 payload toolCall backfilled as running')

    // ── 3. message_start{下一轮}（seq 11）先于 tool_call_start（seq 12） ──
    store.applyRecord(SID, rec(SID, 'message.message_start', 11, 1, { key: 'a-2', role: 'assistant' }))
    assertTrue(store.getMessages(SID).some((m) => m.id === 'a-2'), 'seq 11 not suppressed by the later tool record')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq, 11, 'appliedSeq after message_start(11)')

    // ── 4. tool_call_start（seq 12，顺序门控豁免）：即时应用 + 幂等 upsert ──
    store.applyRecord(SID, rec(SID, 'message.tool_call_start', 12, 1, {
      key: 'call-1',
      hostKey: 'a-1',
      entry: toolCallForm('call-1', 'read', 'a-1', { path: 'src/a.ts' }),
    }))
    a1 = store.getMessages(SID).find((m) => m.id === 'a-1')!
    assertEqual(a1.toolCalls?.[0]?.status, 'running', 'tool_call_start applied immediately (not buffered)')
    assertEqual(JSON.stringify(a1.toolCalls?.[0]?.input), JSON.stringify({ path: 'src/a.ts' }), 'tool_call_start upsert corrects input')
    assertEqual(store.getMessages(SID).filter((m) => m.id === 'a-1').length, 1, 'tool_call_start upsert does not duplicate the bubble')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq, 12, 'exempt record occupies the next seq slot')

    // ── 5. 跳空序位的 tool_call_start（seq 20 > appliedSeq+1）：即时应用且不推进基线 ──
    store.applyRecord(SID, rec(SID, 'message.tool_call_start', 20, 1, {
      key: 'call-2',
      hostKey: 'a-2',
      entry: toolCallForm('call-2', 'bash', 'a-2', { command: 'ls' }),
    }))
    const a2 = store.getMessages(SID).find((m) => m.id === 'a-2')!
    assertEqual(a2.toolCalls?.[0]?.id, 'call-2', 'seq-jumping tool_call_start applied immediately')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq, 12, 'seq-jumping exempt record does not advance appliedSeq')

    // ── 6. tool_call_update 在 tool_end 前 → 应用 ──
    store.applyRecord(SID, hint(SID, 'message.tool_call_update', { toolCallId: 'call-1', output: 'partial-1' }))
    a1 = store.getMessages(SID).find((m) => m.id === 'a-1')!
    assertEqual(a1.toolCalls?.[0]?.output, 'partial-1', 'tool_call_update before tool_end applied')

    // ── 7. tool_call_end（seq 21）→ 终态回填 ──
    store.applyRecord(SID, rec(SID, 'message.tool_call_end', 21, 1, {
      key: 'call-1',
      hostKey: 'a-1',
      entry: toolResultEntry('tr-1', 'call-1', 'final-output'),
    }))
    a1 = store.getMessages(SID).find((m) => m.id === 'a-1')!
    assertEqual(a1.toolCalls?.[0]?.status, 'completed', 'tool_call_end terminal status')
    assertEqual(a1.toolCalls?.[0]?.output, 'final-output', 'tool_call_end output backfill')

    // ── 8. tool_call_update 在 tool_end 后 → 丢弃（尾窗门控） ──
    store.applyRecord(SID, hint(SID, 'message.tool_call_update', { toolCallId: 'call-1', output: 'late-output' }))
    a1 = store.getMessages(SID).find((m) => m.id === 'a-1')!
    assertEqual(a1.toolCalls?.[0]?.output, 'final-output', 'tool_call_update after tool_end discarded')

    // ── 9. 工具执行窗口内 isGenerating 族保持 true ──
    assertTrue(store.isGenerating(SID) === true, 'isGenerating true in tool window')
    assertTrue(store.isActive(SID) === true, 'isActive true in tool window')
    assertTrue(lruExemptOf(store) === true, 'isLruExempt (recomputed from its definition) true in tool window')
    const status = deriveStatus(SID, store, store.isActive(SID))
    assertTrue(status === 'streaming' || status === 'waiting', `deriveStatus non-terminal in tool window (got ${status})`)
    assertTrue(computeIsStreaming(lastTurnAssistants(store), true, false, true) === true, 'computeIsStreaming true in tool window')

    // ── 10. turn_complete → 复位 ──
    store.applyRecord(SID, rec(SID, 'message.turn_complete', 22, 1, { key: 'turn-2', reason: 'stop' }))
    assertTrue(store.isGenerating(SID) === false, 'isGenerating false after turn_complete')
    assertTrue(store.isActive(SID) === false, 'isActive false after turn_complete')
    assertTrue(lruExemptOf(store) === false, 'isLruExempt (recomputed from its definition) false after turn_complete')
    const finalStatus = deriveStatus(SID, store, store.isActive(SID))
    assertTrue(finalStatus === 'done' || finalStatus === 'stopped' || finalStatus === 'error', `deriveStatus terminal after turn_complete (got ${finalStatus})`)

    console.log('[c8] tool record gate: idempotent upsert by toolCallId, no pending buffer, seq 11 intact, update tail-window gated, isGenerating family true until turn_complete')
    markers('TOOL_GATE_OK')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    dispose()
  }
}

main()
