import { deepStrictEqual } from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { effectScope } from 'vue'
import { normalizeContent, textToSegments } from '@taiji/shared'
import type { InflightSnapshot, Message, NoticeRecord, PathVersion, PiMessageEntry, ServerMessage } from '@taiji/shared'
import { createChatStore, type ChatStoreInstance } from '../../src/domain/chat/store'
import type { HistorySnapshot } from '../../src/domain/chat/store-types'
import { resetNaturalTurnEnd } from '../../src/domain/chat/effects/complete-streaming'

const SID = 'probe-filelog-property'
const DEFAULT_SEED = 0x5eed_c0de
const DEFAULT_STEPS = 1000

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

function userEntry(id: string, text: string, timestamp: number): PiMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }], timestamp },
  }
}

function assistantEntry(id: string, text: string, timestamp: number): PiMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text }], timestamp },
  }
}

function hint(sessionId: string, type: string, payload: Record<string, unknown>): ServerMessage {
  return { type, payload: { sessionId, ...payload } } as ServerMessage
}

function confirmation(
  sessionId: string,
  ordinal: number,
  entryId: string,
  key: string | undefined,
  entry: PiMessageEntry,
): ServerMessage {
  return {
    type: 'message.entry_appended',
    payload: { sessionId, ordinal, entryId, ...(key !== undefined ? { key } : {}), entry },
  } as ServerMessage
}

function entryRole(entry: PiMessageEntry): Role {
  return entry.message.role === 'user' ? 'user' : 'assistant'
}

function entryText(entry: PiMessageEntry): string {
  const content = entry.message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part: unknown) => {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) return []
    const record = part as Record<string, unknown>
    return record['type'] === 'text' && typeof record['text'] === 'string' ? [record['text']] : []
  }).join('')
}

type Role = 'user' | 'assistant'
type InflightState = InflightSnapshot['state']

interface FileEntry {
  ordinal: number
  id: string
  role: Role
  text: string
}

interface RefMessage {
  id: string
  role: Role | 'system'
  content: string
  status: 'complete' | 'streaming'
  ordinal?: number
  fileId?: string
}

interface RefNotice {
  key: string
  kind: string
  text: string
  afterOrdinal: number
}

interface RefSnapshot {
  pathVersion: PathVersion
  watermark: number
  windowStartOrdinal: number
  messages: RefMessage[]
  inflightState: InflightState
  inflightMessages: RefMessage[]
  pending: RefMessage[]
  notices: RefNotice[]
}

interface ConfirmationEvent {
  ordinal: number
  entryId: string
  key?: string
  entry: PiMessageEntry
}

type EventKind =
  | 'confirm'
  | 'pendingEnd'
  | 'confirmPending'
  | 'start'
  | 'delta'
  | 'blockEnd'
  | 'turnComplete'
  | 'notice'
  | 'snapshot'
  | 'staleSnapshot'
  | 'duplicate'
  | 'restart'
  | 'pathChange'
  | 'prepend'
  | 'optimisticUser'
  | 'removeLocalUser'
  | 'tableConfirm'
  | 'lowOrdinalLate'
  | 'droppedNotice'

type StreamKind = 'start' | 'delta' | 'blockEnd' | 'turnComplete'
type NoticeKind = 'notice' | 'droppedNotice'
type SnapshotKind = 'snapshot' | 'staleSnapshot' | 'restart' | 'pathChange'
type PageKind = 'prepend' | 'optimisticUser' | 'removeLocalUser'
type ConfirmationKind = Exclude<EventKind, StreamKind | NoticeKind | SnapshotKind | PageKind>

function isStreamKind(kind: EventKind): kind is StreamKind {
  return kind === 'start' || kind === 'delta' || kind === 'blockEnd' || kind === 'turnComplete'
}

function isNoticeKind(kind: EventKind): kind is NoticeKind {
  return kind === 'notice' || kind === 'droppedNotice'
}

function isSnapshotKind(kind: EventKind): kind is SnapshotKind {
  return kind === 'snapshot' || kind === 'staleSnapshot' || kind === 'restart' || kind === 'pathChange'
}

function isPageKind(kind: EventKind): kind is PageKind {
  return kind === 'prepend' || kind === 'optimisticUser'
}

interface PropertyEvent {
  step: number
  kind: EventKind
  detail: string
}

interface PropertyCounts {
  events: Record<EventKind, number>
  lowOrdinalBackfill: number
  outsideWindowConfirm: number
  duplicateConfirmation: number
  staleSnapshot: number
  droppedNotice: number
  prefixPages: number
}

export interface PropertyRunOptions {
  seed?: number
  steps?: number
  artifactDir?: URL
}

export interface PropertyRunResult {
  seed: number
  steps: number
  counts: PropertyCounts
}

class ReferenceModel {
  pathVersion: PathVersion | undefined
  watermark = 0
  windowStartOrdinal = 0
  persistent = new Map<number, RefMessage>()
  pending = new Map<string, RefMessage>()
  // [filelog M2] 本地乐观气泡登记表（与 store SessionFoldState.localUser 镜像：规则 1 修订
  // 「整体替换服务端已知的待确认层；本地乐观气泡按身份保留」的参照面）。
  localUser = new Map<string, { masked: boolean }>()
  inflight = new Map<string, RefMessage>()
  notices = new Map<string, RefNotice>()
  prefixOrdinals: number[] = []
  generating = false
  closedBlocks = new Set<string>()

