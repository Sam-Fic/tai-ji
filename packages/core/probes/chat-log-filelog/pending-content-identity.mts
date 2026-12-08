/**
 * A3-5 回归（prune 波次 1；[filelog m3] 修订）：待确认层互斥只认身份，内容签名去重退役。
 *
 * 内容相同 ≠ 同一条消息：
 * - 「两条独立的同内容消息」（连发两次「继续」、工具对同一命令回显同样输出）
 *   → 各自存活，带序号确认后各占一位（m3 后无任何内容扫描删除面）；
 * - 「同一逻辑消息的重复呈现」＝文件领先幽灵 → 按身份收口：规则 2 确认按键/按 entryId
 *   移除待确认层；规则 3 写入前身份守卫（同 entry 已在持久层尾部窗口 / 别名已指向该 key
 *   则不写）。快照 pending 段整体信任（runtime 快照装配承担文件行互斥），无身份可判的
 *   最小 pending 形态不再按内容收口。
 *
 * 运行：cd packages/core && node --import tsx probes/chat-log-filelog/pending-content-identity.mts
 */
import { effectScope } from 'vue'
import { _resetLruForTest } from '../../src/domain/chat/lru.js'
import {
  assertEqual,
  assistantEntry,
  makeStore,
  snapshotMessages,
  userEntry,
} from './_lib.mts'

const SID = 'probe-pending-content-identity'
const PATH_VERSION = { instance: 'probe-runtime-pci', n: 0 }

let checks = 0
function ok(condition: unknown, message: string): void {
  assertEqual(!!condition, true, message)
  checks += 1
}

function baseSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messages: [], watermark: 0, pathVersion: PATH_VERSION, windowStartOrdinal: 0,
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    pending: [], notices: [], fileChanges: [], ...overrides,
  }
}

function pendingEnd(store: ReturnType<typeof makeStore>['store'], key: string, entry: ReturnType<typeof userEntry> | ReturnType<typeof assistantEntry>): void {
  store.applyRecord(SID, { type: 'message.message_end', payload: { sessionId: SID, key, entry } } as never)
}

// ── ① 连发两次「继续」：第二条走待确认层不被内容去重删掉，确认后各占一位 ──
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    store.applySnapshot(SID, baseSnapshot() as never)
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 1, entryId: 'pci-u1', key: 'k-first', entry: userEntry('pci-u1', '继续') } } as never)
    ok(store.getMessages(SID).length === 1, '① precondition: first identical-text message confirmed into persistent')
    pendingEnd(store, 'k-second', userEntry('pci-u2', '继续'))
    ok(store.testInternals._foldStatesForTest.get(SID)!.pending.has('k-second'), '① A3-5: second identical-text message stays in pending layer')
    ok(store.getMessages(SID).length === 2, '① A3-5: second identical-text message visible before ordinal confirmation')
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 2, entryId: 'pci-u2', key: 'k-second', entry: userEntry('pci-u2', '继续') } } as never)
    const projection = store.getMessages(SID)
    assertEqual(projection.map((message) => message.id).join(','), 'k-first,k-second', '① both identical-text messages occupy their own slots after confirmations')
    ok(projection.filter((message) => message.piEntryId === 'pci-u1').length === 1, '① entry pci-u1 occupies exactly one slot')
    ok(projection.filter((message) => message.piEntryId === 'pci-u2').length === 1, '① entry pci-u2 occupies exactly one slot')
    assertEqual(projection.find((message) => message.piEntryId === 'pci-u1')?.ordinal, 1, '① first message keeps ordinal 1')
    assertEqual(projection.find((message) => message.piEntryId === 'pci-u2')?.ordinal, 2, '① second message keeps ordinal 2')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── ② 工具对同一命令回显同样输出（assistant 同文本连发）同样各自存活 ──
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    store.applySnapshot(SID, baseSnapshot() as never)
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 1, entryId: 'pci-a1', key: 'k-a1', entry: assistantEntry('pci-a1', { text: 'ECHO', timestamp: 1 }) } } as never)
    pendingEnd(store, 'k-a2', assistantEntry('pci-a2', { text: 'ECHO', timestamp: 2 }))
    ok(store.testInternals._foldStatesForTest.get(SID)!.pending.has('k-a2'), '② second identical assistant text stays pending')
    ok(store.getMessages(SID).filter((message) => message.content === 'ECHO').length === 2, '② both identical assistant texts visible')
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 2, entryId: 'pci-a2', key: 'k-a2', entry: assistantEntry('pci-a2', { text: 'ECHO', timestamp: 2 }) } } as never)
    ok(store.getMessages(SID).filter((message) => message.content === 'ECHO').length === 2, '② both identical assistant texts survive their confirmations')
    ok(store.getMessages(SID).every((message) => message.piEntryId !== undefined), '② every message keeps its pi entry identity')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── ③ 文件领先幽灵仍收口：同一 entry 的待确认残影（无 key 确认）恰一份 ──
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    store.applySnapshot(SID, baseSnapshot() as never)
    pendingEnd(store, 'k-ghost', assistantEntry('pci-g1', { text: 'GHOST', timestamp: 1 }))
    ok(store.testInternals._foldStatesForTest.get(SID)!.pending.has('k-ghost'), '③ precondition: ghost residue held in pending layer')
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 1, entryId: 'pci-g1', entry: assistantEntry('pci-g1', { text: 'GHOST', timestamp: 1 }) } } as never)
    ok(store.getMessages(SID).filter((message) => message.content === 'GHOST').length === 1, '③ file-ahead ghost collapses to exactly one copy')
    ok(!store.testInternals._foldStatesForTest.get(SID)!.pending.has('k-ghost'), '③ ghost residue removed from pending layer')
  } finally {
    dispose()
    scope.stop()
  }
}

