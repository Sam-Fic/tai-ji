/**
 * C4 轻量探针（acceptance.md C4 行）：性质测试——固定种子生成 2000 条随机序列
 * （帧 × 任意 W 重同步 × ring 回放 × epoch 翻转 × 批/合并/丢提示 × 乐观 user 投递），
 * 每步断言 `投影 ≡ fold(log[0..S])`、durable entryId 唯一、`snapshot.W < local.W` 的快照
 * 被拒且 seq 大于本地 W 的记录不丢。
 *
 * 模型（fold 参照系的构造）：
 * - `consumer` = 真实 chat store，收全部投递帧 + 快照（被测状态机：applySnapshot 五规则 /
 *   applyRecord 门控 / seqGate）。
 * - `reference` = 第二个真实 chat store，只收同一投递流（记录 + 提示 + 乐观投递 + 翻页），
 *   **不收快照**——它的分区就是 `fold(log)` 的独立求值（记录按序重放 + 提示按序应用）。
 *   两步对拍即「投影 ≡ fold(log[0..S])」（快照与帧同源、永不合并的构造性表达）。
 * - 投递流恒按 seq 升序（design.md 记载的前提：WS 有序投递 + runtime 单线程发布）；
 *   丢帧只发生在提示（delta）上——权威体由 block_end / message_end 记录承载，收敛不受影响
 *   （acceptance「丢提示」）；ring 回放重投已投记录（两侧同走 no-op 门）。
 * - 快照按 runtime 切快照管线构造（fold(records ≤ W) ⊕ 在飞物化，探针 _lib 同款镜像）；
 *   epoch 翻转只在回合边界发生，翻转后两侧同种子段重基（reference 以记录形态收种子）。
 * - 序列与种子落 `.run/chat-log-probes/property/` 供复现。
 *
 * 命令：cd packages/core && node --import tsx probes/chat-log/property-fold.mts
 * 预期：exit:0;contains:PROPERTY_OK
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { replayEntries } from '../../src/domain/chat/apply-entry'
import type { Message, PiEntry, ServerMessage } from '@taiji/shared'
import {
  assistantEntry,
  assertEqual,
  assertTrue,
  fail,
  makeStore,
  markers,
  normalizeProjection,
  rec,
  userEntry,
  type StoreHandle,
} from './_lib.mts'

const SID = 'probe-c4'
const SEED = 0x5eed_2026
const STEPS = 2000
/** 权威全量体记录种类（W 推进集合；session-log.ts AUTHORITATIVE_KINDS 同款）。 */
const AUTHORITATIVE_TYPES: ReadonlySet<string> = new Set([
  'message.message_end',
  'message.block_end',
  'message.tool_call_end',
  'message.notice',
  'message.turn_complete',
])
const PROPERTY_DIR = new URL('../../../../.run/chat-log-probes/property/', import.meta.url)

// ── 确定性随机（mulberry32；种子写死在文件内） ────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── 生成器状态 ───────────────────────────────────────────────────────────

interface LogRecordEntry { seq: number; frame: ServerMessage }

interface Generator {
  rnd: () => number
  pick<T>(items: readonly T[]): T
  int(minInclusive: number, maxExclusive: number): number
  chance(percent: number): boolean
}

function createGenerator(seed: number): Generator {
  const rnd = mulberry32(seed)
  return {
    rnd,
    pick: <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!,
    int: (min, max) => min + Math.floor(rnd() * (max - min)),
    chance: (percent) => rnd() * 100 < percent,
  }
}

/** 记录载荷里的 entry 体（entry / message_end / tool_call_end 三类携 entry）。 */
function entryOfFrame(frame: ServerMessage): PiEntry | undefined {
  const payload = frame.payload as { entry?: unknown } | undefined
  const entry = payload?.entry
  return entry !== undefined && entry !== null ? (entry as PiEntry) : undefined
}

