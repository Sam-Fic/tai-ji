/**
 * [frontend-incremental T6] pathVersion 规则 1 双向验证 + invalidateSubscription ordinal 键清理探针。
 *
 * 验收（acceptance.md T6，覆盖 G2/F2/缺口②）：
 * - STALE_SNAPSHOT_REJECTED：watermark < W 陈旧快照拒绝、分区零变化（同 instance 同 n
 *   且 snapshot.watermark < 本地水位 → rejectStaleFileLogSnapshot）；
 * - NEW_PATHVERSION_ACCEPTED：n 递增（活跃路径变更）与 instance 变更（runtime 重启）
 *   解除替换——陈旧基线不再阻挡新快照，旧前缀页（prefixOrdinals）随 pathChanged 丢弃，
 *   instance 变更清 aliases/closedBlocks；
 * - ORDINAL_KEY_CLEARED：invalidateSubscription 清 `ordinal:` 前缀的 in-flight 去重键
 *   （缺口②：残留死 Promise 会让 respawn 后首次 ordinal 订阅被去重收敛而不重发 RPC——
 *   可观察判据 = 失效后重订必须重新发出 subscribe RPC，且兄弟 session 不被误伤）。
 *
 * 驱动形态：快照侧 = store.applySnapshot/prependHistory 直驱（filelog 规则 1）；订阅侧 =
 * subscription-state.ts 公开面（setSubscriptionPorts 注入挂起 spy + subscribeSessionFromOrdinal）。
 * 判定只读对外可观察事实：分区引用 / 投影长度 / testInternals 折叠状态诊断口 / spy 调用计数。
 */
import { parseArgs, makeStore, baselineRange, resetOrdinals, assertOk } from './chat-store-driver.mjs'
import {
  setSubscriptionPorts,
  subscribeSessionFromOrdinal,
  invalidateSubscription,
  resetSubscriptionStates,
} from '../../packages/core/src/coordination/subscription-state.ts'

parseArgs(process.argv, {})

// ── 场景 A/B：pathVersion 规则 1 双向 ──
resetOrdinals()
const { store, dispose } = makeStore()
const SID = 's-snapshot-gate'
const INSTANCE = 'rt-probe'

// 基线快照：窗口 [500..599] 共 100 条，水位 599
const windowStart = 500
const baseline = baselineRange(500, 600) // ordinal 500..599
store.applySnapshot(SID, {
  messages: baseline,
  pathVersion: { instance: INSTANCE, n: 1 },
  watermark: 599,
  windowStartOrdinal: windowStart,
})
assertOk(store.getMessages(SID).length === 100, `基线快照应 100 条，实际 ${store.getMessages(SID).length}`)

// 前缀页（ordinal 300..399，窗口外更早历史）→ prefixOrdinals 建立
const prefixPage = baselineRange(300, 400) // ordinal 300..399
store.prependHistory(SID, prefixPage, { pathVersion: { instance: INSTANCE, n: 1 } })
let fold = store.testInternals._foldStatesForTest.get(SID)
assertOk(fold.prefixOrdinals.length === 100, `前缀页应建立 100 项 prefixOrdinals，实际 ${fold.prefixOrdinals.length}`)
assertOk(store.getMessages(SID).length === 200, `前缀并入后应 200 条，实际 ${store.getMessages(SID).length}`)

// ── STALE_SNAPSHOT_REJECTED：同 instance 同 n、watermark < 本地水位 → 拒绝零变化 ──
const stable = store.getMessages(SID)
const stableRef = store.messages.value.get(SID).value
store.applySnapshot(SID, {
  messages: baseline,
  pathVersion: { instance: INSTANCE, n: 1 },
  watermark: 100, // < 本地水位 599：陈旧快照
  windowStartOrdinal: windowStart,
})
assertOk(store.getMessages(SID) === stable, '陈旧快照应被拒绝（投影引用不变）')
assertOk(store.messages.value.get(SID).value === stableRef, '陈旧快照应零 commit（分区内层 ref 不替换）')
assertOk(store.getMessages(SID).length === 200, '陈旧快照不得改写分区长度')
fold = store.testInternals._foldStatesForTest.get(SID)
assertOk(fold.prefixOrdinals.length === 100, '陈旧快照不得丢弃前缀页')
console.log('STALE_SNAPSHOT_REJECTED')

// ── NEW_PATHVERSION_ACCEPTED（n 递增）：pathChanged 解除替换，丢旧前缀页 ──
store.applySnapshot(SID, {
  messages: baseline,
  pathVersion: { instance: INSTANCE, n: 2 }, // n 递增：活跃路径变更
  watermark: 599,
  windowStartOrdinal: windowStart,
})
fold = store.testInternals._foldStatesForTest.get(SID)
assertOk(store.getMessages(SID).length === 100, `n 递增快照应被接受并整体替换（100 条），实际 ${store.getMessages(SID).length}`)
assertOk(fold.prefixOrdinals.length === 0, 'pathChanged 应丢弃旧前缀页（prefixOrdinals 清空）')
assertOk(fold.pathVersion.n === 2, '基线应推进到 n=2')
console.log('NEW_PATHVERSION_ACCEPTED')

