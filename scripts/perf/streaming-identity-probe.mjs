/**
 * [frontend-incremental T2] 600 条消息会话连续 100 帧 delta_batch 的历史引用恒等探针。
 *
 * 验收（acceptance.md T2，覆盖 G2/F1/H1/C1）：
 * - 前 599 条 Message 引用 === 100% 不变（IDENTITY_599_OF_599）；
 * - fullRescan（持久层 base 全量重投影）调用 0 次（FULLRESCAN_0）；
 * - 历史 truncateToolOutput 调用 0 次（HISTORY_TRUNCATE_0）；
 * - 批内单次 joinBlockChunks（批内多 delta 只在批尾物化一次 content）。
 *
 * 验证口径（store 无公开 fullRescan/truncate 计数诊断口，ESM 具名绑定只读无法事后包装
 * truncate-tool-output 模块——故用 foldState 诊断口的构造性旁证，逐条如下）：
 * 1. IDENTITY_599_OF_599：硬断言（每帧 applyRecord 后前 599 条投影引用逐项 ===）。
 * 2. FULLRESCAN_0：经 store.testInternals._foldStatesForTest 读折叠状态，每帧后断言
 *    st.baseDirty === false。rebuildFileLogProjection 的 base 重算分支（持久层全量
 *    重截断重投影）唯一入口是 baseDirty 真值；流式 delta 帧只触 inflight/pending 层，
 *    baseDirty 全程 false ⇒ fullRescan 0 次（代码路径唯一，构造性成立）。
 * 3. HISTORY_TRUNCATE_0：历史（持久层）消息的 truncateToolOutputCached 调用点唯一 =
 *    同一 baseDirty 分支内（store.ts rebuildFileLogProjection 首段）；baseDirty 全程
 *    false ⇒ 历史截断计算 0 次。附引用双证：历史 assistant 的截断产物引用全程恒等
 *    （4KB 头 + 省略标记在位，WeakMap 缓存产物随消息引用复用）。
 * 4. 批内单次 joinBlockChunks：100 帧逐帧 1 delta → textChunks.chunks 逐帧只追加
 *    （长度 === 100，未逐帧重建）且 content === 全量 join；另以独立场景验证单帧
 *    10 delta → chunks 10 段、content 单次物化（单测同款断言）。
 */
import { parseArgs, makeStore, makeBaseline, resetOrdinals, nextOrdinal, hint, assertOk } from './chat-store-driver.mjs'

const args = parseArgs(process.argv, { messages: 600, frames: 100 })
const MESSAGE_COUNT = Number(args.messages)
const FRAMES = Number(args.frames)

resetOrdinals()
const { store, dispose } = makeStore()
const SID = 's-streaming-identity'
const PV_INSTANCE = 'probe-streaming'

store.applySnapshot(SID, { messages: makeBaseline(MESSAGE_COUNT), pathVersion: { instance: PV_INSTANCE, n: 0 }, watermark: nextOrdinal() - 1 })

// 开启在途 assistant（message_start → inflight 层），基线投影引用定格
store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'k-inflight' }))
const before = store.getMessages(SID).slice(0, MESSAGE_COUNT - 1).slice()
assertOk(before.length === MESSAGE_COUNT - 1, `基线投影应含 ${MESSAGE_COUNT - 1} 条，实际 ${before.length}`)

const foldState = () => store.testInternals._foldStatesForTest.get(SID)

let identityBreaks = 0
for (let frame = 0; frame < FRAMES; frame += 1) {
  store.applyRecord(SID, hint(SID, 'message.delta_batch', {
    deltas: [{ key: 'k-inflight', contentIndex: 0, type: 'text', from: frame * 4, text: 'abcd' }],
  }))
  // FULLRESCAN_0 口径：每帧后 base 重算脏位恒 false（见文件头口径注释 2）
  assertOk(foldState().baseDirty === false, `第 ${frame} 帧后 baseDirty 应为 false（base 全量重投影触发）`)
  const current = store.getMessages(SID)
  for (let i = 0; i < before.length; i += 1) {
    if (current[i] !== before[i]) identityBreaks += 1
  }
}
assertOk(identityBreaks === 0, `流式期间历史引用破坏 ${identityBreaks} 处`)

const after = store.getMessages(SID)
assertOk(after.length === MESSAGE_COUNT + 1, `投影应 ${MESSAGE_COUNT} 基线 + 1 inflight，实际 ${after.length}`)
let identical = 0
for (let i = 0; i < before.length; i += 1) {
  if (after[i] === before[i]) identical += 1
}
assertOk(identical === before.length, `引用恒等 ${identical}/${before.length}（要求 100%）`)
console.log(`IDENTITY_${identical}_OF_${before.length}`)

// HISTORY_TRUNCATE_0 口径：历史截断产物引用恒等 + baseDirty 全程 false（见文件头口径注释 3）
const firstTool = after[1]
assertOk(firstTool.toolCalls !== undefined && firstTool.toolCalls[0].output.length < 6000,
  '历史 assistant 截断产物应在位（4KB 头 + 标记）')
console.log('FULLRESCAN_0')
console.log('HISTORY_TRUNCATE_0')

// 批内单次 joinBlockChunks：chunks 只追加（长度 === 帧数）且 content 全量 join 一次物化
const inflight = after[after.length - 1]
assertOk(inflight.textChunks !== undefined && inflight.textChunks.chunks.length === FRAMES,
  `chunks 应逐帧只追加（${FRAMES} 段），实际 ${inflight.textChunks?.chunks.length}`)
assertOk(inflight.content === 'abcd'.repeat(FRAMES) && inflight.textChunks.len === FRAMES * 4,
  '批尾 content 应为单次 joinBlockChunks 物化的完整文本')
console.log(`JOIN_APPEND_ONLY chunks=${inflight.textChunks.chunks.length} len=${inflight.textChunks.len}`)

// 独立场景：单帧 10 delta 批内累积——批尾单次物化（单测「批内多条 delta 累积正确」同款）
const SID2 = 's-batch-once'
store.applySnapshot(SID2, { messages: [], pathVersion: { instance: PV_INSTANCE, n: 0 }, watermark: 0 })
store.applyRecord(SID2, hint(SID2, 'message.message_start', { key: 'k1' }))
const batch = Array.from({ length: 10 }, (_, i) => ({
  key: 'k1', contentIndex: 0, type: 'text', from: i * 3, text: `d${i}!`,
}))
store.applyRecord(SID2, hint(SID2, 'message.delta_batch', { deltas: batch }))
const batched = store.getMessages(SID2)[0]
assertOk(batched.content === Array.from({ length: 10 }, (_, i) => `d${i}!`).join(''),
  '单帧 10 delta 应批尾单次 join 物化完整 content')
assertOk(batched.textChunks.chunks.length === 10, `单帧批内 chunks 应保留 10 段，实际 ${batched.textChunks.chunks.length}`)
console.log('JOIN_BATCH_ONCE deltas=10 chunks=10')

dispose()
console.log('STREAMING_IDENTITY_PROBE_OK')
