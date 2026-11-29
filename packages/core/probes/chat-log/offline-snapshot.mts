/**
 * C9 轻量探针（acceptance.md C9 行）：离线快照与激活切换。
 *
 * 两段（acceptance 场景列）：
 *   ① 未激活 session：`session.history` 返回 epoch 0 文件直读快照 → 消费方普通 hydrate、
 *      不推进 W、不发 subscribe 回拉；
 *   ② 随后激活（ensureActive）→ `session.subscribe` 回复带 epoch 1 / W / records →
 *      整体替换且无重复。
 * 第三段 = runtime 侧静态断言（acceptance 场景列末句）：epoch 0 路径不调 `ensureRestored` /
 * 不拉 pi——grep `session-service.ts` 的 getHistory 懒种子分支（A#1 托管定稿的落点）。
 *
 * 断言（↔ 探针位置）：
 * - 离线 hydrate：投影 = 文件快照两份消息、`st.watermark === 0`、`st.appliedSeq === 0`、
 *   `st.epoch === 0`（store.ts:766 hydrate → applySnapshotTo 规则①，epoch 0 不建水位语义）
 * - 离线期零 subscribe：注入的 subscribe port 调用计数 = 0（不发回拉）
 * - 激活后 subscribe 回复（epoch 1 / W / records）：投影整体替换为 epoch 1 快照，
 *   旧 epoch 0 文件消息零残留（规则②），本地 seq > W 记录按序重放恰好一份
 * - runtime 静态：getHistory 的种子分支由 `lifecycle.get(...) !== undefined` 门控，
 *   方法体内零 `ensureRestored` / `ensureActive` / respawn / getClient / spawn 字样
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/offline-snapshot.mts
 * 预期：exit:0;contains:OFFLINE_SNAPSHOT_OK
 */
import { readFileSync } from 'node:fs'
import { configureRouteInbound } from '../../src/coordination/route-inbound'
import type { InboundEffects, TransportPorts } from '../../src/coordination/route-inbound'
import { getSubscriptionState, resetSubscriptionStates, subscribeSession } from '../../src/coordination/subscription-state'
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

const SID = 'probe-c9'

function fileMsg(id: string, role: 'user' | 'assistant', content: string): Message {
  return { id, role, content, status: 'complete', timestamp: 1_700_004_000_000, piEntryId: id }
}

