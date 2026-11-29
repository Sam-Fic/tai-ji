/**
 * S3 轻量探针（acceptance.md S3 行）：epoch 翻转。
 *
 * 场景列：runtime 重启 / 分支导航 / fork 三形态的 `epoch` 记录；断言消费方整体替换、旧
 * epoch 帧全部忽略、不出现旧新混合。
 *
 * 形态 ↔ wire reason 映射（api.md「协议帧」表 `message.epoch` 行 + record-kinds.json epoch
 * 条目 note）：
 *   - runtime 重启      → reason `runtime-restart`（生产点：reattach 重种子）
 *   - 分支导航（撤回后） → reason `revoke`（生产点：撤回编排成功尾部重种子）
 *   - 分支导航 / fork   → reason `branch`（wire 值域成员，**当前无生产点**，登记不静默缺）；
 *                         fork 本身 = 新 session 新日志（源 session 活跃路径不变），以独立
 *                         分区首帧 epoch 1 的形态在第三段断言
 *
 * 断言（↔ 探针位置）：
 * - 静态：三处登记（shared protocol 的 `message.epoch` reason 联合 / runtime
 *   `SessionLogEpochReason` / record-kinds.json `reasons`）值域逐字一致；`branch` 零生产
 *   发射点（seed / epochFlip / flipAndSeed 三处调用形态均无 `'branch'` 实参）
 * - 进程内（每形态一个 fresh store）：epoch 记录到达 → epoch 翻转 + 记录缓冲清空 + 回合在途
 *   复位；其后旧 epoch 帧一律忽略（投影与 appliedSeq 均不变）；新 epoch 快照整体替换
 *   （旧纪元消息零残留、投影 id 唯一）；替换后再送旧 epoch 帧仍被忽略
 * - fork 形态：fork 目标分区以自己的 epoch 1 快照首帧注入，源分区投影与折叠态零改动
 *   （新 session 新日志，不回灌源 session）
 * - WITNESS（F-2026-11-30-5，已登记）：epoch 记录先到、新纪元快照 W 低于本地旧水位时，
 *   规则③ 拒收该快照（store.ts:539-548）——现象与证据已登记在
 *   docs/chat-log/t1-rootcause.md「新增发现」F-2026-11-30-5，本探针照现状立断言并标
 *   witness，不判红、不改语义
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/epoch-flip.mts
 * 预期：exit:0;contains:EPOCH_FLIP_OK
 */
import { readFileSync } from 'node:fs'
import type { Message } from '@taiji/shared'
import {
  assertEqual,
  assertTrue,
  fail,
  makeStore,
  markers,
  rec,
} from './_lib.mts'

const RUNTIME_SRC = new URL('../../../../packages/runtime/src/', import.meta.url)
const SHARED_PROTOCOL = new URL('../../../../packages/shared/src/protocol.ts', import.meta.url)
const RECORD_KINDS = new URL('../../../../packages/runtime/src/services/session-log/record-kinds.json', import.meta.url)

function fileMsg(id: string, role: 'user' | 'assistant', content: string): Message {
  return { id, role, content, status: 'complete', timestamp: 1_700_006_000_000, piEntryId: id }
}

/** 旧 epoch 的一条 live 记录（seq 20、epoch 1）——翻转后必须被一律忽略。 */
function staleFrame(sid: string, key: string, text: string) {
  return rec(sid, 'message.message_end', 20, 1, {
    key,
    entry: { type: 'message', id: key, parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 } },
  })
}

// ── 静态：值域登记一致性 + branch 零生产点 ────────────────────────────────

