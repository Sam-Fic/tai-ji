/**
 * P2 轻量探针（acceptance.md P2 行）：批与偏移——真实 chat store + 真实 route-inbound
 * 喂一批含 50 条 delta 的 `message.delta_batch`。
 *
 * 断言（↔ 探针位置）：
 * - 分区 ref 赋值次数 = 1（Proxy 包裹分区 ref 计数；一批 = 一次响应式触发，design.md
 *   契约要点 5「每批只触发一次 ref 赋值」）
 * - `from ≠ len` 的 delta 一律丢弃（偏移幂等；陈旧 delta 不落到末位 assistant 上，
 *   F-2026-11-30-1 的根治点）
 * - `chunks` 链表 join 等于全量文本（`joinBlockChunks` 单点 join，无散落 `.join('')`）
 * - 混合批（有效段 + 陈旧段）只应用有效段，且仍是一次 ref 赋值
 * - 消息定稿（message_end）后的 delta_batch 被块闭合门丢弃（正文不被陈旧帧改写）
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/batch-offset.mts
 * 预期：exit:0;contains:BATCH_OFFSET_OK
 */
import { shallowRef } from 'vue'
import { configureRouteInbound } from '../../src/coordination/route-inbound'
import type { InboundEffects, TransportPorts } from '../../src/coordination/route-inbound'
import { joinBlockChunks } from '@taiji/shared'
import type { Message, ServerMessageMap } from '@taiji/shared'
import {
  assistantEntry,
  assertEqual,
  assertTrue,
  fail,
  frame,
  makeStore,
  markers,
  rec,
} from './_lib.mts'

const SID = 'probe-p2'
const KEY = 'a-live-batch'
const EPOCH = 1

/** 假 subscribe 端口（本探针不走回拉：外部边界注入面留空实现）。 */
function fakeSubscribe(): Promise<ServerMessageMap['session.subscribe']> {
  return Promise.resolve({
    snapshot: [],
    stateSnapshot: [],
    lastSeq: 0,
    epoch: EPOCH,
    watermark: 0,
    inflight: { blocks: [], tools: [] },
  } as ServerMessageMap['session.subscribe'])
}

/** 构造一批 text delta（contentIndex 0，from 顺序递进）。 */
function textDeltas(from: number, texts: readonly string[]): Array<Record<string, unknown>> {
  let offset = from
  return texts.map((text) => {
    const d = { key: KEY, contentIndex: 0, type: 'text', from: offset, text }
    offset += text.length
    return d
  })
}

type ProbeStore = ReturnType<typeof makeStore>['store']

function verifyAfterBatch(store: ProbeStore, full: string, refAssignments: number): void {
  const msgs = store.getMessages(SID)
  assertEqual(refAssignments, 1, `partition ref assignments for one batch (got ${refAssignments})`)
  assertEqual(msgs.length, 1, 'bubble count after batch')
  assertEqual(msgs[0]?.content, full, 'content equals full text after batch')
  const block = msgs[0]?.textChunks
  assertTrue(block !== undefined, 'textChunks present while block open')
  assertEqual(block?.chunks.length, 50, 'chunk count')
  assertEqual(block?.len, full.length, 'block len = accumulated length')
  assertEqual(joinBlockChunks(block), full, 'joinBlockChunks equals full text')
}

function verifyMixedBatch(store: ProbeStore, before: string, refAssignments: number): void {
  const msgs = store.getMessages(SID)
  assertEqual(refAssignments, 2, 'mixed batch still one ref assignment')
  assertEqual(msgs[0]?.content, `${before}A1B2`, 'stale delta (from != len) dropped, valid ones applied')
  assertEqual(joinBlockChunks(msgs[0]?.textChunks), `${before}A1B2`, 'chunks join matches content')
}

function verifyAllStaleBatch(store: ProbeStore, before: string, refAssignments: number): void {
  const msgs = store.getMessages(SID)
  assertEqual(refAssignments, 2, 'all-stale batch commits nothing')
  assertEqual(msgs[0]?.content, `${before}A1B2`, 'content untouched by all-stale batch')
}