  applyConfirmation(event: ConfirmationEvent): 'accepted' | 'duplicate' | 'outside-window' {
    this.removePendingAndInflight(event.key, event.entryId)
    if (this.persistent.has(event.ordinal)) return 'duplicate'
    if (event.ordinal < this.windowStartOrdinal) return 'outside-window'
    const text = entryText(event.entry)
    this.persistent.set(event.ordinal, {
      id: event.key ?? event.entryId,
      role: entryRole(event.entry),
      content: text,
      status: 'complete',
      ordinal: event.ordinal,
      fileId: event.entryId,
    })
    this.watermark = Math.max(this.watermark, event.ordinal)
    return 'accepted'
  }

  applyPendingEnd(key: string, entry: ConfirmationEvent['entry']): void {
    this.inflight.delete(key)
    // [filelog M1] 规则 3 同 key 到达解除隐藏（镜像 store.applyFileLogPendingEnd）
    const localEntry = this.localUser.get(key)
    if (localEntry !== undefined) localEntry.masked = false
    const text = entryText(entry)
    this.pending.set(key, {
      id: key,
      role: entryRole(entry),
      content: text,
      status: 'complete',
      fileId: entry.id,
    })
  }

  applyStart(key: string): void {
    if (this.pending.has(key) || [...this.persistent.values()].some((message) => message.id === key)) return
    if (!this.inflight.has(key)) {
      this.inflight.set(key, { id: key, role: 'assistant', content: '', status: 'streaming' })
    }
    this.generating = true
  }

  applyDelta(key: string, from: number, text: string): void {
    // [缺口④ 镜像同步] 实装键法含 type 维度（text/thinking 同 contentIndex 不串槽）；
    // 本模型只建模 text 块，键字面量对齐实装 text 形态。
    if (this.closedBlocks.has(`${key}:text:0`)) return
    const message = this.inflight.get(key)
    if (message === undefined || message.content.length !== from) return
    this.inflight.set(key, { ...message, content: message.content + text })
  }

  applyBlockEnd(key: string, text: string): void {
    const message = this.inflight.get(key)
    if (message !== undefined) this.inflight.set(key, { ...message, content: text })
    this.closedBlocks.add(`${key}:text:0`)
  }

  applyTurnComplete(): void {
    this.inflight.clear()
    this.closedBlocks.clear()
    this.generating = false
  }

  applyNotice(notice: RefNotice): void {
    this.notices.set(notice.key, notice)
  }

  private rejectStaleSnapshot(snapshot: RefSnapshot): boolean {
    const local = this.pathVersion
    if (local === undefined) return false
    if (local.instance === snapshot.pathVersion.instance && local.n === snapshot.pathVersion.n
      && snapshot.watermark < this.watermark) return true
    return local.instance === snapshot.pathVersion.instance && snapshot.pathVersion.n < local.n
  }

  private mergeSnapshotPersistent(snapshot: RefSnapshot, pathChanged: boolean): Map<number, RefMessage> {
    const persistent = new Map<number, RefMessage>()
    if (!pathChanged) {
      for (const [ordinal, message] of this.persistent) {
        if (ordinal < snapshot.windowStartOrdinal) persistent.set(ordinal, message)
      }
    }
    for (const message of snapshot.messages) persistent.set(message.ordinal!, { ...message })
    return persistent
  }

  private applySnapshotInflightState(snapshot: RefSnapshot): void {
    if (snapshot.inflightState === 'unknown') {
      // unknown 保留本地在途层与回合在途标记。
      return
    }
    if (snapshot.inflightState === 'known-empty') {
      this.inflight.clear()
      // [chat-log filelog F-04] known-empty 与回合终态同义：残留 pending 是待配对副本而非
      // 回合在途的事实（确认帧不复位 generating，唯一复位点是下一个 turn_complete）——
      // 旧读法 `pending.size > 0` 让幽灵 pending 把 isGenerating 永久翻真。
      this.generating = false
      return
    }
    this.inflight = new Map(snapshot.inflightMessages.map((message) => [message.id, { ...message }]))
    this.generating = true
  }

  applySnapshot(snapshot: RefSnapshot): boolean {
    const local = this.pathVersion
    if (this.rejectStaleSnapshot(snapshot)) return false
    const pathChanged = local === undefined || local.instance !== snapshot.pathVersion.instance || snapshot.pathVersion.n > local.n
    if (local !== undefined && local.instance !== snapshot.pathVersion.instance) this.closedBlocks.clear()
    this.persistent = this.mergeSnapshotPersistent(snapshot, pathChanged)
    // [filelog M2 规则 1 修订镜像] instance 变化清空本地登记；同 instance（允许 n 递增）放回
    // 未隐藏且未被新快照覆盖的旧气泡（镜像 store.applyFileLogSnapshot；local 复用函数顶部读数）。
    const instanceChanged = local !== undefined && local.instance !== snapshot.pathVersion.instance
    this.pathVersion = { ...snapshot.pathVersion }
    this.watermark = snapshot.watermark
    this.windowStartOrdinal = snapshot.windowStartOrdinal
    const oldPending = this.pending
    this.pending = new Map(snapshot.pending.map((message) => [message.id, { ...message }]))
    if (instanceChanged) {
      this.localUser.clear()
    } else {
      const persistentIds = new Set([...this.persistent.values()].map((message) => message.id))
      for (const [key, entry] of [...this.localUser]) {
        if (entry.masked) continue
        if (persistentIds.has(key) || this.pending.has(key)) continue
        const body = oldPending.get(key)
        if (body === undefined) {
          this.localUser.delete(key)
          continue
        }
        this.pending.set(key, body)
      }
    }
    this.notices = new Map(snapshot.notices.map((notice) => [notice.key, { ...notice }]))
    this.applySnapshotInflightState(snapshot)
    this.prefixOrdinals = pathChanged
      ? []
      : [...this.persistent.keys()].filter((ordinal) => ordinal < snapshot.windowStartOrdinal).sort((a, b) => a - b)
    return true
  }

