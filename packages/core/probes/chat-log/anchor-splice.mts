/**
 * C7 轻量探针（acceptance.md C7 行）：加载更早与锚点拼接——本地已加载 3 页，新快照
 * `anchorEntryId` 命中第 2 页首条 → 锚前保留、锚后替换；锚未命中 → 整体替换；翻页回复按
 * 文件侧身份头部去重不重复；`gap:true` 整张快照替换。
 *
 * 断言（↔ 探针位置）：
 * - 锚命中第 2 页首条（m3）：锚前缀 [m1, m2] 同引用保留（已加载页不动）、锚后整体替换为
 *   快照版本（applySnapshot 规则④，store.ts:556-585）
 * - 锚未命中（m9 不在分区）：整体替换（规则④ 未命中分支）
 * - 翻页回复头部去重：重叠页（[m2, m1]）前插后无重复 id（prependHistory 的 id 去重，
 *   mutations.ts:173-190；文件侧身份 = piEntryId ?? id）
 * - gap:true：subscribe 回放 records 为空（api.md 契约），已投记录过 no-op 门零重复应用；
 *   随后整张快照（epoch 翻转）整体替换
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/anchor-splice.mts
 * 预期：exit:0;contains:ANCHOR_OK
 */
import { configureRouteInbound } from '../../src/coordination/route-inbound'
import type { InboundEffects, TransportPorts } from '../../src/coordination/route-inbound'
import { getSubscriptionState, subscribeSession } from '../../src/coordination/subscription-state'
import type { Message, ServerMessage, ServerMessageMap } from '@taiji/shared'
import {
  assertEqual,
  assertTrue,
  drainMicrotasks,
  fail,
  makeStore,
  markers,
  rec,
} from './_lib.mts'

const SID = 'probe-c7'

function fileMsg(id: string, content: string, outputTokens = 0): Message {
  return {
    id,
    role: id.startsWith('u') ? 'user' : 'assistant',
    content,
    status: 'complete',
    timestamp: 1_700_003_000_000,
    piEntryId: id,
    ...(outputTokens > 0 ? { usage: { inputTokens: 1, outputTokens } } : {}),
  }
}

function ids(store: { getMessages(sid: string): Message[] }): string[] {
  return store.getMessages(SID).map((m) => m.id)
}