// ── ④ 快照 pending 段（F01core 同形判定面）：身份可判按身份裁决 ──
{
  const window = snapshotMessages([assistantEntry('pci-s1', { text: '继续', timestamp: 1 })])
  const freshSnapshot = (pending: readonly Record<string, unknown>[]): Record<string, unknown> =>
    baseSnapshot({ messages: window, watermark: 1, pending: [...pending] })
  // ④a A3-5 快照形态：pending 段的第二条同文本（entry id 不同）→ 存活
  {
    const scope = effectScope(true)
    const { store, dispose } = makeStore()
    try {
      store.applySnapshot(SID, freshSnapshot([
        { id: 'k-s2', role: 'assistant', content: '继续', status: 'complete', timestamp: 0, piEntryId: 'pci-s2' },
      ]) as never)
      ok(store.getMessages(SID).some((message) => message.id === 'k-s2'), '④a snapshot pending segment keeps the second identical-text message (distinct entry id)')
    } finally {
      dispose()
      scope.stop()
    }
  }
  // ④b [filelog m3 修订] 快照 pending 段整体信任：同 entry 幽灵残影不再由 core 内容扫描收口
  //（文件行互斥的职责在 runtime 快照装配 computePendingExclusions；残余靠下一次快照整体替换清除）
  {
    const scope = effectScope(true)
    const { store, dispose } = makeStore()
    try {
      store.applySnapshot(SID, freshSnapshot([
        { id: 'k-ghost', role: 'assistant', content: '继续', status: 'complete', timestamp: 0, piEntryId: 'pci-s1' },
      ]) as never)
      ok(store.getMessages(SID).filter((message) => message.content === '继续').length === 2, '④b snapshot pending segment is trusted verbatim (no content-scan collapse)')
    } finally {
      dispose()
      scope.stop()
    }
  }
  // ④c [filelog m3 修订] 无 piEntryId 的最小 pending 形态同样保留（内容判定面退役）
  {
    const scope = effectScope(true)
    const { store, dispose } = makeStore()
    try {
      store.applySnapshot(SID, freshSnapshot([
        { id: 'k-dup', role: 'assistant', content: '继续', status: 'complete', timestamp: 0 },
      ]) as never)
      ok(store.getMessages(SID).filter((message) => message.content === '继续').length === 2, '④c keyless minimal pending copy retained (content dedupe retired)')
    } finally {
      dispose()
      scope.stop()
    }
  }
}

// ── ⑤ [filelog m3] 无 key 确认先到、同 piEntryId 待确认后到不写第二份（规则 3 写入前守卫）──
{
  const scope = effectScope(true)
  const { store, dispose } = makeStore()
  try {
    store.applySnapshot(SID, baseSnapshot() as never)
    store.applyRecord(SID, { type: 'message.entry_appended', payload: { sessionId: SID, ordinal: 1, entryId: 'pci-late', entry: assistantEntry('pci-late', { text: 'LATE', timestamp: 1 }) } } as never)
    ok(store.getMessages(SID).filter((message) => message.content === 'LATE').length === 1, '⑤ precondition: keyless confirmation landed the entry into persistent')
    pendingEnd(store, 'k-late', assistantEntry('pci-late', { text: 'LATE', timestamp: 1 }))
    ok(!store.testInternals._foldStatesForTest.get(SID)!.pending.has('k-late'), '⑤ identity guard blocks the second pending copy (same piEntryId already in persistent tail)')
    ok(store.getMessages(SID).filter((message) => message.content === 'LATE').length === 1, '⑤ exactly one copy in projection')
  } finally {
    dispose()
    scope.stop()
  }
}

console.log(`PENDING_CONTENT_IDENTITY_OK checks=${checks}`)
void _resetLruForTest