  applyPrepend(pathVersion: PathVersion, messages: RefMessage[]): boolean {
    if (this.pathVersion?.instance !== pathVersion.instance || this.pathVersion.n !== pathVersion.n) return false
    for (const message of messages) {
      if (message.ordinal! >= this.windowStartOrdinal || this.persistent.has(message.ordinal!)) continue
      this.persistent.set(message.ordinal!, { ...message })
    }
    this.prefixOrdinals = [...this.persistent.keys()]
      .filter((ordinal) => ordinal < this.windowStartOrdinal)
      .sort((a, b) => a - b)
    return true
  }

  project(): RefMessage[] {
    // [filelog M1] masked 本地项不出投影（镜像 store.rebuildFileLogProjection）
    const pendingProjection = [...this.pending].filter(([key]) => this.localUser.get(key)?.masked !== true).map(([, message]) => message)
    const next: RefMessage[] = [
      ...[...this.persistent.entries()].sort((a, b) => a[0] - b[0]).map(([, message]) => message),
      ...pendingProjection,
      ...this.inflight.values(),
    ]
    const notices = [...this.notices.values()].sort((a, b) => a.afterOrdinal - b.afterOrdinal)
    for (const notice of notices) {
      if (next.some((message) => message.id === notice.key)) continue
      if (notice.kind === 'turn-stopped' && hasAssistantOutputSinceUser(next)) continue
      if (!['pi-respawn', 'turn-stopped', 'turn-truncated', 'stream-warn', 'mobile-action'].includes(notice.kind)) continue
      const message: RefMessage = { id: notice.key, role: 'system', content: notice.text, status: 'complete' }
      let insertAt = 0
      for (let index = 0; index < next.length; index += 1) {
        const ordinal = next[index]!.ordinal
        if (ordinal !== undefined && ordinal <= notice.afterOrdinal) insertAt = index + 1
      }
      next.splice(insertAt, 0, message)
    }
    return next
  }

  private removePendingAndInflight(key: string | undefined, entryId: string): void {
    if (key !== undefined) {
      this.pending.delete(key)
      this.inflight.delete(key)
      // [filelog M2] 确认收口本地乐观气泡登记（镜像 store.removePendingAndInflight）
      this.localUser.delete(key)
    }
    for (const [pendingKey, message] of this.pending) {
      if (message.fileId === entryId) {
        this.pending.delete(pendingKey)
        this.localUser.delete(pendingKey)
      }
    }
    for (const [inflightKey, message] of this.inflight) {
      if (message.fileId === entryId) this.inflight.delete(inflightKey)
    }
  }

  /**
   * [filelog M2] 乐观气泡按键守卫（镜像 store.isLocalUserKeyKnown）：key 已在持久层 id 集 /
   * 待确认层 = 服务端已知，不再登记。参照模型无别名表（本场景确认恒带 entry，别名值 ⊆ 持久层
   * id 集），镜像面收敛到两个集合。
   */
  registerOptimisticUser(id: string, text: string): boolean {
    if (this.pending.has(id) || [...this.persistent.values()].some((message) => message.id === id)) return false
    this.pending.set(id, { id, role: 'user', content: text, status: 'complete' })
    this.localUser.set(id, { masked: false })
    return true
  }

  /**
   * [filelog M1] 本地乐观气泡移除（镜像 store.removeLocalUserMessage）：mask 置 masked
   * （正文留待确认层）；delete 真删（含登记与正文）。非本地 pending/inflight 的 id/fileId
   * 命中项删除；持久层零改动。
   */
  removeLocalUser(id: string, mode: 'mask' | 'delete'): void {
    const entry = this.localUser.get(id)
    if (entry !== undefined) {
      if (mode === 'mask') entry.masked = true
      else {
        this.localUser.delete(id)
        this.pending.delete(id)
      }
    }
    for (const [key, message] of [...this.pending]) {
      if (key !== id && (message.id === id || message.fileId === id)) this.pending.delete(key)
    }
    for (const [key, message] of [...this.inflight]) {
      if (key !== id && (message.id === id || message.fileId === id)) this.inflight.delete(key)
    }
  }
}

function hasAssistantOutputSinceUser(messages: readonly RefMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role === 'user') return false
    if (message.role === 'assistant' && message.content.length > 0) return true
  }
  return false
}

