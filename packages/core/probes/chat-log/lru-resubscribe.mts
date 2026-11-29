/**
 * S2 轻量探针（acceptance.md S2 行）：LRU 驱逐后重订阅。
 *
 * 场景列：真实 chat store 驱逐分区（记录缓冲随之销毁）→ 重进 `hydrate` ← 快照；断言投影
 * ≡ fold、`session.unsubscribe` RPC 发出、重订阅 seq 门控基线 = W。
 *
 * 断言（↔ 探针位置）：
 * - 驱逐前：分区在场 + fold 状态含 records / appliedSeq = 末条记录 seq（store.ts:665 applyRecord）
 * - 驱逐：`evictLruWithUnsubscribe`（useChat.ts:1644，双壳共接的驱逐退订复合入口）→
 *   分区 / hydrated / fold 状态 / turnInFlight 四区同点销毁（store.ts lruEvictDeps 回调）
 *   + 注入的 unsubscribe port 收到恰好一次被驱逐 sid（api port spy = 设计用途的测试缝）
 * - 重进：`hydrate` ← 新快照（epoch 1 / W）→ 投影 = 快照零重复、appliedSeq = W
 * - 重订阅：`subscribeSession(sid, W)` → 订阅基线 lastSeenSeq = W（subscription-state.ts:370-380）
 * - 驱逐 → 重进全程零重复消息（投影 id 唯一且与快照逐字一致）
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/lru-resubscribe.mts
 * 预期：exit:0;contains:LRU_RESUBSCRIBE_OK
 */
import { configureRouteInbound } from '../../src/coordination/route-inbound'
import type { InboundEffects, TransportPorts } from '../../src/coordination/route-inbound'
import { getSubscriptionState, resetSubscriptionStates, subscribeSession } from '../../src/coordination/subscription-state'
import { evictLruWithUnsubscribe } from '../../src/domain/chat/useChat'
import { _resetLruForTest, setLruMaxSessions } from '../../src/domain/chat/lru'
import type { Message, ServerMessage, ServerMessageMap } from '@taiji/shared'
import {
  assertEqual,
  drainMicrotasks,
  fail,
  makeStore,
  markers,
  rec,
} from './_lib.mts'

const SID = 'probe-s2'
const OTHER_A = 'probe-s2-other-a'
const OTHER_B = 'probe-s2-other-b'
const W = 10

function fileMsg(id: string, role: 'user' | 'assistant', content: string, outputTokens = 0): Message {
  return {
    id,
    role,
    content,
    status: 'complete',
    timestamp: 1_700_005_000_000,
    piEntryId: id,
    ...(outputTokens > 0 ? { usage: { inputTokens: 1, outputTokens } } : {}),
  }
}

function ids(store: { getMessages(sid: string): Message[] }, sid = SID): string[] {
  return store.getMessages(sid).map((m) => m.id)
}