async function main(): Promise<void> {
  const { store, dispose } = makeStore()
  let subscribeCalls = 0
  const replayedSeqs: number[] = []
  try {
    // ── ① 未激活 session：epoch 0 文件直读快照 → 普通 hydrate ──────────────
    // reply 形态 = session.history 的 epoch 0 分支（session-message-handler.ts:879-913：
    // epoch 0 / watermark 0 / anchorEntryId 按 truncated 派生 / inflight 空）。
    const offline = [fileMsg('f-user', 'user', 'offline-user'), fileMsg('f-assistant', 'assistant', 'offline-assistant')]
    store.hydrate(SID, offline, { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }, {
      epoch: 0,
      watermark: 0,
      anchorEntryId: 'f-user',
      inflight: { blocks: [], tools: [] },
    })
    const st0 = store.testInternals._foldStatesForTest.get(SID)
    assertEqual(store.getMessages(SID).map((m) => m.id).join(','), 'f-user,f-assistant', 'offline hydrate: projection = file snapshot')
    assertEqual(st0?.epoch, 0, 'offline hydrate: epoch stays 0 (file-direct-read snapshot)')
    assertEqual(st0?.watermark, 0, 'offline hydrate: watermark not advanced (no W semantics)')
    assertEqual(st0?.appliedSeq, 0, 'offline hydrate: appliedSeq not advanced')
    assertEqual(store.getHistoryWindow(SID)?.loadedTurns, 1, 'offline hydrate: window state written')
    assertEqual(getSubscriptionState(SID), undefined, 'offline hydrate: no subscription state established (no backfill)')
    assertEqual(subscribeCalls, 0, 'offline hydrate: zero subscribe RPC issued (no backfill pull)')
    console.log('[c9] offline epoch-0 snapshot hydrated as a plain snapshot — W not advanced, no subscribe issued')

    // 离线期一条 live 记录到达（seq 5、epoch 1）：消费方按 T-c 基线建立分支处理，
    // 但 epoch 0 快照的 W 仍不被推进（水位语义由激活后的第一张 epoch ≥ 1 快照建立）。
    store.applyRecord(SID, rec(SID, 'message.message_end', 5, 1, {
      key: 'offline-live',
      entry: { type: 'message', id: 'offline-live', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'offline-live-user' }], timestamp: 1 } },
    }))
    const st0b = store.testInternals._foldStatesForTest.get(SID)
    assertEqual(st0b?.watermark, 0, 'offline record: watermark still 0 (epoch-0 snapshot carries no W)')
    assertEqual(store.getMessages(SID).map((m) => m.id).join(','), 'f-user,f-assistant,offline-live', 'offline record: applied to the projection')
    console.log('[c9] offline live record applied without advancing W (baseline-establishment branch)')

    // ── ② 激活：subscribe 回复带 epoch 1 / W / records → 整体替换 ──────────
    // 先让分区回到「只有 epoch 0 文件消息」的形态，隔离断言激活替换本身。
    store.applySnapshot(SID, { messages: offline, epoch: 0, watermark: 0, anchorEntryId: 'f-user', inflight: { blocks: [], tools: [] } })
    assertEqual(store.getMessages(SID).map((m) => m.id).join(','), 'f-user,f-assistant', 'pre-activation: projection reset to the epoch-0 snapshot')

    const activated = [
      fileMsg('e-user', 'user', 'activated-user'),
      fileMsg('e-assistant', 'assistant', 'activated-assistant'),
    ]
    const liveRecord = rec(SID, 'message.message_end', 12, 1, {
      key: 'live-after-activation',
      entry: { type: 'message', id: 'live-after-activation', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'live-after-activation-user' }], timestamp: 2 } },
    })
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
      subscribe: (): Promise<ServerMessageMap['session.subscribe']> => {
        subscribeCalls += 1
        return Promise.resolve({
          snapshot: [],
          records: [liveRecord as ServerMessage],
          stateSnapshot: [],
          lastSeq: 20,
          gap: false,
          epoch: 1,
          watermark: 10,
          inflight: { blocks: [], tools: [] },
        })
      },
    }
    const effects: InboundEffects = {}
    configureRouteInbound(ports, effects)
    await subscribeSession(SID, undefined, 'switch-in')
    await drainMicrotasks()

    // 激活后的第一张 epoch ≥ 1 快照（切入链步 9′ 的 history 拉取）整体替换
    store.reconcileHistory(SID, activated, { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }, {
      epoch: 1,
      watermark: 10,
      anchorEntryId: 'e-user',
      inflight: { blocks: [], tools: [] },
    })
    const ids = store.getMessages(SID).map((m) => m.id)
    assertEqual(ids.join(','), 'e-user,e-assistant,live-after-activation', 'activation: whole replacement + replayed live record')
    assertTrue(!ids.includes('f-user') && !ids.includes('f-assistant'), 'activation: no residue of the epoch-0 file snapshot (whole replacement)')
    assertEqual(new Set(ids).size, ids.length, 'activation: zero duplicates in the projection')
    const st1 = store.testInternals._foldStatesForTest.get(SID)
    assertEqual(st1?.epoch, 1, 'activation: epoch flipped to 1')
    assertEqual(st1?.watermark, 10, 'activation: watermark established at W')
    assertEqual(st1?.appliedSeq, 12, 'activation: appliedSeq covers the replayed record')
    assertEqual(getSubscriptionState(SID)?.lastSeenSeq, 20, 'activation: subscription baseline = reply lastSeq')
    assertEqual(replayedSeqs.join(','), '12', 'activation: exactly one record replayed (no duplicate application)')
    console.log('[c9] activation: epoch-1 snapshot replaced the partition whole, live record applied once')

    // ── ③ runtime 侧静态断言：epoch 0 路径不调 ensureRestored / 不拉 pi ──────
    const svc = readFileSync(new URL('../../../../packages/runtime/src/services/session/session-service.ts', import.meta.url), 'utf8')
    const svcLines = svc.split('\n')
    const getHistoryIdx = svcLines.findIndex((l) => /async getHistory\(sessionId: string, query\?/.test(l))
    assertTrue(getHistoryIdx >= 0, 'runtime static: session-service.getHistory located')
    // 方法体 = 声明行到下一个顶层成员（行首两空格的 `async `/`private `/`get `/`set ` 之前的区段）
    let end = svcLines.length
    for (let i = getHistoryIdx + 1; i < svcLines.length; i += 1) {
      if (/^  (private |async |get |set )?[a-zA-Z_][\w?]*\(/.test(svcLines[i]!) && !/^\s{4}/.test(svcLines[i]!)) { end = i; break }
    }
    const body = svcLines.slice(getHistoryIdx, end).join('\n')
    assertTrue(/this\.lifecycle\.get\(sessionId\) !== undefined/.test(body), 'runtime static: lazy seed gated by lifecycle registration')
    assertTrue(/this\.chatLogBinding\.seed\(sessionId\)/.test(body), 'runtime static: lazy seed delegated to the chat-log binding')
    const forbidden = /ensureRestored|ensureActive|respawn|getClient|spawnProcess|this\.pm\./
    /** 去注释（块注释行 + 行尾 // 注释）——注释里的说明字样不算调用点。 */
    const stripComments = (text: string): string =>
      text.split('\n').map((l) => l.replace(/\/\/.*$/, '').trim()).filter((l) => !l.startsWith('*') && !l.startsWith('/*')).join('\n')
    assertTrue(!forbidden.test(stripComments(body)), `runtime static: epoch-0 path pulls no pi (offenders: ${(stripComments(body).match(new RegExp(forbidden.source, 'g')) ?? []).join(', ')})`)
    const reader = readFileSync(new URL('../../../../packages/runtime/src/services/session/history-reader.ts', import.meta.url), 'utf8')
    assertTrue(!forbidden.test(stripComments(reader)), 'runtime static: history-reader (file-direct-read) pulls no pi')
    console.log('[c9] runtime static: epoch-0 file-direct-read path is gated by lifecycle and pulls no pi')

    markers('OFFLINE_SNAPSHOT_OK')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    resetSubscriptionStates()
    dispose()
  }
}

void main()