function messageFromFile(entry: FileEntry): Message {
  return {
    id: entry.id,
    piEntryId: entry.id,
    ordinal: entry.ordinal,
    role: entry.role,
    content: entry.role === 'user' ? textToSegments(entry.text) : entry.text,
    status: 'complete',
    timestamp: 1_700_000_000_000 + entry.ordinal,
  }
}

function messageFromRef(message: RefMessage): Message {
  return {
    id: message.id,
    ...(message.fileId !== undefined ? { piEntryId: message.fileId } : {}),
    ...(message.ordinal !== undefined ? { ordinal: message.ordinal } : {}),
    role: message.role,
    content: message.role === 'user' ? textToSegments(message.content) : message.content,
    status: message.status,
    timestamp: 1_700_000_000_000,
  }
}

function normalizeMessage(message: Message): unknown {
  return {
    id: message.id,
    role: message.role,
    content: normalizeContent(message.content),
    status: message.status,
    ordinal: message.ordinal ?? null,
    piEntryId: message.piEntryId ?? null,
  }
}

function normalizeRefMessage(message: RefMessage): unknown {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    status: message.status,
    ordinal: message.ordinal ?? null,
    piEntryId: message.fileId ?? null,
  }
}

function normalizeNotice(notice: NoticeRecord): unknown {
  return {
    key: notice.key,
    kind: notice.kind,
    text: notice.text ?? null,
    afterOrdinal: notice.afterOrdinal,
  }
}

function storeSummary(store: ChatStoreInstance): unknown {
  const state = store.testInternals._foldStatesForTest.get(SID)!
  return {
    projection: store.getMessages(SID).map(normalizeMessage),
    generating: store.isGenerating(SID),
    watermark: state.watermark,
    pathVersion: state.pathVersion ?? null,
    windowStartOrdinal: state.windowStartOrdinal,
    prefixOrdinals: state.prefixOrdinals,
    closedBlocks: [...state.closedBlocks].sort(),
    persistent: [...state.persistent.entries()].sort((a, b) => a[0] - b[0]).map(([ordinal, message]) => [ordinal, normalizeMessage(message)]),
    pending: [...state.pending.values()].map(normalizeMessage),
    inflight: [...state.inflightMessages.values()].map(normalizeMessage),
    notices: [...state.notices.values()].sort((a, b) => a.key.localeCompare(b.key)).map(normalizeNotice),
  }
}

function referenceSummary(reference: ReferenceModel): unknown {
  return {
    projection: reference.project().map(normalizeRefMessage),
    generating: reference.generating,
    watermark: reference.watermark,
    pathVersion: reference.pathVersion ?? null,
    windowStartOrdinal: reference.windowStartOrdinal,
    prefixOrdinals: reference.prefixOrdinals,
    closedBlocks: [...reference.closedBlocks].sort(),
    persistent: [...reference.persistent.entries()].sort((a, b) => a[0] - b[0]).map(([ordinal, message]) => [ordinal, normalizeRefMessage(message)]),
    pending: [...reference.pending.values()].map(normalizeRefMessage),
    inflight: [...reference.inflight.values()].map(normalizeRefMessage),
    notices: [...reference.notices.values()].sort((a, b) => a.key.localeCompare(b.key)).map((notice) => ({
      key: notice.key,
      kind: notice.kind,
      text: notice.text,
      afterOrdinal: notice.afterOrdinal,
    })),
  }
}

class SeededRandom {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0
  }

  next(): number {
    this.state = (Math.imul(this.state, 1_664_525) + 1_013_904_223) >>> 0
    return this.state / 0x1_0000_0000
  }

  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive)
  }
}

class PropertyScenario {
  private readonly random: SeededRandom
  private readonly store: ChatStoreInstance
  private readonly reference = new ReferenceModel()
  private readonly events: PropertyEvent[] = []
  private readonly counts: PropertyCounts = {
    events: {
      confirm: 0,
      pendingEnd: 0,
      confirmPending: 0,
      start: 0,
      delta: 0,
      blockEnd: 0,
      turnComplete: 0,
      notice: 0,
      snapshot: 0,
      staleSnapshot: 0,
      duplicate: 0,
      restart: 0,
      pathChange: 0,
      prepend: 0,
      optimisticUser: 0,
      removeLocalUser: 0,
      tableConfirm: 0,
      lowOrdinalLate: 0,
      droppedNotice: 0,
    },
    lowOrdinalBackfill: 0,
    outsideWindowConfirm: 0,
    duplicateConfirmation: 0,
    staleSnapshot: 0,
    droppedNotice: 0,
    prefixPages: 0,
  }

  private file: FileEntry[] = [
    { ordinal: 0, id: 'f-u-0', role: 'user', text: 'u0' },
    { ordinal: 2, id: 'f-a-2', role: 'assistant', text: 'a2' },
    { ordinal: 4, id: 'f-u-4', role: 'user', text: 'u4' },
  ]
  private nextOrdinal = 5
  private serial = 0
  private pathVersion: PathVersion = { instance: 'runtime-property', n: 0 }
  private lastConfirmation: ConfirmationEvent
  private lastConfirmationOutcome: 'accepted' | 'duplicate' | 'outside-window' = 'duplicate'

