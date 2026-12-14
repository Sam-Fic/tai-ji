/**
 * [frontend-incremental T3] 确认路径增量探针。
 *
 * 验收（acceptance.md T3，覆盖 G2/F1/W1/缺口⑥）：
 * - 600 条消息会话确认 1 条新 entry_appended 后前 599 条引用 === 不变（CONFIRM_IDENTITY_599）；
 * - 0 变更 delta_batch 与重复确认零 commitMessages（ZERO_COMMIT_ON_NOOP）。
 *
 * 验证口径：
 * 1. CONFIRM_IDENTITY_599：硬断言（确认帧 applyRecord 后前 599 条投影引用逐项 ===）。
 * 2. ZERO_COMMIT_ON_NOOP：commitMessages 计数用 messages 分区 ShallowRef 触发计数旁证
 *    （chat store 的分区提交唯一入口 commitMessages = 内层分区 ref 的 .value 数组替换；
 *    vue watch 对该 shallowRef 的触发次数即真实 commit 次数）。先以一帧有效确认作为
 *    watcher 有效性对照（commits 必须 +1，防「watcher 未挂上恒 0」假绿），再断言
 *    0 变更 delta_batch（空 deltas）与同 ordinal 重复确认两帧 commits 增量 === 0。
 *    重复确认零 commit 的实现锚（store.ts applyFileLogConfirmation 缺口⑥分支）：
 *    ordinal 已在持久层且临时层无残余可删 → 零分配 no-op。
 */
import { nextTick } from 'vue'
import { parseArgs, makeStore, makeBaseline, resetOrdinals, nextOrdinal, hint, messageEntry, countCommits, assertOk } from './chat-store-driver.mjs'

const args = parseArgs(process.argv, { messages: 600 })
const MESSAGE_COUNT = Number(args.messages)

resetOrdinals()
const { store, dispose } = makeStore()
const SID = 's-confirm-identity'

store.applySnapshot(SID, { messages: makeBaseline(MESSAGE_COUNT), pathVersion: { instance: 'probe-confirm', n: 0 }, watermark: nextOrdinal() - 1 })
const before = store.getMessages(SID).slice()
assertOk(before.length === MESSAGE_COUNT, `基线应 ${MESSAGE_COUNT} 条，实际 ${before.length}`)

// 确认 1 条新 entry（ordinal 接在基线尾部）
const confirmFrame = hint(SID, 'message.entry_appended', {
  ordinal: nextOrdinal(),
  entryId: 'entry-new',
  key: 'm-new',
  entry: messageEntry('entry-new', 'user', 'follow-up'),
})
store.applyRecord(SID, confirmFrame)

const after = store.getMessages(SID)
assertOk(after.length === MESSAGE_COUNT + 1, `确认后应 ${MESSAGE_COUNT + 1} 条，实际 ${after.length}`)
let identical = 0
for (let i = 0; i < MESSAGE_COUNT - 1; i += 1) {
  if (after[i] === before[i]) identical += 1
}
assertOk(identical === MESSAGE_COUNT - 1, `确认路径引用恒等 ${identical}/${MESSAGE_COUNT - 1}（要求 100%）`)
assertOk(after[MESSAGE_COUNT].id === 'm-new', '新确认消息 id 应为 key')
console.log(`CONFIRM_IDENTITY_${identical}`)

// ── ZERO_COMMIT_ON_NOOP：ShallowRef 触发计数旁证（watch 回调 pre-flush 时序，每帧后 nextTick 结算）──
const counter = countCommits(store, SID)

// 对照帧（watcher 有效性自检）：第二条新确认必须真实 commit 一次
store.applyRecord(SID, hint(SID, 'message.entry_appended', {
  ordinal: nextOrdinal(),
  entryId: 'entry-new-2',
  key: 'm-new-2',
  entry: messageEntry('entry-new-2', 'user', 'second'),
}))
await nextTick()
assertOk(counter.count === 1, `有效确认帧应 commit 1 次（watcher 对照），实际 ${counter.count}`)

// 零变更帧①：空 deltas / 空 progress（runtime 心跳帧形态）→ 批内全 no-op
store.applyRecord(SID, hint(SID, 'message.delta_batch', { deltas: [], progress: [] }))
await nextTick()
assertOk(counter.count === 1, `空 deltas 帧不得 commit（commits=${counter.count}）`)

// 零变更帧②：同 ordinal 重复确认（缺口⑥幂等命中，临时层已空 → 零分配 no-op）
store.applyRecord(SID, confirmFrame)
await nextTick()
assertOk(counter.count === 1, `重复确认帧不得 commit（commits=${counter.count}）`)
const stable = store.getMessages(SID)
assertOk(stable.length === MESSAGE_COUNT + 2, `重复确认不得新增副本（长度=${stable.length}）`)
counter.stop()

console.log('ZERO_COMMIT_ON_NOOP')

dispose()
console.log('CONFIRMATION_IDENTITY_PROBE_OK')