async function main(): Promise<void> {
  const { store, dispose } = makeStore()
  try {
    // ── 1. 三页已加载： hydrate 最新页 [m5, m6]，翻页前插 [m3, m4] 与 [m1, m2] ──
    const page3 = [fileMsg('m5', 'page3-first'), fileMsg('m6', 'page3-second')]
    store.hydrate(SID, page3, { truncated: true, loadedTurns: 2, totalTurnsEstimate: 6 }, { epoch: 1, watermark: 100, anchorEntryId: 'm5' })
    store.prependHistory(SID, [fileMsg('m3', 'page2-first'), fileMsg('m4', 'page2-second')])
    store.prependHistory(SID, [fileMsg('m1', 'page1-first'), fileMsg('m2', 'page1-second')])
    assertEqual(ids(store).join(','), 'm1,m2,m3,m4,m5,m6', 'three pages loaded')

    // ── 2. 锚命中第 2 页首条（m3）：锚前保留（同引用）、锚后整体替换 ──
    const before = store.getMessages(SID)
    store.applySnapshot(SID, {
      messages: [fileMsg('m3', 'm3-new'), fileMsg('m4', 'm4-new'), fileMsg('m5', 'm5-new', 9), fileMsg('m6', 'm6-new')],
      epoch: 1,
      watermark: 140,
      anchorEntryId: 'm3',
    })
    const after = store.getMessages(SID)
    assertEqual(after.map((m) => m.id).join(','), 'm1,m2,m3,m4,m5,m6', 'anchor hit: partition ids')
    assertTrue(after[0] === before[0] && after[1] === before[1], 'anchor hit: prefix kept by reference')
    assertEqual(after[2]?.content, 'm3-new', 'anchor hit: anchor message replaced')
    assertEqual(after[4]?.usage?.outputTokens, 9, 'anchor hit: post-anchor messages replaced')
    console.log('[c7] anchor hit (m3): prefix kept, anchor-and-after replaced')

    // ── 3. 锚未命中（m9 未加载）：整体替换 ──
    store.applySnapshot(SID, {
      messages: [fileMsg('x1', 'fresh-1'), fileMsg('x2', 'fresh-2', 3)],
      epoch: 1,
      watermark: 160,
      anchorEntryId: 'm9',
    })
    assertEqual(ids(store).join(','), 'x1,x2', 'anchor miss: whole replacement')

    // ── 4. 翻页回复按文件侧身份头部去重：重叠页前插不重复 ──
    store.prependHistory(SID, [fileMsg('x2', 'fresh-2', 3), fileMsg('w1', 'earlier-1')])
    const deduped = ids(store)
    assertEqual(deduped.join(','), 'w1,x1,x2', 'prepend dedupe by file-side identity')
    assertEqual(new Set(deduped).size, deduped.length, 'prepend dedupe: no duplicate ids')
    console.log('[c7] prepend page deduped by file-side identity (x2 not duplicated)')

    // ── 5. gap:true → 回放 records 为空（零部分应用）；随后整张快照替换 ──
    // 先建立订阅基线与一条已投记录（用于验证回放零重复）
    store.applySnapshot(SID, { messages: [fileMsg('g1', 'gap-base')], epoch: 2, watermark: 20, anchorEntryId: 'g1' })
    store.applyRecord(SID, rec(SID, 'message.message_end', 21, 2, { key: 'g-live', entry: { type: 'message', id: 'g-live', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'gap-live-user' }], timestamp: 1 } } }))
    const preGap = ids(store).join(',')
    const preApplied = store.testInternals._foldStatesForTest.get(SID)?.appliedSeq

    const replayedSeqs: number[] = []
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, msg) => {
          if (typeof msg.seq === 'number') replayedSeqs.push(msg.seq)
          store.applyMessageEvent(sid, msg)
        },
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: (): Promise<ServerMessageMap['session.subscribe']> => Promise.resolve({
        snapshot: [
          // gap=true 时 runtime 不过滤 ring 快照（全量回放）；这里放一条已投记录验证去重
          rec(SID, 'message.message_end', 21, 2, { key: 'g-live', entry: { type: 'message', id: 'g-live', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'gap-live-user' }], timestamp: 1 } } }) as ServerMessage,
        ],
        records: [],
        stateSnapshot: [],
        lastSeq: 30,
        gap: true,
        epoch: 2,
        watermark: 20,
        inflight: { blocks: [], tools: [] },
      }),
    }
    const effects: InboundEffects = {}
    configureRouteInbound(ports, effects)
    await subscribeSession(SID, 5)
    await drainMicrotasks()
    // records 为空 → 无记录回放；ring 快照里的已投记录过 no-op 门（seq 21 ≤ appliedSeq）
    assertEqual(replayedSeqs.join(','), '21', 'gap: ring snapshot replayed (single already-applied frame)')
    assertEqual(ids(store).join(','), preGap, 'gap: projection unchanged (no duplicate application)')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.appliedSeq, preApplied, 'gap: appliedSeq unchanged')

    // gap 契约要求以整张快照替换（api.md session.subscribe 行）
    store.applySnapshot(SID, {
      messages: [fileMsg('h1', 'post-gap-1', 5), fileMsg('h2', 'post-gap-2')],
      epoch: 2,
      watermark: 30,
      anchorEntryId: 'h1',
    })
    assertEqual(ids(store).join(','), 'h1,h2', 'gap: full snapshot replaces the partition')
    assertEqual(getSubscriptionState(SID)?.lastSeenSeq, 30, 'gap: subscription baseline converged')
    console.log('[c7] gap:true — empty records replay + no duplicate application + full-snapshot replacement')
    console.log('[c7] NOTE gap→refreshHistory trigger lives in the resync-entries branch (renderer reconnect flow); this probe asserts the data-channel contract (gap ⇒ records empty) and the implemented whole-replacement path')

    markers('ANCHOR_OK')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    dispose()
  }
}

void main()
