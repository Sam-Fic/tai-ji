/**
 * C2 轻量探针（acceptance.md C2 行）：真实 `configureRouteInbound + subscribeSession + seqGate`
 * 序列——seq1 message_start 缺失、seq2 text_delta「ABC」缺失、seq3 message_end（全量 ABC）
 * 先到触发 gap 回放，回放 seq2、seq3；断言正文恒 ABC（非重复追加）、appliedSeq 收敛到 3。
 *
 * 断言（↔ 探针位置）：
 * - message_end（seq3）先到：seqGate gap 分支（3 > lastSeenSeq+1）→ dispatch 当前帧 +
 *   fire-and-forget subscribeSession(sid, 0) 回拉缺失段（subscription-state seqGate /
 *   route-inbound applySeqGap）
 * - 回放 seq2（delta）与 seq3（message_end）：seq2 经 store.applyRecord 的 no-op 门丢弃
 *   （seq 2 ≤ appliedSeq 3），seq3 经 gapDispatchedSeqs 簿记去重（evalSeqGap 分支 4b）
 * - 分区恰一条 assistant、正文长度 3（重复追加形态不出现）、appliedSeq = 3
 * - 订阅基线收敛：lastSeenSeq = 3（subscribeSession 的 max() 收敛）
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/seq-gap-abc.mts
 * 预期：exit:0;contains:TEXT_ABC;not-contains:ABCABC
 */
import { configureRouteInbound } from '../../src/coordination/route-inbound'
import type { InboundEffects, TransportPorts } from '../../src/coordination/route-inbound'
import { getSubscriptionState, subscribeSession } from '../../src/coordination/subscription-state'
import type { ServerMessage, ServerMessageMap } from '@taiji/shared'
import { assistantEntry, assertEqual, assertTrue, drainMicrotasks, fail, frame, makeStore, markers, rec } from './_lib.mts'

const SID = 'probe-c2'
const FULL_TEXT = 'ABC'

/** 假 subscribe RPC 端口（外部边界注入面）：initial 返空快照；gap 回拉返缺失段（seq2/seq3）。 */
function fakeSubscribe(sessionId: string, fromSeq?: number): Promise<ServerMessageMap['session.subscribe']> {
  const replay: ServerMessage[] =
    fromSeq === undefined
      ? []
      : [
        frame(sessionId, 'message.text_delta', { delta: FULL_TEXT, contentIndex: 0 }, 2),
        rec(sessionId, 'message.message_end', 3, 1, {
          key: 'a-live-abc',
          entry: assistantEntry(undefined, { text: FULL_TEXT, timestamp: 1_700_000_010_000 }),
        }),
      ]
  const lastSeq = fromSeq === undefined ? 0 : 3
  return Promise.resolve({
    snapshot: replay,
    stateSnapshot: [],
    lastSeq,
    epoch: 1,
    watermark: 0,
    inflight: { blocks: [], tools: [] },
  } as ServerMessageMap['session.subscribe'])
}

async function main(): Promise<void> {
  const { store, dispose } = makeStore()
  try {
    const ports: TransportPorts = {
      pending: {
        resolve: () => {},
        reject: () => {},
        rejectAll: () => {},
        has: () => false,
        resolveEnvelope: () => {},
      },
      events: {
        dispatchSession: (sid, msg) => store.applyMessageEvent(sid, msg),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: fakeSubscribe,
    }
    const effects: InboundEffects = {}
    const dispatcher = configureRouteInbound(ports, effects)

    // 1. 初始订阅（空快照）：subscribed=true、lastSeenSeq=0 —— 此后 seqGate 启用 gap 检测
    await subscribeSession(SID)
    const initial = getSubscriptionState(SID)
    assertEqual(initial?.subscribed, true, 'subscribed after initial subscribe')
    assertEqual(initial?.lastSeenSeq, 0, 'lastSeenSeq after initial subscribe')

    // 2. live：seq3 message_end（全量 ABC）先到（seq1 message_start / seq2 delta 缺失）
    //    → gap：dispatch 当前帧 + fire-and-forget subscribeSession(sid, 0) 回拉
    dispatcher(rec(SID, 'message.message_end', 3, 1, {
      key: 'a-live-abc',
      entry: assistantEntry(undefined, { text: FULL_TEXT, timestamp: 1_700_000_010_000 }),
    }))

    // 3. 回放链收敛（microtask 排空——不用定时器等待）
    await drainMicrotasks()

    const messages = store.getMessages(SID)
    assertEqual(messages.length, 1, 'assistant bubble count')
    assertEqual(messages[0]?.role, 'assistant', 'bubble role')
    assertEqual(messages[0]?.content.length, FULL_TEXT.length, 'text length (duplicate append must not occur)')
    assertEqual(messages[0]?.content, FULL_TEXT, 'text content')
    assertEqual(messages[0]?.textFinalized, true, 'textFinalized after message_end')

    const st = store.testInternals._foldStatesForTest.get(SID)
    assertEqual(st?.appliedSeq, 3, 'appliedSeq converges to 3')
    assertEqual(st?.epoch, 1, 'epoch baseline established by first record')

    const sub = getSubscriptionState(SID)
    assertEqual(sub?.lastSeenSeq, 3, 'subscription baseline converges to 3')
    // seq1 message_start 缺失（本场景不回拉它）→ 回合在途标记无置位源：isGenerating 保持
    // false 直到 turn_complete（turnInFlight 的唯一置位点 = message_start 记录，T-a2 改源）。
    assertTrue(store.isGenerating(SID) === false, 'no message_start record → turn not marked in flight')

    console.log(`[c2] text.length=${messages[0]?.content.length} appliedSeq=${st?.appliedSeq} lastSeenSeq=${sub?.lastSeenSeq}`)
    markers('TEXT_ABC')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    dispose()
  }
}

void main()