function staticChecks(): void {
  const protocol = readFileSync(SHARED_PROTOCOL, 'utf8')
  const wireMatch = /'message\.epoch':\s*\{[^}]*reason:\s*([^}]+)\}/.exec(protocol)
  assertTrue(wireMatch !== undefined, 'static: message.epoch wire row located in shared protocol')
  const wire = [...wireMatch![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!).sort()

  const sessionLog = readFileSync(new URL('services/session-log/session-log.ts', RUNTIME_SRC), 'utf8')
  const typeMatch = /export type SessionLogEpochReason = ([^\n]+)/.exec(sessionLog)
  assertTrue(typeMatch !== undefined, 'static: SessionLogEpochReason located')
  const runtimeSide = [...typeMatch![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!).sort()

  const kinds = JSON.parse(readFileSync(RECORD_KINDS, 'utf8')) as {
    kinds: Record<string, { reasons?: string[] }>
  }
  const registered = [...(kinds.kinds.epoch?.reasons ?? [])].sort()

  assertEqual(wire.join(','), 'branch,restore,revoke,runtime-restart', 'static: wire message.epoch reason domain')
  assertEqual(runtimeSide.join(','), wire.join(','), 'static: runtime SessionLogEpochReason === wire domain')
  assertEqual(registered.join(','), wire.join(','), 'static: record-kinds.json reasons === wire domain')

  // branch 零生产发射点：三类调用形态（seed 实参 / epochFlip 选项 / flipAndSeed 实参）均无 'branch'
  const emissionForms = [
    /seed\([^)]*'branch'/,
    /epochFlip:\s*'branch'/,
    /flipAndSeed\([^)]*'branch'/,
  ]
  const offenders: string[] = []
  for (const form of emissionForms) {
    if (form.test(sessionLog)) offenders.push(`session-log.ts matches ${form}`)
  }
  const seeder = readFileSync(new URL('services/session-log/session-log-seeder.ts', RUNTIME_SRC), 'utf8')
  for (const form of emissionForms) {
    if (form.test(seeder)) offenders.push(`session-log-seeder.ts matches ${form}`)
  }
  assertEqual(offenders.join(';'), '', "static: 'branch' has no production emission point (registered, not silently absent)")
  console.log('[s3] static: reason domain consistent across protocol / SessionLogEpochReason / record-kinds.json; branch registered without a production point')
}

// ── 进程内：三形态消费方行为 ──────────────────────────────────────────────

interface FormCase { label: string; reason: string }

const FORMS: FormCase[] = [
  { label: 'runtime-restart', reason: 'runtime-restart' },
  { label: 'branch', reason: 'branch' },
  { label: 'revoke', reason: 'revoke' },
]

function driveForm(label: string, reason: string): void {
  const sid = `probe-s3-${label}`
  const { store, dispose } = makeStore()
  try {
    // 旧纪元基线：快照（W=10）+ 两条 seq > W 的记录 + 一条 message_start（回合在途置位）
    store.hydrate(sid, [fileMsg('old-u1', 'user', 'old-user'), fileMsg('old-a1', 'assistant', 'old-assistant')],
      { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 },
      { epoch: 1, watermark: 10, anchorEntryId: 'old-u1', inflight: { blocks: [], tools: [] } })
    store.applyRecord(sid, rec(sid, 'message.message_start', 11, 1, { key: 'old-live', role: 'assistant' }))
    store.applyRecord(sid, rec(sid, 'message.message_end', 12, 1, {
      key: 'old-live',
      entry: { type: 'message', id: 'old-live', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'old-live-assistant' }], timestamp: 1 } },
    }))
    const st0 = store.testInternals._foldStatesForTest.get(sid)
    assertEqual(st0?.epoch, 1, `${label}: baseline epoch 1`)
    assertEqual(st0?.appliedSeq, 12, `${label}: baseline appliedSeq 12`)
    assertEqual(store.isGenerating(sid), true, `${label}: turn in flight before the flip`)
    const beforeFlip = store.getMessages(sid).map((m) => m.id).join(',')

    // ① epoch 记录到达（翻转信令）：epoch 翻转 + 记录缓冲清空 + 回合在途复位
    store.applyRecord(sid, rec(sid, 'message.epoch', 1, 2, { reason }))
    const st1 = store.testInternals._foldStatesForTest.get(sid)
    assertEqual(st1?.epoch, 2, `${label}: epoch flipped to 2 by the epoch record`)
    assertEqual(st1?.records.size, 0, `${label}: record buffer dropped (old-epoch frames never replay)`)
    assertEqual(store.isGenerating(sid), false, `${label}: turn-in-flight reset by the flip`)

    // ② 翻转后、新快照前：旧 epoch 帧一律忽略（投影与 appliedSeq 均不动）
    store.applyRecord(sid, staleFrame(sid, 'stale-1', 'stale-one'))
    store.applyRecord(sid, staleFrame(sid, 'stale-2', 'stale-two'))
    assertEqual(store.getMessages(sid).map((m) => m.id).join(','), beforeFlip, `${label}: stale epoch-1 frames ignored before the new snapshot`)
    assertEqual(st1?.appliedSeq, 12, `${label}: appliedSeq unchanged by stale frames`)

    // ③ 新纪元快照整体替换（W 13 ≥ 本地 10，规则③ 不拒）
    const fresh = [fileMsg('new-u1', 'user', 'new-user'), fileMsg('new-a1', 'assistant', 'new-assistant')]
    store.applySnapshot(sid, { messages: fresh, epoch: 2, watermark: 13, anchorEntryId: 'new-u1', inflight: { blocks: [], tools: [] } })
    const after = store.getMessages(sid).map((m) => m.id)
    assertEqual(after.join(','), 'new-u1,new-a1', `${label}: whole replacement by the new-epoch snapshot`)
    assertTrue(!after.some((id) => id.startsWith('old-')), `${label}: zero residue of the old epoch (no old/new mixing)`)
    assertEqual(new Set(after).size, after.length, `${label}: zero duplicates after replacement`)
    assertEqual(store.testInternals._foldStatesForTest.get(sid)?.watermark, 13, `${label}: watermark re-established at the new W`)

    // ④ 替换后再送旧 epoch 帧仍被忽略（不出现旧新混合）
    store.applyRecord(sid, staleFrame(sid, 'stale-3', 'stale-three'))
    assertEqual(store.getMessages(sid).map((m) => m.id).join(','), 'new-u1,new-a1', `${label}: stale epoch-1 frames still ignored after replacement`)
    console.log(`[s3] form ${label} (reason=${reason}): whole replacement, stale epoch-1 frames ignored, no old/new mixing`)
  } finally {
    dispose()
  }
}