  constructor(seed: number, store: ChatStoreInstance) {
    this.random = new SeededRandom(seed)
    this.store = store
    this.lastConfirmation = {
      ordinal: 2,
      entryId: 'f-a-2',
      entry: this.piEntry(this.file[1]!),
    }
  }

  initialize(): void {
    resetNaturalTurnEnd(SID)
    const built = this.buildSnapshot({ windowStartOrdinal: 2, inflightState: 'known-empty' })
    this.applySnapshot(built)
  }

  run(steps: number): void {
    for (let step = 0; step < steps; step += 1) {
      const kind = forcedKind(step) ?? this.randomKind()
      const detail = this.applyKind(kind)
      this.counts.events[kind] += 1
      this.events.push({ step, kind, detail })
      this.assertEquivalent(step, kind)
    }
  }

  result(seed: number, steps: number): PropertyRunResult {
    return { seed, steps, counts: this.counts }
  }

  eventsForArtifact(): PropertyEvent[] {
    return this.events
  }

  private applyKind(kind: EventKind): string {
    if (isStreamKind(kind)) return this.applyStreamKind(kind)
    if (isNoticeKind(kind)) return this.applyNoticeKind(kind)
    if (isSnapshotKind(kind)) return this.applySnapshotKind(kind)
    if (isPageKind(kind)) return this.applyPageKind(kind)
    return this.applyConfirmationKind(kind)
  }

  private applyConfirmationKind(kind: ConfirmationKind): string {
    switch (kind) {
      case 'confirm': {
        const entry = this.appendFileEntry()
        return this.confirm(entry)
      }
      case 'pendingEnd': {
        const key = `pending-${++this.serial}`
        const entry = assistantEntry(`f-${this.serial}`, `pending-${this.serial}`, 1_700_000_000_000)
        this.store.applyRecord(SID, hint(SID, 'message.message_end', { key, entry }))
        this.reference.applyPendingEnd(key, entry)
        return key
      }
      case 'confirmPending': {
        const pending = [...this.reference.pending.values()].at(-1)
        if (pending === undefined) return this.confirm(this.appendFileEntry())
        const entry: FileEntry = {
          ordinal: this.nextOrdinal,
          id: pending.fileId ?? `f-${++this.serial}`,
          role: pending.role === 'user' ? 'user' : 'assistant',
          text: pending.content,
        }
        this.nextOrdinal += 1
        this.insertFileEntry(entry)
        return this.confirm(entry, pending.id)
      }
      case 'duplicate': {
        const before = storeSummary(this.store)
        const outcome = this.reference.applyConfirmation(this.lastConfirmation)
        this.store.applyRecord(SID, this.confirmationFrame(this.lastConfirmation))
        deepStrictEqual(outcome, 'duplicate', 'duplicate confirmation must be idempotent')
        deepStrictEqual(storeSummary(this.store), before, 'duplicate confirmation changed store state')
        this.counts.duplicateConfirmation += 1
        return `${this.lastConfirmation.entryId}@${this.lastConfirmation.ordinal}`
      }
      case 'tableConfirm':
      case 'lowOrdinalLate':
        return this.applyOrdinalBackfillKind(kind)
    }
  }

  private applyOrdinalBackfillKind(kind: 'tableConfirm' | 'lowOrdinalLate'): string {
    const missing = this.missingOrdinals()
    const inWindow = missing.filter((ordinal) => ordinal >= this.reference.windowStartOrdinal && ordinal <= this.reference.watermark)
    const outside = missing.filter((ordinal) => ordinal < this.reference.windowStartOrdinal)
    const ordinal = kind === 'tableConfirm'
      ? inWindow[0] ?? outside[0]
      : outside[0] ?? inWindow[0]
    if (ordinal === undefined) return this.confirm(this.appendFileEntry())
    const entry: FileEntry = {
      ordinal,
      id: `f-late-${++this.serial}`,
      role: this.random.next() < 0.5 ? 'user' : 'assistant',
      text: `late-${this.serial}`,
    }
    this.insertFileEntry(entry)
    this.confirm(entry)
    if (this.lastConfirmationOutcome === 'accepted' && ordinal <= this.reference.watermark) this.counts.lowOrdinalBackfill += 1
    if (this.lastConfirmationOutcome === 'outside-window') this.counts.outsideWindowConfirm += 1
    return `${entry.id}@${ordinal}:${this.lastConfirmationOutcome}`
  }

  private applyStreamKind(kind: StreamKind): string {
    switch (kind) {
      case 'start': {
        const key = `live-${++this.serial}`
        this.store.applyRecord(SID, hint(SID, 'message.message_start', { key, role: 'assistant' }))
        this.reference.applyStart(key)
        return key
      }
      case 'delta': {
        const message = [...this.reference.inflight.values()].at(-1)
        if (message === undefined) return this.applyKind('start')
        const text = `d${++this.serial}`
        this.store.applyRecord(SID, hint(SID, 'message.delta_batch', {
          deltas: [{ key: message.id, contentIndex: 0, type: 'text', from: message.content.length, text }],
        }))
        this.reference.applyDelta(message.id, message.content.length, text)
        return `${message.id}:${text}`
      }
      case 'blockEnd': {
        const message = [...this.reference.inflight.values()].at(-1)
        if (message === undefined) return 'no-inflight'
        this.store.applyRecord(SID, hint(SID, 'message.block_end', {
          key: message.id,
          contentIndex: 0,
          type: 'text',
          text: message.content,
        }))
        this.reference.applyBlockEnd(message.id, message.content)
        return message.id
      }
      case 'turnComplete': {
        this.store.applyRecord(SID, hint(SID, 'message.turn_complete', { key: `turn-${++this.serial}`, reason: 'stop' }))
        this.reference.applyTurnComplete()
        return `turn-${this.serial}`
      }
    }
  }