function verifyPostFinalize(
  store: ProbeStore,
  before: string,
  refAssignments: number,
  assignmentsBeforeLate: number,
): void {
  const msgs = store.getMessages(SID)
  assertEqual(refAssignments, assignmentsBeforeLate, 'post-finalize batch commits nothing')
  assertEqual(msgs[0]?.content, `${before}A1B2`, 'post-finalize delta dropped (block closed)')
}

async function main(): Promise<void> {
  const { store, dispose } = makeStore()
  try {
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, msg) => store.applyMessageEvent(sid, msg),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: fakeSubscribe,
    }
    const effects: InboundEffects = {}
    const dispatcher = configureRouteInbound(ports, effects)

    // ── 1. message_start 记录建在飞气泡 ─────────────────────────────────
    dispatcher(rec(SID, 'message.message_start', 1, EPOCH, { key: KEY, role: 'assistant' }))
    const initialMessages = store.getMessages(SID)
    assertEqual(initialMessages.length, 1, 'assistant bubble after message_start')
    assertEqual(initialMessages[0]?.id, KEY, 'bubble id = live key')

    // ── 2. 分区 ref 包 Proxy 计数（commitMessages 的 existing.value 写入点）──
    let refAssignments = 0
    const inner = shallowRef<Message[]>(initialMessages)
    const countingRef = new Proxy(inner, {
      set(target, prop, value, receiver) {
        if (prop === 'value') refAssignments += 1
        return Reflect.set(target, prop, value, receiver)
      },
    })
    store.messages.value = new Map(store.messages.value).set(SID, countingRef)

    // ── 3. 一批 50 条 delta（from 顺序递进）─────────────────────────────
    const texts = Array.from({ length: 50 }, (_, i) => `t${i}-`)
    dispatcher(frame(SID, 'message.delta_batch', { epoch: EPOCH, deltas: textDeltas(0, texts) }))
    const full = texts.join('')
    verifyAfterBatch(store, full, refAssignments)

    // ── 4. 混合批：有效段（from = len）+ 陈旧段（from ≠ len）──────────────
    const before = store.getMessages(SID)[0]?.content ?? ''
    dispatcher(frame(SID, 'message.delta_batch', {
      epoch: EPOCH,
      deltas: [
        { key: KEY, contentIndex: 0, type: 'text', from: before.length, text: 'A1' },
        { key: KEY, contentIndex: 0, type: 'text', from: 0, text: 'STALE' },
        { key: KEY, contentIndex: 0, type: 'text', from: before.length + 2, text: 'B2' },
      ],
    }))
    verifyMixedBatch(store, before, refAssignments)

    // ── 5. 全陈旧批：无任何应用 → 无 ref 赋值 ───────────────────────────
    dispatcher(frame(SID, 'message.delta_batch', {
      epoch: EPOCH,
      deltas: [{ key: KEY, contentIndex: 0, type: 'text', from: 0, text: 'STALE2' }],
    }))
    verifyAllStaleBatch(store, before, refAssignments)

    // ── 6. 定稿（message_end）后的 delta_batch 被块闭合门丢弃 ────────────
    dispatcher(rec(SID, 'message.message_end', 2, EPOCH, {
      key: KEY,
      entry: assistantEntry(undefined, { text: `${before}A1B2`, timestamp: 1_700_000_020_000 }),
    }))
    const finalized = store.getMessages(SID)
    assertEqual(finalized[0]?.textFinalized, true, 'textFinalized after message_end')
    assertEqual(finalized[0]?.textChunks, undefined, 'chunks cleared by authoritative body')
    const assignmentsBeforeLate = refAssignments
    dispatcher(frame(SID, 'message.delta_batch', {
      epoch: EPOCH,
      deltas: [{ key: KEY, contentIndex: 0, type: 'text', from: finalized[0]?.content.length ?? 0, text: 'LATE' }],
    }))
    verifyPostFinalize(store, before, refAssignments, assignmentsBeforeLate)

    const st = store.testInternals._foldStatesForTest.get(SID)
    console.log(`[p2] refAssignments=${refAssignments} chunks=${full.length} appliedSeq=${st?.appliedSeq}`)
    markers('BATCH_OFFSET_OK')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    dispose()
  }
}

void main()