// ── NEW_PATHVERSION_ACCEPTED（instance 变更）：解除替换 + aliases/closedBlocks 清空 ──
// 预置 aliases（确认帧别名登记）与 closedBlocks（块闭合）
store.applyRecord(SID, hintOf(SID, 'message.entry_appended', {
  ordinal: 600,
  entryId: 'e600',
  key: 'm600',
  entry: messageEntryOf('e600', 'user', 'before-restart'),
}))
store.applyRecord(SID, hintOf(SID, 'message.message_start', { key: 'k-live' }))
store.applyRecord(SID, hintOf(SID, 'message.block_end', { key: 'k-live', contentIndex: 0, type: 'text', text: 'X' }))
fold = store.testInternals._foldStatesForTest.get(SID)
assertOk(fold.aliases.size > 0 && fold.closedBlocks.size > 0, '预置 aliases/closedBlocks 应在位')

store.applySnapshot(SID, {
  messages: baseline,
  pathVersion: { instance: 'rt-restarted', n: 1 }, // instance 变更：runtime 重启
  watermark: 599,
  windowStartOrdinal: windowStart,
})
fold = store.testInternals._foldStatesForTest.get(SID)
assertOk(store.getMessages(SID).length === 100, 'instance 变更快照应被接受（解除替换）')
assertOk(fold.pathVersion.instance === 'rt-restarted', '基线应切换到新 instance')
// 清的是旧 instance 作用域状态：旧别名不残留；快照自身别名段照常重建（窗口 100 条 piEntryId→id）
assertOk(!fold.aliases.has('e600'), 'instance 变更应丢弃旧 instance 别名（e600 不残留）')
assertOk(fold.aliases.size === 100, `快照别名段应按新快照重建（100 条），实际 ${fold.aliases.size}`)
assertOk(fold.closedBlocks.size === 0, 'instance 变更应清空 closedBlocks（快照不重建该表，残留即旧路径泄漏）')
console.log('NEW_PATHVERSION_ACCEPTED')
dispose()

function hintOf(sessionId, type, payload) {
  return { type, payload: { sessionId, ...payload } }
}

function messageEntryOf(id, role, text) {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    message: { role, content: [{ type: 'text', text }], timestamp: 0 },
  }
}

// ── 场景 C：ORDINAL_KEY_CLEARED（缺口②：invalidateSubscription 清 ordinal: 去重键）──
{
  const calls = []
  const pendingForever = () => new Promise(() => {}) // 挂起的 subscribe RPC（死 Promise 形态）
  setSubscriptionPorts({
    subscribe: () => pendingForever(),
    subscribeByOrdinal: (sessionId) => {
      calls.push(sessionId)
      return pendingForever()
    },
    replay: () => {},
  })

  // ws1/ws2 形态的两条 ordinal 订阅在途（reply 挂起）
  void subscribeSessionFromOrdinal('s-a')
  void subscribeSessionFromOrdinal('s-ab')
  await Promise.resolve()
  await Promise.resolve()
  assertOk(calls.length === 2, `两条在途订阅应各发一次 RPC，实际 ${calls.length}`)

  // 未清理的对照语义：s-ab 再次订阅会被 in-flight 死 Promise 收敛（不重发）——先验证该语义在位
  void subscribeSessionFromOrdinal('s-ab')
  await Promise.resolve()
  await Promise.resolve()
  assertOk(calls.length === 2, `在途去重应收敛重复订阅（不重发），实际 ${calls.length}`)

  // 缺口②：invalidateSubscription('s-a') 清 ordinal:s-a 键 → 重订必须重发 RPC
  invalidateSubscription('s-a')
  void subscribeSessionFromOrdinal('s-a')
  await Promise.resolve()
  await Promise.resolve()
  assertOk(calls.length === 3, `失效后重订必须重发 subscribe RPC（ordinal 键已清），实际 ${calls.length}`)

  // 精确边界：s-ab 的键不得被误伤（同前缀兄弟 session 继续被去重收敛）
  void subscribeSessionFromOrdinal('s-ab')
  await Promise.resolve()
  await Promise.resolve()
  assertOk(calls.length === 3, `兄弟 session 的 ordinal 键不得被误清（仍收敛），实际 ${calls.length}`)

  resetSubscriptionStates()
}
console.log('ORDINAL_KEY_CLEARED')
console.log('SNAPSHOT_GATE_PROBE_OK')
