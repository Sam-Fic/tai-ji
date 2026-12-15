/**
 * [frontend-incremental T5] inflight → 确认原子交接 + 性质回归探针。
 *
 * 验收（acceptance.md T5，覆盖 G2/F2/缺口⑤）：
 * - inflight → 确认原子交接 + applyFileLogPendingEnd 去重清理残余 inflight
 *   （PENDING_END_CLEAN，缺口⑤：去重早退不吞投影提交——本帧已删过 inflight，
 *   即使待确认副本因身份守卫不写，投影仍须随删层更新）；
 * - 既有 2000 步随机交错性质回归（PROPERTY_OK）：seeded 随机事件流（confirm /
 *   pendingEnd / start / delta / blockEnd / turnComplete / notice / snapshot /
 *   staleSnapshot / duplicate / restart / pathChange / prepend / optimisticUser）
 *   逐步对拍 store 与等价参照模型（ReferenceModel）。
 *
 * 驱动形态：性质回归直接 import packages/core/probes/chat-log-filelog/property-model.mts
 * 的 runFileLogProperty（探针与单测同源驱动，覆盖率断言内建于该函数：2000 步配额下
 * staleSnapshot/duplicateConfirmation 各 200 次、droppedNotice 100 次、低序回填/窗口外
 * 确认/前缀页覆盖均 >0）。缺口⑤场景 = store-incremental-projection.test.ts 同款直驱。
 */
import { parseArgs, makeStore, resetOrdinals, nextOrdinal, toolAssistant, userAt, hint, messageEntry, assertOk } from './chat-store-driver.mjs'
import { runFileLogProperty } from '../../packages/core/probes/chat-log-filelog/property-model.mts'

const args = parseArgs(process.argv, { seed: '20261213', steps: '2000' })
const SEED = Number(args.seed)
const STEPS = Number(args.steps)

// ── 场景 A：PENDING_END_CLEAN（缺口⑤）──
resetOrdinals()
{
  const { store, dispose } = makeStore()
  const SID = 's-pending-end-clean'
  // 持久层尾部含 piEntryId = entry-m1 的消息（身份守卫按 piEntryId 命中形态）
  const m0 = { ...userAt('m0'), ordinal: nextOrdinal() }
  const m1 = { ...toolAssistant('m1', 100), ordinal: nextOrdinal() }
  store.applySnapshot(SID, { messages: [m0, m1], pathVersion: { instance: 'probe-handoff', n: 0 }, watermark: nextOrdinal() - 1 })
  // 在途层放入独立 key 的新气泡（key 与持久层 id 不冲突，message_start 正常建 inflight）
  store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'k-live' }))
  assertOk(
    store.getMessages(SID).some((m) => m.id === 'k-live' && m.status === 'streaming'),
    'message_start 后在途气泡应在投影',
  )

  // message_end（无 ordinal = pendingEnd 通道）携带 entry id 命中持久层尾部身份：
  // 身份守卫去重早退（无第二份待确认副本入层），但本帧已删过 inflight → 投影必须提交清理残余
  store.applyRecord(SID, hint(SID, 'message.message_end', {
    key: 'k-live',
    entry: messageEntry('entry-m1', 'user', 'final'),
  }))
  const after = store.getMessages(SID)
  assertOk(
    after.every((m) => !(m.id === 'k-live' && m.status === 'streaming')),
    '原子交接：残余 inflight 必须随 pendingEnd 清理（去重早退不吞投影提交）',
  )
  assertOk(after.length === 2, `去重早退：不得写入第二份待确认副本（长度=${after.length}，要求 2）`)
  dispose()
}
console.log('PENDING_END_CLEAN')

// ── 场景 B：PROPERTY_OK（2000 步随机交错性质回归）──
const result = runFileLogProperty({ seed: SEED, steps: STEPS })
console.log(
  `PROPERTY_RUN seed=${result.seed} steps=${result.steps} ` +
  `staleSnapshot=${result.counts.staleSnapshot} duplicate=${result.counts.duplicateConfirmation} ` +
  `droppedNotice=${result.counts.droppedNotice} lowOrdinalBackfill=${result.counts.lowOrdinalBackfill} ` +
  `outsideWindowConfirm=${result.counts.outsideWindowConfirm} prefixPages=${result.counts.prefixPages}`,
)
assertOk(result.seed === SEED && result.steps === STEPS, 'runFileLogProperty 应按参数执行')
console.log('PROPERTY_OK')
console.log('HANDOFF_ATOMICITY_PROBE_OK')
