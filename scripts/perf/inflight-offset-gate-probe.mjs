/**
 * [frontend-incremental T4] 偏移门与 closedBlocks 双向验证探针。
 *
 * 验收（acceptance.md T4，覆盖 G2/F2/缺口③④）：
 * - thinking 首帧 from > 0 与重复/滞后 delta 被拒（OFFSET_REJECTED）；
 * - 同 contentIndex 的 text/thinking 闭合隔离（CLOSED_ISOLATED）；
 * - block_end / message_end 到达后收敛全文（CONVERGED）。
 *
 * 驱动形态 = store-incremental-projection.test.ts 缺口③④用例（store.applyRecord 直驱
 * filelog hint 路径）。判定只读对外可观察事实：投影引用恒等（被拒帧零投影污染）、
 * inflight.thinking 槽位、closedBlocks 诊断口键集、投影末条正文。
 */
import { parseArgs, makeStore, resetOrdinals, hint, messageEntry, contentTextOf, assertOk } from './chat-store-driver.mjs'

parseArgs(process.argv, {})

resetOrdinals()
const { store, dispose } = makeStore()
const PV = { instance: 'probe-offset-gate', n: 0 }

function freshSession(sid) {
  store.applySnapshot(sid, { messages: [], pathVersion: PV, watermark: 0 })
  store.applyRecord(sid, hint(sid, 'message.message_start', { key: 'k1' }))
}

// ── 场景 A：OFFSET_REJECTED ──
// 缺口③：无 thinking 块时 from > 0 的首帧被拒（与 text 分支偏移门对称）——乱序首帧落地
// 会产生无头截断正文，拒绝等权威全文。
const sidA = 'p-offset'
freshSession(sidA)
const stableA = store.getMessages(sidA)
store.applyRecord(sidA, hint(sidA, 'message.text_delta', {
  key: 'k1', contentIndex: 2, type: 'thinking', from: 5, delta: 'orphan',
}))
let inflight = store.getMessages(sidA)[0]
assertOk(inflight.thinking === undefined, 'from>0 的 thinking 首帧应被拒（零投影污染）')
assertOk(store.getMessages(sidA) === stableA, '被拒帧不得改写投影（分区引用不变）')

// 重复/滞后 text delta（from 越过当前长度）同样被偏移门拒绝
store.applyRecord(sidA, hint(sidA, 'message.delta_batch', {
  deltas: [{ key: 'k1', contentIndex: 0, type: 'text', from: 999, text: 'late' }],
}))
assertOk(store.getMessages(sidA) === stableA, '滞后 delta 帧不得改写投影（分区引用不变）')
console.log('OFFSET_REJECTED')

// ── 场景 B：CLOSED_ISOLATED（缺口④：closedBlocks 键含 type 维度）──
const sidB = 'p-closed'
freshSession(sidB)
// text 块 0 闭合
store.applyRecord(sidB, hint(sidB, 'message.block_end', {
  key: 'k1', contentIndex: 0, type: 'text', text: 'TEXT-BODY',
}))
assertOk(store.getMessages(sidB)[0].content === 'TEXT-BODY', 'block_end 应收敛 text 权威全文')
// 闭合后的 text 块滞后 delta 被拒
store.applyRecord(sidB, hint(sidB, 'message.delta_batch', {
  deltas: [{ key: 'k1', contentIndex: 0, type: 'text', from: 9, text: 'late' }],
}))
assertOk(store.getMessages(sidB)[0].content === 'TEXT-BODY', '闭合 text 块的滞后 delta 应被拒')
// 同 contentIndex 的 thinking 块不受 text 闭合遮蔽：from 0 首帧照常落地
store.applyRecord(sidB, hint(sidB, 'message.thinking_delta', {
  key: 'k1', contentIndex: 0, type: 'thinking', from: 0, delta: 'THINK',
}))
inflight = store.getMessages(sidB)[0]
assertOk(inflight.thinking !== undefined && inflight.thinking[0].content === 'THINK',
  '同 contentIndex 的 thinking 块应独立记账（不被 text 闭合遮蔽）')
// thinking 块闭合后其自身滞后 delta 同样被拒（type 维度独立记账）
store.applyRecord(sidB, hint(sidB, 'message.block_end', {
  key: 'k1', contentIndex: 0, type: 'thinking', text: 'THINK-FINAL',
}))
store.applyRecord(sidB, hint(sidB, 'message.delta_batch', {
  deltas: [{ key: 'k1', contentIndex: 0, type: 'thinking', from: 5, text: 'late' }],
}))
inflight = store.getMessages(sidB)[0]
assertOk(inflight.thinking[0].content === 'THINK-FINAL', '闭合 thinking 块的滞后 delta 应被拒')
// closedBlocks 诊断口键集：同 contentIndex 两键并存（key:type:contentIndex）
const closedKeys = [...store.testInternals._foldStatesForTest.get(sidB).closedBlocks].sort()
assertOk(
  closedKeys.includes('k1:text:0') && closedKeys.includes('k1:thinking:0') && closedKeys.length === 2,
  `closedBlocks 键应含 type 维度两键，实际 ${JSON.stringify(closedKeys)}`,
)
console.log(`CLOSED_ISOLATED keys=${closedKeys.join(',')}`)

// ── 场景 C：CONVERGED（block_end / message_end 权威全文收敛）──
const sidC = 'p-converged'
freshSession(sidC)
store.applyRecord(sidC, hint(sidC, 'message.text_delta', {
  key: 'k1', contentIndex: 0, type: 'text', from: 0, delta: 'PART',
}))
// block_end 权威体覆盖增量累积
store.applyRecord(sidC, hint(sidC, 'message.block_end', {
  key: 'k1', contentIndex: 0, type: 'text', text: 'FULL-BODY-FROM-BLOCK-END',
}))
assertOk(store.getMessages(sidC)[0].content === 'FULL-BODY-FROM-BLOCK-END',
  'block_end 到达后正文应收敛为权威全文')

// message_end（无 ordinal = pendingEnd 通道）携带权威 entry：inflight 交接出待确认层
store.applyRecord(sidC, hint(sidC, 'message.message_end', {
  key: 'k1',
  entry: messageEntry('entry-converged', 'assistant', 'CONFIRMED-FULL-BODY'),
}))
const settled = store.getMessages(sidC)
const settledMsg = settled.find((m) => m.id === 'k1')
assertOk(settledMsg !== undefined, 'message_end 后 k1 消息应仍在投影')
assertOk(settledMsg.status === 'complete', 'message_end 后消息应转 complete')
assertOk(contentTextOf(settledMsg) === 'CONFIRMED-FULL-BODY',
  `message_end 后正文应收敛为权威全文，实际 ${JSON.stringify(contentTextOf(settledMsg))}`)
assertOk(settled.every((m) => m.status !== 'streaming'), 'inflight 流式残余应清零')
console.log('CONVERGED')

dispose()
console.log('INFLIGHT_OFFSET_GATE_PROBE_OK')