  private applyNoticeKind(kind: NoticeKind): string {
    switch (kind) {
      case 'notice': {
        const key = `notice-${++this.serial}`
        const noticeKind = ['pi-respawn', 'stream-warn', 'mobile-action', 'turn-stopped'][this.random.int(4)]!
        const explicit = this.random.next() < 0.5
        const afterOrdinal = explicit ? this.random.int(this.reference.watermark + 1) : this.reference.watermark
        const notice: RefNotice = { key, kind: noticeKind, text: `text-${key}`, afterOrdinal }
        this.applyNotice(notice, explicit)
        return `${key}:${noticeKind}:${afterOrdinal}`
      }
      case 'droppedNotice': {
        if (!hasAssistantOutputSinceUser(this.reference.project())) {
          this.applyKind('start')
          this.applyKind('delta')
        }
        const key = `dropped-${++this.serial}`
        const notice: RefNotice = {
          key,
          kind: 'turn-stopped',
          text: `text-${key}`,
          afterOrdinal: this.reference.watermark,
        }
        this.applyNotice(notice, true)
        deepStrictEqual(
          this.reference.project().some((message) => message.id === key),
          false,
          'turn-stopped notice must be dropped after assistant output',
        )
        deepStrictEqual(
          this.store.getMessages(SID).some((message) => message.id === key),
          false,
          'store projected guarded turn-stopped notice',
        )
        this.counts.droppedNotice += 1
        return key
      }
    }
  }

  private applySnapshotKind(kind: SnapshotKind): string {
    switch (kind) {
      case 'snapshot': {
        const built = this.buildSnapshot({
          windowStartOrdinal: this.randomWindowStart(),
          inflightState: this.randomInflightState(),
        })
        this.applySnapshot(built)
        return `W=${built.snapshot.watermark}:start=${built.snapshot.windowStartOrdinal}`
      }
      case 'staleSnapshot': {
        const watermark = Math.max(0, this.reference.watermark - 1)
        const built = this.buildSnapshot({ watermark, windowStartOrdinal: 0, inflightState: 'known-empty' })
        const beforeStore = storeSummary(this.store)
        const beforeReference = referenceSummary(this.reference)
        const accepted = this.reference.applySnapshot(built.reference)
        this.store.applySnapshot(SID, built.snapshot)
        deepStrictEqual(accepted, false, 'stale snapshot must be rejected by reference')
        deepStrictEqual(storeSummary(this.store), beforeStore, 'stale snapshot changed store state')
        deepStrictEqual(referenceSummary(this.reference), beforeReference, 'stale snapshot changed reference state')
        this.counts.staleSnapshot += 1
        return `W=${watermark}<${this.reference.watermark}`
      }
      case 'restart': {
        this.pathVersion = { instance: `runtime-property-${++this.serial}`, n: 0 }
        const built = this.buildSnapshot({ windowStartOrdinal: this.randomWindowStart(), inflightState: this.randomInflightState() })
        this.applySnapshot(built)
        return built.snapshot.pathVersion!.instance
      }
      case 'pathChange': {
        this.pathVersion = { ...this.pathVersion, n: this.pathVersion.n + 1 }
        const built = this.buildSnapshot({ windowStartOrdinal: this.randomWindowStart(), inflightState: this.randomInflightState() })
        this.applySnapshot(built)
        return `n=${this.pathVersion.n}`
      }
    }
  }

  private applyPageKind(kind: PageKind): string {
    switch (kind) {
      case 'prepend': {
        const page = this.file
          .filter((entry) => entry.ordinal < this.reference.windowStartOrdinal)
          .slice(-3)
          .map(messageFromFile)
        const before = this.reference.prefixOrdinals.length
        const accepted = this.reference.applyPrepend(this.pathVersion, page.map((message) => this.refFromMessage(message)))
        this.store.prependHistory(SID, page, { pathVersion: this.pathVersion })
        deepStrictEqual(accepted, true, 'prepend path version must match')
        if (this.reference.prefixOrdinals.length > before) this.counts.prefixPages += 1
        return `page=${page.length}:prefix=${this.reference.prefixOrdinals.length}`
      }
      case 'optimisticUser': {
        const id = `u-${++this.serial}`
        const text = `optimistic-${this.serial}`
        this.store.appendUser(SID, textToSegments(text), id)
        // [filelog M2] 按键守卫镜像（guard 未命中才登记——与 store appendUser 分支同判定）
        this.reference.registerOptimisticUser(id, text)
        return id
      }
      case 'removeLocalUser': {
        // [filelog M1] 乐观气泡移除/mask 步骤（morph 截断与撤回取消臂两形态）
        const locals = [...this.reference.localUser.entries()].filter(([, entry]) => !entry.masked)
        if (locals.length === 0) return 'no-local'
        const [id] = locals[this.random.int(locals.length)]!
        const mode = this.random.next() < 0.5 ? 'mask' : 'delete'
        this.store.removeLocalUserMessage(SID, id, mode)
        this.reference.removeLocalUser(id, mode)
        return `${id}:${mode}`
      }
    }
  }