// ── fork 形态：新 session 新日志，不回灌源 session ─────────────────────────

function driveForkForm(): void {
  const source = 'probe-s3-fork-source'
  const target = 'probe-s3-fork-target'
  const { store, dispose } = makeStore()
  try {
    store.hydrate(source, [fileMsg('src-u1', 'user', 'source-user')], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 },
      { epoch: 3, watermark: 40, anchorEntryId: 'src-u1', inflight: { blocks: [], tools: [] } })
    const before = store.getMessages(source).map((m) => m.id).join(',')
    const srcState = store.testInternals._foldStatesForTest.get(source)

    // fork 目标 = 新 session 新日志：首帧即 epoch 1 的快照（自身水位，与源无涉）
    store.hydrate(target, [fileMsg('fork-u1', 'user', 'fork-user'), fileMsg('fork-a1', 'assistant', 'fork-assistant')],
      { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 },
      { epoch: 1, watermark: 2, anchorEntryId: 'fork-u1', inflight: { blocks: [], tools: [] } })
    const tgtState = store.testInternals._foldStatesForTest.get(target)
    assertEqual(store.getMessages(target).map((m) => m.id).join(','), 'fork-u1,fork-a1', 'fork: target partition hydrated from its own log')
    assertEqual(tgtState?.epoch, 1, 'fork: target starts at epoch 1 (new session, new log)')
    assertEqual(tgtState?.watermark, 2, 'fork: target watermark is its own')

    // 源 session 活跃路径不变：投影与折叠态零改动，目标记录不回灌源分区
    assertEqual(store.getMessages(source).map((m) => m.id).join(','), before, 'fork: source projection untouched')
    assertEqual(srcState?.epoch, 3, 'fork: source epoch untouched')
    assertEqual(srcState?.watermark, 40, 'fork: source watermark untouched')
    store.applyRecord(target, rec(target, 'message.message_end', 3, 1, {
      key: 'fork-live',
      entry: { type: 'message', id: 'fork-live', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'fork-live-user' }], timestamp: 1 } },
    }))
    assertEqual(store.getMessages(target).map((m) => m.id).join(','), 'fork-u1,fork-a1,fork-live', 'fork: target record applied to the target partition')
    assertEqual(store.getMessages(source).map((m) => m.id).join(','), before, 'fork: no cross-session contamination of the source partition')
    console.log('[s3] form fork: new session new log (epoch 1), source partition untouched, zero cross-session contamination')
  } finally {
    dispose()
  }
}

// ── WITNESS：F-2026-11-30-5（epoch 记录先到 + 新 W 低于旧水位） ────────────

function witnessRecordFirstLowWatermark(): void {
  const sid = 'probe-s3-witness'
  const { store, dispose } = makeStore()
  try {
    store.hydrate(sid, [fileMsg('w-old-u1', 'user', 'witness-old-user')], { truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 },
      { epoch: 1, watermark: 500, anchorEntryId: 'w-old-u1', inflight: { blocks: [], tools: [] } })
    // epoch 记录先到（翻转信令不复位水位）
    store.applyRecord(sid, rec(sid, 'message.epoch', 1, 2, { reason: 'runtime-restart' }))
    assertEqual(store.testInternals._foldStatesForTest.get(sid)?.epoch, 2, 'witness: epoch flipped by the record')
    assertEqual(store.testInternals._foldStatesForTest.get(sid)?.watermark, 500, 'witness: watermark NOT reset by the epoch record')
    // 新纪元快照 W=3 低于本地旧水位 500 → 规则③ 拒收
    store.applySnapshot(sid, { messages: [fileMsg('w-new-u1', 'user', 'witness-new-user')], epoch: 2, watermark: 3, anchorEntryId: 'w-new-u1', inflight: { blocks: [], tools: [] } })
    assertEqual(store.getMessages(sid).map((m) => m.id).join(','), 'w-old-u1', 'witness: stale snapshot rejected by rule 3 (known gap)')
    console.log('[s3] WITNESS F-2026-11-30-5 (registered in docs/chat-log/t1-rootcause.md): epoch record arriving before a lower-watermark new-epoch snapshot → rule 3 rejects it, projection not replaced. Witnessed as-is; not a FAIL, semantics unchanged.')
  } finally {
    dispose()
  }
}

async function main(): Promise<void> {
  try {
    staticChecks()
    for (const form of FORMS) driveForm(form.label, form.reason)
    driveForkForm()
    witnessRecordFirstLowWatermark()
    markers('EPOCH_FLIP_OK')
  } catch (err) {
    fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`)
  }
}

void main()