async function main(): Promise<void> {
  _resetLruForTest()
  setLruMaxSessions(3)
  const { store, dispose } = makeStore()
  const unsubscribed: string[] = []
  const subscribeFromSeqs: Array<{ sid: string; fromSeq?: number }> = []
  try {
    // ── 1. 三会话在场（SID 最早访问 → 驱逐候选）+ SID 带折叠簿记 ──────────
    for (const sid of [SID, OTHER_A, OTHER_B]) {
      store.hydrate(sid, [fileMsg(`${sid}-m1`, 'user', `${sid}-first`)], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    }
    // 刷新另外两个的 recency，使 SID 成为最久未访问（LRU 首候选）
    store.hydrate(OTHER_A, [fileMsg(`${OTHER_A}-m1`, 'user', `${OTHER_A}-first`)], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    store.hydrate(OTHER_B, [fileMsg(`${OTHER_B}-m1`, 'user', `${OTHER_B}-first`)], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    store.applySnapshot(SID, { messages: [fileMsg('s2-u1', 'user', 's2-user'), fileMsg('s2-a1', 'assistant', 's2-assistant', 7)], epoch: 1, watermark: W, anchorEntryId: 's2-u1', inflight: { blocks: [], tools: [] } })
    store.applyRecord(SID, rec(SID, 'message.message_end', 11, 1, {
      key: 's2-live-1',
      entry: { type: 'message', id: 's2-live-1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 's2-live-1' }], timestamp: 1 } },
    }))
    store.applyRecord(SID, rec(SID, 'message.message_end', 12, 1, {
      key: 's2-live-2',
      entry: { type: 'message', id: 's2-live-2', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 's2-live-2' }], timestamp: 2 } },
    }))
    const pre = store.testInternals._foldStatesForTest.get(SID)
    assertEqual(ids(store).join(','), 's2-u1,s2-a1,s2-live-1,s2-live-2', 'pre-eviction: projection = snapshot + records')
    assertEqual(pre?.appliedSeq, 12, 'pre-eviction: appliedSeq = last record seq')
    assertEqual(pre?.records.size, 2, 'pre-eviction: two records retained above W')
    assertEqual(store.isHydrated(SID), true, 'pre-eviction: partition hydrated')
    console.log('[s2] pre-eviction: partition + fold bookkeeping in place (W=%d, appliedSeq=%d)', W, pre?.appliedSeq)

    // ── 2. 第四会话入场触发阈值驱逐 → SID 被驱逐（含退订） ─────────────────
    store.hydrate('probe-s2-other-c', [fileMsg('probe-s2-other-c-m1', 'user', 'c-first')], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
    evictLruWithUnsubscribe(store, { unsubscribe: (sid) => { unsubscribed.push(sid) } })
    assertEqual(unsubscribed.join(','), SID, 'eviction: exactly one session.unsubscribe RPC issued for the evicted sid')
    assertEqual(store.getMessages(SID).length, 0, 'eviction: message partition destroyed')
    assertEqual(store.isHydrated(SID), false, 'eviction: hydrated marker cleared (re-entry re-hydrates)')
    assertEqual(store.testInternals._foldStatesForTest.has(SID), false, 'eviction: fold state (records buffer) destroyed with the partition')
    assertEqual(store.isGenerating(SID), false, 'eviction: turn-in-flight marker cleared')
    assertEqual(store.testInternals._entryStatesForTest.has(SID), false, 'eviction: reducer accumulation destroyed')
    assertEqual(store.getHistoryWindow(SID), undefined, 'eviction: truncation window state destroyed')
    console.log('[s2] eviction: partition + fold/reducer/window bookkeeping destroyed, unsubscribe RPC issued')

    // ── 3. 重进：hydrate ← 新快照（投影 ≡ fold，零重复） ───────────────────
    const rehydrated = [fileMsg('s2-u1', 'user', 's2-user'), fileMsg('s2-a1', 'assistant', 's2-assistant', 7), fileMsg('s2-live-2', 'user', 's2-live-2')]
    store.hydrate(SID, rehydrated, { truncated: false, loadedTurns: 2, totalTurnsEstimate: 2 }, { epoch: 1, watermark: 12, anchorEntryId: 's2-u1', inflight: { blocks: [], tools: [] } })
    const reIds = ids(store)
    assertEqual(reIds.join(','), 's2-u1,s2-a1,s2-live-2', 're-entry: projection = the fresh snapshot')
    assertEqual(new Set(reIds).size, reIds.length, 're-entry: zero duplicates')
    const post = store.testInternals._foldStatesForTest.get(SID)
    assertEqual(post?.epoch, 1, 're-entry: epoch re-established')
    assertEqual(post?.watermark, 12, 're-entry: watermark = the fresh snapshot W')
    assertEqual(post?.appliedSeq, 12, 're-entry: appliedSeq baseline = W')
    console.log('[s2] re-entry: hydrate <- snapshot, projection ≡ fold with zero duplicates')

    // ── 4. 重订阅：seq 门控基线 = W ────────────────────────────────────────
    const replayed: number[] = []
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, msg) => {
          if (typeof msg.seq === 'number') replayed.push(msg.seq)
          store.applyMessageEvent(sid, msg)
        },
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: (sid, fromSeq): Promise<ServerMessageMap['session.subscribe']> => {
        subscribeFromSeqs.push({ sid, fromSeq })
        return Promise.resolve({
        snapshot: [],
        // fromSeq = W：runtime 只返 seq > W 的记录（这里给一条 W 之后的记录验证不重复）
        records: [rec(SID, 'message.message_end', 13, 1, {
          key: 's2-live-3',
          entry: { type: 'message', id: 's2-live-3', parentId: null, timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'user', content: [{ type: 'text', text: 's2-live-3' }], timestamp: 3 } },
        }) as ServerMessage],
        stateSnapshot: [],
        lastSeq: 13,
        gap: false,
        epoch: 1,
        watermark: 12,
        inflight: { blocks: [], tools: [] },
      })
    },
    }
    const effects: InboundEffects = {}
    configureRouteInbound(ports, effects)
    await subscribeSession(SID, 12, 'switch-back')
    await drainMicrotasks()
    const sub = getSubscriptionState(SID)
    assertEqual(sub?.subscribed, true, 'resubscribe: subscription established')
    assertEqual(sub?.lastSeenSeq, 13, 'resubscribe: seq gate baseline converged to the reply lastSeq')
    assertEqual(subscribeFromSeqs.length, 1, 'resubscribe: exactly one subscribe RPC issued')
    assertEqual(subscribeFromSeqs[0]?.sid, SID, 'resubscribe: subscribe issued for the re-entered session')
    assertEqual(subscribeFromSeqs[0]?.fromSeq, 12, 'resubscribe: subscribe issued with fromSeq = W (seq gate baseline)')
    assertEqual(replayed.join(','), '13', 'resubscribe: only the record above W replayed')
    assertEqual(ids(store).join(','), 's2-u1,s2-a1,s2-live-2,s2-live-3', 'resubscribe: projection grows by the replayed record only')
    assertEqual(new Set(ids(store)).size, ids(store).length, 'resubscribe: zero duplicates after replay')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq, 13, 'resubscribe: appliedSeq advanced past W')
    console.log('[s2] resubscribe: seq gate baseline = W (fromSeq=12), record above W applied once')

    markers('LRU_RESUBSCRIBE_OK')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    resetSubscriptionStates()
    dispose()
  }
}

void main()