  private confirm(entry: FileEntry, key?: string): string {
    const event: ConfirmationEvent = {
      ordinal: entry.ordinal,
      entryId: entry.id,
      ...(key !== undefined ? { key } : {}),
      entry: this.piEntry(entry),
    }
    const outcome = this.reference.applyConfirmation(event)
    this.lastConfirmationOutcome = outcome
    this.store.applyRecord(SID, this.confirmationFrame(event))
    if (outcome === 'accepted') this.lastConfirmation = event
    return `${entry.id}@${entry.ordinal}:${outcome}`
  }

  private confirmationFrame(event: ConfirmationEvent): ServerMessage {
    return confirmation(SID, event.ordinal, event.entryId, event.key, event.entry)
  }

  private piEntry(entry: FileEntry): ConfirmationEvent['entry'] {
    return entry.role === 'user'
      ? userEntry(entry.id, entry.text, 1_700_000_000_000 + entry.ordinal)
      : assistantEntry(entry.id, entry.text, 1_700_000_000_000 + entry.ordinal)
  }

  private appendFileEntry(role?: Role): FileEntry {
    const ordinal = this.nextOrdinal
    this.nextOrdinal += 1 + (this.random.next() < 0.12 ? 1 : 0)
    const entry: FileEntry = {
      ordinal,
      id: `f-${++this.serial}`,
      role: role ?? (this.random.next() < 0.45 ? 'user' : 'assistant'),
      text: `text-${this.serial}`,
    }
    this.insertFileEntry(entry)
    return entry
  }

  private insertFileEntry(entry: FileEntry): void {
    this.file.push(entry)
    this.file.sort((a, b) => a.ordinal - b.ordinal)
  }

  private missingOrdinals(): number[] {
    const present = new Set(this.file.map((entry) => entry.ordinal))
    const missing: number[] = []
    for (let ordinal = 0; ordinal <= this.reference.watermark; ordinal += 1) {
      if (!present.has(ordinal)) missing.push(ordinal)
    }
    return missing
  }

  private randomWindowStart(): number {
    if (this.random.next() < 0.2) return 0
    return Math.max(0, this.reference.watermark - this.random.int(6))
  }

  private randomInflightState(): InflightState {
    const roll = this.random.int(3)
    return roll === 0 ? 'unknown' : roll === 1 ? 'known-empty' : 'known-present'
  }

  private randomKind(): EventKind {
    const roll = this.random.int(100)
    if (roll < 24) return 'confirm'
    if (roll < 38) return 'pendingEnd'
    if (roll < 48) return 'confirmPending'
    if (roll < 60) return 'start'
    if (roll < 76) return 'delta'
    if (roll < 81) return 'blockEnd'
    if (roll < 86) return 'turnComplete'
    if (roll < 93) return 'notice'
    if (roll < 97) return 'snapshot'
    if (roll < 99) return 'pathChange'
    return 'optimisticUser'
  }

  private buildSnapshot(options: {
    watermark?: number
    windowStartOrdinal: number
    inflightState: InflightState
  }): { snapshot: HistorySnapshot; reference: RefSnapshot } {
    const watermark = options.watermark ?? Math.max(...this.file.map((entry) => entry.ordinal))
    const windowEntries = this.file.filter((entry) => entry.ordinal >= options.windowStartOrdinal && entry.ordinal <= watermark)
    const messages = windowEntries.map(messageFromFile)
    const pending = [...this.reference.pending.values()].map(messageFromRef)
    const notices = [...this.reference.notices.values()]
    const inflightMessages: RefMessage[] = []
    const openMessages: Array<{ key: string; role: string }> = []
    const blocks: InflightSnapshot['blocks'] = []
    if (options.inflightState === 'known-present') {
      const key = `snapshot-live-${++this.serial}`
      const zeroBlock = this.random.next() < 0.35
      openMessages.push({ key, role: 'assistant' })
      if (!zeroBlock) {
        const text = `snapshot-${this.serial}`
        blocks.push({ key, contentIndex: 0, type: 'text', text })
        inflightMessages.push({ id: key, role: 'assistant', content: text, status: 'streaming' })
      } else {
        inflightMessages.push({ id: key, role: 'assistant', content: '', status: 'streaming' })
      }
    }
    const inflight: InflightSnapshot = {
      state: options.inflightState,
      openMessages,
      blocks,
      tools: [],
    }
    const snapshot: HistorySnapshot = {
      messages,
      watermark,
      pathVersion: { ...this.pathVersion },
      leafEntryId: windowEntries.at(-1)?.id ?? null,
      windowStartOrdinal: options.windowStartOrdinal,
      inflight,
      pending,
      notices,
      fileChanges: [],
    }
    const reference: RefSnapshot = {
      pathVersion: { ...this.pathVersion },
      watermark,
      windowStartOrdinal: options.windowStartOrdinal,
      messages: windowEntries.map((entry) => ({
        id: entry.id,
        role: entry.role,
        content: entry.text,
        status: 'complete',
        ordinal: entry.ordinal,
        fileId: entry.id,
      })),
      inflightState: options.inflightState,
      inflightMessages,
      pending: [...this.reference.pending.values()].map((message) => ({ ...message })),
      notices: notices.map((notice) => ({ ...notice })),
    }
    return { snapshot, reference }
  }