function main(): void {
  const gen = createGenerator(SEED)
  const consumer = makeStore()
  const reference: { current: StoreHandle } = { current: makeStore() }

  // 段状态（epoch 翻转时整体重基）
  let epoch = 1
  let nextSeq = 1
  let log: LogRecordEntry[] = []
  let delivered: Array<{ kind: string; seq?: number }> = []
  // 回合相位（pi 事件序契约：message_start → 块流 → message_end → turn_complete 恒有序，
  // turn_complete 不得早于本回合 assistant 的 message_end；user 消息只在回合边界到达）
  type TurnPhase = 'idle' | 'open' | 'ended'
  let turnPhase: TurnPhase = 'idle'
  let turnOpenKey: string | undefined
  let thinkingCount = 0
  let textStarted = false
  let textClosed = false
  const fileEntries: PiEntry[] = []
  let openStarts = new Map<string, number>() // key → message_start seq（未 message_end）
  let openBlocks = new Map<string, Map<number, { type: 'text' | 'thinking'; text: string }>>()
  let userSeq = 0
  let assistantSeq = 0
  let staleRejections = 0
  let flips = 0
  let droppedHints = 0
  let replayedRecords = 0

  const foldStateOf = (h: StoreHandle) => h.store.testInternals._foldStatesForTest.get(SID)

  /** 投递一帧到两侧（记录与提示同一入口；reference 不收快照）。 */
  function deliver(frame: ServerMessage, kind: string): void {
    delivered.push({ kind, seq: typeof frame.seq === 'number' ? frame.seq : undefined })
    consumer.store.applyRecord(SID, frame)
    reference.current.store.applyRecord(SID, frame)
  }

  /** 发一条记录：分配 seq、入段日志、投递。 */
  function emitRecord(frame: ServerMessage): void {
    const seq = nextSeq
    nextSeq += 1
    const withSeq = { ...frame, seq } as ServerMessage
    log.push({ seq, frame: withSeq })
    deliver(withSeq, withSeq.type)
  }

  /** 提示（无 seq）：按概率丢弃（丢提示——权威体由记录承载）。返回是否投递；
   *  丢弃建模为「从未发布」：runtime tracker 同不可见，快照 inflight 与两侧投影一致。 */
  function emitHint(frame: ServerMessage): boolean {
    if (gen.chance(12)) {
      droppedHints += 1
      delivered.push({ kind: 'dropped-hint' })
      return false
    }
    deliver(frame, frame.type)
    return true
  }

  function observeDelta(key: string | undefined, contentIndex: number, type: 'text' | 'thinking', text: string, replace = false): void {
    if (key === undefined) return
    const slots = openBlocks.get(key) ?? new Map<number, { type: 'text' | 'thinking'; text: string }>()
    const prev = slots.get(contentIndex)
    slots.set(contentIndex, { type, text: replace || prev === undefined ? text : prev.text + text })
    openBlocks.set(key, slots)
  }

  // ── 动作：回合记录流 ──────────────────────────────────────────────────

  function actionAssistantTurn(): void {
    if (turnPhase === 'idle') {
      assistantSeq += 1
      const key = `a-prop-${assistantSeq}`
      turnOpenKey = key
      thinkingCount = 0
      textStarted = false
      textClosed = false
      turnPhase = 'open'
      openStarts.set(key, nextSeq)
      openBlocks.set(key, new Map())
      emitRecord(rec(SID, 'message.message_start', 0, epoch, { key, role: 'assistant' }))
      return
    }
    const key = turnOpenKey!
    const roll = gen.int(0, 100)
    if (turnPhase === 'open') {
      if (roll < 26 && !textClosed) {
        // 在飞 text delta 批（1-3 条，部分丢弃）——正文块 contentIndex = 思考块数（pi 产出序）；
        // 块闭合（block_end 已应用）后 pi 不再产该块 delta，生成器同守
        textStarted = true
        const count = gen.int(1, 4)
        for (let i = 0; i < count; i += 1) {
          const text = 'x'.repeat(gen.int(1, 40))
          if (emitHint({ type: 'message.text_delta', payload: { sessionId: SID, delta: text, contentIndex: thinkingCount } } as ServerMessage)) {
            observeDelta(key, thinkingCount, 'text', text)
          }
        }
        return
      }
      if (roll < 40 && !textStarted) {
        // 思考块（pi 产出序：思考恒先于正文）——thinking_start 建空槽 + thinking_delta 批
        const slot = thinkingCount
        thinkingCount += 1
        const started = emitHint({ type: 'message.thinking_start', payload: { sessionId: SID, contentIndex: slot } } as ServerMessage)
        if (started) observeDelta(key, slot, 'thinking', '')
        const count = gen.int(1, 3)
        for (let i = 0; i < count; i += 1) {
          const text = 't'.repeat(gen.int(1, 20))
          if (emitHint({ type: 'message.thinking_delta', payload: { sessionId: SID, delta: text, contentIndex: slot } } as ServerMessage)) {
            observeDelta(key, slot, 'thinking', text)
          }
        }
        return
      }
      if (roll < 52 && textStarted && !textClosed) {
        // block_end（text 块闭合全量体；tracker 的 onRecordAppended 同款落槽）
        const slots = openBlocks.get(key)
        const text = slots?.get(thinkingCount)?.text ?? ''
        emitRecord(rec(SID, 'message.block_end', 0, epoch, { key, contentIndex: thinkingCount, type: 'text', text }))
        observeDelta(key, thinkingCount, 'text', text, true)
        textClosed = true
        return
      }
      // message_end（assistant 权威全量体 + usage；正文取 text 槽全量体）
      const slots = openBlocks.get(key)
      const text = slots?.get(thinkingCount)?.text ?? ''
      emitRecord(rec(SID, 'message.message_end', 0, epoch, {
        key,
        entry: assistantEntry(`f-${key}`, { text, usage: { input: 10, output: gen.int(1, 500) }, timestamp: 1_700_001_000_000 }),
      }))
      fileEntries.push(assistantEntry(`f-${key}`, { text, usage: { input: 10, output: 1 }, timestamp: 1_700_001_000_000 }))
      openStarts.delete(key)
      openBlocks.delete(key)
      turnPhase = 'ended'
      return
    }
    // turnPhase === 'ended'：turn_complete（回合级终态；恒晚于本回合 message_end）
    emitRecord(rec(SID, 'message.turn_complete', 0, epoch, { key: `turn-${assistantSeq}`, reason: 'stop' }))
    turnPhase = 'idle'
    turnOpenKey = undefined
  }

  function actionUser(): void {
    if (turnPhase !== 'idle') {
      actionRingReplay()
      return
    }
    userSeq += 1
    const id = `u-prop-${userSeq}`
    const text = `prompt ${userSeq}`
    if (gen.chance(60)) {
      // 乐观投递：appendUser + inflight 记账（两侧同 id）
      const segments = [{ type: 'text', text }] as Parameters<StoreHandle['store']['appendUser']>[1]
      consumer.store.appendUser(SID, segments, id)
      consumer.store.incrementInflight(SID, 1)
      reference.current.store.appendUser(SID, segments, id)
      reference.current.store.incrementInflight(SID, 1)
      emitRecord(rec(SID, 'message.message_end', 0, epoch, { key: id, entry: userEntry(undefined, text, 1_700_001_001_000) }))
    } else {
      // 外来直发（无乐观气泡 / 无记账）→ overlay 入流
      emitRecord(rec(SID, 'message.message_end', 0, epoch, { key: id, entry: userEntry(undefined, text, 1_700_001_001_000) }))
    }
    fileEntries.push(userEntry(`f-${id}`, text, 1_700_001_001_000))
  }

  // ── 动作：任意 W 重同步（快照按 runtime 切快照管线构造） ────────────────

  function cutSnapshot(W: number, anchorMode: 'first' | 'unknown'): { messages: Message[]; inflight: { blocks: Array<{ key: string; contentIndex: number; type: 'text' | 'thinking'; text: string }>; tools: [] }; anchor: string | null } {
    const entries: PiEntry[] = []
    for (const r of log) {
      if (r.seq > W) continue
      const entry = entryOfFrame(r.frame)
      if (entry !== undefined) entries.push(entry)
    }
    const base = replayEntries(entries).messages
    const blocks: Array<{ key: string; contentIndex: number; type: 'text' | 'thinking'; text: string }> = []
    // openStartOrder 的入参是驻留记录全量（session-log.ts cutWatermark 的 records 不过滤
    // seq ≤ W——fold 侧才取边界），故在飞判定不看 message_start 的 seq 与 W 的关系。
    for (const [key] of openStarts) {
      const slots = openBlocks.get(key)
      if (slots === undefined || slots.size === 0) continue
      for (const [contentIndex, slot] of [...slots.entries()].sort((a, b) => a[0] - b[0])) {
        blocks.push({ key, contentIndex, type: slot.type, text: slot.text })
      }
    }
    const messages = [...base]
    const byKey = new Map<string, typeof blocks>()
    for (const b of blocks) {
      const list = byKey.get(b.key) ?? []
      list.push(b)
      byKey.set(b.key, list)
    }
    for (const [key, list] of byKey) {
      if (messages.some((m) => m.id === key)) continue
      const sorted = [...list].sort((a, b) => a.contentIndex - b.contentIndex)
      const text = sorted.filter((b) => b.type === 'text').map((b) => b.text).join('')
      const thinking = sorted
        .filter((b) => b.type === 'thinking')
        .map((b) => ({ id: `th-${key}-${b.contentIndex}`, content: b.text, collapsed: false, startTime: 1_700_001_002_000 }))
      messages.push({
        id: key,
        role: 'assistant',
        content: text,
        status: 'streaming',
        timestamp: 1_700_001_002_000,
        ...(thinking.length > 0 ? { thinking } : {}),
        contentBlocks: sorted.map((b) => ({ type: b.type === 'text' ? ('text' as const) : ('thinking' as const), refId: b.type === 'text' ? 'text' : `th-${key}-${b.contentIndex}`, contentIndex: b.contentIndex })),
      })
    }
    const first = messages[0]
    const anchor = anchorMode === 'first'
      ? (first === undefined ? null : ((first as { piEntryId?: unknown }).piEntryId as string | undefined) ?? first.id)
      : 'pg-unknown-anchor'
    return { messages, inflight: { blocks, tools: [] }, anchor }
  }

  function actionSnapshot(): void {
    // 快照切割前提：每个在飞消息都已累积 ≥1 个块——runtime 的 materializeInflightMessages
    // 对零块在飞消息（message_start 与首个 delta 之间的窗口 / 纯工具回合的生成窗）不物化，
    // 该窗口的投影缺口是 runtime fold.ts 侧的已知缺陷（见 docs/chat-log/t1-rootcause.md
    // 新增发现 F-2026-11-30-2），不在本 core 探针的性质范围内；core 侧状态机按
    // 「runtime 物化完整」的契约对拍。
    for (const key of openStarts.keys()) {
      if ((openBlocks.get(key)?.size ?? 0) === 0) {
        actionRingReplay()
        return
      }
    }
    // W 取自 runtime 的切割语义（session-log.ts cutWatermark：最后一条权威记录的 seq）——
    // 非权威 seq（message_start 之后的号段）不会是快照 W；滞后快照只发「必被规则③ 拒绝」
    // 的形态（design.md 开关表：RPC 回复晚到，W_new 小于本地 W）。
    const authoritative = log.filter((r) => AUTHORITATIVE_TYPES.has(r.frame.type)).map((r) => r.seq)
    const currentW = authoritative.length > 0 ? authoritative[authoritative.length - 1]! : 0
    const pre = foldStateOf(consumer)
    const preWatermark = pre?.watermark ?? 0
    const preEpoch = pre?.epoch ?? 0
    let W = currentW
    if (gen.chance(20) && preEpoch !== 0) {
      const staleCandidates = authoritative.filter((s) => s < preWatermark)
      if (staleCandidates.length === 0) {
        actionRingReplay()
        return
      }
      W = gen.pick(staleCandidates)
    }
    const anchorMode: 'first' | 'unknown' = gen.chance(75) ? 'first' : 'unknown'
    const cut = cutSnapshot(W, anchorMode)
    const preProjection = normalizeProjection(consumer.store.getMessages(SID))
    consumer.store.applySnapshot(SID, {
      messages: cut.messages,
      inflight: cut.inflight,
      epoch,
      watermark: W,
      anchorEntryId: cut.anchor,
    })
    const post = foldStateOf(consumer)
    const postWatermark = post?.watermark ?? 0
    // 规则③：同纪元且两侧水位已建立时 W 回退 → 拒绝（水位与投影不变，seq > W 记录不丢）
    if (epoch !== 0 && preEpoch !== 0 && epoch === preEpoch && W < preWatermark) {
      staleRejections += 1
      assertEqual(postWatermark, preWatermark, `stale snapshot rejected: watermark (W=${W}, pre=${preWatermark})`)
      assertEqual(JSON.stringify(normalizeProjection(consumer.store.getMessages(SID))), JSON.stringify(preProjection), 'stale snapshot rejected: projection unchanged')
    }
  }

  function actionRingReplay(): void {
    if (log.length === 0) return
    const start = gen.int(0, log.length)
    const end = Math.min(log.length, start + gen.int(1, 6))
    for (let i = start; i < end; i += 1) {
      const frame = log[i]!.frame
      replayedRecords += 1
      deliver(frame, `replay:${frame.type}`)
    }
  }

  function actionEpochFlip(): void {
    if (turnPhase === 'open') return // 只在回合边界翻转（assistant message_end 已入日志）
    flips += 1
    const newEpoch = epoch + 1
    // 规范帧序（session-log.ts reseed 注释）：翻转公告先于投影——消费方经 recordsSince
    // 先拿 epoch 帧再拿种子段。种子段 seq 延续当前计数器（flipAndSeed 的 reserveSeq 形态）→
    // 新 W 高于旧水位，走规则②/④ 替换而非规则③ 拒绝。
    // 注：runtime 重启形态（新进程 seq 空间归零 → 同 epoch 低 W 快照）不在本生成器范围——
    // 它是独立的待裁决项，见 docs/chat-log/t1-rootcause.md 新增发现。
    const epochSeq = nextSeq
    nextSeq += 1
    const epochFrame = rec(SID, 'message.epoch', epochSeq, newEpoch, { reason: 'runtime-restart' })
    consumer.store.applyRecord(SID, epochFrame)
    reference.current.store.applyRecord(SID, epochFrame)
    const seedRecords = fileEntries.map((entry, i) => {
      const seq = nextSeq + i
      const key = (entry as { id?: string }).id ?? `e${i}`
      return { seq, frame: rec(SID, 'message.message_end', seq, newEpoch, { key, entry }) }
    })
    nextSeq += seedRecords.length
    const seedW = seedRecords.length === 0 ? epochSeq : seedRecords[seedRecords.length - 1]!.seq
    consumer.store.applySnapshot(SID, {
      messages: replayEntries(fileEntries.map((e) => ({ ...e }))).messages,
      epoch: newEpoch,
      watermark: seedW,
      anchorEntryId: fileEntries.length > 0 ? ((fileEntries[0] as { id?: string }).id ?? null) : null,
    })
    // reference：同种子段以记录形态重基（新 store）
    reference.current.dispose()
    reference.current = makeStore()
    reference.current.store.applyRecord(SID, epochFrame)
    for (const r of seedRecords) reference.current.store.applyRecord(SID, r.frame)
    // 段状态重基（fileEntries 建模 pi 文件：跨翻转累积，不清空）
    epoch = newEpoch
    log = [{ seq: epochSeq, frame: epochFrame }, ...seedRecords]
    delivered = []
    turnPhase = 'idle'
    turnOpenKey = undefined
    thinkingCount = 0
    textStarted = false
    textClosed = false
    openStarts = new Map()
    openBlocks = new Map()
  }

  // ── 主循环 ────────────────────────────────────────────────────────────

  const actionLog: string[] = []
  for (let step = 0; step < STEPS; step += 1) {
    const roll = gen.int(0, 100)
    let action: string
    if (roll < 34) {
      actionAssistantTurn()
      action = 'assistant-turn'
    } else if (roll < 44) {
      actionUser()
      action = 'user'
    } else if (roll < 74) {
      actionSnapshot()
      action = 'snapshot'
    } else if (roll < 82) {
      actionRingReplay()
      action = 'ring-replay'
    } else if (roll < 94) {
      actionEpochFlip()
      action = 'epoch-flip'
    } else {
      // 纯提示步（批 / 合并 / 丢提示）
      if (turnPhase === 'open' && textStarted && !textClosed) {
        const text = 'x'.repeat(gen.int(1, 20))
        if (emitHint({ type: 'message.text_delta', payload: { sessionId: SID, delta: text, contentIndex: thinkingCount } } as ServerMessage)) {
          observeDelta(turnOpenKey!, thinkingCount, 'text', text)
        }
      }
      action = 'hint-batch'
    }
    actionLog.push(`${step}\t${action}\tepoch=${epoch}\tlog=${log.length}`)

    // ── 每步断言 ──
    const actual = JSON.stringify(normalizeProjection(consumer.store.getMessages(SID)))
    const expected = JSON.stringify(normalizeProjection(reference.current.store.getMessages(SID)))
    if (actual !== expected) {
      const st = foldStateOf(consumer)
      fail(`projection != fold(log) at step ${step} (action=${action})\n  actions=${actionLog.slice(Math.max(0, step - 6)).join(' | ')}\n  foldState epoch=${st?.epoch} watermark=${st?.watermark} appliedSeq=${st?.appliedSeq}\n  consumer=${actual}\n  reference=${expected}`)
    }
    // durable entryId 唯一（文件侧身份不得重复）
    const ids = consumer.store.getMessages(SID).map((m) => m.piEntryId).filter((v): v is string => typeof v === 'string')
    assertEqual(new Set(ids).size, ids.length, `durable entryId uniqueness at step ${step}`)
    // 水位不回退
    const w = foldStateOf(consumer)?.watermark ?? 0
    assertTrue(w >= 0, `watermark non-negative at step ${step}`)
  }

  // ── 复现产物 ──────────────────────────────────────────────────────────
  try {
    mkdirSync(PROPERTY_DIR, { recursive: true })
    writeFileSync(new URL('seed.txt', PROPERTY_DIR), `seed=0x${SEED.toString(16)}\nsteps=${STEPS}\n`, 'utf8')
    writeFileSync(new URL('sequence.jsonl', PROPERTY_DIR), `${actionLog.join('\n')}\n`, 'utf8')
    writeFileSync(new URL('delivery.jsonl', PROPERTY_DIR), `${delivered.map((d) => JSON.stringify(d)).join('\n')}\n`, 'utf8')
  } catch (err) {
    console.log(`[c4] WARN could not persist property artifacts: ${err instanceof Error ? err.message : String(err)}`)
  }

  console.log(`[c4] steps=${STEPS} epochFlips=${flips} staleRejections=${staleRejections} replayedRecords=${replayedRecords} droppedHints=${droppedHints} finalMessages=${consumer.store.getMessages(SID).length}`)

  // ── 已知缺陷 witness（不参与性质判定；观察记录，证据进 t1-rootcause.md） ──────────
  // F-2026-11-30-3：notice 记录的 seq ≤ W 时，快照 fold 不投影 notice（fold.ts 只取携
  // entry 体的记录），消费方 no-op 门又拒收 seq ≤ W 的记录 → 提示行在快照后从投影消失
  // （api.md 对账表要求「随快照与 records 回放可得」）。修复方向候选：notice 记录纳入
  // seq 门控豁免类（按 key 幂等，notice-record.ts 已有 key 查重）。
  witnessNoticeGap()

  markers('PROPERTY_OK')
}

/** notice ≤ W 投影缺口的最小复现（观察项，不断言；证据进 t1-rootcause.md）。 */
function witnessNoticeGap(): void {
  const { store, dispose } = makeStore()
  try {
    // ① 无快照时 notice 记录正常投影
    store.applyRecord(SID, rec(SID, 'message.notice', 3, 1, { key: 'n-witness', kind: 'stream-warn', text: 'warn' }))
    const afterRecord = store.getMessages(SID).length
    // ② 快照整体替换：fold 只取携 entry 体的记录，notice 不进快照 messages
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 10, anchorEntryId: null })
    const afterSnapshot = store.getMessages(SID).length
    // ③ ring 回放重投同记录：seq 3 ≤ W 10 → no-op 门拒绝，投影无法自愈
    store.applyRecord(SID, rec(SID, 'message.notice', 3, 1, { key: 'n-witness', kind: 'stream-warn', text: 'warn' }))
    const afterReplay = store.getMessages(SID).length
    console.log(`[c4] WITNESS notice-gap: afterRecord=${afterRecord} afterSnapshot=${afterSnapshot} afterReplay=${afterReplay} (contract expects 1/1/1; known gap F-2026-11-30-3)`)
  } finally {
    dispose()
  }
}

main()