  private applySnapshot(built: { snapshot: HistorySnapshot; reference: RefSnapshot }): void {
    const accepted = this.reference.applySnapshot(built.reference)
    this.store.applySnapshot(SID, built.snapshot)
    deepStrictEqual(accepted, true, 'fresh snapshot must be accepted')
  }

  private applyNotice(notice: RefNotice, explicitAfterOrdinal: boolean): void {
    this.reference.applyNotice(notice)
    this.store.applyRecord(SID, hint(SID, 'message.notice', {
      key: notice.key,
      kind: notice.kind,
      text: notice.text,
      ...(explicitAfterOrdinal ? { afterOrdinal: notice.afterOrdinal } : {}),
    }))
  }

  private refFromMessage(message: Message): RefMessage {
    return {
      id: message.id,
      role: message.role === 'system' ? 'system' : message.role,
      content: normalizeContent(message.content),
      status: message.status === 'streaming' ? 'streaming' : 'complete',
      ...(message.ordinal !== undefined ? { ordinal: message.ordinal } : {}),
      ...(message.piEntryId !== undefined ? { fileId: message.piEntryId } : {}),
    }
  }

  private assertEquivalent(step: number, kind: EventKind): void {
    const actual = storeSummary(this.store)
    const expected = referenceSummary(this.reference)
    deepStrictEqual(actual, expected, `property mismatch at step=${step} kind=${kind}`)
    const ordinals = this.store.getMessages(SID)
      .map((message) => message.ordinal)
      .filter((ordinal): ordinal is number => ordinal !== undefined)
    deepStrictEqual(new Set(ordinals).size, ordinals.length, `duplicate ordinal at step=${step} kind=${kind}`)
  }
}

function forcedKind(step: number): EventKind | undefined {
  if (step % 10 === 1) return 'staleSnapshot'
  if (step % 10 === 2) return 'duplicate'
  if (step % 100 === 3) return 'restart'
  if (step % 20 === 4) return 'tableConfirm'
  if (step % 20 === 5) return 'lowOrdinalLate'
  if (step % 20 === 6) return 'droppedNotice'
  if (step % 50 === 7) return 'pathChange'
  if (step % 10 === 8) return 'snapshot'
  if (step % 40 === 9) return 'prepend'
  return undefined
}

export function runFileLogProperty(options: PropertyRunOptions = {}): PropertyRunResult {
  const seed = options.seed ?? DEFAULT_SEED
  const steps = options.steps ?? DEFAULT_STEPS
  const { store, dispose } = makeStore()
  const originalWarn = console.warn
  const originalDebug = console.debug
  console.warn = () => {}
  console.debug = () => {}
  try {
    const scenario = new PropertyScenario(seed, store)
    scenario.initialize()
    scenario.run(steps)
    const result = scenario.result(seed, steps)
    // 覆盖检查点 = forcedKind 调度函数对给定 steps 的解析预期（非写死常量）：
    // staleSnapshot = step%10===1 → ceil(steps/10)；duplicate = step%10===2 → ceil(steps/10)；
    // droppedNotice = step%20===6 → floor(steps/20)。原硬编码 200/200/100 是 steps=2000 的特例
    //（改 steps 必抛——E23 首版否决「减 steps」的结构缺陷）。断言语义不变：调度产出与解析
    // 预期一致 + 随机类覆盖事件 >0；等价断言仍每步全量 deepStrictEqual，无任何削弱。
    const forcedExpected = {
      staleSnapshot: Math.ceil(steps / 10),
      duplicateConfirmation: Math.ceil(steps / 10),
      droppedNotice: Math.floor(steps / 20),
    }
    deepStrictEqual(result.counts.staleSnapshot, forcedExpected.staleSnapshot, 'stale snapshot coverage')
    deepStrictEqual(result.counts.duplicateConfirmation, forcedExpected.duplicateConfirmation, 'duplicate confirmation coverage')
    deepStrictEqual(result.counts.droppedNotice, forcedExpected.droppedNotice, 'dropped notice coverage')
    deepStrictEqual(result.counts.lowOrdinalBackfill > 0, true, 'low-ordinal in-window backfill coverage')
    deepStrictEqual(result.counts.outsideWindowConfirm > 0, true, 'outside-window confirmation coverage')
    deepStrictEqual(result.counts.prefixPages > 0, true, 'prefix page coverage')
    if (options.artifactDir !== undefined) {
      mkdirSync(options.artifactDir, { recursive: true })
      writeFileSync(new URL('sequence.json', options.artifactDir), JSON.stringify({
        seed,
        steps,
        counts: result.counts,
        events: scenario.eventsForArtifact(),
      }, null, 2))
    }
    return result
  } finally {
    console.warn = originalWarn
    console.debug = originalDebug
    dispose()
  }
}
